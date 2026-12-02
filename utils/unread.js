// utils/unread.js —— 「我的」tab 的未读角标（2026-10-26）
//
// 为什么需要：站内通知（漏服 / 库存 / 复诊 / 家人提醒）只出现在「通知」页里，
// 用户不主动点进去就永远不知道有新通知 —— 没有任何红点提示。
// 这里负责：查一次未读数 → 设置/清除 tabBar 上「我的」的角标。
//
// 设计取舍：
//   · 不做轮询：只在几个自然时机刷新（首页 onShow、通知页读完后、我的页 onShow），
//     不为角标增加常驻请求；
//   · 游客态 / 没有档案 / 请求失败 → 静默清角标（有红点但查不到数，比没有红点更误导）；
//   · 数量上限 99：微信角标放不下更大的数，显示 99+ 的语义由小程序自己处理。
'use strict'

var api = require('../api/index')
var auth = require('./auth')
var currentElder = require('./currentElder')

// 「我的」在 tabBar 里的位置（app.json 的 tabBar.list 顺序：首页/档案/药品/用药/我的）
var MINE_TAB_INDEX = 4

function badgeOf(count) {
  return count > 99 ? '99' : String(count)
}

// 查未读并刷新角标。任何失败都不抛错（角标是锦上添花，不能让页面因它报错）。
function refreshBadge() {
  if (typeof wx === 'undefined' || !wx.setTabBarBadge) return Promise.resolve(0)
  if (!auth.isLogged()) {
    removeBadge()
    return Promise.resolve(0)
  }
  var elderId = currentElder.get()
  if (!elderId) {
    removeBadge()
    return Promise.resolve(0)
  }
  return api.notify.list({ elderId: elderId }).then(function (res) {
    var rows = (res && res.list) || []
    var unread = rows.filter(function (n) { return !n.read }).length
    if (unread > 0) {
      wx.setTabBarBadge({ index: MINE_TAB_INDEX, text: badgeOf(unread), fail: function () {} })
    } else {
      removeBadge()
    }
    return unread
  }).catch(function () {
    removeBadge()
    return 0
  })
}

function removeBadge() {
  if (typeof wx === 'undefined' || !wx.removeTabBarBadge) return
  wx.removeTabBarBadge({ index: MINE_TAB_INDEX, fail: function () {} })
}

module.exports = {
  refreshBadge: refreshBadge,
  removeBadge: removeBadge,
  // 供测试用
  _MINE_TAB_INDEX: MINE_TAB_INDEX
}
