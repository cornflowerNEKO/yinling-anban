// utils/tip.js —— 老人端统一「大字提示」
//
// 为什么需要它：2 秒就消失的小字 wx.showToast 对老人不可用（字小、来不及读）。
// 老人端一律改成页面里的大字提示条（复用 components/notice-banner），
// 「显示 + 自动收掉」由本模块统一管理。页面只需在 data 留一个 tip 槽位：
//
//   data: { tip: { show: false, text: '', level: 'info' } }
//   wxml: <notice-banner wx:if="{{tip.show}}" content="{{tip.text}}" level="{{tip.level}}" />
//
// 用法：
//   tip.show(this, '已记下！')                 // 默认 5 秒后自动收掉
//   tip.show(this, '照片没传出去', 'warn', 0)   // ms=0 表示常驻，直到下一次 show/hide
//   tip.clear(this)                          // 页面 onUnload 里清掉定时器
//
// 纪律：老人端不再用 wx.showToast（page-smoke 有静态断言守着，见 P13）。
const DEFAULT_MS = 5000

function clear(page) {
  if (page && page.tipTimer) {
    clearTimeout(page.tipTimer)
    page.tipTimer = null
  }
}

function hide(page) {
  if (!page || !page.data || !page.data.tip || !page.data.tip.show) return
  page.setData({ 'tip.show': false })
}

function show(page, text, level, ms) {
  if (!page || !text) return
  clear(page)
  page.setData({
    tip: { show: true, text: String(text), level: level || 'info' }
  })
  if (ms === 0) return
  page.tipTimer = setTimeout(function () {
    page.tipTimer = null
    hide(page)
  }, ms || DEFAULT_MS)
}

module.exports = {
  show: show,
  hide: hide,
  clear: clear
}
