// components/elder-tabbar —— 老人端底部四栏（用药 / 识别 / 语音 / 我的）
// 2026-10-20：**SOS 已下线**。原因不是"不好看"，而是它当时只有 setTimeout 假动画：
// 页面写着「正在拨打 120」却一个电话都没拨出去 —— 老人很可能放下手机等救援，
// 这是真实世界的人身风险，也比任何审核问题都严重。与其留一个假的救命按钮，
// 不如干干净净拿掉；将来要做，必须能真拨号（wx.makePhoneCall）再上。
// 现在三页（today/photo/ask）共用这一条底栏，导航形状保持一致。
// 互跳用 redirectTo：老人连点也不会攒出一串返回记录，返回键永远只回「上一件正事」。
//
// elderId 跟着一起传（t1 F1 / t2 P3）：此前四个 url 都不带参，目标页只能回落到写死的演示档案。
// id 取 utils/currentElder（首页切换/建档成功时写入的唯一来源），读不到就不带参，
// 由目标页自己按「当前家人 → 档案第一条 → 如实说还没建档」的顺序解析。
const currentElder = require('../../utils/currentElder')

const TABS = [
  { key: 'today', icon: '💊', text: '用药', url: '/pages/elder/today' },
  { key: 'photo', icon: '📷', text: '识别', url: '/pages/elder/photo' },
  { key: 'ask', icon: '🎤', text: '语音', url: '/pages/elder/ask' },
  // 2026-10-31：老人端也要能看「我在谁家、家人的电话、隐私与授权」
  { key: 'mine', icon: '👤', text: '我的', url: '/pages/elder/mine' }
]

function withElder(url) {
  const id = currentElder.get()
  return id ? url + '?elderId=' + encodeURIComponent(id) : url
}

Component({
  options: {
    addGlobalClass: true
  },

  properties: {
    // 当前页对应的栏位 key：today | photo | ask
    active: {
      type: String,
      value: 'today'
    }
  },

  data: {
    tabs: TABS
  },

  methods: {
    onTap(e) {
      const key = e.currentTarget.dataset.key
      if (!key || key === this.data.active) return
      const tab = TABS.filter(function (item) {
        return item.key === key
      })[0]
      if (!tab) return
      const url = withElder(tab.url)
      wx.redirectTo({
        url: url,
        fail() {
          // 页面栈异常（如直接从分享链接进入）时退回重启式跳转，别把老人卡在死路上
          wx.reLaunch({ url: url })
        }
      })
    }
  }
})
