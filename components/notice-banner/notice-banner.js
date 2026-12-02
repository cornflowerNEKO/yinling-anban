// 通知能力受限横幅：content 展示文案，level 控制配色，closable 控制关闭入口
// actionText 可选：给了就出现一个动作按钮（如「再试一次」），点击抛 action 事件
Component({
  properties: {
    content: {
      type: String,
      value: ''
    },
    level: {
      type: String,
      value: 'info' // info | warn | danger
    },
    closable: {
      type: Boolean,
      value: false
    },
    actionText: {
      type: String,
      value: ''
    }
  },

  methods: {
    onClose() {
      this.triggerEvent('close')
    },
    onAction() {
      this.triggerEvent('action')
    }
  }
})
