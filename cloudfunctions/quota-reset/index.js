// cloudfunctions/quota-reset —— 每日额度重置（**按家庭分片**）
//
// ⚠️ 2026-10-12 重写。原实现有三处与线上模型不兼容，直接部署会出事故：
//   ① 读的是 `quota.where({ elderId })` —— 线上额度是**每户一个文档** `quota/<ownerId>`，
//      字段 { id, remaining, total, resetAt }（见 cloud/handlers.js 的 readQuota/saveQuota），
//      没有 elderId 字段，永远查不到；
//   ② 重置写的是 `quota.where({}).update({ remaining: TOTAL })` —— **全表重置成同一个值**，
//      也就是「所有家庭共用一份额度」的旧模型；线上已经是各花各的；
//   ③ 它还带着一份 changeQuota（扣减/回补）—— 与 api 的内联扣减构成**第二条额度写路径**，
//      两份真相必然漂移。业务扣减/回补是 api 的职责，这里删除。
//
// 现在本函数只做一件事：**把每个家庭自己的额度，重置到它自己的 total**，按日期幂等。
// 注意：重置本身天然幂等（把 remaining 再次设成 total 无害），所以用来去重的日志**失败也不影响正确性**
// —— 这也是刻意的：新建集合可能报 Table not exist，不能让"记不上日志"把重置搞崩。
'use strict'

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

// 与 config.REMINDER.QUOTA_TOTAL 必须一致（tools/smoke-test.js 有一条断言守着这个等式）。
// 云函数打包时只带自己的目录，require 不到仓库的 config/，所以这里硬编码 + 断言兜底。
const QUOTA_TOTAL_FALLBACK = 5

function pad(n) {
  return n < 10 ? '0' + n : '' + n
}

function fmtDate(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

// 下一次重置时刻 = 次日 00:00（api 的 ensureQuota 就靠这个字段判断"该重置了"）
function nextMidnight(from) {
  const d = new Date(from.getTime())
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + 1)
  return d
}

exports.main = async (event) => {
  const db = cloud.database()
  const now = new Date()

  // 只接受定时触发：业务扣减/回补走 api，不在这里做（见文件头 ③）
  if (!(event && event.Type === 'Timer')) {
    return { skipped: true, reason: 'only-timer-trigger', at: now.getTime() }
  }

  const today = fmtDate(now)
  const resetAt = nextMidnight(now).getTime()

  // 分页读所有额度文档，逐个按自己的 total 重置（用 doc(id).update，绝不全表 update）
  let scanned = 0
  let updated = 0
  const pageSize = 100
  let skip = 0
  for (;;) {
    const res = await db.collection('quota').skip(skip).limit(pageSize).get()
    const rows = (res && res.data) || []
    if (!rows.length) break
    for (const row of rows) {
      scanned++
      const total = Number(row.total)
      const target = Number.isFinite(total) && total > 0 ? total : QUOTA_TOTAL_FALLBACK
      if (Number(row.remaining) === target && Number(row.resetAt) === resetAt) continue
      await db.collection('quota').doc(row._id).update({ data: { remaining: target, resetAt: resetAt } })
      updated++
    }
    if (rows.length < pageSize) break
    skip += pageSize
  }

  // 观测用日志：失败不影响正确性（见文件头），因此单独 try 掉
  const logId = 'quota-reset-' + today
  try {
    await db.collection('quotaResetLog').doc(logId).set({
      data: { id: logId, date: today, scanned: scanned, updated: updated, at: now.getTime() }
    })
  } catch (err) {
    // 集合不存在等情况：忽略，重置已经完成
  }

  return { reset: true, date: today, scanned: scanned, updated: updated, resetAt: resetAt }
}
