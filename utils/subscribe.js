// utils/subscribe.js —— 订阅消息（微信到点推送）的客户端入口
//
// 背景：小程序内的「提醒」只在**打开页面时**计算，老人不点开就什么都收不到；
// 订阅消息是唯一能把提醒推到微信的能力。而它是**一次性**的：用户同意一次 = 可发一条，
// 所以必须在**用户主动操作的时机**请求（比如他刚点了「提醒」），一进页面就弹会被拒。
//
// 模板 ID 从服务端取（GET /api/notify/subscribe 回传 templateId）：
// 这样"填一处"就够 —— 云库 `_secrets.subscribeDueRemind / subscribeMissedDose`
// （见 cloud/secrets.js 的说明），客户端与定时函数读的是同一份，不会漂移。
//
// ⚠️ 2026-10-12 修：原先所有分支都**静默 resolve**，页面既不提示也不刷新状态 ——
// 用户"同意后看不到任何变化"，根本分不清是没授权、模板没配、还是接口出错。
// 现在每次调用都返回可读的 `message`（给用户看）与 `debug`（含微信原始 errMsg，排障用），
// 由页面显示出来；任何失败仍然不抛，站内提醒不受影响。
'use strict'

const api = require('../api/index')

function seqText(remaining) {
  return remaining > 0 ? '（还可提醒 ' + remaining + ' 次）' : ''
}

// 请求订阅授权：keys 省略 = 请求全部已配置模板
// 返回 Promise<{ ok, reason?, message, accepted?, remaining?, results?, debug? }>
//   message 一律是**给用户看的一句话**，页面直接 tip.show 即可
//
// ⚠️ 2026-11-03 修（关键）：wx.requestSubscribeMessage 必须**由用户点击直接触发**。
// 旧写法在弹窗前先 await 一次 api.notify.subscribeState()（网络请求），
// 点击手势已经断开 —— 微信会以 "can only be invoked by user TAP gesture" 拒绝，
// 用户点「开启微信提醒」永远开不上，只能靠站内提醒（不打开小程序就收不到）。
// 现在：页面 onLoad/onShow 先 prefetch() 把模板列表取回来，点击时**同步**弹窗；
// 没预热的情况仍走一次网络（可能失败），但会顺手把缓存补上，下次点击就正常。
let cachedAt = 0
let cachedTemplates = null
let inflight = null
const PREFETCH_TTL = 5 * 60 * 1000

function cacheOf(state) {
  cachedTemplates = (state && state.templates) || []
  cachedAt = Date.now()
  return cachedTemplates
}

// 预热模板列表（不发任何授权弹窗，纯读接口）。
// 已新鲜就直接返回；有在途请求就复用它 —— 多个页面先后进入不会重复打同一个接口。
function prefetch() {
  if (freshTemplates()) return Promise.resolve(cachedTemplates)
  if (inflight) return inflight
  inflight = api.notify.subscribeState().then(function (state) {
    inflight = null
    return cacheOf(state)
  }, function () {
    inflight = null
    return cachedTemplates || []
  })
  return inflight
}

function freshTemplates() {
  if (cachedTemplates && Date.now() - cachedAt < PREFETCH_TTL) return cachedTemplates
  return null
}

// 真正的弹窗与记账：**同步**调用 requestSubscribeMessage（保持在点击调用栈里）
function askUser(templates, keys) {
  const configured = (templates || []).filter(function (t) { return t.configured && t.templateId })
  if (!configured.length) {
    return { ok: false, reason: 'not-configured', message: '微信提醒还没配置好，站内提醒照常' }
  }
  const wanted = configured.filter(function (t) {
    return !keys || !keys.length || keys.indexOf(t.key) > -1
  })
  const tmplIds = wanted.map(function (t) { return t.templateId })
  if (!tmplIds.length) return { ok: false, reason: 'not-configured', message: '微信提醒还没配置好，站内提醒照常' }
  if (typeof wx === 'undefined' || typeof wx.requestSubscribeMessage !== 'function') {
    return { ok: false, reason: 'unsupported', message: '当前微信版本不支持订阅提醒，请升级微信' }
  }
  return new Promise(function (resolve) {
    wx.requestSubscribeMessage({
      tmplIds: tmplIds,
      success: function (res) {
        // res 形如 { errMsg, [tmplId]: 'accept'|'reject'|'ban' }
        const results = {}
        tmplIds.forEach(function (id) { results[id] = (res && res[id]) || 'reject' })
        const accepted = tmplIds.filter(function (id) { return results[id] === 'accept' })
        const banned = tmplIds.filter(function (id) { return results[id] === 'ban' })
        // 上报给服务端记账（一次订阅=一条；计数以微信侧为最终裁决）
        // 先拿一次 wx.login 的 code：服务端据此把 openid 挂到当前账号（否则推送找不到人）
        const codeP = new Promise(function (resolve) {
          if (typeof wx === 'undefined' || typeof wx.login !== 'function') return resolve('')
          wx.login({
            success: function (r) { resolve((r && r.code) || '') },
            fail: function () { resolve('') }
          })
        })
        codeP.then(function (code) { return api.notify.subscribe(results, code) }).then(
          function (r) {
            const applied = (r && r.applied) || []
            const remaining = applied.length ? applied[0].remaining : 0
            // 记账后模板状态里的 remaining 变了：作废缓存，下次进页面重新取
            cachedAt = 0
            resolve({
              ok: accepted.length > 0,
              reason: accepted.length ? '' : (banned.length ? 'banned' : 'rejected'),
              accepted: accepted,
              remaining: remaining,
              results: results,
              message: accepted.length
                ? '已开启微信提醒' + seqText(remaining)
                : (banned.length ? '你在微信里关闭了本小程序的提醒，可到「设置 → 订阅消息」重新打开' : '没开启微信提醒，站内提醒照常')
            })
          },
          function (err) {
            // 服务端记账失败：**如实说**（此前这里静默，用户会以为没授权）
            resolve({
              ok: accepted.length > 0,
              reason: 'report-failed',
              accepted: accepted,
              results: results,
              debug: 'report: ' + String((err && err.message) || ''),
              message: accepted.length
                ? '微信已同意，但记录没同步成功（可再点一次提醒）'
                : '没开启微信提醒，站内提醒照常'
            })
          }
        )
      },
      fail: function (err) {
        const msg = String((err && err.errMsg) || '')
        // 20004 = 用户在微信里关掉了「接收订阅消息」总开关；20001/20002 = 模板 ID 或参数问题
        let human = '没开启微信提醒，站内提醒照常'
        if (msg.indexOf('20004') > -1) human = '你在微信里关闭了「接收订阅消息」，请到微信设置里打开'
        else if (msg.indexOf('20001') > -1 || msg.indexOf('20002') > -1) human = '订阅模板有误，微信拒绝了这次请求'
        else if (/cancel/i.test(msg)) human = '你取消了授权，站内提醒照常'
        else if (/TAP gesture/i.test(msg)) human = '没开启微信提醒（请再点一次按钮），站内提醒照常'
        resolve({ ok: false, reason: 'failed', debug: msg, message: human })
      }
    })
  })
}

function request(keys) {
  const ready = freshTemplates()
  if (ready) return Promise.resolve(askUser(ready, keys))
  // 没预热：只能先取一次状态。这条路可能因"非点击触发"被微信拒绝，
  // 但会把缓存补上，用户再点一次就正常（提示里也写了"请再点一次"）。
  return prefetch().then(function (templates) {
    return askUser(templates, keys)
  }, function (err) {
    // 连订阅状态都取不到（离线/未登录）：如实说，但绝不影响主流程
    return {
      ok: false,
      reason: 'state-unavailable',
      debug: String((err && err.message) || ''),
      message: '网络不太好，微信提醒没设置成功（站内提醒照常）'
    }
  })
}

// 测试用：清掉预热缓存（改过 config 里的模板 ID 后必须清，否则仍按旧列表判断）
function _resetPrefetch() {
  cachedTemplates = null
  cachedAt = 0
  inflight = null
}

module.exports = { request: request, prefetch: prefetch, _resetPrefetch: _resetPrefetch }
