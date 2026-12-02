// config/tabPages.js —— tabBar 页面清单（2026-11-02）
//
// 为什么单独一份：小程序里 `wx.navigateTo` **不能跳 tabBar 页**，只能 switchTab/reLaunch，
// 而 switchTab 不接受 query。路由封装（utils/router.js）必须提前知道哪些是 tab 页，
// 否则只能"先试 navigateTo、失败再兜底"——每次都会在控制台留下一条红字错误，
// 真机上还会明显卡一下（本轮用户就是这样看到报错的）。
//
// 与 app.json 的 tabBar.list 必须一致：tools/check-structure.py 有比对断言，改一处忘另一处会红。
'use strict'

module.exports = [
  '/pages/index/index',
  '/pages/family/profile',
  '/pages/family/medicine',
  '/pages/family/plan',
  '/pages/mine/mine'
]
