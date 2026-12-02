// utils/currentElder.js —— 「当前家人」唯一读写口（t2 P2/P3、t1 F1、captain 裁定 10）
//
// 目录职责（README「目录职责」/ docs/设计文档.md）：utils/ 放跨页通用能力，config/ 只放
// 环境配置与业务口径常量。本模块是跨页共享的状态读写口，因此归 utils/（与 utils/router.js 同级）。
//
// 为什么需要它：此前「选中了哪位家人」只活在首页实例里（this.pendingElderId / data.currentElderId），
// 切到别的 tab 页就退回 elder.list()[0]；老人端四页更是读一个从没有人写过的 storage['elderId']，
// 于是恒落到写死的演示档案 elder-demo-001——真实建档后老人看到的是别人的药。
//
// 现在只有这一个口子：
//   首页切换/加载成功 → set(id)；档案 / 药品 / 用药 / 老人端四页 → get() 或 pick(list)。
// 值落在 storage（跨页 + 跨冷启动），同时同步 app.globalData（同会话内即时可见）。
// 演示档案 id 只允许出现在 tools/ 的测试里，页面一律不许写死。
const storage = require('./storage')

const KEY = 'currentElderId'
// 变更计数：tab 页用它判断「这次 onShow 是不是因为用户在首页换了家人」。
// 直接比较 id 会把「带 id 打开的详情页」也一起改掉（例如刚建档就来看这份新档案），
// 所以详情页记住自己打开时的计数，只有计数变了才跟随全局值。
const REV_KEY = 'currentElderRev'

let rev = Number(storage.get(REV_KEY, 0)) || 0

function appGlobal() {
  if (typeof getApp !== 'function') return null
  try {
    const app = getApp()
    return app && app.globalData ? app.globalData : null
  } catch (err) {
    return null
  }
}

// 写入当前家人；空值忽略（不许把「没选中」写成一条脏值）
function set(id) {
  const value = String(id || '')
  if (!value) return ''
  const prev = get()
  storage.set(KEY, value)
  const global = appGlobal()
  if (global) global.currentElderId = value
  // 换人才算一次变更：重复写同一个 id 不该惊动别的页面
  if (prev !== value || rev === 0) {
    rev += 1
    storage.set(REV_KEY, rev)
  }
  return value
}

function get() {
  const fromGlobal = appGlobal()
  const cached = fromGlobal && fromGlobal.currentElderId ? String(fromGlobal.currentElderId) : ''
  // storage 是权威：globalData 只是同会话的快速通道（冷启动时它还没有值）
  return String(storage.get(KEY, '') || cached || '')
}

// 变更计数：值与计数一起落 storage，冷启动后仍然可比
function revision() {
  const stored = Number(storage.get(REV_KEY, 0)) || 0
  if (stored > rev) rev = stored
  return rev
}

function clear() {
  storage.remove(KEY)
  const global = appGlobal()
  if (global) delete global.currentElderId
}

/**
 * 从一份档案列表里挑出「当前家人」：
 * - 列表为空 → 清掉选中值并返回 null（页面据此显示「没找到您的档案」，
 *   而不是回落到写死的演示档案说假话）；
 * - 选中值还在列表里 → 用它；
 * - 选中值失效（档案被删 / 首次进入）→ 落到第一条并落库。
 */
function pick(list) {
  const rows = list || []
  if (!rows.length) {
    clear()
    return null
  }
  const wanted = get()
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i] && rows[i].id === wanted) return rows[i]
  }
  set(rows[0].id)
  return rows[0]
}

module.exports = {
  KEY: KEY,
  REV_KEY: REV_KEY,
  set: set,
  get: get,
  clear: clear,
  pick: pick,
  revision: revision
}
