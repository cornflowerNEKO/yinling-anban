// pages/family/medicine —— 设计⑤「家庭药箱 · 余量库存」（子女端 tabBar 页，不画返回箭头）
// 2026-11-03：列表改成**家庭级药箱**——药按全家取（api.medicine.list() 不传 elderId），
// 每张卡上标出「给谁吃」；分配（把药挂到某位家人身上）不在本页做，编辑页负责。
//
// 与档案解耦（2026-11-04 用户要求）：药品与档案是**可以分开管理**的两件事，
// 所以本页不读「当前家人」、切换家人不重读、没有档案也照常增删改。
// 家人只通过「给谁吃」（药的 elderIds / 计划）这条关联参与用药 —— 那是关联，不是依赖：
//   · 取数：medicine.list / inventory.list / inventory.lowStock 全都不传 elderId；
//   · api.elder.list 只服务顶部那条"还没建档"提示，失败也只表示"不知道"，不拦页面；
//   · 跳编辑页不再带 elderId —— 从家庭级页面加药，不该替用户决定给谁吃。
const api = require('../../api/index')
const auth = require('../../utils/auth')
const router = require('../../utils/router')
const util = require('../../utils/util')
const dbVersion = require('../../utils/dbVersion')

// 与档案页同一套兜底窗口：超过这个时间无条件刷新一次，免得别的页面改了药还停在旧数据上
const STALE_MS = 30000

// 每日用量（片/粒）：只做「剂量原文里的数字 × 每日次数」这一层换算，
// 不做单位换算、不猜包装总量（F-C01：界面不改写医生给的剂量）。
// times 为空（还没排时间）时返回 0，调用方按「算不出来」处理。
// 吃这盒药的人数：只数**启用中**的分配（停用的不消耗库存）。
// 与库存页保持同一口径，否则同一份数据在两页会显示「还剩 10 天 / 5 天」（2026-11-03）。
function eaterCount(med) {
  const list = (med && med.eaters) || []
  return Math.max(1, list.length)
}

function unitsPerDay(med) {
  const times = (med && med.times) || []
  const num = parseFloat(String((med && med.dose) || '').replace(/[^0-9.]/g, ''))
  if (!times.length || !isFinite(num) || num <= 0) return 0
  return times.length * num * eaterCount(med)
}

// 约剩天数：余量 ÷ 每日用量，向下取整。只能算「约」，算不出来就不显示天数。
function daysLeft(stock, perDay) {
  if (!perDay || perDay <= 0) return -1
  const n = Number(stock)
  if (!isFinite(n)) return -1
  return Math.floor(n / perDay)
}

// 「给谁吃」里的名字：按 elderId 去重（同一个人不该出现两次），保持服务端给的顺序。
// 返回空数组 = 这药还在药箱里、没分配给任何家人，调用方用弱化样式写「还没分配给家人」。
function eaterNames(med) {
  const seen = {}
  const names = []
  ;((med && med.eaters) || []).forEach(function (e) {
    const name = (e && e.elderName) || ''
    if (!name) return
    const key = (e && e.elderId) || name
    if (seen[key]) return
    seen[key] = true
    names.push(name)
  })
  return names
}

// 规格行：设计稿里的「类别（降压/降糖/降脂/补钙）」在数据模型里没有对应字段，
// 这里不编造类别，只用 spec + 真实剂量/次数拼「规格 · 每日N次，每次X」。
function specLine(med) {
  const times = (med && med.times) || []
  const doseText = util.joinDose(med && med.dose, med && med.unit)
  const useText = times.length && doseText ? '每日' + times.length + '次，每次' + doseText : '还没排时间'
  return [(med && med.spec) || '规格未填', useText].join(' · ')
}

// 到期标签上的短日期：2026-10-26 → 10/26；只填到月份（2026-09）就写 09月
function shortDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/)
  if (!m) return String(value || '')
  return m[3] ? m[2] + '/' + m[3] : m[2] + '月'
}

Page({
  data: {
    loading: true,
    // 未登录（游客）：只影响空态文案与按钮去向（见 onShow）
    guest: false,
    // 默认「不知道」而不是 false：只有档案接口真的回了空列表才算没有档案。
    // 请求失败/还没回来时保持 true，页面就不会谎报「还没有家人档案」。
    hasElder: true,
    medicines: [],
    // 统计条三格：总数来自药品列表，后两格用服务端自己的告警清单口径（low-stock）
    totalCount: 0,
    // 待补全（没排时间 / 还没分配给家人）的条数：两种情况都没有用药计划 → 老人端不会有提醒
    pendingCount: 0,
    lowCount: 0,
    expiringCount: 0,
    netError: false
  },

  onLoad() {
    this.loadSeq = 0
    this._dead = false
    // 首帧在途标记（t2 P6）：onLoad 与紧随其后的 onShow 会各拉一次，
    // 前一次的响应被 seq 丢弃——白跑一趟。首帧在途时 onShow 直接返回。
    this._booting = true
    this.load()
  },

  onShow() {
    if (this._booting) return
    // 未登录（2026-10-20 审核整改）：不跳登录页、不静默登录，只把空态换成"登录后查看"。
    // 页面头部与入口照常显示，用户想用就点空态上的按钮（登录页可返回）。
    if (!auth.isLogged()) {
      this.setData({ guest: true, loading: false, netError: false, hasElder: false })
      return
    }
    if (this.data.guest) this.setData({ guest: false })
    // 与档案解耦（2026-11-04 用户要求）：药箱是家庭级的，首页换家人不改变这一页的数据，
    // 所以这里不再跟随「当前家人」、也不因为换人整页重读一遍。
    // 只有「数据真的动过」（dbVersion 变了）或缓存过期才重读。
    const fresh = this._seenVersion === dbVersion.get() && Date.now() - (this._loadedAt || 0) < STALE_MS
    if (this._loadedAt && fresh) return
    this.load(true)
  },

  onUnload() {
    // 卸载后在途回调不许再 setData（t2 P8）
    this._dead = true
  },

  onRetryNet() {
    return this.load()
  },

  // silent=true：已有内容时不再亮 loading（tab 来回切不该白一下）
  load(silent) {
    // 未登录一律不发请求（2026-10-20 真机 401 修复）：
    // 这是**唯一**的数据入口，守卫放这里才盖得住 onLoad / onShow / 下拉刷新 / 重试所有路径。
    // 之前只挡了 onShow，而「药品 / 用药」的 onLoad 会直接调 load() —— 游客点开 tab 就是一条 401。
    if (!auth.isLogged()) {
      this._booting = false
      // 同时清掉上一位登录用户留下的内容（2026-11-04）：登出后 data 里还挂着别人的药名，
      // 一旦有别的入口直接打开本页（不经过 reLaunch），游客会看到别人的药箱。
      this.setData({
        guest: true, loading: false, netError: false, hasElder: false,
        medicines: [], totalCount: 0, pendingCount: 0, lowCount: 0, expiringCount: 0
      })
      return Promise.resolve()
    }
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1)
    if (!silent || !this.data.medicines.length) this.setData({ loading: true })
    const done = () => {
      this._booting = false
    }
    const fail = () => {
      this._booting = false
      if (seq !== this.loadSeq || this._dead) return
      this.setData({ loading: false, netError: true })
    }
    // 药箱取数完全不依赖档案（2026-11-04 用户要求）：药品/库存都是家庭级的，
    // 有没有建档、当前家人是谁，都不影响这三条请求，也绝不等档案接口先回来。
    const fetchAll = Promise.all([
      // 药品清单是「全家」口径：不传 elderId，服务端回全家的药 + 每种的 eaters（给谁吃）。
      // 服务端刻意保留了「传 elderId 也仍能用」的兼容，本页不传。
      api.medicine.list(),
      // 库存与低库存清单也是家庭级（2026-11-03：一盒药谁吃都从这盒扣），同样不传 elderId。
      api.inventory.list(),
      // 统计条与通知链路共用服务端这份「低库存/临期」清单
      api.inventory.lowStock()
    ]).then((r) => {
      if (seq !== this.loadSeq || this._dead) return
      this.applyData(r[0], r[1], r[2])
    }, fail)

    // 档案另开一条支线：只决定顶上挂不挂那条"还没建档"的提示。
    // 它慢、它失败，都只是少一行提示 —— 不拖住药箱，也不谎报"你还没建档"
    // （旧写法在这里为了拿一个 elderId 先等档案接口，网络一卡整页就空着）。
    this.probeElder(seq)
    return fetchAll.then(done, done)
  },

  // 有没有家人档案：只服务顶部提示条，与药箱取数并行、互不阻塞。
  // 只有"请求成功且一份档案都没有"才算没有；未登录/网络异常一律当作"不知道"。
  probeElder(seq) {
    const that = this
    return api.elder.list().then(function (res) {
      if (seq !== undefined && (seq !== that.loadSeq || that._dead)) return
      that.setData({ hasElder: !!((res && res.list) || []).length })
    }, function () {})
  },

  applyData(medRes, invRes, lowRes) {
    const meds = (medRes && medRes.list) || []
    const invs = (invRes && invRes.list) || []
    const lowList = (lowRes && lowRes.list) || []
    const invByMed = {}
    invs.forEach(function (i) {
      // key 一律 String（2026-11-04）：历史数据里 medicineId 存成数字时，
      // 裸 key 配不上 m.id → 页面说「未管理库存」，库存页却明明白白写着 42 片。
      const key = String(i.medicineId || '')
      const prev = invByMed[key]
      // 一药一条（2026-11-04 修）：服务端读接口已按药收敛，这里再兜一层。
      // 旧写法是"后写者赢"，历史脏数据（同一药两条库存）时取到的那条
      // 未必是库存页显示的那条 —— 两页各显示一个数字，用户不知道信哪个。
      // 口径与库存页、扣减链路一致：家庭级那条（elderId 为空）优先，否则保留先来的。
      const better = prev && !(prev.elderId && !i.elderId)
      if (better) return
      if (key) invByMed[key] = i
    })

    const rows = meds.map(function (m) {
      const inv = invByMed[String(m.id || '')] || null
      // 没录过库存、或余量留空 = 未管理库存（F-E01）：如实写「未管理库存」，不显示成 0
      const managed = !!(inv && inv.managed)
      const unit = (inv && inv.unit) || m.unit || '片'
      const threshold = inv ? inv.lowThreshold : ''
      const thresholdText = managed && threshold !== '' && threshold !== null && threshold !== undefined
        ? threshold + ' ' + unit
        : ''
      const days = managed ? daysLeft(inv.stock, unitsPerDay(m)) : -1
      const tight = !!(inv && (inv.low || inv.expired))

      let tagText = ''
      let tagKind = ''
      if (!managed) {
        tagText = '未管理库存'
        tagKind = 'plain'
      } else if (inv.expired) {
        tagText = '已过期'
        tagKind = 'danger'
      } else if (inv.low) {
        tagText = '库存紧张'
        tagKind = 'low'
      } else if (inv.expiring) {
        tagText = '到期 ' + shortDate(inv.expiredAt)
        tagKind = 'exp'
      }

      // 余量进度条以 lowThreshold（低于它就提醒）为基准：条越短越接近提醒线。
      // 包装总量在数据模型里没有字段（spec 是自由文本），所以不拼「4 / 28」这种分母。
      const ratio = managed && threshold ? Math.max(4, Math.min(100, Math.round(Number(inv.stock) / Number(threshold) * 100))) : 0

      // 「待补全」：从拍照识药入库的药只有名字（剂量/单位/时间都空），
      // 没有 time 就没有用药计划 → 老人端永远不会收到提醒。
      // 光在规格行写一句「还没排时间」太轻（灰字，容易滑过去），这里给一个显式标记 + 顶部计数。
      // 判定只看这味药自己的 times（家庭药箱里 times 是药级字段，eaters 各自的时间另算）。
      const needsSetup = !((m.times || []).length)
      // 「还没分配给家人」：eaters 为空 = 药在箱子里，但谁都没吃 → 也不会有人被提醒。
      // 这是「待分配」，不是错误，卡片上用弱化小字写，顶部横幅里合并计数。
      const names = eaterNames(m)
      const unassigned = !names.length

      return Object.assign({}, m, {
        specLine: specLine(m),
        needsSetup: needsSetup,
        needsAttention: needsSetup || unassigned,
        unassigned: unassigned,
        // 「给 张阿姨、李叔 吃」里的名字部分；为空时 wxml 走「还没分配给家人」
        eaterText: names.join('、'),
        tagText: tagText,
        tagKind: tagKind,
        // 注：原先这里还带 invId，供底部「盘点余量」跳库存表单用；
      // 该入口已移除（改为「药品详情」，余量统一由库存管理页管），字段随之删掉。
        managed: managed,
        tight: tight,
        ratio: ratio,
        stockText: managed ? inv.stock + ' ' + unit : '未管理库存',
        thresholdText: thresholdText,
        daysText: days >= 0 ? days + ' 天' : '',
        expiredText: inv && inv.expiredAt ? inv.expiredAt : ''
      })
    })

    this.setData({
      loading: false,
      netError: false,
      // hasElder 由 probeElder 单独写（有没有档案只影响顶部提示条），这里不碰
      medicines: rows,
      totalCount: meds.length,
      // 待补全数量：顶部横幅用（0 时整条不出现）。没排时间、或还没分配给家人都算
      // ——两种情况老人端都收不到提醒，横幅文案里一并说明。
      pendingCount: rows.filter(function (r) {
        return !!r.needsAttention
      }).length,
      // 统计条只数**卡片上真的能看到的那几味药**（2026-11-04 白盒复核抓出 D4）：
      // 旧写法用 lowStock 接口的原始行数，而主表是药品维度 —— 已被收敛掉的重复行、
      // 药品已删的孤儿行都不在卡片上，于是「库存不足 2」但列表里一个红标都没有。
      // 现在与卡片同源：只数 managed 且 low / expiring 的行，与库存页口径一致。
      lowCount: rows.filter(function (r) {
        return !!r.managed && !!r.tight && !!(r.tagKind === 'low')
      }).length,
      expiringCount: rows.filter(function (r) {
        return !!r.managed && (r.tagKind === 'exp' || r.tagKind === 'danger')
      }).length
    })
    this._seenVersion = dbVersion.get()
    this._loadedAt = Date.now()
  },

  // 空态按钮：游客 → 去登录；已登录 → 去建档
  onEmptyAction() {
    if (this.data.guest) {
      router.navigateTo('/pages/consent/login')
      return
    }
    this.goBind()
  },

  goBind() {
    router.navigateTo('/pages/family/bind')
  },

  // 库存管理页：余量与有效期在这一页横向看全，不必逐个药点「盘点余量」
  // 库存页/编辑页都不带 elderId（2026-11-04）：这两页管的是家庭级的药与余量，
  // 与"当前是谁"无关；带过去反而会让人以为数据是按家人筛的。
  goInventoryPage() {
    router.navigateTo('/pages/family/inventory')
  },

  goAdd() {
    // from=medicine：保存后回本页。用户报过「添加后会刷新页面回到主页」——
    // 根因是保存后用 navigateBack，栈里没有上一页时被兜底成 reLaunch 首页。
    router.navigateTo('/pages/family/edit', { type: 'medicine', from: 'medicine' })
  },

  editUrl(params) {
    return router.navigateTo('/pages/family/edit', params)
  },

  // 点药品卡 / 点「药品详情 ›」：改药名/规格/剂量/时间（edit 页medicine 表单）
  // 两者进的是同一个表单——原先底部那行写「盘点余量」却也跳这里，
  // 文案与去向不一致，已按用户要求改成「药品详情」。
  goEdit(e) {
    const ds = e.currentTarget.dataset
    if (!ds.id) return
    this.editUrl({ type: 'medicine', id: ds.id, from: 'medicine' })
  },

  // 顶部「待补全」横幅的动作：直接打开第一个还要补的药（不用自己去列表里找）。
  // 先挑没排时间的（缺计划更急），没有再挑还没分配给家人的。
  onFixPending() {
    const list = this.data.medicines || []
    const first = list.filter(function (m) { return !!m.needsSetup })[0] ||
      list.filter(function (m) { return !!m.needsAttention })[0]
    if (!first) return
    this.editUrl({ type: 'medicine', id: first.id, from: 'medicine' })
  },

  // 空处理器：只拦冒泡，不做事。见 inventory.js 里的同名方法与详细说明。
  noop() {},

  // 注：原先的 goInventory（跳 edit 页 type=inventory 盘点表单）已随文案改为
  // 「药品详情」一并移除——余量与有效期现在统一由「库存管理」页管
  // （pages/family/inventory，含行内加减与本表单入口），这里再开一个同目标的
  // 入口只会让人以为两处改的是不同的东西。
  //
  // 注：扫码添加（onScanAdd / showScanTip）已按用户要求删除。
  // 本地没有条码库，扫出来也只能如实说「没这个条码的资料」，给不了实际价值，
  // 却让人以为有条更快的路。主入口改为页面底部的「＋ 添加药品」。
  // 原实现留档（供日后真接条码库时参考）：
  //   wx.scanCode({ scanType: ['barCode','qrCode'], success/fail → 如实告知无本地条码库 })
})
