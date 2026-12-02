// pages/family/inventory —— 库存管理（子女端独立页，非 tabBar 页）
//
// 存在的理由（用户反馈：库存管理页没有）：改动库存原先只能从「药品」tab 里
// 点**单个药**的「盘点余量」进表单，一屏看不到全家的余量状况，也不知道
// 哪几盒该补、哪几盒快过期。本页把这些横向摆平：一屏看清统计、按告警分组、
// 行内直接加减余量（按一次常用剂量加/减 1），点行进完整盘点表单。
//
// 口径是「家庭药箱」（2026-11 改）：家里常常一盒药两位老人一起吃，
// 按「当前家人」分账会算成两份余量、告警也跟着重复。所以本页只认家庭：
//   · api.inventory.list  → 全家库存（不传 elderId；含 managed / low / expiring / expired 装饰字段）
//   · api.medicine.list   → 全家药品（不传 elderId；把「还没录库存的药」也列出来，否则永远补不齐）
//   · api.elder.list      → **只**用来判断「要不要挂一条还没建档的提示」，不参与取数、不阻断页面
// 服务端按药的归属定库存归属，create 也不再需要 elderId。
//
// 与档案解耦（2026-11-04 用户要求）：药品与库存是可以**单独管理**的两件事，
// 档案只通过「给谁吃」这条关联参与家人的用药。所以本页：
//   · 不读「当前家人」，切换家人不影响这一页（数据一次也不重读）；
//   · 没有档案时照常列出、照常加减库存，只在顶部挂一行「先记在药箱里」的提示；
//   · 档案接口失败 = 不知道有没有档案 → 不挂提示，也不谎报「还没有家人档案」。
// 「约剩几天」沿用药品页同一层换算（F-C01）：剂量原文数字 × 每日次数 × 吃的人数，不做单位换算。
const api = require('../../api/index')
const router = require('../../utils/router')
const dbVersion = require('../../utils/dbVersion')
const auth = require('../../utils/auth')

// 与药品页同一套兜底窗口：超过这个时间无条件刷新，免得别的页面改了药还停在旧数据上
const STALE_MS = 30000
// 加减的步进：一次一单位。对分装的药（半片）仍可进表单改成 0.5 步进。
const STEP = 1

// 吃这盒药的人数：家庭药箱常常多人共用，算「约剩天数」必须乘上人数。
// 兼容 eaters 是数字（人数）或数组（名单）两种回法，缺失按 1 人算。
function eaterCount(med) {
  const eaters = med && med.eaters
  if (Array.isArray(eaters)) {
    // 只数启用中的（服务端已把停用的挪到 paused，这里再兜一层，防止老接口回全量）
    const active = eaters.filter(function (e) { return !e || e.enabled !== false })
    return active.length || 1
  }
  const n = Number(eaters)
  return isFinite(n) && n > 0 ? n : 1
}

// 每日用量（片/粒）：剂量原文里的数字 × 每日次数 × 吃的人数。
// 不乘人数会把共用一盒的药算成「还剩两倍天数」，提醒就晚了。
// 剂量原文缺失时（新接口不再回 dose）按「一次一单位」兜底；
// times 为空（还没排时间）时返回 0，调用方按「算不出来」处理，不显示天数。
function unitsPerDay(med) {
  const times = (med && med.times) || []
  if (!times.length) return 0
  const num = parseFloat(String((med && med.dose) || '').replace(/[^0-9.]/g, ''))
  const perDose = isFinite(num) && num > 0 ? num : 1
  return times.length * perDose * eaterCount(med)
}

// 约剩天数：余量 ÷ 每日用量，向下取整。算不出来返回 -1，调用方按「不显示」处理。
function daysLeft(stock, perDay) {
  if (!perDay || perDay <= 0) return -1
  const n = Number(stock)
  if (!isFinite(n)) return -1
  return Math.floor(n / perDay)
}

// 到期标签上的短日期：2026-10-26 → 10/26；只填到月份（2026-09）写 09月
function shortDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/)
  if (!m) return String(value || '')
  return m[3] ? m[2] + '/' + m[3] : m[2] + '月'
}

// 剩余步进对齐 0.5（与 edit 表单的校验一致），避免页面上加出 3.3 这种下次提交会被拒的数
function toStep(value) {
  const n = Number(value)
  if (!isFinite(n)) return 0
  return Math.round(n * 2) / 2
}

// 一行 = 一条库存记录（inv）＋ 它对应的药品（med，可能为空：库存还在但药品清单没回）
// 或者只有药品、还没有任何库存记录（inv 为空）= 未管理库存。
// 告警口径全部取服务端的装饰字段，页面只负责摆放。
function buildRow(inv, med) {
  // 退化行（2026-11-04 白盒复核抓出）：库存记录存在、但 medicineId 是空的
  // （迁移/早期 bug 留下的残缺数据）。以前这里直接 return null → 这条余量在页面上
  // **彻底不存在**，而服务端 inventory/list 还会把它算进 low-stock，通知点进来同样看不到东西，
  // 用户既看不懂也删不掉。现在按「药品已删除」同一套处理：给它一行 + 删除出口，
  // medId 用库存 id 兜底（page 侧靠 data-med-id 定位到这一行，兜底 id 保证唯一、不与真药撞）。
  const medId = (inv && inv.medicineId) || (med && med.id) || (inv && inv.id ? '__orphan_' + inv.id : '')
  if (!medId) return null

  // 没录过库存、或余量留空 = 未管理库存（F-E01）：如实写「未管理库存」，不显示成 0
  const managed = !!(inv && inv.managed)
  const unit = (inv && inv.unit) || (med && med.unit) || '片'
  const threshold = inv ? inv.lowThreshold : ''
  const hasThreshold = managed && threshold !== '' && threshold !== null && threshold !== undefined
  const days = managed ? daysLeft(inv.stock, unitsPerDay(med)) : -1
  const expired = !!(inv && inv.expired)
  const low = !!(inv && inv.low)
  const expiring = !!(inv && inv.expiring)
  // 孤儿库存（2026-11-04 补）：药品已被删掉、库存还留着 —— 服务端 decorateInventory 给了
  // orphaned 标记，页面此前完全没用它，用户会看到一条名叫「未知药品」的库存，
  // 点进去编辑页也找不到对应药品，等于一条既看不懂也删不掉的脏数据。
  // 这里标出来并给一个行内删除入口（不能直接过滤掉：那会让这条余量彻底无处可查）。
  // ⚠️ 必须在下面 if (orphaned) 之前声明：写成 const 且放在后面会命中 TDZ，
  // buildRow 对任何输入都抛 ReferenceError，整页停在 loading（2026-11-04 白盒复核抓出）。
  // 没 medicineId 的退化行同样算孤儿：它同样"没有药可以点进去补"，同样只能删
  const orphaned = !!(inv && (inv.orphaned || !inv.medicineId))

  let tagText = ''
  let tagKind = ''
  if (orphaned) {
    tagText = '药品已删除'
    tagKind = 'plain'
  } else if (!managed) {
    tagText = '未管理库存'
    tagKind = 'plain'
  } else if (expired) {
    tagText = '已过期'
    tagKind = 'danger'
  } else if (low) {
    tagText = '库存紧张'
    tagKind = 'low'
  } else if (expiring) {
    tagText = '到期 ' + shortDate(inv.expiredAt)
    tagKind = 'exp'
  }

  // 进度条以 lowThreshold（低于它就提醒）为基准。
  // 包装总量在数据模型里没有字段（spec 是自由文本），所以不拼「4 / 28」这种分母。
  const ratio = managed && hasThreshold
    ? Math.max(4, Math.min(100, Math.round(Number(inv.stock) / Number(threshold) * 100)))
    : 0

  return {
    medId: medId,
    invId: inv ? inv.id : '',
    // 退化行（没有 medicineId）连加减都不能给：onStep 会拿这个假 medId 去 create，
    // 服务端只会回「未找到该药品」。这种行唯一有意义的动作是删掉它。
    raw: !!(inv && !inv.medicineId),
    orphaned: orphaned,
    name: orphaned
      ? ((inv && inv.medicineName) && inv.medicineName !== '未知药品' ? inv.medicineName : '药品已删除')
      : ((inv && inv.medicineName) || (med && med.name) || ''),
    unit: unit,
    managed: managed,
    expired: expired,
    low: low,
    expiring: expiring,
    tagText: tagText,
    tagKind: tagKind,
    ratio: ratio,
    // 数字与单位分开存：加减时只改数字，单位单独提交（契约里 stock 与 unit 是两个字段）
    stockNum: managed ? Number(inv.stock) : '',
    stockText: managed ? inv.stock + ' ' + unit : '未管理库存',
    thresholdText: hasThreshold ? threshold + ' ' + unit : '',
    daysText: days >= 0 ? days + ' 天' : '',
    expiredText: inv && inv.expiredAt ? shortDate(inv.expiredAt) : ''
  }
}

Page({
  data: {
    loading: true,
    // 未登录（游客）：只影响空态文案与按钮去向，不跳登录页、不静默登录（2026-11-04 补）
    guest: false,
    netError: false,
    // 家里有没有建档：只决定顶部是否挂一条「还没建档」的提示条。
    // 库存是家庭级的、药箱可以脱离档案单独管理，所以它**不许**阻断数据（2026-11-04 去耦合）。
    hasElder: true,
    // 分组后的清单：先告警（要处理），后正常（不用管）。老人/家人第一眼看到要办的事。
    alertList: [],
    normalList: [],
    totalCount: 0,
    lowCount: 0,
    expiringCount: 0,
    // 正在保存的行 id：这行的加减按钮置灰并显示「存…」，防连点（与 today 页 submitGuard 同源思路）
    savingId: ''
  },

  // options.elderId 只为兼容老入口（档案页/通知跳进来时会带），本页不按它筛数据，
  // 也不再据此判断有没有档案 —— 库存与档案是两件可以分开管的东西。
  onLoad() {
    this.loadSeq = 0
    this._dead = false
    // 首帧在途标记：onLoad 与紧随其后的 onShow 会各拉一次，前一次响应被 seq 丢弃——白跑一趟。
    // 首帧在途时 onShow 直接返回。
    this._booting = true
    this.load()
  },

  onShow() {
    if (this._booting) return
    // 未登录（2026-11-04 补，与药品页同口径）：库存页以前没有 guest 分支，
    // 401 被当成网络故障 → 用户看到「网络不太好，再试一次」，空态还劝他「先去录入第一种药」。
    // 这里只把空态换成"登录后查看"，页面头部照常显示，按钮点进去才到登录页。
    if (!auth.isLogged()) {
      this.setData({ guest: true, loading: false, netError: false })
      return
    }
    if (this.data.guest) this.setData({ guest: false })
    // 与档案解耦（2026-11-04）：这里不读「当前家人」。库存是家庭级的，
    // 在首页换了家人，这一页的数字不会变，也就不该因为换人而整页重读一遍。
    // 只有「数据真的动过」（dbVersion 变了）或缓存过期才重读。
    const fresh = this._seenVersion === dbVersion.get() && Date.now() - (this._loadedAt || 0) < STALE_MS
    // 加载成功过（_loadedAt 有值）且数据没动过才跳过；从没加载成功过就一定要重试
    if (this._loadedAt && fresh) return
    this.load(true)
  },

  onUnload() {
    this._dead = true
  },

  onRetryNet() {
    return this.load()
  },

  // silent=true：已有内容时不再亮 loading（从别的页返回不该白一下）
  load(silent) {
    // 未登录一律不发请求（与药品页同一道守卫）：本页是库存的**唯一**数据入口，
    // 守卫放这里才盖得住 onLoad / onShow / 下拉刷新 / 重试所有路径，
    // 否则游客点开就是两条 401、还会被 fail 分支说成"网络不好"。
    if (!auth.isLogged()) {
      this._booting = false
      // 同时清掉上一位登录用户留下的行（2026-11-04）：登出后 data 里还挂着别人的药名与余量。
      this.setData({
        guest: true, loading: false, netError: false,
        alertList: [], normalList: [], totalCount: 0, lowCount: 0, expiringCount: 0
      })
      return Promise.resolve()
    }
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1)
    if (!silent || !this.data.alertList.length) this.setData({ loading: true })
    const done = () => { this._booting = false }
    const fail = () => {
      this._booting = false
      if (seq !== this.loadSeq || this._dead) return
      this.setData({ loading: false, netError: true })
    }
    // 家庭级：两个列表都不传 elderId，服务端按家庭回全家的药与全家的库存。
    // 取数完全不依赖档案 —— 有没有建档、当前家人是谁，都不影响这两条请求（2026-11-04）。
    // 档案另开一条支线（probeElder）：它慢、它失败，都只是少一行提示，绝不拖住下面的数字。
    this.probeElder(seq)
    return Promise.all([
      api.inventory.list(),
      api.medicine.list()
    ]).then((r) => {
      if (seq !== this.loadSeq || this._dead) return
      this.applyData(r[0], r[1])
    }, fail).then(done, done)
  },

  // 有没有家人档案：只影响顶部那一行提示条，与库存/药品的取数完全并行、互不阻塞。
  // 只有「请求成功且确实一份档案都没有」才判定为「没有档案」；
  // 未登录、网络异常、接口报错一律当作「不知道」——此时不挂提示，
  // 免得把一次网络故障说成「你还没建档」（旧写法就是在这里把整页清空的）。
  probeElder(seq) {
    const that = this
    return api.elder.list().then(function (res) {
      if (seq !== undefined && (seq !== that.loadSeq || that._dead)) return
      const list = (res && res.list) || []
      that.setData({ hasElder: list.length > 0 })
    }, function () {})
  },

  // invRes：api.inventory.list()（全家库存）；medRes：api.medicine.list()（全家药品）
  // 注意：这里不碰 hasElder —— 「有没有档案」由 probeElder 单独管，
  // 免得两个异步谁后到谁说了算，出现「明明没档案却把提示条盖掉」。
  applyData(invRes, medRes) {
    const invs = (invRes && invRes.list) || []
    const meds = (medRes && medRes.list) || []

    const medById = {}
    meds.forEach(function (m) { medById[m.id] = m })

    // 以库存为主表：**一味药一行**；再用药品清单补上「一次库存都没录过」的药，
    // 否则未管理的药永远进不了本页，也就永远补不齐（F-E01）。
    // 一药一条是硬要求（2026-11-04 修）：历史脏数据可能给同一个药留了多条库存，
    // 原样逐条渲染会让同一味药出现两行（一行 20 一行 3），而药品页只显示其中一个数字，
    // 用户不知道信哪个。口径与药品页、扣减链路一致：家庭级那条（elderId 为空）优先。
    const invByMed = {}
    invs.forEach(function (inv) {
      const key = String(inv.medicineId || '')
      if (key) {
        const prev = invByMed[key]
        if (prev && !(prev.elderId && !inv.elderId)) return
      }
      invByMed[key || ('__raw' + inv.id)] = inv
    })
    const rows = []
    const hasInv = {}
    Object.keys(invByMed).forEach(function (key) {
      const inv = invByMed[key]
      const med = medById[inv.medicineId] || null
      hasInv[inv.medicineId] = true
      const row = buildRow(inv, med)
      if (row) rows.push(row)
    })
    meds.forEach(function (m) {
      if (hasInv[m.id]) return
      const row = buildRow(null, m)
      if (row) rows.push(row)
    })

    // 分组：有过期 / 库存紧张 / 临期 / 没录库存的进「要处理」，其余进「正常」。
    // 没录库存也算「要处理」——补齐余量是本页存在的意义，不能让它躺在正常区里没人看见。
    const isAlert = function (r) {
      return r.expired || r.low || r.expiring || !r.managed || r.orphaned
    }

    // 统计条只数**页面上真的能看到的那几行**（2026-11-04 白盒复核抓出）：
    // 旧写法直接遍历原始 invs，而列表已经按药收敛成一条 —— 历史脏数据里被收敛掉的
    // 重复行、或没有 medicineId 的退化行，会让统计条写「库存不足 2」而下面一行告警都没有，
    // 用户以为漏了东西却找不到。现在统一从 rows 数，与「要处理」分组同源。
    const shownInvs = rows.map(function (r) { return r.invId }).filter(Boolean)
      .map(function (id) {
        return invs.filter(function (i) { return String(i.id == null ? '' : i.id) === String(id == null ? '' : id) })[0]
      }).filter(Boolean)

    this.setData({
      loading: false,
      netError: false,
      // 统计条与告警分组都用库存记录上的服务端装饰字段，页面侧不另算一套阈值
      alertList: rows.filter(isAlert),
      normalList: rows.filter(function (r) { return !isAlert(r) }),
      totalCount: rows.length,
      lowCount: shownInvs.filter(function (i) { return !!i.low }).length,
      expiringCount: shownInvs.filter(function (i) { return !!i.expiring || !!i.expired }).length
    })
    this._seenVersion = dbVersion.get()
    this._loadedAt = Date.now()
  },

  // 空处理器：只用来「拦住冒泡」，不做事。
  // 加减号那组按钮的父容器用 catchtap="noop" 拦住行的 bindtap="goEdit"——
  // 否则点一下加减号会同时触发行跳转，直接跳去盘点表单（用户报「点加减号跳首页」）。
  // 早期这里错写成 catchtap="goEdit"：catchtap 本身也会触发自己绑定的方法，
  // 于是拦冒泡的同时把自己跳走了。现在由内部两个按钮的 bindtap=onStep 单独处理。
  noop() {},

  // 行内加减余量：走 api.inventory。
  // 有库存记录（invId 非空）→ update；没有库存记录 → create（必填项只有 medicineId）。
  // 家庭级改造后两者都不再传 elderId：服务端按药的归属定这条库存属于谁。
  // 逐行独立结算：失败只把这行恢复原值并说出来，不影响其它行，也不整页白屏。
  onStep(e) {
    const ds = e.currentTarget.dataset
    // 游客态：onShow 已把列表清空，正常点不到任何一行。这道守卫只防「登录态中途失效 + 旧行残影」
    // ——那时静默 return 等于白按一下，用户不知道要先登录。与药品页「游客零请求」同口径。
    if (this.data.guest) {
      wx.showToast({ title: '登录后才能记录余量', icon: 'none' })
      return
    }
    if (!ds.medId || this.data.savingId) return
    const dir = Number(ds.dir)
    if (!dir) return

    const list = this.data.alertList.concat(this.data.normalList)
    const row = list.filter(function (r) { return r.medId === ds.medId })[0]
    if (!row) return
    // 退化行（库存还在、药品记录没了）：没有真正的 medicineId 可以新建，加减只会报错，
    // 界面上也已把加减按钮藏起来；这里再挡一道，防止误触。
    if (row.raw) {
      wx.showToast({ title: '这味药已经不在药品清单里了', icon: 'none' })
      return
    }

    const that = this

    // 从没录过余量的药：第一次点「+」按 1 起算（等于「有一盒」，比要求家人先想清楚余量更省事）
    const base = row.managed ? Number(row.stockNum) : 0
    const next = toStep(base + dir * STEP)
    if (next < 0) {
      // 减到负数没有意义：说清楚，而不是悄悄停在 0 让人以为已经减掉了
      wx.showToast({ title: '余量已经是 0 了', icon: 'none' })
      return
    }

    // lowThreshold 留空（''）就是「按 3 天量自动算」，由服务端兜底，这里不补 0
    const payload = {
      stock: next,
      unit: row.unit,
      lowThreshold: row.thresholdText ? Number(row.thresholdText.replace(/\s.*$/, '')) : '',
      operatorName: '子女'
    }

    this.setData({ savingId: row.medId })

    const save = row.invId
      ? api.inventory.update(row.invId, payload)
      : api.inventory.create(Object.assign({ medicineId: row.medId }, payload))

    save.then(
      function () {
        if (that._dead) return
        that.setData({ savingId: '' })
        // 库存变了要让**别的页面**也知道：药品页/首页有 30 秒缓存门，
        // 不 bump 的话返回药品页仍显示旧余量和旧的"缺药"计数（2026-11-02 修）
        dbVersion.bump()
        // 成功后整页重读：进度条、剩余天数、分组归属都由服务端口径决定，
        // 页面侧不重算（少一套算法就少一处口径漂移）
        that.load(true)
      },
      function (err) {
        if (that._dead) return
        that.setData({ savingId: '' })
        wx.showToast({
          title: String((err && err.message) || '没存上，请再试一次').slice(0, 30),
          icon: 'none'
        })
      }
    )
  },

  // 点整行：进盘点表单（有效期、提醒阈值这些行内放不下的字段在那边）
  // 只带药品 id（表单靠它关联到「哪盒药」）+ 库存 id；库存归属由服务端按药的归属定，
  // 不再往后传 elderId —— 这条余量属于全家，不属于某位家人（2026-11-04）
  goEdit(e) {
    const ds = e.currentTarget.dataset
    // 退化行（库存还在、药品没了）没有「哪盒药」可以盘点：点进去也只是一张
    // 填不了药名的空表，保存还会被服务端拒。这一行只保留「删掉这条」这一个动作。
    const id = ds['inv-id']
    if (id) {
      const row = this.data.alertList.concat(this.data.normalList).filter(function (r) {
        return r.invId === id
      })[0]
      if (row && row.raw) {
        wx.showToast({ title: '这味药已经不在药品清单里了，可以删掉这条余量', icon: 'none' })
        return
      }
    }
    const params = { type: 'inventory', from: 'inventory' }
    if (id) params.id = id
    else params.medicineId = ds['med-id']
    router.navigateTo('/pages/family/edit', params)
  },

  // 删掉一条「药品已删除」的孤儿库存（2026-11-04 补）。
  // 药品被删后库存本该级联清掉，但历史数据里仍有漏网的：它没有药品、编辑页也打不开，
  // 不给出口的话用户只能一直看着一条看不懂的「未知药品」。
  // 走的是既有的 api.inventory.remove（只删这条余量记录），删完重读整页。
  onRemoveOrphan(e) {
    const ds = e.currentTarget.dataset
    const invId = ds['inv-id']
    if (!invId || this.data.savingId) return
    const that = this
    wx.showModal({
      title: '删掉这条库存？',
      content: '这味药已经不在药品清单里了，这条余量记录留着也补不上。删掉不影响其它药品。',
      confirmText: '删除',
      cancelText: '先留着',
      success(res) {
        if (!res.confirm) return
        that.setData({ savingId: invId })
        api.inventory.remove(invId).then(function () {
          if (that._dead) return
          that.setData({ savingId: '' })
          dbVersion.bump()
          that.load(true)
        }, function (err) {
          if (that._dead) return
          that.setData({ savingId: '' })
          wx.showToast({
            title: String((err && err.message) || '没删掉，请再试一次').slice(0, 30),
            icon: 'none'
          })
        })
      }
    })
  },

  // 空态按钮：游客 → 去登录；已登录 → 去药品页加药（本页不录药，只记余量）
  onEmptyAction() {
    if (this.data.guest) {
      router.navigateTo('/pages/consent/login')
      return
    }
    this.goMedicine()
  },

  goBind() {
    router.navigateTo('/pages/family/bind')
  },

  goMedicine() {
    router.switchTab('/pages/family/medicine')
  }
})
