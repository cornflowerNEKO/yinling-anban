function pad(value) {
  return value < 10 ? '0' + value : '' + value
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
    // iOS 不支持 'YYYY-MM-DD HH:mm:ss' 中的 '-' 分隔，惯例先把 '-' 换成 '/'。
    // 带 T 的 ISO 串（后端常见）替换后会是 '2025/09/20T08:00:00' 同样非法，
    // 因此先把 T 换成空格再试；仍失败则退回原始串（让 JS 引擎处理带时区的写法）。
    const text = String(input).trim()
    const fromNormalized = new Date(text.replace(/-/g, '/').replace('T', ' '))
    if (!isNaN(fromNormalized.getTime())) return fromNormalized
    const raw = new Date(text)
    return isNaN(raw.getTime()) ? null : raw
  }
  return null
}

function formatTime(input, pattern) {
  const date = toDate(input === undefined || input === null ? Date.now() : input)
  if (!date) return ''
  const fmt = pattern || 'YYYY-MM-DD HH:mm:ss'
  const map = {
    YYYY: date.getFullYear(),
    MM: pad(date.getMonth() + 1),
    DD: pad(date.getDate()),
    HH: pad(date.getHours()),
    mm: pad(date.getMinutes()),
    ss: pad(date.getSeconds())
  }
  return fmt.replace(/YYYY|MM|DD|HH|mm|ss/g, function (token) {
    return map[token]
  })
}

function relativeTime(input) {
  const date = toDate(input)
  if (!date) return ''
  const diff = Date.now() - date.getTime()
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour

  if (diff < 0) return formatTime(date, 'YYYY-MM-DD HH:mm')
  if (diff < minute) return '刚刚'
  if (diff < hour) return Math.floor(diff / minute) + ' 分钟前'
  if (diff < day) return Math.floor(diff / hour) + ' 小时前'
  if (diff < 7 * day) return Math.floor(diff / day) + ' 天前'
  return formatTime(date, 'YYYY-MM-DD')
}

function debounce(fn, wait, immediate) {
  let timer = null
  const delay = wait || 300
  return function () {
    const context = this
    const args = arguments
    const callNow = immediate && !timer
    if (timer) clearTimeout(timer)
    timer = setTimeout(function () {
      timer = null
      if (!immediate) fn.apply(context, args)
    }, delay)
    if (callNow) fn.apply(context, args)
  }
}

function throttle(fn, wait) {
  let last = 0
  const delay = wait || 300
  return function () {
    const now = Date.now()
    if (now - last < delay) return
    last = now
    fn.apply(this, arguments)
  }
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms)
  })
}

function formatPrice(amount, digits) {
  const number = Number(amount)
  if (isNaN(number)) return '0.00'
  return (number / 100).toFixed(digits === undefined ? 2 : digits)
}

function maskMobile(mobile) {
  const text = String(mobile || '')
  if (text.length !== 11) return text
  return text.slice(0, 3) + '****' + text.slice(7)
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]'
}

/* ===== 日期助手 ===== */

function dateKey(input) {
  const date = toDate(input === undefined || input === null ? Date.now() : input)
  if (!date) return ''
  return formatTime(date, 'YYYYMMDD')
}

function addMinutes(input, minutes) {
  const date = toDate(input)
  if (!date) return null
  return new Date(date.getTime() + (Number(minutes) || 0) * 60 * 1000)
}

function isSameDay(a, b) {
  const dateA = toDate(a)
  const dateB = toDate(b)
  return !!(dateA && dateB && dateKey(dateA) === dateKey(dateB))
}

function diffMinutes(a, b) {
  const dateA = toDate(a)
  const dateB = toDate(b)
  if (!dateA || !dateB) return 0
  return Math.round((dateA.getTime() - dateB.getTime()) / 60000)
}

/* ===== 幂等键 ===== */

/**
 * 幂等键（口径见基线 §4）：elderId:planId:yyyyMMdd:时段
 * 同键重复提交不重复记账。dateInput 可空（取当前日期），slot 为计划时段（如 "08:00"）。
 *
 * 注意：**日期不合法时返回空串**——调用方（老人端 today / 子女端 plan）必须在空串时
 * 拦下不发请求（t9 C）：否则会拼出一条畸形 scheduledAt，服务端拒绝或写出一条
 * 永远匹配不上的记录，用户却看到「已记下了」的假成功。
 */
function buildIdempotencyKey(elderId, planId, dateInput, slot) {
  const day = dateKey(dateInput)
  if (!day) return ''
  return [elderId, planId, day, slot].join(':')
}

/* ===== 用药时间形状（客户端提交前自检，t9 C） ===== */

/**
 * 日期必须是 YYYY-MM-DD、时段必须是 HH:mm（两位小时，补前导零）。
 * 为什么客户端也要判：服务端解析加固之后畸形 scheduledAt 会被拒——但「被拒」对用户
 * 是一次白点击。页面连日期都还没加载出来（date 为空）时就该先拦下，别把请求发出去。
 * 值域与 mock/index.js 的 validTimeSlot 同源（`^([01]\d|2[0-3]):([0-5]\d)$`）：
 * '25:00' / '08:60' / '99:99' 这类越界时段必须和 '8:00' 一样被客户端拦下（round 2 R6）。
 */
function isValidScheduledDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value === undefined || value === null ? '' : value).trim())
}

function isValidSlotTime(value) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(value === undefined || value === null ? '' : value).trim())
}

/* ===== 确认防抖 ===== */

/**
 * 确认防抖：首次调用立即执行，之后 wait 毫秒内的重复调用被丢弃。
 * 用于「已吃/稍后/跳过」确认按钮防连点，默认 500ms。
 * 语义与 throttle 完全一致（首调放行 + 窗口内丢弃），直接复用，
 * 避免两份实现日后各自漂移。
 */
const confirmDebounce = throttle

/* ===== 剂量文案 ===== */

/**
 * 拼接「剂量 + 单位」用于展示。
 * 演示数据里 dose 常常**已经自带单位**（dose='1片'、unit='片'），直接相加会念出
 * 「每次 1片片」、join(' ') 会变成「1片 片」，老人看了只会更糊涂。
 * 因此单位已包含在剂量里时不再重复追加。
 * 注：mock/index.js 的 usageAnswer 有一份同名实现——mock 层刻意保持自包含
 * （不依赖 utils/），两处口径必须保持一致。
 */
function joinDose(dose, unit) {
  const d = String(dose === undefined || dose === null ? '' : dose).trim()
  const u = String(unit === undefined || unit === null ? '' : unit).trim()
  if (!d) return ''
  if (!u) return d
  return d.indexOf(u) > -1 ? d : d + u
}

module.exports = {
  toDate: toDate,
  formatTime: formatTime,
  relativeTime: relativeTime,
  debounce: debounce,
  throttle: throttle,
  sleep: sleep,
  formatPrice: formatPrice,
  maskMobile: maskMobile,
  isPlainObject: isPlainObject,
  dateKey: dateKey,
  addMinutes: addMinutes,
  isSameDay: isSameDay,
  diffMinutes: diffMinutes,
  buildIdempotencyKey: buildIdempotencyKey,
  isValidScheduledDate: isValidScheduledDate,
  isValidSlotTime: isValidSlotTime,
  confirmDebounce: confirmDebounce,
  joinDose: joinDose
}
