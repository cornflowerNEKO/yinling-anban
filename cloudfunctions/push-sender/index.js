// cloudfunctions/push-sender —— 订阅消息真正发送（**2026-10-12 重写**）
//
// ⚠️ 旧版为什么必须重写（逐条有据）：
//   ① **从不真正发送**：只写一条 `send_log` 并把任务标成 sent —— 静默假成功，
//      比不发送更糟（运维会以为推送在工作）；
//   ② 并发批内索引错位：按 10 条切批后用**批内**下标去 `tasks[index]`，
//      第二批起会把别的任务标成已发送；
//   ③ 与线上模型脱节：读 `reminder_tasks`、写 `send_log`（线上都没有这两个集合），
//      也不认新的 `subscriptions`（一次订阅 = 可发一条的计数）。
//
// 现在的口径：
//   · 任务来源：`pushTasks` 集合（reminder-scanner 写入），status=queued 且已到 nextTryAt；
//   · 收件人：task.userId → `wxUsers/<userId>.openid`（**明文 openid** 才发得出去）；
//   · 模板：`_secrets` 的 subscribeDueRemind / subscribeMissedDose，按 task.purpose 取；
//   · 凭证：`_secrets` 的 wxAppId / wxAppSecret（密钥不落环境变量、不进 git）；
//   · 一次订阅=一条：发送前看 `subscriptions/<userId>:<tmplId>.remaining`，发成功 -1；
//     微信回 43101（未订阅/次数用完）时**以微信为准把计数归零**，不信客户端上报；
//   · 可重试：其它错误 → tries+1、5 分钟后重试，超过 MAX_TRIES 记 failed（不空转）。
//
// 本函数没有定时触发器：由调用方（定时器或其它云函数 callFunction）触发起一轮。
'use strict'

const cloud = require('wx-server-sdk')
const https = require('https')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const MAX_TRIES = 3
const BATCH = 20
const RETRY_DELAY_MS = 5 * 60 * 1000

function httpGet(url) {
  return new Promise(function (resolve, reject) {
    const req = https.get(url, { timeout: 15000 }, function (res) {
      let raw = ''
      res.on('data', function (c) { raw += c })
      res.on('end', function () {
        try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('返回不是 JSON: ' + String(raw).slice(0, 120))) }
      })
    })
    req.on('error', reject)
    req.on('timeout', function () { req.destroy(new Error('请求超时')) })
  })
}

function httpPost(url, body) {
  return new Promise(function (resolve, reject) {
    const payload = JSON.stringify(body)
    const req = https.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      timeout: 15000
    }, function (res) {
      let raw = ''
      res.on('data', function (c) { raw += c })
      res.on('end', function () {
        try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('返回不是 JSON: ' + String(raw).slice(0, 120))) }
      })
    })
    req.on('error', reject)
    req.on('timeout', function () { req.destroy(new Error('请求超时')) })
    req.write(payload)
    req.end()
  })
}

// _secrets 单例（微信凭据 + 订阅模板）。云函数在同环境内可直接读库，无需把密钥塞环境变量。
async function readSecrets(db) {
  const res = await db.collection('_secrets').doc('_singleton').get().catch(function () { return null })
  return (res && res.data) || {}
}

// access_token：进程内缓存（云函数实例复用），按 expires_in 提前 60 秒过期
let tokenCache = { value: '', expireAt: 0 }
async function accessToken(db) {
  const now = Date.now()
  if (tokenCache.value && tokenCache.expireAt > now + 60 * 1000) return tokenCache.value
  const sec = await readSecrets(db)
  const appid = String(sec.wxAppId || '')
  const secret = String(sec.wxAppSecret || '')
  if (!appid || !secret) throw new Error('未配置微信凭据（_secrets.wxAppId/wxAppSecret）')
  const r = await httpGet('https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=' +
    encodeURIComponent(appid) + '&secret=' + encodeURIComponent(secret))
  if (!r || !r.access_token) throw new Error('取 access_token 失败：' + JSON.stringify(r).slice(0, 160))
  tokenCache = { value: r.access_token, expireAt: now + (Number(r.expires_in) || 7200) * 1000 }
  return tokenCache.value
}

// 选一个真正能收的人（2026-11-03）：
//   ① 先看任务原本的收件人（建档人）；
//   ② 他没绑 openid / 没订阅次数时，退到"同一位家人的其他家庭成员"里找已订阅的人。
// 只发一条、只扣一个人的配额 —— 不制造重复推送，但"我订阅了却永远收不到"能修掉。
async function resolveRecipient(task, preferredUid, tmplId) {
  const tryOne = async function (uid) {
    const id = String(uid || '')
    if (!id) return null
    const wx = await db.collection('wxUsers').doc(id).get().catch(function () { return null })
    const openid = String(((wx && wx.data) || {}).openid || '')
    if (!openid) return null
    const subId = id + ':' + tmplId
    const sub = await db.collection('subscriptions').doc(subId).get().catch(function () { return null })
    const row = (sub && sub.data) || {}
    const remaining = Number(row.remaining) || 0
    if (remaining <= 0 || Number(row.blockedAt) > 0) return null
    return { uid: id, openid: openid, subId: subId, remaining: remaining }
  }

  const first = await tryOne(preferredUid)
  if (first) return first

  const elderId = String(task.elderId || '')
  if (!elderId) return null
  const e = await db.collection('elders').doc(elderId).get().catch(function () { return null })
  const row = (e && e.data) || {}
  const others = [String(row.ownerId || '')].concat((row.members || []).map(String)).filter(Boolean)
  for (const uid of others) {
    if (uid === String(preferredUid || '')) continue
    const hit = await tryOne(uid)
    if (hit) return hit
  }
  return null
}

exports.main = async (event) => {
  const db = cloud.database()
  const now = Date.now()
  const limit = Number(event && event.limit) || BATCH

  const sec = await readSecrets(db)
  const templates = {
    dueRemind: String(sec.subscribeDueRemind || ''),
    missedDose: String(sec.subscribeMissedDose || '')
  }

  // ⚠️ 到期条件必须写进查询（2026-10-26 修）。
  // 原写法是 `where({status:'queued'}).limit(20)` 之后再在内存里过滤 nextTryAt：
  // 一旦有 20 条任务因发送失败被推后 5 分钟重试，它们会**占满这 20 个名额**，
  // 内存过滤后 tasks=[]，函数直接返回「no-due-task」——
  // 此时新产生的到点任务排在它们后面，一条都发不出去（要等重试到期才恢复）。
  // 现在按 nextTryAt 升序取「已到期」的，既不会饿死新任务，也顺手保证先到期的先发。
  const _ = db.command
  const pending = await db.collection('pushTasks')
    .where({ status: 'queued', nextTryAt: _.lte(now) })
    .orderBy('nextTryAt', 'asc')
    .orderBy('createdAt', 'asc')
    .limit(limit)
    .get()
    .catch(function () { return { data: [] } })
  const tasks = (pending && pending.data) || []
  if (!tasks.length) return { ok: true, scanned: 0, sent: 0, skipped: 0, failed: 0, note: 'no-due-task' }

  let token = ''
  try {
    token = await accessToken(db)
  } catch (err) {
    // 拿不到令牌：一条都不发、**也不改任务状态**（下次再试），把原因带出去便于排障
    return { ok: false, scanned: tasks.length, sent: 0, skipped: 0, failed: 0, note: String(err.message || err).slice(0, 200) }
  }

  let sent = 0
  let skipped = 0
  let failed = 0
  const details = []

  for (const task of tasks) {
    const taskId = String(task.id || task._id || '')
    const userId = String(task.userId || '')
    const purpose = String(task.purpose || '')
    const tmplId = templates[purpose] || ''

    const mark = async function (patch) {
      await db.collection('pushTasks').doc(taskId).update({ data: Object.assign({ at: now }, patch) }).catch(function () {})
    }

    if (!tmplId) {
      // 模板未配置：明确记录，不假装成功（这正是旧版最大的问题）
      await mark({ status: 'no-template', note: '未配置模板 ' + purpose })
      skipped++
      details.push({ taskId: taskId, skip: 'no-template' })
      continue
    }

    // 发送前回查计划是否还有效（2026-11-03）：任务入队后，家人可能停用了计划、
    // 删了药或删了档案；以前照样会推「该吃药了」，点进去计划已经没了。
    const taskPlanId = String(task.planId || '')
    if (taskPlanId) {
      const planDoc = await db.collection('plans').doc(taskPlanId).get().catch(function () { return null })
      const plan = (planDoc && planDoc.data) || null
      if (!plan || plan.enabled === false) {
        await mark({ status: 'canceled', note: plan ? '计划已停用' : '计划已删除' })
        skipped++
        details.push({ taskId: taskId, skip: 'plan-inactive' })
        continue
      }
    }

    // 收件人解析（2026-11-03）：建档人收不到时，退到同一位家人里已订阅的其他成员。
    // blockedAt > 0 = 这条订阅被标记为「不要再发」（撤回授权 / 微信 43101），
    // 只看 remaining 不够 —— 撤回时配额可能还剩，必须认这个标记（在 resolveRecipient 里判）。
    const recipient = await resolveRecipient(task, userId, tmplId)
    if (!recipient) {
      await mark({ status: 'no-subscription' })
      skipped++
      details.push({ taskId: taskId, skip: 'no-recipient' })
      continue
    }
    const openid = recipient.openid
    const subId = recipient.subId
    const remaining = recipient.remaining
    const toFallback = recipient.uid !== userId

    let r = null
    try {
      r = await httpPost('https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=' + encodeURIComponent(token), {
        touser: openid,
        template_id: tmplId,
        page: String(task.page || 'pages/elder/today'),
        miniprogram_state: 'formal',
        lang: 'zh_CN',
        data: task.data || {}
      })
    } catch (err) {
      r = { errcode: -1, errmsg: String(err.message || err) }
    }

    if (r && Number(r.errcode) === 0) {
      sent++
      await db.collection('subscriptions').doc(subId).update({ data: { remaining: Math.max(0, remaining - 1), lastSendAt: now } }).catch(function () {})
      await mark({ status: 'sent', sentAt: now, toUid: recipient.uid, viaFallback: toFallback })
      details.push({ taskId: taskId, sent: true })
      continue
    }

    const code = Number((r && r.errcode) || -1)
    if (code === 43101) {
      // 微信说"用户没订阅/次数用完"：以微信为准归零，并把这条任务标成不可发
      await db.collection('subscriptions').doc(subId).set({
        data: { id: subId, userId: userId, templateId: tmplId, remaining: 0, lastAcceptAt: 0, lastSendAt: 0, blockedAt: now }
      }).catch(function () {})
      await mark({ status: 'no-subscription', errcode: code, errmsg: String((r && r.errmsg) || '').slice(0, 120) })
      skipped++
      details.push({ taskId: taskId, skip: 'wechat-43101' })
      continue
    }

    const tries = Number(task.tries) || 0
    const giveUp = tries + 1 >= MAX_TRIES
    failed++
    await mark({
      status: giveUp ? 'failed' : 'queued',
      tries: tries + 1,
      nextTryAt: giveUp ? 0 : now + RETRY_DELAY_MS,
      errcode: code,
      errmsg: String((r && r.errmsg) || '').slice(0, 160)
    })
    details.push({ taskId: taskId, errcode: code, tries: tries + 1 })
  }

  // 清理：终态任务（已发/不可发/失败）保留 7 天后删除，避免 pushTasks 无限增长。
  // 只删终态、只删够旧的、单轮最多 50 条；删除失败不影响本次发送结果。
  let cleaned = 0
  try {
    const _cmd = db.command
    const cutoff = now - 7 * 24 * 60 * 60 * 1000
    const stale = await db.collection('pushTasks')
      .where({ status: _cmd.in(['sent', 'no-openid', 'no-template', 'no-subscription', 'failed']) })
      .limit(50).get()
    for (const t of ((stale && stale.data) || [])) {
      const at = Number(t.at || t.sentAt || t.createdAt || 0)
      if (at && at < cutoff) {
        await db.collection('pushTasks').doc(String(t.id || t._id)).remove().catch(function () {})
        cleaned++
      }
    }
  } catch (err) {
    /* 清理失败不影响发送 */
  }

  return { ok: true, scanned: tasks.length, sent: sent, skipped: skipped, failed: failed, cleaned: cleaned, details: details }
}
