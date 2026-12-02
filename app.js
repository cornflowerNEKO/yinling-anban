const config = require('./config/index')
const storage = require('./utils/storage')
const track = require('./utils/track')

function safe(fn, fallback) {
  try {
    return fn()
  } catch (err) {
    return fallback
  }
}

// 当前页面路由（只用于错误日志定位，取不到就写 unknown，绝不抛错）
function routeOf() {
  try {
    var pages = getCurrentPages() || []
    var page = pages[pages.length - 1]
    return (page && page.route) || '(unknown)'
  } catch (err) {
    return '(unknown)'
  }
}

App({
  globalData: {
    config: config,
    token: '',
    userInfo: null,
    statusBarHeight: 20,
    navBarHeight: 44,
    windowInfo: null,
    deviceInfo: null,
    menuRect: null,
    launchOptions: null
  },

  onLaunch(options) {
    this.globalData.launchOptions = options
    this.initSystemInfo()
    this.restoreSession()
    // ⚠️ 这里**不许**再 reLaunch 到登录页（2026-10-20 审核驳回后改）：
    // 驳回原文「小程序打开一进入【首页】页面，未浏览体验功能服务，即要求授权手机号码、
    // 头像、昵称进行授权登录，请在用户浏览体验浏览功能服务后，再自行选择授权登录」。
    // 对应的官方整改建议（《关于收集用户手机号码授权登录案例解析和整改建议》）：
    //   ① 用户进入小程序，应当提供浏览体验功能的机会，不得一进来就弹窗要求授权登录；
    //   ③ 自主登录时，必须提供取消/拒绝的返回选项。
    // 所以现在的口径是：**未登录也能进首页**，页面照常渲染，只在真正需要数据的地方
    // （首页/档案/药品/用药的未登录态）给一个用户**自己点**的「微信一键登录」，
    // 登录页用 navigateTo 打开，带系统返回箭头 + 页面里也有「先不登录」。
    // 登录态的唯一来源仍是 utils/auth.login()，未变。
    // F-F05 埋点：进入小程序 = 建档完成率的分母（同一微信账号去重由服务端按匿名账号键处理）。
    // 只采行为事件，不带任何健康/身份字段。
    track.track('app_enter', { via: 'launch' })
    // 键盘输入计数（D1 验证）：框架级钩子，不改任何页面 UI（详见 utils/track.watchKeyboard）
    track.watchKeyboard()
    this.checkUpdate()
    if (config.debug) {
      console.log('[app] env=' + config.env + ' mock=' + config.mock + ' baseUrl=' + config.apiBaseUrl)
    }
  },

  // 版本更新提示：发版后用户不重启小程序，跑的还是旧代码（现象是"我明明更新了怎么没变"）。
  // 微信原生能力：新版本包下载完成后回调，这里只弹一个单按钮确认框。
  // 不给「取消」：取消了下次冷启动还会再问，反而绕；文案说清"数据不会丢"，老人端也看得懂。
  // 下载失败不打扰用户（下次冷启动自动重试），故 onUpdateFailed 留空。
  checkUpdate() {
    if (typeof wx.getUpdateManager !== 'function') return
    const updateManager = wx.getUpdateManager()
    updateManager.onUpdateReady(function () {
      wx.showModal({
        title: '有新版本啦',
        content: '点「立即重启」就能用上新版本，之前的数据不会丢。',
        showCancel: false,
        confirmText: '立即重启',
        success: function (res) {
          if (res.confirm) updateManager.applyUpdate()
        }
      })
    })
    updateManager.onUpdateFailed(function () {})
  },

  // 进入后台时把埋点缓冲整批上报（埋点失败不影响业务：track.flush 内部自己兜错）
  onHide() {
    track.flush()
  },

  initSystemInfo() {
    // wx.getSystemInfoSync 已废弃（官方推荐 getWindowInfo / getDeviceInfo），
    // 仅在不支持新接口的老基础库上回落；且回落只取一次，避免重复调用同步 API。
    const hasWindowApi = typeof wx.getWindowInfo === 'function'
    const hasDeviceApi = typeof wx.getDeviceInfo === 'function'
    const legacy = hasWindowApi && hasDeviceApi ? null : safe(() => wx.getSystemInfoSync(), {}) || {}

    const windowInfo = hasWindowApi ? safe(() => wx.getWindowInfo(), null) || {} : legacy || {}
    const deviceInfo = hasDeviceApi ? safe(() => wx.getDeviceInfo(), null) || {} : legacy || {}
    const menuRect = safe(() => wx.getMenuButtonBoundingClientRect(), null)
    const statusBarHeight = windowInfo.statusBarHeight || 20
    let navBarHeight = 44
    if (menuRect && menuRect.top && menuRect.height) {
      navBarHeight = (menuRect.top - statusBarHeight) * 2 + menuRect.height
    }
    Object.assign(this.globalData, {
      windowInfo: windowInfo,
      deviceInfo: deviceInfo,
      menuRect: menuRect,
      statusBarHeight: statusBarHeight,
      navBarHeight: navBarHeight
    })
  },

  restoreSession() {
    this.globalData.token = storage.get('token', '')
    this.globalData.userInfo = storage.get('userInfo', null)
  },

  setSession(token, userInfo) {
    this.globalData.token = token || ''
    this.globalData.userInfo = userInfo || null
  },

  // 出问题时要能一眼分清「我们自己的错」和「微信基础库的噪声」：
  // 真机 console 里 WAServiceMainContext.js 的报错会刷屏（后台拉取/广告/安全信息等框架内部请求），
  // 那些与我们无关。这里统一带上页面路由 + 栈，过滤 `[app:` 就能只看我们的。
  onError(err) {
    console.error('[app:onError]', routeOf(), (err && (err.stack || err.message)) || err)
  },

  onUnhandledRejection(res) {
    var reason = res && res.reason
    console.error('[app:onUnhandledRejection]', routeOf(), (reason && (reason.stack || reason.message)) || reason)
  },

  onPageNotFound(res) {
    console.warn('[app:onPageNotFound]', res && res.path)
    wx.switchTab({
      url: '/pages/index/index',
      fail() {
        wx.reLaunch({ url: '/pages/index/index' })
      }
    })
  }
})
