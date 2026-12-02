// pages/elder/today —— 今日用药：一顿一张卡 + 一对按钮（设计《完整原型》page-1）
// 老人端页面，依赖契约：api.plan.today / api.record.confirm（docs/工程/工程基线.md §2）。
//
// 【一顿一张卡 / 一对按钮】（t3 F2，captain 裁定 1）
// 设计稿（《完整原型》187-196）是「一个时段一张卡、两个药名合并在卡里、卡下一对按钮」。
// 此前实现按每味药一行、每行各自一对按钮，同一顿要按两次。现在按设计稿合并：
// 一张卡列出该时段的全部药名，动作行一次性提交该时段所有「还没落定」的条目
// （逐条 record.confirm，幂等键仍按 elderId:planId:ymd:time 逐条生成，见下方口径注释）。
//
// 【当前家人】（t1 F1 / t2 P3）
// elderId 读 utils/currentElder（首页切换/建档成功时写入的唯一来源），
// 读不到就取 elder.list() 的第一条；一份档案都没有时如实说「还没建档，请家人先建档」，
// 绝不回落到写死的演示档案——那会让老人看到别人的用药计划。
const api = require('../../api/index')
const config = require('../../config/index')
const storage = require('../../utils/storage')
const currentElder = require('../../utils/currentElder')
const util = require('../../utils/util')
const track = require('../../utils/track')
const dbVersion = require('../../utils/dbVersion')
const tip = require('../../utils/tip')
// 空态里的「输入配对码 / 微信登录」要跳页（2026-10-26）
const router = require('../../utils/router')

// 静默轮询间隔（毫秒）：与首页老人视图同口径
const POLL_MS = 15000

// 二次确认的兜底时限（毫秒，t19）。
// 正常情况下 confirm 请求几百毫秒就回来；但真机弱网 / 接口挂起时它可能**永远不 settle**
// （wx.request 没有默认超时，最坏情况能挂到 60 秒以上）。到点就释放「提交中」锁、让老人重试，
// 否则 confirming 恒为 true，而 onConfirmAction / onCancelConfirm 开头都挡着它 ——
// 弹层两个按钮会一起失效，老人被一个关不掉的弹层困住（用户报的「没反应、也不会消失」）。
// 页面可用 this.confirmTimeoutMs 覆盖（测试用短值）。
const CONFIRM_TIMEOUT_MS = 12000

const STATUS_TEXT = {
  pending: '待吃',
  taken: '已吃',
  snoozed: '稍后',
  skipped: '跳过',
  missed: '漏服'
}

// 动作 → 契约状态：动作用 snooze（提交口径），对外状态为 snoozed（展示口径）。
// 以接口返回的 res.status 为准，本表仅在接口未返回时兜底，避免两者口径漂移。
const ACTION_STATUS = {
  taken: 'taken',
  snooze: 'snoozed',
  skipped: 'skipped'
}

// 时段名（设计稿 page-1 口径：早 08:00 / 午 12:00 / 晚 18:30）。
// 只做称呼，不改数据：时间真值仍以 row.time（HH:mm）为准。
const SLOT_NAMES = [
  { until: 5, name: '夜' },
  { until: 11, name: '早' },
  { until: 13, name: '午' },
  { until: 18, name: '下午' },
  { until: 24, name: '晚' }
]

function slotLabel(time) {
  const text = String(time || '')
  const hour = Number(text.slice(0, 2))
  let name = '晚'
  for (let i = 0; i < SLOT_NAMES.length; i += 1) {
    if (hour < SLOT_NAMES[i].until) {
      name = SLOT_NAMES[i].name
      break
    }
  }
  return name + ' ' + text
}

// ============================================================
// 幂等口径（工程基线 §4）：
// 幂等键 = elderId:planId:yyyyMMdd:时段(time)，例如 "<elderId>:p1001:20250920:08:00"。
// 同一键重复提交不重复记账：后端按 idempotencyKey 去重；前端同页会话内再用
// submittingKeys 防连点，网络抖动重试时复用同一个键，不会产生第二条服药记录。
// 键的拼装走 utils/util.buildIdempotencyKey（基线唯一口径，t1 F15）：此前两端各自手写一条
// 同构字符串，改一处就会漂移。子女端 pages/family/plan.js 走同一个函数。
// ============================================================

// 三动作的第二层确认（二次确认层）：第一层是卡片下的一对按钮，第二层是本页 confirm 弹层。
// 三按钮同权重、无等级图标、无红色（F-C03）；老人端不展示「额度」字样（F-D12），
// 已吃回补的 quotaBack 以「给我发提醒」的机会数呈现。
const CONFIRM_COPY = {
  taken: { title: '确定已经吃过了吗？', desc: '确认后帮您记下，今天就不会再为这一顿提醒您。' },
  snooze: { title: '15 分钟后再提醒一次？', desc: '这次先不记，15 分钟后我们再提醒您。' },
  // 老人端已没有「跳过」按钮（config.ELDER_ACTIONS 只有已吃/稍后），但**更正**时可以选到它。
  // 这条文案是更正路径的兜底文案，不是死代码，别删。
  skipped: { title: '这次先跳过吗？', desc: '跳过不算漏服，这一顿今天不再提醒。' }
}

Page({
  data: {
    elderId: '',
    dateText: '',
    // date 只被 JS 用（幂等键的 ymd 段）：不在 wxml 里直接渲染，日期文案走 dateText
    date: '',
    summary: '',
    groups: [],
    // 进度卡（设计稿 page-1）：文案 + 环形进度都由此处派生，不改 groups/items 的既有语义
    progressText: '',
    progressSub: '',
    ringText: '',
    ringStyle: '',
    loading: true,
    // 网络异常标记：失败时不能显示「今天没有要吃的药」（那是假话，会让人漏服）
    netError: false,
    // 没有可用档案：如实说，不回落到写死的演示档案（t1 F1 / t2 P3）。
    // 具体是哪种"没有"，由下面两个标记区分（2026-10-26 用户反馈：
    // 老人端没档案时全都显示「网络不太好」，应该是「还没有加入家庭」）：
    //   needLogin  = 未登录（连身份都没有，更谈不上家庭）
    //   elderErased= 曾经有档案、被家人删掉了
    // 两者都为 false 且 noElder=true → 已登录但还没有家人档案 = 还没加入家庭
    noElder: false,
    needLogin: false,
    elderErased: false,
    confirmOpen: false,
    confirm: { title: '', desc: '' },
    pending: null,
    // 更正模式：已确认的条目点「更正」后，在同一个弹层里重新选动作（用户反馈 6）
    reviseMode: false,
    // 家人手动提醒（「给我发提醒」）：服务端在今日清单里带出来的当天未读提醒。
    // 这是那个按钮**唯一真实可达**的通道 —— 老人在页面上看到横幅，才叫提醒到了。
    reminder: null,
    // 老人端大字提示（已吃/稍后/更正的结果），由 utils/tip 管理显示与自动收掉
    tip: { show: false, text: '', level: 'info' },
    actions: config.ELDER_ACTIONS,
    reviseOptions: config.ELDER_ACTIONS.concat([{ act: 'undo', label: '撤销（回到待吃）' }])
  },

  onLoad(options) {
    this.elderId = (options && options.elderId) || currentElder.get() || ''
    // 提交去重集合：以「幂等键」而非 planId 为粒度。
    // 同一 plan 在一天内可有多个时段（如 plan-001 的 08:00 / 20:00），
    // 若按 planId 记锁，确认早 8 点后晚 8 点条目会被误判为「提交中」而永久点不动。
    this.submittingKeys = {}
    this.confirming = false
    // 提交代次（t19）：每发起一次提交 +1。超时兜底或新一轮提交接管之后，
    // 旧请求的回调不许再动锁与视图（否则会把新一轮的锁误放或把过期结果写上去）。
    this.confirmToken = 0
    this.confirmWatchdog = null
    this.confirmTargets = null
    this.confirmKeys = null
    this.loadSeq = 0
    this._dead = false
    // 「当前家人」是否已核对（见 ensureElder）：一次进入只核一次，15 秒轮询不会重复核对
    this._elderVerified = false
    this.load()
  },

  onShow() {
    // 从首页/其他页回到本页时刷新：老人刚在别处确认过、或家人刚改了计划都要能看到最新状态
    // （静默刷新：内容留在原地更新，不先把页面清成加载态）
    // 重新置为「未核对」：家人可能趁这段时间把档案删了，本次显示要按最新事实说话
    this._elderVerified = false
    if (this.loadedOnce) this.load(true)
    this.loadedOnce = true
    this.startPolling()
  },

  onHide() {
    this.stopPolling()
  },

  onUnload() {
    // 卸载后在途回调不许再 setData（t2 P8）：所有异步回调首行都要看这个标记
    this._dead = true
    // 兜底闹钟也要停掉（t19）：页面都没了，没有任何理由再留一个待触发的定时器
    if (this.confirmWatchdog) {
      clearTimeout(this.confirmWatchdog)
      this.confirmWatchdog = null
    }
    this.stopPolling()
    tip.clear(this)
  },

  // 15 秒静默轮询（用户反馈 4）：家人在子女端刚加的药、刚改的提醒，老人不退出重进也能看到。
  // 性能口径照 pages/index/index.js：轮询不亮 loading（否则每 15 秒闪一次加载态），
  // 且数据没变化时跳过 setData（见 viewSignature）。
  startPolling() {
    this.stopPolling()
    this.pollTimer = setInterval(() => {
      if (this._dead || this.data.loading) return
      this.load(true)
    }, POLL_MS)
  },

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  },

  onPullDownRefresh() {
    const done = function () {
      wx.stopPullDownRefresh()
    }
    this.load().then(done, done)
  },

  // 网络横幅上的「再试一次」：重跑一次加载，成功后横幅自动收掉
  onRetryNet() {
    return this.load()
  },

  // 视图签名：只比「决定视图差异的字段」，不做整包 state 的 JSON.stringify
  // （今天清单可达数十条，每 15 秒序列化一次是纯浪费）。家人改了时间/药品名/状态才变。
  viewSignature(date, groups, summary, netError, reminder) {
    // 提醒 id 也进签名：它是"从无到有"的独立变化，不加的话静默轮询会跳过 setData，
    // 家人点了提醒、老人这边却要等下一次整页刷新才看到（等于没提醒）。
    // ⚠️ 必须用**这次拿到的** reminder 算签名（传参），不能用 this.data 里的旧值 ——
    // 用旧值算出来的签名与上一次完全相同，正好触发"跳过 setData"，提醒永远显示不出来。
    const rid = reminder === undefined ? (this.data.reminder || null) : reminder
    const remindId = (rid && rid.id) || ''
    const parts = [String(date || ''), String(summary || ''), netError ? 'w1' : 'w0', 'r' + remindId]
    ;(groups || []).forEach(function (group) {
      parts.push('g' + group.time + '/' + group.label + '/' + (group.openCount || 0))
      ;(group.items || []).forEach(function (item) {
        parts.push('i' + [
          item.planId, item.time, item.status, item.statusText, item.medicineName,
          item.doseText, item.confirmedText || '', item.revised ? 1 : 0
        ].join('='))
      })
    })
    return parts.join('|')
  },

  // 当前家人（t5 F-R1：「非空就信」会说假话）：
  // options / currentElder 给的值可能是**已经失效**的（那位家人的档案被删了），
  // 所以一律以服务端档案列表为准，而不是「非空就用」：
  //   · 值还在列表里            → 用它；
  //   · 值不在列表里（曾选中、如今已删）→ 清掉脏值并返回 ''，页面如实说「没找到您的档案」；
  //     **不许**悄悄改成列表里的另一位家人——那会让老人照着别人的计划吃药；
  //   · 从来没有选中过（冷启动 / 首次进入）→ 取列表第一条（pick 会落库）。
  // 一次进入只核对一次（_elderVerified），15 秒轮询不会每次都多打一个 elder.list。
  ensureElder() {
    if (this._elderVerified) return Promise.resolve(this.elderId)
    return api.elder.list().then((res) => {
      const list = (res && res.list) || []
      // 服务端会带 erased（刚执行过一键删除）：用来区分"从没有档案"和"档案被删了"
      this._listErased = !!(res && res.erased)
      const wanted = this.elderId || currentElder.get()
      const hit = wanted
        ? list.filter(function (item) { return item && item.id === wanted })[0]
        : null
      this._elderVerified = true
      if (hit) {
        this.elderId = hit.id
        currentElder.set(hit.id)
        return this.elderId
      }
      if (wanted) {
        // 曾选中但已失效：把脏值清掉（别的页面也不该再拿它当「当前家人」）
        this._staleElderId = wanted
        currentElder.clear()
        this.elderId = ''
        return ''
      }
      const elder = currentElder.pick(list)
      this.elderId = elder ? elder.id : ''
      return this.elderId
    })
  },

  // 「没找到您的档案」空态上的「再试一次」：家人可能刚建好档，所以要重新核对
  // （onRetryNet 只重跑一次加载，不会绕过 _elderVerified 的缓存）
  // 空态上的「输入配对码」：加入家庭（老人端最常见的到达方式）
  onJoinFamily() {
    router.navigateTo('/pages/mine/join')
  },

  // 空态上的「微信登录」：未登录时先解决身份
  onLogin() {
    router.navigateTo('/pages/consent/login')
  },

  onRetryElder() {
    this._elderVerified = false
    this.elderId = this.elderId || currentElder.get() || ''
    return this.load()
  },

  // silent=true：列表已有内容时不再亮 loading（返回本页若先白一下，观感就是跳转卡）
  load(silent) {
    if (this._dead) return Promise.resolve()
    // 只有"非静默"才亮骨架（2026-11-03 修）：旧条件在 groups 为空时也亮，
    // 于是"今天没有要吃的药"这个空态每 15 秒被轮询打回骨架屏晃一下，
    // 老人以为页面坏了或药被撤了。
    if (!silent) this.setData({ loading: true })
    const seq = ++this.loadSeq
    const fail = (err) => {
      // 竞态守卫：下拉刷新与重复 load 叠加时，丢弃已过期请求的响应
      if (seq !== this.loadSeq || this._dead) return
      // 档案被家人删掉 ≠ 网络不好（2026-10-26）。
      // 轮询期间 _elderVerified 是缓存的，plan.today 会一直拿已删的 elderId 去问，
      // 服务端回「未找到该老人档案」；以前一律当网络错误，老人就盯着「网络不太好」
      // 等一个永远不会来的清单。这里如实说，并停掉轮询、清掉缓存标记。
      if (/未找到该老人档案|档案已经不在了|档案已被删除/.test(String((err && err.message) || ''))) {
        this._elderVerified = false
        this.stopPolling()
        this.viewSnap = null
        const today = util.formatTime(Date.now(), 'YYYY-MM-DD')
        this.setData({
          loading: false,
          netError: false,
          noElder: true,
          needLogin: false,
          elderErased: true,
          elderId: '',
          groups: [],
          summary: '',
          date: today,
          dateText: this.formatDateText(today)
        })
        tip.show(this, '这份档案已经被家人删除了，请联系家人重新建档', 'warn')
        return
      }
      // 未登录（没有 token）不是"网络不好"（2026-10-26）：游客态下客户端根本不会发请求，
      // 请求层直接回 guest 错误。老人端这时应该说「还没加入家庭 / 请先登录」，
      // 而不是让他对着"网络不太好"等一个永远不来的清单。
      if (err && (err.guest || err.statusCode === 401)) {
        this.stopPolling()
        this.viewSnap = null
        this._elderVerified = false
        const today = util.formatTime(Date.now(), 'YYYY-MM-DD')
        this.setData({
          loading: false,
          netError: false,
          noElder: true,
          needLogin: true,
          elderErased: false,
          elderId: '',
          groups: [],
          summary: '',
          date: today,
          dateText: this.formatDateText(today)
        })
        return
      }
      // 网络失败 ≠ 今天没有药。此前这里清空列表，老人看到「今天没有要吃的药」——
      // 没连上网时这句话是假的，会让他以为不用吃。改为保留上次清单 + 亮出网络提示。
      // 已经亮着网络提示且不在加载态：轮询不再重复 setData
      if (silent && this.data.netError && !this.data.loading) return
      this.viewSnap = null
      this.setData({ loading: false, netError: true })
    }
    return this.ensureElder().then((elderId) => {
      if (seq !== this.loadSeq || this._dead) return
      if (!elderId) {
        // 读得到「没有档案」这件事本身是确定的：如实说不许编一个演示档案出来。
        // 停掉 15 秒轮询：没有档案时再轮询也只是空转（家人建好/把您加进来后，
        // 重新进页面或点「再试一次」即可）。
        this.stopPolling()
        this.viewSnap = null
        this.setData({
          loading: false,
          netError: false,
          noElder: true,
          needLogin: false,
          // 曾经选中过、如今列表里没有了 = 档案被家人删掉（2026-11-03 修）。
          // 旧逻辑只认服务端的 `erased` 标记，而那个标记仅由「一键删除」写入；
          // 普通删档时老人端会显示「还没有加入家庭」，让他去要一个永远不会来的配对码。
          elderErased: !!(this._listErased || this._staleElderId),
          elderId: '',
          groups: [],
          summary: '',
          date: util.formatTime(Date.now(), 'YYYY-MM-DD'),
          dateText: this.formatDateText(util.formatTime(Date.now(), 'YYYY-MM-DD'))
        })
        return null
      }
      return api.plan.today(elderId).then(
        (res) => {
          if (seq !== this.loadSeq || this._dead) return
          // 服务端权威日期 + 本地兜底（t21）：坏值不许进 data.date，否则确认会被自检拦下
          const date = this.safeDate(res && res.date)
          const list = (res && res.list) || []
          const groups = this.buildGroups(list)
          // 「待会吃」到点：页面承诺过"15 分钟后再提醒一次"，这里就是那次提醒。
          // 必须放在"视图签名没变就跳过"之前 —— 提醒走的是 tip（大字条），
          // 不影响整页签名，被那个 return 吞掉就永远不会出现。
          this.notifySnoozeDue(groups, date)
          const summary = this.buildSummary(list)
          const snapshot = this.viewSignature(date, groups, summary, false, (res && res.reminder) || null)
          // 轮询绝大多数时候没有任何改动：签名一致就跳过整包 setData（省掉一次整页重渲染）
          if (silent && snapshot === this.viewSnap && !this.data.loading) return
          this.viewSnap = snapshot
          // 提醒以服务端为准（读掉之后就会变 null）
          this.setData({ reminder: (res && res.reminder) || null })
          this.setData(Object.assign({
            elderId: elderId,
            date: date,
            dateText: this.formatDateText(date),
            groups: groups,
            summary: summary,
            loading: false,
            netError: false,
            noElder: false
          }, this.buildProgress(groups)))
        },
        fail
      )
    }, fail)
  },

  // 幂等键 = elderId:planId:yyyyMMdd:时段（口径见文件头注释，走 utils/util 的唯一实现）。
  // 日期不合法时 buildIdempotencyKey 返回空串 —— 调用方据此拦下不发请求（t9 C）。
  idemKeyOf(row, date) {
    return util.buildIdempotencyKey(this.elderId, row.planId, date || this.data.date, row.time)
  },

  /**
   * 提交前自检（t9 C）：日期/时段形状不对、或幂等键拼不出来时**不许发请求**。
   * 否则会拼出 "undefined 08:00" 这种畸形 scheduledAt —— 服务端拒绝（白点一次），
   * 更糟的是历史版本里它会被写进库、永远匹配不上，而页面还报「已记下了！」。
   * 返回空串 = 可以提交；返回非空 = 给用户看的大字提示文案。
   */
  submitGuard(date, targets) {
    if (!util.isValidScheduledDate(date)) {
      // 两种「日期不可用」要分开说（t21）：空串 = 页面还没把日期取回来（数据回来再点就对了）；
      // 有值却不合法 = 这个日期本身是坏的（历史根因：服务端把字面量 'undefined' 当日期回显），
      // 等下去不会自己好，只能退出重进。以前一律说「页面还没加载好」，把根因藏了起来。
      const text = String(date === undefined || date === null ? '' : date).trim()
      return text ? '页面日期没取到，请退出重进' : '页面还没加载好，请稍后再点'
    }
    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i]
      if (!util.isValidSlotTime(item && item.time)) return '这一顿的时间不对，请让家人看看用药计划'
      if (!this.idemKeyOf(item, date)) return '页面信息还没就绪，请退出重进'
    }
    return ''
  },

  // 服务端回传日期的兜底（t21）：必须是「形状 + 真实日历日」都成立的 YYYY-MM-DD，否则退到今天。
  // 极端的旧服务端会回显 data.date='undefined'（甚至 '2026-02-31'），若照单全收：
  // 页面会拿它拼幂等键与 scheduledAt → 确认被自检拦下 / 记录永远匹配不上（用户报「页面还没加载好」）。
  safeDate(value) {
    const text = String(value === undefined || value === null ? '' : value).trim()
    if (util.isValidScheduledDate(text)) {
      const parsed = util.toDate(text + ' 00:00')
      // 反解回同一串才算真实日历日：'2026-02-31' 会被 Date 进位成 3 月 3 日，不认
      if (parsed && util.formatTime(parsed, 'YYYY-MM-DD') === text) return text
    }
    return util.formatTime(Date.now(), 'YYYY-MM-DD')
  },

  formatDateText(date) {
    const today = util.formatTime(Date.now(), 'YYYY-MM-DD')
    const d = util.toDate(date)
    if (!d) return String(date || '')
    const text = d.getMonth() + 1 + '月' + d.getDate() + '日'
    return date === today ? '今天 · ' + text : text
  },

  buildGroups(list) {
    const rows = (list || []).map((item) => {
      const status = item.status || 'pending'
      return Object.assign({}, item, {
        time: String(item.time || '--:--').slice(0, 5),
        // 用 joinDose 而非直接拼接：dose 可能已自带单位（'1片' + '片' → 「1片 片」）
        doseText: util.joinDose(item.dose, item.unit),
        status: status,
        statusText: STATUS_TEXT[status] || STATUS_TEXT.pending,
        // 确认时间 = 老人点下动作的时刻，展示出来就是「确实点过」的凭证
        confirmedText: Number(item.confirmedAt) > 0 ? util.formatTime(item.confirmedAt, 'HH:mm') : '',
        // 点过「稍后」的到点时间（契约里的 nextRemindAt），用来告诉老人「几点再提醒」
        nextRemindText: item.nextRemindAt ? String(item.nextRemindAt).slice(11, 16) : '',
        revised: !!item.revised,
        // 已确认（含稍后）都可以「更正」；漏服还没落定，补记走卡片上的动作按钮
        canRevise: status !== 'pending' && status !== 'missed'
      })
    })
    rows.sort(function (a, b) {
      return a.time < b.time ? -1 : a.time > b.time ? 1 : 0
    })
    const groups = []
    rows.forEach(function (row) {
      let group = null
      for (let i = 0; i < groups.length; i += 1) {
        if (groups[i].time === row.time) group = groups[i]
      }
      if (!group) {
        group = { time: row.time, label: slotLabel(row.time), items: [] }
        groups.push(group)
      }
      group.items.push(row)
    })
    groups.forEach((group) => {
      this.decorateGroup(group)
    })
    return groups
  },

  // 一张卡（一顿）的派生字段：药名行 / 动作行条件 / 每条的落定状态行
  decorateGroup(group) {
    const items = group.items || []
    const stats = config.countOpen(items)
    group.stats = stats
    // 还没落定的顿次（含漏服）：只要不为 0，这张卡就还是「待办卡」（设计稿 .ecard.pending）
    group.openCount = stats.open
    // 还能点「已经吃 / 待会吃」的顿次；全是漏服时不给「待会吃」（工程基线 §4：漏服不再顺延）
    group.canSnooze = stats.pending + stats.snoozed > 0
    // 药名行：一顿里的每一味药各占一行（设计稿 .ename 里的换行）
    group.nameLines = items.map(function (item) {
      return {
        key: item.planId + '|' + item.time,
        name: item.medicineName,
        dose: item.doseText,
        muted: item.status !== 'pending'
      }
    })
    // 状态行：已经有结论的条目（已吃 / 跳过 / 稍后 / 漏服）。
    // 分成两栏渲染：能改的（有记录可更正）与不能改的（漏服还没落定，补记走动作按钮）——
    // 漏服不许画「已确认」的勾（t1 F13 / 设计稿只在「已经吃过了」的行上画 ✓）。
    group.reviseLines = []
    group.noticeLines = []
    items.forEach(function (item, index) {
      if (item.status === 'pending') return
      const line = { key: item.planId + '|' + item.time + '|state', ii: index, text: '', sub: '' }
      if (item.status === 'taken') {
        line.check = true
        line.text = '已经吃过了'
        line.sub = (item.confirmedText ? item.confirmedText + ' 记下 · ' : '') + '点这里更正'
        group.reviseLines.push(line)
      } else if (item.status === 'skipped') {
        line.check = true
        line.text = '这次跳过了'
        line.sub = (item.confirmedText ? item.confirmedText + ' 记下 · ' : '') + '点这里更正'
        group.reviseLines.push(line)
      } else if (item.status === 'snoozed') {
        line.check = false
        line.text = '待会再吃' + (item.nextRemindText ? '（' + item.nextRemindText + ' 再提醒）' : '')
        line.sub = '点这里更正'
        group.reviseLines.push(line)
      } else {
        line.text = '这顿没记（漏服）'
        line.sub = '点上面的「' + ((config.ELDER_ACTIONS[0] || {}).label || '已吃') + '」可以补记'
        group.noticeLines.push(line)
      }
    })
    group.submitting = items.some(function (item) { return !!item.submitting })
    group.allDone = stats.open === 0
    return group
  },

  buildSummary(list) {
    const rows = list || []
    if (!rows.length) return ''
    // 未确认 = 待吃 / 已推迟 / 漏服；只有「已吃 / 跳过」才算有结论。
    // 漏服必须兜住：否则页面会说「都记下了」——那顿明明没记，这是假话（工程基线 §4）。
    const stats = config.countOpen(rows)
    if (stats.open === 0) return '今天 ' + stats.total + ' 次用药，都记下了'
    return '今天共 ' + stats.total + ' 次用药，还有 ' + stats.open + ' 次没记'
  },

  // 进度卡派生字段（设计稿 page-1）：环形 + 「今日用药 4 / 6」+「还剩 N 次 · 晚 18:30」。
  // 分子只数「已吃」——把「稍后 / 跳过 / 漏服」算成用药完成是假话；
  // 分母是今天全部顿次；副文案的「未确认」口径同 buildSummary，且漏服要能直接看出来。
  buildProgress(groups) {
    const rows = []
    ;(groups || []).forEach(function (group) {
      group.items.forEach(function (item) {
        rows.push(item)
      })
    })
    const stats = config.countOpen(rows)
    const total = stats.total
    if (!total) return { progressText: '', progressSub: '', ringText: '', ringStyle: '' }
    const open = rows.filter(function (item) {
      const status = item.status || 'pending'
      return status === 'pending' || status === 'snoozed' || status === 'missed'
    })
    let sub = '今天都记下了'
    if (stats.open) {
      // 有漏服时不说「还剩」（那几顿已经过去了），直接把漏服摆出来
      sub = stats.missed
        ? '还有 ' + stats.open + ' 次没记 · ' + stats.missed + ' 次已漏服'
        : '还剩 ' + stats.open + ' 次 · ' + slotLabel(open[0].time)
    }
    const deg = Math.round((stats.taken / total) * 360)
    return {
      progressText: '今日用药 ' + stats.taken + ' / ' + total,
      progressSub: sub,
      ringText: stats.taken + '/' + total,
      // 环形进度：主色 #1E7A5F = --color-primary，浅色 #8FD8C0 = --color-primary-light
      ringStyle: 'background-image: conic-gradient(#1E7A5F 0deg, #1E7A5F ' + deg
        + 'deg, #8FD8C0 ' + deg + 'deg, #8FD8C0 360deg)'
    }
  },

  // 一次用药的动作入口（wxml 绑定名 = onDoseAction）。
  // 设计稿口径：一顿一张卡一对按钮 → 点一下 = 提交这一顿里所有「还没落定」的条目。
  // 兼容 P4 用例/更正路径：带 data-ii 时只对那一条生效。
  onDoseAction(e) {
    const ds = e.currentTarget.dataset
    const gi = ds.gi
    const act = ds.act
    const group = this.data.groups[gi]
    if (!group) return
    const targets = this.targetsOf(group, act, ds.ii)
    const usable = targets.filter((t) => !this.submittingKeys[this.idemKeyOf(t)])
    if (!usable.length) return

    const copy = CONFIRM_COPY[act] || CONFIRM_COPY.taken
    const names = usable.map(function (t) { return t.medicineName || '这个药' }).join('、')
    this.setData({
      confirmOpen: true,
      confirm: { title: copy.title, desc: names + '。' + copy.desc },
      // 存**这批条目的身份**（planId + 时段），不存数组下标（2026-11-03 修）：
      // 老人点「已经吃」后可能犹豫十几秒，这期间 15 秒轮询会刷新列表；
      // 前面某一顿消失（家人停用计划/取消分配）时下标会前移，
      // 老人点「确定」就把 A 药记成了 B 药 —— 界面有药名，账却落到另一味上。
      pending: {
        targets: usable.map(function (t) { return { planId: t.planId, time: t.time, medicineName: t.medicineName } }),
        act: act
      }
    })
  },

  // 兼容别名：tools/page-smoke.js 的 P4 用例按 onAction 直接调用本方法（tools/** 只读，不改测试）
  onAction(e) {
    return this.onDoseAction(e)
  },

  // 本次动作要提交哪些条目。
  // 带 data-ii（更正路径 / 兼容 onAction 用例）时只提交那一条；否则是「一顿一张卡」的整卡提交。
  // 「待会吃」不适用于漏服：漏服已经过了点，再顺延只会把钟点推到过去（工程基线 §4）。
  targetsOf(group, act, ii) {
    const items = group.items || []
    if (ii !== undefined && ii !== null && ii !== '') {
      return items[ii] ? [items[ii]] : []
    }
    return items.filter(function (item) {
      const status = item.status || 'pending'
      if (act === 'taken') return status === 'pending' || status === 'snoozed' || status === 'missed'
      return status === 'pending' || status === 'snoozed'
    })
  },

  onCancelConfirm() {
    // 「再想想」**永远**关得掉（t19）：提交中也不例外。
    // 以前这里挡着 confirming，一旦确认请求挂起或回调抛错，老人点「再想想」没有任何反应，
    // 弹层只能一直挂在屏幕中央 —— 这正是用户报的「没反应、也不会消失」。
    // 关掉的同时释放本地提交锁：否则这一顿在请求回来之前点不动，看着还是「点了没反应」。
    // （同幂等键重试不会重复记账，所以提前放锁是安全的。）
    if (this.confirming) this.releaseConfirm(this.confirmTargets, this.confirmKeys, this.confirmToken)
    this.closeConfirm('')
  },

  // 关闭二次确认弹层（统一出口，t19）：任何路径都不许留下一个关不掉的弹层。
  // text 非空时顺带用老人端大字条给一个说法（不许静默）。
  closeConfirm(text) {
    if (this._dead) return
    this.setData({ confirmOpen: false, pending: null, reviseMode: false })
    if (text) tip.show(this, text, 'warn')
  },

  /**
   * 统一收尾（t19）：把一次提交留下的所有「进行中」状态收干净。
   * 五条路径都必须过这里，否则 confirming 会留在 true，弹层两个按钮一起失效：
   *   ① 成功 / 逐条失败        → 完成回调开头
   *   ② 完成回调里抛异常        → Promise 链的 .catch
   *   ③ 请求永不 settle        → 兜底闹钟（this.confirmWatchdog）
   *   ④ 老人点「再想想」        → onCancelConfirm
   *   ⑤ 本地标记阶段就抛错      → onConfirmAction 的 try/catch
   * 传 token 时只在「还是当前这一轮提交」时才收尾：超时兜底之后才回来的旧回调，
   * 不许去动可能已经开始的新一轮提交的锁。
   */
  releaseConfirm(targets, keys, token) {
    if (token !== undefined && token !== this.confirmToken) return false
    if (this.confirmWatchdog) {
      clearTimeout(this.confirmWatchdog)
      this.confirmWatchdog = null
    }
    // 先复位总开关：两个按钮的守卫看的就是它，先把「弹层能用」这件事确定下来
    this.confirming = false
    try {
      ;(keys || []).forEach((key) => { delete this.submittingKeys[key] })
    } catch (err) {
      // 锁集合异常也不能让弹层留下
    }
    // 页面已卸载（t2 P8）：只收标志位，绝不 setData
    if (!this._dead && targets && targets.length) {
      try {
        this.markSubmitting(targets, false)
      } catch (err) {
        // 行内「提交中」标记复位失败不影响弹层能否关闭
      }
    }
    return true
  },

  // 「待会吃」到点提醒（2026-10-26）：服务端在清单里给 snoozeDue 标记，
  // 这里弹一次大字提示。一次只提示第一条（多顿同时到点时不刷屏），
  // 同一顿同一天只提示一次（内存里记 key，避免 15 秒轮询每次都弹）。
  notifySnoozeDue(groups, date) {
    if (this._dead) return
    const notified = this._snoozeNotified || (this._snoozeNotified = {})
    const due = []
    ;(groups || []).forEach(function (g) {
      ;(g.items || []).forEach(function (it) {
        if (it && it.snoozeDue) due.push(it)
      })
    })
    for (let i = 0; i < due.length; i += 1) {
      const it = due[i]
      const key = [it.planId, it.time, date || ''].join('|')
      if (notified[key]) continue
      notified[key] = true
      tip.show(this, '该吃药了：' + (it.medicineName || '这个药') + '（您刚才选了待会吃）', 'warn', 10000)
      return
    }
  },

  // 家人提醒横幅上的「知道了」：标为已读（服务端 + 本地一起），横幅消失。
  // 只清本地不写服务端的话，下一次轮询横幅又回来了（"点了没反应"）。
  onDismissReminder() {
    const reminder = this.data.reminder
    if (!reminder || !reminder.id) return
    this.setData({ reminder: null })
    api.notify.read([reminder.id]).catch(function () {
      // 读不到就下次轮询再说：横幅已经收起，不打扰老人
    })
  },

  // 点「更正」：先选要改成哪种（二次确认防误触）
  onRevise(e) {
    const gi = e.currentTarget.dataset.gi
    const ii = e.currentTarget.dataset.ii
    const group = this.data.groups[gi]
    const item = group && group.items[ii]
    // 漏服还没有记录可改：补记走卡片上的动作按钮（decorateGroup 里也把「更正」藏起来了）
    if (!item || item.status === 'pending' || item.status === 'missed') return
    this.setData({
      confirmOpen: true,
      reviseMode: true,
      pending: {
        targets: [{ planId: item.planId, time: item.time, medicineName: item.medicineName }],
        act: '',
        name: item.medicineName + ' ' + item.time + (item.confirmedText ? '（原记录 ' + item.confirmedText + '）' : '')
      }
    })
  },

  onRevisePick(e) {
    const act = e.currentTarget.dataset.act
    const pending = this.data.pending
    if (!pending) return
    // 用进入更正时的身份快照重新找条目（列表可能已被轮询刷新）
    const wanted = (pending.targets || [])[0]
    let item = null
    this.data.groups.forEach(function (g) {
      (g.items || []).forEach(function (it) {
        if (!item && wanted && String(it.planId) === String(wanted.planId) && String(it.time) === String(wanted.time)) item = it
      })
    })
    if (!item) {
      this.setData({ confirmOpen: false, pending: null, reviseMode: false })
      tip.show(this, '这条刚变过，请再看一眼今天的药', 'warn')
      return
    }
    const copy = act === 'undo'
      ? { title: '把这顿恢复成「待吃」？', desc: '恢复后这一顿会回到未确认状态，可以重新点。' }
      : (CONFIRM_COPY[act] || CONFIRM_COPY.taken)
    const name = item.medicineName || '这个药'
    const desc = (item.doseText ? name + ' ' + item.doseText + '。' : name + '。') + copy.desc
    this.setData({
      reviseMode: false,
      confirm: { title: copy.title, desc: desc },
      pending: { targets: pending.targets, act: act }
    })
  },

  onConfirmAction() {
    if (this.confirming) return
    const pending = this.data.pending
    if (!pending) return
    const act = pending.act
    // 按"弹层打开时的身份快照"重新定位条目（2026-11-03 修）：列表在这期间被轮询刷新过，
    // 下标可能已经指向别人。找不到就如实告诉老人计划变过，让他再看一眼 —— 绝不猜。
    const wanted = pending.targets || []
    const targets = []
    this.data.groups.forEach(function (g) {
      (g.items || []).forEach(function (item) {
        const hit = wanted.some(function (w) {
          return String(w.planId) === String(item.planId) && String(w.time) === String(item.time)
        })
        if (hit) targets.push(item)
      })
    })
    if (!targets.length) {
      this.confirming = false
      this.setData({ confirmOpen: false, pending: null, reviseMode: false })
      tip.show(this, '用药计划刚变过，请再看一眼今天的药', 'warn')
      return
    }

    const date = this.data.date
    // 提交前自检（t9 C）：日期/时段形状不对、或幂等键拼不出来 → 拦下不发请求。
    // 拦下时保留弹层：页面数据回来之后，老人可以直接再点一次。
    const blocked = this.submitGuard(date, targets)
    if (blocked) {
      this.confirming = false
      tip.show(this, blocked, 'warn')
      return
    }
    const keys = targets.map((item) => this.idemKeyOf(item, date))
    // 提交代次 + 本轮提交的 targets/keys 记在实例上：兜底闹钟与「再想想」都要用它们收尾
    const token = this.confirmToken = (this.confirmToken || 0) + 1
    this.confirmTargets = targets
    this.confirmKeys = keys
    this.confirming = true
    try {
      keys.forEach((key) => { this.submittingKeys[key] = true })
      this.markSubmitting(targets, true)
    } catch (err) {
      // 本地标记出错也要立刻解锁，别让老人卡在一个按不动的弹层上（t19）
      this.releaseConfirm(targets, keys, token)
      tip.show(this, '这次没记上，请再点一次', 'warn')
      return
    }
    // 兜底闹钟（t19）：请求永不 settle 时，到点释放锁并让老人重试。
    // 正常情况下它在完成回调的收尾里被清掉，永远不会触发。
    this.confirmWatchdog = setTimeout(() => {
      this.confirmWatchdog = null
      if (token !== this.confirmToken) return
      this.releaseConfirm(targets, keys, token)
      if (this._dead) return
      // 如实说「还没回应」（此时并不确定服务端有没有记上，同键重试是安全的）
      tip.show(this, '这次还没回应，请再点一次', 'warn')
    }, this.confirmTimeoutMs || CONFIRM_TIMEOUT_MS)

    Promise.all(targets.map((item, index) => {
      return api.record.confirm({
        planId: item.planId,
        scheduledAt: date + ' ' + item.time,
        action: act,
        // 幂等键（口径见文件头注释）：同键重试不会重复记账
        idempotencyKey: keys[index]
      }).then(
        (res) => ({ ok: true, item: item, res: res }),
        (err) => ({ ok: false, item: item, err: err })
      )
    })).then((results) => {
      // 成功、失败、以及成功回调里抛异常，都必须解锁（t1 F2）：
      // 键 = elderId:planId:yyyyMMdd:时段，一天之内恒为同一把锁，
      // 只要有一条路径不释放，这一天这一顿就再也点不动（「稍后→再提醒→已吃」主链路也会断）。
      // t19：收尾统一走 releaseConfirm，且**按提交时算好的 keys 解锁**——以前这里用
      // this.idemKeyOf(r.item, date) 重算，它一旦抛错就没人复位 confirming，弹层就此关不掉。
      if (token !== this.confirmToken) return
      this.releaseConfirm(targets, keys, token)
      if (this._dead) return

      const okResults = results.filter(function (r) { return r.ok })
      const failed = results.filter(function (r) { return !r.ok })
      if (okResults.length) this.applyResults(okResults, act, true)

      if (failed.length) {
        // 失败零提示是「点了没反应」（t1 F5）：老人会以为已经记下了。
        // 弹层保持打开，同一个幂等键再点一次「确定」就是安全重试。
        const text = failed.length === results.length
          ? '这次没记上，请再点一次'
          : '有 ' + failed.length + ' 味药没记上，请再点一次'
        tip.show(this, text, 'warn')
        return
      }
      // 防「假成功」（t9 D）：HTTP 成功 ≠ 记录真的对得上（历史上就出现过
      // 接口返回 taken、可那一顿仍是 missed —— scheduledAt 畸形导致写进去的时段对不上）。
      // 所以再拉一次今日清单，以服务端事实为准来决定说「已记下了」还是「没记上」。
      this.verifyAfterConfirm(targets, act, okResults[0])
    }).catch((err) => {
      // 完成回调里任何一处抛错（markSubmitting / applyResults / tip.show / track…）
      // 都不许静默、更不许把老人锁在弹层里（t19）：先收尾解锁，再给一个可重试的说法。
      if (token !== this.confirmToken) return
      this.releaseConfirm(targets, keys, token)
      if (this._dead) return
      tip.show(this, '这次没记上，请再点一次', 'warn')
    })
  },

  /**
   * 确认之后的复核（t9 D）：重新拉一次 plan/today，逐条核对这一顿是否真的变成目标状态。
   * - 全部对上 → 用服务端数据刷新视图 + 正常反馈（「已记下了！」）；
   * - 有对不上的 → 如实说「没记上，请再点一次」，并保留弹层（同一个幂等键重试是安全的）；
   * - 复核请求本身失败（网络）→ 说「已经提交，但没读到最新状态」，不谎报成功。
   */
  verifyAfterConfirm(targets, act, firstResult) {
    const that = this
    const seq = ++this.loadSeq
    return api.plan.today(this.elderId).then(
      (res) => {
        if (that._dead) return
        if (seq !== that.loadSeq) {
          // 15 秒静默轮询（或下拉刷新）抢到了更新的 seq：这次的读数已经过期，不能拿它下结论。
          // 但也不能像以前那样 **直接 return** —— 弹层还开着、老人看不到任何反馈，
          // 只能对着一个「不确定记没记上」的弹层干等（t19）。关掉弹层并如实说明。
          that.closeConfirm('已经提交，但没读到最新状态，请稍后看一眼这一顿')
          return
        }
        // 复核返回的日期同样要干净（t21）：坏值会把 viewSnap/data.date 一起污染
        const date = that.safeDate((res && res.date) || that.data.date)
        const list = (res && res.list) || []
        const groups = that.buildGroups(list)
        const missed = targets.filter(function (target) {
          return !that.isSettledIn(groups, target, act)
        })
        const summary = that.buildSummary(list)
        that.viewSnap = that.viewSignature(date, groups, summary, false)
        that.setData(Object.assign({
          elderId: that.elderId,
          date: date,
          dateText: that.formatDateText(date),
          groups: groups,
          summary: summary,
          loading: false,
          netError: false,
          noElder: false
        }, that.buildProgress(groups)))
        if (missed.length) {
          const text = missed.length === targets.length
            ? '这一顿没记上，请再点一次'
            : '有 ' + missed.length + ' 味药没记上，请再点一次'
          tip.show(that, text, 'warn')
          return
        }
        that.setData({ confirmOpen: false, pending: null, reviseMode: false })
        // 以复核后的服务端状态生成反馈文案（不再用本地乐观值说话）
        const loc = that.locateRow(groups, targets[0].planId, targets[0].time)
        const row = loc ? groups[loc.gi].items[loc.ii] : targets[0]
        that.showFeedback(that.feedbackText({
          row: row,
          res: firstResult && firstResult.res,
          act: act,
          undone: !!(firstResult && firstResult.res && firstResult.res.undone)
        }, targets.length))
      },
      function () {
        if (that._dead) return
        // 复核读不到（网络）／读数已被更新的 load 顶掉：既不说成功也不把失败当定局，
        // 但弹层必须关得掉（t19）——统一走 closeConfirm 并如实说明。
        that.closeConfirm('已经提交，但没读到最新状态，请稍后看一眼这一顿')
      }
    )
  },

  // 复核用：这一条在最新清单里是否已经落到目标状态
  isSettledIn(groups, target, act) {
    const loc = this.locateRow(groups, target.planId, target.time)
    if (!loc) return false
    const row = groups[loc.gi].items[loc.ii]
    if (!row) return false
    if (act === 'taken') return row.status === 'taken'
    if (act === 'snooze') return row.status === 'snoozed' || !!row.recordId
    if (act === 'skipped') return row.status === 'skipped'
    if (act === 'undo') return row.status === 'pending' || row.status === 'missed'
    return true
  },

  markSubmitting(targets, value) {
    let changed = false
    const next = this.data.groups.map((group) => {
      const items = group.items.map((row) => {
        const hit = targets.some(function (t) {
          return t.planId === row.planId && t.time === row.time
        })
        if (!hit || row.submitting === value) return row
        changed = true
        return Object.assign({}, row, { submitting: value })
      })
      return Object.assign({}, group, { items: items })
    })
    if (changed) this.setData({ groups: next })
  },

  // 一次动作的结果就地落到视图（不整页重拉，老人点完立刻能看到结果）。
  // 落点按 planId+time 定位（t1 F14）：请求在途时 15 秒轮询可能已把 groups 重排，
  // 按索引写会把状态写到另一行上。
  // silent=true（t9 D）：先不报「已记下了」，等 verifyAfterConfirm 拿服务端事实说话——
  // 否则一旦记录其实没对上，用户会先看到一句假成功。
  applyResults(results, act, silent) {
    const groups = this.data.groups.slice()
    let applied = 0
    let first = null
    results.forEach((r) => {
      const loc = this.locateRow(groups, r.item.planId, r.item.time)
      if (!loc) return
      const row = groups[loc.gi].items[loc.ii]
      if (!row || row.planId !== r.item.planId || row.time !== r.item.time) return
      // 状态口径：act 是提交动作（taken|snooze|skipped|undo），展示状态要比对外口径
      // （taken|snoozed|skipped）。以接口返回的 res.status 为准，本表仅作兜底。
      const status = (r.res && r.res.status) || ACTION_STATUS[act] || act
      const statusText = STATUS_TEXT[status] || STATUS_TEXT.pending
      const wasConfirmed = row.status && row.status !== 'pending'
      const undone = !!(r.res && r.res.undone)
      const items = groups[loc.gi].items.slice()
      items[loc.ii] = Object.assign({}, row, {
        status: status,
        statusText: statusText,
        confirmedText: undone ? '' : util.formatTime(Date.now(), 'HH:mm'),
        canRevise: !undone,
        revised: undone ? false : (!!wasConfirmed || !!(r.res && r.res.revised)),
        submitting: false
      })
      groups[loc.gi] = this.decorateGroup(Object.assign({}, groups[loc.gi], { items: items }))
      if (!first) first = { row: items[loc.ii], res: r.res, act: act, undone: undone }
      applied += 1

      // F-F05 埋点：老人对一个时间点做出了动作 = 次周确认率的分子（服务端按自然日去重）。
      // 「撤销」是更正、不是确认动作，故不记账；已记下的确认也不因事后撤销而回滚——
      // 口径问的是「这一天有没有出现过确认动作」（事件流水 append-only）。
      if (!undone && act !== 'undo') {
        track.track('dose_confirm', { action: act })
      }
    })

    if (applied) {
      // 记录变了：让档案页下一次进入时别再用旧数据（见 utils/dbVersion）。
      // 「撤销」同样要 bump（2026-11-03 修）：它不是纯视图操作 —— 服务端会删掉
      // records 那条、把库存加回去、回滚额度。不 bump 的话子女端在 30 秒窗口内
      // 仍按"已服/已扣"显示完成率与库存，和老人屏幕上刚做的撤销互相矛盾。
      dbVersion.bump()
      this.setData({ groups: groups })
      this.setData(this.buildProgress(groups))
      // 动作已就地改了视图：同步签名，免得下一轮静默轮询再白做一次 setData
      this.viewSnap = this.viewSignature(this.data.date, groups, this.data.summary, false)
    }
    if (first && !silent) this.showFeedback(this.feedbackText(first, results.length))
  },

  locateRow(groups, planId, time) {
    for (let gi = 0; gi < groups.length; gi += 1) {
      const items = groups[gi].items || []
      for (let ii = 0; ii < items.length; ii += 1) {
        if (items[ii].planId === planId && items[ii].time === time) return { gi: gi, ii: ii }
      }
    }
    return null
  },

  feedbackText(first, total) {
    const statusText = first.row.statusText
    const act = first.act
    const res = first.res
    const more = total > 1 ? '（这一顿 ' + total + ' 味药一起记下了）' : ''
    if (first.undone) return '已恢复成「待吃」，可以重新点'
    if (first.row.revised) return '已更正为「' + statusText + '」（' + first.row.confirmedText + ' 记下）'
    if (act === 'taken') {
      // 已吃回补额度（工程基线 §4：taken 回补 1）：
      // 老人端不展示「额度」字样（F-D12），以「给我发提醒」的机会数呈现
      const back = res && res.quotaBack
      const tail = back > 0 ? '今天又多了 ' + back + ' 次「给我发提醒」的机会' : ''
      return '已记下了！' + more + tail
    }
    if (act === 'snooze') {
      const at = res && res.nextRemindAt ? String(res.nextRemindAt).slice(11, 16) : ''
      return at ? '15 分钟后提醒您（' + at + '）' + more : '15 分钟后再提醒您' + more
    }
    if (act === 'skipped') return '已跳过，这次不算漏服'
    return '记下了' + more
  },

  showFeedback(text) {
    if (!text) return
    // 大字提示条（原先是 2 秒小字 toast + 3.5 秒文字条两套；老人看不清 toast，只留大字条）
    tip.show(this, text, 'info')
  }
})
