// pages/consent/privacy —— 隐私与授权：单独同意 / 逐项授权 / 撤回（F-F02）+ 一键删除（F-F08）
// 文案来源：GET /api/consent/policy（服务端单一来源），页面不复制一份到 wxml，避免两处漂移。
// 口径来源：策划书 11.3（单独同意面板）、11.4（撤回与删除的具体做法）、功能规划 6.1.F02 / 6.1.F08。
const api = require('../../api/index')
const auth = require('../../utils/auth')
const storage = require('../../utils/storage')
const router = require('../../utils/router')
const currentElder = require('../../utils/currentElder')
const subscribe = require('../../utils/subscribe')

// F-F08：二次确认必须输入「删除」二字
const ERASE_WORD = '删除'

Page({
  data: {
    loading: true,
    // 读不到 ≠ 授权全丢了：失败必须说出来并给重试（t1 F10），
    // 否则断网时页面显示一份空的授权清单，用户会以为授权都没了
    netError: false,
    // 未登录（游客）态（2026-10-26 补）：本页是登录页里《用户服务协议》《隐私政策》的落地页，
    // 未登录也必须能读到政策正文（审核要求）；只是不能逐项同意/撤回（那是与账号绑定的）。
    guest: false,
    version: '',
    title: '隐私与授权说明',
    effectiveAt: '',
    intro: '',
    items: [],
    retention: '',
    cascade: [],
    busyKey: '',
    openErase: false,
    eraseWord: '',
    erasing: false,
    receipt: null
  },

  onLoad(options) {
    // 从「我的 → 删除我的全部数据」进来时直接展开删除面板
    this.openEraseOnLoad = !!(options && options.action === 'erase')
    // 预热订阅模板：本页有「开启微信提醒」按钮，点击时必须同步弹窗
    // （微信只认点击手势，见 utils/subscribe.js）
    subscribe.prefetch()
    this.load()
  },

  onShow() {
    // 从系统设置或其他页返回时刷新授权状态
    if (this.loadedOnce) this.load()
    this.loadedOnce = true
  },

  load() {
    // 未登录也要能看政策：政策本身是**公开接口**（服务端 PUBLIC_PATHS 里就有它），
    // 而「我的授权状态」必须登录才读得到。此前两者绑在一个 Promise.all 里，
    // 游客进来 → state 401 → 整页只剩「网络不太好」，政策正文一个字看不到（已实测复现）。
    // 现在拆开：政策必读；状态只在登录后读，游客按「登录后可同意」渲染。
    const guest = !auth.getToken()
    this.setData({ loading: true, guest: guest })
    const stateP = guest ? Promise.resolve(null) : api.consent.state()
    return Promise.all([api.consent.policy(), stateP]).then(
      (res) => {
        const policy = res[0] || {}
        const state = res[1] || { items: [] }
        const byKey = {}
        ;(state.items || []).forEach(function (item) {
          byKey[item.key] = item
        })
        const items = (policy.scopes || []).map(function (scope) {
          const st = byKey[scope.key] || {}
          let stateText = guest ? '登录后可同意' : '未同意'
          if (!guest) {
            if (st.granted) stateText = '已同意' + (st.grantedAt ? '（' + st.grantedAt + '）' : '')
            else if (st.revokedAt) stateText = '已撤回（' + st.revokedAt + '）'
          }
          return Object.assign({}, scope, {
            granted: guest ? false : !!st.granted,
            stateText: stateText,
            evidence: st.evidence || ''
          })
        })
        this.setData({
          loading: false,
          netError: false,
          guest: guest,
          version: policy.version || state.version || '',
          title: policy.title || '隐私与授权说明',
          effectiveAt: policy.effectiveAt || '',
          intro: policy.intro || '',
          retention: policy.retention || '',
          cascade: policy.cascade || [],
          items: items,
          openErase: this.data.openErase || this.openEraseOnLoad
        })
      },
      function () {
        this.setData({ loading: false, netError: true })
      }.bind(this)
    )
  },

  // 游客态的统一出口：这些动作都与账号绑定（授权流水、删除数据），没登录就没有归属可言。
  goLogin() {
    router.navigateTo('/pages/consent/login')
  },

  // 横幅上的「再试一次」
  onRetryNet() {
    return this.load()
  },

  findItem(key) {
    const list = this.data.items || []
    for (let i = 0; i < list.length; i++) {
      if (list[i].key === key) return list[i]
    }
    return null
  },

  // ---------- 麦克风：光记"同意"没用，必须让**系统权限**也到位 ----------
  // 用户实测反馈的根因就在这里：点「同意这项」只写了服务端同意流水，没去申请 `scope.record`，
  // 于是页面显示"已同意"、老人按住话筒却不能用。更要命的是**曾经拒绝过**时
  // `wx.authorize` 不会再次弹窗（静默失败），只有 `wx.openSetting` 能把开关打开。
  // 所以三种状态分开处理：已允许 → 直接过；没问过 → authorize 弹窗；曾拒绝 → 引导去设置。
  // 桩环境（无 wx.getSetting）一律放行，页面行为与从前一致。
  ensureRecordAuth() {
    return new Promise(function (resolve) {
      if (typeof wx.getSetting !== 'function') { resolve(true); return }
      const askSetting = function () {
        if (typeof wx.openSetting !== 'function') { resolve(false); return }
        wx.showModal({
          title: '麦克风被关闭了',
          content: '微信里这项权限被关过，需要你在设置页重新打开，语音提问才能用。',
          confirmText: '去打开',
          cancelText: '先不用',
          success(res) {
            if (!res.confirm) { resolve(false); return }
            wx.openSetting({
              success(s) {
                resolve(!!(s && s.authSetting && s.authSetting['scope.record']))
              },
              fail() { resolve(false) }
            })
          },
          fail() { resolve(false) }
        })
      }
      wx.getSetting({
        success(res) {
          const v = (res && res.authSetting) ? res.authSetting['scope.record'] : undefined
          if (v === true) { resolve(true); return }
          if (v === false) { askSetting(); return }
          // 没问过：正常弹系统授权框
          wx.authorize({
            scope: 'scope.record',
            success() { resolve(true) },
            fail() { resolve(false) }
          })
        },
        // 读不到就别拦着用户（旧基础库）：按"没问过"处理
        fail() {
          if (typeof wx.authorize !== 'function') { resolve(true); return }
          wx.authorize({ scope: 'scope.record', success() { resolve(true) }, fail() { resolve(false) } })
        }
      })
    })
  },

  // ---------- 授予 ----------
  onGrant(e) {
    const key = e.currentTarget.dataset.key
    const item = this.findItem(key)
    if (!item || this.data.busyKey) return
    if (this.data.guest) { this.goLogin(); return }
    const that = this
    const covers = item.covers || []
    // 麦克风这类需要系统开关的授权：先拿到系统权限，再记服务端同意。
    // 拿不到就**不记**已同意 —— 否则页面说已同意、功能用不了（用户实测反馈的正是这个）。
    const needRecord = covers.indexOf('voice_input') > -1
    const commit = function () {
      that.setData({ busyKey: key })
      api.consent
        .agree({
          scope: item.covers,
          // 带上"当前家人"（有就带）：流水多一条归属线索，便于日后追查。
          // 注意这**不是**能读到同意的必要条件 —— 本页的授权是家庭级的，
          // 读取侧靠 userId 认回（早先只认 elderId，导致点了同意徽标不变）。
          elderId: currentElder.get() || '',
          evidence: '隐私与授权页勾选同意（' + that.data.version + '）'
        })
        .then(
          () => {
            that.setData({ busyKey: '' })
            that.afterGrant(key)
          },
          () => {
            that.setData({ busyKey: '' })
          }
        )
    }
    if (!needRecord) { commit(); return }
    this.setData({ busyKey: key })
    this.ensureRecordAuth().then(function (ok) {
      if (!ok) {
        that.setData({ busyKey: '' })
        wx.showToast({ title: '麦克风还没打开，语音暂时用不了', icon: 'none', duration: 2500 })
        return
      }
      commit()
    })
  },

  // 记完同意之后，某些授权块还要**真的把小程序侧的能力打开**，否则用户以为开了、其实没开。
  //   订阅消息：consent 只记了"我同意你去申请"，微信侧的一次性配额必须由
  //            wx.requestSubscribeMessage 现场要（一次订阅=可发一条），
  //            此前本页从不调它 → 微信侧配额恒为 0 → 提醒永远发不到（用户反馈"授权没成功"）。
  afterGrant(key) {
    if (key !== 'subscribe') {
      wx.showToast({ title: '已同意', icon: 'success' })
      this.load()
      return
    }
    const that = this
    subscribe.request(['dueRemind', 'missedDose']).then(function (r) {
      // 微信侧的真实结果才是用户关心的：成功 / 拒绝 / 未配置，一律照实说
      if (that.data) that.setData({ busyKey: '' })
      wx.showToast({
        title: String((r && r.message) || '已同意').slice(0, 30),
        icon: 'none',
        duration: 2500
      })
      that.load()
    })
  },

  // ---------- 撤回 ----------
  onRevoke(e) {
    const key = e.currentTarget.dataset.key
    const item = this.findItem(key)
    if (!item || this.data.busyKey) return
    if (this.data.guest) { this.goLogin(); return }
    if (key !== 'health') {
      this.doRevoke(item, false)
      // 麦克风撤回：小程序**不能**替用户关掉微信里的系统开关（授权只能由用户开、由用户在设置里关），
      // 所以这里如实说明去哪儿关，避免用户以为点了撤回麦克风就一定停了。
      if (key === 'mic') {
        wx.showModal({
          title: '已撤回语音授权',
          content: '小程序内不再录音。微信里的麦克风开关需要你自己在「设置 → 隐私 → 授权管理」里关闭，我们无法替你关。',
          showCancel: false,
          confirmText: '知道了'
        })
      }
      return
    }
    // 健康信息撤回后：提示是否一并删除已填健康信息（策划书 11.4 的数据处置约定）
    wx.showModal({
      title: '撤回健康信息授权',
      content: '撤回后：AI 整理与档案问答停用，提醒与记录功能保留。是否一并删除已经填写的健康信息（慢病、过敏、医嘱、忌口）？',
      confirmText: '一并删除',
      cancelText: '仅撤回',
      success: (res) => {
        if (res.confirm) this.doRevoke(item, true)
        else if (res.cancel) this.doRevoke(item, false)
      }
    })
  },

  doRevoke(item, purgeHealth) {
    this.setData({ busyKey: item.key })
    api.consent
      .revoke({
        scope: item.covers,
        elderId: currentElder.get() || '',
        purgeHealth: !!purgeHealth,
        evidence: '隐私与授权页撤回（' + this.data.version + '）'
      })
      .then(
        (res) => {
          const handled = (res && res.dataHandled) || []
          this.setData({ busyKey: '' })
          wx.showToast({
            title: handled.length ? handled[0] : '已撤回，随时可以再同意',
            icon: 'none',
            duration: 2500
          })
          this.load()
        },
        () => {
          this.setData({ busyKey: '' })
        }
      )
  },

  // ---------- 一键删除（F-F08） ----------
  onOpenErase() {
    if (this.data.guest) { this.goLogin(); return }
    this.setData({ openErase: true })
  },

  onCloseErase() {
    if (this.data.erasing) return
    this.setData({ openErase: false, eraseWord: '' })
  },

  onEraseInput(e) {
    this.setData({ eraseWord: e.detail.value })
  },

  onEraseConfirm() {
    if (this.data.erasing) return
    if (String(this.data.eraseWord || '').trim() !== ERASE_WORD) {
      wx.showToast({ title: '请输入「删除」两个字确认', icon: 'none' })
      return
    }
    this.setData({ erasing: true })
    api.consent.erase({}).then(
      (res) => {
        // 本地草稿与临时数据一并清掉（演示数据在 mock 层清理）。
        // 2026-10-26：**保留登录态与设备身份** —— 用户删的是"数据"，不是要退出登录；
        // 连 deviceKey 一起清的话，拿不到 openid 的机型下次登录会变成新用户。
        storage.clearExcept(storage.KEEP_ON_CLEAR)
        this.setData({
          erasing: false,
          eraseWord: '',
          openErase: false,
          receipt: (res && res.receipt) || null
        })
        wx.showToast({ title: '已删除', icon: 'success' })
      },
      () => {
        this.setData({ erasing: false })
      }
    )
  },

  onBackHome() {
    router.reLaunch('/pages/index/index')
  }
})
