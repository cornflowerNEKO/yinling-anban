// utils/router.js —— 页面统一跳转入口（工程约定的目录职责：路由封装归 utils/）
//
// 目录职责（README「目录职责」/ docs/设计文档.md）：utils/ 放跨页通用能力（请求、缓存、路由、
// 提示等），config/ 只放环境配置与业务口径常量。因此路由封装与「当前家人」这类跨页状态
// 都归 utils/（见 utils/currentElder.js）；config/ 下不再放任何非配置模块。
//
// 能力：
//   - query 对象序列化（buildUrl）；
//   - 页面栈 ≥ MAX_STACK_SIZE 层时 navigateTo 自动降级为 redirectTo；
//   - 失败兜底：除 switchTab 外，跳转失败时改走 wx.reLaunch 并**保留 query**（t2 P1/P11、裁定 11）。
//     改之前兜底是 wx.switchTab(target.split('?')[0])——switchTab 不接受 query，参数被整段丢掉，
//     Promise 还 resolve（调用方以为跳成功了，目标页却拿不到 id；真实后果是「建档后查看档案」
//     看到另一位家人）。现在先 console.warn 再 reLaunch，真失败仍然 reject，不再静默成功。
const TAB_PAGES = require('../config/tabPages')

const MAX_STACK_SIZE = 10

// 目标是不是 tabBar 页（含 query 也认）
function isTabPage(url) {
  const path = '/' + String(url || '').split('?')[0].replace(/^\/+/, '')
  return TAB_PAGES.indexOf(path) > -1
}

const HOME_PAGE = '/pages/index/index'

function buildUrl(url, params) {
  if (!params) return url
  const query = Object.keys(params)
    .filter(function (key) {
      const value = params[key]
      return value !== undefined && value !== null && value !== ''
    })
    .map(function (key) {
      const value = params[key]
      const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
      return encodeURIComponent(key) + '=' + encodeURIComponent(text)
    })
    .join('&')

  if (!query) return url
  return url + (url.indexOf('?') > -1 ? '&' : '?') + query
}

function stackSize() {
  const pages = getCurrentPages()
  return pages && pages.length ? pages.length : 1
}

function go(method, url, params) {
  const target = method === 'switchTab' ? url : buildUrl(url, params)

  // tabBar 页要提前分流，别等 navigateTo 失败了再兜底：
  //   · 不带参数 → switchTab（最轻，保留 tab 页状态）
  //   · 带参数   → reLaunch（switchTab 不收 query；只能重建页面栈来保参）
  if (method !== 'switchTab' && isTabPage(target)) {
    const nextMethod = target.indexOf('?') > -1 ? 'reLaunch' : 'switchTab'
    return new Promise(function (resolve, reject) {
      wx[nextMethod]({
        url: target,
        success: resolve,
        fail: reject
      })
    })
  }

  const realMethod = method === 'navigateTo' && stackSize() >= MAX_STACK_SIZE ? 'redirectTo' : method

  return new Promise(function (resolve, reject) {
    wx[realMethod]({
      url: target,
      success: resolve,
      fail(err) {
        if (realMethod === 'switchTab') return reject(err)
        console.warn('[router] ' + realMethod + ' 失败，改用 reLaunch 保参跳转：' + target, err)
        wx.reLaunch({
          url: target,
          success: resolve,
          fail() {
            reject(err)
          }
        })
      }
    })
  })
}

function navigateTo(url, params) {
  return go('navigateTo', url, params)
}

function redirectTo(url, params) {
  return go('redirectTo', url, params)
}

function reLaunch(url, params) {
  return go('reLaunch', url, params)
}

function switchTab(url) {
  return go('switchTab', url)
}

function navigateBack(delta) {
  const pages = getCurrentPages()
  if (!pages || pages.length <= 1) return reLaunch(HOME_PAGE)
  return new Promise(function (resolve, reject) {
    wx.navigateBack({
      delta: delta || 1,
      success: resolve,
      fail() {
        reLaunch(HOME_PAGE).then(resolve, reject)
      }
    })
  })
}

function currentPage() {
  const pages = getCurrentPages()
  return pages && pages.length ? pages[pages.length - 1] : null
}

function currentQuery() {
  const page = currentPage()
  return page && page.options ? page.options : {}
}

module.exports = {
  HOME_PAGE: HOME_PAGE,
  MAX_STACK_SIZE: MAX_STACK_SIZE,
  buildUrl: buildUrl,
  navigateTo: navigateTo,
  redirectTo: redirectTo,
  reLaunch: reLaunch,
  switchTab: switchTab,
  navigateBack: navigateBack,
  currentPage: currentPage,
  currentQuery: currentQuery
}
