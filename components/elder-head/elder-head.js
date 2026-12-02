// components/elder-head —— 老人端页头（设计《完整原型》第 162-166 行，四屏共用）
//
// 设计稿的老人端页头有两件东西：「银龄安伴」应用名 + 「👵 老人端 ⇄」端切换胶囊。
// 前者挂在原生导航栏标题上（各页 json 的 navigationBarTitleText，见 t3 F26），
// 后者此前四页一个都没有：切到老人端之后没有任何出口回到子女端（t2 P4 / t3 F1），
// 「我的」页被 redirectTo 挤出栈后更是彻底回不去。
//
// 这里给出四页共用的同一个入口：点一下 = 切回子女端（写 role=child 后 switchTab 回首页——
// 首页是 tabBar 页，switchTab 顺带清掉老人端页面栈），与设计稿的「⇄」语义一致。
// 热区 ≥88rpx，白字压 --gradient-primary（5.24:1 / 6.62:1 ✓）。
const storage = require('../../utils/storage')
const router = require('../../utils/router')

Component({
  options: {
    addGlobalClass: true
  },

  methods: {
    onSwitchToChild() {
      storage.set('role', 'child')
      router.switchTab('/pages/index/index')
    }
  }
})
