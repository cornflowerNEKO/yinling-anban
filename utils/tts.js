// utils/tts.js —— 语音播报（把 AI 回答念给老人听）
//
// 链路：页面 → api.tts.speak(text) → 后端调 TTS 供应商 → base64 mp3
//       → 写进小程序临时文件 → InnerAudioContext 播放。
//
// 为什么不用微信同声传译插件：本项目 app.json 没声明 WechatSI（后台也没添加插件），
// requirePlugin 会直接抛错。服务端合成不依赖插件审批，而且 key 只留在服务端。
//
// 三条设计约束：
//   1) 单例播放器：同时只播一段，再次播放先停上一段（老人连点不该叠音）；
//   2) 文本缓存：同一条回答重播不再请求后端（按文本做键，命中直接播），
//      缓存上限 6 条并删旧文件——不清理会把小程序本地文件越堆越大；
//   3) 失败必须让页面知道：onError 交回页面，由页面用大字提示条说明并退回文字稿，
//      绝不"按了没反应"。
'use strict'

const api = require('../api/index')

let ctx = null
let currentHandlers = {}
let seq = 0
let token = 0
const cache = {} // text -> filePath（按插入序淘汰最旧的）
const CACHE_MAX = 6

function fsManager() {
  if (typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function') return null
  return wx.getFileSystemManager()
}

function userPath() {
  if (typeof wx === 'undefined') return ''
  return (wx.env && wx.env.USER_DATA_PATH) || ''
}

// 播放器只建一次；回调通过 currentHandlers 换人，避免 onEnded 反复注册叠加。
function ensureCtx() {
  if (ctx) return ctx
  if (typeof wx === 'undefined' || typeof wx.createInnerAudioContext !== 'function') return null
  ctx = wx.createInnerAudioContext()
  // 老人可能把手机调成静音：播报是他主动要听的，不该跟着静音键一起消失
  ctx.obeyMuteSwitch = false
  ctx.onEnded(function () {
    const handlers = currentHandlers
    currentHandlers = {}
    if (handlers.onEnd) handlers.onEnd()
  })
  ctx.onError(function (err) {
    const handlers = currentHandlers
    currentHandlers = {}
    if (handlers.onError) handlers.onError(err || { errMsg: '播放失败' })
  })
  return ctx
}

function writeTemp(b64) {
  const manager = fsManager()
  const dir = userPath()
  if (!manager || !dir) throw new Error('当前环境不支持播放语音')
  const filePath = dir + '/tts_' + Date.now() + '_' + (++seq) + '.mp3'
  manager.writeFileSync(filePath, b64, 'base64')
  return filePath
}

function remember(text, path) {
  const keys = Object.keys(cache)
  if (keys.length >= CACHE_MAX) {
    const oldest = keys[0]
    const oldPath = cache[oldest]
    delete cache[oldest]
    try {
      const manager = fsManager()
      if (manager && oldPath) manager.unlinkSync(oldPath)
    } catch (err) {
      // 删不掉也不影响播放，顶多占一点本地空间
    }
  }
  cache[text] = path
}

// 让缓存里的一条失效（2026-11-03）：文件被系统清理、或合成出来的音频解不了码时，
// 留着这条缓存就等于把"这句话"永久钉在坏文件上 —— 每次点「听一听」都直接播它、
// 再也不重新合成，用户只能杀小程序才能恢复。播放失败时清掉，下次自然重新合成。
function forget(text, path) {
  const cur = cache[text]
  if (!cur) return
  if (path && cur !== path) return
  delete cache[text]
  try {
    const manager = fsManager()
    if (manager && cur) manager.unlinkSync(cur)
  } catch (err) {
    // 删不掉也不影响：缓存条目已经没了，不会再命中
  }
}

function play(path, handlers) {
  const audio = ensureCtx()
  if (!audio) {
    if (handlers.onError) handlers.onError(new Error('当前环境不支持播放语音'))
    return
  }
  currentHandlers = handlers || {}
  try {
    audio.src = path
    audio.play()
  } catch (err) {
    currentHandlers = {}
    if (handlers.onError) handlers.onError(err)
  }
}

// stop()：停止播放并作废在途的合成请求。
// 为什么要作废：老人点了停止、或换了一条回答，上一段合成的结果晚到不能又突然响起来。
function stop() {
  token += 1
  currentHandlers = {}
  if (ctx) {
    try {
      ctx.stop()
    } catch (err) {
      // 没在播时 stop 可能抛错，忽略
    }
  }
}

// 播放并在这条音频播不出来时让它失效（见 forget 的注释）。
// 只包一层 onError，onEnd 原样透传，页面侧无感。
function playCached(content, path, handlers) {
  handlers = handlers || {}
  play(path, {
    onEnd: handlers.onEnd,
    onError: function (err) {
      forget(content, path)
      if (handlers.onError) handlers.onError(err)
    }
  })
}

// speak(text, { onEnd, onError })
//   onEnd   播完（含自然结束）
//   onError 合成或播放失败 —— 页面据此提示并退回文字稿
function speak(text, handlers) {
  handlers = handlers || {}
  const content = String(text || '').trim()
  if (!content) {
    if (handlers.onError) handlers.onError(new Error('没有要朗读的文字'))
    return
  }
  const my = ++token

  if (cache[content]) {
    playCached(content, cache[content], handlers)
    return
  }

  api.tts.speak(content).then(
    function (res) {
      if (my !== token) return // 已被 stop / 新请求取代：结果丢弃，不能突然出声
      try {
        const b64 = res && res.audio
        if (!b64) throw new Error('没有拿到语音')
        const path = writeTemp(b64)
        remember(content, path)
        playCached(content, path, handlers)
      } catch (err) {
        if (handlers.onError) handlers.onError(err)
      }
    },
    function (err) {
      if (my !== token) return
      if (handlers.onError) handlers.onError(err)
    }
  )
}

// release()：离开页面时调用 —— 停播 + 销毁播放器（下次进页面重建）。
function release() {
  stop()
  if (ctx && typeof ctx.destroy === 'function') {
    try {
      ctx.destroy()
    } catch (err) {
      // 销毁失败不影响离页
    }
  }
  ctx = null
}

module.exports = { speak: speak, stop: stop, release: release, forget: forget }
