// pages/family/bind —— 子女代建家人档案（3 屏：基础信息 → 慢病过敏 → 药品与 AI 整理）
// 异常分支：断网草稿落 storage；重复建档先按「手机号 + 称呼」提示
const api = require('../../api/index')
const photoSize = require('../../utils/photoSize')
const storage = require('../../utils/storage')
const router = require('../../utils/router')
const util = require('../../utils/util')
const config = require('../../config/index')
const track = require('../../utils/track')
const dbVersion = require('../../utils/dbVersion')
const currentElder = require('../../utils/currentElder')

// 表单词典与字段用途标注统一取自 config（单一来源，与 pages/family/edit 共用）
const FORM_DICT = config.FORM_DICT

const DRAFT_KEY = 'bind_draft'

// 医嘱 / 忌口词典取自 config（单一真相源，mock 与页面共用同一份）
// 「无特殊忌口」为互斥项：选中清空其余，反之亦然
const NO_TABOO = FORM_DICT.NO_TABOO
// 「无过敏史」是「无限制」标记，既不参与互斥之外的语义，也不该被当成过敏原送去做核对
const NO_ALLERGY = FORM_DICT.NO_ALLERGY

// 健康信息授权对应的 consent scope（与 mock/data.js 的 policy.scopes[health].covers 一致）
const HEALTH_SCOPES = ['ai_organize', 'photo_recognize', 'voice_ask']
// 选择「暂不填」后的功能受限说明（F-F02 的降级路径必须写清楚）
const SKIP_TIP = '已选择暂不填健康信息：提醒、记录、拍照存药箱仍可用；AI 整理与档案问答会停用。随时可在「我的 → 隐私与授权」重新同意。'
const AI_OFF_TIP = '健康信息未授权：AI 整理已停用，可改用下面的「手动添加药品」，或到「我的 → 隐私与授权」重新同意。'

// 策划书 §11.2 固定话术，逐字落地，不允许改写/缩短
const COPY = {
  t1: 'AI 生成，仅供参考',
  t3: '以下内容由 AI 整理，请核对后确认；不构成医疗建议',
  t10: '暂时整理不了，可以自己填写。'
}

// 关系改为自由文本输入，不再需要 RELATIONS 列表（FORM_DICT.RELATIONS 仍供edit.js 等使用）
const region = require('../../utils/region')
const GENDERS = FORM_DICT.GENDERS
const DISEASES = FORM_DICT.DISEASES
const ALLERGIES = FORM_DICT.ALLERGIES
const STEP_TOTAL = 3
// 提交防连点的自愈时限（2026-10-28 用户反馈「点了没反应」）：
// 请求没回音时如果一直锁着，之后所有点击都会被静默 return —— 超时自愈并给提示。
const SUBMIT_STALE_MS = 20000

function buildYears() {
  const current = new Date().getFullYear()
  const years = []
  for (let y = current; y >= 1925; y--) years.push(String(y))
  return years
}

function today() {
  return util.formatTime(Date.now(), 'YYYY-MM-DD')
}

function cloneList(list) {
  return (list || []).map(function (item) {
    return Object.assign({}, item)
  })
}

// 剂量文案：dose 常自带单位（dose='1片' + unit='片'），直接拼接会显示成「每次 1片片」。
// 走 util.joinDose 统一口径；剂量缺失时给可读兜底，避免出现「每次 片」这种半截话。
function decorateMed(med, extra) {
  const doseText = util.joinDose(med.dose, med.unit) || '剂量待补'
  return Object.assign({}, med, extra || {}, {
    doseText: doseText,
    metaText: [med.spec, '每次 ' + doseText].filter(Boolean).join(' · ')
  })
}

function freshManual() {
  return {
    name: '',
    spec: '',
    dose: '',
    unit: '片',
    isKeyMed: false,
    times: cloneList(FORM_DICT.TIME_SLOTS)
  }
}

// 建档完成后去看这份档案：profile 是 tabBar 页——wx.redirectTo / wx.navigateTo 都跳不过去
//（会必然失败），之前失败后由 router 兜底 switchTab，而 switchTab 不接受 query——
// id 被丢掉后档案页只能取 elder.list() 的第一条，于是「查看档案」看的是另一位家人（t2 P1）。
// 现在按裁定 11 的修法：**写入「当前老人」唯一来源 + switchTab 到档案页**，
// 档案页 onShow 读同一个来源（utils/currentElder），参数不再依赖 query。
function openProfile(elderId) {
  currentElder.set(elderId)
  return router.switchTab('/pages/family/profile')
}

Page({
  data: {
    step: 0,
    stepTotal: STEP_TOTAL,
    steps: ['基础信息', '慢病过敏', '药品整理'],
    // years 给出生年份滚轮的取值范围（JS 侧按 form.birthYear 反查下标），
    // 不在 wxml 里直接渲染——审查脚本会把它误报成「未使用」，这里留一句备查。
    years: buildYears(),
    thisYear: new Date().getFullYear(),
    // 所在地区：省 / 市 / 区县 / 镇 四级联动（子集 + 每级「其他（手动填写）」）
    regionRange: region.buildRange([0, 0, 0, 0]),
    regionIndex: [0, 0, 0, 0],
    regionManual: ['', '', '', ''],
    manualRegion: false,
    // 地区数据来源：'cloud' 来自 GET /api/region/list，'local' 是内置兜底子集
    regionSource: 'local',
    genders: GENDERS,
    copy: COPY,
    form: {
      relation: '',
      name: '',
      genderIndex: 2,
      birthYear: '',
      birthYearIndex: -1,
      city: '',
      cityIndex: -1,
      mobile: ''
    },
    diseases: DISEASES.map(function (label) { return { label: label, checked: false } }),
    allergies: ALLERGIES.map(function (label) { return { label: label, checked: false } }),
    // 选「其他慢性病 / 其他过敏」时展开的输入框：填具体内容。
    // 用计算字段判断开合，不硬编码索引——以后往选项里加项不会错位。
    diseaseOther: '',
    allergyOther: '',
    diseaseOtherOpen: false,
    allergyOtherOpen: false,
    // 凭证图（base64）：病史、过敏、医嘱各一张。文字是家属转述，图是医生原文。
    evDisease: '',
    evAllergy: '',
    evAdvice: '',
    adviceTags: config.ADVICE_TAGS.map(function (label) { return { label: label, checked: false } }),
    dietTaboo: config.DIET_TABOO.map(function (label) { return { label: label, checked: false } }),
    doctorAdvice: '',
    dietTabooNote: '',
    note: '',
    rawText: '',
    aiLoading: false,
    // 凭证图 AI 识别中：三张凭证位共用一个锁，避免连点重复请求
    profRecognizing: false,
    // 第 3 屏药盒图 + 识别态（与凭证位独立，互不阻塞）
    medRecognizing: false,
    evMedicine: '',
    aiDone: false,
    aiMedicines: [],
    aiWarnings: [],
    aiSuggestions: [],
    aiRejected: [],
    healthGranted: true,
    consentAsked: false,
    consentPanel: false,
    skipTip: SKIP_TIP,
    aiOffTip: AI_OFF_TIP,
    manual: freshManual(),
    submitting: false,
    // 页内确认（2026-10-28：用户反馈"点完成建档没弹确认框"——系统 showModal 弹不出来时
    // 整条提交链就断了。改成页面内卡片，不依赖系统弹窗，一定看得见）
    confirmSubmitOpen: false,
    confirmSubmitDesc: ''
  },

  onLoad() {
    // 上次建档已成功、药品录入中断时，草稿会带上 elderId 用于跳过重复建档
    this.partialElderId = ''
    this.consentBusy = false
    this._navTimer = null
    this.loadHealthConsent()
    this.loadRegionProvinces()
    this.restoreDraftIfAny()
  },

  onUnload() {
    // 建档成功后的 600ms 延时跳转必须回收（t2 P7）
    if (this._navTimer) {
      clearTimeout(this._navTimer)
      this._navTimer = null
    }
  },

  // 健康信息授权状态（F-F02）：撤回后 AI 整理停用，页面必须给降级提示
  loadHealthConsent() {
    api.consent.state().then(
      (state) => {
        const health = ((state && state.items) || []).filter(function (item) {
          return item.key === 'health'
        })[0]
        this.setData({ healthGranted: !!(health && health.granted) })
      },
      function () {}
    )
  },

  // 建档第 2 步的独立同意面板（策划书 11.3）：同意并继续 / 暂不填，各自留痕
  onConsentAgree() {
    if (this.consentBusy) return
    this.consentBusy = true
    api.consent
      .agree({ scope: HEALTH_SCOPES, evidence: '建档第 2 步独立同意面板（同意并继续）' })
      .then(
        () => {
          this.consentBusy = false
          // 相对推进（原先写死 step:1）：草稿恢复到第 2/3 屏、或用户回到第 1 屏再触发
          // 同意面板时，写死会把用户直接扔到第 2 屏，看起来就是「上一步/下一步跳过了第二个」。
          this.setData({ consentPanel: false, consentAsked: true, healthGranted: true, step: this.data.step + 1 })
        },
        () => {
          this.consentBusy = false
          wx.showToast({ title: '网络异常，请再点一次「同意并继续」', icon: 'none', duration: 2500 })
        }
      )
  },

  onConsentSkip() {
    if (this.consentBusy) return
    this.consentBusy = true
    // 暂不填 = 未同意：写一条撤回流水留痕，AI 整理随之停用（提醒与记录不受影响）
    api.consent
      .revoke({ scope: HEALTH_SCOPES, evidence: '建档第 2 步选择暂不填（功能受限）' })
      .then(
        () => {
          this.consentBusy = false
          this.setData({ consentPanel: false, consentAsked: true, healthGranted: false, step: this.data.step + 1 })
          wx.showToast({ title: '已选择暂不填，可随时开启', icon: 'none', duration: 2500 })
        },
        () => {
          this.consentBusy = false
          wx.showToast({ title: '网络异常，请再点一次「暂不填」', icon: 'none', duration: 2500 })
        }
      )
  },

  restoreDraftIfAny() {
    const draft = storage.get(DRAFT_KEY, null)
    if (!draft) return
    // 草稿携带 elderId = 上次建档已完成，恢复后重试只补录药品
    this.partialElderId = draft.elderId || ''
    wx.showModal({
      title: '发现未完成的草稿',
      content: '是否继续上次的建档填写？',
      confirmText: '继续填写',
      cancelText: '重新开始',
      success: (res) => {
        if (!res.confirm) {
          // 重新开始：连同已建档的痕迹一起丢弃
          this.partialElderId = ''
          storage.remove(DRAFT_KEY)
          return
        }
        const form = Object.assign({}, this.data.form, draft.form || {})
        form.birthYearIndex = this.data.years.indexOf(form.birthYear)
        form.genderIndex = Math.max(0, GENDERS.findIndex(function (g) { return g.value === form.gender }))
        this.setData({
          step: Math.min(STEP_TOTAL - 1, Number(draft.step) || 0),
          // 草稿是从第 2/3 屏存下来的，说明同意面板当时已经问过。
          // 不同步标记的话，用户回到第 1 屏点「下一步」会**再弹一次**同意面板，
          // 同意后又被送回第 2 屏——这正是实测的「上一步/下一步跳过第二个」。
          consentAsked: true,
          form: form,
          diseases: draft.diseases || this.data.diseases,
          allergies: draft.allergies || this.data.allergies,
          // 「其他」的具体内容 + 凭证图也要跟着草稿走（否则恢复后输入框空了、图还在）
          diseaseOther: draft.diseaseOther || '',
          allergyOther: draft.allergyOther || '',
          evDisease: draft.evDisease || '',
          evAllergy: draft.evAllergy || '',
          evAdvice: draft.evAdvice || '',
          evMedicine: draft.evMedicine || '',
          adviceTags: draft.adviceTags || this.data.adviceTags,
          dietTaboo: draft.dietTaboo || this.data.dietTaboo,
          doctorAdvice: draft.doctorAdvice || '',
          dietTabooNote: draft.dietTabooNote || '',
          note: draft.note || '',
          rawText: draft.rawText || '',
          aiMedicines: (draft.aiMedicines || []).map(function (item) {
            return decorateMed(item)
          }),
          aiWarnings: draft.aiWarnings || [],
          aiSuggestions: draft.aiSuggestions || [],
          aiDone: !!(draft.aiMedicines && draft.aiMedicines.length),
          manual: draft.manual || freshManual()
        })
        // 地址回填：能对上子集就定位到对应列，对不上就切到手填
        const draftCity = (draft.form && draft.form.city) || ''
        const regionIdx = region.indexOfAddress(draftCity)
        if (regionIdx) {
          this.setData({ regionIndex: regionIdx, regionRange: region.buildRange(regionIdx) })
        } else if (draftCity) {
          this.setData({
            manualRegion: true,
            regionManual: ['', '', '', draftCity]
          })
        }
      }
    })
  },

  // ---------- 第 1 屏：基础信息 ----------
  // 「您与老人的关系」是自由文本输入（onFormInput + data-field="relation"），
  // 不再是下拉选择：下拉那 11 项覆盖不住真实亲属称谓（姐夫、姨、表姑…），
  // 逼用户选「其他」还得二次输入，比直接打字更麻烦。原onRelationChange 随之移除。

  // 出生年份用原生「年」滚轮（100 个年份的 selector 太长、滑起来慢）
  onBirthYearChange(e) {
    const year = String(e.detail.value || '').slice(0, 4)
    if (!year) return
    this.setData({
      'form.birthYear': year,
      'form.birthYearIndex': this.data.years.indexOf(year)
    })
  },

  onGenderChange(e) {
    this.setData({ 'form.genderIndex': Number(e.detail.value) })
  },

  // 地区：列变化时重算后续列，最终值用 labelsOf + 手填内容组装
  onRegionColumn(e) {
    const idx = this.data.regionIndex.slice()
    const column = Number(e.detail.column)
    idx[column] = Number(e.detail.value)
    this.applyRegionRange(idx, column)
  },

  // 地区数据源：默认走 GET /api/region/list（config/regions.js 的 REGION_MODE='remote'），
  // 前端 config/regions.js 只作**离线兜底**——接口失败时保留本地子集，建档不会卡住。
  applyRegionRange(idx, changedColumn) {
    this.setData({ regionIndex: idx, regionRange: region.buildRange(idx) })
    if (region.REGION_MODE !== 'remote') return
    // changedColumn 为 0 表示整表重建（如进页面首次加载省级列表），此时不裁剪任何一级
    const keepAll = Number(changedColumn) < 0
    const parents = region.labelsOf(idx).slice(0, keepAll ? 0 : Math.min(3, changedColumn))
    const parentId = parents.filter(function (label) {
      return label !== region.OTHER
    }).join('')
    api.region.list({ parentId: parentId }).then(
      (res) => {
        const list = ((res && res.list) || []).map(function (item) {
          return item.name
        })
        this.setData({ regionSource: (res && res.source) || 'local' })
        if (!list.length) return
        const col = parents.length
        const next = this.data.regionRange.slice()
        // 云端返回的子集通常不带「其他（手动填写）」，补上，否则用户没法填不在库里的小地方
        next[col] = list.indexOf(region.OTHER) > -1 ? list : list.concat([region.OTHER])
        this.setData({ regionRange: next })
      },
      // 接口失败：静默保留本地子集。不能弹错误打断建档，地区是选填偏好项，兜底可用即可。
      function () {
        this.setData({ regionSource: 'local' })
      }.bind(this)
    )
  },

  // 进页面即拉省级列表：否则 multiSelector 首屏仍显示 config 里的本地快照，
  // 要用户点开 picker 触发 bindcolumnchange 才换成云端数据。
  loadRegionProvinces() {
    if (region.REGION_MODE !== 'remote') return
    const idx = this.data.regionIndex.slice()
    this.applyRegionRange(idx, -1)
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

  // 把四级选择（含手填）组装成地址字符串写进 form.city
  syncRegion() {
    const labels = region.labelsOf(this.data.regionIndex)
    const manual = this.data.regionManual
    const city = region.compose(labels, manual)
    this.setData({
      manualRegion: region.hasOther(labels),
      'form.city': city
    })
  },

  onFormInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({
      ['form.' + field]: e.detail.value
    })
  },

  // ---------- 第 2 屏：慢病与过敏史 ----------
  // ---------- 「其他」展开输入框 + 凭证图 ----------
  onDiseaseOtherInput(e) {
    this.setData({ diseaseOther: e.detail.value })
    // 一开始打字就自动勾上「其他慢性病」，省得用户忘了点那个胶囊
    const idx = this.data.diseases.findIndex(function (item) { return item.label === '其他慢性病' })
    if (idx > -1 && !this.data.diseases[idx].checked) {
      this.setData({ ['diseases[' + idx + '].checked']: true })
    }
  },

  onAllergyOtherInput(e) {
    this.setData({ allergyOther: e.detail.value })
    const idx = this.data.allergies.findIndex(function (item) { return item.label === '其他过敏' })
    if (idx > -1 && !this.data.allergies[idx].checked) {
      this.setData({ ['allergies[' + idx + '].checked']: true })
    }
  },

  // 选图 → 压缩 → 读 base64的统一入口（与 pages/family/edit 的 pickImageBase64 同构）。
  // 压缩是为了别把几 MB 原图塞进云库文档（文档上限 16MB，列表接口会全量带图）。
  //fail 必须兜住：用户取消、系统拒绝相机权限、老基础库不支持 chooseMedia
  // 都会走这里，否则就是「点了没反应」——这正是之前实测反馈的 bug。
  pickImageBase64(cb) {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: (res) => {
        const file = (res.tempFiles || [])[0]
        if (!file || !file.tempFilePath) {
          wx.showToast({ title: '没拿到图片，请再试一次', icon: 'none' })
          return
        }
        // 自动降质压缩（2026-10-26）：逐级降到 150KB 字符以内。
        // 云函数事件体约 5MB、云库单文档 1MB，都是 mock 内存环境测不出来的硬限制，
        // 四张 1.5MB 的图会让「完成建档」必然失败 —— 现在自动降到安全大小。
        photoSize.compressToLimit(file.tempFilePath).then(
          function (r) { cb(r.base64) },
          function (err) {
            wx.showToast({ title: (err && err.message) || photoSize.TOO_LARGE_TIP, icon: 'none', duration: 2500 })
          }
        )
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '')
        // 用户主动取消不是错误，别弹提示骚扰
        if (msg.indexOf('cancel') > -1) return
        wx.showToast({ title: '打不开相机，请检查相机权限', icon: 'none', duration: 2500 })
      }
    })
  },

  // 拍病历/诊断书/过敏报告/处方单 → 提取疾病、医嘱、过敏 → 自动填档案表单。
  // 只填**当前为空**的字段：用户手写过的内容优先于 AI 猜的（手写 > AI）。
  // 与 pages/family/edit.js 的 recognizeProfileFromImage 同一套口径，两页行为一致。
  // kind: 'disease'（病史凭证）| 'allergy'（过敏凭证）| 'advice'（医嘱凭证）
  recognizeProfileFromImage(b64) {
    this.setData({ profRecognizing: true })
    api.photo.recognize(null, b64, 'profile').then((res) => {
      this.setData({ profRecognizing: false })
      const p = res && res.profile
      if (!p) {
        wx.showToast({ title: '没认出档案信息，可手动填写', icon: 'none' })
        return
      }
      let filled = 0
      // 医嘱：只填空字段（这张图是处方单/出院小结，最可能带出医嘱）
      const advice = String(p.doctorAdvice || '').trim()
      if (advice && !String(this.data.doctorAdvice || '').trim()) {
        this.setData({ doctorAdvice: advice })
        filled++
      }
      // 疾病 / 过敏：与已勾选项合并去重（不覆盖用户已选的，也不重复勾）
      const mergeChips = (chips, extra) => {
        const list = cloneList(chips)
        const have = list.filter(function (c) { return c.checked }).map(function (c) { return c.label })
        const add = (extra || []).filter(function (x) {
          const label = String(x || '').trim()
          return label && have.indexOf(label) === -1
        })
        if (!add.length) return { list: list, added: 0 }
        add.forEach(function (label) { list.push({ label: String(label).trim(), checked: true }) })
        return { list: list, added: add.length }
      }
      const d = mergeChips(this.data.diseases, p.disease)
      const a = mergeChips(this.data.allergies, p.allergy)
      this.setData({ diseases: d.list, allergies: a.list })
      filled += d.added + a.added
      this.syncOtherOpen()
      wx.showToast({
        title: filled ? '已识别填入 ' + filled + ' 项，请核对' : '表里都填过了，没有新内容',
        icon: 'none',
        duration: 2500
      })
    }, (err) => {
      this.setData({ profRecognizing: false })
      // 授权被撤回时展示服务端给的可读说明，其余走降级话术
      const message = (err && err.message) || ''
      const byConsent = message.indexOf('授权') > -1
      wx.showToast({ title: byConsent ? message : '识别没成功，可手动填写', icon: 'none', duration: byConsent ? 3000 : 2000 })
    })
  },

  // kind: 'disease' 病史凭证 / 'allergy' 过敏凭证 / 'advice' 医嘱凭证
  // 一次拍照做两件事：① 留下医生原文的图（可信度）② 顺手 AI 识别填空（省事）
  onPickEvidence(e) {
    const kind = e.currentTarget.dataset.kind
    if (this.data.profRecognizing) return
    if (!this.data.healthGranted) {
      // 未授权健康信息就别偷偷上传照片，AI 整理随之停用（F-F02 的降级口径）
      wx.showToast({ title: '未授权健康信息，暂不能拍照识别', icon: 'none', duration: 2500 })
      return
    }
    this.pickImageBase64((b64) => {
      if (!b64) return
      this.setData(kind === 'disease' ? { evDisease: b64 } : (kind === 'allergy' ? { evAllergy: b64 } : { evAdvice: b64 }))
      this.recognizeProfileFromImage(b64)
    })
  },

  onRemoveEvidence(e) {
    const kind = e.currentTarget.dataset.kind
    this.setData(kind === 'disease' ? { evDisease: '' } : (kind === 'allergy' ? { evAllergy: '' } : { evAdvice: '' }))
  },

  // 第 3 屏：拍药盒 / 处方单 → 识别药名规格 → 拼成一句话填进「用药情况描述」。
  // 只填空位：用户已经打过字的描述不会被覆盖（手写 > AI 猜的，与第 2 屏同一口径）。
  onPickMedicinePhoto() {
    if (this.data.medRecognizing) return
    if (!this.data.healthGranted) {
      // 未授权健康信息就别偷偷上传照片（F-F02 降级口径，与凭证位一致）
      wx.showToast({ title: '未授权健康信息，暂不能拍照识别', icon: 'none', duration: 2500 })
      return
    }
    this.pickImageBase64((b64) => {
      if (!b64) return
      this.setData({ evMedicine: b64, medRecognizing: true })
      api.photo.recognize(null, b64, 'medicine').then((res) => {
        this.setData({ medRecognizing: false })
        const items = (res && res.items) || []
        const named = items.filter(function (it) {
          return it && String(it.name || '').trim() && it.matched
        })
        if (!named.length) {
          wx.showToast({ title: '没认出药名，可自己打一行', icon: 'none' })
          return
        }
        // 拼成「早 晚各吃一片」这种可读句子，AI 整理器能直接解析
        const text = named.map(function (it) {
          const spec = String(it.spec || '').trim()
          return spec ? it.name + '（' + spec + '）' : it.name
        }).join('、')
        const exist = String(this.data.rawText || '').trim()
        this.setData({ rawText: exist ? exist + ' ' + text : text })
        wx.showToast({
          title: '已填入 ' + named.length + ' 种药，点下方整理',
          icon: 'none',
          duration: 2500
        })
      }, (err) => {
        this.setData({ medRecognizing: false })
        const message = (err && err.message) || ''
        const byConsent = message.indexOf('授权') > -1
        wx.showToast({ title: byConsent ? message : '识别没成功，可手动填写', icon: 'none', duration: byConsent ? 3000 : 2000 })
      })
    })
  },

  onRemoveMedicinePhoto() {
    this.setData({ evMedicine: '' })
  },

  // 「其他慢性病 / 其他过敏」输入框的开合：按 label 判断，不硬编码索引
  // （以后往选项里加项不会错位）。onToggle 与输入框联动时都要调它。
  syncOtherOpen() {
    const dOpen = this.data.diseases.some(function (item) { return item.checked && item.label === '其他慢性病' })
    const aOpen = this.data.allergies.some(function (item) { return item.checked && item.label === '其他过敏' })
    const patch = {}
    if (dOpen !== this.data.diseaseOtherOpen) patch.diseaseOtherOpen = dOpen
    if (aOpen !== this.data.allergyOtherOpen) patch.allergyOtherOpen = aOpen
    if (Object.keys(patch).length) this.setData(patch)
  },

  onToggleDisease(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({
      ['diseases[' + index + '].checked']: !this.data.diseases[index].checked
    })
    this.syncOtherOpen()
  },

  onToggleAllergy(e) {
    const index = Number(e.currentTarget.dataset.index)
    const list = cloneList(this.data.allergies)
    const target = list[index]
    const isNone = target.label === '无过敏史'
    if (isNone) {
      target.checked = !target.checked
      list.forEach(function (item, i) {
        if (i !== index) item.checked = false
      })
    } else {
      target.checked = !target.checked
      list.forEach(function (item) {
        if (item.label === '无过敏史') item.checked = false
      })
    }
    this.setData({ allergies: list })
    this.syncOtherOpen()
  },

  onNoteInput(e) {
    this.setData({ note: e.detail.value })
  },

  // ---------- 医嘱（供 AI 参考） ----------
  onToggleAdvice(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({
      ['adviceTags[' + index + '].checked']: !this.data.adviceTags[index].checked
    })
  },

  onDoctorAdviceInput(e) {
    this.setData({ doctorAdvice: e.detail.value })
  },

  // ---------- 忌口 / 饮食注意 ----------
  onToggleDiet(e) {
    const index = Number(e.currentTarget.dataset.index)
    const list = cloneList(this.data.dietTaboo)
    const target = list[index]
    const isNone = target.label === NO_TABOO
    if (isNone) {
      target.checked = !target.checked
      list.forEach(function (item, i) {
        if (i !== index) item.checked = false
      })
    } else {
      target.checked = !target.checked
      list.forEach(function (item) {
        if (item.label === NO_TABOO) item.checked = false
      })
    }
    this.setData({ dietTaboo: list })
  },

  onDietNoteInput(e) {
    this.setData({ dietTabooNote: e.detail.value })
  },

  // ---------- 第 3 屏：药品录入 + AI 整理 ----------
  onRawInput(e) {
    this.setData({ rawText: e.detail.value })
  },

  onAiOrganize() {
    const rawText = (this.data.rawText || '').trim()
    if (!rawText) {
      wx.showToast({ title: '请先填写用药描述', icon: 'none' })
      return
    }
    if (this.data.aiLoading) return
    this.setData({ aiLoading: true })
    // 建档还没落库、拿不到 elderId，把本页刚勾选的过敏/忌口直接传给整理接口，
    // 让「档案里的过敏原 vs 整理出的用药」这条核对在建档场景也能生效。
    const allergy = this.data.allergies
      .filter(function (item) { return item.checked && item.label !== NO_ALLERGY })
      .map(function (item) { return item.label })
    const dietTaboo = this.data.dietTaboo
      .filter(function (item) { return item.checked && item.label !== NO_TABOO })
      .map(function (item) { return item.label })
    api.ai.organize({ elderId: '', rawText: rawText, from: 'text', allergy: allergy, dietTaboo: dietTaboo })
      .then((res) => {
        const medicines = ((res && res.medicines) || []).map(function (item, idx) {
          return decorateMed(item, {
            confirmed: false,
            timesText: (item.times || []).join(' / '),
            key: 'ai-' + idx
          })
        })
        this.setData({
          aiLoading: false,
          aiDone: true,
          aiMedicines: medicines,
          aiWarnings: (res && res.warnings) || [],
          aiSuggestions: (res && res.suggestions) || [],
          aiRejected: (res && res.rejected) || []
        })
      })
      .catch((err) => {
        this.setData({
          aiLoading: false,
          aiDone: true,
          aiMedicines: [],
          aiWarnings: [],
          aiSuggestions: [],
          aiRejected: []
        })
        // 授权被撤回时展示服务端给的可读说明（并给降级路径），其余走 T10 降级话术
        const message = (err && err.message) || ''
        const byConsent = message.indexOf('授权') > -1
        wx.showToast({ title: byConsent ? message : COPY.t10, icon: 'none', duration: byConsent ? 3000 : 2000 })
      })
  },

  onToggleMed(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({
      ['aiMedicines[' + index + '].confirmed']: !this.data.aiMedicines[index].confirmed
    })
  },

  onToggleAllMed() {
    const allOn = this.data.aiMedicines.every(function (item) { return item.confirmed })
    const list = this.data.aiMedicines.map(function (item) {
      item.confirmed = !allOn
      return item
    })
    this.setData({ aiMedicines: list })
  },

  onManualInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({
      ['manual.' + field]: e.detail.value
    })
  },

  onToggleManualKey() {
    this.setData({ 'manual.isKeyMed': !this.data.manual.isKeyMed })
  },

  onToggleManualTime(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({
      ['manual.times[' + index + '].checked']: !this.data.manual.times[index].checked
    })
  },

  onAddManual() {
    const manual = this.data.manual
    const name = (manual.name || '').trim()
    if (!name) {
      wx.showToast({ title: '请先填写药品名称', icon: 'none' })
      return
    }
    const times = manual.times.filter(function (item) { return item.checked }).map(function (item) { return item.value })
    const useTimes = times.length ? times : ['08:00']
    const med = decorateMed({
      key: 'm-' + Date.now(),
      name: name,
      spec: manual.spec || '',
      dose: manual.dose || '',
      unit: manual.unit || '片',
      times: useTimes,
      reminderText: '手动录入',
      isKeyMed: !!manual.isKeyMed,
      source: 'manual'
    }, {
      confirmed: true,
      timesText: useTimes.join(' / ')
    })
    this.setData({
      aiMedicines: this.data.aiMedicines.concat([med]),
      aiDone: true,
      manual: freshManual()
    })
    wx.showToast({ title: '已加入清单', icon: 'success' })
  },

  // ---------- 步骤导航 ----------
  validateStep(step) {
    if (step === 0) {
      const f = this.data.form
      // 手机号是唯一选填项，其余必填；缺失项一次说清，
      // 避免"点了下一步没反应、又不知道为什么"（用户实测反馈）
      const missing = []
      if (!f.relation) missing.push('与老人的关系')
      if (!String(f.name || '').trim()) missing.push('对老人的称呼')
      if (!f.birthYear) missing.push('出生年份')
      if (!(f.city || '').trim()) missing.push('所在地区')
      if (missing.length) return '还差：' + missing.join('、')
      if (f.mobile && !/^1\d{10}$/.test(f.mobile)) return '手机号请填 11 位'
    }
    return ''
  },

  onNext() {
    const step = this.data.step
    const err = this.validateStep(step)
    if (err) {
      wx.showToast({ title: err, icon: 'none' })
      return
    }
    // 收集慢病/过敏/医嘱/用药之前，先弹一次独立的健康信息同意面板（不与其他条款捆绑）
    if (step === 0 && !this.data.consentAsked) {
      this.setData({ consentPanel: true })
      return
    }
    if (step >= STEP_TOTAL - 1) {
      this.confirmSubmit()
      return
    }
    this.setData({ step: step + 1 })
  },

  // 最后一屏点「完成建档」：先确认再落库。
  // 原先直接 onSubmit，用户刚进第三屏还没点「AI 整理预览」、药品清单是空的，
  // 档案就已经建好了——他自己都没设置完。给一次确认，既能补设置也能知情落库。
  // 点「完成建档」：**页内确认卡片**（不再用 wx.showModal）
  // 为什么换掉系统弹窗（2026-10-28 用户反馈"点完成建档没弹确认框，一直完不成"）：
  // 真机上 showModal 可能因为已有弹层/系统打断而直接 fail，整条提交链就断在这里；
  // 页内卡片不依赖系统能力，只要有页面就一定看得见。
  confirmSubmit() {
    // 正在提交时再点「完成建档」：
    //   · 刚发起（20 秒内）→ 给一句"在建了"，别再弹确认；
    //   · 超过 20 秒没回音 → 解锁并提示重试，然后正常弹确认卡片（不能永久锁死）。
    if (this.data.submitting) {
      if (Date.now() - (this._submitAt || 0) < SUBMIT_STALE_MS) {
        wx.showToast({ title: '正在建档，请稍等…', icon: 'none', duration: 1800 })
        return
      }
      this.setData({ submitting: false })
      this._submitAt = 0
      wx.showToast({ title: '上次没提交完，请再点一次', icon: 'none', duration: 2500 })
    }
    const medCount = this.data.aiMedicines.length
    this.setData({
      confirmSubmitOpen: true,
      confirmSubmitDesc: medCount
        ? '将建好这份档案，并录入 ' + medCount + ' 种药。'
        : '药品清单是空的，这样建出来的档案不会有吃药提醒。'
    })
  },

  onConfirmSubmit() {
    this.setData({ confirmSubmitOpen: false })
    try {
      this.onSubmit()
    } catch (err) {
      this.setData({ submitting: false })
      this._submitAt = 0
      wx.showToast({ title: '提交出错了，请再点一次', icon: 'none', duration: 2500 })
    }
  },

  onCancelSubmit() {
    this.setData({ confirmSubmitOpen: false })
  },

  onPrev() {
    if (this.data.step <= 0) return
    this.setData({ step: this.data.step - 1 })
  },

  // ---------- 写入 ----------
  // 重复建档检查：先按「手机号 + 称呼」提示；F1：正式版改配对码为唯一判重键
  checkDuplicate() {
    const f = this.data.form
    if (!f.mobile) return Promise.resolve(false)
    return api.elder.list().then((res) => {
      const list = (res && res.list) || []
      const dup = list.find(function (elder) {
        return elder.mobile === f.mobile && (elder.relation === f.relation || elder.name === f.name)
      })
      if (!dup) return false
      return new Promise((resolve) => {
        wx.showModal({
          title: '已有家人档案',
          content: '已存在称呼为「' + (dup.name || '（未填）') + '」且手机号相同的档案，是否直接查看？',
          confirmText: '查看档案',
          cancelText: '继续建档',
          success: (r) => {
            if (r.confirm) {
              openProfile(dup.id)
              resolve(true)
            } else {
              resolve(false)
            }
          }
        })
      })
    })
  },

  onSubmit() {
    const now = Date.now()
    if (this.data.submitting) {
      // 请求没回音（弱网/云函数卡住）→ 20 秒内提示"正在建档"，超过就解锁让用户重试。
      // 重试是安全的：真建成功过的话，checkDuplicate 会提示「已有家人档案」。
      if (now - (this._submitAt || 0) < SUBMIT_STALE_MS) {
        wx.showToast({ title: '正在建档，请稍等…', icon: 'none', duration: 1800 })
        return
      }
      this.setData({ submitting: false })
      wx.showToast({ title: '上次没提交完，请再点一次', icon: 'none', duration: 2500 })
      return
    }
    this._submitAt = now
    this.setData({ submitting: true })
    const finish = () => {
      this._submitAt = 0
      this.setData({ submitting: false })
    }

    this.checkDuplicate()
      .then((blocked) => {
        if (blocked) return { blocked: true }
        // 草稿里若带了 elderId，说明上次建档已成功、只是药品录入中断；
        // 此时跳过建档直接补录，否则同一份草稿每重试一次就多一位老人档案。
        if (this.partialElderId) return { blocked: false, elderId: this.partialElderId }
        return this.createElder().then((elderId) => ({ blocked: false, elderId: elderId }))
      })
      .then((result) => {
        // 已跳转去查看既有档案，页面即将销毁，不再 setData
        if (result.blocked) return
        return this.createMedicines(result.elderId).then((failedCount) => {
          finish()
          if (failedCount > 0) {
            // 档案已落库，仅药品没录完：记住 elderId 后留草稿，重试只补录药品
            this.partialElderId = result.elderId
            this.saveDraft()
            wx.showToast({
              title: '档案已建好，还有 ' + failedCount + ' 种药没录入，请重试',
              icon: 'none'
            })
            return
          }
          storage.remove(DRAFT_KEY)
          this.partialElderId = ''
          // 数据变了：让档案页下一次进入时别再用旧数据（见 utils/dbVersion）
          dbVersion.bump()
          // F-F05 埋点：完成一份档案 = 建档完成率的分子（同一微信账号去重由服务端处理）。
          // 只上报「完成到第几屏」这一个数值，不带任何档案内容。
          track.track('archive_complete', { steps: this.data.step + 1 })
          wx.showToast({ title: '建档成功', icon: 'success' })
          // 延时跳转的句柄存到页面上，onUnload 里回收（t2 P7）：
          // 用户在这 600ms 内自己点返回时，延时回调不该再退一层
          if (this._navTimer) clearTimeout(this._navTimer)
          this._navTimer = setTimeout(() => {
            this._navTimer = null
            openProfile(result.elderId)
          }, 600)
        })
      })
      .catch((err) => {
        finish()
        // 分清"网络问题"和"业务校验没过"（2026-11-03 修）：
        // 旧写法把所有失败都说成「网络异常，已保存草稿」—— 照片过大、称谓为空这类
        // 服务端已经说清楚的原因也被盖成网络问题，用户按网络问题反复重试，
        // 永远想不到要换照片；草稿里还带着那张永远传不上去的大图。
        const msg = String((err && err.message) || '')
        const isNetwork = !msg || /网络|超时|登录失败/.test(msg)
        if (isNetwork) {
          this.saveDraft()
          wx.showToast({ title: '网络异常，已保存草稿', icon: 'none' })
        } else {
          wx.showToast({ title: msg, icon: 'none', duration: 2500 })
        }
      })
  },

  createElder() {
    const f = this.data.form
    const allergyAll = this.data.allergies
      .filter(function (item) { return item.checked })
      .map(function (item) { return item.label })
    const diseaseAll = this.data.diseases
      .filter(function (item) { return item.checked })
      .map(function (item) { return item.label })
    // 「其他慢性病」只是个入口选项，库里要存具体病名（AI 与档案页都读这个数组）。
    // 填了具体内容就换掉这个入口选项；没填则整条丢掉（不留一个没有信息的"其他"）。
    const OTHER_DISEASE = '其他慢性病'
    if (diseaseAll.indexOf(OTHER_DISEASE) > -1) {
      const specific = String(this.data.diseaseOther || '').trim()
      diseaseAll.splice(diseaseAll.indexOf(OTHER_DISEASE), 1)
      if (specific) diseaseAll.push(specific)
    }
    const OTHER_ALLERGY = '其他过敏'
    if (allergyAll.indexOf(OTHER_ALLERGY) > -1) {
      const specific = String(this.data.allergyOther || '').trim()
      allergyAll.splice(allergyAll.indexOf(OTHER_ALLERGY), 1)
      if (specific) allergyAll.push(specific)
    }
    const adviceAll = this.data.adviceTags
      .filter(function (item) { return item.checked })
      .map(function (item) { return item.label })
    const dietAll = this.data.dietTaboo
      .filter(function (item) { return item.checked })
      .map(function (item) { return item.label })
    return api.elder.create({
      name: String(f.name || '').trim() || f.relation,
      gender: GENDERS[f.genderIndex] ? GENDERS[f.genderIndex].value : 'unknown',
      birthYear: f.birthYear,
      city: f.city,
      relation: f.relation,
      mobile: f.mobile,
      allergy: allergyAll,
      disease: diseaseAll,
      adviceTags: adviceAll,
      doctorAdvice: this.data.doctorAdvice,
      dietTaboo: dietAll,
      dietTabooNote: this.data.dietTabooNote,
      note: this.data.note,
      // 健康信息同意必须**如实**传上去（2026-11-03 修）：
      // 用户在第 2 步点了「暂不填」时传空数组，服务端就不登记 grant 流水；
      // 不传这个字段的话，服务端会按默认值补一条同意 —— 等于把"暂不填"翻成"已同意"。
      scope: this.data.healthGranted ? HEALTH_SCOPES : [],
      evidencePhotos: {
        advice: this.data.evAdvice || '',
        disease: this.data.evDisease || '',
        allergy: this.data.evAllergy || ''
      }
    }).then((res) => {
      const elder = (res && res.elder) || res
      return elder.id
    })
  },

  // 逐条写入药品 + 用药计划，返回失败条数。
  // 错误就地消化、不中断后续药品：原本用一条 then 链，任意一种药失败就整批 reject，
  // 导致前面已经写好的药品被当成「没保存」而重复提交。
  createMedicines(elderId) {
    const confirmed = this.data.aiMedicines.filter(function (item) { return item.confirmed })
    if (!confirmed.length) return Promise.resolve(0)
    let failed = 0
    let chain = Promise.resolve()
    confirmed.forEach((med) => {
      // 药品写入即可：mock 侧会按药品的 times 自动同步出用药计划（用户反馈 4），
      // 这里不再手工建计划——两次写入会造出重复计划，也让建档慢一拍。
      chain = chain
        .then(() => api.medicine.create({
          elderId: elderId,
          name: med.name,
          spec: med.spec || '',
          dose: med.dose || '',
          unit: med.unit || '片',
          times: (med.times && med.times.length) ? med.times : ['08:00'],
          isKeyMed: !!med.isKeyMed,
          reminderText: med.reminderText || '',
          source: med.source || 'ai'
        }))
        .catch(() => {
          failed += 1
        })
    })
    return chain.then(() => failed)
  },

  saveDraft() {
    storage.set(DRAFT_KEY, {
      elderId: this.partialElderId || '',
      step: this.data.step,
      form: this.data.form,
      diseases: this.data.diseases,
      allergies: this.data.allergies,
      // 「其他」具体内容 + 三张凭证图：不存的话中途退出再回来，
      // 输入框空了、图也没了（base64 存在 storage，上限 10MB，压缩后单张约 50KB，可接受）
      diseaseOther: this.data.diseaseOther,
      allergyOther: this.data.allergyOther,
      evDisease: this.data.evDisease,
      evAllergy: this.data.evAllergy,
      evAdvice: this.data.evAdvice,
      // 第 3 屏药盒图同样要跟着草稿走（否则中途退出回来，识别过的药名还在但图没了）
      evMedicine: this.data.evMedicine,
      adviceTags: this.data.adviceTags,
      dietTaboo: this.data.dietTaboo,
      doctorAdvice: this.data.doctorAdvice,
      dietTabooNote: this.data.dietTabooNote,
      note: this.data.note,
      rawText: this.data.rawText,
      aiMedicines: this.data.aiMedicines,
      aiWarnings: this.data.aiWarnings,
      aiSuggestions: this.data.aiSuggestions,
      aiDone: this.data.aiDone,
      manual: this.data.manual
    })
  }
})
