// pages/elder/mine —— 老人端「我的」（2026-10-31）
//
// 为什么老人端也需要这一页：子女端有「我的」（账号、隐私、切换端），
// 老人端只能靠底栏三个业务页，**看不到自己在谁家、也找不到家人的电话**。
// 所以这里只放四件事，都用大字：
//   ① 我是谁（当前档案 + 关系） ② 家人电话（一键拨） ③ 隐私与授权 ④ 切换端 / 退出登录
//
// 口径与子女端一致：退出登录必须回登录页（否则屏幕上还留着登出前的档案）。
const api = require('../../api/index')
const storage = require('../../utils/storage')
const currentElder = require('../../utils/currentElder')
const router = require('../../utils/router')
const auth = require('../../utils/auth')
const tip = require('../../utils/tip')

Page({
  data: {
    loading: true,
    elder: null,
    contacts: [],
    contactLoaded: false,
    // 网络失败 ≠ 没有档案（2026-11-03）：旧写法失败后 elder 仍是 null，
    // 页面就写"还没有加入家庭""还没有家人的电话"——三句假话，
    // 把老人引去要一个根本没丢的配对码。失败要有自己的一态 + 重试入口。
    loadFailed: false,
    // 大字提示条槽位（utils/tip 统一管理）：缺了这个字段，
    // tip.show 的 setData 写了也没节点渲染 —— 用户什么都看不到。
    tip: { show: false, text: '', level: 'info' }
  },

  onLoad() {
    this._dead = false
  },

  onShow() {
    this._dead = false
    this.loadElder()
  },

  onUnload() {
    this._dead = true
    tip.clear(this)
  },

  loadElder() {
    const id = currentElder.get()
    if (!id) {
      this.setData({ loading: false, elder: null, contacts: [], contactLoaded: true })
      return
    }
    const that = this
    const seq = this._loadSeq = (this._loadSeq || 0) + 1
    api.elder.get(id).then(function (elder) {
      if (that._dead || seq !== that._loadSeq) return
      that.setData({
        loading: false,
        loadFailed: false,
        elder: elder || null,
        contacts: (elder && elder.contacts) || [],
        contactLoaded: true
      })
    }, function (err) {
      if (that._dead || seq !== that._loadSeq) return
      // 401 才是"没有身份"；其余一律按网络失败处理，给「再试一次」
      const guest = !!(err && (err.guest || err.statusCode === 401))
      that.setData({ loading: false, loadFailed: !guest, contactLoaded: true })
    })
  },

  // 网络失败时的「再试一次」：只重拉这一页，不逼老人退出重进
  onRetryLoad() {
    this.setData({ loading: true, loadFailed: false })
    this.loadElder()
  },

  // 给家人打电话：先确认号码，再拨（同「打 120」的口径，不静默拨）
  onCallContact(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {}
    const phone = String(ds.phone || '')
    const name = String(ds.name || '家人')
    if (!phone) return
    wx.showModal({
      title: '给' + name + '打电话？',
      content: '号码：' + phone,
      confirmText: '拨打',
      cancelText: '再想想',
      success(res) {
        if (res.confirm) wx.makePhoneCall({ phoneNumber: phone })
      }
    })
  },

  goPrivacy() {
    router.navigateTo('/pages/consent/privacy')
  },

  // 回到子女端：写 role 再 reLaunch 首页（与子女端「⇄」同一口径）
  onSwitchChild() {
    storage.set('role', 'child')
    wx.reLaunch({ url: '/pages/index/index' })
  },

  onLogout() {
    wx.showModal({
      title: '提示',
      content: '确定要退出登录吗？',
      success(res) {
        if (!res.confirm) return
        auth.logout()
        // 退出后必须回登录页：留在业务页会把登出前的档案留在屏幕上
        wx.reLaunch({ url: '/pages/consent/login' })
      }
    })
  },

  // 没有档案时：让老人能自己去输入配对码
  goJoin() {
    tip.show(this, '请家里人先建好档案，再给您 6 位配对码', 'info')
    router.navigateTo('/pages/mine/join')
  }
})
