// pages/mine/join —— 加入家庭（输入家人给的 6 位配对码）
//
// 为什么单独开一页（用户要求）：原来它只是「我的」页底部一个内嵌弹窗，
// 弹窗里的输入框混在页面流里，看不出"这是一个功能"。现在改成独立页面：
// 说清楚去哪儿拿号码、输 6 位、加入后能看到什么。
//
// 逻辑与后端 `POST /api/pair/join` 一致（6 位一次性、10 分钟有效、仅本人档案可直接加入）。
const api = require('../../api/index')
const router = require('../../utils/router')
const currentElder = require('../../utils/currentElder')

Page({
  data: {
    code: '',
    err: '',
    busy: false
  },

  onInput(e) {
    const v = String((e.detail && e.detail.value) || '').replace(/\D/g, '').slice(0, 6)
    this.setData({ code: v, err: '' })
  },

  onSubmit() {
    const code = String(this.data.code || '')
    if (!/^\d{6}$/.test(code)) {
      this.setData({ err: '请输入 6 位数字' })
      return
    }
    if (this.data.busy) return
    const that = this
    this.setData({ busy: true, err: '' })
    api.pair.join(code).then(
      (res) => {
        that.setData({ busy: false })
        if (res && res.alreadyOwner) {
          wx.showToast({ title: '这份档案本来就是您建的', icon: 'none' })
          return
        }
        const elder = (res && res.elder) || {}
        // 加入成功：把"当前家人"切到刚加入的这位，再回首页（否则用户看不出发生了什么）
        if (elder.id) currentElder.set(elder.id)
        wx.showToast({ title: '已加入「' + (elder.name || '家人') + '」的家庭', icon: 'none' })
        setTimeout(function () { router.reLaunch('/pages/index/index') }, 800)
      },
      (err) => {
        that.setData({ busy: false, err: (err && err.message) || '加入失败，请重试' })
      }
    )
  },

  onBack() {
    router.navigateBack()
  }
})
