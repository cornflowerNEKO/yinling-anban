// utils/location.js —— 位置获取（只用于"天气/附近"这类问题，2026-10-29）
//
// 设计原则：**不主动打扰**。
//   · 只有用户问"今天天气怎么样"这类问题时才尝试取一次位置；
//   · 失败（未授权/关闭定位/超时）不弹窗、不报错，把 null 交给调用方，
//     由后端明确告诉用户"没开定位，所以不知道天气"——而不是编一段天气。
// 为什么要单独一层：wx.getLocation 在未声明 requiredPrivateInfos 时会直接失败，
// 而失败原因有十几种（拒绝授权、系统定位关闭、超时…）。这里统一成 null。
'use strict'

var TIMEOUT_MS = 2500

function getOnce() {
  return new Promise(function (resolve) {
    if (typeof wx === 'undefined' || typeof wx.getLocation !== 'function') {
      resolve(null)
      return
    }
    var settled = false
    var done = function (v) {
      if (settled) return
      settled = true
      resolve(v)
    }
    // 兜底：个别机型 getLocation 不回调，宁可没有位置也不要卡住提问
    var timer = setTimeout(function () { done(null) }, TIMEOUT_MS)
    try {
      wx.getLocation({
        type: 'wgs84',
        isHighAccuracy: false,
        success: function (res) {
          clearTimeout(timer)
          if (res && typeof res.latitude === 'number' && typeof res.longitude === 'number') {
            done({ lat: Number(res.latitude.toFixed(5)), lng: Number(res.longitude.toFixed(5)) })
          } else done(null)
        },
        fail: function () {
          clearTimeout(timer)
          done(null)
        }
      })
    } catch (err) {
      clearTimeout(timer)
      done(null)
    }
  })
}

// 问题是否在问天气/空气（只有这类问题才值得打扰定位）
var WEATHER_RE = /天气|气温|下雨|下雪|冷不冷|热不热|刮风|风大|雾霾|空气|湿度|几度/
function asksWeather(question) {
  return WEATHER_RE.test(String(question || ''))
}

// 已授权才取（**不弹窗**）：语音提问时用这个 —— 老人没主动问天气之前，
// 不该因为按了话筒就跳出定位授权框。
function getIfAuthorized() {
  return new Promise(function (resolve) {
    if (typeof wx === 'undefined' || typeof wx.getSetting !== 'function') return resolve(null)
    wx.getSetting({
      success: function (res) {
        var v = res && res.authSetting ? res.authSetting['scope.userLocation'] : undefined
        if (v === true) return resolve(getOnce())
        resolve(null)
      },
      fail: function () { resolve(null) }
    })
  })
}

module.exports = {
  getOnce: getOnce,
  getIfAuthorized: getIfAuthorized,
  asksWeather: asksWeather
}
