// pages/family/notify —— 通知设置：今日剩余额度、关键药即时通知开关（每日≤3 条）、最近通知
const api = require('../../api/index')
const currentElder = require('../../utils/currentElder')
const util = require('../../utils/util')
const track = require('../../utils/track')
const subscribe = require('../../utils/subscribe')
const unread = require('../../utils/unread')
const router = require('../../utils/router')

const TYPE_TEXT = {
  missed: '漏服',
  low_stock: '库存',
  visit_soon: '复诊',
  remind_me: '提醒'
}

Page({
  data: {
    loading: true,
    // 读不到 ≠ 没有通知（t1 F10）
    netError: false,
    elderId: '',
    elderName: '',
    quota: null,
    settings: { keyMedInstant: true, keyMedDailyLimit: 3 },
    notifies: [],
    // 从「消息通知（N 条未读）」进来时，高亮第一条未读（2026-10-31 用户：红点要具体到条目）
    focusId: '',
    saving: false,
    bannerVisible: true,
    smsText: '',
    // 微信订阅消息（真实推送通道）的状态：这块以前**整页没有入口** ——
    // 横幅上写着"同时通过微信订阅消息发送到家人微信"，用户却找不到任何地方能开，
    // 只能碰运气在"新建用药计划"时被顺带问一次（用户反馈"授权没成功"多半卡在这）。
    wxSub: null,
    wxSubText: '',
    subBusy: false
  },

  onLoad(options) {
    this.setData({ elderId: (options && options.elderId) || '' })
    // focus=unread：进来就定位到第一条未读（由「我的 → 消息通知」带过来）
    this.focusUnread = !!(options && options.focus === 'unread')
    // 预热订阅模板：点「开启微信提醒」时必须**同步**弹窗（微信只认点击手势），
    // 提前把模板列表取回来，点击时就不用再夹一次网络请求了。
    subscribe.prefetch()
  },

  // 定位第一条未读：滚到它 + 高亮 2.6 秒，让用户知道"红点就是这一条"
  focusFirstUnread(list) {
    if (!this.focusUnread) return
    this.focusUnread = false
    const first = (list || []).filter(function (n) { return !n.read })[0]
    if (!first) return
    this.setData({ focusId: first.id })
    const id = first.id
    setTimeout(() => {
      if (typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') return
      const q = wx.createSelectorQuery().in(this)
      q.select('#notify-' + id).boundingClientRect()
      q.selectViewport().scrollOffset()
      q.exec(function (res) {
        if (!res || !res[0] || !res[1]) return
        const top = res[0].top + res[1].scrollTop - 120
        wx.pageScrollTo({ scrollTop: top > 0 ? top : 0, duration: 200 })
      })
    }, 320)
    setTimeout(() => {
      if (this.data) this.setData({ focusId: '' })
    }, 2600)
  },

  // 横幅上的「再试一次」
  onRetryNet() {
    return this.load()
  },

  onShow() {
    // 已有内容时静默刷新：从别页返回若先白一下，观感就是「跳转卡」
    this.load(true)
  },

  load(silent) {
    // 竞态守卫：多次 onShow 叠加时，只采用最后一次发起的响应
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1)
    if (!silent || !this.data.elderName) this.setData({ loading: true })

    // elderId 已知（从档案页进来）→ 五个请求一次并发。
    // 原来是「先取档案、拿到 id 再取四份数据」的两段串行，白等一个来回。
    if (this.data.elderId) {
      return Promise.all([
        api.elder.get(this.data.elderId),
        api.notify.quota(),
        api.notify.settings(this.data.elderId),
        api.notify.list({ elderId: this.data.elderId }),
        api.consent.state()
      ]).then(
        (results) => {
          if (seq !== this.loadSeq) return
          this.applyData(results[0], results[1], results[2], results[3], results[4])
        },
        () => {
          // 读不到 ≠ 没有通知：失败必须说出来并给重试（t1 F10），
          // 否则页面渲染「暂无通知」，额度卡与设置卡整块消失，用户以为数据没了
          if (seq === this.loadSeq) this.setData({ loading: false, netError: true })
        }
      )
    }

    // 没有 elderId（直接进本页）：取「当前家人」，再并发取四份数据。
    // ⚠️ 2026-10-26 修：原先取的是 list[0]（最早/最新建的那份档案），
    // 多家庭/多老人时会出现「通知设置页显示的是另一位家人的额度与通知」——
    // 用户按这份设置去调关键药提醒，调的根本不是他想调的那位。
    // 全局唯一的"当前家人"来源是 utils/currentElder（首页切换写它）。
    const elderP = api.elder.list().then((res) => {
      const list = (res && res.list) || []
      return currentElder.pick(list)
    })
    return elderP
      .then((elder) => {
        if (seq !== this.loadSeq) return
        if (!elder) {
          this.setData({ loading: false, elderName: '' })
          return
        }
        const id = elder.id
        return Promise.all([
          api.notify.quota(),
          api.notify.settings(id),
          api.notify.list({ elderId: id }),
          api.consent.state()
        ]).then((results) => {
          if (seq !== this.loadSeq) return
          this.applyData(elder, results[0], results[1], results[2], results[3])
        })
      })
      .catch(() => {
        if (seq !== this.loadSeq) return
        this.setData({ loading: false, netError: true })
      })
  },

  applyData(elder, quotaRes, settingsRes, notifyRes, consentRes) {
    const id = elder.id
    const quota = quotaRes || null
    if (quota) {
      quota.percent = quota.total > 0 ? Math.round(quota.remaining * 100 / quota.total) : 0
    }
    const notifies = ((notifyRes && notifyRes.list) || []).map(function (item) {
      item.timeText = util.formatTime(item.createdAt, 'MM-DD HH:mm')
      item.typeText = TYPE_TEXT[item.type] || item.type
      return item
    })
    // 手机号 / 短信通道授权状态（F-F02）：任一撤回则短信兜底不可用
    const consentItems = (consentRes && consentRes.items) || []
    const pick = function (key) {
      return consentItems.filter(function (i) {
        return i.key === key
      })[0]
    }
    const smsOk = !!(pick('sms') && pick('sms').granted) && !!(pick('mobile') && pick('mobile').granted)
    this.setData({
      loading: false,
      netError: false,
      elderId: id,
      elderName: elder.name || '',
      quota: quota,
      settings: settingsRes || { keyMedInstant: true, keyMedDailyLimit: 3 },
      notifies: notifies,
      smsText: smsOk ? '可用' : '不可用（手机号或短信通道授权已撤回）'
    })
    this.focusFirstUnread(notifies)
    // 角标同步（未读数为 0 时会移除）：读完 / 新通知后都从这里走
    unread.refreshBadge()
    // 订阅状态单独取、单独失败：它是"另一条通道"的信息，
    // 不该因为它读不到就把整页（额度/设置/通知列表）一起打成 netError。
    this.loadSubState()
  },

  // 微信订阅消息状态：{ configured, hasOpenid, templates: [{ key, configured, remaining }] }
  // 一次订阅只能发一条，所以「还剩几次」比「开没开」更贴近用户的实际感受。
  loadSubState() {
    return api.notify.subscribeState().then(
      (state) => {
        if (!this.data) return
        const templates = (state && state.templates) || []
        const configured = templates.filter(function (t) { return t.configured })
        const remaining = configured.reduce(function (sum, t) {
          return sum + (Number(t.remaining) || 0)
        }, 0)
        let text = ''
        // 用户视角：只说"现在能不能用"，不提模板/服务端这些开发词
        if (!configured.length) text = '微信提醒暂未开通（不影响站内提醒）'
        else if (state && state.hasOpenid === false) text = '这台设备还没微信登录，暂时推不到微信'
        else if (remaining > 0) text = '已开启（还可提醒 ' + remaining + ' 次）'
        else text = '未开启'
        this.setData({ wxSub: state || null, wxSubText: text })
      },
      // 读不到就保持"未知"，但不当成错误横幅：不影响站内提醒
      function () {}
    )
  },

  // 「开启微信提醒」：必须在用户主动点击的时机请求（微信规定，且一次性额度只能这样拿）。
  // 结果一律照实说 —— 成功 / 被拒 / 模板没配，文案由 utils/subscribe 统一给。
  onSubscribe() {
    if (this.data.subBusy) return
    this.setData({ subBusy: true })
    subscribe.request().then((r) => {
      if (!this.data) return
      this.setData({ subBusy: false })
      wx.showToast({
        title: String((r && r.message) || '没开启微信提醒').slice(0, 30),
        icon: 'none',
        duration: 2500
      })
      this.loadSubState()
    })
  },

  onToggleKeyMed(e) {
    if (this.data.saving) return
    const value = !!e.detail.value
    const elderId = this.data.elderId
    this.setData({ saving: true })
    api.notify.updateSettings({ elderId: elderId, keyMedInstant: value })
      .then((settings) => {
        this.setData({ settings: settings, saving: false })
        wx.showToast({ title: value ? '已开启关键药即时通知' : '已关闭关键药即时通知', icon: 'none' })
      })
      .catch(() => {
        this.setData({ 'settings.keyMedInstant': !value, saving: false })
        wx.showToast({ title: '设置失败，请稍后再试', icon: 'none' })
      })
  },

  onReadAll() {
    const ids = this.data.notifies.filter(function (item) { return !item.read }).map(function (item) { return item.id })
    if (!ids.length) {
      wx.showToast({ title: '没有未读通知', icon: 'none' })
      return
    }
    api.notify.read(ids)
      .then(() => {
        const list = this.data.notifies.map(function (item) {
          item.read = true
          return item
        })
        this.setData({ notifies: list })
        // 全部已读：角标立刻消失（不等人回首页再刷）
        unread.removeBadge()
      })
      .catch(() => {
        wx.showToast({ title: '操作失败，请稍后再试', icon: 'none' })
      })
  },

  // 单条通知：点一下即标为已读（用户反馈 3）
  // 可跳转的通知类型 → 去向（2026-10-27）：
  // 以前点通知只会"标为已读"——「库存不足」「复诊临近」点进去只能干看着，
  // 通知的价值应该是"带你去处理"。
  targetOf(type) {
    if (type === 'low_stock') return '/pages/family/inventory'
    if (type === 'visit_soon') return '/pages/family/profile'
    if (type === 'missed' || type === 'remind_me') return '/pages/family/plan'
    return ''
  },

  // 整行点击：先标已读（复用既有逻辑：含失败回滚），再带到该处理的地方
  onTapNotify(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || ''
    if (!id) return
    const row = this.data.notifies.filter(function (n) { return n.id === id })[0]
    if (!row) return
    if (!row.read) this.onToggleRead(e)
    const target = this.targetOf(row.type)
    if (!target) return
    router.navigateTo(target, { elderId: this.data.elderId, from: 'notify' })
  },

  onToggleRead(e) {
    const id = e.currentTarget.dataset.id
    const item = this.data.notifies.filter(function (n) {
      return n.id === id
    })[0]
    if (!item || item.read) return
    api.notify.read([id]).then(
      () => {
        const list = this.data.notifies.map(function (n) {
          return n.id === id ? Object.assign({}, n, { read: true }) : n
        })
        this.setData({ notifies: list })
        // 单条已读也要重算角标：否则「我的」上还挂着旧未读数（2026-11-02）
        unread.refreshBadge()
        wx.showToast({ title: '已标为已读', icon: 'none', duration: 1200 })
      },
      function () {}
    )
  },

  // 「这条通知有没有用」：F-F05「子女通知有效率」的标记入口（分子 = 有用条数）。
  // 用 catchtap 绑在行内，避免冒泡触发整行的「标为已读」。
  onMark(e) {
    const ds = e.currentTarget.dataset
    const id = ds.id
    const handled = ds.handled === 'useless' ? 'useless' : 'useful'
    const item = this.data.notifies.filter(function (n) {
      return n.id === id
    })[0]
    if (!item || item.handled === handled) return
    api.notify.handle({ id: id, handled: handled }).then(
      () => {
        const list = this.data.notifies.map(function (n) {
          return n.id === id ? Object.assign({}, n, { handled: handled }) : n
        })
        this.setData({ notifies: list })
        // F-F05 埋点：只上报处置枚举与通知类型（短标量），不带通知正文
        track.track('notice_handled', { handled: handled, noticeType: item.type })
        wx.showToast({
          title: handled === 'useful' ? '已记为有用' : '已记为没用',
          icon: 'none',
          duration: 1200
        })
      },
      function () {}
    )
  },

  onBannerClose() {
    this.setData({ bannerVisible: false })
  }
})
