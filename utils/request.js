const config = require('../config/index')
const storage = require('./storage')
const mock = require('../mock/index')

const TOKEN_KEY = config.tokenKey || 'token'

// 老人端不弹请求层的小字 toast：老人看不清、也来不及读；老人端页面自己有「大字提示条」
// （utils/tip + components/notice-banner）负责把失败说出来，并给「再试一次」。
// 子女端保留 toast（那边看得清）。开关：config.elderSilentToast；置 false = 两边都弹。
function silentToast() {
  if (config.elderSilentToast === false) return false
  return storage.get('role', '') === 'elder'
}

let loadingCount = 0

function showLoading(title) {
  loadingCount += 1
  if (loadingCount === 1) {
    wx.showLoading({ title: title || '加载中', mask: true })
  }
}

function hideLoading() {
  loadingCount = Math.max(0, loadingCount - 1)
  if (loadingCount === 0) {
    wx.hideLoading()
  }
}

// 服务端声明的**公开路径**（config.AUTHZ.PUBLIC_PATHS，与云函数/本地后端共用同一份）。
// 这些接口不要求登录态，服务端在校验之前就放行。
//
// 为什么客户端也要认这张表（2026-10-26）：
// 下面的「没有 token 就不发请求」是一刀切，它把**公开接口**一起拦死了 ——
// 登录页里点《隐私政策》进 pages/consent/privacy，第一屏就要读 /api/consent/policy，
// 结果在本地就被 reject，页面顶部冒出「网络不太好，没读到授权状态」，
// 政策正文一个字都看不到（审核要求：用户未登录也能查看隐私政策）。
// 服务端白名单只管服务端，客户端这层拦截必须认同一张表，否则两端口径不一致。
function isPublicPath(url) {
  const list = (config.AUTHZ && config.AUTHZ.PUBLIC_PATHS) || []
  if (!list.length) return false
  const path = '/' + String(url || '').split('?')[0].replace(/^\/+/, '')
  return list.indexOf(path) > -1
}

function buildUrl(url) {
  if (/^https?:\/\//i.test(url)) return url
  const base = String(config.apiBaseUrl || '').replace(/\/+$/, '')
  return base + '/' + String(url).replace(/^\/+/, '')
}

function createError(message, extra) {
  const err = new Error(message || '请求失败')
  Object.assign(err, extra || {})
  return err
}

function toast(message) {
  wx.showToast({ title: String(message || '').slice(0, 30), icon: 'none', duration: 2000 })
}

// token 优先取 app.globalData。auth.saveSession / logout 会双向同步维护它，
// 因此每次请求不必再走一遍 storage 解析，只有 globalData 尚未就绪时才回落到 storage。
function appInstance() {
  try {
    return (typeof getApp === 'function' && getApp()) || null
  } catch (err) {
    return null
  }
}

function currentToken() {
  const app = appInstance()
  if (app && app.globalData && app.globalData.token) return app.globalData.token
  const token = storage.get(TOKEN_KEY, '')
  if (token && app && app.globalData) app.globalData.token = token
  return token
}

function parseResponse(res) {
  const statusCode = res.statusCode
  const body = res.data

  if (statusCode === 401 || statusCode === 403) {
    return {
      kind: 'unauthorized',
      error: createError('登录已过期，请重新登录', { statusCode: statusCode, data: body })
    }
  }

  if (statusCode < 200 || statusCode >= 300) {
    const message = (body && (body.message || body.msg)) || '服务异常 (' + statusCode + ')'
    return { kind: 'http', error: createError(message, { statusCode: statusCode, data: body }) }
  }

  if (body && typeof body === 'object' && typeof body.code !== 'undefined') {
    if (body.code === 0 || body.code === 200) {
      return { kind: 'ok', payload: body.data }
    }
    if (body.code === 401) {
      return {
        kind: 'unauthorized',
        error: createError(body.message || body.msg || '登录已过期', { code: body.code, data: body })
      }
    }
    return {
      kind: 'biz',
      error: createError(body.message || body.msg || '业务处理失败', { code: body.code, data: body })
    }
  }

  return { kind: 'ok', payload: body }
}

let reloginTask = null

function relogin() {
  if (reloginTask) return reloginTask
  const auth = require('./auth')
  reloginTask = auth.login({ force: true })
  reloginTask.then(
    function () {
      reloginTask = null
    },
    function () {
      reloginTask = null
    }
  )
  return reloginTask
}

function request(options) {
  const opts = options || {}
  const url = opts.url || ''
  const method = String(opts.method || 'GET').toUpperCase()
  const data = opts.data || {}
  const useLoading = !!opts.loading
  const useAuth = opts.auth !== false
  const autoRetry = opts.retry !== false
  const toastError = opts.toastError !== false

  if (config.mock) {
    const handler = mock.match(method, url)
    if (handler) {
      if (useLoading) showLoading(opts.loadingText)
      return mock.delay(handler, data).then(
        function (payload) {
          if (useLoading) hideLoading()
          return payload
        },
        function (err) {
          if (useLoading) hideLoading()
          if (toastError && !silentToast()) toast(err.message)
          throw err
        }
      )
    }
  }

  // ⚠️ 没有 token 就不发请求（2026-10-20 真机连续 401 的**根治**）。
  // 为什么放在这里而不是继续给每个页面加守卫：需要数据的入口太多（首页 / 档案 / 药品 /
  // 用药 / 通知设置 / AI 设置 / 邀请码 / 老人端四页…），漏一个就是一条 401；
  // 而且"未登录还去敲服务端"本身就是无意义的请求——服务端一定会拒，客户端一定要处理拒绝。
  // 一刀切在这里之后：游客态下**一个业务请求都不会离开客户端**，也就没有 401 可打。
  // 注意：登录接口自己用 auth:false，不受影响；**服务端公开路径**（见 isPublicPath）
  // 也不拦 —— 它们本来就不需要登录态，拦了只会让"未登录看隐私政策"这类合规入口失效。
  // mock 分支在上面已经返回，工具链行为不变。
  if (useAuth && !currentToken() && !isPublicPath(url)) {
    const denied = createError('请先登录后再操作', { statusCode: 401, kind: 'unauthorized', guest: true })
    // 不弹 toast：游客态本来就没登录，弹"请先登录"是废话；由页面自己的游客态说话。
    return Promise.reject(denied)
  }

  return new Promise(function (resolve, reject) {
    if (useLoading) showLoading(opts.loadingText)

    const token = useAuth ? currentToken() : ''
    const header = Object.assign(
      { 'content-type': 'application/json' },
      token ? { Authorization: 'Bearer ' + token } : {},
      opts.header || {}
    )

    wx.request({
      url: buildUrl(url),
      method: method,
      data: data,
      header: header,
      timeout: opts.timeout || config.requestTimeout,
      success(res) {
        const parsed = parseResponse(res)

        if (parsed.kind === 'ok') {
          resolve(parsed.payload)
          return
        }

        if (parsed.kind === 'unauthorized' && useAuth && autoRetry) {
          // 诊断留痕（2026-10-20 加）：401 的响应体里带着服务端给的**具体原因**
          // ——「请先登录后再操作」/「登录状态无效，请重新登录」/「登录已过期，请重新登录」。
          // 没有这一行，控制台只剩浏览器自己那行 "401 (Unauthorized)"，
          // 分不清是"压根没带 token"、"token 签不对"还是"过期"，排查全靠猜。
          const reasonText = (parsed.error && parsed.error.data && parsed.error.data.message) || '(响应无 message)'
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('[auth] 401 ' + method + ' ' + url + ' → ' + reasonText)
          }
          // ⚠️ 压根没有 token（= 用户还没登录）时**不许自动重登**：
          // relogin 会走 wx.login 换一个 token，等于"用户没同意就静默登录"，
          // 与 2026-10-20 审核整改的口径直接冲突（登录必须由用户自主选择）。
          // 直接按未登录失败返回，调用方据此渲染游客态。
          if (!currentToken()) {
            reject(parsed.error)
            return
          }
          // 重登 + 重试期间要保持遮罩：外层 complete 紧接着就会 hideLoading，
          // 这里先补一次计数占住遮罩，再由本分支自己归还。重试请求必须用 loading:false：
          // 否则这笔计数永远多留 1，遮罩再也撤不掉，且后续 showLoading 全部点不亮。
          if (useLoading) showLoading(opts.loadingText)
          const releaseLoading = function () {
            if (useLoading) hideLoading()
          }
          relogin().then(
            function () {
              const next = request(Object.assign({}, opts, { retry: false, loading: false }))
              next.then(
                function (value) {
                  releaseLoading()
                  resolve(value)
                },
                function (err) {
                  releaseLoading()
                  reject(err)
                }
              )
            },
            function (err) {
              releaseLoading()
              if (toastError && !silentToast()) toast('登录失败，请稍后重试')
              reject(err)
            }
          )
          return
        }

        if (toastError && !silentToast()) toast(parsed.error.message)
        reject(parsed.error)
      },
      fail(err) {
        const errMsg = (err && err.errMsg) || ''
        const message = /timeout/i.test(errMsg) ? '请求超时，请稍后重试' : '网络异常，请检查网络后重试'
        if (toastError && !silentToast()) toast(message)
        reject(createError(message, { errMsg: errMsg, raw: err }))
      },
      complete() {
        if (useLoading) hideLoading()
      }
    })
  })
}

// GET 的 data 会被 wx.request 拼进查询串，而查询串里**没有 undefined/null 的表达**：
// 值会被序列化成字面量 `date=undefined` / `k=null`。这正是 t21 的根因 A ——
// 老人端 api.plan.today(elderId) 传了 date: undefined，服务端把 'undefined' 当成一天，
// 又把 data.date='undefined' 回显给页面，最后 confirm 被 submitGuard 全部拦下。
// 所以 GET 统一丢弃值为 undefined/null 的键（防同类再犯）；其余方法不动：
// JSON body 里 undefined 本来就会被 JSON.stringify 丢掉，而 null 可能是有意义的值。
function cleanQuery(data) {
  if (!data || typeof data !== 'object') return data
  const out = {}
  Object.keys(data).forEach(function (key) {
    const value = data[key]
    if (value === undefined || value === null) return
    out[key] = value
  })
  return out
}

function get(url, data, options) {
  return request(Object.assign({}, options, { url: url, method: 'GET', data: cleanQuery(data) }))
}

function post(url, data, options) {
  return request(Object.assign({}, options, { url: url, method: 'POST', data: data }))
}

function put(url, data, options) {
  return request(Object.assign({}, options, { url: url, method: 'PUT', data: data }))
}

function del(url, data, options) {
  return request(Object.assign({}, options, { url: url, method: 'DELETE', data: data }))
}

module.exports = {
  request: request,
  get: get,
  post: post,
  put: put,
  del: del,
  showLoading: showLoading,
  hideLoading: hideLoading,
  buildUrl: buildUrl
}
