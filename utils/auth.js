const storage = require('./storage')
const config = require('../config/index')

const TOKEN_KEY = config.tokenKey || 'token'
const USER_KEY = config.userKey || 'userInfo'
const TOKEN_TTL = 7 * 24 * 60 * 60

let loginTask = null

function getToken() {
  return storage.get(TOKEN_KEY, '')
}

function getUserInfo() {
  return storage.get(USER_KEY, null)
}

function isLogged() {
  return !!getToken()
}

function wxLogin() {
  return new Promise(function (resolve, reject) {
    wx.login({
      success(res) {
        if (res && res.code) resolve(res.code)
        else reject(new Error('wx.login 未返回 code'))
      },
      fail(err) {
        reject(new Error((err && err.errMsg) || 'wx.login 调用失败'))
      }
    })
  })
}

function saveSession(payload) {
  const session = payload || {}
  const token = session.token || ''
  const userInfo = session.userInfo || null

  if (token) storage.set(TOKEN_KEY, token, TOKEN_TTL)
  else storage.remove(TOKEN_KEY)

  if (userInfo) storage.set(USER_KEY, userInfo, TOKEN_TTL)
  else storage.remove(USER_KEY)

  // 登录身份留痕（只进控制台，不给用户看）：identity 不是 openid 时，
  // 说明 code2session 没成功、服务端回落成了设备身份 —— 这会直接影响两件事：
  //   ① 微信订阅消息发不出去（推送必须知道明文 openid）；
  //   ② 换了身份后"原来的档案看不见"。
  // 服务端本来就把失败原因放在 note 里返回，但此前**没有一处会用它**，
  // 于是问题只在用户侧表现为"授权了却没用 / 档案不见了"（2026-10-13 实测踩到）。
  if (session.identity) {
    storage.set(IDENTITY_KEY, session.identity, TOKEN_TTL)
    if (session.identity !== 'openid' && typeof console !== 'undefined' && console.warn) {
      console.warn('[login] identity=' + session.identity + (session.note ? '  note=' + session.note : ''))
    }
  }

  const app = getApp()
  if (app && typeof app.setSession === 'function') app.setSession(token, userInfo)

  return { token: token, userInfo: userInfo }
}

// 设备身份：首次启动生成一个随机 key 并**长期保留**（ttl 0 = 不过期）。
// 它解决的是「微信身份拿不到时也要有稳定身份」：token 过期后重登仍是同一个人，
// 不会因为「每次登录都生成新用户」而看不到自己建的档案。
// 能拿 openid 时优先用 openid（重装/换设备都不丢）；只有它才真正跨设备。
const IDENTITY_KEY = 'loginIdentity'
const DEVICE_KEY = 'deviceKey'

function hex4(n) {
  const s = Number(n).toString(16)
  return s.length >= 4 ? s : ('0000' + s).slice(-4)
}

function getDeviceKey() {
  const cached = storage.get(DEVICE_KEY, '')
  if (cached && typeof cached === 'string' && cached.length >= 16) return cached
  let key = ''
  for (let i = 0; i < 8; i++) key += hex4(Math.floor(Math.random() * 0x10000))
  storage.set(DEVICE_KEY, key)
  return key
}

function doLogin() {
  const request = require('./request')
  // 登录 = 拿微信 code 换 openid。
  // ⚠️ code 是**一次性**的（约 5 分钟有效）：被用过、过期、或上一次请求超时后重发，
  // 微信都会回 `40029 invalid code`（2026-10-13 实测在用户手机上就撞到这个：
  // 服务端据此静默回落成**设备身份**，表现是"订阅推送发不出去、换了身份档案看不见"）。
  // 所以失败时**必须重新取一个新 code** 再试一次 —— 复用旧 code 是无效重试。
  const attempt = function (timesLeft) {
    return wxLogin().then(function (code) {
      return request.post('/auth/login', { code: code, deviceKey: getDeviceKey() }, {
        auth: false,
        loading: true,
        loadingText: '登录中',
        toastError: false
      }).then(function (res) {
        if (res && res.identity && res.identity !== 'openid' && timesLeft > 0) {
          // 服务端把失败原因放在 note 里（例如 code2session: 40029 …），换个新 code 再来一次
          return attempt(timesLeft - 1)
        }
        return res
      })
    })
  }
  return attempt(1).then(saveSession)
}

function login(options) {
  const opts = options || {}
  if (!opts.force && isLogged()) {
    return Promise.resolve({ token: getToken(), userInfo: getUserInfo() })
  }
  if (loginTask) return loginTask

  loginTask = doLogin()
  loginTask.then(
    function () {
      loginTask = null
    },
    function () {
      loginTask = null
    }
  )
  return loginTask
}

function logout() {
  storage.remove(TOKEN_KEY)
  storage.remove(USER_KEY)
  // 「当前家人」属于上一个登录身份：不清的话，同一台设备换人登录后，
  // 首页/老人端会先拿着上一位家人的 id 去挑（列表里没有才自愈），中间那几帧是别人的数据。
  const currentElder = require('./currentElder')
  currentElder.clear()
  // 变更计数也清（存的是"这次会话里换过几次家人"）：不清的话下一个身份登录后，
  // tab 页会拿着旧计数做比较，可能认为"没人换过家人"而停在空态。
  storage.remove(currentElder.REV_KEY)
  // 建档草稿里有姓名、手机号、慢病、过敏与三张凭证图（base64）：
  // 这是"未提交的敏感数据"，退出登录就该消失，不能留给下一个登录的人。
  // 键名与 pages/family/bind.js 的 DRAFT_KEY 一致（草稿本身就是页面级能力，不额外抽模块）。
  storage.remove('bind_draft')
  // 角色也归位（2026-10-27）：退出后 storage 里残留 role='elder' 会让「我的」页
  // 高亮"老人端"，而页面其实是未登录的子女端 —— 高亮与页面不一致。
  storage.set('role', 'child')
  const app = getApp()
  if (app && typeof app.setSession === 'function') app.setSession('', null)
}

function getProfile(desc) {
  return new Promise(function (resolve, reject) {
    if (!wx.getUserProfile) {
      reject(new Error('当前基础库不支持 wx.getUserProfile'))
      return
    }
    wx.getUserProfile({
      desc: desc || '用于完善个人资料',
      success(res) {
        resolve(res.userInfo)
      },
      fail(err) {
        reject(new Error((err && err.errMsg) || '用户拒绝授权'))
      }
    })
  }).then(function (userInfo) {
    storage.set(USER_KEY, userInfo, TOKEN_TTL)
    const app = getApp()
    if (app && typeof app.setSession === 'function') app.setSession(getToken(), userInfo)
    return userInfo
  })
}

module.exports = {
  TOKEN_KEY: TOKEN_KEY,
  USER_KEY: USER_KEY,
  DEVICE_KEY: DEVICE_KEY,
  TOKEN_TTL: TOKEN_TTL,
  getToken: getToken,
  getDeviceKey: getDeviceKey,
  getUserInfo: getUserInfo,
  isLogged: isLogged,
  login: login,
  logout: logout,
  getProfile: getProfile,
  saveSession: saveSession
}
