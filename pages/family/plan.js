// pages/family/plan —— 设计⑥「用药计划 · 今日确认」（子女端 tabBar 页，不画返回箭头）
// 时段分组口径与 pages/elder/today.js 一致：按时间点（time）分组、时间升序；
// 这里额外给每组贴一个「早/午/晚」标签，只用于展示，不另立一套分组规则。
const api = require('../../api/index')
const auth = require('../../utils/auth')
const config = require('../../config/index')
const router = require('../../utils/router')
const util = require('../../utils/util')
const track = require('../../utils/track')
const tip = require('../../utils/tip')
const subscribe = require('../../utils/subscribe')
const dbVersion = require('../../utils/dbVersion')
const currentElder = require('../../utils/currentElder')

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const STALE_MS = 30000

// ============================================================
// 幂等口径（工程基线 §4）：与 pages/elder/today.js 逐字同一口径 ——
// 幂等键 = elderId:planId:yyyyMMdd:时段(time)，例如 "<elderId>:p1001:20250920:08:00"。
// 同一键重复提交不重复记账：后端按 idempotencyKey 去重；前端同页会话内再用
// submittingKeys 防连点，网络抖动重试时复用同一个键，不会产生第二条服药记录。
// 子女端代确认与老人端点按共用同一个键，所以同一顿不会被记成两次。
// ============================================================

// 每行标题：药名 + 剂量原文（走 util.joinDose，避免「1片 片」）
function rowTitle(row) {
  return (row.medicineName || '未知药品') + (row.doseText ? ' ×' + row.doseText : '')
}

function rowStatusLine(row) {
  const status = row.status || 'pending'
  if (status === 'taken') return row.confirmedText ? '已服用 · ' + row.confirmedText + ' 确认' : '已服用'
  if (status === 'pending') {
    if (row.remindAtText) return '待老人确认 · 已提醒（' + row.remindAtText + '）'
    if (row.reminded) return '待老人确认 · 已提醒过' + (row.nextRemindText ? '，' + row.nextRemindText + ' 再提醒' : '')
    return '待老人确认 · 未提醒'
  }
  if (status === 'snoozed') return '老人按了「稍后」' + (row.nextRemindText ? ' · ' + row.nextRemindText + ' 再提醒' : '')
  if (status === 'skipped') return '这次跳过了，不算漏服'
  return '漏服 · 一直没确认'
}

// 早/午/晚标签：只按小时归类（与 config.FORM_DICT.TIME_SLOTS 的早 8 / 午 12 / 晚 8 一致）
function slotTextOf(time) {
  const hour = Number(String(time || '').slice(0, 2))
  if (!isFinite(hour)) return '其他'
  if (hour < 11) return '早'
  if (hour < 17) return '午'
  return '晚'
}

Page({
  data: {
    loading: true,
    // 未登录（游客）：只影响空态文案与按钮去向（见 onShow）
    guest: false,
    hasElder: false,
    elderId: '',
    date: '',
    dateText: '',
    groups: [],
    doneCount: 0,
    totalCount: 0,
    pendingCount: 0,
    percent: 0,
    // 进度环（设计稿⑥：按完成比例画的弧，t3 F7）
    ringStyle: '',
    ringText: '0/0',
    summary: '',
    netError: false,
    tip: { show: false, text: '', level: 'info' }
  },

  onLoad(options) {
    this.elderId = (options && options.elderId) || ''
    this.loadSeq = 0
    this._dead = false
    // 预热订阅模板：点「开启微信提醒」要在点击栈里同步调 requestSubscribeMessage
    // （微信只认点击手势，见 utils/subscribe.js 的说明）
    subscribe.prefetch()
    // 记住打开时的「当前家人」变更计数：只有计数变了才跟随全局值（t2 P2）
    this._elderRev = currentElder.revision()
    // 首帧在途标记（t2 P6）：onLoad 与紧随其后的 onShow 会各拉一次 elder.list，
    // 前一次的响应被 seq 丢弃——白跑一趟。首帧在途时 onShow 直接返回。
    this._booting = true
    // 提交去重集合：以「幂等键」而非 planId 为粒度（同一 plan 一天可有多个时段）
    this.submittingKeys = {}
    this.load()
  },

  onShow() {
    if (this._booting) return
    // 未登录（2026-10-20 审核整改）：不跳登录页、不静默登录，只把空态换成"登录后查看"。
    // 页面头部与入口照常显示，用户想用就点空态上的按钮（登录页可返回）。
    if (!auth.isLogged()) {
      this.setData({ guest: true, loading: false, netError: false, hasElder: false, elderId: '' })
      return
    }
    if (this.data.guest) this.setData({ guest: false })
    // 首页切换家人后本页必须跟着换（t2 P2）
    const wanted = currentElder.get()
    if (currentElder.revision() !== this._elderRev && wanted && wanted !== this.data.elderId) {
      this._elderRev = currentElder.revision()
      this.elderId = wanted
      this.setData({ elderId: wanted, hasElder: false })
      this.load()
      return
    }
    const fresh = this._seenVersion === dbVersion.get() && Date.now() - (this._loadedAt || 0) < STALE_MS
    if (this.data.hasElder && fresh) return
    this.load(true)
  },

  onUnload() {
    // 卸载后在途回调不许再 setData（t2 P8）
    this._dead = true
    tip.clear(this)
  },

  onRetryNet() {
    return this.load()
  },

  // silent=true：已有内容时不再亮 loading（tab 来回切不该白一下）
  load(silent) {
    // 未登录一律不发请求（2026-10-20 真机 401 修复）：
    // 这是**唯一**的数据入口，守卫放这里才盖得住 onLoad / onShow / 下拉刷新 / 重试所有路径。
    // 之前只挡了 onShow，而药box/用药的 onLoad 会直接调 load() —— 游客点开 tab 就是一条 401。
    if (!auth.isLogged()) {
      this._booting = false
      this.setData({ guest: true, loading: false, netError: false, hasElder: false })
      return Promise.resolve()
    }
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1)
    if (!silent || !this.data.groups.length) this.setData({ loading: true })
    const done = () => {
      this._booting = false
    }
    const fail = () => {
      this._booting = false
      if (seq !== this.loadSeq || this._dead) return
      // 网络失败 ≠ 今天没有药：保留上次清单，只亮网络提示
      this.setData({ loading: false, netError: true })
    }
    const fetchToday = (elderId) => {
      this.elderId = elderId
      return api.plan.today(elderId).then((res) => {
        if (seq !== this.loadSeq || this._dead) return
        // 服务端权威日期 + 本地兜底（t21）：坏值不许进 data.date，否则确认会被自检拦下
        const date = this.safeDate(res && res.date)
        const groups = this.buildGroups((res && res.list) || [])
        const dateText = this.buildDateText(date)
        this.setData(Object.assign({
          loading: false,
          netError: false,
          hasElder: true,
          elderId: elderId,
          date: date,
          dateText: dateText,
          groups: groups
        }, this.progressOf(groups, dateText)))
        this._seenVersion = dbVersion.get()
        this._loadedAt = Date.now()
      }, fail)
    }

    if (this.elderId) return fetchToday(this.elderId).then(done, done)
    return api.elder.list().then((res) => {
      if (seq !== this.loadSeq || this._dead) return
      const elder = currentElder.pick((res && res.list) || [])
      this._elderRev = currentElder.revision()
      if (!elder) {
        this.setData({
          loading: false,
          netError: false,
          hasElder: false,
          elderId: '',
          groups: [],
          dateText: '',
          summary: '',
          doneCount: 0,
          totalCount: 0,
          pendingCount: 0,
          percent: 0,
          ringStyle: '',
          ringText: '0/0'
        })
        return
      }
      // 采纳服务端给的「当前家人」，并落库供其它 tab 页读取（t2 P2）
      currentElder.set(elder.id)
      return fetchToday(elder.id)
    }, fail).then(done, done)
  },

  buildDateText(date) {
    const d = util.toDate(date)
    if (!d) return String(date || '')
    const today = util.formatTime(Date.now(), 'YYYY-MM-DD')
    return (String(date) === today ? '今天 · ' : '') + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + WEEK[d.getDay()]
  },

  buildGroups(list) {
    const rows = (list || []).map(function (item) {
      const status = item.status || 'pending'
      const confirmedText = Number(item.confirmedAt) > 0 ? util.formatTime(item.confirmedAt, 'HH:mm') : ''
      const row = Object.assign({}, item, {
        time: String(item.time || '--:--').slice(0, 5),
        doseText: util.joinDose(item.dose, item.unit),
        status: status,
        done: status === 'taken',
        pending: status === 'pending',
        confirmedText: confirmedText,
        nextRemindText: item.nextRemindAt ? String(item.nextRemindAt).slice(11, 16) : '',
        // 老人按过「稍后」（有记录）说明提醒已经到过他那里
        reminded: !!item.recordId,
        remindAtText: '',
        submitting: false,
        reminding: false
      })
      row.title = rowTitle(row)
      row.statusLine = rowStatusLine(row)
      return row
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
        group = { time: row.time, items: [], allDone: false, slotText: slotTextOf(row.time) }
        groups.push(group)
      }
      group.items.push(row)
    })
    groups.forEach(function (group) {
      group.allDone = group.items.every(function (it) {
        return it.status !== 'pending'
      })
    })
    return groups
  },

  progressOf(groups, dateText) {
    const rows = []
    groups.forEach(function (g) {
      g.items.forEach(function (it) {
        rows.push(it)
      })
    })
    // 未落定口径与老人端 today.js、首页 index.js 共用 config.countOpen（t1 F3/F4）：
    // 之前这里只数 status==='pending'，漏服/稍后不算未确认，于是会出现
    // 「今日完成 0 / 1」却写「今天的都确认完了」——把漏服说成记下了。
    const stats = config.countOpen(rows)
    const total = stats.total
    let summary = ''
    if (total) {
      if (!stats.open) summary = dateText + ' · 今天的都确认完了'
      else if (stats.missed) summary = dateText + ' · 还有 ' + stats.open + ' 次没记 · ' + stats.missed + ' 次已漏服'
      else summary = dateText + ' · 剩 ' + stats.open + ' 次待确认'
    }
    const deg = total ? Math.round((stats.taken / total) * 360) : 0
    return {
      doneCount: stats.taken,
      totalCount: total,
      pendingCount: stats.open,
      percent: total ? Math.round(stats.taken / total * 100) : 0,
      // 进度环：与老人端 today.js / 首页 index.wxss 同一套 conic-gradient 口径（t3 F7）
      ringStyle: 'background-image: conic-gradient(#1E7A5F 0deg, #1E7A5F ' + deg
        + 'deg, #8FD8C0 ' + deg + 'deg, #8FD8C0 360deg)',
      ringText: stats.taken + '/' + total,
      summary: summary
    }
  },

  // 幂等键 = elderId:planId:yyyyMMdd:时段（口径见文件头注释，走 utils/util 的唯一实现）。
  // 日期不合法时返回空串 —— 调用方据此拦下不发请求（t9 C）。
  idemKeyOf(row, date) {
    return util.buildIdempotencyKey(this.elderId, row.planId, date || this.data.date, row.time)
  },

  /**
   * 提交前自检（t9 C）：日期/时段形状不对、或幂等键拼不出来时**不许发请求**。
   * 否则会拼出 "undefined 08:00" 这种畸形 scheduledAt：服务端拒绝（白点一次），
   * 更糟的历史版本里它会被写进库、永远匹配不上，而页面还报「已记下」。
   * 返回空串 = 可以提交；非空 = 给用户看的 toast 文案。
   */
  submitGuard(row) {
    if (!util.isValidScheduledDate(this.data.date)) {
      // 与老人端同口径（t21）：空 = 还没加载出来（稍后再点）；有值却不合法 = 日期本身是坏的
      const text = String(this.data.date === undefined || this.data.date === null ? '' : this.data.date).trim()
      return text ? '页面日期没取到，请退出重进' : '页面还没加载好，请稍后再点'
    }
    if (!util.isValidSlotTime(row && row.time)) return '这一顿的时间不对，请检查用药计划'
    if (!this.idemKeyOf(row)) return '页面信息还没就绪，请退出重进'
    return ''
  },

  // 服务端回传日期的兜底（t21，与老人端 today 同口径）：形状 + 真实日历日都成立才算数
  safeDate(value) {
    const text = String(value === undefined || value === null ? '' : value).trim()
    if (util.isValidScheduledDate(text)) {
      const parsed = util.toDate(text + ' 00:00')
      if (parsed && util.formatTime(parsed, 'YYYY-MM-DD') === text) return text
    }
    return util.formatTime(Date.now(), 'YYYY-MM-DD')
  },

  // 复核用：按 planId+time 在最新清单里找那一行（刷新后列表可能已重排，不能用旧索引）
  rowByPlanTime(planId, time) {
    const groups = this.data.groups || []
    for (let gi = 0; gi < groups.length; gi += 1) {
      const items = groups[gi].items || []
      for (let ii = 0; ii < items.length; ii += 1) {
        if (items[ii].planId === planId && items[ii].time === time) return items[ii]
      }
    }
    return null
  },

  rowAt(gi, ii) {
    const group = this.data.groups[gi]
    return group && group.items[ii] ? group.items[ii] : null
  },

  markRow(gi, ii, patch) {
    const group = this.data.groups[gi]
    if (!group || !group.items[ii]) return
    const groups = this.data.groups.slice()
    const items = group.items.slice()
    const row = Object.assign({}, items[ii], patch)
    row.title = rowTitle(row)
    row.statusLine = rowStatusLine(row)
    items[ii] = row
    groups[gi] = Object.assign({}, group, { items: items })
    this.setData(Object.assign({ groups: groups }, this.progressOf(groups, this.data.dateText)))
  },

  // 「确认」= 子女端代确认：action 固定 taken，幂等键与老人端点按同一口径
  onConfirm(e) {
    const gi = e.currentTarget.dataset.gi
    const ii = e.currentTarget.dataset.ii
    const item = this.rowAt(gi, ii)
    if (!item || !item.pending || item.submitting) return
    // 提交前自检（t9 C）：拦下时不发请求，如实说明页面还没加载好
    const blocked = this.submitGuard(item)
    if (blocked) {
      wx.showToast({ title: blocked, icon: 'none' })
      return
    }
    const key = this.idemKeyOf(item)
    if (this.submittingKeys[key]) return
    this.submittingKeys[key] = true
    this.markRow(gi, ii, { submitting: true })

    api.record.confirm({
      planId: item.planId,
      scheduledAt: this.data.date + ' ' + item.time,
      action: 'taken',
      idempotencyKey: key
    }).then(
      (res) => {
        this.submittingKeys[key] = false
        // F-F05 埋点：一个时间点出现确认动作（登记字段只有 action，见 config.TRACK.EVENTS）
        track.track('dose_confirm', { action: 'taken' })
        // 记录变了：让档案页下次进入时别再用旧数据（见 utils/dbVersion）
        dbVersion.bump()
        const status = (res && res.status) || 'taken'
        const confirmedText = util.formatTime(Date.now(), 'HH:mm')
        this.markRow(gi, ii, {
          status: status,
          done: status === 'taken',
          pending: status === 'pending',
          confirmedText: confirmedText,
          submitting: false
        })
        const back = res && res.quotaBack
        this._loadedAt = 0
        // 防「假成功」（t9 D）：HTTP 成功 ≠ 记录真的对得上。
        // 以重新拉取的清单为准：这一顿确实变成「已服」才报成功，
        // 否则如实说没记上并允许重试（同一个幂等键再点一次是安全重试）。
        this.load(true).then(() => {
          const row = this.rowByPlanTime(item.planId, item.time)
          if (row && row.status === 'taken') {
            tip.show(this, '已记下：' + item.medicineName + ' ' + confirmedText + ' 确认服用' + (back > 0 ? '（提醒额度 +' + back + '）' : ''))
            return
          }
          this.submittingKeys[key] = false
          this._loadedAt = 0
          tip.show(this, '这一顿没记上，请再点一次「确认」', 'warn')
        })
      },
      () => {
        // 请求层已按服务端原话提示；这里再给一句大字反馈，并解锁同一个幂等键供重试
        this.submittingKeys[key] = false
        this.markRow(gi, ii, { submitting: false })
        this._loadedAt = 0
        tip.show(this, '这一顿没记上，请检查网络后再点一次「确认」', 'warn')
      }
    )
  },

  // 「提醒」= api.notify.remindMe（消耗额度，返回 quotaBefore/quotaAfter/delivered/nextAvailableAt）
  onRemind(e) {
    const gi = e.currentTarget.dataset.gi
    const ii = e.currentTarget.dataset.ii
    const item = this.rowAt(gi, ii)
    if (!item || !item.pending || item.reminding) return
    // 顺带请求「订阅消息」授权：这是全 App 里最合适的时机 —— 用户**主动**要一条微信提醒。
    // 一次性订阅 = 同意一次可发一条，所以不能一进页面就弹（会被拒）。
    // ⚠️ 结果要**并进同一条提示**显示（2026-10-12 用户反馈"同意后状态没变化"）：
    //    原先静默；若各自弹一条，后弹的会把前一条顶掉，用户还是看不到订阅结果。
    //    授权弹窗是模态的，所以这里等它结束再把两件事一起说，也不会被弹窗挡住。
    const that = this
    const subP = subscribe.request(['dueRemind'])
    this.markRow(gi, ii, { reminding: true })
    api.notify.remindMe({ elderId: this.elderId, planId: item.planId }).then(
      (res) => {
        this._loadedAt = 0
        this.markRow(gi, ii, {
          reminding: false,
          reminded: true,
          remindAtText: util.formatTime(Date.now(), 'HH:mm')
        })
        const after = res && res.quotaAfter
        const tail = res && res.nextAvailableAt ? '，额度用完，' + String(res.nextAvailableAt).slice(5, 16) + ' 恢复' : ''
        // 说真话（2026-10-26）：这个按钮送达的是**站内提醒**——
        // 老人端今日页会立刻显示「家人提醒」横幅（15 秒轮询内可见）。
        // 以前写的是"已经提醒老人了"，但后端只写了一条记录，老人那边什么都没收到。
        const delivered = res && res.delivered !== false
        const where = (res && res.channel === 'inapp') ? '，老人打开页面就能看到' : ''
        const base = (delivered ? '已提醒' : '没提醒上，请稍后再试') + where +
          (typeof after === 'number' ? '（提醒额度剩下 ' + after + tail + '）' : '')
        if (!subP || typeof subP.then !== 'function') { tip.show(that, base); return }
        subP.then(function (sr) {
          if (!sr || !sr.message) { tip.show(that, base); return }
          if (!sr.ok && sr.debug) console.log('[subscribe]', sr.reason, sr.debug)
          tip.show(that, base + '；微信提醒：' + sr.message, sr.ok ? '' : 'warn')
        })
      },
      (err) => {
        this.markRow(gi, ii, { reminding: false })
        // 失败如实提示：额度不足时把服务端的原话给子女看
        const msg = (err && err.message) || ''
        tip.show(this, msg || '提醒没发出去，请稍后再试', 'warn')
      }
    )
  },

  // 「计划管理」：edit 页的 plan 表单必须带 planId（否则表单是空的，见 pages/family/edit.js loadPlan），
  // 所以取今天清单里的第一条计划；今天没有用药（计划都停用）时退回全部计划里的第一条。
  goManage() {
    if (!this.elderId) return
    const first = this.data.groups.length && this.data.groups[0].items.length ? this.data.groups[0].items[0] : null
    if (first) {
      router.navigateTo('/pages/family/edit', { type: 'plan', elderId: this.elderId, id: first.planId, from: 'plan' })
      return
    }
    api.plan.list(this.elderId).then((res) => {
      const list = ((res && res.list) || []).filter(function (p) {
        return p.enabled !== false
      })
      if (!list.length) {
        tip.show(this, '还没有用药计划：先在「药品」里添加药品并选好服用时间', 'warn')
        return
      }
      router.navigateTo('/pages/family/edit', { type: 'plan', elderId: this.elderId, id: list[0].id, from: 'plan' })
    }, () => {
      tip.show(this, '没打开计划管理，请检查网络后再试', 'warn')
    })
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
  }
})
