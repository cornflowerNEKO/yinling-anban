// cloudfunctions/reminder-scanner —— 到点/漏服 → 生成**推送任务**（2026-10-12 重写）
//
// ⚠️ 旧版的问题（审计结论）：产物写进 `reminder_tasks`，而这个集合**线上没有任何消费方**
//   （api 不读、push-sender 旧版只写不读），等于"扫了个寂寞"；任务没有文档 id，
//   去重靠 `idemKey` 字段（没建唯一索引就会重复写）。
//
// 现在的口径（读线上真实模型、只写一个集合）：
//   · 读 `plans`（enabled + 生效日期区间）+ `records`（是否已确认）+ `elders`（归属人）；
//   · **只产推送任务** `pushTasks/<id>`，不再往 `notifies` 里写任何东西 ——
//     站内通知由 api 惰性派生（deriveMissed/deriveStock/deriveVisit），
//     定时器再写一份就会与它重复、且 id 规则要两处维护（旧的 escalation / inventory-visit
//     正是这样把不带 id 的通知写进去，导致 api 无法去重、通知永远点不了已读；
//     两者均已处理：escalation 已删除，inventory-visit 已重写为同口径）；
//   · 文档 id 天然幂等：`push-due-<userId>-<yyyy-MM-dd>-<HHmm>` / `push-missed-...`，
//     同一顿药同一天只会有一条任务；
//   · 收件人是**档案归属人**（ownerId）：本项目里老人端与子女端是同一个微信身份
//     （同一台设备切换模式），所以推送就发给这个身份；
//   · 两个时间窗：到点后 0–10 分钟发「该吃药了」；到点后 30–40 分钟且仍未确认发「漏服提醒」。
//
// ⚠️ 模板字段：WeChat 订阅消息的 `data` 字段名由所选模板决定（如 thing1/time2）。
//    这里给的是**默认映射**（药名/时间/称呼）；你选定模板后，按模板字段改 buildTaskData 一处即可，
//    字段不匹配时微信会回 47003，任务在 push-sender 里会明确记 failed（不会静默）。
'use strict'

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const DUE_WINDOW_MIN = 10   // 到点后 0–10 分钟：发「该吃药了」
const MISSED_WINDOW_MIN = 40 // 到点后 30–40 分钟：发「漏服提醒」（与 api 的 T+30 判定一致）
const MISSED_FROM_MIN = 30
// 「待会吃」到点：与 api 的 SNOOZE_MINUTES(15) 对齐，留 5 分钟宽限给 5 分钟一次的扫描
const SNOOZE_FROM_MIN = 15
const PAGE_SIZE = 100
const MAX_PAGES = 50

function pad(n) {
  return n < 10 ? '0' + n : '' + n
}

function fmtDate(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

// 分页拉全量（云开发单次 get 上限 100 条，写更大的 limit 只会静默截断）
async function fetchAll(db, name, where) {
  const out = []
  for (let page = 0; page < MAX_PAGES; page++) {
    let q = db.collection(name)
    if (where) q = q.where(where)
    const res = await q.skip(page * PAGE_SIZE).limit(PAGE_SIZE).get().catch(function () { return { data: [] } })
    const rows = (res && res.data) || []
    out.push.apply(out, rows)
    if (rows.length < PAGE_SIZE) break
  }
  return out
}

// 某一顿是否已确认：api 的认账口径 = 该 planId + 当天 + 该时段存在记录且 action !== 'snooze'
// （「稍后」属未确认，T+30 仍要判漏服 —— 与 cloud/handlers.js 的 deriveMissed 完全一致）
function findRecord(records, planId, today, slot) {
  for (const r of records) {
    if (r.planId !== planId) continue
    const at = String(r.scheduledAt || '')
    if (at.indexOf(today + ' ' + slot) !== 0) continue
    return r
  }
  return null
}

// 模板字段映射（**按公众平台里实际模板的关键词定名**，2026-10-12 从接口回读得到）：
//   模板「用药提醒」 priTmplId=DRrNfGY8kfGK6-Fay-Nat5JUL2iTd_9ipONiCqL5jVM
//   内容：药品:{{thing5.DATA}} 提醒时间:{{time10.DATA}} 时间:{{time6.DATA}}
//         剂量:{{short_thing7.DATA}} 提示说明:{{thing3.DATA}}
// 微信的长度限制：thing ≤ 20 字符、short_thing ≤ 5 字符（超了会回 47003 直接发失败）。
// 换了模板就把这里的键名跟着改（键名在模板的 content 里，形如 {{xxx.DATA}}）。
function clip(s, n) {
  return String(s == null ? '' : s).slice(0, n)
}

function buildTaskData(purpose, elderName, medicineName, doseText, slot, dateText) {
  return {
    thing5: { value: clip(medicineName || '药品', 20) },
    time10: { value: dateText },
    time6: { value: clip(slot, 20) },
    short_thing7: { value: clip(doseText || '按医嘱', 5) },
    thing3: {
      value: purpose === 'missedDose'
        ? clip((elderName || '家人') + '这一顿还没确认', 20)
        : (purpose === 'snoozeDue'
          ? clip('您刚才选了待会吃，现在该吃了', 20)
          : clip('请按家人录入的计划服药', 20))
    }
  }
}

// 写入 + 集合自愈（2026-10-12 端到端实测踩到）：
// 定时函数用 wx-server-sdk **直连**数据库，没有 api 那层（cloud/db.js 的 withCollectionHealing）
// 的"集合不存在就建"逻辑 —— 新集合（pushTasks）第一次写会报 Db or Table not exist，
// 调用点若用 .catch(()=>{}) 吞掉，就会出现"报 created:1 但库里什么都没有"的假成功。
// 所以：① 写失败先建集合、再重试一次；② **只在真正写成功后计数**。
async function ensureSet(db, name, id, data) {
  try {
    await db.collection(name).doc(id).set({ data: data })
    return true
  } catch (err) {
    try {
      await db.createCollection(name)
    } catch (e) {
      /* 已存在或不允许创建：继续尝试写入 */
    }
    try {
      await db.collection(name).doc(id).set({ data: data })
      return true
    } catch (e2) {
      return false
    }
  }
}

exports.main = async (event) => {
  const db = cloud.database()
  const now = Date.now()
  const today = fmtDate(new Date(now))

  const [plans, records, elders, medicines] = await Promise.all([
    fetchAll(db, 'plans'),
    fetchAll(db, 'records'),
    fetchAll(db, 'elders'),
    fetchAll(db, 'medicines')
  ])

  const ownerOf = {}
  const nameOf = {}
  elders.forEach(function (e) {
    ownerOf[e.id] = String(e.ownerId || '')
    nameOf[e.id] = String(e.name || '')
  })
  const medOf = {}
  medicines.forEach(function (m) { medOf[m.id] = m })

  let created = 0
  let skipped = 0
  const tops = []
  const failed = []

  for (const plan of plans) {
    if (!plan.enabled) continue
    if (plan.startDate && plan.startDate > today) continue
    if (plan.endDate && plan.endDate < today) continue
    const userId = ownerOf[plan.elderId] || ''
    if (!userId) continue // 没有归属人 = 没有可推送的微信身份（本地/演示数据）
    const times = plan.times || []
    for (const slot of times) {
      const scheduled = new Date(today + 'T' + slot + ':00')
      if (isNaN(scheduled.getTime())) continue
      const passedMin = Math.floor((now - scheduled.getTime()) / 60000)
      if (passedMin < 0) continue

      const rec = findRecord(records, plan.id, today, slot)
      const confirmed = !!rec && rec.action !== 'snooze'

      let purpose = ''
      let kind = ''
      // 「待会吃」到点（2026-10-26）：老人点了「待会吃」，确认弹层上承诺"15 分钟后再提醒"，
      // 此前只有页面内的大字提示（老人不打开页面就收不到）。这里补一条微信推送：
      // 窗口 15–30 分钟（到点后 5 分钟宽限），正好落在"到点提醒(0–10)"与"漏服(30–40)"之间。
      const snoozeDue = !!(rec && rec.action === 'snooze' && Number(rec.nextRemindAt) > 0 &&
        Number(rec.nextRemindAt) <= now + 60 * 1000 && passedMin >= SNOOZE_FROM_MIN && passedMin < MISSED_FROM_MIN)
      if (passedMin <= DUE_WINDOW_MIN && !confirmed) { purpose = 'dueRemind'; kind = 'due' }
      else if (snoozeDue) { purpose = 'dueRemind'; kind = 'snooze' }
      else if (passedMin >= MISSED_FROM_MIN && passedMin <= MISSED_WINDOW_MIN && !confirmed) { purpose = 'missedDose'; kind = 'missed' }
      if (!purpose) { skipped++; continue }

      const id = 'push-' + kind + '-' + userId + '-' + today + '-' + String(slot).replace(':', '')
      const exists = await db.collection('pushTasks').doc(id).get().catch(function () { return null })
      if (exists && exists.data) { skipped++; continue }

      // 剂量文案：dose 与 unit 有重合时不能硬拼（演示数据里 dose='1片'、unit='片'，
      // 直接相加会念出"每次 1片片"）—— 与 mock/index.js 的 joinDose 同口径
      const med = medOf[plan.medicineId] || null
      const dose = med && med.dose ? (String(med.dose).indexOf(String(med.unit || '')) > -1 ? String(med.dose) : String(med.dose) + String(med.unit || '')) : ''
      const medName = (med && med.name) || plan.medicineName || '药品'

      const written = await ensureSet(db, 'pushTasks', id, {
        id: id,
        userId: userId,
        elderId: plan.elderId,
        planId: plan.id,
        purpose: purpose,
        page: 'pages/elder/today',
        // 模板「用药提醒」的字段：thing5=药品 time10=提醒时间(日期) time6=时间(时刻)
        // short_thing7=剂量(≤5字) thing3=提示说明(≤20字)
        data: buildTaskData(kind === 'snooze' ? 'snoozeDue' : purpose, nameOf[plan.elderId], medName, dose, slot, today),
        status: 'queued',
        nextTryAt: 0,
        tries: 0,
        createdAt: now
      })
      if (written) {
        created++
        if (tops.length < 10) tops.push(id)
      } else {
        // 写失败不算 created：宁可如实报 0，也不要"报成功但库里没有"
        skipped++
        if (failed.length < 5) failed.push(id)
      }
    }
  }

  return { ok: true, date: today, created: created, skipped: skipped, failed: failed, sample: tops }
}
