// cloud/app.js —— 请求分发的**核心逻辑**（与运行环境无关）
//
// 为什么单独抽这一层：
//   同一个后端要跑在两种形态上——
//     · 本地/云托管：一个常驻的 Node HTTP 服务（cloud/server.js）
//     · 微信云函数：平台把 HTTP 请求包成 event 传进来（cloudfunctions/api/index.js）
//   两者的「传输层」不同，但「业务分发」完全一样（路由、鉴权、响应包装）。
//   把分发逻辑抽成纯函数，两个入口各自做一层薄适配，避免两份实现漂移。
//
// 输入 dispatchRequest({ method, pathname, query, headers, body })
// 输出 { statusCode, payload }   —— payload 即 { code, data, message } 结构
'use strict'

const router = require('./router')
const authz = require('../authz/index')
const ai = require('../backend/ai')
const config = require('../config/index')
const secrets = require('./secrets')

const MAX_BODY_BYTES = 8 * 1024 * 1024

function ok(data) {
  return { code: 0, data: data === undefined ? null : data, message: 'ok' }
}
function fail(code, message) {
  return { code: code, data: null, message: String(message || '处理失败') }
}

// 请求体大小校验（base64 图片会撑大约 4/3，这里挡明显异常的请求）
function bodyTooLarge(body) {
  try {
    return JSON.stringify(body).length > MAX_BODY_BYTES
  } catch (err) {
    return false
  }
}

async function dispatchRequest(req) {
  // 会话密钥（签名密钥 + 微信凭据）冷启动装载一次：不写进入库的 cloudbaserc.json，
  // 见 cloud/secrets.js。放在最前面，保证后续鉴权判定拿到的就是最终配置。
  await secrets.ensureSecrets()

  const method = String((req && req.method) || 'GET').toUpperCase()
  const pathname = String((req && req.pathname) || '/')
  const headers = (req && req.headers) || {}
  let data = {}

  // 入参：GET/DELETE 走 query，其余走 body
  if (method === 'GET' || method === 'DELETE') {
    data = Object.assign({}, (req && req.query) || {})
  } else {
    const body = (req && req.body) || {}
    if (bodyTooLarge(body)) {
      return { statusCode: 413, payload: fail(413, '照片或录音太大了，请重新拍一张更小的、或按住话筒短一点说') }
    }
    data = Object.assign({}, body)
  }

  if (pathname === '/health') {
    // 写能力自检（2026-10-12 加）：曾经踩到"新集合写不进去但错误被吞掉"，
    // 结果排障时只能靠猜。这里真的写一条心跳文档进一个普通集合（非下划线开头），
    // 把「云端能不能创建并写入集合」变成一次 /health 就能看到的事实。
    let writeProbe = 'skipped'
    try {
      const handlers = require('./handlers')
      writeProbe = await handlers.healthWriteProbe()
    } catch (err) {
      writeProbe = 'failed: ' + String((err && err.message) || err).slice(0, 120)
    }
    return {
      statusCode: 200,
      payload: ok({
        status: 'ok',
        writes: writeProbe,
        uptime: Math.round((typeof process !== 'undefined' && process.uptime) ? process.uptime() : 0),
        routes: router.listRoutes().length,
        env: (typeof process !== 'undefined' && process.env && (process.env.TCB_ENV || process.env.CLOUDBASE_ENV_ID)) || 'unknown',
        authz: authz.enforce() ? 'enforced' : 'off',
        // 会话形态：signed = 已配置签名密钥（线上应有）；legacy = 未配置，只认旧明文 token
        session: authz.allowLegacy() ? 'legacy' : 'signed',
        // 微信身份是否可用（code2session 凭据是否到位）；不含任何密钥内容
        wxLogin: (config.SESSION && config.SESSION.WX_APPID && config.SESSION.WX_APPSECRET) ? 'configured' : 'missing',
        // AI 三组是否就绪（只报布尔，不含 key/baseUrl）
        ai: ai.status(),
        // 时区诊断（2026-10-12 加）：提醒/漏服/额度重置全按"日期 + HH:mm"算，
        // 云函数时区一旦不是 Asia/Shanghai，全天时间点会整体偏移（例如偏 8 小时）。
        tz: (function () {
          const d = new Date()
          const p = function (n) { return n < 10 ? '0' + n : '' + n }
          return {
            env: (typeof process !== 'undefined' && process.env && process.env.TZ) || '',
            resolved: (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch (err) { return '' } })(),
            offsetMin: d.getTimezoneOffset(),
            localNow: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
          }
        })()
      })
    }
  }

  // 鉴权：把 Authorization: Bearer xxx 里的 token 注入 data.__token
  const authHeader = String(headers.authorization || headers.Authorization || '')
  const bearer = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (bearer) data.__token = bearer

  // PUT /api/admin/app-settings —— 后台改功能开关（管理令牌鉴权，不走用户登录态）
  // 必须放在用户鉴权之前：管理面板拿的是 ADMIN_TOKEN，不是小程序的 token。
  // 云上要求必须配置 ADMIN_TOKEN 环境变量；没配就不给改（宁可关着，也不能让任何人改）。
  if (method === 'PUT' && pathname === '/api/admin/app-settings') {
    const expect = String((typeof process !== 'undefined' && process.env && process.env.ADMIN_TOKEN) || '')
    const got = String(headers['x-admin-token'] || headers['X-Admin-Token'] || '')
    if (!expect) return { statusCode: 403, payload: fail(403, '未配置 ADMIN_TOKEN，云端不接受后台改设置') }
    if (got !== expect) return { statusCode: 403, payload: fail(403, '管理令牌不正确') }
    const handlers = require('./handlers')
    const saved = await handlers.appSettingsUpdate({ ttsEnabled: data.ttsEnabled })
    return { statusCode: 200, payload: ok({ ttsEnabled: !!saved.ttsEnabled, ttsReady: ai.status().tts.ready }) }
  }

  // 未登录 / token 无效 / 已过期，一律在路由之前挡成 401（公开路径除外）：
  //   · 统一 401 让客户端走「重登 + 重试」那条路（utils/request.js 的 401 分支）；
  //   · 也避免用 404/403 的差异探出接口是否存在。
  // 注意顺序：先验签再判空——伪造的 token 必须与「没带 token」得到同样干脆的拒绝。
  if (authz.enforce() && !authz.isPublicPath(pathname)) {
    const verdict = authz.verifyToken(data.__token)
    if (!verdict.ok) {
      const reason = verdict.reason === 'expired'
        ? 'expired'
        : (verdict.reason === 'bad-sign' || verdict.reason === 'bad-token' ? 'bad-token' : 'no-token')
      return { statusCode: 401, payload: fail(401, authz.textOf(reason)) }
    }
  }

  // AI 路由：配了 key 走真实模型，没配回落 mock
  //
  // 2026-10-12 上云修正（个人主体上线配套）：
  //   ① 建了**真实档案上下文**再交给模型：mock 在云端是空库，原先喂给模型的档案永远是"空"，
  //      于是线上问答恒回「档案里还没有录入药品」。ctxProvider 从云库取数并做归属校验。
  //   ② /api/ai/status 改由 backend/ai.js 的真实配置回答（原先回落 mock，恒报 ready:false，
  //      页面据此永远显示"未接入"，与实际是否配置无关）。
  if (method === 'GET' && pathname === '/api/ai/status') {
    return { statusCode: 200, payload: ok(ai.status()) }
  }
  // GET /api/app/settings —— 全局功能开关（客户端只读）
  // 开关值存在云库 settings/_app；ttsReady 由服务端 AI 配置决定，客户端据此决定
  // 是「真播报」还是「退回文字稿」。
  if (method === 'GET' && pathname === '/api/app/settings') {
    const handlers = require('./handlers')
    const settings = await handlers.appSettingsGet()
    return {
      statusCode: 200,
      payload: ok({ ttsEnabled: settings.ttsEnabled !== false, ttsReady: ai.status().tts.ready })
    }
  }
  if (method === 'POST' && (
    pathname === '/api/ai/organize' ||
    pathname === '/api/ask/text' ||
    pathname === '/api/ask/voice' ||
    pathname === '/api/ask/image' ||
    pathname === '/api/photo/recognize' ||
    pathname === '/api/tts'
  )) {
    try {
      const handlers = require('./handlers')
      // 登录前置（2026-10-26）：AI 路由在这段里**绕过了 router 的 handler 包装**，
      // 所以不写这一句就是「未登录也能调模型」。模型调用与语音合成都按次计费，
      // 等于给所有人开了一个免费入口；顺带保证未登录时得到的是「请先登录」而不是
      // 「健康信息授权已撤回」这种把人往错方向引的话。
      await handlers.assertLoggedIn(data || {})
      // 健康信息授权闸门（F-F02）：撤回 / 建档时选「暂不填」→ AI 整理、档案问答、拍照识药一律停用。
      // 播报（/api/tts）只念文字、不读健康信息，不拦。
      // ⚠️ 这条闸门以前只在 mock 层有，云端漏了 —— 真机上"页面说已撤回、AI 照样能用"。
      if (pathname !== '/api/tts') {
        // 语音提问额外过一道「麦克风授权是否被明确撤回」（voice_input）：
        // 撤回之后服务端不该再接收音频，否则撤回只是页面上的一个字。
        if (pathname === '/api/ask/voice') await handlers.requireVoiceConsent(data)
        await handlers.requireHealthConsent(data)
      }
      const ctxProvider = function (elderId) {
        return handlers.elderContextForAI({ elderId: elderId, __token: data.__token })
      }
      const mockModule = require('../mock/index')
      const aiResult = await ai.tryAI(method, pathname, data, mockModule, ctxProvider)
      if (aiResult !== null) return { statusCode: 200, payload: ok(aiResult) }
      // tryAI 返回 null = 没配对应的模型（或语音无音频等回落情形）。
      // ⚠️ 这里必须回落 mock 的同名 handler（backend/server.js 正是这么做的）——
      // 直接落到下面的 router 会 404：/api/ask/* 等 AI 端点没注册在云路由表里。
      // 用户反馈「语音无法使用」的根因就是这条 404（2026-10-27 修）。
      const mockFallback = mockModule.match(method, pathname)
      if (mockFallback) {
        const mockResult = await mockFallback(data)
        mockModule.flushState && mockModule.flushState()
        return { statusCode: 200, payload: ok(mockResult) }
      }
    } catch (err) {
      // 带上业务码（40301 = 授权已撤回），客户端据此给「去重新同意」而不是「网络不好，重试」
      return { statusCode: 200, payload: fail((err && err.code) || 1, err && err.message) }
    }
  }

  const handler = router.match(method, pathname)
  if (!handler) {
    return { statusCode: 404, payload: fail(404, '接口不存在: ' + method + ' ' + pathname) }
  }

  try {
    const result = handler(data)
    const payload = (result && typeof result.then === 'function') ? await result : result
    return { statusCode: 200, payload: ok(payload) }
  } catch (err) {
    // 业务错误与鉴权错误都走 code + 可读文案（前端统一 toast）
    const status = err && err.code === 403 ? 403 : (err && err.code === 401 ? 401 : 200)
    return { statusCode: status, payload: fail((err && err.code) || 1, err && err.message) }
  }
}

module.exports = {
  dispatchRequest: dispatchRequest,
  MAX_BODY_BYTES: MAX_BODY_BYTES
}
