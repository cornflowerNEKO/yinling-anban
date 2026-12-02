// pages/family/profile —— 档案详情：基本信息 / 慢病过敏 / 病历医嘱 / 复诊（设计④）
const api = require('../../api/index')
const auth = require('../../utils/auth')
const router = require('../../utils/router')
const util = require('../../utils/util')
const config = require('../../config/index')
const dbVersion = require('../../utils/dbVersion')
const currentElder = require('../../utils/currentElder')
const storage = require('../../utils/storage')

// 数据版本兜底窗口：超过这个时间无条件刷新一次，防止有写操作漏了 bump 而停在旧数据上
const STALE_MS = 30000

const GENDER_TEXT = { male: '男', female: '女', unknown: '不透露' }
const VISIT_TYPE_TEXT = { outpatient: '门诊', inpatient: '住院', examination: '检查', other: '其他' }

// 装饰档案用于展示：返回新对象而非原地改写接口响应（避免调用方共享引用时被意外改动）
function decorateElder(elder) {
  return Object.assign({}, elder, {
    genderText: GENDER_TEXT[elder.gender] || '不透露',
    ageText: elder.birthYear ? String(new Date().getFullYear() - Number(elder.birthYear)) + ' 岁' : '',
    createdText: util.formatTime(elder.createdAt, 'YYYY-MM-DD'),
    mobileText: elder.mobile ? util.maskMobile(elder.mobile) : '未填写',
    diseaseText: (elder.disease || []).join('、') || '未填写',
    allergyText: (elder.allergy || []).join('、') || '无',
    // 设计④把慢病/过敏渲染成胶囊列表，这里额外给一份数组（只新增，不动上面的字段）
    memberCount: Array.isArray(elder.members) ? elder.members.length : 0,
    // 凭证图透传（Object.assign 会带上原字段，这里显式给一份，便于 wxml 判断）
    evAdvice: (elder.evidencePhotos && elder.evidencePhotos.advice) || '',
    evDisease: (elder.evidencePhotos && elder.evidencePhotos.disease) || '',
    // 过敏凭证：建档页支持拍过敏原化验单，档案页此前完全没展示（拍了也看不到）
    evAllergy: (elder.evidencePhotos && elder.evidencePhotos.allergy) || '',
    diseaseList: (elder.disease || []).slice(),
    allergyList: (elder.allergy || []).slice(),
    noteText: elder.note || '未填写',
    // 医嘱：标签列表单独保留（供 wxml 渲染成胶囊），原文另给一段
    adviceTags: (elder.adviceTags || []).slice(),
    hasAdviceTags: (elder.adviceTags || []).length > 0,
    adviceText: elder.doctorAdvice || '',
    hasAdviceText: !!elder.doctorAdvice,
    // 忌口：同上。两者都没有时 wxml 走空态
    dietTaboo: (elder.dietTaboo || []).slice(),
    hasDietTaboo: (elder.dietTaboo || []).length > 0,
    dietTabooNoteText: elder.dietTabooNote || '',
    hasDietTabooNote: !!elder.dietTabooNote,
    // F-A03：修改留痕（updated_at + 操作人）直接展示在档案页
    updatedText: elder.updatedAt ? util.formatTime(elder.updatedAt, 'YYYY-MM-DD HH:mm') : '',
    updatedBy: elder.updatedBy || ''
  })
}

Page({
  data: {
    // 未登录（游客）：只影响空态文案与按钮去向，不影响页面结构（见 onShow）
    guest: false,
    // 凭证图大图预览（医嘱/病史）
    evPreviewOpen: false,
    evPreviewSrc: '',
    // 邀请码的弹窗状态与倒计时已搬到独立页面 pages/mine/invite（2026-10-15 用户要求）
    memberCount: 0,
    loading: true,
    // 读不到 ≠ 没有档案：失败必须有说明 + 重试入口（t1 F6），
    // 否则断网时整页显示「还没有家人档案 + 去建档」，用户会以为档案丢了
    netError: false,
    id: '',
    elder: null,
    medicines: [],
    plans: [],
    stoppedPlans: [],
    inventories: [],
    unmanagedMeds: [],
    visits: [],
    todayRecords: [],
    lowCount: 0,
    visitSoonCount: 0,
    // 设计④新增：医嘱来源行 + 过期药品提示（T9 固定话术的挂载点）
    adviceSourceText: '',
    expiredInventories: []
  },

  onLoad(options) {
    // 通知页跳过来带的是 elderId（没有 id）；只认 id 会退化成"当前家人"，
    // 用户点「复诊临近」却看到另一位家人的档案（2026-11-02）
    this.setData({ id: (options && (options.id || options.elderId)) || '' })
    // 记住打开时的「当前家人」变更计数：只有计数变了才跟随全局值（t2 P2），
    // 否则带 id 打开的详情页（如刚建档就来看这份新档案）会被改成别人
    this._elderRev = currentElder.revision()
  },

  onShow() {
    // 未登录（2026-10-20 审核整改）：不跳登录页、也不静默登录，只把空态换成"登录后查看"。
    // 为什么不在 onShow 里 navigateTo 登录页：那是"一点 tab 就被弹走"，审核眼里还是硬拦截。
    // 正确形态是页面自己站稳，用户想用就点空态上的按钮（见 wxml 的 guest 分支）。
    if (!auth.isLogged()) {
      this.setData({ guest: true, loading: false, netError: false, elder: null })
      return
    }
    if (this.data.guest) this.setData({ guest: false })
    // 首页切换家人后本页必须跟着换（t2 P2）：档案页是 tabBar 页，onShow 每次都跑，
    // 「当前家人」的唯一来源是 utils/currentElder（首页切换/加载成功时写入）。
    const wanted = currentElder.get()
    if (currentElder.revision() !== this._elderRev && wanted && wanted !== this.data.id) {
      this._elderRev = currentElder.revision()
      this.setData({ id: wanted, elder: null })
      this.load()
      return
    }
    // 从子页返回时数据往往一个字都没变，却要重拉 6 个接口再整页 setData——
    // 这一步就是用户感觉到的「跳转卡」。版本号没变、且本地已有内容时直接复用，不再拉取。
    // 兜底：超过 STALE_MS 无条件刷一次，万一哪个写操作漏了 bump 也不会停在旧数据上。
    const fresh = this._seenVersion === dbVersion.get() && Date.now() - (this._loadedAt || 0) < STALE_MS
    if (this.data.elder && fresh) return
    this.load(true)
  },

  onUnload() {
    // 保存/删除后的延时跳转必须回收（t2 P7）：页面已经走了还去 navigateBack，
    // 会把用户从「药品」tab 再退一层、甚至甩到首页
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
  },

  // 档案页直接拨联系人（2026-10-29）：子女核对号码时不用手动复制
  onCallContact(e) {
    const phone = String((e.currentTarget.dataset && e.currentTarget.dataset.phone) || '')
    const name = String((e.currentTarget.dataset && e.currentTarget.dataset.name) || '家人')
    if (!phone) return
    wx.showModal({
      title: '给' + name + '打电话？',
      content: '号码：' + phone,
      confirmText: '拨打',
      cancelText: '取消',
      success(res) {
        if (res.confirm) wx.makePhoneCall({ phoneNumber: phone })
      }
    })
  },

  onRetryNet() {
    return this.load()
  },

  load(silent) {
    // 未登录一律不发请求（2026-10-20 真机 401 修复）：数据入口统一挡在 load 里，
    // 免得将来有人从 onLoad / 重试按钮 / 下拉刷新再开一条绕过 onShow 的路。
    if (!auth.isLogged()) {
      this.setData({ guest: true, loading: false, netError: false })
      return Promise.resolve()
    }
    // 竞态守卫：onShow 会被频繁触发（每次从子页返回），
    // 旧请求晚返回时覆盖新数据会让页面显示过期内容
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1)
    // 已有内容时不再亮 loading：返回本页若先白一下，观感同样是「卡」
    if (!silent || !this.data.elder) this.setData({ loading: true })
    const today = util.formatTime(Date.now(), 'YYYY-MM-DD')

    // id 已知（从首页档案卡进来）→ 六个请求一次并发。
    // 原来是「先取详情、拿到 id 再取五个从属数据」的两段串行，白等一个来回。
    if (this.data.id) {
      return Promise.all([
        api.elder.get(this.data.id),
        // 家庭级接口：不传 id（传了也会被忽略），下面按 eaters 过滤到这位家人
        api.medicine.list(),
        api.inventory.list(),
        api.visit.list(this.data.id),
        api.plan.list(this.data.id),
        // 今日确认记录：家人侧也能看到「老人到底点没点、几点点的」（用户反馈 6 的证明部分）
        api.record.list(this.data.id, today),
        // 修改留痕（F-A03）：医嘱「谁在什么时候录入的」只能从审计流水取
        api.audit.list({ entity: 'elder', entityId: this.data.id, limit: 20 })
      ]).then(
        (r) => {
          if (seq !== this.loadSeq) return
          this.applyData(r[0], r[1], r[2], r[3], r[4], r[5], r[6])
        },
        () => {
          // 读不到就说读不到，并给「再试一次」（t1 F6）；保留上次已显示的数据
          if (seq === this.loadSeq) this.setData({ loading: false, netError: true })
        }
      )
    }

    // 没有 id（直接进本页 / 冷启动）：取「当前家人」，它的 id 拿到后再并发取从属数据
    return api.elder.list()
      .then((res) => {
        if (seq !== this.loadSeq) return null
        const list = (res && res.list) || []
        const elder = currentElder.pick(list)
        // pick 可能刚把「当前家人」落库（首次进入 / 原值失效）：同步变更计数，
        // 免得下一次 onShow 把这次落库误判成「用户在首页换了家人」
        this._elderRev = currentElder.revision()
        if (!elder) {
          this.setData({ loading: false, netError: false, elder: null })
          return null
        }
        const id = elder.id
        this.setData({ id: id })
        return Promise.all([
          // 详情必须单独取（2026-10-26）：elderList 现在会剥掉图片字段
          // （photo / evidencePhotos，见 mock / cloud 的 slimElderForList），
          // 而本页要展示档案照与三张凭证图。少了这一步，从 tab 直接进档案页时
          // 头像和凭证图会整块消失（首页带 id 进来的路径本来就是 get，不受影响）。
          api.elder.get(id),
          api.medicine.list(id),
          api.inventory.list(id),
          api.visit.list(id),
          api.plan.list(id),
          api.record.list(id, today),
          api.audit.list({ entity: 'elder', entityId: id, limit: 20 })
        ]).then((results) => {
          if (seq !== this.loadSeq) return
          this.applyData(results[0] || elder, results[1], results[2], results[3], results[4], results[5], results[6])
        })
      })
      .catch(() => {
        if (seq !== this.loadSeq) return
        this.setData({ loading: false, netError: true })
      })
  },

  applyData(elder, medRes, invRes, visitRes, planRes, recRes, auditRes) {
    // 药品与库存已改成家庭级（2026-11-03）：接口回的是全家数据，
    // 档案页只该展示"这位家人在吃/在用的"。判定：eaters 里有他，或老数据直接挂在他名下。
    const allMeds = (medRes && medRes.list) || []
    const allInvs = (invRes && invRes.list) || []
    const mineOf = function (m) {
      const eaters = (m && m.eaters) || []
      if (eaters.some(function (e) { return String(e.elderId) === String(elder.id) })) return true
      return !eaters.length && String(m && m.elderId || '') === String(elder.id)
    }
    const meds = allMeds.filter(function (m) { return mineOf(m) })
    const mineIds = {}
    meds.forEach(function (m) { mineIds[m.id] = true })
    const invs = allInvs.filter(function (i) { return mineIds[i.medicineId] })
    const visits = (visitRes && visitRes.list) || []
    const plans = (planRes && planRes.list) || []
    const records = (recRes && recRes.list) || []

          // 「复诊临近」按 config 口径取 VISIT_SOON_DAYS 天内到期的记录；
          // 此前直接取 visits.length，统计的其实是全部复诊数，与字段名不符。
          const soonLimit = Date.now() + config.REMINDER.VISIT_SOON_DAYS * 24 * 60 * 60 * 1000
          const visitSoonCount = visits.filter(function (v) {
            const at = util.toDate(v.visitAt)
            return !!at && at.getTime() <= soonLimit
          }).length

          const medName = {}
          // 剂量文案统一走 util.joinDose：dose 常自带单位（'1片' + '片'），硬拼会显示「每次 1片片」
          const medRows = meds.map(function (m) {
            medName[m.id] = m.name
            const doseText = util.joinDose(m.dose, m.unit) || '剂量待补'
            return Object.assign({}, m, {
              doseText: doseText,
              metaText: [m.spec, '每次 ' + doseText, m.reminderText].filter(Boolean).join(' · ')
            })
          })
          // 没录过库存的药品显示「未管理库存」（F-E01：留空合法，不参与扣减与告警）
      const inventoryMedIds = {}
      invs.forEach(function (i) {
        inventoryMedIds[i.medicineId] = true
      })
      const unmanagedMeds = meds.filter(function (m) {
        return !inventoryMedIds[m.id]
      })
      const inventoryRows = invs.map(function (item) {
            item.stockText = item.stock + ' ' + (item.unit || '片')
            item.expiredText = item.expiredAt || '未填写'
            // 过期优先于「库存不足/临期」：过期药不该再按临期口径提示
            item.flagText = item.expired ? '已过期'
              : item.low && item.expiring ? '库存不足 · 临近有效期'
                : item.low ? '库存不足'
                  : item.expiring ? '临近有效期'
                    : ''
            return item
          })
          // 复诊卡（设计④）：月份/日期、时间、还有 N 天都在这里算好，wxml 只负责摆位置
          const DAY_MS = 24 * 60 * 60 * 1000
          const visitRows = visits.map(function (item) {
            const at = util.toDate(item.visitAt)
            const days = at ? Math.ceil((at.getTime() - Date.now()) / DAY_MS) : null
            let daysText = ''
            if (item.done) daysText = '已完成'
            else if (days !== null && days > 0) daysText = '还有 ' + days + ' 天'
            else if (days === 0) daysText = '就是今天'
            else if (days !== null) daysText = '已过 ' + Math.abs(days) + ' 天'
            return Object.assign({}, item, {
              typeText: VISIT_TYPE_TEXT[item.visitType] || item.visitType || '门诊',
              monthText: at ? at.getMonth() + 1 + '月' : '',
              dayText: at ? String(at.getDate()) : '',
              timeText: at ? (at.getHours() < 12 ? '上午 ' : '下午 ') + util.formatTime(at, 'HH:mm') : '时间待定',
              daysText: daysText,
              daysOver: !item.done && days !== null && days < 0
            })
          })
          const ACTION_TEXT = { taken: '已吃', snooze: '稍后', skipped: '跳过' }
          const recordRows = records
            .slice()
            .sort(function (a, b) {
              return (a.takenAt || 0) - (b.takenAt || 0)
            })
            .map(function (r) {
              return {
                id: r.id,
                timeText: util.formatTime(r.takenAt || r.createdAt, 'HH:mm'),
                actionText: ACTION_TEXT[r.action] || r.action,
                revisedText: r.revisedAt ? '（更正过）' : '',
                medText: medName[r.medicineId] || '未知药品'
              }
            })
          // 用药计划按状态分栏（用户反馈 2：停用后不该再混在用药计划里）
          const decoratePlan = function (p) {
            return Object.assign({}, p, {
              timesText: (p.times || []).join(' / '),
              medName: medName[p.medicineId] || '未知药品',
              stateText: p.enabled ? '进行中' : '已停用',
              versionText: 'v' + (p.version || 1) + ((p.archivedVersions || 0) > 0 ? '（已归档 ' + p.archivedVersions + ' 个旧版本）' : '')
            })
          }
          const planRows = plans.filter(function (p) {
            return p.enabled !== false
          }).map(decoratePlan)
          const stoppedPlans = plans.filter(function (p) {
            return p.enabled === false
          }).map(decoratePlan)

          // 医嘱来源：档案模型里没有「医院 / 日期」字段（api/index.js 只收 doctorAdvice 原文），
          // 不外借复诊记录拼一个看起来像来源的医院名，只如实给出「谁在什么时候录入」。
          const adviceAudit = ((auditRes && auditRes.list) || []).filter(function (a) {
            return (a.changes || []).some(function (c) {
              return c.field === 'doctorAdvice' || c.field === 'adviceTags'
            })
          })[0]
          const adviceDate = elder.updatedAt ? util.formatTime(elder.updatedAt, 'YYYY-MM-DD') : ''
          const adviceSourceText = adviceAudit
            ? (adviceAudit.operatorName || '家人') + ' 录入 · ' + util.formatTime(adviceAudit.at, 'YYYY-MM-DD')
            : (elder.updatedBy || '家人') + ' 录入' + (adviceDate ? ' · ' + adviceDate : '')

          this.setData({
            loading: false,
            netError: false,
            elder: decorateElder(elder),
            adviceSourceText: adviceSourceText,
            // 设计④没有药品清单，但过期药提示（T9 固定话术）必须常驻：这里只捞已过期的
            expiredInventories: inventoryRows.filter(function (i) {
              return i.expired
            }),
            medicines: medRows,
            inventories: inventoryRows,
            unmanagedMeds: unmanagedMeds,
            visits: visitRows,
            todayRecords: recordRows,
            plans: planRows,
            stoppedPlans: stoppedPlans,
            lowCount: invs.filter(function (i) { return i.low || i.expiring || i.expired }).length,
            visitSoonCount: visitSoonCount
          })
    // 记下这次看到的数据版本与时刻：下次进页若版本没变就不再重复拉取
    this._seenVersion = dbVersion.get()
    this._loadedAt = Date.now()
  },

  // 空态按钮：游客 → 去登录；已登录 → 去建档。
  // 合并成一个入口是为了让 wxml 一处绑定、文案由 data 决定（少一个"绑错事件"的机会）。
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

  goNotify() {
    if (!this.data.elder) return
    router.navigateTo('/pages/family/notify', { elderId: this.data.elder.id })
  },

  // 库存管理页：余量 / 低库存 / 临期一屏看全（原先只能逐个药点「盘点余量」）
  goInventory() {
    if (!this.data.elder) return
    router.navigateTo('/pages/family/inventory', { elderId: this.data.elder.id })
  },

  // 删除家人档案（级联删除药品/计划/记录/库存/复诊/通知）：二次确认防误删
  goDeleteElder() {
    const elder = this.data.elder
    if (!elder) return
    wx.showModal({
      title: '删除「' + (elder.name || '这份档案') + '」？',
      content: '删除后无法恢复：药品、用药计划、服药记录、库存、复诊与通知都会一起删除，老人端也看不到这份档案了。',
      confirmText: '继续',
      cancelText: '再想想',
      success: (res) => {
        if (!res.confirm) return
        wx.showModal({
          title: '再确认一次',
          content: '确定要删除这份家人档案吗？',
          confirmText: '确定删除',
          cancelText: '取消',
          success: (r2) => {
            if (!r2.confirm) return
            api.elder.remove(elder.id, { operatorName: '子女' }).then(
              () => {
                // 档案级的写操作也要让所有缓存失效：老人端 today 有自己的 15s 轮询，
                // 其他页面也可能还持有这份档案的旧数据
                dbVersion.bump()
                wx.showToast({ title: '档案已删除', icon: 'success' })
                // 延时跳转的句柄存到页面上，onUnload 里回收（t2 P7）
                if (this._navTimer) clearTimeout(this._navTimer)
                this._navTimer = setTimeout(() => {
                  this._navTimer = null
                  // 删完档案要作废首页快照：否则回首页会先画出"已经删掉的家人"（2026-11-02）
                  storage.remove('homeSnapshot')
                  router.reLaunch('/pages/index/index')
                }, 800)
              },
              function () {}
            )
          }
        })
      }
    })
  },

  // 家人端编辑入口（老人端页面不提供任何编辑入口，F-E02 / F-A09）
  // ---------- 凭证图大图预览 ----------
  onPreviewEvidence(e) {
    const kind = e.currentTarget.dataset.kind || 'disease'
    const key = kind === 'advice' ? 'evAdvice' : (kind === 'allergy' ? 'evAllergy' : 'evDisease')
    const src = this.data.elder && this.data.elder[key]
    if (!src) return
    this.setData({ evPreviewOpen: true, evPreviewSrc: src })
  },

  onCloseEvPreview() {
    this.setData({ evPreviewOpen: false })
  },

  // 空处理器：遮罩层 `catchtouchmove="noop"` 需要一个真实存在的方法来吃住手势。
  // 之前 wxml 绑了 noop 但页面没定义 → 真机/工具控制台报
  // "does not have a method noop"，且遮罩后面的页面还能跟着滚（"弹层浮着、底层在动"）。
  noop() {},

  // ---------- 邀请家人 ----------
  // 生成邀请码改成**独立页面**（pages/mine/invite，2026-10-15 用户要求）：
  // 页内弹窗看不出是个功能，而且生成码的入口原本只藏在页头小字里。
  // 有效期 10 分钟由服务端 PAIR_TTL_MS 决定；倒计时也搬到了那一页（单一实现，不两处维护）。
  onInviteFamily() {
    if (!this.data.id) return
    router.navigateTo('/pages/mine/invite', { elderId: this.data.id })
  },

  goEdit(e) {
    const ds = e.currentTarget.dataset
    // from=profile：保存后回本页（原先靠 navigateBack，栈里没有上一页时会被兜底成首页）
    const params = { type: ds.type, elderId: this.data.elder ? this.data.elder.id : '', from: 'profile' }
    if (ds.id) params.id = ds.id
    if (ds.medicineId) params.medicineId = ds.medicineId
    router.navigateTo('/pages/family/edit', params)
  }
})
