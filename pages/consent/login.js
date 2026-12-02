// pages/consent/login —— 登录页
//
// 2026-10-20 审核驳回整改（**这一版的口径，别再改回去**）：
// 驳回原文「小程序打开一进入【首页】页面，未浏览体验功能服务，即要求授权手机号码、
// 头像、昵称进行授权登录，请在用户浏览体验浏览功能服务后，再自行选择授权登录」。
// 对应官方《关于收集用户手机号码授权登录案例解析和整改建议》三条：
//   ① 进入小程序应当提供浏览体验功能的机会，不得一进来就弹窗要求授权登录；
//   ② 仅限内部人群使用的，首页要说明并做账号鉴权（本项目对公众开放，不适用）；
//   ③ 自主登录时必须提供取消/拒绝的返回选项。
//
// 于是本页从"第一屏"变成了"用户点进来的一页"：
//   · app.js 不再 reLaunch 到这里；用户先落在首页，可以看、可以点；
//   · 本页用 navigateTo 打开，系统返回箭头在；页内另有「先不登录，随便看看」（88rpx 热区）；
//   · 登录成功回**来时的页面**（navigateBack），不再强制跳首页。
//
// 页面正文只留 6 个元素：图标 / 名称 / slogan / 微信一键登录 / 协议勾选 / 先不登录。
// 手机号通道早已移除（演示环境没开通短信，走不通，留着就是"功能不可用"）。
// 头像授权也移出本页：微信官方 chooseAvatar 能力仍在「我的」页（点头像即拉起官方选择页），
// 登录流程里不再出现任何头像/昵称授权 —— 那正是驳回意见点名的地方。
const auth = require('../../utils/auth')
const router = require('../../utils/router')

const NUDGE_MS = 600

Page({
  data: {
    // 默认不勾：预勾选在法律上不构成"用户同意"，协议必须由用户自己动一下
    agreed: false,
    logging: false,
    errorText: '',
    // 未勾协议就点登录时置 true，触发一次抖动（600ms 后自动归位）
    nudge: false
  },

  onLoad() {
    this.setData({ agreed: false, errorText: '', nudge: false })
  },

  onUnload() {
    if (this._nudgeTimer) clearTimeout(this._nudgeTimer)
  },

  onToggleConsent() {
    const agreed = !this.data.agreed
    this.setData({ agreed: agreed, nudge: false })
    // 勾上时轻震一下：老人靠触觉确认"我点到了"，比只变个方框更可靠
    if (agreed) this.buzz('light')
  },

  buzz(type) {
    if (typeof wx.vibrateShort !== 'function') return
    wx.vibrateShort({ type: type, fail: function () {} })
  },

  // 未同意协议：抖一下 + 轻震 + 一句人话。
  // 不用弹窗：弹窗要再点一次"知道了"，对老人是多一步；抖动能指出到底哪里没做。
  nudgeConsent() {
    this.buzz('medium')
    wx.showToast({ title: '请先勾选下面的协议', icon: 'none', duration: 1800 })
    // 先归位再置位：连点第二次也要重新播一遍动画（同一个 class 不会重播）
    this.setData({ nudge: false })
    if (this._nudgeTimer) clearTimeout(this._nudgeTimer)
    this._nudgeTimer = setTimeout(() => {
      this.setData({ nudge: true })
      this._nudgeTimer = setTimeout(() => this.setData({ nudge: false }), NUDGE_MS)
    }, 16)
  },

  onWxLogin() {
    if (!this.data.agreed) {
      this.nudgeConsent()
      return
    }
    this.doLogin()
  },

  doLogin() {
    if (this.data.logging) return
    this.setData({ logging: true, errorText: '' })
    auth.login().then(
      () => {
        this.setData({ logging: false })
        this.goBack()
      },
      (err) => {
        // 失败就说失败：把请求层给出的真实原因摆出来，不假装登录成功
        this.setData({ logging: false, errorText: (err && err.message) || '登录没成功，请稍后再试' })
      }
    )
  },

  // 「先不登录，随便看看」：官方整改建议第 3 条要求的那个"取消/拒绝"出口。
  // 系统返回箭头也在，但老人不认那个箭头，得有一个写明白的按钮。
  onSkip() {
    this.goBack()
  },

  // 回到来时的页面：首页/档案/药品/用药 都是 navigateTo 打开本页的，
  // 退回去之后它们 onShow 会发现 token 已经有了，自动开始取数据。
  // 只有本页是栈底（理论上不该发生，比如被直接扫码进来）才回首页 ——
  // 否则会退无可退，停在一个"已经登录却还停在登录页"的死角。
  goBack() {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
    if (pages && pages.length > 1) {
      router.navigateBack().catch(function () {
        router.switchTab(router.HOME_PAGE)
      })
      return
    }
    router.switchTab(router.HOME_PAGE).catch(function () {
      router.reLaunch(router.HOME_PAGE)
    })
  },

  // 协议文字：用户服务协议与隐私政策都落在同一页
  goPrivacy() {
    router.navigateTo('/pages/consent/privacy')
  }
})
