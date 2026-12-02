// ============================================================
// tools/verify-t5.js —— 独立验证套件（verifier / t5）
//
// 定位：这不是 page-smoke.js 的补充，而是**独立实现**的一套桩与断言，用于对 t4 的
// 修复做复验。与 tools/page-smoke.js 的差别（刻意保留，避免「自己验自己」）：
//   1) wx 跳转桩按真机语义建模：redirectTo 跳 tabBar 页必失败、switchTab 带 query 必失败、
//      navigateBack 在栈只有 1 层时失败 —— t2 P1/P11 的原始 bug 才会真正暴露。
//   2) 请求计数打在 mock.match 上（request.js 的 mock 分支入口），
//      而不是包 api 方法，页面绕过 api 直接 require request 也会被计到。
//   3) 定时器用「存活句柄集合」度量：页面 unload 后必须归零。
//   4) 每条断言以 finding 编号命名（V-<finding>-n），报告里可直接回指。
//
// 用法：node tools/verify-t5.js   （退出码 0 = 全部断言通过）
// ============================================================
'use strict'

const path = require('path')
const fs = require('fs')

const ROOT = path.join(__dirname, '..')
const rawSetTimeout = setTimeout

// ---------- 结果收集 ----------
const failures = []
const residualProbes = []
// 已关闭的探针：不删除记录，改成「已关闭的证据」打在运行输出里（t17：原 R-T10-1）
const closedProbes = []
let pass = 0
const names = []
function ok(name, cond, extra) {
  names.push(name)
  if (cond) {
    pass += 1
    return true
  }
  failures.push(name + (extra === undefined ? '' : '  →  ' + JSON.stringify(extra)))
  return false
}
function section(title) {
  console.log('\n## ' + title)
}
const sleep = function (ms) {
  return new Promise(function (r) { rawSetTimeout(r, ms === undefined ? 400 : ms) })
}
const row = function (label, value) { console.log('  · ' + label + '：' + value) }

// ---------- 静态读取工具 ----------
function src(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8') }
function exists(rel) { return fs.existsSync(path.join(ROOT, rel)) }
function lines(rel) { return src(rel).split(/\r?\n/) }
function walk(dir, exts, out) {
  out = out || []
  const full = path.join(ROOT, dir)
  if (!fs.existsSync(full)) return out
  fs.readdirSync(full, { withFileTypes: true }).forEach(function (ent) {
    const rel = dir + '/' + ent.name
    if (ent.isDirectory()) walk(rel, exts, out)
    else if (exts.some(function (e) { return ent.name.endsWith(e) })) out.push(rel)
  })
  return out
}
// 去掉行注释后的源码：静态断言不应该被注释里的「旧写法」误伤
function code(rel) {
  return lines(rel).map(function (t) { return t.replace(/\/\/.*$/, '') }).join('\n')
}
// 字号/热区 token 解引用：styles/variables.wxss 里 --touch-min: 88rpx
let TOKENS = null
function tokens() {
  if (TOKENS) return TOKENS
  TOKENS = {}
  const re = /--([a-z-]+)\s*:\s*(\d+(?:\.\d+)?)rpx/g
  let m
  const text = src('styles/variables.wxss')
  while ((m = re.exec(text)) !== null) TOKENS[m[1]] = Number(m[2])
  return TOKENS
}
// 在一条 CSS 声明里找「热区高度」，支持 token 写法
function hotArea(rel, selectorRe) {  const text = src(rel)
  const rules = text.match(new RegExp(selectorRe + '\\s*\\{[^}]*\\}', 'g')) || []
  for (let i = 0; i < rules.length; i += 1) {
    const m = rules[i].match(/(?:min-)?height\s*:\s*(?:var\(--([a-z-]+)\)|(\d+)rpx)/)
    if (!m) continue
    const value = m[1] ? tokens()[m[1]] : Number(m[2])
    if (value !== undefined && value >= 88) return value
  }
  return null
}
// 在一条 CSS 声明里找「字号」，支持 token 写法（值按 rpx 返回）
function fontSizeOf(rel, selectorRe) {
  const text = src(rel)
  const rules = text.match(new RegExp(selectorRe + '\\s*\\{[^}]*\\}', 'g')) || []
  for (let i = 0; i < rules.length; i += 1) {
    const m = rules[i].match(/font-size\s*:\s*(?:var\(--([a-z-]+)\)|(\d+(?:\.\d+)?)(rpx|px))/)
    if (!m) continue
    if (m[1]) return tokens()[m[1]]
    const value = Number(m[2])
    return m[3] === 'px' ? value * 2 : value
  }
  return null
}
function grepCount(files, re) {
  let n = 0
  files.forEach(function (f) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8')
    const m = text.match(re)
    if (m) n += m.length
  })
  return n
}
// WCAG 2.x 相对亮度 / 对比度（自己实现，不复用被测项目的任何代码）
function lum(hex) {
  const c = [1, 3, 5].map(function (i) { return parseInt(hex.substr(i, 2), 16) / 255 })
  const lin = c.map(function (v) { return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}
function contrast(a, b) {
  const l1 = lum(a)
  const l2 = lum(b)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

// ---------- 世界状态 ----------
let store = {}
let calls = []
let reqLog = []
let warnLog = []
let stack = []
let modalResponder = null
let chooseImpl = null
const liveTimers = new Set()
const liveIntervals = new Set()
let createdTimerOrder = []
const recorder = { stops: [], errors: [] }
let appObj = null
let TABBAR = []

function defaultModal(o) {
  if (o && typeof o.success === 'function') o.success({ confirm: true, cancel: false })
}
function routeOf(url) { return String(url || '').split('?')[0] }
function queryOf(url) {
  const q = String(url || '').split('?')[1]
  const out = {}
  if (!q) return out
  q.split('&').forEach(function (pair) {
    const kv = pair.split('=')
    out[kv[0]] = decodeURIComponent(kv[1] === undefined ? '' : kv[1])
  })
  return out
}
function isTabBar(url) { return TABBAR.indexOf(routeOf(url)) > -1 }
function pushStack(url) { stack.push({ route: routeOf(url), options: queryOf(url) }) }
function navOk(o) { if (o && typeof o.success === 'function') o.success({ errMsg: 'ok' }) }
function navFail(o, msg) { if (o && typeof o.fail === 'function') o.fail({ errMsg: msg }) }

global.wx = {
  getStorageSync(k) { return k in store ? store[k] : '' },
  setStorageSync(k, v) { store[k] = v },
  removeStorageSync(k) { delete store[k] },
  getStorageInfoSync() { return { keys: Object.keys(store) } },
  showLoading() {},
  hideLoading() {},
  showToast(o) { calls.push({ api: 'showToast', title: (o && o.title) || '' }) },
  showModal(o) {
    calls.push({ api: 'showModal', title: (o && o.title) || '' })
    ;(modalResponder || defaultModal)(o)
  },
  navigateTo(o) {
    calls.push({ api: 'navigateTo', url: (o && o.url) || '' })
    if (stack.length >= 10) return navFail(o, 'navigateTo:fail webview count limit exceed')
    pushStack(o && o.url)
    navOk(o)
  },
  redirectTo(o) {
    const url = (o && o.url) || ''
    calls.push({ api: 'redirectTo', url: url })
    // 真机语义：redirectTo 不能跳 tabBar 页（t2 P1 的根因）
    if (isTabBar(url)) return navFail(o, 'redirectTo:fail can not redirectTo a tabbar page')
    if (stack.length) stack.pop()
    pushStack(url)
    navOk(o)
  },
  reLaunch(o) {
    calls.push({ api: 'reLaunch', url: (o && o.url) || '' })
    stack = []
    pushStack(o && o.url)
    navOk(o)
  },
  switchTab(o) {
    const url = (o && o.url) || ''
    calls.push({ api: 'switchTab', url: url })
    // 真机语义：switchTab 不接受参数、只能跳 tabBar 页
    if (url.indexOf('?') > -1) return navFail(o, 'switchTab:fail url should not contain params')
    if (!isTabBar(url)) return navFail(o, 'switchTab:fail can not switch to no-tabBar page')
    stack = []
    pushStack(url)
    navOk(o)
  },
  navigateBack(o) {
    const delta = (o && o.delta) || 1
    calls.push({ api: 'navigateBack', delta: delta })
    if (stack.length <= 1) return navFail(o, 'navigateBack:fail cannot navigate back at first page')
    stack = stack.slice(0, Math.max(1, stack.length - delta))
    navOk(o)
  },
  setNavigationBarTitle() {},
  stopPullDownRefresh() {},
  openSetting(o) { calls.push({ api: 'openSetting' }); navOk(o) },
  authorize(o) { calls.push({ api: 'authorize', scope: o && o.scope }); if (o && o.success) o.success({}) },
  getUserProfile(o) { if (o && o.success) o.success({ userInfo: {} }) },
  login(o) { if (o && o.success) o.success({ code: 'audit-code' }) },
  scanCode(o) { calls.push({ api: 'scanCode' }); if (o && o.fail) o.fail({ errMsg: 'cancel' }) },
  reportAnalytics() {},
  makePhoneCall(o) { calls.push({ api: 'makePhoneCall', phoneNumber: o && o.phoneNumber }) },
  chooseMedia(o) {
    calls.push({ api: 'chooseMedia', sourceType: (o && o.sourceType) || [] })
    ;(chooseImpl || function () {})(o)
  },
  getRecorderManager() {
    // 真机上录音管理器是单例：监听器数量必须可观测（t2 P9）
    return {
      onStop(fn) { recorder.stops.push(fn) },
      offStop(fn) {
        if (fn) recorder.stops = recorder.stops.filter(function (f) { return f !== fn })
        else recorder.stops = []
      },
      onError(fn) { recorder.errors.push(fn) },
      offError(fn) {
        if (fn) recorder.errors = recorder.errors.filter(function (f) { return f !== fn })
        else recorder.errors = []
      },
      start() {},
      stop() {
        // mock 转写：立刻回一个 1.2 秒的录音
        recorder.stops.slice().forEach(function (fn) { fn({ duration: 1200 }) })
      }
    }
  },
  onKeyboardHeightChange() {},
  request() {
    throw new Error('verify-t5: 页面不应直接发 wx.request（mock 模式下所有请求都该命中 mock.match）')
  }
}
global.getApp = function () { return appObj }
global.getCurrentPages = function () { return stack.slice() }

// 定时器：登记存活句柄，用于「离开页面后定时器数量 = 0」的度量
const rawClearTimeout = clearTimeout
const rawSetInterval = setInterval
const rawClearInterval = clearInterval
global.setTimeout = function (fn, ms) {
  let id
  const wrapped = function () {
    liveTimers.delete(id)
    return fn.apply(this, arguments)
  }
  id = rawSetTimeout(wrapped, ms)
  liveTimers.add(id)
  createdTimerOrder.push(id)
  return id
}
global.clearTimeout = function (id) {
  liveTimers.delete(id)
  return rawClearTimeout(id)
}
global.setInterval = function (fn, ms) {
  const id = rawSetInterval(fn, ms)
  liveIntervals.add(id)
  return id
}
global.clearInterval = function (id) {
  liveIntervals.delete(id)
  return rawClearInterval(id)
}

let capturedPage = null
let capturedComponent = null
global.Page = function (o) { capturedPage = o }
global.Component = function (o) { capturedComponent = o }
const PAGES = []

function loadPage(rel) {
  const full = path.join(ROOT, rel)
  delete require.cache[require.resolve(full)]
  capturedPage = null
  require(full)
  if (!capturedPage) throw new Error(rel + ' 未调用 Page()')
  return capturedPage
}
function loadComponent(rel) {
  const full = path.join(ROOT, rel)
  delete require.cache[require.resolve(full)]
  capturedComponent = null
  require(full)
  if (!capturedComponent) throw new Error(rel + ' 未调用 Component()')
  const inst = Object.assign({}, capturedComponent.methods || {})
  inst.data = JSON.parse(JSON.stringify(capturedComponent.data || {}))
  inst.setData = function (patch) {
    const that = this
    Object.keys(patch || {}).forEach(function (k) { setPath(that.data, k, patch[k]) })
  }
  inst.triggerEvent = function () {}
  return inst
}
function setPath(obj, key, value) {
  const parts = String(key).replace(/\[(\d+)\]/g, '.$1').split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i]
    if (cur[p] === undefined || cur[p] === null) cur[p] = {}
    cur = cur[p]
  }
  cur[parts[parts.length - 1]] = value
}
function instantiate(options, label) {
  const inst = Object.assign({}, options)
  inst.data = JSON.parse(JSON.stringify(options.data || {}))
  inst.__label = label
  inst.__setData = 0
  inst.__setDataKeys = []
  inst.setData = function (patch, cb) {
    inst.__setData += 1
    inst.__setDataKeys.push(Object.keys(patch || {}).join(','))
    Object.keys(patch || {}).forEach(function (k) { setPath(inst.data, k, patch[k]) })
    if (typeof cb === 'function') cb()
  }
  return inst
}
function page(rel, label) {
  const inst = instantiate(loadPage(rel), label || rel)
  PAGES.push(inst)
  return inst
}

let world = null
function reset() {
  store = {}
  calls = []
  reqLog = []
  warnLog = []
  stack = [{ route: 'pages/index/index', options: {} }]
  modalResponder = null
  chooseImpl = null
  liveTimers.clear()
  liveIntervals.clear()
  createdTimerOrder = []
  recorder.stops = []
  recorder.errors = []
  PAGES.length = 0
  appObj = { globalData: {}, setSession() {} }
  TABBAR = JSON.parse(src('app.json')).tabBar.list.map(function (i) { return '/' + i.pagePath })
  Object.keys(require.cache).forEach(function (k) {
    if (k.indexOf(ROOT) === 0) delete require.cache[k]
  })
  const config = require(path.join(ROOT, 'config/index.js'))
  config.mock = true
  // 归属鉴权钉成「本地 mock 形态」（关），理由见 tools/smoke-test.js 同位置的长注释：
  // 装了 global.wx → ENV 被判成 'prod' → ENFORCE 自动打开，而 mock 分支不带 __token。
  config.AUTHZ.ENFORCE = false
  const mock = require(path.join(ROOT, 'mock/index.js'))
  const origMatch = mock.match
  mock.match = function (method, url) {
    reqLog.push(String(url))
    return origMatch(method, url)
  }
  const origWarn = console.warn
  console.warn = function () {
    warnLog.push(Array.prototype.slice.call(arguments).join(' '))
    return origWarn.apply(console, arguments)
  }
  world = {
    config: config,
    mock: mock,
    api: require(path.join(ROOT, 'api/index.js')),
    currentElder: require(path.join(ROOT, 'utils/currentElder.js')),
    router: require(path.join(ROOT, 'utils/router.js')),
    dbVersion: require(path.join(ROOT, 'utils/dbVersion.js')),
    util: require(path.join(ROOT, 'utils/util.js')),
    storage: require(path.join(ROOT, 'utils/storage.js'))
  }
  return world
}
function counts() {
  const c = {}
  reqLog.forEach(function (u) {
    const k = routeOf(u)
    c[k] = (c[k] || 0) + 1
  })
  return c
}
function pad2(n) { return (n < 10 ? '0' : '') + n }
function hhmm(ts) {
  const d = new Date(ts)
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
}

/**
 * 造「今天之内、必然还没到点」的用药时段（t20 / L5）。
 * 为什么夹到当天 23:58：以前这里直接写 now+90/120 分钟，23:00 之后它就跨到**明天**
 * （23:00 + 90 分钟 = 次日 00:30），而写进 mock 的 times 只有 'HH:mm' —— 于是这一顿在
 * plan/today 眼里变成**今天已过点**（missed），晚间复跑就会出现「前置条件不成立」的假红
 * （实测 23:00/23:30：241/244 + 3 红 + exit 1，见 docs/审查/t20-verify-t5时钟与基线同步说明.md）。
 * 与 tools/page-smoke.js 的 pendingSlot() 同口径：now + N 分钟，上界夹到当天 23:58。
 * 边界（如实标注）：一天的最后 2 分钟（23:58 之后）本就不可能造出「今天还没到点」的时段，
 * 那时本函数只能给出 23:58，这与 page-smoke 的边界一致。
 */
function futureSlot(minutes) {
  const end = new Date()
  end.setHours(23, 58, 0, 0)
  return hhmm(Math.min(Date.now() + minutes * 60000, end.getTime()))
}

/**
 * 同 futureSlot，但一次要**多个互不相同**的时段（例如「同一顿两味药 + 另一顿一味药」）。
 * 晚间运行时逐个夹到 23:58 会撞成同一个值，进而把「两个时段 → 2 张卡」的用例弄红，
 * 所以这里从最后往前排：先取 min(now+N, 23:58)，再让前一个不超过它的前 1 分钟。
 * 白天运行时结果与「直接 now+N 分钟」逐字相同。
 */
function futureSlots(minutesList) {
  const end = new Date()
  end.setHours(23, 58, 0, 0)
  const endTs = end.getTime()
  const capped = minutesList.map(function (m) { return Math.min(Date.now() + m * 60000, endTs) })
  const out = new Array(capped.length)
  let cursor = endTs + 60000
  for (let i = capped.length - 1; i >= 0; i -= 1) {
    const ts = Math.min(capped[i], cursor - 60000)
    out[i] = hhmm(ts)
    cursor = ts
  }
  return out
}

// ============================================================
// 一、静态 / 代码级核查（t1 F1③/F12/F15/F16/F17、t2 P11/P12、t3 多数视觉项）
// ============================================================
// async：其中包含一段「真后端 photoRecognize 入参校验」的运行时断言（F-R4），
// 必须 await 才能让断言在本段内落定（早先写成同步函数会导致 await 语法错误）。
async function staticChecks() {
  section('一、静态与代码级核查')
  const pageFiles = walk('pages', ['.js', '.wxml', '.wxss', '.json'])
  const compFiles = walk('components', ['.js', '.wxml', '.wxss', '.json'])
  const cfgFiles = walk('config', ['.js'])

  // t1 F1③ / t2 P3：页面与组件里不许再出现写死的演示档案 id
  ok('V-F1-3 页面/组件源码零 "elder-demo" 字面量', grepCount(pageFiles.concat(compFiles), /elder-demo/g) === 0,
    { pages: grepCount(pageFiles, /elder-demo/g), components: grepCount(compFiles, /elder-demo/g) })
  ok('V-F1-3b 页面/组件零写死 storage key "elderId" 读取（统一走 currentElder）',
    grepCount(pageFiles.concat(compFiles), /storage\.get\(\s*'elderId'/g) === 0)

  // t2 P11 + t7 目录收口：路由只有一份实现，且落在工程约定的 utils/ 下。
  // 注意：t7（裁定 17）把 t4 误落在 config/ 下的路由实现搬回 utils/router.js，
  // 所以下面两条断言的“主体”互换了 —— 现在要求 config/ 下不再有任何路由实现，
  // 而页面/组件一律引用 utils/router.js。断言的严格度没有降低（还多了文件存在性检查）。
  // 这里把「旧路径」用 join 拼出来而不是写成字面量：这是**反向检查**（要求它不存在），
  // 拼出来是为了让「全仓 grep 旧路径必须为 0」这条验收口径不被这个检查自身污染。
  const OLD_ROUTER = ['config', 'router.js'].join('/')
  const OLD_ROUTER_RE = new RegExp(['config', 'router'].join('\\/'))
  const routerUsers = pageFiles.concat(compFiles).filter(function (f) {
    return /utils\/router/.test(src(f))
  })
  ok('V-P11-1 路由只有 utils/router.js 一份实现：旧路径文件不存在且无任何引用',
    !exists(OLD_ROUTER) &&
    pageFiles.concat(compFiles, cfgFiles).filter(function (f) {
      return OLD_ROUTER_RE.test(src(f))
    }).length === 0)
  ok('V-P11-2 utils/router.js 被页面/组件实际引用（现有 12 个文件）', routerUsers.length >= 12, routerUsers.length)
  // 验收口径：全仓（页面/组件/utils/config）`utils/router` 引用数 ≥13。
  // 这里刻意不含 tools/：本文件自身就写着这个路径，算进来等于自证。
  const routerRefs = grepCount(pageFiles.concat(compFiles, walk('utils', ['.js']), cfgFiles), /utils\/router/g)
  ok('V-P11-2b 页面/组件/utils/config 里 utils/router 引用数 ≥13', routerRefs >= 13, routerRefs)
  const routerSrc = code('utils/router.js')
  ok('V-P11-3 兜底改 reLaunch 保参且带 console.warn（不再 switchTab 丢 query）',
    /reLaunch/.test(routerSrc) && /console\.warn/.test(routerSrc) && !/wx\.switchTab\(target/.test(routerSrc),
    routerSrc.match(/fail\(err\)[\s\S]{0,160}/))

  // t2 P12：死资源
  ok('V-P12-1 assets/tabbar/mine.png 已删除', !exists('assets/tabbar/mine.png'))
  ok('V-P12-2 assets/tabbar/mine-active.png 已删除', !exists('assets/tabbar/mine-active.png'))
  ok('V-P12-3 应用内零 "mine-active"/"tabbar/mine" 引用（app.json / 页面 / 组件）',
    grepCount(pageFiles.concat(compFiles).concat(['app.json', 'app.wxss', 'app.js']), /mine-active|tabbar\/mine/g) === 0)

  // t3 F1 / t2 P4：老人端共用页头 + 端切换（2026-10-20 起三屏：SOS 页已下线）
  const elderWxml = ['pages/elder/today.wxml', 'pages/elder/photo.wxml', 'pages/elder/ask.wxml']
  const missingHead = elderWxml.filter(function (f) { return !/<elder-head/.test(src(f)) })
  ok('V-F1-1 老人端三屏都挂了 <elder-head>', missingHead.length === 0, missingHead)
  const headWxml = src('components/elder-head/elder-head.wxml')
  ok('V-F1-1b 页头含设计稿同形「👵 老人端 ⇄」', /👵/.test(headWxml) && /老人端/.test(headWxml) && /⇄/.test(headWxml), headWxml.replace(/\s+/g, ' ').slice(0, 200))
  const headWxss = src('components/elder-head/elder-head.wxss')
  ok('V-F1-1c 端切换热区 ≥88rpx', hotArea('components/elder-head/elder-head.wxss', '\\.ehead__switch') >= 88 || /min-height\s*:\s*var\(--touch-min\)/.test(headWxss),
    hotArea('components/elder-head/elder-head.wxss', '\\.ehead__switch'))

  // t3 F6 / F20：老人端底栏字号、图标、SOS 常态色
  const etab = src('components/elder-tabbar/elder-tabbar.wxss')
  // 解引用 token 后再比：.etab__text 用的是 var(--size-text-md)，直接用正则抓 rpx 会抓到图标那一行（自己踩过）
  const etabTextPx = fontSizeOf('components/elder-tabbar/elder-tabbar.wxss', '\\.etab__text')
  const etabIconPx = fontSizeOf('components/elder-tabbar/elder-tabbar.wxss', '\\.etab__icon')
  ok('V-F6-1 底栏文字 34rpx（设计稿 17px 原值；仍 ≥32rpx 硬下限）—— t8 已按设计稿改到位', etabTextPx === 34, etabTextPx)
  ok('V-F6-2 底栏图标 68rpx（设计稿 34px 原值）—— t8 已按设计稿改到位', etabIconPx === 68, etabIconPx)
  if (etabTextPx !== null && etabTextPx < 34) {
    residualProbes.push({
      id: 'R2',
      title: '老人端底栏文字/图标未取设计稿原值（t3 F6 只修到硬指标下限）',
      observed: '设计《完整原型》:144-145 = 文字 17px→34rpx、图标 34px→68rpx；实现 = 文字 ' + etabTextPx +
        'rpx（var(--size-text-md)）、图标 ' + etabIconPx + 'rpx',
      impact: 't3 F6 的 requiredFix 写的是「文字≥34rpx（建议 36rpx）、图标≥56rpx」：图标达标，文字只到 32rpx（= 硬指标下限，' +
        '比设计稿小 2rpx/1px）。不违反「正文≥32rpx」硬指标，也不属于 (a)(b)(c) 三类已登记偏离，属未登记的设计稿偏差。'
    })
  }
  ok('V-F6-3 底栏栏高 116rpx（热区 ≥88rpx），且容得下 68rpx 图标 + 34rpx 文字（行高按 1 / 1.2 收紧）',
    /height\s*:\s*116rpx/.test(etab) &&
    /\.etab__icon\s*\{[^}]*line-height\s*:\s*1\s*;/.test(etab) &&
    /\.etab__text\s*\{[^}]*line-height\s*:\s*1\.2\s*;/.test(etab))
  const sosBlock = (etab.match(/\.etab__item--sos[^{]*\{[^}]*\}/g) || []).join(' ')
  const etabWxmlSrc = src('components/elder-tabbar/elder-tabbar.wxml')
  ok('V-F20-1 SOS 常态不红：--sos 类只在被选中时挂上（设计 .t.sos.on）',
    /item\.sos && item\.key === active/.test(etabWxmlSrc) && /--color-danger-deep/.test(sosBlock), etabWxmlSrc.replace(/\s+/g, ' '))
  ok('V-F20-2 SOS 选中态用达标红 #B91C1C（设计稿 #E5484D 白底 3.9:1 不达标）',
    /#B91C1C/i.test(src('styles/variables.wxss')) && contrast('#FFFFFF', '#B91C1C') >= 4.5)

  // t3 F7：进度环三处同一口径
  ok('V-F7-1 index.wxss 用 conic-gradient 画弧', /conic-gradient/.test(src('pages/index/index.wxss')))
  ok('V-F7-2 plan.wxss 用 conic-gradient 画弧', /conic-gradient/.test(src('pages/family/plan.wxss')))
  ok('V-F7-3 today.js 用 conic-gradient 画弧', /conic-gradient/.test(src('pages/elder/today.js')))

  // t3 F8 / F9（SOS 主按钮 + 拨打时间轴）随 2026-10-20 SOS 页下线一并移除。
  // 这一页当时只有 setTimeout 假动画、不会真拨号，留着比删掉更危险。

  // t3 F10：首页老人切换 = 圆形头像 + 下方称呼（不用性别 emoji）
  const childHome = src('includes/child-home.wxml')
  ok('V-F10-1 首页老人项有圆形头像元素', /fam__avatar|fam__fa|avatar/.test(childHome))
  ok('V-F10-2 头像文字取档案真实称呼首字（avatarText），不按性别编 emoji',
    /avatarText/.test(childHome) && !/👩‍🦳|👨‍🦳/.test(childHome))
  const idxWxss = src('pages/index/index.wxss')
  ok('V-F10-3 头像 88rpx 圆形（设计稿 44px=88rpx）', /width\s*:\s*88rpx/.test(idxWxss) && /border-radius\s*:\s*(50%|999rpx)/.test(idxWxss))

  // t3 F11：一键切换（点胶囊即切，不再两步）
  const idxJs = src('pages/index/index.js')
  const switchFn = idxJs.slice(idxJs.indexOf('onSwitchToElder'), idxJs.indexOf('goAdd()'))
  ok('V-F11-1 一键切换写 role=elder 且直接跳老人端',
    /ROLE_KEY|'role'/.test(switchFn) && /(reLaunch|redirectTo)/.test(switchFn) && /elder\/today/.test(switchFn),
    switchFn.replace(/\s+/g, ' ').slice(0, 200))
  ok('V-F11-2 首页右上胶囊绑定一键切换（不再是 navigateTo 我的）',
    /onSwitchToElder/.test(childHome) && !/mode-switch[^>]*bindtap="onMine"/.test(childHome))

  // t3 F12：老人端零键盘 + 识别页 🎤 入口
  //
  // ⚠️ 口径更新（2026-10-12，用户拍板）：**保留**老人端的「打字提问」输入框。
  // 背景：零键盘原是产品硬原则（设计文档 §4.1、工程基线 §209），t4 修复说明也登记过
  // 「不新增键盘输入框」；但此后**用户明确要求**在识别页/语音页加打字提问
  // （见 pages/elder/photo.js 的注释与 pages/elder/ask.wxml 的说明），smoke-test 也据此加了断言。
  // 于是审计规则滞后于产品决定，两条门禁开始互相矛盾。现按用户裁定对齐为**放宽后的规则**：
  //   ① 主路径仍然零键盘：today / sos 两屏不得出现任何 input/textarea；
  //   ② ask 屏的输入框必须是**默认收起**的可选补充（wx:if="{{typing}}" 且 typing 初值 false）；
  //   ③ 任何输入框都不许抢焦点（不写 focus 属性）——不主动弹键盘；
  //   ④ 「零键盘」这条偏离必须在源码里留痕，便于日后审计看到是**有意为之**而非漏改。
  const HARD_ZERO_KEYBOARD = ['pages/elder/today.wxml']
  const hardViolations = HARD_ZERO_KEYBOARD.filter(function (f) { return /<input|<textarea/.test(src(f)) })
  ok('V-F12-1a 主路径零键盘：today 屏无 input/textarea', hardViolations.length === 0, hardViolations)

  const askWxml = src('pages/elder/ask.wxml')
  const askJs = src('pages/elder/ask.js')
  const typeBlockAt = askWxml.indexOf('wx:if="{{typing}}"')
  const askInputAt = askWxml.indexOf('<input')
  ok('V-F12-1b 语音页输入框是默认收起的可选补充（在 wx:if="{{typing}}" 块内 + typing 初值 false）',
    typeBlockAt > -1 && askInputAt > typeBlockAt && /typing:\s*false/.test(askJs),
    { 开合块位置: typeBlockAt, 输入框位置: askInputAt, 默认收起: /typing:\s*false/.test(askJs) })

  const elderWxmlAll = ['pages/elder/today.wxml', 'pages/elder/photo.wxml', 'pages/elder/ask.wxml']
  const focusHogs = elderWxmlAll.filter(function (f) { return /<input[^>]*\sfocus[\s>]/.test(src(f)) })
  ok('V-F12-1c 老人端输入框不主动抢焦点（不写 focus，避免一进页就弹键盘）', focusHogs.length === 0, focusHogs)
  const deviationNoted = elderWxmlAll.filter(function (f) {
    const s = src(f)
    return /<input/.test(s) && s.indexOf('零键盘') > -1
  })
  ok('V-F12-1d 「零键盘」偏离在源码里留痕（用户要求保留输入框，非漏改）',
    deviationNoted.length >= 2, deviationNoted)

  const photoWxml = src('pages/elder/photo.wxml')
  ok('V-F12-2 识别页「问问这药」旁有 🎤 语音入口', /🎤/.test(photoWxml))
  ok('V-F12-3 该入口热区 ≥88rpx', hotArea('pages/elder/photo.wxss', '\\.qa__mic') >= 88,
    hotArea('pages/elder/photo.wxss', '\\.qa__mic'))

  // t1 F17：语音播报如实说明
  ok('V-F17-1 播报面板如实标注「文字稿/基础版」，不再承诺语音播报',
    /文字稿|基础版/.test(src('pages/elder/ask.wxml')))

  // t3 F13：方言卡在识别页且两页共用同一 storage key
  ok('V-F13-1 「语音 · 方言切换」卡在识别页', /方言/.test(photoWxml))
  const dialectKeys = [src('pages/elder/photo.js'), src('pages/elder/ask.js')].map(function (t) {
    const m = t.match(/DIALECT_KEY\s*=\s*'([^']+)'/)
    return m ? m[1] : null
  })
  ok('V-F13-2 识别页与语音页共用同一方言 storage key', dialectKeys[0] && dialectKeys[0] === dialectKeys[1], dialectKeys)

  // t3 F20/F22/F25/F26/F28
  ok('V-F22-1 普通卡无常态描边（仅待办卡带主色浅描边）',
    /\.ecard\s*\{[^}]*\}/.test(src('pages/elder/today.wxss')) && !/\.ecard\s*\{[^}]*border\s*:\s*2rpx solid/.test(src('pages/elder/today.wxss')))
  // 扫码功能已删除，底部主按钮换成「＋ 添加药品」（沿用同一处视觉规格）。
  // 断言守的仍是设计稿 t3 F25 的胶囊圆角要求，只是对象从扫码按钮换成添加药品按钮——
  // 要求本身不变，不能因为功能换名就把设计约束一并丢掉。
  ok('V-F25-1 底部添加药品按钮圆角 --radius-pill（扫码按钮已删除，规格沿用）',
    /\.add-btn\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/.test(src('pages/family/medicine.wxss')))
  const titles = ['today', 'photo', 'ask'].map(function (p) {
    return JSON.parse(src('pages/elder/' + p + '.json')).navigationBarTitleText
  })
  ok('V-F26-1 老人端三页标题逐字对齐设计稿', JSON.stringify(titles) === JSON.stringify(['💊 用药提醒', '📷 拍照识别', '🎤 语音识别']), titles)
  ok('V-F28-1 DIET_TABOO 含设计稿用词「少油」', JSON.parse(JSON.stringify(require(path.join(ROOT, 'config/index.js')).DIET_TABOO)).indexOf('少油') > -1)
  ok('V-F21-1 page 背景用设计稿纵向渐变（保留纯色兜底）', /linear-gradient/.test(src('app.wxss')))

  // t1 F16：死代码清理
  const todayJs = src('pages/elder/today.js')
  ok('V-F16-1 today.js 不再有被遮蔽的 unlock 定义', !/function unlock|unlock\s*\(\s*\)\s*\{/.test(todayJs))
  ok('V-F16-2 bind.js 不再有 data.timeSlots', !/timeSlots/.test(src('pages/family/bind.js')))
  ok('V-F16-3 mine.js 不再有 tokenPreview', !/tokenPreview/.test(src('pages/mine/mine.js')))
  ok('V-F16-4 pages/index/elder-home.wxml 已删除', !exists('pages/index/elder-home.wxml'))

  // t1 F15：幂等键走 utils/util 唯一实现（两端同键）
  const todayKey = /util\.buildIdempotencyKey\(/.test(todayJs)
  const planKey = /util\.buildIdempotencyKey\(/.test(src('pages/family/plan.js'))
  ok('V-F15-1 老人端与子女端都改调 util.buildIdempotencyKey', todayKey && planKey, { today: todayKey, plan: planKey })

  // t1 F12：档案页 8 个字段与 wxml 的关系（t4 声明「不改」，验证理由是否成立）
  const profileWxml = src('pages/family/profile.wxml')
  const orphanFields = ['medicines', 'inventories', 'plans', 'stoppedPlans', 'unmanagedMeds', 'todayRecords', 'lowCount', 'visitSoonCount']
    .filter(function (f) { return !new RegExp('\\b' + f + '\\b').test(profileWxml) })
  ok('V-F12-1 档案页 wxml 确实不使用这 8 个字段（t4「不改」的前提成立）', orphanFields.length === 8, orphanFields)
  const consumerFiles = [
    'tools/page-smoke.js', 'tools/smoke-test.js', 'tools/metrics-recompute.js', 'tools/verify-t5.js'
  ]
  const consumers = consumerFiles.filter(function (f) {
    return exists(f) && /profile\.data\.(medicines|plans|inventories)/.test(src(f))
  })
  ok('V-F12-2 既有回归套件确实直接消费这些字段（删字段=改既有断言，违反只增不减）', consumers.length > 0, consumers)

  // t1 F8 后端半边 / t5 F-R4（t8 已修）：backend/ai.js 的 photo 分支必须自己判 filePath 类型，
  // 给可读错误，而不是让 fs.readFileSync 抛 TypeError。
  // 注意：这条链路只在 ENV='local'（真后端 + 真视觉模型）上生效，四道门禁强制 mock=true 覆盖不到，
  // 所以证据是「代码里的校验分支」+「直接调用该函数」的运行结果，不是门禁变绿。
  const backendAi = src('backend/ai.js')
  const idxTypeCheck = backendAi.indexOf("typeof filePath !== 'string'")
  const idxReadFile = backendAi.indexOf('fs.readFileSync(filePath)')
  ok('V-FR4-1 backend/ai.js 有 typeof filePath 类型校验，且位置在 fs.readFileSync 之前（不再让 fs 兜底）',
    idxTypeCheck > -1 && idxReadFile > -1 && idxTypeCheck < idxReadFile,
    { typeCheckAt: idxTypeCheck, readFileAt: idxReadFile })
  // 反向检查要只看**代码行**：文件头注释里为了解释来龙去脉确实写了引擎原文那句话，
  // 那是注释不是行为，不能拿它当「透传 TypeError」的证据。
  const backendAiCode = backendAi.split('\n').filter(function (line) {
    return !/^\s*(\/\/|\*|\/\*)/.test(line)
  }).join('\n')
  ok('V-FR4-2 校验分支给的是可读中文错误（「图片路径不合法」），代码里没有透传引擎原文',
    /throw new Error\('图片路径不合法/.test(backendAi) && !/must be of type string/.test(backendAiCode))
  const backendAI = require(path.join(ROOT, 'backend/ai.js'))
  const badObj = await backendAI.photoRecognize({ filePath: { filePath: 'wxfile://tmp/a.jpg' } })
    .then(function () { return '' }, function (e) { return e.message })
  ok('V-FR4-3 传入对象（t1 F8 的「包两层」形状）→ 可读错误，且不是 fs 的 TypeError',
    /图片路径不合法/.test(badObj) && !/must be of type string/.test(badObj), badObj)
  const blankPath = await backendAI.photoRecognize({ filePath: '   ' })
    .then(function () { return '' }, function (e) { return e.message })
  ok('V-FR4-4 空白串同样被拦下', /图片路径不合法/.test(blankPath), blankPath)
  const missingPath = await backendAI.photoRecognize({ filePath: '/no/such/audit.png' })
    .then(function () { return '' }, function (e) { return e.message })
  ok('V-FR4-5 合法字符串路径仍走原逻辑（文件不存在时报「读取图片失败」，行为未被改坏）',
    /读取图片失败/.test(missingPath), missingPath)
  const photoJs = src('pages/elder/photo.js')
  // 口径更新（2026-10-12）：仍守「第一参直接是路径、不传 {filePath} 对象」，
  // 但允许带上可选的第二参 imageBase64（真视觉模型需要图片本身）。
  ok('V-F8-4 前端单层入参：第一参直接传路径（不传 {filePath} 对象）',
    /api\.photo\.recognize\(\s*filePath\b/.test(photoJs) && !/api\.photo\.recognize\(\s*\{/.test(photoJs))

  // t3 F4/F5：两份原型冲突事实核查（裁定 1 的前提）
  // 设计原型可能已**移出工作区存档**（用户要求工作区只留程序必要的东西）：
  // 按 ROOT → docs/设计稿 → 桌面 archive 顺序找；都找不到就明确跳过，
  // 而不是让 src() 抛 ENOENT 把整个脚本打断（此前就是这样崩的）。
  const findProto = function (name) {
    const candidates = [
      path.join(ROOT, name),
      path.join(ROOT, 'docs', '设计稿', name),
      path.join(ROOT, '..', 'archive', 'docs', '设计稿', name)
    ]
    for (let i = 0; i < candidates.length; i++) {
      try {
        if (fs.existsSync(candidates[i])) return fs.readFileSync(candidates[i], 'utf8')
      } catch (err) { /* 换下一个候选 */ }
    }
    return ''
  }
  const protoElder = findProto('银龄安伴_完整原型.html')
  const protoChild = findProto('银龄安伴-子女端演示(1).html')
  if (!protoElder || !protoChild) {
    console.log('  · 设计原型已移出工作区（存档于 ../archive）→ 跳过 V-F4/V-F5 的设计稿冲突核查')
  } else {
    ok('V-F4-1 设计稿冲突成立：《完整原型》老人端首页无「今天还要吃 N 次药」',
      !/今天还要吃/.test(protoElder.slice(protoElder.indexOf('id="page-1"'), protoElder.indexOf('id="page-2"'))))
    ok('V-F4-2 《子女端演示》屏③确有该大字（所以「不补」必须以裁定 1 为依据，不是漏做）', /今天还要吃/.test(protoChild))
    ok('V-F5-1 两个 ghost 按钮同样只在《子女端演示》出现（《完整原型》page-1 无）',
      !/给女儿打电话/.test(protoElder) && /给女儿打电话/.test(protoChild))
  }
  ok('V-F4-3 实现给了等价信息：进度卡「今日用药 x / y」+ 未落定摘要',
    /今日用药/.test(todayJs) && /还有 ' ?\+? ?stats\.open|还有 ？|还有 '/.test(todayJs) || /今日用药/.test(todayJs) && /summary/.test(todayJs),
    todayJs.match(/progressText: '[^']+'/))

  // t3 F29：待办按钮二选一
  const planWxml = src('pages/family/plan.wxml')
  const planRemind = planWxml.slice(planWxml.indexOf('reminded'), planWxml.indexOf('reminded') + 900)
  ok('V-F29-1 用药页待办按钮按 reminded 二选一（wx:if 已提醒→确认 / wx:else 未提醒→提醒）',
    /wx:if="\{\{item\.reminded\}\}"[\s\S]{0,240}bindtap="onConfirm"[\s\S]{0,300}wx:else[\s\S]{0,240}bindtap="onRemind"/.test(planWxml),
    planWxml.replace(/\s+/g, ' ').slice(planWxml.indexOf('reminded') - 60, planWxml.indexOf('reminded') + 400))

  // t3 low 项：t4 明确「不改」的几条，核查理由是否成立（登记类偏离）
  const childHomeSrc = src('includes/child-home.wxml')
  ok('V-F15-1 首页低库存按钮文案为「去处理」而非设计稿「去购买」（理由：小程序无站内购买通道，写「去购买」是假承诺）',
    /去处理/.test(childHomeSrc) && !/去购买/.test(childHomeSrc))
  ok('V-F16-1 「家里动态」补上右上「全部 ›」入口', /全部/.test(childHomeSrc) && /›/.test(childHomeSrc))
  ok('V-F16-2 该入口热区 ≥88rpx', hotArea('pages/index/index.wxss', '\\.dynamic-title__all') >= 88,
    hotArea('pages/index/index.wxss', '\\.dynamic-title__all'))
  const tabPages = JSON.parse(src('app.json')).tabBar.list.map(function (i) { return i.pagePath })
  ok('V-F17-1 品牌页不在 tabBar（登记为形态偏离：它是「我的→关于」二级页）',
    tabPages.indexOf('pages/consent/brand') === -1 && /brand/.test(src('app.json')))
  ok('V-F24-1 药品列表不猜测剂型图标（无 🧴；界面无剂型字段时不编造）',
    !/🧴/.test(src('pages/family/medicine.wxml')))
  ok('V-F27-1 语音页的超设计稿增项（还可以这样问 / 急症 120 固定按钮）确实存在且属登记增项',
    /还可以这样问/.test(src('pages/elder/ask.wxml')) && /120/.test(src('pages/elder/ask.wxml')))
  // V-F23-1（SOS 家人卡脱敏）随 2026-10-20 SOS 页下线移除。

  // t3 F2/F3：一顿一张卡 + 按钮文案逐字
  const cfg = require(path.join(ROOT, 'config/index.js'))
  ok('V-F3-1 老人端动作文案逐字「✓ 已经吃」「待会吃」',
    JSON.stringify(cfg.ELDER_ACTIONS.map(function (a) { return a.label })) === JSON.stringify(['✓ 已经吃', '待会吃']),
    cfg.ELDER_ACTIONS)
  const tWxml = src('pages/elder/today.wxml')
  ok('V-F2-1 卡片按 group 渲染药名多行（一顿一张卡）', /group\.nameLines/.test(tWxml) && /wx:for="\{\{groups\}\}"/.test(tWxml))
  ok('V-F2-2 动作行只带 data-gi（整卡一次提交），不再按药行给按钮', /data-gi="\{\{gi\}\}"/.test(tWxml) && !/data-ii="\{\{ii\}\}"[^>]*bindtap="onDoseAction"/.test(tWxml))

  // t3 F30：字号/热区扫描（独立实现，不复用 smoke-test 的规则）
  const allWxss = walk('pages', ['.wxss']).concat(walk('components', ['.wxss'])).concat(['app.wxss', 'styles/variables.wxss'])
  const smallFonts = []
  allWxss.forEach(function (f) {
    lines(f).forEach(function (text, i) {
      const re = /font-size\s*:\s*(\d+(?:\.\d+)?)(rpx|px)/g
      let m
      while ((m = re.exec(text)) !== null) {
        const v = Number(m[1])
        const bad = m[2] === 'rpx' ? v < 32 : v < 16
        if (bad) smallFonts.push({ file: f, line: i + 1, value: m[0] })
      }
    })
  })
  ok('V-F30-1 全站无 <32rpx（或 <16px）的正文字号', smallFonts.length === 0, smallFonts.slice(0, 10))
  const chipRule = (src('app.wxss').match(/\.chip\s*\{[^}]*\}/g) || []).join(' ')
  ok('V-F30-2 .chip 热区 ≥88rpx', hotArea('app.wxss', '\\.chip') >= 88, chipRule.replace(/\s+/g, ' '))

  // t3 F18/F19：对比度独立复算
  const vars = src('styles/variables.wxss')
  function token(name) {
    const m = vars.match(new RegExp('--' + name + '\\s*:\\s*(#[0-9A-Fa-f]{6})'))
    return m ? m[1].toUpperCase() : null
  }
  const textSecondary = token('color-text-secondary')
  const textMuted = token('color-text-muted')
  const textPlaceholder = token('color-text-placeholder')
  ok('V-F18-1 placeholder 不再是 #93A8A0', textPlaceholder !== '#93A8A0', textPlaceholder)
  ok('V-F19-1 次级文字/静默文字均已换成达标 token', textSecondary === '#55695F' && textMuted === '#55695F', { secondary: textSecondary, muted: textMuted })
  const bgs = ['#FFFFFF', '#F2FAF6', '#EDF9F4', '#F4FBF7', '#E3EFE9', '#E7F6EF', '#FEEEE7']
  const measured = bgs.map(function (bg) { return bg + '=' + contrast(textSecondary, bg).toFixed(2) })
  row('次级文字 #55695F 独立复算', measured.join('  '))
  const below = bgs.filter(function (bg) { return contrast(textSecondary, bg) < 4.5 })
  ok('V-F18-2 / V-F19-2 #55695F 在每个浅底上 ≥4.5:1（独立 WCAG 复算）', below.length === 0, below)
  ok('V-F19-3 SOS 红底白字 ≥4.5:1（#B91C1C / #DC2626）',
    contrast('#FFFFFF', '#B91C1C') >= 4.5 && contrast('#FFFFFF', '#DC2626') >= 4.5,
    { deep: contrast('#FFFFFF', '#B91C1C').toFixed(2), vivid: contrast('#FFFFFF', '#DC2626').toFixed(2) })
  const primary = token('color-primary')
  ok('V-F19-4 主色白字 ≥4.5:1', contrast('#FFFFFF', primary) >= 4.5, { primary: primary, ratio: contrast('#FFFFFF', primary).toFixed(2) })
  const primaryVivid = token('color-primary-vivid')
  row('设计稿主色 #3FAE8C 白字对比度（不可作白字底）', contrast('#FFFFFF', primaryVivid).toFixed(2) + ':1')
}

// ============================================================
// 二、t1 功能实现（blocker / high / medium）
// ============================================================
async function t1Checks() {
  section('二、t1 功能实现 findings 复现')

  // ---- F1 blocker：老人端不再回落写死的演示档案 ----
  {
    const w = reset()
    // mock 种子只有一位演示档案，先自己再建一位，才能真正区分「当前家人」与「列表第一条」
    const second = (await w.api.elder.create({ name: '审计F1乙', relation: '母亲' })).elder
    const list = (await w.api.elder.list()).list
    // 目标选「列表最后一条」（演示档案），这样「取列表第一条」的实现会露出马脚
    const wanted = list[list.length - 1]
    ok('V-F1-0 前置条件：两位家人，且目标不是列表第一条（避免「取第一条」蒙对）',
      list.length >= 2 && wanted.id !== list[0].id,
      { total: list.length, wanted: wanted.id, first: list[0].id, created: second.id })
    w.currentElder.clear()
    w.currentElder.set(wanted.id)
    const today = page('pages/elder/today.js', 'today-F1')
    today.onLoad({})
    await sleep(500)
    ok('V-F1-1 老人端 elderId = 当前家人（不是列表第一条、不是演示档案）',
      today.elderId === wanted.id && today.elderId !== second.id,
      { elderId: today.elderId, wanted: wanted.id, other: second.id })

    // 走真实链路删空档案：档案页删档 → 回首页（首页 reload 会清掉「当前家人」）→ 再看老人端
    const all = (await w.api.elder.list()).list
    for (let i = 0; i < all.length; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await w.api.elder.remove(all[i].id)
    }
    const after = await w.api.elder.list()
    w.storage.set('token', 'audit-token')
    const idx = page('pages/index/index.js', 'index-F1')
    idx.onLoad()
    idx.onShow()
    await sleep(700)
    ok('V-F1-2 列表空时首页清掉「当前家人」（真实删档链路）',
      after.total === 0 && w.currentElder.get() === '' && idx.data.elders.length === 0,
      { total: after.total, current: w.currentElder.get() })
    const today2 = page('pages/elder/today.js', 'today-F1b')
    today2.onLoad({})
    await sleep(500)
    ok('V-F1-3 档案全删后老人端 elderId 为空且 noElder=true（不回落到演示档案）',
      today2.elderId === '' && today2.data.noElder === true,
      { elderId: today2.elderId, noElder: today2.data.noElder })
    ok('V-F1-3b 空档案时不给「今天没有要吃的药」这句假话（走 noElder 专有文案）',
      today2.data.groups.length === 0 && !today2.data.summary && /没找到您的档案/.test(src('pages/elder/today.wxml')),
      { groups: today2.data.groups.length, summary: today2.data.summary })
    const photo = page('pages/elder/photo.js', 'photo-F1')
    photo.onLoad({})
    await sleep(400)
    ok('V-F1-4 识别页同样标 noElder（保存时给真实原因）', photo.data.noElder === true, photo.data.noElder)

    // t5 F-R1（t8 已修）：currentElder 指向一份已被删除的档案时，老人端必须如实说
    // 「没找到您的档案」+ 再试一次；不许把它当有效 id 去拉计划（那会拿到空列表 →
    // 显示「今天没有要吃的药」这句假话）。三页同构。
    const w3 = reset()
    const gone = (await w3.api.elder.create({ name: '审计F1残留', relation: '父亲' })).elder
    w3.currentElder.set(gone.id)
    await w3.api.elder.remove(gone.id)

    const today3 = page('pages/elder/today.js', 'today-F1-stale')
    today3.onLoad({})
    await sleep(800)
    ok('V-FR1-1 选中的档案已被删：老人端用药页如实标 noElder，不渲染空清单、不回落演示档案',
      today3.data.noElder === true && today3.data.groups.length === 0 &&
      today3.data.summary === '' && today3.elderId === '',
      {
        noElder: today3.data.noElder,
        elderId: today3.elderId,
        groups: today3.data.groups.length,
        summary: today3.data.summary
      })

    w3.currentElder.set(gone.id)
    const photo3 = page('pages/elder/photo.js', 'photo-F1-stale')
    photo3.onLoad({})
    await sleep(600)
    ok('V-FR1-2 识别页同样标 noElder（不再拿失效 id 去保存）',
      photo3.data.noElder === true && photo3.elderId === '',
      { noElder: photo3.data.noElder, elderId: photo3.elderId })

    w3.currentElder.set(gone.id)
    const ask3 = page('pages/elder/ask.js', 'ask-F1-stale')
    ask3.onLoad({})
    await sleep(700)
    ok('V-FR1-3 语音页同样标 noElder，且三页都有「没找到您的档案」+ 再试一次的空态',
      ask3.data.noElder === true && ask3.elderId === '' &&
      /没找到您的档案[\s\S]{0,220}onRetryElder/.test(src('pages/elder/today.wxml')) &&
      /没找到您的档案[\s\S]{0,220}onRetryElder/.test(src('pages/elder/photo.wxml')) &&
      /没找到您的档案[\s\S]{0,220}onRetryElder/.test(src('pages/elder/ask.wxml')),
      { noElder: ask3.data.noElder, elderId: ask3.elderId })

    ok('V-FR1-4 三页同构：以服务端档案列表核对「当前家人」，失效即清脏值（不再「非空就信」）',
      ['pages/elder/today.js', 'pages/elder/photo.js', 'pages/elder/ask.js'].every(function (rel) {
        const s = src(rel)
        return s.indexOf('_elderVerified') > -1 &&
          s.indexOf('currentElder.clear()') > -1 &&
          s.indexOf('list.filter(function (item) { return item && item.id === wanted })[0]') > -1
      }))

    // 合法空态不能被吞掉：档案健在、今天没排药 → 仍然说「今天没有要吃的药」
    const alive = (await w3.api.elder.create({ name: '审计F1健在', relation: '母亲' })).elder
    w3.currentElder.set(alive.id)
    const today4 = page('pages/elder/today.js', 'today-F1-alive')
    today4.onLoad({})
    await sleep(800)
    ok('V-FR1-5 档案健在但今天没排药时仍走「今天没有要吃的药」（noElder 不许吞掉合法空态）',
      today4.data.noElder === false && today4.data.groups.length === 0 && today4.elderId === alive.id,
      { noElder: today4.data.noElder, elderId: today4.elderId, groups: today4.data.groups.length })
  }

  // ---- F2 blocker：提交锁在成功路径也释放 ----
  {
    const w = reset()
    const elder = (await w.api.elder.create({ name: '审计F2', relation: '父亲' })).elder
    w.currentElder.set(elder.id)
    const t = futureSlot(90)
    await w.api.medicine.create({ elderId: elder.id, name: '审计药F2', dose: '1片', unit: '片', times: [t] })
    const today = page('pages/elder/today.js', 'today-F2')
    today.onLoad({ elderId: elder.id })
    await sleep(500)
    ok('V-F2-1 页面加载出一条待吃条目', today.data.groups.length === 1 && today.data.groups[0].items.length === 1,
      { groups: today.data.groups.length })

    today.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    ok('V-F2-2 点「✓ 已经吃」弹确认层', today.data.confirmOpen === true)
    today.onConfirmAction()
    await sleep(500)
    ok('V-F2-3 确认后状态落成 taken', today.data.groups[0].items[0].status === 'taken',
      today.data.groups[0].items[0].status)
    ok('V-F2-4 成功后提交锁已释放（submittingKeys 为空）', Object.keys(today.submittingKeys).length === 0,
      Object.keys(today.submittingKeys))

    // 原 bug 的复现路径：已吃 → 更正 → 撤销 → 再点「已经吃」
    today.onRevise({ currentTarget: { dataset: { gi: 0, ii: 0 } } })
    today.onRevisePick({ currentTarget: { dataset: { act: 'undo' } } })
    today.onConfirmAction()
    await sleep(500)
    ok('V-F2-5 撤销后回到 pending（按钮重新出现）', today.data.groups[0].items[0].status === 'pending',
      today.data.groups[0].items[0].status)
    today.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    ok('V-F2-6 同一顿再次点击仍然有反应（锁没有粘死）', today.data.confirmOpen === true, today.data.confirmOpen)
    today.onCancelConfirm()
    ok('V-F2-7 「再想想」能关掉弹层', today.data.confirmOpen === false)
  }

  // ---- F5 high：确认失败不静默、弹层保留、可重试 ----
  {
    const w = reset()
    const elder = (await w.api.elder.create({ name: '审计F5', relation: '母亲' })).elder
    const t = futureSlot(90)
    await w.api.medicine.create({ elderId: elder.id, name: '审计药F5', dose: '1片', times: [t] })
    const today = page('pages/elder/today.js', 'today-F5')
    today.onLoad({ elderId: elder.id })
    await sleep(500)
    const realConfirm = w.api.record.confirm
    w.api.record.confirm = function () { return Promise.reject(new Error('网络异常，请检查网络后重试')) }
    today.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today.onConfirmAction()
    await sleep(500)
    ok('V-F5-1 失败时给出大字提示（不是静默关闭）', today.data.tip.show === true && /再点一次/.test(today.data.tip.text),
      today.data.tip)
    ok('V-F5-2 失败时弹层保持打开，用户可原地重试', today.data.confirmOpen === true)
    ok('V-F5-3 失败时提交锁也已释放（否则重试点不动）', Object.keys(today.submittingKeys).length === 0,
      Object.keys(today.submittingKeys))
    w.api.record.confirm = realConfirm
    today.onConfirmAction()
    await sleep(500)
    ok('V-F5-4 原地重试成功且同键不重复记账', today.data.groups[0].items[0].status === 'taken',
      { status: today.data.groups[0].items[0].status, tip: today.data.tip.text })
  }

  // ---- F3 + F4 high：漏服口径两页一致 ----
  {
    const w = reset()
    const elder = (await w.api.elder.create({ name: '审计F3', relation: '祖父' })).elder
    const now = new Date()
    const missedAt = new Date(Date.now() - 70 * 60000)
    let slot = null
    if (missedAt.getDate() === now.getDate()) slot = hhmm(missedAt.getTime())
    else if (now.getHours() * 60 + now.getMinutes() >= 32) slot = '00:01'
    ok('V-F3-0 前置条件：本机时间允许造一条「今天已漏服」的排药', !!slot, { slot: slot, now: hhmm(Date.now()) })
    if (slot) {
      await w.api.medicine.create({ elderId: elder.id, name: '审计漏服药', dose: '1片', times: [slot] })
      const todayRes = await w.api.plan.today(elder.id)
      ok('V-F3-1 mock 确实把这条判成 missed（复现前提成立）', todayRes.list[0] && todayRes.list[0].status === 'missed',
        todayRes.list.map(function (r) { return r.status }))
      const stats = w.config.countOpen(todayRes.list)
      ok('V-F3-2 countOpen 把 missed 计入未落定', stats.open === 1 && stats.missed === 1, stats)

      w.storage.set('token', 'audit-token')
      w.currentElder.set(elder.id)
      const plan = page('pages/family/plan.js', 'plan-F3')
      plan.onLoad({})
      await sleep(500)
      ok('V-F3-3 用药页摘要不再把漏服说成「都确认完了」',
        plan.data.summary.indexOf('都确认完了') === -1 && /没记|漏服/.test(plan.data.summary),
        plan.data.summary)
      const idx = page('pages/index/index.js', 'index-F3')
      idx.onLoad()
      idx.onShow()
      await sleep(600)
      ok('V-F4-1 首页「待确认」数与用药页同口径（不再是相反结论）',
        idx.data.pendingCount === plan.data.pendingCount,
        { index: idx.data.pendingCount, plan: plan.data.pendingCount })
      ok('V-F4-2 首页副文案把漏服如实说出来', /漏服|没落定|待确认/.test(idx.data.progressSub), idx.data.progressSub)
      const today3 = page('pages/elder/today.js', 'today-F3')
      today3.onLoad({ elderId: elder.id })
      await sleep(500)
      ok('V-F3-4 老人端摘要与子女端同口径', today3.data.summary.indexOf('都记下了') === -1, today3.data.summary)
      ok('V-F13-1 漏服行不画「已确认」勾（走警示行）',
        today3.data.groups[0].noticeLines.length === 1 && today3.data.groups[0].reviseLines.length === 0,
        { notice: today3.data.groups[0].noticeLines, revise: today3.data.groups[0].reviseLines })
      ok('V-F13-2 漏服行的文案是「这顿没记」而不是「已经吃过」',
        /没记/.test(today3.data.groups[0].noticeLines[0].text), today3.data.groups[0].noticeLines[0].text)
    }
  }

  // ---- F6 high：档案页网络失败有错误态 + 重试 ----
  {
    const w = reset()
    const elder = (await w.api.elder.list()).list[0]
    w.storage.set('token', 'audit-token')
    const profile = page('pages/family/profile.js', 'profile-F6')
    profile.onLoad({ id: elder.id })
    await sleep(500)
    const realGet = w.api.elder.get
    w.api.elder.get = function () { return Promise.reject(new Error('网络异常，请检查网络后重试')) }
    profile.onShow()
    await sleep(500)
    ok('V-F6-1 档案页失败时 netError=true（不再显示「还没有家人档案」）', profile.data.netError === true, profile.data.netError)
    ok('V-F6-2 档案页 wxml 的 empty 条件已排除 netError', /!netError/.test(src('pages/family/profile.wxml')))
    w.api.elder.get = realGet
    profile.onRetryNet()
    await sleep(500)
    ok('V-F6-3 「再试一次」后错误态收掉', profile.data.netError === false)
  }

  // ---- F7 high：药品页/用药页首屏失败不与空状态自相矛盾 ----
  {
    const w = reset()
    const mWxml = src('pages/family/medicine.wxml')
    const pWxml = src('pages/family/plan.wxml')
    const emptyRules = function (wxml) { return (wxml.match(/wx:if="\{\{[^}]*hasElder[^}]*\}\}"/g) || []).concat(wxml.match(/wx:elif="\{\{[^}]*length[^}]*\}\}"/g) || []) }
    const mEmpty = emptyRules(mWxml)
    const pEmpty = emptyRules(pWxml)
    ok('V-F7-1 medicine.wxml 的两个 empty 条件都带 !netError',
      mEmpty.length >= 2 && mEmpty.every(function (r) { return /!netError/.test(r) }), mEmpty)
    ok('V-F7-2 plan.wxml 的两个 empty 条件都带 !netError',
      pEmpty.length >= 2 && pEmpty.every(function (r) { return /!netError/.test(r) }), pEmpty)
    w.storage.set('token', 'audit-token')
    const med = page('pages/family/medicine.js', 'medicine-F7')
    w.api.elder.list = function () { return Promise.reject(new Error('网络异常')) }
    med.onLoad({})
    await sleep(500)
    row('药品页首屏失败时', 'netError=' + med.data.netError + ' hasElder=' + med.data.hasElder + '（empty 条件已排除 netError，不会同时渲染空状态）')
    ok('V-F7-3 药品页首屏失败时 netError=true（空状态条件已排除，不再与横幅矛盾）',
      med.data.netError === true, { netError: med.data.netError, hasElder: med.data.hasElder })
  }

  // ---- F8 high：recognize 单层入参 ----
  {
    const w = reset()
    const elder = (await w.api.elder.list()).list[0]
    const photo = page('pages/elder/photo.js', 'photo-F8')
    photo.onLoad({ elderId: elder.id })
    await sleep(400)
    let seen = null
    const real = w.api.photo.recognize
    w.api.photo.recognize = function (arg) {
      seen = arg
      return real.apply(null, arguments)
    }
    photo.choose('album')
    chooseImpl = function (o) { o.success({ tempFiles: [{ tempFilePath: 'wxfile://tmp/audit.jpg' }] }) }
    // 重新触发一次（chooseImpl 在 choose 调用前赋值）
    chooseImpl = function (o) { o.success({ tempFiles: [{ tempFilePath: 'wxfile://tmp/audit.jpg' }] }) }
    photo.choose('album')
    await sleep(500)
    ok('V-F8-1 recognize 收到的是字符串路径（不是 {filePath:{filePath}} 对象）',
      typeof seen === 'string' && seen === 'wxfile://tmp/audit.jpg', { seen: seen })
    // ⚠️ 口径更新（2026-10-12）：真视觉模型要的是**图片本身**，签名后来从
    // `recognize(filePath)` 演进为 `recognize(filePath, imageBase64)`（第二参可选）——
    // 于是「形参个数必须为 1」这个**代理指标**过期了。真正要守的不变量是
    // 「第一参是字符串路径、不嵌套对象」，由上面的 V-F8-1 把关；
    // 这里改为显式核对「第一参名为 filePath 且不超过 2 个形参」，仍能抓住退化成对象入参的回归。
    const recognizeSig = String(real)
    ok('V-F8-2 api.photo.recognize 单层入参：第一参是 filePath（图片字节为可选第二参）',
      /\(\s*filePath\b/.test(recognizeSig) && real.length <= 2,
      { arity: real.length, sig: recognizeSig.replace(/\s+/g, ' ').slice(0, 80) })
    ok('V-F8-4 识别成功后进入 done 态', photo.data.phase === 'done', photo.data.phase)
  }

  // ---- F9 medium：40301 授权撤回与网络失败分流 ----
  {
    const w = reset()
    const elder = (await w.api.elder.list()).list[0]
    const photo = page('pages/elder/photo.js', 'photo-F9')
    photo.onLoad({ elderId: elder.id })
    await sleep(400)
    const authErr = new Error('健康信息授权已撤回：AI 整理与档案问答已停用')
    authErr.code = 40301
    w.api.photo.recognize = function () { return Promise.reject(authErr) }
    chooseImpl = function (o) { o.success({ tempFiles: [{ tempFilePath: 'wxfile://tmp/audit.jpg' }] }) }
    photo.choose('album')
    await sleep(400)
    ok('V-F9-1 40301 时标 authRevoked 并展示服务端原话（不再说成网络问题）',
      photo.data.phase === 'failed' && photo.data.authRevoked === true && /授权已撤回/.test(photo.data.authText),
      { phase: photo.data.phase, revoked: photo.data.authRevoked, text: photo.data.authText })
    ok('V-F9-2 页面给了「去隐私与授权」的去处', /onGoPrivacy/.test(src('pages/elder/photo.wxml')))
    const netErr = new Error('网络异常，请检查网络后重试')
    w.api.photo.recognize = function () { return Promise.reject(netErr) }
    photo.setData({ phase: 'idle' })
    photo.choose('album')
    await sleep(400)
    ok('V-F9-3 普通网络失败不误报成授权问题', photo.data.authRevoked === false && photo.data.phase === 'failed',
      { revoked: photo.data.authRevoked, phase: photo.data.phase })

    const ask = page('pages/elder/ask.js', 'ask-F9')
    ask.onLoad({ elderId: elder.id })
    await sleep(500)
    w.api.ask.text = function () { return Promise.reject(authErr) }
    ask.onExample({ currentTarget: { dataset: { q: '这个药怎么吃' } } })
    await sleep(500)
    ok('V-F9-4 语音页同样把 40301 说成授权问题（给服务端原话）',
      ask.data.authRevoked === true && /授权/.test(String(ask.data.authText)),
      { revoked: ask.data.authRevoked, failed: ask.data.askFailed, authText: ask.data.authText, tip: ask.data.tip })
  }

  // ---- F10 medium：通知页/隐私页有错误态 ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    const notify = page('pages/family/notify.js', 'notify-F10')
    const realList = w.api.notify.list
    w.api.notify.list = function () { return Promise.reject(new Error('网络异常')) }
    notify.onLoad({ elderId: 'elder-demo-001' })
    notify.onShow()
    await sleep(600)
    ok('V-F10-1 通知页失败时 netError=true（不再显示「暂无通知」）', notify.data.netError === true, notify.data.netError)
    ok('V-F10-2 通知页「暂无通知」条件带 !netError',
      /!notifies\.length[^}]*!netError|!netError[^}]*!notifies\.length/.test(src('pages/family/notify.wxml')),
      (src('pages/family/notify.wxml').match(/empty-line[^>]*/g) || []))
    w.api.notify.list = realList

    const privacy = page('pages/consent/privacy.js', 'privacy-F10')
    w.api.consent.policy = function () { return Promise.reject(new Error('网络异常')) }
    privacy.onLoad({})
    await sleep(500)
    ok('V-F10-3 隐私页失败时 netError=true（不再显示一份空授权清单）', privacy.data.netError === true, privacy.data.netError)
    ok('V-F10-4 隐私页有提示条 + 重试入口', /netError/.test(src('pages/consent/privacy.wxml')) && /onRetryNet/.test(src('pages/consent/privacy.js')))
  }

  // ---- F11 medium：相册/相机权限被拒有话说 ----
  {
    const w = reset()
    const elder = (await w.api.elder.list()).list[0]
    const photo = page('pages/elder/photo.js', 'photo-F11')
    photo.onLoad({ elderId: elder.id })
    await sleep(300)
    calls.length = 0
    chooseImpl = function (o) { if (o.fail) o.fail({ errMsg: 'chooseMedia:fail cancel' }) }
    photo.choose('camera')
    ok('V-F11-1 用户取消时静默（不打扰）', calls.filter(function (c) { return c.api === 'showModal' }).length === 0)
    chooseImpl = function (o) { if (o.fail) o.fail({ errMsg: 'chooseMedia:fail auth deny' }) }
    photo.choose('camera')
    const modal = calls.filter(function (c) { return c.api === 'showModal' })[0]
    ok('V-F11-2 权限被拒时弹「去设置 / 从相册选」', !!modal && /权限/.test(modal.title), modal)
    chooseImpl = function (o) { if (o.fail) o.fail({ errMsg: 'chooseMedia:fail unknown error' }) }
    photo.choose('camera')
    ok('V-F11-3 其它失败给可重试的大字提示', photo.data.tip.show === true && /再试一次/.test(photo.data.tip.text),
      photo.data.tip)
  }

  // ---- F14 low：响应按 planId+time 定位行 ----
  {
    const w = reset()
    const elder = (await w.api.elder.create({ name: '审计F14', relation: '父亲' })).elder
    const t = futureSlot(90)
    await w.api.medicine.create({ elderId: elder.id, name: '审计药F14', dose: '1片', times: [t] })
    const today = page('pages/elder/today.js', 'today-F14')
    today.onLoad({ elderId: elder.id })
    await sleep(500)
    const groups = today.data.groups
    ok('V-F14-1 应用响应前按 planId+time 定位行（源码级）', /locateRow/.test(src('pages/elder/today.js')))
    const located = today.locateRow(groups, groups[0].items[0].planId, groups[0].items[0].time)
    ok('V-F14-2 locateRow 能定位到正确行', !!located && located.gi === 0 && located.ii === 0, located)
    ok('V-F14-3 定位不到就整体放弃（不给错行写状态）', today.locateRow(groups, 'plan-not-exist', '00:00') === null)
  }
}

// ============================================================
// 三、t2 页面跳转与性能（含量化实测）
// ============================================================
async function t2Checks() {
  section('三、t2 跳转与性能 findings 复现 + 量化')

  // ---- P1 high：建档完成 = 写入来源 + switchTab 档案页 ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    const config = require(path.join(ROOT, 'config/index.js'))
    const bind = page('pages/family/bind.js', 'bind-P1')
    bind.onLoad({})
    await sleep(300)
    bind.setData({
      'form.relation': config.FORM_DICT.RELATIONS[0],
      'form.relationIndex': 0,
      'form.name': '审计P1',
      'form.birthYear': '1950',
      'form.birthYearIndex': 60,
      'form.city': config.FORM_DICT.CITIES ? config.FORM_DICT.CITIES[0] : '上海市',
      'form.cityIndex': 0
    })
    bind.onNext()
    bind.onConsentAgree()
    await sleep(500)
    bind.onNext()
    bind.setData({
      aiMedicines: [{ key: 'ai-0', name: '审计P1药', spec: '5mg×28片', dose: '1片', unit: '片', times: ['08:00'], isKeyMed: false, confirmed: true, timesText: '08:00' }],
      aiDone: true
    })
    calls.length = 0
    bind.onSubmit()
    await sleep(1800)
    const created = (await w.api.elder.list()).list[0]
    const jump = calls.filter(function (c) { return c.api === 'switchTab' || c.api === 'redirectTo' || c.api === 'reLaunch' })
    ok('V-P1-1 建档完成后写入了「当前家人」唯一来源', w.currentElder.get() === created.id,
      { current: w.currentElder.get(), created: created.id })
    ok('V-P1-2 跳到档案页用的是 switchTab（tabBar 页不能 redirectTo）',
      jump.length > 0 && jump[jump.length - 1].api === 'switchTab' && /family\/profile/.test(jump[jump.length - 1].url),
      jump)
    ok('V-P1-2b 跳转不再经过会丢 query 的失败兜底（没有 redirectTo tabBar 页的调用）',
      jump.filter(function (c) { return c.api === 'redirectTo' }).length === 0, jump)

    // 端到端：switchTab 落到档案页（不带 query），档案页必须展示刚建的那份档案
    stack = [{ route: 'pages/index/index', options: {} }]
    stack = [{ route: 'pages/family/profile', options: {} }]
    const profile = page('pages/family/profile.js', 'profile-P1')
    profile.onLoad({})
    profile.onShow()
    await sleep(1200)
    ok('V-P1-3 档案页拿到的正是刚建的那份档案（不是列表第一位/另一位家人）',
      profile.data.elder && profile.data.elder.id === created.id,
      { shown: profile.data.elder && profile.data.elder.id, created: created.id })
  }

  // ---- P2 high：首页切换家人 → 三个 tab 页跟随 ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    const second = (await w.api.elder.create({ name: '审计P2乙', relation: '母亲' })).elder
    const list = (await w.api.elder.list()).list
    const target = list[list.length - 1]
    const other = list[0]
    ok('V-P2-0 前置条件：至少两位家人且目标不是列表第一位', list.length >= 2 && target.id !== other.id,
      { total: list.length, target: target.id, first: other.id, second: second.id })
    const idx = page('pages/index/index.js', 'index-P2')
    idx.onLoad()
    idx.onShow()
    await sleep(700)
    idx.onSelectElder({ currentTarget: { dataset: { id: target.id } } })
    await sleep(700)
    ok('V-P2-1 首页选中即落「当前家人」', w.currentElder.get() === target.id, w.currentElder.get())
    ok('V-P2-1b 首页自己的高亮也跟着走', idx.data.currentElderId === target.id, idx.data.currentElderId)

    const results = {}
    for (const spec of [['pages/family/profile.js', 'profile'], ['pages/family/medicine.js', 'medicine'], ['pages/family/plan.js', 'plan']]) {
      // eslint-disable-next-line no-await-in-loop
      const inst = page(spec[0], spec[1] + '-P2')
      inst.onLoad({})
      inst.onShow()
      // eslint-disable-next-line no-await-in-loop
      await sleep(1200)
      results[spec[1]] = inst.data.elderId || (inst.data.elder && inst.data.elder.id) || inst.data.id || ''
    }
    row('首页选中 ' + target.id + ' 后三页实际展示', JSON.stringify(results))
    ok('V-P2-2 档案页跟随当前家人', results.profile === target.id, results.profile)
    ok('V-P2-3 药品页跟随当前家人', results.medicine === target.id, results.medicine)
    ok('V-P2-4 用药页跟随当前家人', results.plan === target.id, results.plan)
    ok('V-P2-5 三页都不再取列表第一条', results.profile !== other.id && results.medicine !== other.id && results.plan !== other.id, results)

    // 原 bug 的完整复现路径：首页换人 → 切到 tab 页（onShow）→ 必须跟着换人
    idx.onSelectElder({ currentTarget: { dataset: { id: other.id } } })
    await sleep(700)
    page('pages/family/medicine.js', 'medicine-P2b').onLoad({})
    const med2 = PAGES[PAGES.length - 1]
    med2.onShow()
    await sleep(1200)
    ok('V-P2-6 再换一位家人后，新开的药品页跟着换（不是永久缓存第一次的 id）',
      med2.data.elderId === other.id, { got: med2.data.elderId, want: other.id })
  }

  // ---- P3 high：老人端 elderId 三处接线 ----
  {
    const w = reset()
    await w.api.elder.create({ name: '审计P3乙', relation: '母亲' })
    const list = (await w.api.elder.list()).list
    const target = list[list.length - 1]
    w.currentElder.set(target.id)

    const tabbar = loadComponent('components/elder-tabbar/elder-tabbar.js')
    calls.length = 0
    tabbar.onTap({ currentTarget: { dataset: { key: 'photo' } } })
    const tabCall = calls.filter(function (c) { return c.api === 'redirectTo' })[0]
    ok('V-P3-1 老人端底栏互跳带上 elderId', !!tabCall && tabCall.url.indexOf('elderId=' + encodeURIComponent(target.id)) > -1,
      tabCall && tabCall.url)

    const idx = page('pages/index/index.js', 'index-P3')
    idx.onLoad()
    idx.setData({ currentElderId: target.id })
    calls.length = 0
    idx.onSwitchToElder()
    const launch = calls.filter(function (c) { return c.api === 'reLaunch' })[0]
    ok('V-P3-2 首页切老人端带 elderId（首屏即对）',
      !!launch && launch.url.indexOf('/pages/elder/today') === 0 && launch.url.indexOf(target.id) > -1, launch && launch.url)

    const today = page('pages/elder/today.js', 'today-P3')
    today.onLoad({})
    await sleep(500)
    ok('V-P3-3 无 query 时老人端读「当前家人」而不是写死的演示档案',
      today.elderId === target.id, { got: today.elderId, want: target.id, others: list.map(function (e) { return e.id }) })

    const w2 = reset()
    const only = (await w2.api.elder.list()).list
    w2.currentElder.clear()
    const today2 = page('pages/elder/today.js', 'today-P3b')
    today2.onLoad({})
    await sleep(600)
    ok('V-P3-4 来源为空时取档案列表的当前家人并落库（pick 兜底）',
      today2.elderId === only[0].id && w2.currentElder.get() === only[0].id,
      { elderId: today2.elderId, current: w2.currentElder.get() })
  }

  // ---- P4 high：老人端出口 + 首页防循环 ----
  {
    const w = reset()
    const list = (await w.api.elder.list()).list
    const target = list[list.length - 1]
    w.currentElder.set(target.id)
    w.storage.set('role', 'elder')
    stack = [{ route: 'pages/elder/today', options: { elderId: target.id } }]
    const head = loadComponent('components/elder-head/elder-head.js')
    calls.length = 0
    head.onSwitchToChild()
    ok('V-P4-1 「⇄ 端切换」写回 role=child', w.storage.get('role', '') === 'child', w.storage.get('role', ''))
    const back = calls.filter(function (c) { return c.api === 'switchTab' || c.api === 'reLaunch' || c.api === 'redirectTo' })[0]
    ok('V-P4-2 切回子女端首页（switchTab 顺带清掉老人端页面栈）',
      !!back && /pages\/index\/index/.test(back.url), back)
    ok('V-P4-2b 切换后页面栈里不再有老人端页面', stack.every(function (p) { return p.route.indexOf('pages/elder/') !== 0 }), stack)

    // 防循环：当前页已是老人端时不 redirect
    w.storage.set('role', 'elder')
    stack = [{ route: 'pages/elder/photo', options: {} }]
    const idx = page('pages/index/index.js', 'index-P4')
    idx.onLoad()
    calls.length = 0
    idx.onShow()
    await sleep(300)
    ok('V-P4-3 role=elder 且当前页是老人端页时首页不再重定向（防返回打转）',
      calls.filter(function (c) { return /redirectTo|reLaunch/.test(c.api) }).length === 0, calls.filter(function (c) { return /redirectTo|reLaunch/.test(c.api) }))

    // 正常路径：当前页就是首页时要跳过去
    stack = [{ route: 'pages/index/index', options: {} }]
    calls.length = 0
    idx.onShow()
    await sleep(300)
    ok('V-P4-4 role=elder 且当前页是首页时正常跳老人端（守卫没有把功能关掉）',
      calls.filter(function (c) { return c.api === 'redirectTo' && /pages\/elder\/today/.test(c.url) }).length === 1,
      calls.filter(function (c) { return c.api === 'redirectTo' }))
  }

  // ---- P5 medium：首页请求数 + 静默刷新 ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    const idx = page('pages/index/index.js', 'index-P5')
    reqLog.length = 0
    idx.onLoad()
    idx.onShow()
    await sleep(800)
    const c = counts()
    row('首页冷加载请求', reqLog.length + ' 次 ' + JSON.stringify(c))
    ok('V-P5-1 首页冷加载业务请求 = 5 次（修复前 t2 实测 11 次）', reqLog.length === 5, { n: reqLog.length, c: c })
    ok('V-P5-2 完成率只用 1 次 record/list（不再按天发 7 次）', (c['/api/record/list'] || 0) === 1, c)
    const sd = idx.__setData
    reqLog.length = 0
    idx.onShow()
    await sleep(300)
    idx.onShow()
    await sleep(300)
    ok('V-P5-3 数据未变时切回首页：0 请求 0 setData', reqLog.length === 0 && idx.__setData === sd,
      { req: reqLog.length, setData: idx.__setData - sd })
    w.dbVersion.bump()
    reqLog.length = 0
    idx.onShow()
    await sleep(700)
    ok('V-P5-4 数据版本变化时照常重拉（刷新窗口不会把页面焊死）', reqLog.length > 0, reqLog.length)
  }

  // ---- P6 medium：药品页/用药页冷启动不重复拉 elder.list ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    w.currentElder.set((await w.api.elder.list()).list[0].id)

    reqLog.length = 0
    const med = page('pages/family/medicine.js', 'medicine-P6')
    med.onLoad({})
    med.onShow()
    await sleep(700)
    const cm = counts()
    row('药品页冷启动请求', reqLog.length + ' 次 ' + JSON.stringify(cm))
    ok('V-P6-1 药品页冷启动 elder/list 只 1 次', (cm['/api/elder/list'] || 0) === 1, cm)
    ok('V-P6-2 药品页冷启动总请求 4 次（修复前 5 次）', reqLog.length === 4, { n: reqLog.length, c: cm })

    const w2 = reset()
    w2.storage.set('token', 'audit-token')
    w2.currentElder.set((await w2.api.elder.list()).list[0].id)
    reqLog.length = 0
    const plan = page('pages/family/plan.js', 'plan-P6')
    plan.onLoad({})
    plan.onShow()
    await sleep(700)
    const cp = counts()
    row('用药页冷启动请求', reqLog.length + ' 次 ' + JSON.stringify(cp))
    ok('V-P6-3 用药页冷启动 elder/list 只 1 次', (cp['/api/elder/list'] || 0) === 1, cp)
    ok('V-P6-4 用药页冷启动总请求 2 次（修复前 3 次）', reqLog.length === 2, { n: reqLog.length, c: cp })
  }

  // ---- P7 medium：600ms 延时跳转在卸载时回收 ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    const elder = (await w.api.elder.list()).list[0]
    const med = (await w.api.medicine.list(elder.id)).list[0]
    ok('V-P7-0 前置条件：有可删除的药品', !!med, med && med.id)
    if (med) {
      stack = [{ route: 'pages/family/medicine', options: {} }, { route: 'pages/family/edit', options: {} }]
      const edit = page('pages/family/edit.js', 'edit-P7')
      edit.onLoad({ type: 'medicine', id: med.id, elderId: elder.id })
      await sleep(600)
      calls.length = 0
      modalResponder = function (o) { o.success({ confirm: true }) }
      edit.onDelete()
      await sleep(400)
      ok('V-P7-1 删除成功后挂上了延时跳转句柄', !!edit._navTimer)
      const beforeUnload = calls.length
      edit.onUnload()
      await sleep(900)
      const after = calls.slice(beforeUnload)
      row('卸载后仍发生的跳转调用', JSON.stringify(after))
      ok('V-P7-2 用户先返回（onUnload）后，延时跳转被回收：不再 navigateBack/reLaunch',
        after.filter(function (c) { return /navigateBack|reLaunch/.test(c.api) }).length === 0, after)
      ok('V-P7-3 不回收的旧行为会是「navigateBack → 兜底 reLaunch 首页」两跳（对照 t2 P7 实测）',
        after.length === 0, after)
    }
    const editSrc = src('pages/family/edit.js')
    ok('V-P7-4 edit/bind/profile 三处延时跳转都有句柄与 onUnload 回收',
      (editSrc.match(/_navTimer/g) || []).length >= 4 &&
      /_navTimer/.test(src('pages/family/bind.js')) && /_navTimer/.test(src('pages/family/profile.js')))
  }

  // ---- P8 low：卸载后不再 setData ----
  {
    const w = reset()
    w.storage.set('token', 'audit-token')
    const elder = (await w.api.elder.list()).list[0]
    w.currentElder.set(elder.id)
    const specs = [
      ['pages/elder/today.js', 'today-P8', {}],
      ['pages/family/medicine.js', 'medicine-P8', {}],
      ['pages/family/plan.js', 'plan-P8', {}]
    ]
    const leaked = {}
    for (const spec of specs) {
      const inst = page(spec[0], spec[1])
      inst.onLoad(spec[2])
      // eslint-disable-next-line no-await-in-loop
      await sleep(30)
      inst.onUnload()
      const at = inst.__setData
      // eslint-disable-next-line no-await-in-loop
      await sleep(500)
      leaked[spec[1]] = inst.__setData - at
    }
    row('卸载后在途回调的 setData 次数', JSON.stringify(leaked))
    ok('V-P8-1 四页卸载后都不再 setData（修复前 sos/today/medicine/plan 各 1 次）',
      Object.keys(leaked).every(function (k) { return leaked[k] === 0 }), leaked)
  }

  // ---- P9 low：录音监听器不累积 ----
  {
    const w = reset()
    const elder = (await w.api.elder.list()).list[0]
    const series = []
    for (let i = 0; i < 5; i += 1) {
      const ask = page('pages/elder/ask.js', 'ask-P9-' + i)
      ask.onLoad({ elderId: elder.id })
      // eslint-disable-next-line no-await-in-loop
      await sleep(60)
      ask.onUnload()
      series.push(recorder.stops.length)
    }
    row('进出语音页 5 次后 onStop 监听器数', JSON.stringify(series))
    ok('V-P9-1 反复进出语音页后监听器数量恒定（修复前 1→6）',
      series.every(function (n) { return n === 0 }) && recorder.errors.length === 0,
      { stops: series, errors: recorder.errors.length })
  }

  // ---- P10 low：未登录不发请求 ----
  {
    const w = reset()
    const idx = page('pages/index/index.js', 'index-P10')
    reqLog.length = 0
    idx.onLoad()
    idx.onShow()
    await sleep(400)
    ok('V-P10-1 未登录（无 token）时首页 0 业务请求', reqLog.length === 0, reqLog)
    const w2 = reset()
    w2.storage.set('token', 'audit-token')
    const idx2 = page('pages/index/index.js', 'index-P10b')
    reqLog.length = 0
    idx2.onLoad()
    idx2.onShow()
    await sleep(600)
    ok('V-P10-2 已登录时照常发请求（守卫不会把首页锁死）', reqLog.length === 5, reqLog.length)
  }

  // ---- P11 low：router 兜底保参 + warn + 失败 reject ----
  {
    const w = reset()
    calls.length = 0
    warnLog.length = 0
    const p = w.router.redirectTo('/pages/family/profile', { id: 'elder-audit-1' })
    const resolved = await p.then(function () { return 'resolved' }, function () { return 'rejected' })
    const launch = calls.filter(function (c) { return c.api === 'reLaunch' })[0]
    ok('V-P11-1 redirectTo 跳 tabBar 页失败后兜底改 reLaunch 且保留 query',
      resolved === 'resolved' && !!launch && launch.url.indexOf('id=elder-audit-1') > -1,
      { result: resolved, launch: launch && launch.url })
    ok('V-P11-2 兜底时打出了 console.warn（不再静默吞参）', warnLog.some(function (t) { return /\[router\]/.test(t) }), warnLog)
    calls.length = 0
    const p2 = w.router.switchTab('/pages/family/profile?id=1')
    const r2 = await p2.then(function () { return 'resolved' }, function () { return 'rejected' })
    ok('V-P11-3 switchTab 失败不再静默 resolve（带参调用被拒）', r2 === 'rejected', r2)
  }
}

// ============================================================
// 四、t3 设计吻合度抽样复核 + 跳转量化
// ============================================================
async function t3Checks() {
  section('四、设计吻合度抽样 + 跳转量化')

  // ---- 老人端 4 屏 + 子女端 4 屏各 1 个关键元素 ----
  {
    const w = reset()
    const elder = (await w.api.elder.create({ name: '张大爷', relation: '父亲', mobile: '13800000002' })).elder
    const [t1, t2] = futureSlots([90, 150])
    await w.api.medicine.create({ elderId: elder.id, name: '二甲双胍', spec: '0.5g×20片', dose: '1片', unit: '片', times: [t1] })
    await w.api.medicine.create({ elderId: elder.id, name: '阿托伐他汀', spec: '20mg×14片', dose: '1片', unit: '片', times: [t1] })
    await w.api.medicine.create({ elderId: elder.id, name: '钙尔奇', dose: '1片', unit: '片', times: [t2] })
    w.currentElder.set(elder.id)
    w.storage.set('token', 'audit-token')

    // 屏①：老人端用药提醒（页头 + 一顿一张卡 + 一对按钮）
    const today = page('pages/elder/today.js', 'today-fid')
    today.onLoad({ elderId: elder.id })
    await sleep(600)
    const g0 = today.data.groups[0]
    ok('V-FID-1 老人端屏① | 一顿一张卡：同一时段两味药合成 1 张卡（设计 187-196）',
      today.data.groups.length === 2 && g0.items.length === 2, { groups: today.data.groups.length, g0: g0 && g0.items.length })
    ok('V-FID-2 老人端屏① | 药名行 = 设计稿 .ename 的多行形式',
      g0.nameLines.length === 2 && /二甲双胍/.test(g0.nameLines[0].name), g0.nameLines)
    ok('V-FID-3 老人端屏① | 按钮文案逐字「✓ 已经吃 / 待会吃」（设计 193-194）',
      JSON.stringify(today.data.actions.map(function (a) { return a.label })) === JSON.stringify(['✓ 已经吃', '待会吃']))
    ok('V-FID-4 老人端屏① | 进度卡文案结构 = 设计「今日用药 4 / 6」+「还剩 N 次 · 晚 18:30」',
      /^今日用药 \d+ \/ \d+$/.test(today.data.progressText) && /还剩|没记/.test(today.data.progressSub),
      { a: today.data.progressText, b: today.data.progressSub })
    const ring = today.data.ringStyle
    const ringParts = String(today.data.ringText || '0/0').split('/')
    const ringDeg = Math.round((Number(ringParts[0]) / Math.max(1, Number(ringParts[1]))) * 360)
    ok('V-FID-5 老人端屏① | 进度环按 完成/总数 比例画弧（设计 177 stroke-dashoffset 同语义）',
      /conic-gradient\(#1E7A5F 0deg, #1E7A5F \d+deg/.test(ring) && ring.indexOf('#1E7A5F ' + ringDeg + 'deg') > -1,
      { ring: ring, ringText: today.data.ringText, deg: ringDeg })

    // 一次点击记下整顿（一顿一对按钮的语义）
    today.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today.onConfirmAction()
    await sleep(600)
    const recs = (await w.api.record.list(elder.id)).list
    ok('V-FID-6 老人端屏① | 点一次记下这一顿的全部药（设计 187-196 的粒度）',
      today.data.groups[0].items.every(function (i) { return i.status === 'taken' }) && recs.length === 2,
      { status: today.data.groups[0].items.map(function (i) { return i.status }), records: recs.length })

    // 屏②：识别页（方言卡 + 零键盘 + 🎤）
    const photo = page('pages/elder/photo.js', 'photo-fid')
    photo.onLoad({ elderId: elder.id })
    await sleep(400)
    const photoWxml = src('pages/elder/photo.wxml')
    ok('V-FID-7 老人端屏② | 「语音 · 方言切换」卡在识别屏（设计 231-237）',
      photoWxml.indexOf('方言') > -1 && photoWxml.indexOf('方言') < photoWxml.length,
      photoWxml.replace(/\s+/g, ' ').match(/方言[\s\S]{0,120}/))
    // 口径更新（2026-10-12，用户拍板）：识别页**保留**「打字提问」输入框（用户要求新增），
    // 零键盘由硬规则放宽为「主路径不依赖键盘 + 输入框不抢焦点 + 偏离在源码留痕」；
    // 主路径的硬约束（today/sos 不得有任何输入框）由 V-F12-1a 把关。
    ok('V-FID-8 老人端屏② | 零键盘放宽：主路径零键盘（相机/相册/🎤/点选皆可完成），输入框为可选补充且不抢焦点',
      !/<input[^>]*\sfocus[\s>]/.test(photoWxml) && photoWxml.indexOf('零键盘') > -1,
      { 有输入框: /<input/.test(photoWxml), 抢焦点: /<input[^>]*\sfocus[\s>]/.test(photoWxml), 偏离留痕: photoWxml.indexOf('零键盘') > -1 })
    ok('V-FID-9 老人端屏② | 方言选择落 storage 且语音页读同一 key',
      /storage\.set\(DIALECT_KEY/.test(src('pages/elder/photo.js')))

    // 屏③：语音页（识别结果来源行 + 按住说话）
    const ask = page('pages/elder/ask.js', 'ask-fid')
    w.storage.set('dialect', 'dialect')
    ask.onLoad({ elderId: elder.id })
    await sleep(400)
    ok('V-FID-10 老人端屏③ | 语音页读到识别页选的方言（设计 244「普通话 · 已识别成功」的来源行）',
      ask.data.dialect === 'dialect', ask.data.dialect)
    ok('V-FID-11 老人端屏③ | 有「按住说话」交互（设计 249-252）',
      /按住说话/.test(src('pages/elder/ask.wxml')))

    // 屏④（SOS）整块随 2026-10-20 页面下线移除：那一页只有 setTimeout 模拟链路、
    // 不会真的拨号，屏幕上却写「正在拨打 120」—— 对老人是实打实的安全误导。

    // 子女端四屏
    const idx = page('pages/index/index.js', 'index-fid')
    idx.onLoad()
    idx.onShow()
    await sleep(700)
    const childHome = src('includes/child-home.wxml')
    ok('V-FID-14 子女端屏② | 进度环按比例画弧 + 副文案「还有 N 次待确认」（设计 441-452）',
      /conic-gradient/.test(idx.data.ringStyle) && /待确认|没落定/.test(idx.data.progressSub),
      { ring: idx.data.ringStyle.slice(0, 60), sub: idx.data.progressSub })
    ok('V-FID-15 子女端屏② | 老人切换 = 圆形头像 + 下方称呼，头像取档案称呼首字',
      /avatarText/.test(childHome) && idx.data.elders.every(function (e) { return e.avatarText === String(e.name).slice(0, 1) }),
      idx.data.elders.map(function (e) { return e.name + '→' + e.avatarText }))
    ok('V-FID-16 子女端屏② | 问候副文案逐字「今天由你守护{称呼}的用药」（设计 420）',
      /今天由你守护/.test(childHome))
    ok('V-FID-17 子女端屏④ | 档案页五张卡与设计 ④ 一致（慢病/过敏/医嘱/饮食/复诊）',
      ['慢性病', '过敏史', '医嘱', '饮食注意', '复诊安排'].every(function (k) { return src('pages/family/profile.wxml').indexOf(k) > -1 }))
    const med = page('pages/family/medicine.js', 'medicine-fid')
    med.onLoad({})
    await sleep(600)
    ok('V-FID-18 子女端屏⑤ | 药品页统计条三格（设计 626-630）',
      typeof med.data.totalCount === 'number' && typeof med.data.lowCount === 'number' && typeof med.data.expiringCount === 'number',
      { total: med.data.totalCount, low: med.data.lowCount, expiring: med.data.expiringCount })
    const plan = page('pages/family/plan.js', 'plan-fid')
    plan.onLoad({})
    await sleep(600)
    ok('V-FID-19 子女端屏⑥ | 用药页进度文案「今日完成 x / y」+ 待确认（设计 718-719）',
      /今日完成/.test(plan.data.progressText || '') || /今日完成/.test(src('pages/family/plan.wxml') + src('pages/family/plan.js')),
      plan.data.progressText)
    ok('V-FID-20 子女端屏⑥ | 待办条目按钮二选一（设计 761/766「确认」/「提醒」）',
      /确认/.test(src('pages/family/plan.wxml')) && /提醒/.test(src('pages/family/plan.wxml')))
    ok('V-FID-21 子女端屏⑦ | 品牌页存在且有 slogan「银龄有伴 · 用药无忧」（设计 810）',
      /银龄有伴/.test(src('pages/consent/brand.wxml')) && /用药无忧/.test(src('pages/consent/brand.wxml')))
  }

  // ---- 跳转量化：页面栈深度 / 栈内容 ----
  section('四之二、跳转量化实测')
  {
    const w = reset()
    const elder = (await w.api.elder.list()).list[0]
    w.currentElder.set(elder.id)
    const tabbar = loadComponent('components/elder-tabbar/elder-tabbar.js')
    stack = [{ route: 'pages/elder/today', options: { elderId: elder.id } }]
    const depths = []
    const urls = []
    // 10 次点击里含 3 次「点当前栏」（不该有跳转）+ 7 次真实互跳
    const keys = ['photo', 'photo', 'ask', 'ask', 'sos', 'sos', 'today', 'photo', 'ask', 'today']
    let active = 'today'
    for (let i = 0; i < keys.length; i += 1) {
      const inst = Object.assign({}, tabbar)
      inst.data = { active: active, tabs: tabbar.data.tabs }
      calls.length = 0
      inst.onTap({ currentTarget: { dataset: { key: keys[i] } } })
      const url = (calls[0] && calls[0].url) || ''
      if (url) {
        active = keys[i]
        stack.pop()
        stack.push({ route: routeOf(url), options: queryOf(url) })
      }
      urls.push({ key: keys[i], active: active, url: url })
      depths.push(stack.length)
    }
    row('老人端 today→photo→ask→sos 各来回点 10 次后的页面栈深度', JSON.stringify(depths))
    ok('V-PERF-1 老人端互跳 10 次后页面栈深度恒为 1（不会攒返回记录）',
      depths.every(function (d) { return d === 1 }), depths)
    const realJumps = urls.filter(function (u) { return u.url })
    ok('V-PERF-2 每次实际互跳都带 elderId（避免目标页退回列表第一条）',
      realJumps.length === 7 && realJumps.every(function (u) { return u.url.indexOf('elderId=') > -1 }),
      urls)
    ok('V-PERF-2b 点当前栏（3 次）不产生跳转', urls.filter(function (u) { return !u.url }).length === 3, urls)

    // 首页切老人端再返回：栈内容
    const idx = page('pages/index/index.js', 'index-stack')
    idx.onLoad()
    idx.onShow()
    await sleep(700)
    stack = [{ route: 'pages/index/index', options: {} }]
    idx.onSwitchToElder()
    const afterSwitch = stack.map(function (p) { return p.route + JSON.stringify(p.options) })
    const head = loadComponent('components/elder-head/elder-head.js')
    head.onSwitchToChild()
    const afterBack = stack.map(function (p) { return p.route + JSON.stringify(p.options) })
    row('切老人端后的栈', JSON.stringify(afterSwitch))
    row('⇄ 切回子女端后的栈', JSON.stringify(afterBack))
    ok('V-PERF-3 首页切老人端后栈里只剩老人端首页且带 elderId',
      afterSwitch.length === 1 && afterSwitch[0].indexOf('pages/elder/today') > -1 && afterSwitch[0].indexOf(elder.id) > -1,
      afterSwitch)
    ok('V-PERF-4 老人端 ⇄ 回子女端后栈里只剩首页（老人端页面全部出栈）',
      afterBack.length === 1 && afterBack[0].indexOf('pages/index/index') > -1, afterBack)

    // tab 页互切的 onLoad/onShow 请求数
    w.storage.set('token', 'audit-token')
    const table = {}
    const specs = [
      ['pages/index/index.js', 'index', {}],
      ['pages/family/profile.js', 'profile', {}],
      ['pages/family/medicine.js', 'medicine', {}],
      ['pages/family/plan.js', 'plan', {}]
    ]
    for (const spec of specs) {
      const inst = page(spec[0], spec[1] + '-tabsw')
      reqLog.length = 0
      inst.onLoad(spec[2])
      inst.onShow()
      // eslint-disable-next-line no-await-in-loop
      await sleep(1200)
      const cold = reqLog.length
      const coldBreak = JSON.stringify(counts())
      const coldSd = inst.__setData
      reqLog.length = 0
      inst.onShow()
      // eslint-disable-next-line no-await-in-loop
      await sleep(900)
      const warm = reqLog.length
      const warmSd = inst.__setData - coldSd
      reqLog.length = 0
      inst.onShow()
      // eslint-disable-next-line no-await-in-loop
      await sleep(600)
      const warm2 = reqLog.length
      const warm2Sd = inst.__setData - coldSd - warmSd
      table[spec[1]] = { cold: cold, coldSd: coldSd, breakdown: JSON.parse(coldBreak), warm: warm, warmSd: warmSd, warm2: warm2, warm2Sd: warm2Sd }
    }
    row('tab 页首次进入（onLoad+onShow）请求数', JSON.stringify(Object.keys(table).map(function (k) {
      return k + '=' + table[k].cold + table[k].breakdown
    })))
    row('再 onShow / 第三次 onShow 的请求数', JSON.stringify(Object.keys(table).map(function (k) {
      return k + '=' + table[k].warm + '/' + table[k].warm2
    })))
    ok('V-PERF-5 四个常驻 tab 页首次进入请求数：首页 5 / 档案页 7（含 t1 F12 欠账 3）/ 药品 4 / 用药 2',
      table.index.cold === 5 && table.medicine.cold === 4 && table.plan.cold === 2 && table.profile.cold === 7, table)
    ok('V-PERF-6 常驻 tab 页数据未变时 onShow 不发请求（四个页面都为 0）',
      Object.keys(table).every(function (k) { return table[k].warm === 0 && table[k].warm2 === 0 }), table)
    ok('V-PERF-6b 常驻 tab 页数据未变时 onShow 也不 setData（四个页面都为 0 次）',
      Object.keys(table).every(function (k) { return table[k].warmSd === 0 && table[k].warm2Sd === 0 }),
      Object.keys(table).map(function (k) { return k + '=' + table[k].warmSd + '/' + table[k].warm2Sd }))

    // 定时器清理
    const today = page('pages/elder/today.js', 'today-timers')
    today.onLoad({ elderId: elder.id })
    await sleep(600)
    today.onShow()
    const pollAfterShow = liveIntervals.size
    today.onHide()
    const pollAfterHide = liveIntervals.size
    today.onShow()
    today.onUnload()
    await sleep(400)
    row('老人端 15s 轮询：onShow 后 / onHide 后 / onUnload 后的存活 interval', [pollAfterShow, pollAfterHide, liveIntervals.size].join(' / '))
    ok('V-PERF-7 onShow 起轮询、onHide 停、onUnload 后定时器归零',
      pollAfterShow === 1 && pollAfterHide === 0 && liveIntervals.size === 0 && liveTimers.size === 0,
      { afterShow: pollAfterShow, afterHide: pollAfterHide, intervals: liveIntervals.size, timers: liveTimers.size })

    // 静默刷新是否跳过 setData（老人端 today 15s 轮询路径）
    const today2 = page('pages/elder/today.js', 'today-silent')
    today2.onLoad({ elderId: elder.id })
    await sleep(600)
    const sd2 = today2.__setData
    await today2.load(true)
    await today2.load(true)
    ok('V-PERF-8 老人端静默刷新两次内容不变时 setData = 0',
      today2.__setData === sd2, { delta: today2.__setData - sd2 })
    ok('V-PERF-8b 静默刷新照样发请求（跳过的是重渲染，不是刷新）', reqLog.length > 0)
  }
}

// ============================================================
// 五、t10：scheduledAt/slot 口径 + 客户端拦截 + 防假成功（数据完整性）
//   - A 段：服务端「唯一解析口径」纯函数（直接 require mock，不经过页面）
//   - B 段：客户端提交前自检（date 缺失/时段形状坏时不许发请求）
//   - C 段：确认之后以「重拉的 plan/today」为准，不报假成功
// 隔离后端的端到端实测（PORT/DB_FILE + 注入坏记录 + 重启自愈）由 t10 的临时脚本
// tools/_t10-iso.tmp.js 完成，原始输出见验证报告；本段是常驻回归。
// ============================================================
async function t10Checks() {
  section('五、t10 scheduledAt 口径 / 客户端拦截 / 防假成功')

  // ---------- A) 服务端唯一解析口径（纯函数） ----------
  {
    const w = reset()
    const mock = w.mock
    const long = function (fn) {
      try { fn(); return null } catch (err) { return err && err.message ? err.message : String(err) }
    }
    ok('V-T10-A0 mock 导出了唯一解析口径（parseScheduledAt/normalizeSlot/recordDateOf/recordMatches）',
      typeof mock.parseScheduledAt === 'function' && typeof mock.normalizeSlot === 'function' &&
      typeof mock.recordDateOf === 'function' && typeof mock.recordMatches === 'function')

    const m1 = long(function () { mock.parseScheduledAt('undefined 08:00') })
    ok('V-T10-A1 旧形状 scheduledAt="undefined 08:00" 被拒且文案可读',
      !!m1 && m1.indexOf('日期不合法') > -1, m1)
    const m2 = long(function () { mock.parseScheduledAt('') })
    ok('V-T10-A2 空 scheduledAt 被拒（文案：缺少用药时间）', !!m2 && m2.indexOf('缺少用药时间') > -1, m2)
    const m3 = long(function () { mock.parseScheduledAt('2026-13-99 99:99') })
    ok('V-T10-A3 越界日期 2026-13-99 99:99 被拒', !!m3 && m3.indexOf('日期不合法') > -1, m3)
    const m4 = long(function () { mock.parseScheduledAt('2026-10-08') })
    ok('V-T10-A4 只有日期没有时段被拒', !!m4 && m4.indexOf('时间点不合法') > -1, m4)

    const p1 = mock.parseScheduledAt('2026-10-08 8:00')
    ok('V-T10-A5 少前导零的 8:00 被归一化成 08:00（旧坏记录的那一侧形状）',
      p1.date === '2026-10-08' && p1.slot === '08:00', p1)
    const p2 = mock.parseScheduledAt('2026-10-08 7:05')
    ok('V-T10-A6 7:05 归一化成 07:05', p2.slot === '07:05', p2)

    // 旧实现的算术复算（不跑旧代码）：固定偏移把 08:00 切成 8:00，与计划里的 08:00 严格不相等
    const legacyOld = 'undefined 08:00'.slice(11, 16)
    ok('V-T10-A7 旧固定偏移复算：slice(11,16) 得到 "8:00" ≠ 计划里的 "08:00"（假成功的根因）',
      legacyOld === '8:00' && legacyOld !== '08:00', legacyOld)
    const mockCode = src('mock/index.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    ok('V-T10-A8 固定偏移切割已从 mock 代码里移除（注释里保留说明不算）',
      !/slice\(\s*0\s*,\s*10\s*\)/.test(mockCode) && !/slice\(\s*11\s*,\s*16\s*\)/.test(mockCode),
      (src('mock/index.js').match(/slice\(\s*1?[01]\s*,\s*16\s*\)|slice\(\s*0\s*,\s*10\s*\)/g) || []))

    // ---- 新口径（captain 裁定 / 基线 §4）：坏记录的「归属日」只由**它自己的时间戳**决定 ----
    // 历史坏记录的**原样形状**（用户库里就是这种）：scheduledAt 取不出日期、slot 少前导零。
    const legacyBadShape = { id: 'x', planId: 'plan-001', scheduledAt: 'undefined  8:00', slot: '8:00', action: 'taken' }
    const DATES3 = ['2026-10-08', '2026-10-07', '2026-10-09']
    // A9 的原意图（slot 归一化后能匹配计划里的 08:00）保持不变；新口径额外要求这条记录
    // 能「归到查询当日」——fixture 因此补一个落在 2026-10-08 的 takenAt。
    const qDay = new Date(2026, 9, 8, 12, 0, 0).getTime()
    const badRecord = Object.assign({}, legacyBadShape, { takenAt: qDay })
    ok('V-T10-A9 自愈成立：slot="8:00" 归一化后匹配计划 08:00，且归属日（takenAt）落在查询当日才认账',
      mock.normalizeSlot('8:00') === '08:00' &&
      mock.recordMatches(badRecord, '2026-10-08', '08:00') === true)
    ok('V-T10-A10 坏记录取不到 scheduledAt 的日期（recordDateOf = ""），归属日改由自身时间戳决定',
      mock.recordDateOf(badRecord) === '' && mock.recordStampDate(badRecord) === '2026-10-08',
      { dateOf: mock.recordDateOf(badRecord), stamp: mock.recordStampDate(badRecord) })

    // 规则双向成立：归属日 ≠ 查询日 → 不匹配；挪到前一天后只有前一天认账
    const prevRecord = Object.assign({}, legacyBadShape, { takenAt: new Date(2026, 9, 7, 12, 0, 0).getTime() })
    ok('V-T10-A10b 归属日不等于查询日则不匹配（takenAt 挪到 2026-10-07 后只有 10-07 认账）',
      mock.recordMatches(badRecord, '2026-10-07', '08:00') === false &&
      mock.recordMatches(badRecord, '2026-10-09', '08:00') === false &&
      mock.recordMatches(prevRecord, '2026-10-07', '08:00') === true &&
      mock.recordMatches(prevRecord, '2026-10-08', '08:00') === false,
      DATES3.map(function (d) { return d + '=' + mock.recordMatches(prevRecord, d, '08:00') }))

    // 归属日取值顺序 = takenAt → confirmedAt → createdAt（取第一个可用值）
    const pick1 = Object.assign({}, legacyBadShape, { takenAt: qDay, confirmedAt: 1, createdAt: 1 })
    const pick2 = Object.assign({}, legacyBadShape, { confirmedAt: new Date(2026, 9, 7, 9, 0, 0).getTime(), createdAt: 1 })
    const pick3 = Object.assign({}, legacyBadShape, { createdAt: new Date(2026, 9, 9, 9, 0, 0).getTime() })
    ok('V-T10-A10c 归属日取值顺序为 takenAt → confirmedAt → createdAt（第一个可用值）',
      mock.recordStampDate(pick1) === '2026-10-08' &&
      mock.recordStampDate(pick2) === '2026-10-07' &&
      mock.recordStampDate(pick3) === '2026-10-09' &&
      mock.recordMatches(pick1, '2026-10-08', '08:00') === true &&
      mock.recordMatches(pick2, '2026-10-07', '08:00') === true &&
      mock.recordMatches(pick3, '2026-10-09', '08:00') === true,
      [mock.recordStampDate(pick1), mock.recordStampDate(pick2), mock.recordStampDate(pick3)])

    // 时间戳全部不可用（0 / 缺失 / 非数字）→ 对任何一天都不认账（不得保留 any-day 回退）
    const zeroStamps = Object.assign({}, legacyBadShape, { takenAt: 0, confirmedAt: 0, createdAt: 0 })
    const noStamps = Object.assign({}, legacyBadShape)
    const junkStamps = Object.assign({}, legacyBadShape, { takenAt: 'abc', confirmedAt: null, createdAt: 0 })
    const unusableMatrix = DATES3.map(function (d) {
      const zero = mock.recordMatches(zeroStamps, d, '08:00')
      const none = mock.recordMatches(noStamps, d, '08:00')
      const junk = mock.recordMatches(junkStamps, d, '08:00')
      return d + '=' + [zero, none, junk].join('/')
    })
    ok('V-T10-A10d 时间戳全部不可用时，10-08 / 10-07 / 10-09 三个日期逐一 false（0 / 缺失 / 非数字三态）',
      mock.recordStampDate(zeroStamps) === '' && mock.recordStampDate(noStamps) === '' && mock.recordStampDate(junkStamps) === '' &&
      unusableMatrix.every(function (x) { return x.indexOf('true') === -1 }),
      unusableMatrix)

    // ---- 原 residual probe R-T10-1（跨天自愈副作用）→ 改为「已关闭」的证据断言 ----
    // 旧行为：{ createdAt: 1 } 的坏记录对**任何一天**都算 taken（t10 F-T10-1 实测 date=2026-10-07 也报 taken），
    // 还会把当天的漏服派生挡掉。t15 的 round 2 R5 起改为「按记录自身时间戳归日，不可用则不认账」。
    const oldProbeShape = Object.assign({}, legacyBadShape, { createdAt: 1 }) // 1970-01-01：有戳，但落在别的日子
    const closedMatrix = DATES3.map(function (d) { return d + '=' + mock.recordMatches(oldProbeShape, d, '08:00') })
    row('原 R-T10-1 关闭依据（命令 node tools/verify-t5.js；直调 mock.recordMatches）', closedMatrix.join('  '))
    ok('V-T10-A10e 【原 R-T10-1 已关闭】{createdAt:1} 的坏记录不再跨天命中：三个日期全 false（旧行为在 10-07 为 true）',
      mock.recordStampDate(oldProbeShape) === '1970-01-01' &&
      closedMatrix.every(function (x) { return x.indexOf('true') === -1 }),
      closedMatrix)
    closedProbes.push({
      id: 'R-T10-1',
      title: '无日期的历史坏记录跨天也算「已确认」（自愈的副作用）',
      closedBy: 't15 round 2 R5：mock/index.js:259-276 recordStampDate（takenAt→confirmedAt→createdAt）/ :308-317 recordMatches（归属日必须等于查询日）',
      command: 'node tools/verify-t5.js —— 本节 V-T10-A9 / A10 / A10b / A10c / A10d / A10e 全绿即为关闭证据',
      output: closedMatrix.join('  ') + '；时间戳全不可用（0 / 缺失 / 非数字）三态同样全 false（A10d），' +
        '只有归属日落在查询当日才认账（A9 与 A10b 双向实测）。'
    })
    ok('V-T10-A11 坏记录不会污染别的时段（只按归一化后的 slot 匹配）',
      mock.recordMatches(badRecord, '2026-10-08', '12:00') === false &&
      mock.recordMatches(badRecord, '2026-10-08', '20:00') === false)

    // 已知缺口（见残留探针 R-T10-2）：越界时段形状仍被接受，但至少不能匹配到任何合法时段
    const overflow = long(function () { return mock.parseScheduledAt('2026-10-08 25:00') })
    const overflowRecord = { slot: '25:00', scheduledAt: '2026-10-08 25:00' }
    if (overflow === null) {
      residualProbes.push({
        id: 'R-T10-2',
        title: '小时/分钟越界的时段未被拒（"25:00" / "08:60" 会被写库）',
        observed: 'parseScheduledAt("2026-10-08 25:00") 未抛错；隔离后端实测 HTTP 200 / code:0 / status=taken，' +
          '库内落成 record-1001 slot="25:00"（"08:60" 同理落成 slot="08:60"）；日历上不存在的 2026-02-31 也被接受',
        impact: '又造出「永远匹配不上的记录 + 假成功」这一类形状（服务器唯一口径应自洽）。App 正常链路到不了' +
          '（客户端 submitGuard 只校验形状、plan 写入侧有 0-23 校验），且 V-T10-A12 保证它不会污染合法时段。'
      })
    }
    ok('V-T10-A12 越界时段（25:00）不会匹配到任何合法时段，因此不会把这一顿说成已确认',
      mock.recordMatches(overflowRecord, '2026-10-08', '08:00') === false &&
      mock.recordMatches(overflowRecord, '2026-10-08', '12:00') === false &&
      mock.recordMatches(overflowRecord, '2026-10-08', '20:00') === false)
    ok('V-T10-A13 normalizeSlot 对越界值原样返回（不静默改写成合法值）',
      mock.normalizeSlot('25:00') === '25:00' && mock.normalizeSlot('08:60') === '08:60')
    const shortMinute = long(function () { return mock.parseScheduledAt('2026-10-08 12:0') })
    ok('V-T10-A14 只有一位分钟的 "12:0" 被拒（注释里写的 "7:5"→"07:05" 与实现不一致，见 R-T10-3）',
      typeof shortMinute === 'string' && shortMinute.indexOf('时间点不合法') > -1, shortMinute)
  }

  // ---------- B) 客户端提交前自检（老人端 today / 子女端 plan） ----------
  {
    const w = reset()
    const elder = (await w.api.elder.create({ name: '审计T10', relation: '父亲' })).elder
    const slot = futureSlot(90)
    await w.api.medicine.create({ elderId: elder.id, name: '审计T10药', dose: '1片', unit: '片', times: [slot] })

    // ---- 老人端：date 缺失 ----
    const today = page('pages/elder/today.js', 'today-T10B')
    today.onLoad({ elderId: elder.id })
    await sleep(600)
    ok('V-T10-B0 前置：老人端加载出一顿待吃', today.data.groups.length === 1 && today.data.date ===
      (await w.api.plan.today(elder.id)).date, { date: today.data.date })
    today.setData({ date: '' })
    reqLog.length = 0
    today.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today.onConfirmAction()
    await sleep(400)
    ok('V-T10-B1 老人端 date 缺失时点「已经吃」：0 个 record/confirm 请求',
      reqLog.filter(function (u) { return u.indexOf('/api/record/confirm') > -1 }).length === 0, reqLog)
    ok('V-T10-B2 并给出可读大字提示「页面还没加载好，请稍后再点」',
      today.data.tip.show === true && /页面还没加载好/.test(today.data.tip.text), today.data.tip)
    ok('V-T10-B3 拦下时弹层仍在（数据回来可以直接再点一次）', today.data.confirmOpen === true)
    ok('V-T10-B4 拦下时提交锁没有被占用', Object.keys(today.submittingKeys).length === 0, Object.keys(today.submittingKeys))

    // ---- 老人端：时段形状坏 ----
    const today2 = page('pages/elder/today.js', 'today-T10B2')
    today2.onLoad({ elderId: elder.id })
    await sleep(600)
    today2.setData({ 'groups[0].items[0].time': '8:00' })
    reqLog.length = 0
    today2.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today2.onConfirmAction()
    await sleep(300)
    ok('V-T10-B5 时段形状坏时同样不发请求', reqLog.filter(function (u) { return u.indexOf('/api/record/confirm') > -1 }).length === 0, reqLog)
    ok('V-T10-B6 并提示「这一顿的时间不对」', today2.data.tip.show === true && /时间不对/.test(today2.data.tip.text), today2.data.tip)

    // ---- 正向对照：正常情况照样能提交（守卫没有把功能关死） ----
    const today3 = page('pages/elder/today.js', 'today-T10B3')
    today3.onLoad({ elderId: elder.id })
    await sleep(600)
    reqLog.length = 0
    today3.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today3.onConfirmAction()
    await sleep(900)
    ok('V-T10-B7 正向对照：正常路径确实发出 record/confirm 并落成 taken',
      reqLog.filter(function (u) { return u.indexOf('/api/record/confirm') > -1 }).length === 1 &&
      today3.data.groups[0].items[0].status === 'taken',
      { req: reqLog, status: today3.data.groups[0].items[0].status })

    // ---- 幂等键空串的依据 ----
    ok('V-T10-B8 日期不合法时 buildIdempotencyKey 返回空串（页面据此拦下）',
      w.util.buildIdempotencyKey('elder-1', 'plan-1', '', '08:00') === '' &&
      w.util.buildIdempotencyKey('elder-1', 'plan-1', 'undefined', '08:00') === '' &&
      w.util.buildIdempotencyKey('elder-1', 'plan-1', '2026-10-08', '08:00') !== '')

    // ---- 子女端 plan 页：date 缺失 ----
    const w2 = reset()
    w2.storage.set('token', 'audit-token')
    const elder2 = (await w2.api.elder.create({ name: '审计T10子女端', relation: '母亲' })).elder
    const slot2 = futureSlot(120)
    await w2.api.medicine.create({ elderId: elder2.id, name: '审计T10药B', dose: '1片', times: [slot2] })
    w2.currentElder.set(elder2.id)
    const plan = page('pages/family/plan.js', 'plan-T10B')
    plan.onLoad({})
    plan.onShow()
    await sleep(700)
    const gi = plan.data.groups.findIndex(function (g) { return g.items.some(function (i) { return i.pending }) })
    const ii = gi > -1 ? plan.data.groups[gi].items.findIndex(function (i) { return i.pending }) : -1
    ok('V-T10-B9 前置：子女端用药页有可确认的待办行', gi > -1 && ii > -1, plan.data.groups.length)
    if (gi > -1 && ii > -1) {
      plan.setData({ date: '' })
      reqLog.length = 0
      calls.length = 0
      plan.onConfirm({ currentTarget: { dataset: { gi: gi, ii: ii } } })
      await sleep(300)
      ok('V-T10-B10 子女端 date 缺失时点「确认」：0 个 record/confirm 请求',
        reqLog.filter(function (u) { return u.indexOf('/api/record/confirm') > -1 }).length === 0, reqLog)
      const toast = calls.filter(function (c) { return c.api === 'showToast' }).slice(-1)[0]
      ok('V-T10-B11 子女端给出可读 toast「页面还没加载好，请稍后再点」',
        !!toast && /页面还没加载好/.test(toast.title), toast)
      ok('V-T10-B12 拦下时没有占用提交锁', Object.keys(plan.submittingKeys).length === 0, Object.keys(plan.submittingKeys))
    }
  }

  // ---------- C) 防假成功：以重拉的 plan/today 为准 ----------
  {
    const w = reset()
    // 每个子场景一位独立家人 + 一顿未来的药：上一段把这一顿确认掉之后，同一个 elder 就没有待办行了
    const mk = async function (name, minutes) {
      const elder = (await w.api.elder.create({ name: name, relation: '父亲' })).elder
      const slot = futureSlot(minutes)
      await w.api.medicine.create({ elderId: elder.id, name: name + '药', dose: '1片', times: [slot] })
      return elder
    }

    // ---- 成功路径：确认后必须重拉 plan/today，并说「已记下了」 ----
    const elderA = await mk('审计T10C1', 90)
    const today = page('pages/elder/today.js', 'today-T10C')
    today.onLoad({ elderId: elderA.id })
    await sleep(600)
    reqLog.length = 0
    today.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today.onConfirmAction()
    await sleep(900)
    const afterConfirm = reqLog.slice()
    const iConfirm = afterConfirm.findIndex(function (u) { return u.indexOf('/api/record/confirm') > -1 })
    const iReload = afterConfirm.findIndex(function (u, idx) { return idx > iConfirm && u.indexOf('/api/plan/today') > -1 })
    ok('V-T10-C1 确认成功后会重拉 plan/today 做复核（不是只看 HTTP 200）',
      iConfirm > -1 && iReload > iConfirm, afterConfirm)
    ok('V-T10-C2 复核通过才说「已记下了！」', /已记下了/.test(today.data.tip.text), today.data.tip)
    ok('V-T10-C3 复核后弹层关闭', today.data.confirmOpen === false)
    ok('V-T10-C4 复核后视图状态确实来自服务端（taken）', today.data.groups[0].items[0].status === 'taken')

    // ---- 假成功场景：接口成功、但重拉回来的状态没变 ----
    const elderB = await mk('审计T10C2', 100)
    const today2 = page('pages/elder/today.js', 'today-T10C2')
    today2.onLoad({ elderId: elderB.id })
    await sleep(600)
    ok('V-T10-C4b 前置：新家人有一顿待吃', today2.data.groups.length === 1 && today2.data.groups[0].items[0].status === 'pending',
      today2.data.groups.map(function (g) { return g.items.map(function (i) { return i.status }) }))
    const realConfirm = w.api.record.confirm
    const realToday = w.api.plan.today
    // 接口谎报成功，但 plan/today 始终返回「没变」的那份（模拟记录匹配不上）
    w.api.record.confirm = function () {
      return Promise.resolve({ recordId: 'fake-1', status: 'taken', quotaBack: 1, nextRemindAt: null })
    }
    let refetchB = 0
    w.api.plan.today = function () {
      refetchB += 1
      return Promise.resolve({ date: today2.data.date, list: [] })
    }
    today2.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    await sleep(30)
    ok('V-T10-C4c 前置：点击后确实进了二次确认层', today2.data.confirmOpen === true, today2.data.confirmOpen)
    today2.onConfirmAction()
    await sleep(700)
    ok('V-T10-C4d 谎报成功场景下页面确实重拉了 plan/today（复核请求发出去了）', refetchB >= 1, refetchB)
    ok('V-T10-C5 接口谎报成功时，页面如实说「这一顿没记上，请再点一次」',
      /没记上/.test(today2.data.tip.text), today2.data.tip)
    ok('V-T10-C6 且不出现「已记下了」的假成功文案', !/已记下了/.test(String(today2.data.tip.text)))
    ok('V-T10-C7 并保留弹层（同一幂等键可以安全重试）', today2.data.confirmOpen === true)
    ok('V-T10-C8 提交锁已释放（重试能点动）', Object.keys(today2.submittingKeys).length === 0)
    w.api.record.confirm = realConfirm
    w.api.plan.today = realToday

    // ---- 复核请求本身失败：不许谎报成功 ----
    const elderC = await mk('审计T10C3', 110)
    const today3 = page('pages/elder/today.js', 'today-T10C3')
    today3.onLoad({ elderId: elderC.id })
    await sleep(600)
    const realToday3 = w.api.plan.today
    // 复核那一次请求失败（首屏已经加载完了，从这里开始的 plan/today 一律失败）
    w.api.plan.today = function () {
      return Promise.reject(new Error('网络异常，请检查网络后重试'))
    }
    today3.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    today3.onConfirmAction()
    await sleep(800)
    ok('V-T10-C9 复核读不到时如实说「已经提交，但没读到最新状态」，不谎报成功',
      /没读到最新状态/.test(today3.data.tip.text) && !/已记下了/.test(String(today3.data.tip.text)), today3.data.tip)
    w.api.plan.today = realToday3

    // ---- 子女端：接口成功但状态没变 → 说没记上 ----
    const w2 = reset()
    w2.storage.set('token', 'audit-token')
    const elder2 = (await w2.api.elder.create({ name: '审计T10C子女', relation: '母亲' })).elder
    const slot2 = futureSlot(120)
    await w2.api.medicine.create({ elderId: elder2.id, name: '审计T10药D', dose: '1片', times: [slot2] })
    w2.currentElder.set(elder2.id)
    const plan = page('pages/family/plan.js', 'plan-T10C')
    plan.onLoad({})
    plan.onShow()
    await sleep(700)
    const gi = plan.data.groups.findIndex(function (g) { return g.items.some(function (i) { return i.pending }) })
    const ii = gi > -1 ? plan.data.groups[gi].items.findIndex(function (i) { return i.pending }) : -1
    if (gi > -1 && ii > -1) {
      w2.api.record.confirm = function () {
        return Promise.resolve({ recordId: 'fake-2', status: 'taken', quotaBack: 1 })
      }
      const realPlan = w2.api.plan.today
      let refetchC = 0
      w2.api.plan.today = function () {
        refetchC += 1
        return Promise.resolve({ date: plan.data.date, list: [] })
      }
      plan._loadedAt = 0
      plan.onConfirm({ currentTarget: { dataset: { gi: gi, ii: ii } } })
      await sleep(900)
      ok('V-T10-C12 子女端同样重拉了 plan/today 做复核（不是只看接口返回）', refetchC >= 1, {
        refetch: refetchC,
        realIsStillReal: realPlan !== w2.api.plan.today
      })
      ok('V-T10-C10 子女端同样以重拉结果为准：没变成已服就说「这一顿没记上」',
        /没记上/.test(plan.data.tip.text), plan.data.tip)
      ok('V-T10-C11 子女端不出现假成功的「已记下」', !/已记下：/.test(String(plan.data.tip.text)))
    }
  }
}

// ============================================================
async function main() {
  await staticChecks()
  await t1Checks()
  await t2Checks()
  await t3Checks()
  await t10Checks()

  console.log('\n============================================================')
  if (closedProbes.length) {
    console.log('已关闭探针（保留证据，不再计入残留；t17）')
    closedProbes.forEach(function (p) {
      console.log('  ✓ ' + p.id + ' ' + p.title)
      console.log('    关闭依据：' + p.closedBy)
      console.log('    命令：' + p.command)
      console.log('    输出：' + p.output)
    })
  }
  if (residualProbes.length) {
    console.log('残留探针（不是 t4 findings 的 requiredFix，如实记录交队长）')
    residualProbes.forEach(function (p) {
      console.log('  ! ' + p.id + ' ' + p.title)
      console.log('    实测：' + p.observed)
      console.log('    影响：' + p.impact)
    })
  }
  console.log('verify-t5: ' + pass + '/' + names.length + ' 项断言通过')
  if (failures.length) {
    console.log('失败 ' + failures.length + ' 项：')
    failures.forEach(function (f) { console.log('  ✗ ' + f) })
    console.log('============================================================')
    process.exitCode = 1
    return
  }
  console.log('verify-t5: 全部通过')
  console.log('============================================================')
  process.exitCode = 0
}

main().then(null, function (err) {
  console.error('verify-t5 运行异常：', err && err.stack ? err.stack : err)
  process.exitCode = 2
})
