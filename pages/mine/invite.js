// pages/mine/invite —— 生成邀请码（子女端给家人发一个 6 位一次性号码）
//
// 为什么单独开一页（用户要求）：原来这个能力只藏在档案页右上角的小字「邀请家人」里，
// 家人根本看不出"这里能生成邀请码"。现在「我的」页有明确入口，并且这一页把三件事说清楚：
//   · 号码是多少（大字）
//   · 还能用多久（10 分钟倒计时，到点提示重新生成）
//   · 家人该怎么用（在他自己的微信里打开小程序 →「我的 → 加入家庭」输入）
//
// 有效期 10 分钟与后端 `PAIR_TTL_MS = 10 * 60 * 1000` **同一口径**（cloud 与 mock 两层同值），
// 这里按服务端返回的 expiresIn 起倒计时，不自己写死秒数。
const api = require('../../api/index')
const router = require('../../utils/router')
const currentElder = require('../../utils/currentElder')

Page({
  data: {
    elderId: '',
    elderName: '',
    loading: true,
    noElder: false,
    busy: false,
    code: '',
    left: 0,
    clock: '',
    memberCount: 0,
    error: ''
  },

  onLoad(options) {
    // 从档案页进来会带 elderId（那一页正在看具体某位家人）；从「我的」进来用"当前家人"
    const fromQuery = (options && options.elderId) || ''
    this._fromQuery = fromQuery
    this.setData({ elderId: fromQuery || currentElder.get() || '' })
  },

  onShow() {
    // 本页有「去建档」入口：建完档案返回时，onLoad 不会重跑，
    // 而 elderId 还停在空值上 —— 页面继续显示"还没有家人档案"，配对码也生成不了
    // （2026-11-03 修）。这里补一次：没带 query 且当前没档案时，重新读"当前家人"。
    if (!this._fromQuery) {
      const cur = currentElder.get() || ''
      if (cur && cur !== this.data.elderId) this.setData({ elderId: cur, noElder: false })
    }
    this.refresh()
  },

  onUnload() {
    // 定时器必须回收：页面走了还在跑会一直 setData（同类泄漏此前踩过）
    this.stopCountdown()
  },

  refresh() {
    const id = this.data.elderId
    if (!id) {
      this.setData({ loading: false, noElder: true })
      return
    }
    this.setData({ loading: true, error: '' })
    api.elder.get(id).then(
      (elder) => {
        this.setData({
          loading: false,
          noElder: false,
          elderName: (elder && elder.name) || '',
          memberCount: (elder && Array.isArray(elder.members)) ? elder.members.length : 0
        })
      },
      () => {
        // 读不到档案：不假装能生成（生成接口也会校验归属）
        this.setData({ loading: false, error: '读不到这份档案，请返回重试' })
      }
    )
  },

  // 生成（或重新生成）一个 6 位号码
  onCreate() {
    if (!this.data.elderId || this.data.busy) return
    const that = this
    this.setData({ busy: true, error: '' })
    api.pair.create(this.data.elderId).then(
      (res) => {
        that.setData({ busy: false, code: (res && res.code) || '' })
        that.startCountdown(Number((res && res.expiresIn) || 600))
      },
      (err) => {
        that.setData({ busy: false, error: (err && err.message) || '生成失败，请重试' })
      }
    )
  },

  startCountdown(seconds) {
    this.stopCountdown()
    const total = Math.max(0, Math.floor(seconds))
    this.setData({ left: total, clock: clockOf(total) })
    if (!total) return
    const that = this
    this._timer = setInterval(function () {
      const left = Math.max(0, (that.data.left || 0) - 1)
      that.setData({ left: left, clock: clockOf(left) })
      if (!left) that.stopCountdown()
    }, 1000)
  },

  stopCountdown() {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  },

  // 去建档：**不带 id** 就是新建（pages/family/edit.js loadElder 据此给空白表单）。
  // 以前不带 id 会被编辑页当成"编辑第一位家人"，一点「保存」就把人家改名覆盖了
  //（2026-11-04 修：编辑页不再猜 id，入口带没带 id 就是唯一定心）。from=invite
  // 让保存后退回本页，好接着生成邀请码。
  goCreateElder() {
    router.navigateTo('/pages/family/edit', { type: 'elder', from: 'invite' })
  },

  onBack() {
    router.navigateBack()
  }
})

// 秒 → 分:秒（10 分钟 = 600s → 10:00）
function clockOf(sec) {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return m + ':' + (r < 10 ? '0' + r : '' + r)
}
