const config = require('../config/index')

const PREFIX = config.storagePrefix || 'wx_'

// 内存缓存：key -> 原始字符串（与 storage 中存的一致）。
// wx.getStorageSync 是 JS 到原生的同步桥接调用，在请求链路上是热点：
// 每个 request 都要取一次 token，逐个都跨层读一次并不划算。
// 这里缓存「原始串」而非解析后的对象，get() 时才 JSON.parse，
// 既省掉跨层开销，又保留「每次取出都是新对象」的语义，避免调用方改脏缓存。
const cache = Object.create(null)

// 解析缓存：key -> { raw, expireAt, value }。
// 热路径上反复读同一个 key（如每个请求都取 token、每屏都读 role）时，
// JSON.parse 会被重复执行——对象越大代价越明显（track_buffer 可达上千条）。
// 这里缓存「按原始串解析出来的结果」，raw 不变即直接复用，不再 parse。
// 仍返回 value 本身：调用方拿到的语义与之前完全一致（缓存的是解析结果，
// 不是「某次调用方拿到的那个对象」——value 本身即解析产物，非重复再拷贝）。
const parsed = Object.create(null)

function realKey(key) {
  return PREFIX + key
}

// 解析原始串 → { expireAt, value }；非 payload 结构（历史裸值）value 即原文。
function parseRaw(raw) {
  let payload
  try {
    payload = JSON.parse(raw)
  } catch (err) {
    return { expireAt: 0, value: raw }
  }
  if (!payload || typeof payload !== 'object' || !('value' in payload)) {
    return { expireAt: 0, value: payload }
  }
  return { expireAt: Number(payload.expireAt) || 0, value: payload.value }
}

function set(key, value, expireSeconds) {
  const payload = {
    // value 为 undefined 时 JSON.stringify 会丢掉该字段，
    // 导致 get() 走「非 payload 结构」分支把 {expireAt} 原样返回；统一落成 null 兜住
    value: value === undefined ? null : value,
    expireAt: expireSeconds > 0 ? Date.now() + expireSeconds * 1000 : 0
  }
  let raw
  try {
    raw = JSON.stringify(payload)
  } catch (err) {
    console.error('[storage:set]', key, err)
    return false
  }
  try {
    wx.setStorageSync(realKey(key), raw)
    cache[key] = raw
    parsed[key] = { raw: raw, expireAt: payload.expireAt, value: payload.value }
    return true
  } catch (err) {
    console.error('[storage:set]', key, err)
    return false
  }
}

function get(key, defaultValue) {
  const fallback = arguments.length > 1 ? defaultValue : null
  let raw = cache[key]
  if (raw === undefined) {
    try {
      raw = wx.getStorageSync(realKey(key))
      cache[key] = raw
    } catch (err) {
      console.error('[storage:get]', key, err)
      return fallback
    }
  }
  if (raw === '' || raw === null || raw === undefined) return fallback

  // 命中已解析缓存（raw 未变）：直接判过期并返回，跳过 JSON.parse
  const hit = parsed[key]
  let entry
  if (hit && hit.raw === raw) {
    if (!hit.expireAt || Date.now() <= hit.expireAt) return hit.value
    remove(key)
    return fallback
  }

  entry = parseRaw(raw)
  parsed[key] = { raw: raw, expireAt: entry.expireAt, value: entry.value }
  if (entry.expireAt && Date.now() > entry.expireAt) {
    remove(key)
    return fallback
  }
  return entry.value
}

function remove(key) {
  delete cache[key]
  delete parsed[key]
  try {
    wx.removeStorageSync(realKey(key))
    return true
  } catch (err) {
    console.error('[storage:remove]', key, err)
    return false
  }
}

function clear() {
  try {
    const info = wx.getStorageInfoSync()
    const keys = info && info.keys ? info.keys : []
    keys.forEach(function (key) {
      if (key.indexOf(PREFIX) !== 0) return
      wx.removeStorageSync(key)
      delete cache[key.slice(PREFIX.length)]
      delete parsed[key.slice(PREFIX.length)]
    })
    return true
  } catch (err) {
    console.error('[storage:clear]', err)
    return false
  }
}

// 「清缓存」而不是「退出登录」时用（2026-10-26）：
// 只清临时数据，保留**身份**相关的那几个键。为什么必须保留：
//   · token / userInfo：清了就等于把用户登出，可他点的是"清空缓存"；
//   · deviceKey / loginIdentity：微信拿不到 openid 时，这是"我还是我"的唯一依据，
//     清了下次登录会生成新身份 —— 自己的档案会"消失"（真机上很难解释清楚）。
// clearExcept 之后要通知的监听器（2026-11-03）：
// 有的模块在内存里留了一份副本（典型是 utils/track 的埋点缓冲 bufferHandle）。
// 只删 storage、不清副本的话，下一次写入会把"已经删掉"的数据整批写回去 ——
// 用户点了「删除我的全部数据」，旧事件又原地复活并重新上报。
// 与其要求每个调用点都记得手动 reset，不如在这里统一通知。
const clearHooks = []

function onClear(fn) {
  if (typeof fn === 'function') clearHooks.push(fn)
}

function clearExcept(keepKeys) {
  const keep = {}
  ;(keepKeys || []).forEach(function (k) { keep[k] = true })
  try {
    const info = wx.getStorageInfoSync()
    const list = info && info.keys ? info.keys : []
    list.forEach(function (key) {
      if (key.indexOf(PREFIX) !== 0) return
      const short = key.slice(PREFIX.length)
      if (keep[short]) return
      wx.removeStorageSync(key)
      delete cache[short]
      delete parsed[short]
    })
    clearHooks.forEach(function (fn) {
      try { fn() } catch (err) { /* 单个监听器出错不影响清空本身 */ }
    })
    return true
  } catch (err) {
    console.error('[storage:clearExcept]', err)
    return false
  }
}

function keys() {
  try {
    const info = wx.getStorageInfoSync()
    const list = info && info.keys ? info.keys : []
    return list.filter(function (key) {
      return key.indexOf(PREFIX) === 0
    }).map(function (key) {
      return key.slice(PREFIX.length)
    })
  } catch (err) {
    return []
  }
}

// 清缓存时要保留的键（身份 + 端偏好）：见 clearExcept 上的说明
const KEEP_ON_CLEAR = ['token', 'userInfo', 'deviceKey', 'loginIdentity', 'role', 'dialect']

module.exports = {
  KEEP_ON_CLEAR: KEEP_ON_CLEAR,
  clearExcept: clearExcept,
  onClear: onClear,
  PREFIX: PREFIX,
  set: set,
  get: get,
  remove: remove,
  clear: clear,
  keys: keys
}
