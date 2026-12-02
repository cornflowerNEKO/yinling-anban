// cloud/server.js —— 云托管服务入口
//
// 和 backend/server.js 的关系：
//   · backend/server.js：**本地**后端，跑 mock 的同步 handler，数据落 db.json 文件
//   · cloud/server.js  ：**上云**入口，跑 cloud/handlers.js 的 async handler，数据落云数据库
// 两者 HTTP 契约（响应包装、CORS、body 上限、鉴权头）刻意保持一致，
// 小程序端 request.js 不需要区分自己连的是哪个。
//
// 数据层由 cloud/db.js 按环境自动选择：本地（无 TCB_ENV）走内存桩便于自测，
// 云托管（注入 TCB_ENV）走 @cloudbase/node-sdk 连真实云数据库。
'use strict'

const http = require('http')

const PORT = Number(process.env.PORT) || 3000
const HOST = process.env.HOST || '0.0.0.0' // 云托管需要监听 0.0.0.0

const router = require('./router')
const authz = require('../authz/index')
const ai = require('../backend/ai')

// ---------- HTTP 辅助（与 backend/server.js 同形）----------
function send(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS'
  })
  res.end(JSON.stringify(body))
}

function ok(res, data) {
  send(res, 200, { code: 0, data: data === undefined ? null : data, message: 'ok' })
}

function fail(res, status, code, message) {
  send(res, status, { code: code, data: null, message: String(message || '处理失败') })
}

const MAX_BODY_BYTES = 8 * 1024 * 1024

function readBody(req) {
  return new Promise(function (resolve) {
    let buf = ''
    let over = false
    req.on('data', function (chunk) {
      if (over) return
      buf += chunk
      if (buf.length > MAX_BODY_BYTES) {
        over = true
        buf = ''
        resolve({ __tooLarge: true })
        req.destroy()
      }
    })
    req.on('end', function () {
      if (over) return
      if (!buf) return resolve({})
      try {
        const parsed = JSON.parse(buf)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch (err) {
        resolve({})
      }
    })
    req.on('error', function () { if (!over) resolve({}) })
  })
}

// ---------- 请求处理 ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'))
  const method = String(req.method || 'GET').toUpperCase()

  if (method === 'OPTIONS') return send(res, 204, {})

  if (url.pathname === '/health') {
    return ok(res, {
      status: 'ok',
      uptime: Math.round(process.uptime()),
      routes: router.listRoutes().length,
      env: process.env.TCB_ENV ? 'cloud' : 'local-mem',
      authz: authz.enforce() ? 'enforced' : 'off',
      time: new Date().toISOString()
    })
  }

  // 入参：GET/DELETE 走 query，其余走 JSON body
  let data = {}
  if (method === 'GET' || method === 'DELETE') {
    url.searchParams.forEach(function (value, key) { data[key] = value })
  }
  if (method !== 'GET') {
    const body = await readBody(req)
    if (body && body.__tooLarge) {
      return fail(res, 413, 413, '照片或录音太大了，请重新拍一张更小的、或按住话筒短一点说')
    }
    Object.assign(data, body)
  }

  // 鉴权：把 Authorization: Bearer xxx 注入 data.__token，供 handler 校验数据归属。
  // 云托管环境会把请求头原样透传，所以这里与本地后端是同一套解析方式。
  const authHeader = String(req.headers.authorization || '')
  const bearer = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (bearer) data.__token = bearer

  // PUT /api/admin/app-settings —— 后台改功能开关（管理令牌鉴权，不走用户登录态）
  // 必须放在用户鉴权之前：管理面板拿的是 ADMIN_TOKEN，不是小程序的 token。
  if (method === 'PUT' && url.pathname === '/api/admin/app-settings') {
    const expect = String(process.env.ADMIN_TOKEN || '')
    const got = String(req.headers['x-admin-token'] || '')
    if (!expect) return fail(res, 403, 403, '未配置 ADMIN_TOKEN，不接受后台改设置')
    if (got !== expect) return fail(res, 403, 403, '管理令牌不正确')
    try {
      const handlers = require('./handlers')
      const saved = await handlers.appSettingsUpdate({ ttsEnabled: data.ttsEnabled })
      return ok(res, { ttsEnabled: !!saved.ttsEnabled, ttsReady: ai.status().tts.ready })
    } catch (err) {
      return fail(res, 200, 1, err && err.message)
    }
  }

  // 未登录直接挡在路由之前（公开路径除外）。
  // 放在这里而不是每个 handler 内部，是为了**让未登录请求连「接口是否存在」都探不到**：
  // 否则未登录者可以用 404 与 403 的差异探出哪些接口存在。
  if (authz.enforce() && !data.__token && !authz.isPublicPath(url.pathname)) {
    return fail(res, 401, 401, authz.textOf('no-token'))
  }

  // GET /api/app/settings —— 全局功能开关（客户端只读）
  if (method === 'GET' && url.pathname === '/api/app/settings') {
    try {
      const handlers = require('./handlers')
      const settings = await handlers.appSettingsGet()
      return ok(res, { ttsEnabled: settings.ttsEnabled !== false, ttsReady: ai.status().tts.ready })
    } catch (err) {
      return fail(res, 200, 1, err && err.message)
    }
  }

  // AI 路由：配了 key 走真实模型，没配回落 mock 实现
  if (method === 'POST' && (
    url.pathname === '/api/ai/organize' ||
    url.pathname === '/api/ask/text' ||
    url.pathname === '/api/ask/voice' ||
    url.pathname === '/api/photo/recognize' ||
    url.pathname === '/api/ask/image' ||
    url.pathname === '/api/tts'
  )) {
    try {
      // 与 cloud/app.js 对齐（2026-11-02）：
      // ① AI 路由绕过了 router 的包装 → 必须自己校验登录，否则未登录也能烧模型额度；
      // ② 健康信息授权撤回后，问答/识药/看图一律停用（/api/tts 只念文字，不拦）；
      // ③ ctxProvider 必须传：不传的话模型拿不到档案上下文，只能答"档案里没有药品"。
      const handlers = require('./handlers')
      await handlers.assertLoggedIn(data || {})
      if (url.pathname !== '/api/tts') {
        if (url.pathname === '/api/ask/voice') await handlers.requireVoiceConsent(data)
        await handlers.requireHealthConsent(data)
      }
      const ctxProvider = function (elderId) {
        return handlers.elderContextForAI({ elderId: elderId, __token: data.__token })
      }
      const aiResult = await ai.tryAI(method, url.pathname, data, require('../mock/index'), ctxProvider)
      if (aiResult !== null) return ok(res, aiResult)
    } catch (err) {
      return fail(res, 200, 1, err && err.message)
    }
  }

  const handler = router.match(method, url.pathname)
  if (!handler) return fail(res, 404, 404, '接口不存在: ' + method + ' ' + url.pathname)

  try {
    const result = handler(data)
    const payload = (result && typeof result.then === 'function') ? await result : result
    return ok(res, payload)
  } catch (err) {
    // 业务错误与鉴权错误都走 code:1 + 可读文案（前端统一 toast）
    const status = err && err.code === 403 ? 403 : 200
    return fail(res, status, (err && err.code) || 1, err && err.message)
  }
}

const server = http.createServer(function (req, res) {
  const t0 = Date.now()
  const pathname = new URL(req.url, 'http://x').pathname
  res.on('finish', function () {
    console.log('[cloud]', req.method, pathname, res.statusCode, (Date.now() - t0) + 'ms')
  })
  handle(req, res).catch(function (err) {
    fail(res, 500, 500, '服务器内部错误: ' + ((err && err.message) || err))
  })
})

if (require.main === module) {
  server.listen(PORT, HOST, function () {
    console.log('[银龄安伴 · 云托管] http://' + HOST + ':' + PORT)
    console.log('[银龄安伴 · 云托管] 路由 ' + router.listRoutes().length + ' 个 · 鉴权 ' + (authz.enforce() ? '已启用' : '未启用（本地）'))
  })
}

module.exports = { handle: handle, router: router }
