// cloud/wx-login.js —— 微信登录换取 openid（code2session）
//
// 为什么必须有这一步：openid 是**唯一跨重装 / 换设备都稳定**的身份。
// 之前 `/auth/login` 每次都随机生成 userId，于是「token 过期后重登 = 换了个人」，
// 用户看不到自己建的档案——加了归属校验（§12/§13）之后这个问题会直接暴露出来。
//
// 安全：AppSecret 只在服务端使用（来自云库 `_secrets` 单例，见 cloud/secrets.js），
// 绝不下发客户端、绝不写进入库的配置。
//
// 失败处理：返回 { ok:false, errcode, errmsg } 而**不抛错**——登录接口必须能降级
// （退回设备身份继续用）。否则微信侧一次抖动、或 AppID 与手机上的构建不匹配，
// 就等于「谁都登不上」。
'use strict'

const https = require('https')

function code2session(code, appid, secret) {
  return new Promise(function (resolve) {
    const path = '/sns/jscode2session?appid=' + encodeURIComponent(appid) +
      '&secret=' + encodeURIComponent(secret) +
      '&js_code=' + encodeURIComponent(code) +
      '&grant_type=authorization_code'
    const req = https.request({ host: 'api.weixin.qq.com', path: path, method: 'GET', timeout: 8000 }, function (res) {
      let raw = ''
      res.on('data', function (chunk) { raw += chunk })
      res.on('end', function () {
        let body = null
        try { body = JSON.parse(raw) } catch (err) { body = null }
        if (body && body.openid) return resolve({ ok: true, openid: String(body.openid) })
        resolve({
          ok: false,
          errcode: (body && body.errcode) || '',
          errmsg: (body && body.errmsg) || 'bad-response'
        })
      })
    })
    // ⚠️ 不要把请求 URL 打进日志：里面带 AppSecret
    req.on('timeout', function () { req.destroy(new Error('timeout')) })
    req.on('error', function (err) {
      resolve({ ok: false, errcode: '', errmsg: (err && err.message) || 'network' })
    })
    req.end()
  })
}

module.exports = { code2session: code2session }
