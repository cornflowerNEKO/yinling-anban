// ============================================================
// mock/utils.js —— mock 层内部共享工具（日期 / 深拷贝）
//
// 由来：mock/index.js 与 mock/data.js 各自实现了一套 pad / fmtDate / nextMidnight，
// 两份实现已经出现口径差异（例如 toDate 是否兼容带 T 的 ISO 串、日期是否包含前导零）。
// 这里收敛为同一份实现，供两个文件共用。
//
// 注意：仍然保持在 mock 目录内自包含，不依赖 utils/ —— mock/index.js 的文件头
// 注释约定过这一点（避免与并行开发中的 utils/ 互相牵扯）。日期格式与各处一致：
//   dateStr      -> YYYY-MM-DD
//   timeStr      -> HH:mm
//   dateTimeStr  -> YYYY-MM-DD HH:mm
// ============================================================
'use strict'

function pad(n) {
  return n < 10 ? '0' + n : '' + n
}

function toDate(input) {
  if (input instanceof Date) {
    return isNaN(input.getTime()) ? null : input
  }
  if (typeof input === 'number') {
    const fromNumber = new Date(input)
    return isNaN(fromNumber.getTime()) ? null : fromNumber
  }
  if (typeof input === 'string' && input) {
    const text = String(input).trim()
    // '-' 分隔在 iOS 下解析不稳定，惯例替换为 '/'；带 T 的 ISO 串还需先换成空格，
    // 两者都失败再退回原始串让引擎自行处理（兼容带时区后缀的写法）。
    const fromNormalized = new Date(text.replace(/-/g, '/').replace('T', ' '))
    if (!isNaN(fromNormalized.getTime())) return fromNormalized
    const raw = new Date(text)
    return isNaN(raw.getTime()) ? null : raw
  }
  return null
}

function dateStr(d) {
  const date = toDate(d) || new Date()
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function timeStr(d) {
  const date = toDate(d) || new Date()
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function dateTimeStr(d) {
  return dateStr(d) + ' ' + timeStr(d)
}

function fmtDateTime(d) {
  return dateTimeStr(d)
}

function addMinutes(d, m) {
  const date = toDate(d) || new Date()
  return new Date(date.getTime() + (Number(m) || 0) * 60000)
}

function daysFromNow(days) {
  const d = new Date()
  d.setDate(d.getDate() + (Number(days) || 0))
  return d
}

function nextMidnight() {
  const d = new Date()
  d.setHours(24, 0, 0, 0)
  return d
}

function clone(obj) {
  return obj == null ? obj : JSON.parse(JSON.stringify(obj))
}

module.exports = {
  pad: pad,
  toDate: toDate,
  dateStr: dateStr,
  timeStr: timeStr,
  dateTimeStr: dateTimeStr,
  fmtDate: dateStr,
  fmtDateTime: fmtDateTime,
  addMinutes: addMinutes,
  daysFromNow: daysFromNow,
  nextMidnight: nextMidnight,
  clone: clone
}
