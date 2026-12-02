// 大按钮：disabled/loading 或 500ms 内重复点击不发 tap（防抖）
const TAP_GUARD_MS = 500

Component({
  properties: {
    text: {
      type: String,
      value: ''
    },
    type: {
      type: String,
      value: 'primary' // primary | ghost | danger
    },
    disabled: {
      type: Boolean,
      value: false
    },
    loading: {
      type: Boolean,
      value: false
    }
  },

  data: {
    lastTapAt: 0
  },

  methods: {
    onTap() {
      if (this.data.disabled || this.data.loading) return
      const now = Date.now()
      if (now - this.data.lastTapAt < TAP_GUARD_MS) return
      this.setData({ lastTapAt: now })
      this.triggerEvent('tap')
    }
  }
})
