// cloudfunctions/inventory-visit —— 每日检查：库存告急 / 过期临期 / 复诊临近 → **只产推送任务**
//
// 2026-10-12 重写（旧版问题见下方"旧版为何重写"）。现在的口径与 reminder-scanner 一致：
//   · 只读线上真实模型：`inventories` / `medicines` / `visits` / `elders`；
//   · **只写 `pushTasks`**，绝不碰 `notifies` 或业务表 ——
//     站内通知由 api 惰性派生（打开页面时算），定时器再写一份就会重复、
//     而且 id 规则要两处维护（旧版正是这样把不带 id 的通知写进去，导致 api 无法去重、
//     通知永远点不了已读，还会按 `medicineId` 无 elderId 约束地扣库存、扣成负数）。
//   · 每日一次、按天幂等：任务 id = `push-stock-<userId>-<date>` / `push-visit-<userId>-<date>`
//     （每个家庭每天最多各一条**汇总**，见下方"为什么汇总"）；
//   · 收件人是**档案归属人**（ownerId，即家属那个微信身份）。
//
// 三类库存告警（与 api 的 deriveStock 同口径）：
//   过期    expiredAt < now
//   临期    expiredAt - now <= 30 天（EXPIRE_SOON_DAYS，对齐 config.REMINDER.EXPIRE_SOON_DAYS）
//   告急    stock <= lowThreshold（stock 为空 = 未管理库存，不告警）
// 复诊：visitAt 在 3 天内（VISIT_SOON_DAYS）
//
// 模板字段沿用已配置的「用药提醒」：thing5=名称 time10=日期 time6=时刻
// short_thing7=数量(≤5字) thing3=提示说明(≤20字)；换模板就改 buildTaskData 一处。
'use strict'

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const EXPIRE_SOON_DAYS = 30
const VISIT_SOON_DAYS = 3
const DAY_MS = 24 * 60 * 60 * 1000
const PAGE_SIZE = 100
const MAX_PAGES = 50

function pad(n) {
  return n < 10 ? '0' + n : '' + n
}

function fmtDate(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

function fmtTime(d) {
  return pad(d.getHours()) + ':' + pad(d.getMinutes())
}

async function fetchAll(db, name) {
  const out = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await db.collection(name).skip(page * PAGE_SIZE).limit(PAGE_SIZE).get()
      .catch(function () { return { data: [] } })
    const rows = (res && res.data) || []
    out.push.apply(out, rows)
    if (rows.length < PAGE_SIZE) break
  }
  return out
}

function clip(s, n) {
  return String(s == null ? '' : s).slice(0, n)
}

// 写入 + 集合自愈（与 reminder-scanner 的 ensureSet 同因同理：定时函数直连数据库，
// 没有 api 层 cloud/db.js 的集合自愈，新集合首写会报 Table not exist）
async function ensureSet(db, name, id, data) {
  try {
    await db.collection(name).doc(id).set({ data: data })
    return true
  } catch (err) {
    try { await db.createCollection(name) } catch (e) { /* 已存在或不允许创建 */ }
    try {
      await db.collection(name).doc(id).set({ data: data })
      return true
    } catch (e2) {
      return false
    }
  }
}

// 沿用「用药提醒」模板的关键词：thing5 名称 / time10 日期 / time6 时刻 / short_thing7 数量 / thing3 说明
function buildTaskData(name, dateText, timeText, amountText, note) {
  return {
    thing5: { value: clip(name, 20) },
    time10: { value: dateText },
    time6: { value: clip(timeText, 20) },
    short_thing7: { value: clip(amountText, 5) },
    thing3: { value: clip(note, 20) }
  }
}

// 库存条目的三类状态（互斥，优先级：过期 > 临期 > 告急）
function stockAlert(inv, now) {
  const exp = inv.expiredAt ? new Date(inv.expiredAt) : null
  const hasExp = exp && !isNaN(exp.getTime())
  if (hasExp && exp.getTime() < now) return { kind: 'expired', note: '药品已过期，请核对' }
  if (hasExp && exp.getTime() - now <= EXPIRE_SOON_DAYS * DAY_MS) return { kind: 'expiring', note: '药品即将到期，请留意' }
  const stock = Number(inv.stock)
  const low = Number(inv.lowThreshold)
  if (inv.stock !== '' && inv.stock !== null && inv.stock !== undefined && isFinite(stock) &&
      isFinite(low) && low > 0 && stock <= low) {
    return { kind: 'low', note: '库存不足，建议尽快补药' }
  }
  return null
}

exports.main = async (event) => {
  const db = cloud.database()
  const now = Date.now()
  const today = fmtDate(new Date(now))
  const nowTime = fmtTime(new Date(now))

  const [inventories, medicines, visits, elders] = await Promise.all([
    fetchAll(db, 'inventories'),
    fetchAll(db, 'medicines'),
    fetchAll(db, 'visits'),
    fetchAll(db, 'elders')
  ])

  const ownerOf = {}
  const elderNameOf = {}
  elders.forEach(function (e) {
    ownerOf[e.id] = String(e.ownerId || '')
    elderNameOf[e.id] = String(e.name || '')
  })
  const medOf = {}
  medicines.forEach(function (m) { medOf[m.id] = m })

  let created = 0
  let skipped = 0
  const failed = []
  const sample = []

  const put = async function (id, userId, payload) {
    const exists = await db.collection('pushTasks').doc(id).get().catch(function () { return null })
    if (exists && exists.data) { skipped++; return }
    const okWritten = await ensureSet(db, 'pushTasks', id, Object.assign({
      id: id,
      userId: userId,
      purpose: payload.purpose,
      page: payload.page || 'pages/family/inventory',
      data: payload.data,
      status: 'queued',
      nextTryAt: 0,
      tries: 0,
      createdAt: now
    }, payload.extra || {}))
    if (okWritten) {
      created++
      if (sample.length < 10) sample.push(id)
    } else {
      skipped++
      if (failed.length < 5) failed.push(id)
    }
  }

  // ---- 先按家庭归组（2026-10-26 改）----
  // 原来是**每条告警一条推送**：家里 5 个药快用完就发 5 条微信、复诊再来 1 条。
  // 后果有两个：① 用户被同一天的同类消息刷屏；
  //            ② 这些任务与"吃药提醒"共用同一个订阅模板的配额（一次订阅=一条），
  //              几条库存告警就能把当天的用药提醒配额吃光 —— 真正要紧的那条发不出去。
  // 现在每个家庭每天最多 2 条：一条库存汇总、一条复诊汇总。
  const byUser = {}
  const bucketOf = function (uid) {
    if (!byUser[uid]) byUser[uid] = { stock: [], visit: [] }
    return byUser[uid]
  }

  for (const inv of inventories) {
    const med = medOf[inv.medicineId] || null
    // 家庭级库存没有 elderId（2026-11-03）：归属按 库存 ownerId → 药品 ownerId → 老档案归属 依次回落，
    // 否则 11-03 之后新建的库存永远算不出收件人，库存/过期推送一条都发不出去。
    const userId = String(inv.ownerId || (med && med.ownerId) || ownerOf[inv.elderId] || '')
    if (!userId) continue
    const alert = stockAlert(inv, now)
    if (!alert) continue
    bucketOf(userId).stock.push({
      // 通知里的"哪位家人"：家庭级库存没有归属人，留空由下游按家庭名兜底
      elderId: inv.elderId || (med && med.elderId) || '',
      medName: (med && med.name) || inv.medicineName || '药品',
      note: alert.note,
      kind: alert.kind
    })
  }

  for (const v of visits) {
    const userId = ownerOf[v.elderId] || ''
    if (!userId) continue
    // 已标记完成的复诊不再提醒：edit 页有「已完成」开关，
    // 用户点过之后还每天收到「复诊临近」推送，等于没生效。
    if (v.done) continue
    const at = v.visitAt ? new Date(v.visitAt) : null
    if (!at || isNaN(at.getTime())) continue
    const diff = at.getTime() - now
    if (diff < 0 || diff > VISIT_SOON_DAYS * DAY_MS) continue
    const where = [v.hospital, v.department].filter(Boolean).join(' ')
    bucketOf(userId).visit.push({
      elderId: v.elderId,
      title: where || (elderNameOf[v.elderId] || '家人') + '复诊',
      dateText: fmtDate(at),
      timeText: fmtTime(at),
      days: Math.max(1, Math.ceil(diff / DAY_MS))
    })
  }

  for (const userId of Object.keys(byUser)) {
    const b = byUser[userId]
    if (b.stock.length) {
      const head = b.stock.slice(0, 3).map(function (x) { return x.medName }).join('、')
      const more = b.stock.length > 3 ? ' 等' : ''
      await put('push-stock-' + userId + '-' + today, userId, {
        purpose: 'dueRemind', // 模板沿用「用药提醒」（可另行配置专属模板）
        page: 'pages/family/inventory',
        // thing5 是"名称"位：这里写「库存提醒」，别塞第一个药名（否则家人以为是吃药提醒）
        data: buildTaskData('库存提醒', today, nowTime, b.stock.length + '项',
          clip(head + more + '：' + b.stock[0].note, 20)),
        extra: { elderId: b.stock[0].elderId, kind: 'stock-digest', count: b.stock.length }
      })
    }
    if (b.visit.length) {
      const first = b.visit[0]
      const head = b.visit.slice(0, 2).map(function (x) { return x.title }).join('、')
      await put('push-visit-' + userId + '-' + today, userId, {
        purpose: 'dueRemind',
        page: 'pages/family/profile',
        data: buildTaskData('复诊提醒', first.dateText, first.timeText, first.days + '天',
          clip(head + (b.visit.length > 2 ? ' 等' : '') + '，请安排时间', 20)),
        extra: { elderId: first.elderId, kind: 'visit-digest', count: b.visit.length }
      })
    }
  }

  return { ok: true, date: today, created: created, skipped: skipped, failed: failed, sample: sample }
}
