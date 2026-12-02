// pages/family/edit —— 家人端统一编辑页（F-A03 档案编辑 / F-C01 计划与时间点 / F-E01 库存 / F-E03 复诊）
//
// 设计边界（F-E02 / F-A09）：**编辑能力只在家人端**。老人端页面保持只读，没有任何编辑入口；
// 本页在演示角色切到「老人端」时直接拦下（真机上正式版按登录态与绑定关系判定归属）。
//
// 一个页面用 type 驱动五类表单：elder / medicine / plan / inventory / visit。
const api = require('../../api/index')
const photoSize = require('../../utils/photoSize')
const storage = require('../../utils/storage')
const router = require('../../utils/router')
const config = require('../../config/index')
const util = require('../../utils/util')
const region = require('../../utils/region')
const dbVersion = require('../../utils/dbVersion')
const currentElder = require('../../utils/currentElder')

const FORM_DICT = config.FORM_DICT
const TIME_SLOTS = FORM_DICT.TIME_SLOTS
const ROLE_KEY = 'role'

const CITIES = FORM_DICT.CITIES

const VISIT_TYPES = [
  { value: 'outpatient', label: '门诊' },
  { value: 'inpatient', label: '住院' },
  { value: 'examination', label: '检查' },
  { value: 'other', label: '其他' }
]

const TITLES = {
  elder: '编辑家人档案',
  medicine: '药品信息',
  plan: '用药计划与时间点',
  inventory: '库存盘点',
  visit: '复诊安排'
}

const UNIT_OPTIONS = ['片', '粒', '袋', '支', 'ml', '滴']

// 允许回跳的来源页（白名单：只认这些，绝不跳去 query 里随便传的地址）
// 参数 from 传的是短名而不是路由，映射在这里，避免把任意字符串拼进 navigateTo。
const FROM_PAGES = {
  medicine: '/pages/family/medicine',
  inventory: '/pages/family/inventory',
  profile: '/pages/family/profile',
  plan: '/pages/family/plan',
  bind: '/pages/family/bind',
  // 邀请码页的「去建档」（pages/mine/invite.js）：建完要回邀请页才能接着生成号码，
  // 回档案页等于把用户刚走的那一步丢了（2026-11-04）
  invite: '/pages/mine/invite'
}

// tabBar 页清单（对齐 app.json tabBar.list）：
// 这些页必须用 switchTab 跳转，用 navigateTo 会失败并被 router 兜底成 reLaunch 首页
// ——那正是「添加完回到主页」的另一个来源。
const TABBAR_PAGES = [
  '/pages/index/index',
  '/pages/family/profile',
  '/pages/family/medicine',
  '/pages/family/plan'
]

// 默认回跳目标：按表单类型猜一个最合理的页面。
// 用于来源页未知时（老入口没带 from）——比退到首页合理得多。
const DEFAULT_BACK_BY_TYPE = {
  medicine: '/pages/family/medicine',
  plan: '/pages/family/plan',
  inventory: '/pages/family/inventory',
  visit: '/pages/family/profile',
  elder: '/pages/family/profile'
}

function buildYears() {
  const current = new Date().getFullYear()
  const years = []
  for (let y = current; y >= 1925; y--) years.push(String(y))
  return years
}

// 时间点 chip：预设三档 + **药品/计划里已有的自定义时间点**。
// 以前只列预设三档，导致「09:00」这类自定义时间在表单里看不见，一保存就被丢掉（数据静默丢失）。
function decorateTimes(selected) {
  const picked = (selected || []).slice()
  const slots = TIME_SLOTS.map(function (slot) {
    return { value: slot.value, label: slot.label }
  })
  picked.forEach(function (t) {
    const hit = slots.some(function (s) {
      return s.value === t
    })
    if (!hit) slots.push({ value: t, label: t })
  })
  slots.sort(function (a, b) {
    return a.value < b.value ? -1 : 1
  })
  return slots.map(function (slot) {
    return { value: slot.value, label: slot.label, checked: picked.indexOf(slot.value) > -1 }
  })
}

// 新建药品时"顺手记库存"：只要填了任意一个库存字段，就算填了
function hasInventoryInput(form) {
  return ['stock', 'lowThreshold', 'expiredAt'].some(function (k) {
    const v = form[k]
    return v !== undefined && v !== null && String(v).trim() !== ''
  })
}

function pickedTimes(chips) {
  return (chips || []).filter(function (c) {
    return c.checked
  }).map(function (c) {
    return c.value
  })
}

function chipList(labels, selected) {
  const picked = selected || []
  return labels.map(function (label) {
    return { label: label, checked: picked.indexOf(label) > -1 }
  })
}

function pickedLabels(chips) {
  return (chips || []).filter(function (c) {
    return c.checked
  }).map(function (c) {
    return c.label
  })
}

Page({
  data: {
    type: '',
    mode: 'edit',
    title: '',
    blocked: false,
    busy: false,
    loading: true,
    // 目标不存在（药品/计划/库存已被删）：显示空态，别让用户白填一页再被服务端拒
    // （2026-11-02 用户反馈：库存点进去提示"药品不存在"）
    missing: false,
    missingTitle: '',
    missingText: '',
    // 「给谁吃」多选（家庭药箱）：空 = 只放进药箱，不分配、不提醒（2026-11-03）
    eaterOptions: [],
    // 这个药的库存（药品编辑页里直接看/改；2026-11-02 用户要求）
    medInventory: null,
    // F-A03 字段级用途标注（P0 合规）：每个采集字段旁要写清"用来做什么"。
    // 2026-10-15 恢复显示：之前移除的理由是文案属于**实现者黑话**
    // （如「判断字号与播报语速」「不做判断」），那要改的是**文案**，不是撤掉标注 ——
    // 用户有权知道每个字段的用途；文案已同步改成人话（见 config 的 FIELD_USAGE）。
    usage: FORM_DICT.FIELD_USAGE,
    dict: {
      relations: FORM_DICT.RELATIONS,
      genders: FORM_DICT.GENDERS,
      years: buildYears(),
      visitTypes: VISIT_TYPES,
      units: UNIT_OPTIONS
    },
    form: {
      relation: '',
      relationIndex: -1,
      name: '',
      genderIndex: 2,
      birthYear: '',
      birthYearIndex: -1,
      city: '',
      cityIndex: -1,
      mobile: '',
      // 紧急联系人（2026-10-29）：老人端"打给家人"直接拨这里的第一位；最多 3 位
      contacts: [],
      doctorAdvice: '',
      dietTabooNote: '',
      note: '',
      medName: '',
      spec: '',
      dose: '',
      unit: '片',
      isKeyMed: false,
      reminderText: '',
      times: decorateTimes([]),
      customTime: '',
      planNote: '',
      enabled: true,
      stock: '',
      lowThreshold: '',
      expiredAt: '',
      visitTitle: '',
      visitTypeIndex: 0,
      hospital: '',
      visitDate: '',
      visitTime: '',
      visitNote: '',
      done: false
    },
    allergies: chipList(FORM_DICT.ALLERGIES, []),
    diseases: chipList(FORM_DICT.DISEASES, []),
    adviceTags: chipList(config.ADVICE_TAGS, []),
    dietTaboo: chipList(config.DIET_TABOO, []),
    // 照片（base64）：老人档案头像 / 药品药盒照。空串 = 没传图
    photo: '',
    // 拍照识别的中间态与结果弹层（识药用）
    recognizing: false,
    recogOpen: false,
    recogSource: '',
    recogNotice: '',
    recogItems: [],
    recogChecked: [],
    // 档案识别中（拍病历/说明书）
    profRecognizing: false,
    // 凭证图（base64）：医嘱、病史、过敏各一张。文字是家属转述，图是医生原文。
    // 过敏凭证在建档页就能拍，这里必须能看/能换/能删，否则"拍了等于丢"（2026-10-26 补）。
    evAdvice: '',
    evDisease: '',
    evAllergy: '',
    target: null,
    audits: [],
    // 所在地区四级选择（与 pages/family/bind 同一套）
    regionRange: region.buildRange([0, 0, 0, 0]),
    regionIndex: [0, 0, 0, 0],
    regionManual: ['', '', '', ''],
    manualRegion: false,
    thisYear: new Date().getFullYear()
  },

  onLoad(options) {
    const query = options || {}
    const type = TITLES[query.type] ? query.type : ''
    this._navTimer = null
    if (!type) {
      wx.showToast({ title: '参数不完整', icon: 'none' })
      // 没有 type 就无从判断来源，直接回首页（此时本来也无处可回）
      router.reLaunch('/pages/index/index')
      return
    }
    // 老人端只读（F-E02 / F-A09）：编辑入口只在家人端，演示角色为老人时直接拦下
    const role = storage.get(ROLE_KEY, 'child')
    if (role === 'elder') {
      this.setData({ blocked: true, loading: false, type: type, title: TITLES[type] })
      return
    }
    this.id = query.id || ''
    this.elderId = query.elderId || ''
    this.medicineId = query.medicineId || ''
    // 来源页（用户报「添加后会刷新页面回到主页」）：
    // 保存后要退回到**进来之前那个页面**，而不是靠 navigateBack 猜。
    // 页面栈只有一层时（从 tabBar 用 redirectTo 进来、或中途被兜底逻辑改成
    // redirectTo），navigateBack 会退无可退，兜底成 reLaunch 首页——
    // 于是刚加完药品就被弹回首页，看起来像「刷新了」。入口显式带上 from，
    // 这里存下来，保存成功后回它。
    this.fromPage = FROM_PAGES[query.from] || ''
    this.setData({
      type: type,
      title: TITLES[type],
      mode: this.id ? 'edit' : 'create'
    })
    // 新建药品默认勾一个「早上 8:00」（2026-11-03 用户实测"新建药品无法保存"）：
    // 保存要求至少选一个服用时间，而空白表单里时间片是一排灰字，
    // 用户只填了药名就点保存，只会看到「请至少选择一个服用时间」，体感就是"存不了"。
    if (type === 'medicine' && !this.id) {
      this.setData({ form: Object.assign({}, this.data.form, { times: decorateTimes(['08:00']) }) })
    }
    wx.setNavigationBarTitle({ title: TITLES[type] })
    this.load()
  },

  // 从库存表单返回时刷新：不然改完库存，药品页还显示旧数字
  onShow() {
    if (this.data.type === 'medicine' && this.id) this.loadMedicineInventory(this.id)
  },

  onUnload() {
    // 卸载后 backToSource 不该再发起跳转（页面已经走了，跳转只会把用户带去别处）
    this.unloaded = true
    // 保存/删除后的 600ms 延时跳转必须回收（t2 P7）
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
  },

  load() {
    const type = this.data.type
    if (type === 'elder') return this.loadElder()
    if (type === 'medicine') return this.loadMedicine()
    if (type === 'plan') return this.loadPlan()
    if (type === 'inventory') return this.loadInventory()
    return this.loadVisit()
  },

  // 建档 / 编辑：由**入口**决定，绝不在这里猜。
  //
  // 曾经的行为（2026-11-04 修掉）：!this.id 时取 elder.list() 的第一位家人
  // 并把 this.id 设成他，注释写的是「建档后直接编辑」。实际上它就是
  // 「点添加家人 → 打开了第一位家人的编辑页 → 保存把人家改名覆盖」：
  // 邀请页空态的「去建档」（pages/mine/invite.js:111）传的是 {type:'elder',from:'profile'}，
  // 没有 id，于是新建被悄悄改成编辑，原档案被覆盖，用户完全看不出来。
  //
  // 现在：没有 id = 新建（空白表单）；要编辑谁，入口必须显式带 id
  // （档案页 goEdit / 邀请码页带 elderId 才是编辑态）。
  loadElder() {
    if (!this.id) {
      // 新建档案：表单保持空白初始值，等用户自己填（mode 已是 'create'）
      this.setData({ loading: false })
      return Promise.resolve()
    }
    return api.elder.get(this.id).then((elder) => this.fillElder(elder), () => this.setData({ loading: false }))
  },

  fillElder(elder) {
    const form = Object.assign({}, this.data.form, {
      relation: elder.relation || '',
      relationIndex: FORM_DICT.RELATIONS.indexOf(elder.relation || ''),
      name: elder.name || '',
      genderIndex: Math.max(0, FORM_DICT.GENDERS.findIndex(function (g) {
        return g.value === elder.gender
      })),
      birthYear: elder.birthYear ? String(elder.birthYear) : '',
      birthYearIndex: this.data.dict.years.indexOf(String(elder.birthYear || '')),
      city: elder.city || '',
      mobile: elder.mobile || '',
      contacts: (elder.contacts || []).slice(0, 3),
      doctorAdvice: elder.doctorAdvice || '',
      dietTabooNote: elder.dietTabooNote || '',
      note: elder.note || ''
    })
    this.elderId = elder.id
    // 地址回填：能对上子集就定位到对应列，对不上切手填
    const regionIdx = region.indexOfAddress(elder.city || '')
    if (regionIdx) {
      this.setData({ regionIndex: regionIdx, regionRange: region.buildRange(regionIdx), manualRegion: false })
    } else if (elder.city) {
      this.setData({ manualRegion: true, regionManual: ['', '', '', elder.city] })
    }
    this.setData({
      loading: false,
      form: form,
      photo: elder.photo || '',
      evAdvice: (elder.evidencePhotos && elder.evidencePhotos.advice) || '',
      evDisease: (elder.evidencePhotos && elder.evidencePhotos.disease) || '',
      evAllergy: (elder.evidencePhotos && elder.evidencePhotos.allergy) || '',
      allergies: chipList(FORM_DICT.ALLERGIES, elder.allergy || []),
      diseases: chipList(FORM_DICT.DISEASES, elder.disease || []),
      adviceTags: chipList(config.ADVICE_TAGS, elder.adviceTags || []),
      dietTaboo: chipList(config.DIET_TABOO, elder.dietTaboo || []),
      target: elder
    })
    this.loadAudits()
  },

  // F-A03：修改留痕（updated_at + 操作人 + 修改前后值）可直接查
  loadAudits() {
    if (!this.id) return
    api.audit.list({ entity: 'elder', entityId: this.id, limit: 5 }).then((res) => {
      const list = ((res && res.list) || []).map(function (item) {
        item.timeText = util.formatTime(item.at, 'MM-DD HH:mm')
        item.changeText = (item.changes || []).map(function (c) {
          return c.field + '：' + (c.from === '' ? '（空）' : c.from) + ' → ' + (c.to === '' ? '（空）' : c.to)
        }).join('；')
        return item
      })
      this.setData({ audits: list })
    }, function () {})
  },

  loadMedicine() {
    // 药箱是**家庭级**的（2026-11-03）：药品不再依赖"当前家人"，
    // 这里只需要把家人的选项取回来，给"给谁吃"那组芯片用。
    this.loadEaterOptions()
    return this.loadMedicineRow()
  },

  // 「给谁吃」的可选项：全家档案。编辑已有药时按 eaters 预选。
  loadEaterOptions(preselect) {
    return api.elder.list().then((res) => {
      const list = (res && res.list) || []
      // 默认值（2026-11-03）：新建时若页面带着 elderId 上下文（从某位家人的入口进来），
      // 就默认勾上他 —— 熟人场景下"加药就是为了给他吃"，默认不勾会让提醒悄悄不生效。
      // 明确传了 preselect（编辑已有药）就以 preselect 为准，包括"空数组=一个都不勾"。
      // 边界（2026-11-04 与档案解耦）：elderId 在这里是**关联**，不是耦合 ——
      // 只有从某位家人的入口（档案页）带进来才默认勾他，那是用户自己表达的"给他加药"；
      // 药品页/库存页是家庭级页面，跳过来不带 elderId，于是只进药箱、由用户自己勾。
      const fallback = (preselect === undefined || preselect === null)
        ? (this.id ? [] : (this.elderId ? [this.elderId] : []))
        : preselect
      const picked = (fallback || []).map(String)
      this.setData({
        eaterOptions: list.map(function (e) {
          return { id: e.id, name: e.name || '家人', checked: picked.indexOf(String(e.id)) > -1 }
        })
      })
    }, () => {
      // 读不到档案就留空：药仍可保存（只是没分配），不要把整页卡在加载态。
      // 必须是箭头函数（2026-11-04）：写成 function () 时 this 是 undefined，
      // 档案接口一失败这里就抛 TypeError: this.setData is not a function，
      // 用户看到的是"改药品时页面莫名卡住/不刷新"。
      this.setData({ eaterOptions: [] })
    })
  },

  loadMedicineRow() {
    // 新建药品：直接给空白表单，**不要**去列表里找"这个 id 对应的药"
    // （2026-11-03 用户实测：点「＋ 添加药品」打开就是「这个药品已经不在了」空态）。
    // 原因是下面那段的 `const med = this.id ? ... : null` 在新建时恒为 null，
    // 于是 missing 分支被当成"药品被删"处理。新建态由 mode='create' 决定，与查不到无关。
    if (!this.id) {
      this.setData({ loading: false })
      return
    }
    return api.medicine.list().then((res) => {
      const list = (res && res.list) || []
      const med = list.filter(function (m) {
        // String 比较（2026-11-04）：历史数据里药 id 可能是数字，
        // 严格比较会判成「这个药品已经不在了」——用户明明刚点进来改数据。
        return String(m.id == null ? '' : m.id) === String(this.id == null ? '' : this.id)
      }, this)[0]
      if (!med) {
        // 药品被删了（列表是旧的/从通知进来的）：给出空态，而不是一张空白表单
        this.setData({
          loading: false,
          missing: true,
          missingTitle: '这个药品已经不在了',
          missingText: '它可能刚被删除。返回药品列表刷新后再试；库存也一起被清理了。'
        })
        return
      }
      this.fillMedicine(med)
    }, () => this.setData({ loading: false }))
  },

  fillMedicine(med) {
    this.medicine = med
    // 预选"给谁吃"：编辑时优先按现有 eaters 打勾；没有计划（还没排时间）时
    // 用药品上的分配名单 elderIds 兜底，否则补完时间会忘记给谁建计划（2026-11-03）
    const eaters = ((med && med.eaters) || []).map(function (e) { return e.elderId })
    const paused = ((med && med.paused) || []).map(function (e) { return e.elderId })
    // 三条规则（2026-11-03）：
    //   有启用中的 → 只勾他们；
    //   全都停用了 → 一个都不勾（这是用户主动取消的，别借 elderIds 兜底把他复活）；
    //   从没建过计划（拍照存药、还没排时间）→ 用 elderIds 兜底，保住"给谁"的意图。
    const assigned = eaters.length ? eaters : (paused.length ? [] : ((med && med.elderIds) || []))
    this.loadEaterOptions(assigned)
    // 库存是**跟药绑定**的：进药品页就把它的库存读出来（没有则提示去记录）
    this.loadMedicineInventory(med.id)
    this.setData({
      loading: false,
      target: med,
      photo: med.photo || '',
      form: Object.assign({}, this.data.form, {
        medName: med.name || '',
        spec: med.spec || '',
        dose: med.dose || '',
        unit: med.unit || '片',
        isKeyMed: !!med.isKeyMed,
        reminderText: med.reminderText || '',
        times: decorateTimes(med.times || [])
      })
    })
  },

  // 读某个药的库存（库存与药一一对应，按 medicineId 关联）
  loadMedicineInventory(medId) {
    if (!medId) return
    const that = this
    // 不传 elderId（2026-11-04）：库存是家庭级的，服务端本来就回全家，
    // 传参只会让人以为"这味药的余量按家人分账"
    api.inventory.list().then(function (res) {
      if (that._dead) return
      // String 比较（2026-11-04）：历史数据里 medicineId 可能是数字（9001），
      // 而药 id 是字符串（'9001'）。用 === 会读不到库存 → 药品详情显示「还没记录库存」，
      // 点「修改库存」又当成新建，用户看到的就是「药和库存没关联上」。
      const key = String(medId == null ? '' : medId)
      const inv = ((res && res.list) || []).filter(function (i) {
        return String(i.medicineId == null ? '' : i.medicineId) === key
      })[0] || null
      that.setData({ medInventory: inv })
    }, function () { /* 读不到就按"未记录库存"展示 */ })
  },

  // 从药品页进库存表单：带上 medicineId，保证新建时**一定挂到这个药上**
  goMedicineInventory() {
    if (!this.id) {
      wx.showToast({ title: '请先保存药品，再记录库存', icon: 'none' })
      return
    }
    const inv = this.data.medInventory
    // 只带 medicineId（关联「哪盒药」）+ 库存 id；库存归属由服务端按药的归属定，
    // 不再传 elderId —— 这条余量属于全家，不属于某位家人（2026-11-04）
    router.navigateTo('/pages/family/edit', {
      type: 'inventory',
      medicineId: this.id,
      id: (inv && inv.id) || ''
    })
  },

  loadPlan() {
    // 并行拉计划与药品列表（串行会让页面多等一个 mock 往返）
    return Promise.all([api.plan.list(this.elderId), api.medicine.list(this.elderId)]).then((results) => {
      const list = (results[0] && results[0].list) || []
      const plan = list.filter(function (p) {
        return String(p.id == null ? '' : p.id) === String(this.id == null ? '' : this.id)
      }, this)[0]
      if (!plan) {
        this.setData({ loading: false })
        return
      }
      this.plan = plan
      return (function (medRes) {
        const med = ((medRes && medRes.list) || []).filter(function (m) {
          // String 比较：plan.medicineId 与药 id 类型可能不一致（历史数据）
          return String(m.id == null ? '' : m.id) === String(plan.medicineId == null ? '' : plan.medicineId)
        })[0]
        this.setData({
          loading: false,
          target: Object.assign({}, plan, {
            // 剂量只读回显录入原文（F-C01：AI 与界面都不做剂量计算/换算）
            doseText: med ? util.joinDose(med.dose, med.unit) || '剂量未填写' : '未知药品',
            medicineName: med ? med.name : '未知药品',
            versionText: 'v' + (plan.version || 1)
          }),
          form: Object.assign({}, this.data.form, {
            times: decorateTimes(plan.times || []),
            planNote: plan.note || '',
            enabled: plan.enabled !== false
          })
        })
      }).call(this, results[1])
    }, () => this.setData({ loading: false }))
  },

  loadInventory() {
    // 不传 elderId（2026-11-04）：一盒药的余量全家共用，与"当前是哪位家人"无关
    return api.inventory.list().then((res) => {
      const list = (res && res.list) || []
      const item = this.id ? list.filter(function (i) {
        // String 比较：id 类型在历史数据里可能是数字，严格比较会误判成「这条库存已经不在了」
        return String(i.id == null ? '' : i.id) === String(this.id == null ? '' : this.id)
      }, this)[0] : null
      if (item) {
        this.setData({
          loading: false,
          target: item,
          form: Object.assign({}, this.data.form, {
            unit: item.unit || '片',
            stock: item.stock === '' || item.stock === null || item.stock === undefined ? '' : String(item.stock),
            lowThreshold: item.lowThreshold === '' || item.lowThreshold === null || item.lowThreshold === undefined ? '' : String(item.lowThreshold),
            expiredAt: item.expiredAt || ''
          })
        })
        return
      }
      // 给了库存 id 却查不到：说明这条库存已经没了（药品被删会连带清理）。
      // 绝不能落到下面的"新增"分支——那会拿一个空的 medicineId 去建档，
      // 保存时被服务端拒成「未找到该药品」（用户看到的就是"药品不存在"）。
      if (this.id) {
        this.setData({
          loading: false,
          missing: true,
          missingTitle: '这条库存已经不在了',
          missingText: '它对应的药品可能刚被删除。请返回库存列表刷新后再操作。'
        })
        return
      }
      // 新增库存：带上药品名（medicineId 由入口传入）。药品清单同样是全家口径，不传 elderId
      return api.medicine.list().then((medRes) => {
        // filter 的第二个参数是回调里的 this——必须传 this，否则
        // `this.medicineId` 里的 this 是 undefined，直接抛
        //「Cannot read properties of undefined」并变成未处理的 Promise 拒绝。
        // （同文件 loadVisit / loadPlan 都传了，此处原先漏写。）
        const med = ((medRes && medRes.list) || []).filter(function (m) {
          return String(m.id == null ? '' : m.id) === String(this.medicineId == null ? '' : this.medicineId)
        }, this)[0]
        this.setData({
          loading: false,
          target: med ? { medicineName: med.name, medicineId: med.id, unit: med.unit } : null,
          form: Object.assign({}, this.data.form, { unit: (med && med.unit) || '片' })
        })
      })
    }, () => this.setData({ loading: false }))
  },

  loadVisit() {
    return api.visit.list(this.elderId).then((res) => {
      const list = (res && res.list) || []
      const visit = this.id ? list.filter(function (v) {
        return String(v.id == null ? '' : v.id) === String(this.id == null ? '' : this.id)
      }, this)[0] : null
      if (!visit) {
        this.setData({ loading: false })
        return
      }
      const at = util.toDate(visit.visitAt)
      this.setData({
        loading: false,
        target: visit,
        form: Object.assign({}, this.data.form, {
          visitTitle: visit.title || '',
          visitTypeIndex: Math.max(0, VISIT_TYPES.findIndex(function (t) {
            return t.value === visit.visitType
          })),
          hospital: visit.hospital || '',
          visitDate: at ? util.formatTime(at, 'YYYY-MM-DD') : '',
          visitTime: at ? util.formatTime(at, 'HH:mm') : '09:00',
          visitNote: visit.note || '',
          done: !!visit.done
        })
      })
    }, () => this.setData({ loading: false }))
  },

  // ---------- 通用输入 ----------
  onInput(e) {
    const field = e.currentTarget.dataset.field
    const patch = {}
    patch['form.' + field] = e.detail.value
    this.setData(patch)
  },

  onPicker(e) {
    const field = e.currentTarget.dataset.field
    const index = Number(e.detail.value)
    const patch = {}
    if (field === 'relation') {
      patch['form.relation'] = FORM_DICT.RELATIONS[index]
      patch['form.relationIndex'] = index
    } else if (field === 'gender') {
      patch['form.genderIndex'] = index
    } else if (field === 'birthYear') {
      patch['form.birthYear'] = this.data.dict.years[index]
      patch['form.birthYearIndex'] = index
    } else if (field === 'unit') {
      patch['form.unit'] = UNIT_OPTIONS[index]
    } else if (field === 'visitType') {
      patch['form.visitTypeIndex'] = index
    }
    this.setData(patch)
  },

  onDateChange(e) {
    this.setData({ 'form.visitDate': e.detail.value })
  },

  // 出生年份：原生「年」滚轮
  onYearChange(e) {
    const year = String(e.detail.value || '').slice(0, 4)
    if (!year) return
    this.setData({ 'form.birthYear': year })
  },

  // 其他服用时间：原生时间滚轮（可上下滑），比手打快也更不容易填错
  onTimePicked(e) {
    this.setData({ 'form.customTime': e.detail.value })
  },

  // ---------- 所在地区（四级联动） ----------
  onRegionColumn(e) {
    const idx = this.data.regionIndex.slice()
    const column = Number(e.detail.column)
    idx[column] = Number(e.detail.value)
    this.applyRegionRange(idx, column)
  },

  // 地区数据源（用户反馈 2）：默认用内置子集（秒开）；config/regions.js 里把 REGION_MODE 改成
  // 'remote' 即改走 GET /api/region/list（后续接云端行政区划库）；接口失败保持本地结果，建档不会卡住。
  applyRegionRange(idx, changedColumn) {
    this.setData({ regionIndex: idx, regionRange: region.buildRange(idx) })
    if (region.REGION_MODE !== 'remote') return
    const parents = region.labelsOf(idx).slice(0, Math.min(3, Number(changedColumn) || 0))
    const parentId = parents.filter(function (label) {
      return label !== region.OTHER
    }).join('')
    api.region.list({ parentId: parentId }).then(
      (res) => {
        const list = ((res && res.list) || []).map(function (item) {
          return item.name
        })
        if (!list.length) return
        const col = parents.length
        const next = this.data.regionRange.slice()
        next[col] = list.indexOf(region.OTHER) > -1 ? list : list.concat([region.OTHER])
        this.setData({ regionRange: next })
      },
      function () {}
    )
  },



  onRegionChange(e) {
    const idx = (e.detail.value || this.data.regionIndex).map(function (v) {
      return Number(v)
    })
    this.setData({ regionIndex: idx }, () => this.syncRegion())
  },

  onRegionManualInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const manual = this.data.regionManual.slice()
    manual[index] = e.detail.value
    this.setData({ regionManual: manual })
    this.syncRegion()
  },

  syncRegion() {
    const labels = region.labelsOf(this.data.regionIndex)
    this.setData({
      manualRegion: region.hasOther(labels),
      'form.city': region.compose(labels, this.data.regionManual)
    })
  },

  // 删除当前这条记录：药品 / 复诊 / 库存（2026-10-26 补齐后两者）
  // 以前只有药品能删：复诊建错日期、库存录错药，都只能"改成 0 / 改个日期"糊过去，
  // 列表里永远留着一条错数据。
  deleteSpec() {
    const type = this.data.type
    if (type === 'visit') {
      return {
        name: (this.data.target && this.data.target.title) || '这条复诊',
        content: '删除后这条复诊和它的提醒都会消失，其他记录不受影响。',
        run: function (id) { return api.visit.remove(id, { operatorName: '子女' }) }
      }
    }
    if (type === 'inventory') {
      const stock = this.data.target && this.data.target.stock
      return {
        name: (this.data.target && this.data.target.medicineName) || '这条库存',
        content: '只删除这条余量记录（当前 ' + (stock === '' || stock === undefined ? '未填' : stock) +
          '），药品本身和用药计划都保留。',
        run: function (id) { return api.inventory.remove(id, { operatorName: '子女' }) }
      }
    }
    return {
      name: (this.data.target && this.data.target.name) || '这个药',
      content: '删除后它的用药计划与库存记录会一起删除，老人端今日用药里也不会再出现。',
      run: function (id) { return api.medicine.remove(id) }
    }
  },

  onDelete() {
    if (this.data.busy || !this.id) return
    const spec = this.deleteSpec()
    const name = spec.name
    wx.showModal({
      title: '删除「' + name + '」？',
      content: spec.content,
      confirmText: '删除',
      cancelText: '再想想',
      success: (res) => {
        if (!res.confirm) return
        this.setData({ busy: true })
        spec.run(this.id).then(
          () => {
            this.setData({ busy: false })
            // 删了任何一条记录，档案页/首页的缓存都必须失效（否则 30 秒内还显示已删内容）
            dbVersion.bump()
            wx.showToast({ title: '已删除', icon: 'success' })
            // 延时跳转的句柄存到页面上，onUnload 里回收（t2 P7）
            if (this._navTimer) clearTimeout(this._navTimer)
            this._navTimer = setTimeout(() => {
              this._navTimer = null
              // 与保存同一条路：回来源页，不靠 navigateBack 猜
              this.backToSource()
            }, 600)
          },
          () => this.setData({ busy: false })
        )
      }
    })
  },

  onTimeChange(e) {
    this.setData({ 'form.visitTime': e.detail.value })
  },

  onToggle(e) {
    const list = e.currentTarget.dataset.list
    const index = Number(e.currentTarget.dataset.index)
    const rows = (this.data[list] || []).slice()
    const row = Object.assign({}, rows[index])
    // 「无过敏史 / 无特殊忌口」是互斥项
    const exclusive = FORM_DICT.NO_ALLERGY === row.label || FORM_DICT.NO_TABOO === row.label
    row.checked = !row.checked
    rows[index] = row
    const next = rows.map(function (item) {
      if (item.label === row.label) return item
      if (exclusive && item.checked) {
        return Object.assign({}, item, { checked: false })
      }
      if ((item.label === FORM_DICT.NO_ALLERGY || item.label === FORM_DICT.NO_TABOO) && row.checked) {
        return Object.assign({}, item, { checked: false })
      }
      return item
    })
    const patch = {}
    patch[list] = next
    this.setData(patch)
  },

  onToggleTime(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({
      ['form.times[' + index + '].checked']: !this.data.form.times[index].checked
    })
  },

  // 单位：6 个选项直接点选（原来的滚轮 picker 起点固定在「片」，看着像没生效）
  // 「给谁吃」切换：多选。不选任何家人 = 药留在药箱里待分配（不会有提醒）
  onToggleEater(e) {
    const id = String(e.currentTarget.dataset.id || '')
    if (!id) return
    const list = (this.data.eaterOptions || []).map(function (item) {
      if (String(item.id) !== id) return item
      return { id: item.id, name: item.name, checked: !item.checked }
    })
    this.setData({ eaterOptions: list })
  },

  onPickUnit(e) {
    this.setData({ 'form.unit': e.currentTarget.dataset.unit })
  },

  onToggleKey() {
    this.setData({ 'form.isKeyMed': !this.data.form.isKeyMed })
  },

  onToggleEnabled() {
    this.setData({ 'form.enabled': !this.data.form.enabled })
  },

  onToggleDone() {
    this.setData({ 'form.done': !this.data.form.done })
  },

  onAddCustomTime() {
    const raw = String(this.data.form.customTime || '').trim()
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(raw)) {
      wx.showToast({ title: '时间请按 08:30 填写', icon: 'none' })
      return
    }
    const times = this.data.form.times.slice()
    if (times.some(function (t) { return t.value === raw })) {
      wx.showToast({ title: '这个时间已经有了', icon: 'none' })
      return
    }
    times.push({ value: raw, label: raw, checked: true })
    times.sort(function (a, b) {
      return a.value < b.value ? -1 : 1
    })
    this.setData({ 'form.times': times, 'form.customTime': '' })
  },

  // ---------- 保存 ----------
  // ===== 紧急联系人（2026-10-29）=====
  onContactInput(e) {
    const idx = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    const list = (this.data.form.contacts || []).slice()
    if (!list[idx]) return
    const next = Object.assign({}, list[idx])
    next[field] = String((e.detail && e.detail.value) || '')
    list[idx] = next
    this.setData({ 'form.contacts': list })
  },

  onAddContact() {
    const list = (this.data.form.contacts || []).slice()
    if (list.length >= 3) {
      wx.showToast({ title: '最多填 3 位联系人', icon: 'none' })
      return
    }
    list.push({ name: '', phone: '' })
    this.setData({ 'form.contacts': list })
  },

  onRemoveContact(e) {
    const idx = Number(e.currentTarget.dataset.index)
    const list = (this.data.form.contacts || []).slice()
    list.splice(idx, 1)
    this.setData({ 'form.contacts': list })
  },

  onSave() {
    if (this.data.busy || this.data.blocked) return
    const type = this.data.type
    const payload = this.buildPayload(type)
    if (payload.error) {
      wx.showToast({ title: payload.error, icon: 'none' })
      return
    }
    this.setData({ busy: true })
    const finish = (title) => {
      this.setData({ busy: false })
      wx.showToast({ title: title || '已保存', icon: title && title !== '已保存' ? 'none' : 'success', duration: title && title !== '已保存' ? 2500 : 1500 })
        // 数据变了：让档案页下一次进入时别再用旧数据（见 utils/dbVersion）
        dbVersion.bump()
        // 回跳到来源页，而不是 navigateBack：
        // 页面栈只有一层时 navigateBack 退无可退，兜底成 reLaunch 首页——
        // 刚加完药品就被弹回首页，用户报「添加后会刷新页面回到主页」。
        // 延时跳转的句柄存到页面上，onUnload 里回收（t2 P7）：
        // 用户在这 600ms 内自己点返回时，延时回调不该再退一层
      if (this._navTimer) clearTimeout(this._navTimer)
      this._navTimer = setTimeout(() => {
        this._navTimer = null
        this.backToSource()
      }, 600)
    }

    this.submit(type, payload.data).then(
      (res) => {
        // 新建档案成功后把它设为「当前家人」（2026-11-04）：邀请页空态的「去建档」
        // 就是走这条路的，不写当前家人，建完退回邀请页仍然一句「还没有可以邀请的档案」，
        // 用户会以为没建成。与 pages/family/bind.js 的 openProfile 同一口径。
        if (type === 'elder' && !this.id) {
          const created = (res && (res.elder || res)) || {}
          if (created.id) {
            currentElder.set(created.id)
            this.elderId = created.id
          }
        }
        // 新建药品且填了库存：药建好后立刻把库存挂上去（2026-11-02）
        if (type === 'medicine' && !this.id && payload.inventory) {
          const med = (res && (res.medicine || res)) || {}
          if (!med.id) {
            finish('药已保存，库存没记上')
            return
          }
          return api.inventory.create(Object.assign({ medicineId: med.id }, payload.inventory)).then(
            () => finish('已保存（含库存）'),
            () => finish('药已保存，库存没记上，可在药品页补')
          )
        }
        finish('已保存')
      },
      () => {
        // 请求层已经 toast 了服务端校验文案
        this.setData({ busy: false })
      }
    )
  },

  // 回跳到来源页。
  // 三层兜底，每层都明确，绝不落到「莫名其妙回首页」：
  //   1. 栈里**有上一页** → navigateBack 回去（保持原有的「退一层」手感，也能刷新上一页）
  //   2. 栈里只有本页，但知道来源页 → switchTab / navigateTo 直达来源页
  //   3. 都不知道 → 按表单类型猜一个默认目标；再不行才 reLaunch 首页
  backToSource() {
    if (this.unloaded) return
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() || [] : []

    // 第1 层：确实还有上一页可退
    if (pages.length > 1) {
      router.navigateBack()
      return
    }

    // 第 2/3 层：没有上一页可退，直达来源页或默认页
    const target = this.fromPage || DEFAULT_BACK_BY_TYPE[this.data.type] || ''
    if (!target) {
      router.reLaunch('/pages/index/index')
      return
    }
    // tabBar 页必须用 switchTab；其余用 redirectTo（把本页换掉，避免退不回）
    if (TABBAR_PAGES.indexOf(target) > -1) {
      router.switchTab(target)
    } else {
      router.redirectTo(target, this.elderId ? { elderId: this.elderId } : null)
    }
  },

  submit(type, data) {
    if (type === 'elder') {
      // 没有 id 说明是"新建档案"（邀请页空态进来的）：以前会拼出 PUT /api/elder/ → 404
      if (!this.id && !this.elderId) {
        return api.elder.create(Object.assign({ operatorName: '子女' }, data))
      }
      return api.elder.update(this.id || this.elderId, Object.assign({ operatorName: '子女' }, data))
    }
    if (type === 'medicine') {
      if (this.id) return api.medicine.update(this.id, data)
      // 不传 elderId（2026-11-04）：给谁吃由 payload.elderIds 表达（可多选，也可一个都不选），
      // 药的家庭归属由服务端按选中的家人（一个都没选就按"我的家庭"）决定
      return api.medicine.create(Object.assign({ source: 'manual' }, data))
    }
    if (type === 'plan') return api.plan.update(this.id, data)
    if (type === 'inventory') {
      if (this.id) return api.inventory.update(this.id, data)
      // 只带 medicineId（库存与药一一对应的唯一关联），不传 elderId（2026-11-04）
      return api.inventory.create(Object.assign({ medicineId: this.medicineId }, data))
    }
    if (this.id) return api.visit.update(this.id, Object.assign({ operatorName: '子女' }, data))
    return api.visit.create(Object.assign({ elderId: this.elderId, operatorName: '子女' }, data))
  },

  buildPayload(type) {
    const form = this.data.form
    if (type === 'elder') {
      if (!form.relation) return { error: '请选择您与老人的关系' }
      if (!String(form.name || '').trim()) return { error: '请填写对老人的称呼' }
      if (!form.birthYear) return { error: '请选择出生年份' }
      if (!String(form.city || '').trim()) return { error: '请选择所在城市' }
      if (form.mobile && !/^1\d{10}$/.test(form.mobile)) return { error: '请填写 11 位手机号' }
      // 紧急联系人：填了号码就要合法（老人端会直接拨这个号，错一位就打不通）
      const contacts = (form.contacts || []).filter(function (c) {
        return String((c && (c.phone || c.name)) || '').trim()
      })
      for (let i = 0; i < contacts.length; i += 1) {
        const phone = String(contacts[i].phone || '').replace(/[^0-9-]/g, '')
        if (!/^1[3-9]\d{9}$/.test(phone) && !/^0\d{2,3}-?\d{7,8}$/.test(phone) && !/^\d{7,8}$/.test(phone)) {
          return { error: '第 ' + (i + 1) + ' 位联系人的电话不对，请填 11 位手机号' }
        }
      }
      return {
        data: {
          relation: form.relation,
          name: String(form.name || '').trim(),
          gender: (FORM_DICT.GENDERS[form.genderIndex] || {}).value || 'unknown',
          birthYear: form.birthYear,
          city: form.city,
          mobile: form.mobile,
          contacts: contacts.map(function (c) {
            return { name: String(c.name || '').trim() || '家人', phone: String(c.phone || '').replace(/[^0-9-]/g, '') }
          }),
          allergy: pickedLabels(this.data.allergies),
          disease: pickedLabels(this.data.diseases),
          adviceTags: pickedLabels(this.data.adviceTags),
          doctorAdvice: form.doctorAdvice,
          dietTaboo: pickedLabels(this.data.dietTaboo),
          dietTabooNote: form.dietTabooNote,
          note: form.note,
          photo: this.data.photo || '',
          evidencePhotos: {
            advice: this.data.evAdvice || '',
            disease: this.data.evDisease || '',
            allergy: this.data.evAllergy || ''
          }
        }
      }
    }
    if (type === 'medicine') {
      const times = pickedTimes(form.times)
      if (!String(form.medName || '').trim()) return { error: '请填写药品名称' }
      if (!times.length) return { error: '请至少选择一个服用时间' }
      const data = {
        name: String(form.medName).trim(),
        spec: form.spec,
        // 剂量按录入原文提交，不做换算（F-C01）
        dose: form.dose,
        unit: form.unit,
        times: times,
        isKeyMed: !!form.isKeyMed,
        reminderText: form.reminderText,
        photo: this.data.photo || '',
        // 「给谁吃」（2026-11-03）：可以一个都不选 —— 药只进家庭药箱，不建计划、不提醒，
        // 之后在药品页再分配。选中的每位家人各落一条用药计划。
        elderIds: (this.data.eaterOptions || []).filter(function (o) { return o.checked }).map(function (o) { return o.id })
      }
      // 新建药品时允许**顺手把库存记上**（2026-11-02 用户要求）：
      // 库存字段不属于药品 API 的 body，单独作为 inventory 带出，保存成功后再建。
      let inventory = null
      if (!this.id && hasInventoryInput(form)) {
        const stock = String(form.stock === '' || form.stock === undefined ? '' : form.stock).trim()
        if (stock && !/^\d+(\.5)?$/.test(stock)) return { error: '库存请填 0 以上的数字，最小步进 0.5' }
        const expiredAt = String(form.expiredAt || '').trim()
        if (expiredAt && !/^\d{4}-\d{2}(-\d{2})?$/.test(expiredAt)) {
          return { error: '有效期请按 2026-09 或 2026-09-30 填写' }
        }
        inventory = {
          stock: stock,
          unit: form.unit || '片',
          lowThreshold: String(form.lowThreshold === undefined || form.lowThreshold === null ? '' : form.lowThreshold).trim(),
          expiredAt: expiredAt
        }
      }
      return { data: data, inventory: inventory }
    }
    if (type === 'plan') {
      const times = pickedTimes(form.times)
      if (!times.length) return { error: '请至少保留一个服用时间' }
      return { data: { times: times, enabled: !!form.enabled, note: form.planNote, operatorName: '子女' } }
    }
    if (type === 'inventory') {
      if (!this.id && !this.medicineId) {
        return { error: '这条库存没有关联的药品，请从药品页重新进入' }
      }
      return {
        data: {
          stock: form.stock,
          unit: form.unit,
          lowThreshold: form.lowThreshold,
          expiredAt: form.expiredAt,
          operatorName: '子女'
        }
      }
    }
    const date = String(form.visitDate || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: '请选择复诊日期' }
    const time = String(form.visitTime || '').trim() || '09:00'
    return {
      data: {
        title: String(form.visitTitle || '').trim() || '去医院',
        visitType: (VISIT_TYPES[form.visitTypeIndex] || {}).value || 'outpatient',
        hospital: form.hospital,
        visitAt: date + ' ' + time,
        note: form.visitNote,
        done: !!form.done
      }
    }
  },

  // ==================== 拍照识别 / 图片 ====================
  // 统一入口：选图 → 压缩 → 读 base64。压缩是为了别把几 MB 的原图塞进云库文档
  // （文档上限 16MB，但列表接口会全量带 photo，图大了整个列表都会被拖慢）。
  // fail 兜底是必须的：「上传照片」和「拍照识药」两个按钮共用这一个入口，
  // chooseMedia 缺 fail 时，相机权限被拒 / 老基础库不支持 / 用户取消全都会静默失败，
  // 用户看到的就是「按了没反应」（实测反馈）。取消不算错误，别弹提示骚扰。
  pickImageBase64(cb) {
    // 选图弹层期间加锁：「上传照片」和「拍照识药」共用这个入口，
    // 不锁的话连点会重复拉起相机/相册
    if (this._picking) return
    this._picking = true
    const done = (b64) => {
      this._picking = false
      if (b64) cb(b64)
    }
    // 以下所有退出路径都要释放锁（含用户取消），故统一走 done()
    if (typeof wx.chooseMedia !== 'function') {
      // 老基础库没有 chooseMedia，退回 chooseImage（能力等价，参数名不同）
      wx.chooseImage({
        count: 1,
        sizeType: ['compressed'],
        sourceType: ['album', 'camera'],
        success: (res) => {
          const path = (res.tempFilePaths || [])[0]
          if (!path) {
            this._picking = false
            wx.showToast({ title: '没拿到图片，请再试一次', icon: 'none' })
            return
          }
          this.compressAndRead(path, done)
        },
        fail: (err) => {
          this._picking = false
          this.onPickImageFail(err)
        }
      })
      return
    }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: (res) => {
        const file = (res.tempFiles || [])[0]
        if (!file || !file.tempFilePath) {
          this._picking = false
          wx.showToast({ title: '没拿到图片，请再试一次', icon: 'none' })
          return
        }
        this.compressAndRead(file.tempFilePath, done)
      },
      fail: (err) => {
        this._picking = false
        this.onPickImageFail(err)
      }
    })
  },

  onPickImageFail(err) {
    const msg = String((err && err.errMsg) || '')
    // 用户主动取消不是错误，安静退场
    if (msg.indexOf('cancel') > -1) return
    if (msg.indexOf('auth') > -1 || msg.indexOf('deny') > -1) {
      wx.showToast({ title: '没有相机/相册权限，请在设置里允许', icon: 'none', duration: 3000 })
      return
    }
    wx.showToast({ title: '打不开相机，请稍后再试', icon: 'none', duration: 2500 })
  },

  // 压缩 → 读 base64（2026-10-26 改为自动降质）：
  // 云函数事件体约 5MB、云库单文档 1MB，图片必须压到 150KB 字符以内（见 utils/photoSize.js）。
  // 全部级别用尽仍超限时 cb('') 并提示重拍 —— cb 内部负责释放选图锁，不会卡死。
  compressAndRead(tempFilePath, cb) {
    photoSize.compressToLimit(tempFilePath).then(
      (r) => { cb(r.base64) },
      (err) => {
        cb('')
        wx.showToast({ title: (err && err.message) || photoSize.TOO_LARGE_TIP, icon: 'none', duration: 2500 })
      }
    )
  },

  readImageBase64(path, cb) {
    try {
      const base64 = String(wx.getFileSystemManager().readFileSync(path, 'base64') || '')
      if (base64) cb(base64)
      else {
        // 空值也要交还控制权：cb 内部负责释放选图锁，不调它锁就永久卡住，
        // 之后「上传照片 / 拍照识药」再按都是没反应。
        cb('')
        wx.showToast({ title: '图片读取失败，请换一张', icon: 'none' })
      }
    } catch (e) {
      cb('')
      wx.showToast({ title: '图片读取失败，请换一张', icon: 'none' })
    }
  },

  // 药品/档案照片：拍完立即预览（未保存也能看到，保存时才真正入库）
  onPickPhoto() {
    this.pickImageBase64((b64) => {
      if (!b64) return
      this.setData({ photo: b64 })
    })
  },

  onRemovePhoto() {
    this.setData({ photo: '' })
  },

  // 拍药盒 → 识别 → 弹层人工逐条勾选 → 自动填药名/规格（绝不自动全选/自动保存）
  onRecognizeMedicine() {
    if (this.data.recognizing) return
    this.pickImageBase64((b64) => {
      if (!b64) return
      this.setData({ recognizing: true })
      api.photo.recognize(null, b64).then((res) => {
        const items = (res && res.items) || []
        // 顺手把这张药盒照存进表单照片位：识别完就是药盒照片，省得再拍一次
        this.setData({ photo: b64 })
        if (!items.length) {
          wx.showToast({ title: '没认出药盒上的字，可手动录入', icon: 'none' })
          this.setData({ recognizing: false })
          return
        }
        this.setData({
          recognizing: false,
          recogOpen: true,
          recogSource: res.source === 'ai' ? 'ai' : 'mock',
          recogNotice: res.notice || '',
          recogItems: items,
          recogChecked: items.map(function () { return true })
        })
      }, (err) => {
        this.setData({ recognizing: false })
        wx.showToast({ title: (err && err.message) || '识别没成功，可手动录入', icon: 'none' })
      })
    })
  },

  onToggleRecogItem(e) {
    const idx = Number(e.currentTarget.dataset.index)
    const checked = (this.data.recogChecked || []).slice()
    checked[idx] = !checked[idx]
    this.setData({ recogChecked: checked })
  },

  onCloseRecog() {
    this.setData({ recogOpen: false })
  },

  // 空处理器：识别结果弹层的 `catchtouchmove="noop"` 靠它吃住滑动手势
  // （没定义时控制台会报 does not have a method noop，且底层页面还能跟着滚）
  noop() {},

  // 只把**勾中**的候选写进表单；多条勾中时拼接成「A / B」（后到的不会顶掉先前的）
  onApplyRecog() {
    const items = this.data.recogItems || []
    const picked = items.filter(function (_, i) { return (this.data.recogChecked || [])[i] }, this)
    if (picked.length) {
      const names = picked.map(function (x) { return x.name }).filter(Boolean)
      const specs = picked.map(function (x) { return x.spec }).filter(Boolean)
      this.setData({
        form: Object.assign({}, this.data.form, {
          medName: names.join(' / '),
          spec: specs.join(' / ')
        })
      })
      wx.showToast({ title: '已填入 ' + picked.length + ' 条，请核对', icon: 'none' })
    }
    this.setData({ recogOpen: false })
  },

  // 拍病历/诊断书/说明书 → 提取疾病、医嘱、过敏 → 自动填档案表单
  // 只填**当前为空**的字段：用户手写过的不覆盖（手写优先于 AI 猜的）。
  // kind: 'disease'（病史凭证图）| 'advice'（医嘱凭证图）| ''（顶部入口，只识别不留图）
  recognizeProfileFromImage(b64, kind) {
    this.setData({ profRecognizing: true })
    api.photo.recognize(null, b64, 'profile').then((res) => {
      const p = res && res.profile
      if (!p) {
        this.setData({ profRecognizing: false })
        wx.showToast({ title: '没认出档案信息，可手动填写', icon: 'none' })
        return
      }
      const form = this.data.form
      const next = Object.assign({}, form)
      let filled = 0
      // 医嘱：只填空字段
      if (!String(form.doctorAdvice || '').trim() && p.doctorAdvice) {
        next.doctorAdvice = p.doctorAdvice
        filled++
      }
      // 疾病/过敏：与已勾选项合并去重（不覆盖用户已选的）
      const mergeChips = (chips, extra) => {
        if (!extra || !extra.length) return chips
        const have = pickedLabels(chips)
        const add = extra.filter(function (x) { return have.indexOf(x) === -1 })
        if (!add.length) return chips
        filled++
        return chips.concat(add.map(function (label) { return { label: label, checked: true } }))
      }
      const diseases = mergeChips(this.data.diseases, p.disease)
      const allergies = mergeChips(this.data.allergies, p.allergy)
      this.setData({
        profRecognizing: false,
        form: next,
        diseases: diseases,
        allergies: allergies
      })
      wx.showToast({
        title: filled ? '已填入 ' + filled + ' 项，请核对' : '表里都填过了，没有新内容',
        icon: 'none'
      })
    }, (err) => {
      this.setData({ profRecognizing: false })
      wx.showToast({ title: (err && err.message) || '识别没成功，可手动填写', icon: 'none' })
    })
  },

  // 顶部「拍照识别档案」入口：只识别、不留图（图由下方两个凭证位各自管理）
  onRecognizeProfile() {
    if (this.data.profRecognizing) return
    this.pickImageBase64((b64) => {
      if (!b64) return
      this.recognizeProfileFromImage(b64, '')
    })
  },

  // 拍凭证图：kind='advice' 医嘱 / 'disease' 病史 / 'allergy' 过敏
  // 一次拍照同时做两件事：① 留下医生原文的图（可信度）② 顺手识别填空（省事）
  // kind → data 字段的映射只留这一份，别再各写一套三元（early 版本就因为只认 advice/disease，
  // 过敏凭证既拍不了也删不了）。
  evidenceKeyOf(kind) {
    if (kind === 'advice') return 'evAdvice'
    if (kind === 'allergy') return 'evAllergy'
    return 'evDisease'
  },

  onPickEvidence(e) {
    const kind = e.currentTarget.dataset.kind || 'disease'
    if (this.data.profRecognizing) return
    this.pickImageBase64((b64) => {
      if (!b64) return
      const patch = {}
      patch[this.evidenceKeyOf(kind)] = b64
      this.setData(patch)
      this.recognizeProfileFromImage(b64, kind)
    })
  },

  onRemoveEvidence(e) {
    const patch = {}
    patch[this.evidenceKeyOf(e.currentTarget.dataset.kind || 'disease')] = ''
    this.setData(patch)
  },

  // 手动点返回。与保存/删除后走同一条路：能退一层就退，退不了就去来源页。
  // 原先只navigateBack，栈里没有上一页时被兜底成 reLaunch 首页——
  // 用户会以为「点返回怎么回到主页了」。
  onBack() {
    this.backToSource()
  },

  goPrivacy() {
    router.navigateTo('/pages/consent/privacy')
  }
})
