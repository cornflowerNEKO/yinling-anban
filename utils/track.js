// ============================================================
// utils/track.js —— 行为埋点（F-F05）
//
// 只采行为事件（点击、流程完成、通知处置），**不上报健康内容**。
// 口径见 config.TRACK 与 docs/工程/工程基线.md §2 / §4 / §6。
//
// 设计要点（为什么这么写）：
//   1) 三道闸门都在**上报之前**执行：事件白名单 → 字段白名单 → 敏感键 + 长文本。
//      任何一道拦下就丢弃该字段（不抛错、不阻断页面），宁可丢数据也不让未审字段出网。
//   2) 埋点永远不能让业务挂掉：track() 内部全程 try/catch，任何异常都吞掉。
//   3) 上报走 api.track.ingest（契约单一来源在 api/index.js），
//      不在本文件里私写 URL —— 否则 check-structure 的 api↔mock 对应检查会漏掉它。
//   4) 匿名账号键在本地随机生成一次并复用，不含昵称 / 头像 / openid；
//      用于「同一微信账号去重」的分母口径。
// ============================================================
'use strict'

const config = require('../config/index')
const storage = require('./storage')

const T = config.TRACK || {}
const BUFFER_KEY = T.BUFFER_KEY || 'track_buffer'
const ACCOUNT_KEY = T.ACCOUNT_KEY || 'track_account'
const MAX_VALUE_LEN = T.MAX_VALUE_LEN || 24

function isEnabled() {
  return !!(T && T.ENABLED)
}

// 匿名账号键：本地随机一次、长期复用；只用于去重计数，不含任何身份信息
function accountKey() {
  let key = ''
  try {
    key = storage.get(ACCOUNT_KEY, '') || ''
    if (!key) {
      key = 'acc-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1679616).toString(36)
      storage.set(ACCOUNT_KEY, key)
    }
  } catch (err) {
    key = key || 'acc-anonymous'
  }
  return key
}

// 第 3 层闸门之一：键名命中敏感词（大小写不敏感的子串匹配）
function isSensitiveKey(key) {
  const lower = String(key || '').toLowerCase()
  const list = T.SENSITIVE_KEYS || []
  for (let i = 0; i < list.length; i += 1) {
    if (lower.indexOf(String(list[i]).toLowerCase()) > -1) return true
  }
  return false
}

// 第 3 层闸门之二：值只允许「短标量」（字符串 ≤ MAX_VALUE_LEN / 数字 / 布尔）。
// 数组与对象一律丢弃——它们是健康原文最容易夹带出去的形态。
function isSafeValue(value) {
  const type = typeof value
  if (type === 'number') return isFinite(value)
  if (type === 'boolean') return true
  if (type === 'string') return value.length <= MAX_VALUE_LEN
  return false
}

/**
 * 三道闸门：返回 { ok, event, record, dropped[] }
 * dropped 只记「哪个字段被哪道闸门拦下」，**不记被拦下的值**（否则日志本身就成了泄漏点）。
 */
function sanitize(event, payload) {
  const name = String(event || '')
  const allowed = (T.EVENTS || {})[name]
  if (!allowed) {
    return { ok: false, event: name, record: null, dropped: [{ field: name, reason: 'unregistered_event' }] }
  }
  const src = payload || {}
  const clean = {}
  const dropped = []
  Object.keys(src).forEach(function (field) {
    if (allowed.indexOf(field) === -1) {
      dropped.push({ field: field, reason: 'not_in_whitelist' })
      return
    }
    if (isSensitiveKey(field)) {
      dropped.push({ field: field, reason: 'sensitive_key' })
      return
    }
    if (!isSafeValue(src[field])) {
      dropped.push({ field: field, reason: 'value_not_short_scalar' })
      return
    }
    clean[field] = src[field]
  })
  return { ok: true, event: name, record: clean, dropped: dropped }
}

// 内存工作副本：避免每次 track() 都「整数组解析 → push → 整数组序列化」的写放大。
// 背景：缓冲上限 1000 条，若每次点击都回读并全量重写，单次点击的序列化成本
// 会随使用时长线性上涨。这里保留同一份数组引用，track() 只 push 一次；
// 写入交给 storage（它自己带缓存），不再每次回读。
// 失效时机：reset() 清空、flush() 成功切片，都会同步更新这份引用，与真实值一致。
let bufferHandle = null

function readBuffer() {
  if (bufferHandle) return bufferHandle
  try {
    const raw = storage.get(BUFFER_KEY, null)
    bufferHandle = Array.isArray(raw) ? raw : []
  } catch (err) {
    bufferHandle = []
  }
  return bufferHandle
}

function writeBuffer(list) {
  bufferHandle = list
  try {
    if (!list.length) {
      storage.remove(BUFFER_KEY)
      return
    }
    storage.set(BUFFER_KEY, list)
  } catch (err) {
    // 缓冲写不进去不影响业务（埋点允许丢）
  }
}

/**
 * 记一个行为事件。
 * 返回落进缓冲的那条记录（被闸门整体拦下时返回 null），便于门禁直接断言。
 * 注意：返回的记录里**没有**被拦下的字段——这也是断言「健康字段没出网」的抓手。
 */
function track(event, payload) {
  if (!isEnabled()) return null
  let result = null
  try {
    const checked = sanitize(event, payload)
    if (!checked.ok) return null
    result = Object.assign({ event: checked.event, at: Date.now(), acc: accountKey() }, checked.record)
    // 复用内存工作副本，只 push 一次（不再整数组回读）
    const buffer = readBuffer()
    buffer.push(result)
    writeBuffer(buffer)
    if (T.REPORT_TO_WECHAT && typeof wx !== 'undefined' && typeof wx.reportAnalytics === 'function') {
      // 后台登记过事件才调用；失败不影响本地管道
      try {
        wx.reportAnalytics(checked.event, checked.record)
      } catch (err) {
        // 忽略
      }
    }
    if (buffer.length >= (T.BATCH_SIZE || 10)) {
      flush()
    }
  } catch (err) {
    return result
  }
  return result
}

/**
 * 把本地缓冲整批上报（失败保留缓冲，下次再试——埋点不允许影响主流程）。
 * 返回 Promise<{ sent, kept }>，门禁与内部验收页都用得到。
 */
function flush() {
  const buffer = readBuffer()
  if (!buffer.length) return Promise.resolve({ sent: 0, kept: 0 })
  const api = require('../api/index')
  // 交出快照：上报期间新产生的事件不能被本次上报连带清掉
  const snapshot = buffer.slice()
  return api.track.ingest({ events: snapshot }).then(
    function () {
      // 只清掉「本次确实上报过」的那批。内存副本是同一个数组（新事件 push 在尾部），
      // 按已提交条数从头部切掉即可，无需再回读解析。
      const rest = readBuffer().slice(snapshot.length)
      writeBuffer(rest)
      return { sent: buffer.length, kept: rest.length }
    },
    function () {
      return { sent: 0, kept: readBuffer().length }
    }
  )
}

// 老人端键盘输入**次数**（D1 验证用）：只 +1，只带页面名，不传输入内容
function kbInput(page) {
  return track('kb_input', { page: String(page || 'unknown') })
}

// 当前页面名（去掉 pages/ 前缀，保持在 MAX_VALUE_LEN 以内且稳定可比）
function currentPageKey() {
  try {
    if (typeof getCurrentPages !== 'function') return 'unknown'
    const stack = getCurrentPages() || []
    const page = stack[stack.length - 1]
    const route = String((page && page.route) || '')
    return route ? route.replace(/^\/?pages\//, '') : 'unknown'
  } catch (err) {
    return 'unknown'
  }
}

let keyboardWatched = false

/**
 * 键盘输入计数（F-F05 第 4 条验收 / D1 验证）。
 *
 * 为什么用框架级钩子而不是给页面加输入框：老人端是**刻意做成零键盘**的
 * （见 pages/elder/ask.js 顶部：文字框对老人是负担，已移除），为了埋点把输入框加回去
 * 等于用一个埋点需求推翻一个已经定稿的产品决策。
 * wx.onKeyboardHeightChange 是微信提供的通用回调：键盘弹出（高度由 0 变正）即计一次。
 * 好处是**不改任何页面 UI**，将来任何页面新增输入框都自动纳入统计；老人端桶恒为 0，
 * 正好就是 D1「老人端首周键盘输入 = 0 次」的取证方式。
 * 只记次数与页面名，输入内容不经过本函数，也不可能进缓冲。
 */
function watchKeyboard() {
  if (keyboardWatched || !isEnabled()) return false
  if (typeof wx === 'undefined' || typeof wx.onKeyboardHeightChange !== 'function') return false
  keyboardWatched = true
  let shown = false
  wx.onKeyboardHeightChange(function (res) {
    const height = Number((res && res.height) || 0)
    if (height > 0 && !shown) {
      shown = true
      kbInput(currentPageKey())
      return
    }
    if (height <= 0) shown = false
  })
  return true
}

// 供门禁 / 内部验收页观察缓冲，不参与业务
function pending() {
  return readBuffer().length
}

function reset() {
  writeBuffer([])
}

// 本地数据被清空（「删除我的全部数据」/「清空缓存」）时，内存里的缓冲副本必须一起丢
// （2026-11-03）：否则下一次 track() 会把已删除的旧事件整批写回 storage 再上报。
if (storage && typeof storage.onClear === 'function') storage.onClear(reset)

module.exports = {
  track: track,
  flush: flush,
  kbInput: kbInput,
  watchKeyboard: watchKeyboard,
  currentPageKey: currentPageKey,
  sanitize: sanitize,
  accountKey: accountKey,
  isSensitiveKey: isSensitiveKey,
  pending: pending,
  reset: reset,
  MAX_VALUE_LEN: MAX_VALUE_LEN
}
