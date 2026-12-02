#!/usr/bin/env node
// tools/shot.js —— 按**真实手机视口**截图（默认 375×812 @2x = 750×1624 PNG）
//
// 为什么不用 `msedge --headless --screenshot --window-size=375,812`：
// Windows 上无头窗口有**最小宽度**（实测传 375 会被撑成 492），而项目的 rpx→px
// 是按 375 折算的（design-preview.js 里 1rpx = 0.5px）。视口一宽：
//   · 整页元素被拉宽，和真机不是一回事；
//   · 截图按窗口宽出图，右边被裁掉 —— 会误判成"文字溢出/布局坏了"。
// 所以改用 CDP 的 Emulation.setDeviceMetricsOverride 强制视口，跟真机一致。
//
// 用法：
//   node tools/shot.js .workbuddy/preview/login.html
//   node tools/shot.js .workbuddy/preview/login.html --out a.png --wait 1200 --height 812 --scale 2
//
// 参数（都可省）：
//   --out    输出 png（默认与输入同目录同名 + .png）
//   --width  视口宽（默认 375，对应 iPhone 6/7/8/X 的逻辑宽）
//   --height 视口高（默认 812）
//   --scale  像素比（默认 2，即 @2x；设为 1 得 375 宽的图）
//   --wait   导航后再等多少毫秒（默认 900：等入场动画跑完，否则截到半截位移）
//   --full   截整页（captureBeyondViewport），默认只截首屏
'use strict'

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
]

function argOf(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return fallback
  const v = process.argv[i + 1]
  return v === undefined || v.indexOf('--') === 0 ? true : v
}

function findBrowser() {
  for (let i = 0; i < CANDIDATES.length; i++) {
    if (fs.existsSync(CANDIDATES[i])) return CANDIDATES[i]
  }
  return ''
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms) })
}

// 等浏览器把 DevTools 端口打出来（它只在 stderr 里给，端口是随机分配的）
function waitDevtoolsUrl(child, timeoutMs) {
  return new Promise(function (resolve, reject) {
    let buf = ''
    const timer = setTimeout(function () {
      reject(new Error('等不到 DevTools 端口（' + timeoutMs + 'ms）：' + buf.slice(-400)))
    }, timeoutMs)
    child.stderr.on('data', function (d) {
      buf += d.toString()
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) { clearTimeout(timer); resolve(m[1]) }
    })
    child.on('exit', function (code) {
      clearTimeout(timer)
      reject(new Error('浏览器提前退出（code=' + code + '）：' + buf.slice(-400)))
    })
  })
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const waiting = Object.create(null)
  const events = []

  const ready = new Promise(function (resolve, reject) {
    ws.onopen = function () { resolve() }
    ws.onerror = function () { reject(new Error('CDP 连接失败')) }
  })

  ws.onmessage = function (ev) {
    let msg
    try { msg = JSON.parse(ev.data) } catch (e) { return }
    if (msg.id && waiting[msg.id]) {
      const w = waiting[msg.id]
      delete waiting[msg.id]
      if (msg.error) w.reject(new Error(msg.error.message + ' / ' + msg.error.code))
      else w.resolve(msg.result)
      return
    }
    if (msg.method) events.push(msg.method)
  }

  function send(method, params) {
    const id = ++seq
    return new Promise(function (resolve, reject) {
      waiting[id] = { resolve: resolve, reject: reject }
      ws.send(JSON.stringify({ id: id, method: method, params: params || {} }))
      setTimeout(function () {
        if (waiting[id]) { delete waiting[id]; reject(new Error(method + ' 超时')) }
      }, 15000)
    })
  }

  return { ready: ready, send: send, events: events, close: function () { try { ws.close() } catch (e) {} } }
}

async function main() {
  const input = process.argv[2]
  if (!input) {
    console.error('用法: node tools/shot.js <html> [--out a.png] [--width 375] [--height 812] [--scale 2] [--wait 900] [--full]')
    process.exit(2)
  }
  const abs = path.resolve(input)
  if (!fs.existsSync(abs)) { console.error('找不到文件: ' + abs); process.exit(2) }

  const width = Number(argOf('width', 375))
  const height = Number(argOf('height', 812))
  const scale = Number(argOf('scale', 2))
  const wait = Number(argOf('wait', 900))
  const out = path.resolve(String(argOf('out', abs.replace(/\.html?$/i, '') + '.png')))
  const full = argOf('full', false) === true

  const browser = findBrowser()
  if (!browser) { console.error('没找到 Edge/Chrome，请手动指定'); process.exit(2) }

  const child = spawn(browser, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--remote-debugging-port=0',
    '--user-data-dir=' + path.join(require('os').tmpdir(), 'shot-profile-' + process.pid),
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let session
  try {
    const wsUrl = await waitDevtoolsUrl(child, 12000)
    const base = wsUrl.replace('ws://', 'http://').replace(/\/devtools\/.*$/, '')
    // 取一个 page target 来驱动（about:blank 那个）
    const list = await (await fetch(base + '/json/list')).json()
    const page = list.filter(function (t) { return t.type === 'page' })[0]
    if (!page) throw new Error('没有可用的 page target')

    session = cdp(page.webSocketDebuggerUrl)
    await session.ready

    await session.send('Page.enable')
    // 关键一步：强制成手机视口。mobile:true 让 --force-device-scale-factor 不再影响 CSS 宽
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: width,
      height: height,
      deviceScaleFactor: scale,
      mobile: true,
      screenWidth: width,
      screenHeight: height
    })

    const loaded = new Promise(function (resolve) {
      const t = setInterval(function () {
        if (session.events.indexOf('Page.loadEventFired') > -1) { clearInterval(t); resolve() }
      }, 40)
      setTimeout(function () { clearInterval(t); resolve() }, 8000)
    })
    await session.send('Page.navigate', { url: 'file:///' + abs.replace(/\\/g, '/') })
    await loaded
    // 入场动画（rise-in / ava-up 之类）必须跑完，否则会截到半截位移
    await sleep(wait)

    const shot = await session.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: full
    })
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, Buffer.from(shot.data, 'base64'))
    const kb = (fs.statSync(out).size / 1024).toFixed(1)
    console.log('shot: ' + path.relative(process.cwd(), out) + '  ' + width + '×' + height + ' @' + scale + 'x  ' + kb + ' KB')
  } finally {
    if (session) session.close()
    try { child.kill() } catch (e) {}
  }
}

main().catch(function (err) {
  console.error('shot 失败: ' + (err && err.message ? err.message : err))
  process.exit(1)
})
