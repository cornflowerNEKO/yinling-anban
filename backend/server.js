// 银龄安伴 · 本地后端服务器（零依赖，Node 原生 http）
//
// 架构：复用 mock/ 引擎作为后端实现。
//   mock 层的 44 个 handler 本来就是「(data, params) => 结果」的纯函数，
//   对环境的唯一依赖是 wx.getStorageSync / setStorageSync / removeStorageSync 三个 API。
//   这里把三者替换为 JSON 文件读写，mock 引擎就直接成为真后端——
//   好处是口径 100% 一致：mock 模式与 HTTP 模式跑的是同一份业务代码，
//   永远不会出现「演示一套行为、后端另一套」的漂移。
//
// 响应包格式与 utils/request.js 的解包约定对齐：
//   成功: { code: 0, data: <负载>, message: 'ok' }   → request.js resolve(data)
//   业务失败（handler throw）: { code: 1, data: null, message: <文案> } → request.js toast(message)
//   未登记路由: HTTP 404 + { code: 404, message: '接口不存在' }
//
// 启动: node backend/server.js   （默认 127.0.0.1:3000，可用 PORT 环境变量覆盖）

'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')

const PORT = Number(process.env.PORT) || 3000
const HOST = process.env.HOST || '127.0.0.1'
const DATA_DIR = path.join(__dirname, 'data')
// DB_FILE 可用环境变量重定向（backend/smoke-http.js 用临时库自检，不污染正式数据）
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'db.json')

// ---------- wx storage 的 Node 实现（必须在 require('../mock/index') 之前挂好） ----------
// mock 层的 loadState / flushState / 一键删除都走这三个 API。
// 同步语义保持一致（wx.setStorageSync 本来就是同步的），文件只有一个，写代价可控。

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })

// 启动自检：清掉上次进程被强杀时遗留的 <DB_FILE>.tmp（该场景 JS 清理来不及执行）
removeStaleTmp()

const memCache = { value: undefined }

global.wx = {
  getStorageSync(key) {
    if (key !== 'mock_db_v1') return ''
    if (memCache.value !== undefined) return memCache.value
    try {
      memCache.value = fs.readFileSync(DB_FILE, 'utf8')
    } catch (err) {
      memCache.value = ''
    }
    return memCache.value
  },
  setStorageSync(key, value) {
    if (key !== 'mock_db_v1') return
    const prev = memCache.value
    // 内存缓存立刻生效：后续读一律命中内存，不等磁盘。
    // 磁盘写改成异步 + 串行化：原先的 fs.writeFileSync 是**阻塞**调用，
    // 单线程 Node 下会卡住事件循环——写盘期间其它请求全部排队，这正是
    // 「接口偶尔卡一下」的来源。异步写让请求立即返回，落盘在后台完成。
    memCache.value = value
    // 内容没变就不落盘：db.json 在项目目录内，而微信开发者工具监听整个项目目录。
    // 每次请求都重写会触发工具的热重载/重编译，表现为「点按钮要等一会页面才出来」
    // （2026-09-28 实测：老人端首页 15 秒轮询 → db.json 每分钟被重写 20+ 次，
    //   工具日志里对应 routeTo navigateTo / switchTab timeout）。
    // 只有真正改过数据（内容不同）才写盘，语义不变。
    if (value === prev) return
    scheduleDiskWrite(value)
  },
  removeStorageSync(key) {
    if (key !== 'mock_db_v1') return
    memCache.value = ''
    // 与写入共用串行队列，避免「删」与「写」乱序互相覆盖
    scheduleDiskWrite('')
  }
}

// 串行异步落盘：同一时刻只允许一个写操作在飞，新写请求只保留最后一次内容
// （更早的中间态没有落盘价值）。原子性仍靠 临时文件 + rename 保证。
//
// t1（F-T10-5）写入卫生：原子写的中间文件 <DB_FILE>.tmp 必须在**每一个出口**收干净——
//   写临时文件失败、rename 失败、Ctrl+C（SIGINT/SIGTERM）退出、以及上次被强杀后重启。
//   以前只在成功路径上消费掉它，失败/中断路径会留一片半截 JSON 在数据目录里。
let writePending = false
let writeNextContent = null
// 正在飞的临时文件路径：退出路径靠它做同步清理（异步回调未必来得及跑）
let tmpInFlight = null

function removeTmpAsync(file) {
  if (!file) return
  fs.unlink(file, function () {
    // 文件不存在或已被 rename 消费：无需处理
  })
}

function removeTmpSync(file) {
  if (!file) return
  try {
    fs.unlinkSync(file)
  } catch (err) {
    // 文件不存在：本就是期望状态
  }
}

// 进程被强杀（SIGKILL/断电/崩溃）时任何 JS 清理都来不及跑，唯一兜底是启动自检：
// <DB_FILE>.tmp 只对「正在写它的那个进程」有意义，因此启动时发现残留即可判定为残片。
function removeStaleTmp() {
  const stale = DB_FILE + '.tmp'
  try {
    if (fs.existsSync(stale)) {
      fs.unlinkSync(stale)
      console.log('[银龄安伴后端] 清理上次中断遗留的临时文件 ' + path.relative(process.cwd(), stale))
    }
  } catch (err) {
    // 清理失败不影响启动
  }
}

function scheduleDiskWrite(content) {
  writeNextContent = content
  if (writePending) return
  writePending = true
  drainWrite()
}

function drainWrite() {
  const content = writeNextContent
  writeNextContent = null
  const finish = function () {
    if (writeNextContent !== null) {
      // 写盘期间又有新内容进来：继续排空，保证最后一次写入一定落盘
      drainWrite()
      return
    }
    writePending = false
  }
  if (content === '') {
    // 清空：删库文件（不存在即已是空状态）
    fs.unlink(DB_FILE, function () {
      finish()
    })
    return
  }
  // 原子写：先写临时文件再 rename，进程中途被杀不会留下半个 JSON
  const tmp = DB_FILE + '.tmp'
  tmpInFlight = tmp
  fs.writeFile(tmp, content, function (err) {
    if (err) {
      // 写临时文件失败（磁盘满 / IO 错误 / 权限）：清掉半截临时文件再继续排空队列
      removeTmpAsync(tmp)
      if (tmpInFlight === tmp) tmpInFlight = null
      finish()
      return
    }
    fs.rename(tmp, DB_FILE, function (renameErr) {
      if (tmpInFlight === tmp) tmpInFlight = null
      // 替换失败：临时文件已无价值，同样立刻清掉，不留 .tmp 残片
      if (renameErr) removeTmpAsync(tmp)
      finish()
    })
  })
}

// 退出前把队列里最后一次待写内容同步刷盘，避免异步写还没落地就退出；
// 并且保证退出后不残留 <DB_FILE>.tmp（t1 F-T10-5）。
function flushDiskWriteSync() {
  const content = writeNextContent
  writeNextContent = null
  const inFlight = tmpInFlight
  const tmp = DB_FILE + '.tmp'
  try {
    if (inFlight) {
      // 有一次异步写正在飞，它写的就是 tmp 这个文件：此时再对同一路径做同步写/
      // 替换会与它互相踩（Windows 上还可能因句柄占用失败）。进程马上退出，这一次
      // 写注定不落地，只把它的临时文件收干净即可。
      removeTmpSync(inFlight)
      if (tmpInFlight === inFlight) tmpInFlight = null
      return
    }
    if (content === null) return
    if (content === '') {
      try {
        fs.unlinkSync(DB_FILE)
      } catch (err) {
        // 文件不存在
      }
      return
    }
    fs.writeFileSync(tmp, content)
    fs.renameSync(tmp, DB_FILE)
  } catch (err) {
    // 退出期写失败不影响退出流程；但中间文件必须清掉
    removeTmpSync(tmp)
  }
}

// require 顺序敏感：wx shim 就位后才能加载 mock 引擎（它会在模块加载期读一次缓存）
const mock = require('../mock/index')

// AI 调用层：配了 key 的 AI 路由走真实 AI，没配走 mock
const ai = require('./ai')

// ---------- HTTP 工具 ----------

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    // 小程序 wx.request 不受 CORS 约束，但留着便于浏览器联调工具直接访问
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS'
  })
  res.end(text)
}

function ok(res, data) {
  send(res, 200, { code: 0, data: data === undefined ? null : data, message: 'ok' })
}

function fail(res, status, code, message) {
  send(res, status, { code: code, data: null, message: String(message || '处理失败') })
}

// 请求体上限。base64 会把体积撑大约 4/3：一张 640×480 的压缩 jpg（约 60KB）
// 编码后约 80KB，一段 60 秒 mp3（约 240KB）约 320KB，都还在这个范围内。
// 超限时**必须明确报 413**：早前的实现直接 resolve({}) 把连接destroy，
// 请求方收到的是「空 body + 解析失败」，页面会显示成「没认出来」或「没问上」，
// 而真实原因是图片太大——这种静默降级最难查。
const MAX_BODY_BYTES = 8 * 1024 * 1024

function readBody(req) {
  return new Promise(function (resolve) {
    let buf = ''
    let over = false
    req.on('data', function (chunk) {
      if (over) return
      buf += chunk
      // 演示服务设个上限，防异常客户端把内存吃爆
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
    req.on('error', function () {
      if (!over) resolve({})
    })
  })
}

// ---------- 请求处理 ----------

async function handle(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'))
  const method = String(req.method || 'GET').toUpperCase()

  if (method === 'OPTIONS') {
    // CORS 预检（浏览器联调用）
    return send(res, 204, {})
  }

  if (url.pathname === '/health') {
    return ok(res, {
      status: 'ok',
      uptime: Math.round(process.uptime()),
      routes: mock.listRoutes().length,
      storage: fs.existsSync(DB_FILE) ? 'file' : 'seed',
      time: new Date().toISOString()
    })
  }

  // 可视化面板：浏览器打开 http://127.0.0.1:3000 即可看到服务状态 + 实时接口响应
  if (url.pathname === '/' || url.pathname === '/dashboard') {
    let html
    try {
      html = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8')
    } catch (err) {
      return fail(res, 500, 500, '面板文件缺失: dashboard.html')
    }
    // 把路由清单注入到页面（避免前端再发请求拿不到——listRoutes 不是 HTTP 端点）
    const routes = JSON.stringify(mock.listRoutes())
    html = html.replace('window.__ROUTES__ || []', routes)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }

  // api 层的 GET 会把 data 拼成 query string；POST/PUT/DELETE 走 JSON body
  let data = {}
  if (method === 'GET' || method === 'DELETE') {
    url.searchParams.forEach(function (value, key) {
      data[key] = value
    })
  }
  if (method !== 'GET') {
    const body = await readBody(req)
    // 请求体超限：说清楚是「照片/录音太大」，而不是让它掉进下面的空 body 分支
    if (body && body.__tooLarge) {
      return fail(res, 413, 413, '照片或录音太大了，请重新拍一张更小的、或按住话筒短一点说')
    }
    Object.assign(data, body)
  }
  // DELETE 也允许带 body（api 层 del(data) 的小程序端行为是拼 query，这里两者都兼容）

  // GET /api/ai/status —— 查询后端 AI 配置状态（前端设置页用，不暴露 key）
  if (url.pathname === '/api/ai/status' && method === 'GET') {
    return ok(res, ai.status())
  }

  // GET /api/app/settings —— 全局功能开关（客户端只读）
  // 开关值存在 mock 库（落 db.json）；ttsReady 取决于服务端 AI 配置，mock 层看不到，
  // 所以在这里补上：客户端据此决定是「真播报」还是「退回文字稿」。
  if (url.pathname === '/api/app/settings' && method === 'GET') {
    const settingsHandler = mock.match('GET', '/api/app/settings')
    const settings = settingsHandler ? await settingsHandler(data) : {}
    return ok(res, Object.assign({}, settings, { ttsReady: ai.status().tts.ready }))
  }

  // PUT /api/admin/app-settings —— 后台改开关（dashboard.html 用）
  // 两档鉴权：
  //   · 配了 ADMIN_TOKEN → 必须带 x-admin-token 且一致（后端开到局域网/公网时必须配）；
  //   · 没配 → 只允许本机回环访问（日常演示就是本机开面板，够用且不会被人从局域网改）。
  if (url.pathname === '/api/admin/app-settings' && method === 'PUT') {
    const expect = String(process.env.ADMIN_TOKEN || '')
    const got = String(req.headers['x-admin-token'] || '')
    const remote = String((req.socket && req.socket.remoteAddress) || '')
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
    if (expect ? got !== expect : !isLoopback) {
      return fail(res, 403, 403, expect ? '管理令牌不正确' : '未配置 ADMIN_TOKEN，只允许本机管理')
    }
    const putHandler = mock.match('PUT', '/api/app/settings')
    if (!putHandler) return fail(res, 404, 404, '接口不存在')
    try {
      const saved = await putHandler(data)
      mock.flushState()
      return ok(res, Object.assign({}, saved, { ttsReady: ai.status().tts.ready }))
    } catch (err) {
      return fail(res, 200, 1, err && err.message)
    }
  }

  // AI 路由拦截：配了 key 的 AI 接口走真实 AI，没配走 mock
  if (method === 'POST' && (
    url.pathname === '/api/ai/organize' ||
    url.pathname === '/api/ask/text' ||
    url.pathname === '/api/ask/voice' ||
    url.pathname === '/api/photo/recognize' ||
    url.pathname === '/api/tts'
  )) {
    try {
      // 档案上下文由 mock 层提供（带归属校验）：不做这一步的话，本地配了 key 时
      // 模型读到的是 mock 的同步实现，与云端 ctxProvider 行为不一致。
      const ctxProvider = function (elderId) {
        return mock.elderContextForAI({ elderId: elderId, __token: data.__token })
      }
      const aiResult = await ai.tryAI(method, url.pathname, data, mock, ctxProvider)
      if (aiResult !== null) {
        mock.flushState()
        return ok(res, aiResult)
      }
      // aiResult === null = 没配 key 或路由不匹配，继续走 mock handler
    } catch (err) {
      // AI 调用失败：走 code:1 业务错误，前端 toast 文案
      return fail(res, 200, 1, err && err.message)
    }
  }

  // 鉴权（t21 部署前的安全收口）：把 Authorization: Bearer xxx 里的 token 解析出来，
  // 注入 data.__token 供 handler 做「数据归属校验」。
  // 为什么放在这里而不是 mock 层：mock 模式（config.mock=true）不走 HTTP，
  // 小程序端请求被前端拦截直接进 handler，压根没有 Authorization 头；
  // 而本地也只有单用户、不存在越权面。所以鉴权的强度由 config.AUTHZ.ENFORCE
  // 按环境控制（dev/local 关、test/prod 开），两种模式共用同一套校验逻辑。
  const authHeader = String(req.headers.authorization || '')
  const bearer = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (bearer) data.__token = bearer

  const handler = mock.match(method, url.pathname)
  if (!handler) {
    return fail(res, 404, 404, '接口不存在: ' + method + ' ' + url.pathname)
  }

  try {
    const result = handler(data)
    // delay() 已经包过 Promise，但 handler 也可能直接返回值或自管 Promise——三者都接住
    const payload = (result && typeof result.then === 'function') ? await result : result
    // 进程退出前把 mock 层 debounce 中的落盘立刻冲掉（saveState 是 200ms 定时器）
    mock.flushState()
    return ok(res, payload)
  } catch (err) {
    // 业务错误（handler throw new Error('文案…')）：走 code:1，让小程序端 toast 文案
    return fail(res, 200, 1, err && err.message)
  }
}

const server = http.createServer(function (req, res) {
  // 请求日志：定位「点加减号跳首页」这类问题必须知道后端到底收到了什么。
  // 只打印 method + path（不含 body），避免把图片/音频的 base64 打到控制台刷屏。
  const t0 = Date.now()
  const url = new URL(req.url, 'http://x')
  const started = url.pathname
  res.on('finish', function () {
    console.log('[请求]', req.method, started, res.statusCode, (Date.now() - t0) + 'ms')
  })
  handle(req, res).catch(function (err) {
    fail(res, 500, 500, '服务器内部错误: ' + ((err && err.message) || err))
  })
})

server.listen(PORT, HOST, function () {
  console.log('[银龄安伴后端] http://' + HOST + ':' + PORT)
  console.log('[银龄安伴后端] 路由 ' + mock.listRoutes().length + ' 个 · /health 可探活 · 数据落 ' + path.relative(process.cwd(), DB_FILE))
})

// 退出兜底：把 debounce 里的最后一批写入冲盘（含异步队列中尚未落地的内容），
// 并保证退出后数据目录里不残留 <DB_FILE>.tmp（t1 F-T10-5）。
function shutdown() {
  try {
    mock.flushState()
  } catch (err) {
    // 忽略退出期错误
  }
  try {
    flushDiskWriteSync()
  } catch (err) {
    // 忽略退出期错误
  } finally {
    // 最后再兜一次：无论上面哪一步失败，正在飞的临时文件都要收干净
    removeTmpSync(tmpInFlight)
    tmpInFlight = null
  }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
