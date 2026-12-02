const config = require('../../config/index')
const api = require('../../api/index')
const auth = require('../../utils/auth')
const storage = require('../../utils/storage')
const router = require('../../utils/router')
const currentElder = require('../../utils/currentElder')
const privacy = require('../../utils/privacy')
const userProfile = require('../../utils/userProfile')

// 造过哪些家人 = 测试数据（本地记账，清理时按 id 删，改名也认得出来）
const _SEED_KEY = 'devSeedElderIds'

Page({
  data: {
    // （配对的弹窗状态已随独立页面移除：见 goJoin/goInvite）
    // 个人信息面板已独立成页（pages/mine/userinfo）：见 goUserInfo
    role: 'child',
    logged: false,
    userInfo: null,
    // 头像可直接喂给 <image src> 的值（由 avatarSrcOf 算好，含 data URL 前缀）。
    // 不在 wxml 里拼前缀是为了兼容历史数据里的微信临时路径。
    avatarSrc: '',
    // 页面只展示用户看得懂的版本号；环境名与"是否 mock"是工程细节，
    // 不再进用户界面（2026-10-12 清理"MOCK 数据 / 真实接口"式文案时一起摘掉）
    version: config.version,
    // 未读通知条数：让老人/家人知道红点代表什么、点哪儿去消（2026-10-31）
    unreadCount: 0,
    // 隐藏测试工具：连点版本号 5 次才会出现（普通用户看不到）
    devTools: false
    // 原storageKeys（本地存储条目数）已随界面上那行「N 项」一起移除：
    // 把存储条目数摆给用户看是内部实现细节，不是用户需要的信息。
  },

  onShow() {
    this.refreshUnread()
    this.syncState()
    // 未读角标就挂在本 tab 上：进页面时刷一次（读完通知回来也是新的）
    require('../../utils/unread').refreshBadge()
  },

  // 身份切换（F-F01：入口在「我的」页）：老人端 = 大字只读，子女端 = 管档案。
  // 一键切换（设计①②的 ⇄ 口径，t3 F11）：写 role 之后直接跳到对应端的首页，
  // 不再「点了没反应、还要再点一次」。
  onSwitchRole(e) {
    const role = e.currentTarget.dataset.role === 'elder' ? 'elder' : 'child'
    storage.set('role', role)
    this.setData({ role: role })
    wx.showToast({ title: role === 'elder' ? '已切到老人端' : '已切到子女端', icon: 'none' })
    if (role === 'elder') {
      const id = currentElder.get()
      wx.reLaunch({ url: '/pages/elder/today' + (id ? '?elderId=' + encodeURIComponent(id) : '') })
      return
    }
    // 回子女端首页是 tabBar 页：switchTab（顺带清掉老人端页面栈）
    router.switchTab('/pages/index/index')
  },

  // 头像 src：库里的值是 base64（2026-10-15 起），要补 data URL 前缀才能显示。
  // 兼容历史数据：早前存的是微信临时路径（wxfile://tmp_xxx），小程序重启后必然失效，
  // 那种值直接当空处理，让 UI 回落到文字头像，而不是显示一张裂图。
  // 实现放在 utils/userProfile.js —— 「更改个人信息」页与本页共用同一份判定，
  // 这类"临时路径一律当空"的规则绝不能两处各写一套（否则迟早漂移）。
  avatarSrcOf(userInfo) {
    return userProfile.avatarSrcOf(userInfo)
  },

  // 统一设置 userInfo，顺带算好 avatarSrc。
  // 任何改动 userInfo 的地方都必须走它，否则会出现「头像存了但页面不更新」。
  applyUserInfo(next, extra) {
    const patch = Object.assign({}, extra || {}, {
      userInfo: next,
      avatarSrc: this.avatarSrcOf(next)
    })
    this.setData(patch)
  },

  // 未读通知：刷新角标，并把条数显示在「消息通知」这一行上
  refreshUnread() {
    const that = this
    require('../../utils/unread').refreshBadge().then(function (n) {
      if (that.data && that.data.unreadCount !== n) that.setData({ unreadCount: n || 0 })
    })
  },

  // ===== 测试工具（隐藏入口：连点版本号 5 次）=====
  // 为什么做成隐藏入口而不是配置开关：这台机器上跑的是线上环境（ENV=prod），
  // 没有环境变量可改；而普通用户绝不能看到"造测试数据"这种按钮。
  onVersionTap() {
    const now = Date.now()
    // 连点窗口之外，或者正处于"输错太多次"的冷却期 → 不计数
    if (!this._tapAt || now - this._tapAt > 2000) this._tapCount = 0
    this._tapAt = now
    if (this._lockUntil && now < this._lockUntil) return
    this._tapCount = (this._tapCount || 0) + 1
    if (this._tapCount < 5) return
    this._tapCount = 0
    this.askDevPassword()
  },

  // 测试工具要密码（用户要求）：避免老人或小孩误触，把测试数据造进真实账号。
  // 连输 3 次错误 → 锁 60 秒（不是安全机制，只是防手滑）。
  askDevPassword() {
    const that = this
    wx.showModal({
      title: '需要密码',
      editable: true,
      placeholderText: '请输入测试工具密码',
      confirmText: '确定',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return
        const got = String(res.content || '').trim()
        const codes = (config.devToolPasswordCodes || []).join(',')
        const typed = got.split('').map(function (c) { return c.charCodeAt(0) }).join(',')
        if (got && codes && typed === codes) {
          that._wrongCount = 0
          that.setData({ devTools: true })
          wx.showToast({ title: '测试工具已开启', icon: 'none' })
          return
        }
        that._wrongCount = (that._wrongCount || 0) + 1
        if (that._wrongCount >= 3) {
          that._wrongCount = 0
          that._lockUntil = Date.now() + 60000
          wx.showToast({ title: '密码不对，请 1 分钟后再试', icon: 'none', duration: 2500 })
          return
        }
        wx.showToast({ title: '密码不对', icon: 'none' })
      }
    })
  },

  // 造一份完整测试数据：2 位家人 + 3 种药（每种都有库存）+ 复诊 + 联系人 + 今日用药记录
  //
  // 为什么要"齐全"（2026-11-04 用户反馈）：以前只给第 1 种药建了库存、只建了 1 位家人、
  // 没有临期/过期样本、没有今日记录。结果造完数据打开药箱看到的是
  // 「二甲双胍片 · 未管理库存」，库存页也没有任何告警可看 —— 造了等于没造，
  // 而这几项恰恰是家庭药箱页最需要验证的形态（共用一盒药、低库存、临期、已过期）。
  //
  // 全部走**现有公开接口**（不新增任何后端入口，也就没有安全面）
  onSeedDemo() {
    if (this._seeding) return
    const that = this
    wx.showModal({
      title: '造一份测试数据？',
      content: '会在您账号下建「测试阿姨」「测试叔叔」两位家人：3 种药（每种都记了库存，含一种低库存、一种临期、一种已过期）、2 天后复诊、紧急联系人，并记一条今天的服药记录。随时可一键清理。',
      confirmText: '开始',
      cancelText: '不用',
      success(res) {
        if (!res.confirm) return
        that._seeding = true
        wx.showLoading({ title: '正在造数据…', mask: true })
        const done = function (msg) {
          that._seeding = false
          wx.hideLoading()
          wx.showToast({ title: msg, icon: 'none', duration: 2500 })
          that.syncState()
        }
        // 已经造过就直接切过去，不要堆出第二份（用户会以为"点一次多一份"是 bug）
        api.elder.list().then(function (r) {
          const exist = ((r && r.list) || []).filter(function (e) { return e.name === '测试阿姨' })[0]
          if (exist) {
            // 记下来：这一份（以及同批的「测试叔叔」）都属于"测试数据"，
            // 用户之后改了名字也还认得出来（见 onClearDemo）
            that._rememberSeed([exist.id])
            require('../../utils/currentElder').set(exist.id)
            require('../../utils/dbVersion').bump()
            done('已有一份「测试阿姨」，已切过去')
            return null
          }
          return api.elder.create({
          name: '测试阿姨',
          relation: '母亲',
          gender: 'female',
          birthYear: '1946',
          city: '北京市',
          disease: ['高血压'],
          allergy: ['青霉素'],
          contacts: [{ name: '女儿', phone: '13800138000' }]
          })
        }).then(function (r) {
          if (r === null) return
          const elder = (r && r.elder) || {}
          const elderId = elder.id
          if (!elderId) throw new Error('建档失败')
          // 第二位家人：家庭药箱的重点形态是「一盒药两位老人一起吃」，
          // 只有一位家人就永远测不到共用一盒时的日耗与阈值（2026-11-04 补）
          return api.elder.create({
            name: '测试叔叔',
            relation: '父亲',
            gender: 'male',
            birthYear: '1944',
            city: '北京市',
            disease: ['高血压'],
            contacts: [{ name: '儿子', phone: '13900139000' }]
          }).then(function (res2) {
            const elder2 = (res2 && res2.elder) || {}
            // 两位家人都登记为"测试数据"，清理时按 id 删（不靠名字前缀）
            that._rememberSeed([elderId, elder2.id])
            return { elderId: elderId, elder2Id: elder2.id || '' }
          })
        }).then(function (ctx) {
          if (!ctx) return
          const elderId = ctx.elderId
          // 3 种药，覆盖家庭药箱三种要处理的形态：
          //   ① 关键药、库存充足（正常）② 低库存 + 两位家人共吃（紧张）
          //   ③ 临期（快到期）④ 已过期 —— 第 4 种单独建，专门演示过期置灰与 T9 提示
          const meds = [
            { name: '苯磺酸氨氯地平片', spec: '5mg×28片', dose: '1', unit: '片', times: ['08:00'], isKeyMed: true, eaters: [elderId] },
            { name: '二甲双胍片', spec: '0.5g×48片', dose: '1', unit: '片', times: ['08:00', '18:00'], eaters: [elderId, ctx.elder2Id].filter(Boolean) },
            { name: '碳酸钙D3片', spec: '600mg×60片', dose: '1', unit: '片', times: ['20:00'], eaters: [elderId] }
          ]
          const created = []
          let chain = Promise.resolve()
          meds.forEach(function (m) {
            chain = chain.then(function () {
              const payload = Object.assign({}, m)
              delete payload.eaters
              // 分配名单走 elderIds（家庭级）：同一盒药可给多位家人
              payload.elderIds = (m.eaters || []).filter(Boolean)
              return api.medicine.create(payload).then(function (res) {
                // 注意：接口直接返回药品对象（不是 { medicine }）——以前这里取错了字段，
                // 结果库存那条永远没建成（2026-10-29 自查修）
                created.push((res && (res.medicine || res)) || {})
              })
            })
          })
          return chain.then(function () {
            const tasks = []
            // **每一种药都建库存**（2026-11-04 修关键点）：
            // 旧写法只给 created[0] 建，第二种药在药箱里永远显示「未管理库存」，
            // 用户以为"造了测试数据却没有库存"。
            const plans = [
              // 低库存 + 两人共吃：stock 3 低于阈值 10 → 药箱与库存页都进「要处理」
              { idx: 0, stock: 3, lowThreshold: 10, expiredAt: that._dateAfter(180) },
              // 临期：18 天后到期（30 天内到期即临期）
              { idx: 1, stock: 30, lowThreshold: 10, expiredAt: that._dateAfter(18) },
              // 已过期：3 天前（演示置灰卡片与"还能不能吃"的固定话术）
              { idx: 2, stock: 24, lowThreshold: 10, expiredAt: that._dateAfter(-3) }
            ]
            plans.forEach(function (p) {
              const med = created[p.idx] || {}
              if (!med.id) return
              tasks.push(api.inventory.create({
                medicineId: med.id,
                stock: p.stock,
                lowThreshold: p.lowThreshold,
                expiredAt: p.expiredAt
              }))
            })
            const soon = that._dateAfter(2)
            tasks.push(api.visit.create({ elderId: elderId, title: '心内科复诊', visitAt: soon + ' 09:30' }))
            return Promise.all(tasks)
          }).then(function () {
            // 今天已有一次用药记录：打开今日页/通知页就能看到真实状态，
            // 而不是「今天一条都没有，得自己先点一遍才有东西看」（2026-11-04 补）
            return that._seedTodayRecord(elderId, created[0] || {})
          }).then(function () {
            const cur = require('../../utils/currentElder')
            cur.set(elderId)
            require('../../utils/dbVersion').bump()
            done('已建好「测试阿姨」一家，去首页看看')
          })
        }).catch(function (err) {
          done((err && err.message) || '没建成，请再试一次')
        })
      }
    })
  },

  // 清理测试数据：**按造数时记下的 id 删**，名字前缀只作为老数据的兜底线索。
  //
  // 为什么不再只靠名字（2026-11-04 用户实测）：造出来的「测试阿姨」只要用户
  // 正常地改了个名（改成「妈妈」），名字前缀就没了，清理时一条也删不掉，
  // 用户点「清理测试数据」看到「没有测试档案」，而数据还在药箱里。
  // 现在造数时把 id 记进本地（_SEED_KEY），清理按 id 走；没有标记的老数据
  // 仍按「测试」前缀兜底，两种都覆盖。
  onClearDemo() {
    const that = this
    wx.showModal({
      title: '清理测试数据？',
      content: '会删除造测试数据时建的家人档案（连同其药品、计划、记录、通知）。真实档案不受影响。',
      confirmText: '清理',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return
        wx.showLoading({ title: '正在清理…', mask: true })
        api.elder.list().then(function (r) {
          const seedIds = that._readSeed()
          const all = (r && r.list) || []
          const list = all.filter(function (e) {
            if (seedIds.indexOf(String(e.id)) > -1) return true
            // 兜底：没登记过的（老版本造的 / 换了设备）仍认名字前缀
            return String(e.name || '').indexOf('测试') === 0
          })
          if (!list.length) return 0
          return Promise.all(list.map(function (e) { return api.elder.remove(e.id) })).then(function () {
            // 删掉的从标记里摘掉；删不掉的留着，用户下次还能再清
            const gone = list.map(function (e) { return String(e.id) })
            that._writeSeed(seedIds.filter(function (id) { return gone.indexOf(id) === -1 }))
            return list.length
          })
        }).then(function (n) {
          wx.hideLoading()
          require('../../utils/dbVersion').bump()
          wx.showToast({ title: n ? ('已清理 ' + n + ' 份') : '没有测试档案', icon: 'none' })
          that.syncState()
        }, function (err) {
          wx.hideLoading()
          wx.showToast({ title: (err && err.message) || '清理失败，请再试一次', icon: 'none' })
        })
      }
    })
  },

  // 造过哪些家人 = 测试数据（本地记账，清理用）
  _readSeed() {
    const raw = storage.get(_SEED_KEY, [])
    return Array.isArray(raw) ? raw.map(String) : []
  },

  _writeSeed(ids) {
    const uniq = []
    ;(ids || []).forEach(function (id) {
      const s = String(id || '')
      if (s && uniq.indexOf(s) === -1) uniq.push(s)
    })
    storage.set(_SEED_KEY, uniq)
    return uniq
  },

  _rememberSeed(ids) {
    this._writeSeed(this._readSeed().concat(ids || []))
  },

  // 记一条「今天已吃」的记录：只是让页面有真实内容可看，失败不打断整条造数链路。
  //
  // 选哪一顿（2026-11-04 修）：以前只找 status==='pending' 的时段，可造数据的
  // 默认药是 08:00 一顿——用户上午 10 点才点「造测试数据」，08:00 早已过点变成
  // missed，于是**一条记录都没记上**，而弹窗里写着「记一条今天的服药记录」。
  // 现在按"老人端真的点得动"的口径挑：只用**已经到点**的时段（绝不把晚上 20:00
  // 这种还没到的药提前记成已吃，那是假账），优先 pending，其次 missed
  // （老人补记「其实吃过了」本来就是页面允许的操作，见 pages/elder/today.js 的
  // targetsOf）；优先选传入那一味药，没有就用这位家人的第一顿。
  _seedTodayRecord(elderId, med) {
    if (!elderId) return Promise.resolve(null)
    const medId = (med && med.id) || ''
    return api.plan.today(elderId).then(function (res) {
      const now = new Date()
      const nowMin = now.getHours() * 60 + now.getMinutes()
      const minsOf = function (t) {
        const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(t || ''))
        return m ? (Number(m[1]) * 60 + Number(m[2])) : -1
      }
      // 只认已到点的时段：未来的药提前记「已吃」是假状态
      const open = ((res && res.list) || []).filter(function (row) {
        const at = minsOf(row.time)
        return at >= 0 && at <= nowMin &&
          (row.status === 'pending' || row.status === 'missed')
      })
      const rank = function (row) {
        // 先看是不是指定那一味药，再看 pending 优先，最后看成点早晚（早的先写，
        // 今日页最早那张卡立刻有了结果，比晚点那张更直观）
        return [
          medId && String(row.medicineId == null ? '' : row.medicineId) === String(medId) ? 0 : 1,
          row.status === 'pending' ? 0 : 1,
          minsOf(row.time)
        ]
      }
      const sorted = open.slice().sort(function (a, b) {
        const ra = rank(a)
        const rb = rank(b)
        return (ra[0] - rb[0]) || (ra[1] - rb[1]) || (ra[2] - rb[2])
      })
      const slot = sorted[0]
      if (!slot) return null
      return api.record.confirm({
        planId: slot.planId,
        scheduledAt: (res.date || '') + ' ' + slot.time,
        action: 'taken',
        operatorName: '子女'
      }).catch(function () { return null })
    }).catch(function () { return null })
  },

  // 日期工具：n 天后的 YYYY-MM-DD
  _dateAfter(n) {
    const d = new Date(Date.now() + n * 86400000)
    const p = function (x) { return x < 10 ? '0' + x : '' + x }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
  },

  syncState() {
    const token = auth.getToken()
    // 本地资料先顶上（首屏不空），登录后再用后端资料覆盖它 ——
    // 头像/昵称现在按 userId 存在后端（_profiles），换设备、重装都还在，
    // 只读本地 storage 会拿到过期/空的旧值。
    const localInfo = auth.getUserInfo()
    this.setData({
      // 未登录时一律按子女端显示（2026-10-27）：退出登录后 storage 里可能还残留
      // role='elder'，首页因为未登录已经按子女端渲染，这里却高亮"老人端" ——
      // 用户看到的就是「高亮和实际页面不一致」。
      role: (token && storage.get('role', 'child') === 'elder') ? 'elder' : 'child',
      logged: !!token,
      userInfo: localInfo,
      avatarSrc: this.avatarSrcOf(localInfo)
    })
    if (token) this.loadProfile()
  },

  // 从后端拉用户资料（头像/昵称）。失败时保留本地值，不打扰用户。
  loadProfile() {
    api.user.profile().then((res) => {
      if (!res) return
      const cur = this.data.userInfo || {}
      // 服务端在"这个人还没有资料"时也会返回默认值（nickName='微信用户'、avatarUrl=''）。
      // 之前无条件覆盖 → 刚改好的昵称一进这页就被打回「微信用户」，用户看到的就是
      // "改了没生效"（2026-11-02 修）。只有 hasCustom=true 才采信服务端。
      const hasCustom = !!res.hasCustom
      const next = Object.assign({}, cur, {
        nickName: (hasCustom && res.nickName) ? res.nickName : cur.nickName,
        avatarUrl: hasCustom ? (res.avatarUrl || '') : (cur.avatarUrl || '')
      })
      this.applyUserInfo(next)
      // 服务端拿到的资料要落回本地：否则下次冷启动会先闪一下旧昵称/旧头像，
      // 弱网时还会一直显示旧的（看起来又像"没生效"）。
      auth.saveSession({ token: auth.getToken(), userInfo: next })
    }, function () { /* 静默：本地值仍可用 */ })
  },

  // 需要登录的入口统一走这里（2026-10-20 审核整改配套）：
  // 未登录 → 打开登录页（可返回），而不是弹一句"请先登录"然后什么都不发生。
  // 为什么不用 toast：toast 一闪就没了，用户不知道下一步该干什么；
  // 而且"点了才登录"正好是审核要求的形态（不是一进来就拦）。
  needLogin() {
    if (this.data.logged) return false
    router.navigateTo('/pages/consent/login')
    return true
  },

  // 未登录时点「微信一键登录」：走统一的登录页（2026-10-20）。
  // 不在这里直接 auth.login()：那样会**跳过协议勾选**，同一个 App 里出现两套登录口径，
  // 而且登录页承担了「可取消/可返回」这个审核要求，绕过去等于把要求丢了。
  onLogin() {
    router.navigateTo('/pages/consent/login')
  },

  onUpdateProfile() {
    const that = this
    // 隐私授权前置（合规/审核）：头像昵称属隐私接口，未同意《用户隐私保护指引》时真机会直接失败。
    // 老基础库/工具链桩环境没有这些 API → withPrivacy 同步放行，页面行为不变。
    privacy.withPrivacy(
      '完善资料要用到你的微信头像和昵称，只用来在小程序里显示。',
      function () { that.doUpdateProfile() },
      function () { wx.showToast({ title: '需要先同意隐私授权', icon: 'none' }) }
    )
  },

  // ---------- 个人信息面板（用户建议：给一个明确的「更改个人信息」入口）----------
  // 为什么需要：换头像**只能**由 `open-type="chooseAvatar"` 的按钮触发（代码无法直接调起），
  // 而那个圆头像太小、也没人知道能点。更要紧的是它属于**隐私接口**：
  // 《用户隐私保护指引》未声明「微信昵称、头像」或用户未同意时会被**静默拒绝** ——
  // 连 chooseavatar 回调都不进，用户看到的就是"点了没反应"（实测反馈 + 社区同类问题）。
  // 所以这里：先过隐私授权 → 再开面板 → 面板里给一个写着「更换头像」的大按钮，
  // 并把失败原因明确说出来，不再让用户干瞪眼。
  // 「更改个人信息」独立成页（pages/mine/userinfo，2026-10-15 用户要求：
  // 与「生成邀请码」「加入家庭」保持一致 —— 页内面板看不出是个功能）。
  // 隐私授权与失败说明都在那一页；本页只负责跳转。
  goUserInfo() {
    if (this.needLogin()) return
    router.navigateTo('/pages/mine/userinfo')
  },

  // ---------- 头像 / 昵称（微信官方组件 + 后端持久化）----------
  // 说明：早前用 wx.getUserProfile（已废弃）且只写本地 storage，
  // 改完刷新就没、换设备也没。现在头像/昵称**落到后端**（_profiles 按 userId 存），
  // 换设备、重装都还在。
  onChooseAvatar(e) {
    const path = (e.detail && e.detail.avatarUrl) || ''
    // 留痕：这一行能区分"事件没触发（隐私被拒/点击区没点到）"和"触发了但拿不到图"，
    // 这两种原因的处理方式完全不同，此前无从判断（用户反馈"点了没反应"）。
    console.log('[avatar] chooseavatar 事件已触发 path=' + (path ? '有' : '空'))
    if (!path) {
      wx.showToast({ title: '没选到头像，请再试一次', icon: 'none' })
      return
    }
    if (this._avatarBusy) return
    this._avatarBusy = true
    wx.showLoading({ title: '保存中', mask: true })
    // ⚠️ 微信 chooseAvatar 给的是**临时路径**（wxfile://tmp_xxx），小程序重启后立刻失效。
    // 原先把它原样存进后端，于是「换了头像 → 刷新后又是空的」，看起来就是换不了。
    // 必须读成 base64 再存（与项目里其它照片位一致，如 bind/edit 的凭证图）。
    this.readAvatarBase64(path)
      .then((b64) => {
        this._avatarBusy = false
        wx.hideLoading()
        // 存**带 data URL 前缀**的值：与「更改个人信息」页同一口径。
        // 裸 base64 虽然 avatarSrcOf 现在也兼容（历史数据兜底），
        // 但新写入的值不该再依赖兜底逻辑。
        this.saveProfile({ avatarUrl: userProfile.dataUrlOf(b64) })
      })
      .catch(() => {
        this._avatarBusy = false
        wx.hideLoading()
        wx.showToast({ title: '头像读取失败，请重试', icon: 'none' })
      })
  },

  // 头像转 base64（压缩到 200px 见方足够）：实现见 utils/userProfile.js，
  // 与「更改个人信息」页共用同一份，避免两处漂移。
  readAvatarBase64(path) {
    return userProfile.readAvatarBase64(path)
  },

  onNicknameInput(e) {
    this._nickDraft = String((e.detail && e.detail.value) || '').slice(0, 20)
  },

  onNicknameBlur() {
    const nick = String(this._nickDraft || '').trim()
    if (!nick) return
    this.saveProfile({ nickName: nick })
  },

  // 统一保存：本地先更新（无感），再写后端；后端失败时回滚并如实告知
  saveProfile(patch) {
    const before = this.data.userInfo || {}
    const next = Object.assign({}, before, patch)
    this.applyUserInfo(next)
    api.user.update(patch).then((res) => {
      this.applyUserInfo(Object.assign({}, next, {
        nickName: res.nickName || next.nickName,
        avatarUrl: res.avatarUrl !== undefined ? res.avatarUrl : next.avatarUrl
      }))
      wx.showToast({ title: '已保存', icon: 'success' })
    }, (err) => {
      // 后端没存上：回滚本地，避免"看着改了、其实没存"
      this.applyUserInfo(before)
      wx.showToast({ title: (err && err.message) || '保存失败，请重试', icon: 'none' })
    })
  },

  doUpdateProfile() {
    auth.getProfile('用于展示头像和昵称').then(
      () => {
        this.syncState()
        wx.showToast({ title: '已更新', icon: 'success' })
      },
      (err) => {
        wx.showToast({ title: err.message || '已取消', icon: 'none' })
      }
    )
  },

  onLogout() {
    wx.showModal({
      title: '提示',
      content: '确定要退出登录吗？',
      success: (res) => {
        if (!res.confirm) return
        auth.logout()
        this.syncState()
        // 「我的」2026-10-18 起是 tabBar 第 5 栏：退出后必须把用户送回登录页。
        // 原因：退出后仍停在 tab 页的话，他随手点回「首页」tab，而首页在没有 token 时
        // 直接 return（不发请求、也不清空页面数据），屏幕上留着的是登出前那份档案 ——
        // "已经退出登录，却还能看到家人的用药记录"是不能接受的。
        // reLaunch 顺带把页面栈清干净，登录成功后再由登录页 switchTab 回首页。
        wx.reLaunch({ url: '/pages/consent/login' })
      }
    })
  },

  // ---------- 配对的两个入口（各自独立成页，2026-10-15 用户要求）----------
  // 原来「加入家庭」是页内弹窗、生成邀请码藏在档案页小字里，用户看不出这是两个功能。
  // 现在各是一个页面：/pages/mine/join（输码加入）、/pages/mine/invite（生成 6 位码）。
  goJoin() {
    if (this.needLogin()) return
    router.navigateTo('/pages/mine/join')
  },

  goInvite() {
    if (this.needLogin()) return
    router.navigateTo('/pages/mine/invite')
  },

  // 清空本地缓存（2026-10-26 改）：只清临时数据，**保留登录状态与设备身份**。
  // 以前直接 storage.clear()，等于把用户登出；更糟的是连 deviceKey 一起清了，
  // 拿不到微信 openid 的机型下次登录会变成"新用户"，自己的档案看起来全没了。
  onClearStorage() {
    wx.showModal({
      title: '清空本地缓存',
      content: '会删除本地草稿与临时数据，登录状态保留。确定继续吗？',
      success: (res) => {
        if (!res.confirm) return
        storage.clearExcept(storage.KEEP_ON_CLEAR)
        this.syncState()
        wx.showToast({ title: '已清空', icon: 'success' })
      }
    })
  },

  // F-F02 / F-F08：隐私与授权（含一键删除入口，带 action=erase 直接展开确认面板）
  goPrivacy() {
    router.navigateTo('/pages/consent/privacy')
  },

  goErase() {
    if (this.needLogin()) return
    router.navigateTo('/pages/consent/privacy', { action: 'erase' })
  },

  // 通知设置 / AI 设置都要读档案（notify 页 onLoad 就会拉 elder.list），
  // 未登录点进去只能看到一堆失败——先引导登录。
  // 带 focus=unread：点「消息通知（N 条未读）」时直接定位到第一条未读
  // （2026-11-03 修：此处曾重复定义 goNotify，后一个不带 focus，把定位能力吃掉了）。
  goNotify() {
    if (this.needLogin()) return
    router.navigateTo('/pages/family/notify', { focus: 'unread' })
  },

  goAiSettings() {
    if (this.needLogin()) return
    router.navigateTo('/pages/family/ai-settings')
  },

  // 设计⑦ 品牌页（原来是个 showModal，现在有独立页面）
  goBrand() {
    router.navigateTo('/pages/consent/brand')
  }
})
