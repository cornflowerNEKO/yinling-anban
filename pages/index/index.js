// pages/index/index —— 首页 = 子女端首页（设计稿②）
// 老人端首页不在这里：role === 'elder' 时 onShow 直接 redirectTo /pages/elder/today
//（老人端四栏由 components/elder-tabbar 承担，pages/elder/today 是它的宿主页）。
// 所以本页只有子女视图（child-home.wxml）：不渲染老人视图，也没有老人端轮询。
const api = require('../../api/index')
const config = require('../../config/index')
const storage = require('../../utils/storage')
const auth = require('../../utils/auth')
const currentElder = require('../../utils/currentElder')
const router = require('../../utils/router')
const util = require('../../utils/util')
const dbVersion = require('../../utils/dbVersion')
// 「我的」tab 的未读角标（站内通知只在这里有提示，没红点就永远没人知道）
const unread = require('../../utils/unread')

const ROLE_KEY = 'role'
const USER_KEY = 'userInfo'
const WEEK_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
// 与档案/药品/用药三页同一套兜底窗口（t2 P5）：版本号没变且刚拉过就不再整页重拉
const STALE_MS = 30000

// 首屏快照（stale-while-revalidate）：见 restoreSnapshot / saveSnapshot
const SNAPSHOT_KEY = 'homeSnapshot'
const SNAPSHOT_MAX_AGE = 6 * 60 * 60 * 1000
// 只留"看得见的东西"：不存 token / 手机号 / 任何身份凭据
const SNAPSHOT_FIELDS = [
  'elders', 'currentElderId', 'currentElderName', 'today',
  'takenCount', 'totalDoseCount', 'pendingCount', 'ringStyle', 'ringText', 'progressSub',
  'lowStockText', 'lowStockVisible', 'lowStockCount',
  'weekRateText', 'weekSampleText',
  'nextVisitText', 'nextVisitSub', 'nextVisitDaysText', 'dynamicList'
]

// 问候前缀按钟点取：设计稿写的是「早上好」，夜里还说「早上好」就不成立了
function greetPrefix(hour) {
  if (hour < 11) return '早上好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

// 最近 7 天（含今天）的日期串：完成率要按天各拉一次记录，只看今天算不出来
function recentDays(now) {
  const days = []
  for (let i = 0; i < WEEK_DAYS; i += 1) {
    days.push(util.formatTime(new Date(now - i * DAY_MS), 'YYYY-MM-DD'))
  }
  return days
}

// 下次复诊 = 还没到的那几场里最早的一场（已经过去的复诊不往「下次」里摆）
function pickNextVisit(list, now) {
  const future = (list || []).filter(function (item) {
    const at = util.toDate(item.visitAt)
    return !!at && at.getTime() >= now
  })
  future.sort(function (a, b) {
    return util.toDate(a.visitAt).getTime() - util.toDate(b.visitAt).getTime()
  })
  return future[0] || null
}

// 复诊还剩几天按自然日算：今天 / 明天 / 后天 / N 天（跨天不按 24 小时切）
function visitDaysText(at, now) {
  const dayStart = function (date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  }
  const days = Math.round((dayStart(at) - dayStart(new Date(now))) / DAY_MS)
  if (days <= 0) return '今天'
  if (days === 1) return '明天'
  if (days === 2) return '后天'
  return days + '天'
}

Page({
  data: {
    role: 'child',
    // 未登录（游客态）：不代表"不能看"，而是"看得到界面、点功能时再登录"。
    // 见 onShow 的注释与 pages/index/child-home.wxml 里的 guest 分支。
    guest: false,
    loading: true,
    // 网络异常标记：失败时页面要「说实话」——不能把网络问题显示成「还没有家人档案」
    netError: false,
    elders: [],
    erased: false,
    currentElderId: '',
    currentElderName: '',
    greeting: '你好',
    // 今日用药快照：进度卡的「4 / 6」与「还有几次待确认」都由它算出来
    today: { date: '', list: [] },
    takenCount: 0,
    totalDoseCount: 0,
    pendingCount: 0,
    // 进度环（设计稿：按完成比例画的弧，t3 F7）
    ringStyle: '',
    ringText: '0/0',
    progressSub: '',
    lowStockText: '',
    lowStockVisible: false,
    lowStockCount: 0,
    weekRateText: '暂无数据',
    weekSampleText: '',
    nextVisitText: '未登记',
    nextVisitSub: '',
    nextVisitDaysText: '',
    dynamicList: []
  },

  onLoad() {
    this.syncRole()
  },

  onShow() {
    // 身份切换的入口在「我的」页：切完回首页只会触发 onShow（onLoad 不再跑），
    // 角色必须每次进页面都重读一次，否则切到老人端后首页还停在子女视图。
    this.syncRole()
    // 未登录**不再跳登录页**（2026-10-20 审核驳回整改，见 app.js onLaunch 的说明）。
    // 现在首页对游客照常渲染：问候语 + 功能预览 + 一个用户自己点的「微信一键登录」。
    // 三条底线没变：
    //   · 未登录**不发任何业务请求**（t2 P10，下面那行 return）；
    //   · 未登录**不静默登录**（不自动调 wx.login）—— 收集 openid 要有用户同意的那一下；
    //   · 未登录**不做老人端跳转**：设备上残留的 role=elder 是上一次登录留下的，
    //     游客态一律按子女端首页渲染，否则会被 redirect 到需要身份的页面。
    // 这段必须放在 role 判断**之前**（顺序反了就会重定向出去）。
    if (!auth.isLogged()) {
      this.setData({ guest: true, role: 'child', loading: false, netError: false })
      return
    }
    if (this.data.guest) this.setData({ guest: false })
    if (this.data.role === 'elder') {
      // 防循环（t2 P4）：老人端的「返回/首页」都会兜底回到本页，本页若又无条件
      // redirectTo 一次，老人就永远在原地打转。当前页已经是老人端时不再重定向。
      const pages = getCurrentPages()
      const top = pages && pages.length ? pages[pages.length - 1] : null
      const route = (top && top.route) || ''
      if (route.indexOf('pages/elder/') === 0) return
      // 老人端首页现在由 pages/elder/today 承担（带 elder-tabbar 四栏），首页不再渲染老人视图；
      // elderId 一并带过去，首屏就不会退回列表第一条（t1 F1 / t2 P3）
      const id = currentElder.get()
      wx.redirectTo({ url: '/pages/elder/today' + (id ? '?elderId=' + encodeURIComponent(id) : '') })
      return
    }
    // 冷启动的第一屏：先把上次画的快照摆上去，避免空白等（见 restoreSnapshot 的三条边界）
    const restored = this.restoreSnapshot()
    // 常驻 tab 页的刷新窗口（t2 P5）：数据版本没变且刚拉过就复用，不再整页重拉。
    // 版本号会在老人确认/子女改计划/建档时 bump（utils/dbVersion），所以不会停在旧数据上。
    const fresh = this._seenVersion === dbVersion.get() && Date.now() - (this._loadedAt || 0) < STALE_MS
    // 角标必须在早退**之前**刷（2026-11-03 修）：通知页不是 tabBar 页，
    // wx.setTabBarBadge 在那里必定失败（fail 被吞掉），所以"读完通知"只能靠回到 tab 页时刷新。
    // 旧写法先 return 再刷新 → 30 秒窗口内回首页不刷，"我的"上的未读数一直挂着。
    unread.refreshBadge()
    // 刚从快照恢复时**必须**继续刷新（2026-11-03）：快照只是"先把上次的画面摆上去"，
    // 不是最终数据（同一账号同一天内最多可存 6 小时）。旧写法让快照恢复后也走 fresh 早退，
    // 页面就永远停在那份旧数字上 —— 之前 snapshotUid 恒为空、快照从没生效，这个洞才没暴露。
    if (!restored && fresh && this.data.elders.length) return
    // 快照已经上屏时走静默刷新：内容留在眼前，数据在后台换掉，不闪骨架
    this.reload(restored)
  },

  // 角色读自缓存（「我的」页切换时写入）；返回是否发生了变化
  syncRole() {
    const role = storage.get(ROLE_KEY, 'child') === 'elder' ? 'elder' : 'child'
    if (role === this.data.role) return false
    this.setData({ role: role })
    return true
  },

  onPullDownRefresh() {
    // 游客态下拉：不发请求（没 token 只会换来 401），下拉只负责收回去。
    // 这是最容易漏的一条——onShow 挡住了，下拉手势却还能把请求打出去。
    if (this.data.guest || !auth.isLogged()) {
      wx.stopPullDownRefresh()
      return
    }
    this.reload().then(
      function () { wx.stopPullDownRefresh() },
      function () { wx.stopPullDownRefresh() }
    )
  },

  // 网络横幅上的「再试一次」：重跑一次刷新，成功后横幅自动收掉（netError 在 state 里）
  onRetryNet() {
    if (this.data.guest || !auth.isLogged()) return Promise.resolve()
    return this.reload()
  },

  // 问候语：设计稿是「早上好，{称呼}」；没有昵称时不硬拼一个空称呼，退回「你好」
  greetingText() {
    const userInfo = storage.get(USER_KEY, null)
    const nickName = userInfo && userInfo.nickName ? String(userInfo.nickName).trim() : ''
    return nickName ? greetPrefix(new Date().getHours()) + '，' + nickName : '你好'
  },

  // ---------- 首屏快照（stale-while-revalidate） ----------
  // 首页是启动后的第一屏：冷启动 + 弱网时会出现 1~2 秒纯空白（Loading 态没有任何内容）。
  // 这里把上一次成功渲染的首页原样存在本地，下次先画出来、再静默刷新。
  // 三条边界，宁可不用快照也不用错数据：
  //   ① 只在「同一天」内复用 —— 跨天后今日用药、漏服、进度全都会变，旧数字会害人；
  //   ② 只认当前账号 —— uid 不一致直接丢弃（换号登录不会看到别人家的档案）；
  //   ③ 只存展示字段，6 小时过期，token / 手机号一律不进快照。
  snapshotUid() {
    // 账号指纹改用 token 的短哈希（2026-11-03 修）。
    // 旧写法读 userInfo.id / openId / uid —— 而登录返回的 userInfo 只有
    // nickName / avatarUrl / gender 三个字段，于是这里恒为空、saveSnapshot 直接 return，
    // 首屏快照机制**从来没生效过**（冷启动依旧空白）。
    // 不把 token 原样写进快照（它本身是凭据），只存一个不可逆的短指纹当"同一账号"的判据；
    // 换号登录指纹不同 → 不会看到别人家的数字。
    const token = storage.get(config.tokenKey || 'token', '')
    if (!token) return ''
    const s = String(token)
    let h = 5381
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
    return 't' + h.toString(36)
  },

  // 返回 true 表示"已经把快照画上屏了"，调用方据此决定要不要静默刷新（不亮骨架）
  restoreSnapshot() {
    if (this.data.elders.length) return false
    const snap = storage.get(SNAPSHOT_KEY, null)
    if (!snap || !snap.data || !snap.day) return false
    const uid = this.snapshotUid()
    const fresh = snap.at && Date.now() - snap.at <= SNAPSHOT_MAX_AGE
    // 还要认「是哪位家人」（2026-11-03 修）：快照存的是某一位家人的今日用药/完成率，
    // 期间在「我的」或首页切换了家人时，恢复出来的就是别人家的数字 —— 弱网下还会一直挂着。
    const sameElder = String(snap.elderId || '') === String(currentElder.get() || '')
    if (!uid || snap.uid !== uid || !fresh || !sameElder ||
        snap.day !== util.formatTime(new Date(), 'YYYY-MM-DD')) {
      storage.remove(SNAPSHOT_KEY)
      return false
    }
    // greeting 不进快照：它跟钟点走，早上存的"早上好"不能留到晚上
    this.setData(Object.assign({}, snap.data, {
      loading: false,
      netError: false,
      greeting: this.greetingText()
    }))
    this._fromSnapshot = true
    return true
  },

  saveSnapshot(view) {
    if (!view || !view.elders || !view.elders.length) return
    const day = (view.today && view.today.date) || ''
    if (!day) return
    const uid = this.snapshotUid()
    if (!uid) return
    const data = {}
    SNAPSHOT_FIELDS.forEach(function (key) {
      data[key] = view[key]
    })
    storage.set(SNAPSHOT_KEY, {
      uid: uid,
      // 记录这份快照属于哪位家人：切换家人后不能再拿它上屏（见 restoreSnapshot）
      elderId: currentElder.get() || '',
      day: day,
      at: Date.now(),
      data: data
    })
  },

  // 空档案时要把上一份档案的数字一并清掉，否则换档案后会留下别人家的完成率/库存
  emptyDetail() {
    return {
      today: { date: '', list: [] },
      takenCount: 0,
      totalDoseCount: 0,
      pendingCount: 0,
      ringStyle: '',
      ringText: '0/0',
      progressSub: '',
      lowStockText: '',
      lowStockVisible: false,
      lowStockCount: 0,
      weekRateText: '暂无数据',
      weekSampleText: '',
      nextVisitText: '未登记',
      nextVisitSub: '',
      nextVisitDaysText: '',
      dynamicList: []
    }
  },

  reload(silent) {
    // 未登录一律不发请求（2026-10-20 真机 401 修复）：守卫下沉到数据入口，
    // onShow / 下拉刷新 / 重试按钮 三条路都从这里过，堵一处就够。
    if (!auth.isLogged()) {
      this.setData({ guest: true, loading: false })
      return Promise.resolve()
    }
    // 竞态守卫：onShow / 下拉刷新 / 切换档案可能连续触发，
    // 旧请求若晚于新请求返回会覆盖新数据，这里只认最后一次发起的结果。
    const seq = (this.reloadSeq = (this.reloadSeq || 0) + 1)
    // 刚点过的那位家人 > 页面当前值 > 全局「当前家人」：
    // 后两者保证从别的页面切回来时不会退回列表第一条（t2 P2）
    const wanted = this.pendingElderId || this.data.currentElderId || currentElder.get()
    if (!silent) this.setData({ loading: true })
    return api.elder.list()
      .then((res) => {
        if (seq !== this.reloadSeq) return
        const elders = ((res && res.list) || []).map(function (elder) {
          // 头像用档案里真实称呼的第一个字（设计稿是圆形头像 + 下方称呼，t3 F10）。
          // 不许按性别编 emoji，那属于编造档案里没有的数据。
          return Object.assign({}, elder, {
            avatarText: String(elder.name || '').trim().slice(0, 1) || '家'
          })
        })
        if (!elders.length) {
          currentElder.clear()
          // 档案没了（删除/换账号）：快照必须一起作废，否则下次冷启动会闪出一份已经不存在的档案
          storage.remove(SNAPSHOT_KEY)
          // erased：本次会话内刚做过一键删除，空状态要换成「档案已被家人删除」（F-F08）
          this.setData(Object.assign(this.emptyDetail(), {
            elders: [],
            loading: false,
            netError: false,
            erased: !!(res && res.erased),
            currentElderId: '',
            currentElderName: '',
            greeting: this.greetingText()
          }))
          return
        }
        const elder = elders.filter((item) => item.id === wanted)[0] || elders[0]
        return this.loadElder(elder.id, elder.name || '家人').then((detail) => {
          if (seq !== this.reloadSeq) return
          this.pendingElderId = ''
          // 「当前家人」的唯一写入口（t1 F1 / t2 P2）：档案/药品/用药/老人端四页都读它
          currentElder.set(elder.id)
          const view = Object.assign({
            elders: elders,
            loading: false,
            netError: false,
            erased: !!(res && res.erased),
            currentElderId: elder.id,
            currentElderName: elder.name || '家人',
            greeting: this.greetingText()
          }, detail)
          this.setData(view)
          // 与 setData 同源写快照：下次冷启动第一屏直接有内容（见 restoreSnapshot）
          this.saveSnapshot(view)
          this._seenVersion = dbVersion.get()
          this._loadedAt = Date.now()
        })
      })
      .catch(() => {
        if (seq !== this.reloadSeq) return
        // 网络失败 ≠ 没有档案。保留上次的数据（有就继续用），只亮出「网络不太好」+ 重试
        // 刚切换家人失败要把"当前家人"回滚（2026-11-02）：否则 storage 已是 B、页面还显示 A，
        // 再点 A 会被"已是当前"提前 return，用户切不回去。
        if (this.pendingElderId && this._prevElderId && this.pendingElderId !== this._prevElderId) {
          currentElder.set(this._prevElderId)
          this.setData({ currentElderId: this._prevElderId })
        }
        this.pendingElderId = ''
        this.setData({ loading: false, netError: true })
      })
  },

  // 一位家人的全部首页数据：今日用药 + 库存告警 + 复诊 + 最近 7 天记录
  loadElder(elderId, elderName) {
    const now = Date.now()
    const days = recentDays(now)
    const daySet = {}
    days.forEach(function (day) { daySet[day] = true })
    return Promise.all([
      api.plan.today(elderId),
      api.inventory.lowStock(elderId),
      api.visit.list(elderId),
      // 完成率只跟「最近 7 天」有关：record.list 的 date 可选（不传 = 该老人全部记录），
      // 一次拿全再在本地按天过滤，口径不变而请求数从 7 降到 1（t2 P5）
      api.record.list(elderId)
    ]).then((res) => {
      const today = res[0] || {}
      const stockList = (res[1] && res[1].list) || []
      const visitList = (res[2] && res[2].list) || []
      const weekRecords = ((res[3] && res[3].list) || []).filter(function (record) {
        const day = String(record.scheduledAt || record.date || '').slice(0, 10)
        return !!daySet[day]
      })

      const items = ((today && today.list) || []).map(function (item) {
        item.key = item.planId + '_' + item.time
        // dose 可能已自带单位（'1片' + '片'），直接拼接会显示「1片片」
        item.doseText = util.joinDose(item.dose, item.unit)
        return item
      })
      // 统一口径（t1 F4）：未落定 = 待吃 | 已推迟 | 漏服，漏服另计。
      // 与老人端 today.js、子女端 plan.js 共用 config.countOpen，
      // 免得同一份数据在两页给出相反结论（首页「还有 1 次待确认」 vs 用药页「都确认完了」）。
      const stats = config.countOpen(items)
      const openList = items.filter(function (item) {
        const status = item.status || 'pending'
        return status === 'pending' || status === 'snoozed' || status === 'missed'
      })
      openList.sort(function (a, b) {
        return a.time < b.time ? -1 : 1
      })
      const takenCount = stats.taken
      const totalDoseCount = stats.total
      const pendingCount = stats.open
      let progressSub = ''
      if (!totalDoseCount) progressSub = '今天没有排药'
      else if (!pendingCount) progressSub = '今天的用药都记下了'
      else if (stats.missed) progressSub = '还有 ' + pendingCount + ' 次没落定 · ' + stats.missed + ' 次已漏服'
      else progressSub = (openList[0] ? openList[0].time + ' ' : '') + '还有 ' + pendingCount + ' 次待确认'
      // 进度环按完成比例画弧（设计稿是 stroke-dashoffset 的弧，这里用 conic-gradient，
      // 与老人端 today.js 同一套口径，t3 F7）
      const deg = totalDoseCount ? Math.round((takenCount / totalDoseCount) * 360) : 0
      const ringStyle = 'background-image: conic-gradient(#1E7A5F 0deg, #1E7A5F ' + deg
        + 'deg, #8FD8C0 ' + deg + 'deg, #8FD8C0 360deg)'

      // 低库存 / 临期告警：只报真实存在的条目，缺药数同时也是「药品管理」宫格的角标。
      // 药品已删、库存还在的孤儿行要排除（2026-11-04 白盒复核抓出 D5）：
      // 否则首页会念出「未知药品仅剩 1 片」——用户翻遍药箱都找不到这味药。
      const realStock = stockList.filter(function (item) {
        return item && !item.orphaned
      })
      const lowItems = realStock.filter(function (item) {
        return item.low
      })
      const expiringItems = realStock.filter(function (item) {
        return item.expiring
      })
      let lowStockText = ''
      if (lowItems.length) {
        const first = lowItems[0]
        lowStockText = first.medicineName + '仅剩 ' + first.stock + (first.unit ? ' ' + first.unit : '') +
          (lowItems.length > 1 ? ' 等 ' + lowItems.length + ' 种药品' : '') + '，建议及时补货'
      } else if (expiringItems.length) {
        lowStockText = expiringItems[0].medicineName +
          (expiringItems.length > 1 ? ' 等 ' + expiringItems.length + ' 种药品' : '') + '临近有效期，建议及时处理'
      }

      // 本周完成率 = 最近 7 天真实记录里 taken 的占比；一条记录都没有时如实说「暂无数据」
      const takenRecords = weekRecords.filter(function (record) {
        return record.action === 'taken'
      }).length
      const weekRateText = weekRecords.length
        ? Math.round((takenRecords / weekRecords.length) * 100) + '%'
        : '暂无数据'
      const weekSampleText = weekRecords.length
        ? '最近 7 天已确认 ' + takenRecords + '/' + weekRecords.length + ' 次'
        : '最近 7 天还没有确认记录'

      const visit = pickNextVisit(visitList, now)
      const visitAt = visit ? util.toDate(visit.visitAt) : null
      const visitSub = visit
        ? ([visit.title || visit.visitType, visit.hospital].filter(Boolean).join(' · ') || '已登记')
        : '可在健康档案中登记'

      // 家里动态 = 今天已确认（taken）的服药记录，按发生时间先后排
      const dynamicList = items.filter(function (item) {
        return item.status === 'taken'
      }).sort(function (a, b) {
        return (a.confirmedAt || 0) - (b.confirmedAt || 0)
      }).map(function (item) {
        const at = item.confirmedAt ? util.toDate(item.confirmedAt) : null
        return {
          id: item.key,
          text: (at ? util.formatTime(at, 'HH:mm') : item.time) + ' ' + elderName + '已服用「' +
            item.medicineName + (item.doseText ? ' ' + item.doseText : '') + '」'
        }
      })

      return {
        today: { date: (today && today.date) || '', list: items },
        takenCount: takenCount,
        totalDoseCount: totalDoseCount,
        pendingCount: pendingCount,
        ringStyle: ringStyle,
        ringText: takenCount + '/' + totalDoseCount,
        progressSub: progressSub,
        lowStockText: lowStockText,
        lowStockVisible: !!lowStockText,
        lowStockCount: lowItems.length,
        weekRateText: weekRateText,
        weekSampleText: weekSampleText,
        nextVisitText: visitAt ? (visitAt.getMonth() + 1) + '月' + visitAt.getDate() + '日' : '未登记',
        nextVisitSub: visitSub,
        nextVisitDaysText: visitAt ? visitDaysText(visitAt, now) : '',
        dynamicList: dynamicList
      }
    })
  },

  // ---------- 首页上的入口 ----------
  // 未登录时任何"要数据才成立"的入口都先引导登录：这是用户**自己点**的，
  // 不是一进来就弹的墙（审核口径）。登录页用 navigateTo，可返回。
  goLogin() {
    router.navigateTo('/pages/consent/login')
  },

  // 换一位家人：选中态在数据回来时一起落地（见 reload 的 pendingElderId）。
  // 「当前家人」立刻落库（不等响应）：档案/药品/用药三页 onShow 读的就是它（t2 P2）
  onSelectElder(e) {
    const id = e.currentTarget.dataset.id
    if (!id || id === this.data.currentElderId) return
    this.pendingElderId = id
    this._prevElderId = this.data.currentElderId || currentElder.get()
    currentElder.set(id)
    this.reload()
  },

  // 端切换胶囊 = 一键切到老人端（设计稿②顶部 ⇄ + 登录页「一键切换」文案，t3 F11）：
  // 之前只是 navigateTo「我的」页，还要再点一次才算切换，切完也不回首页。
  onSwitchToElder() {
    if (this.data.guest) { this.goLogin(); return }
    storage.set(ROLE_KEY, 'elder')
    const id = this.data.currentElderId || currentElder.get()
    wx.reLaunch({ url: '/pages/elder/today' + (id ? '?elderId=' + encodeURIComponent(id) : '') })
  },

  goAdd() {
    if (this.data.guest) { this.goLogin(); return }
    router.navigateTo('/pages/family/bind')
  },

  // 档案 / 药品 / 用药 都是 tabBar 页，必须 switchTab（navigateTo 跳不过去）
  goProfile() {
    if (this.data.guest) { this.goLogin(); return }
    router.switchTab('/pages/family/profile')
  },

  goMedicine() {
    if (this.data.guest) { this.goLogin(); return }
    router.switchTab('/pages/family/medicine')
  },

  goPlan() {
    if (this.data.guest) { this.goLogin(); return }
    router.switchTab('/pages/family/plan')
  },

  // 游客态卡片上的「先看看能做什么」：品牌页是纯静态介绍，不需要登录
  goBrand() {
    router.navigateTo('/pages/consent/brand')
  },

  // 「我的」已成为 tabBar 第 5 栏（2026-10-18）：跳它必须走 switchTab，
  // 首页不再提供入口，这里也就不再保留 goMine —— 留一个 navigateTo 的旧实现，
  // 将来有人复用就会踩「can not navigateTo a tabbar page」。
})
