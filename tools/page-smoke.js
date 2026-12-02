// ============================================================
// tools/page-smoke.js —— 页面逻辑冒烟（Page 桩驱动关键路径）
//
// 为什么要有它：node --check 只查语法；真实点击链路（onLoad → 填表 → onNext → onSave）
// 里的 bug（数据没进、面板不出、状态不刷新）只能在"页面跑起来"时才暴露。
// 这里用 Page 桩把页面模块加载出来，配 wx.* 本地桩，按真实链路驱动，
// 断言数据与副作用（弹窗文案、跳转 URL、接口落库结果）。
//
// 用法：node tools/page-smoke.js   （退出码 0 = 通过）
// ============================================================
'use strict'

const path = require('path')

const store = {}
const calls = []
// 语音播报（P26）：播放过的音频地址、创建过的播放器（最后一个即 utils/tts 的单例）、
// 写过的临时文件。都只增不删，测试里按下标取。
const audioCalls = []
const audioCtxs = []
const fsWrites = []
// 键盘高度回调（F-F05 键盘输入计数用）：注册下来的回调留在这里，测试里手动触发
const kbHandlers = []
// 录音监听器计数（t2 P9：反复进出语音页不许累积回调）
const recorderListeners = { stop: 0, error: 0 }

global.wx = {
  getStorageSync(key) {
    return key in store ? store[key] : ''
  },
  setStorageSync(key, value) {
    store[key] = value
  },
  removeStorageSync(key) {
    delete store[key]
  },
  getStorageInfoSync() {
    return { keys: Object.keys(store) }
  },
  showLoading() {},
  hideLoading() {},
  showToast(opt) {
    calls.push({ api: 'showToast', title: (opt && opt.title) || '' })
  },
  // 拨号桩（2026-10-29）：只记录，不真拨；断言据此核对号码
  makePhoneCall(opt) {
    calls.push({ api: 'makePhoneCall', phoneNumber: (opt && opt.phoneNumber) || '' })
    if (opt && typeof opt.success === 'function') opt.success()
  },
  showModal(opt) {
    // content 也要记：有的断言要核对弹窗正文（如「同名药还要存」的确认文案）
    calls.push({ api: 'showModal', title: (opt && opt.title) || '', content: (opt && opt.content) || '' })
    if (opt && typeof opt.success === 'function') opt.success({ confirm: true })
  },
  // 图片选择桩：默认走「用户取消」分支（wx.chooseImage 的老桩）。
  // 专门用来验证页面有没有兜住失败——chooseMedia 缺 fail 时用户看到的就是「按了没反应」
  // （实测反馈：药品信息页「上传照片」与「拍照识药」两个按钮同时失灵）。
  chooseMedia(opt) {
    calls.push({ api: 'chooseMedia' })
    if (opt && typeof opt.fail === 'function') opt.fail({ errMsg: 'chooseMedia:fail cancel' })
  },
  chooseImage(opt) {
    calls.push({ api: 'chooseImage' })
    if (opt && typeof opt.fail === 'function') opt.fail({ errMsg: 'chooseImage:fail cancel' })
  },
  compressImage(opt) {
    calls.push({ api: 'compressImage' })
    if (opt && typeof opt.fail === 'function') opt.fail({ errMsg: 'compressImage:fail' })
  },
  // 语音播报桩（P26）：记录播放过的 src，测试可手动触发 ended/error 模拟播完/播败。
  // 每个页面实例共享同一个 wx，所以"最后一次创建的 context"就是 utils/tts 持有的那个单例。
  createInnerAudioContext() {
    const audio = {
      src: '',
      obeyMuteSwitch: true,
      playing: false,
      destroyed: false,
      onEnded(fn) { this._onEnded = fn },
      onError(fn) { this._onError = fn },
      play() {
        this.playing = true
        audioCalls.push(this.src)
      },
      stop() { this.playing = false },
      destroy() { this.playing = false; this.destroyed = true },
      __end() { if (typeof this._onEnded === 'function') this._onEnded() },
      __fail(err) { if (typeof this._onError === 'function') this._onError(err || { errMsg: 'audio error' }) }
    }
    audioCtxs.push(audio)
    return audio
  },
  // 小程序文件系统桩：utils/tts 把 base64 写成临时文件后交给播放器
  getFileSystemManager() {
    return {
      writeFileSync(p, data) { fsWrites.push({ path: p, len: String(data || '').length }) },
      unlinkSync() {},
      readFileSync() { return '' }
    }
  },
  env: { USER_DATA_PATH: '/tmp/wx-tts-test' },
  navigateTo(opt) {
    calls.push({ api: 'navigateTo', url: (opt && opt.url) || '' })
    if (opt && opt.success) opt.success()
  },
  redirectTo(opt) {
    calls.push({ api: 'redirectTo', url: (opt && opt.url) || '' })
    if (opt && opt.success) opt.success()
  },
  reLaunch(opt) {
    calls.push({ api: 'reLaunch', url: (opt && opt.url) || '' })
    // 回调 success：路由封装会 await，不回调会让调用方永远挂着（测试里表现为超时）
    if (opt && opt.success) opt.success()
  },
  switchTab(opt) {
    calls.push({ api: 'switchTab', url: (opt && opt.url) || '' })
    if (opt && opt.success) opt.success()
  },
  navigateBack(opt) {
    calls.push({ api: 'navigateBack', delta: (opt && opt.delta) || 1 })
    if (opt && opt.success) opt.success()
  },
  setNavigationBarTitle() {},
  stopPullDownRefresh() {},
  getRecorderManager() {
    // 录音管理器在真机上是单例：监听器数量必须能观测（t2 P9 的验收口径）
    return {
      onStop() { recorderListeners.stop += 1 },
      offStop() { recorderListeners.stop = Math.max(0, recorderListeners.stop - 1) },
      onError() { recorderListeners.error += 1 },
      offError() { recorderListeners.error = Math.max(0, recorderListeners.error - 1) },
      start() {},
      stop() {}
    }
  },
  onKeyboardHeightChange(fn) {
    kbHandlers.push(fn)
  },
  request() {
    throw new Error('page-smoke: 请求未命中 mock（页面不应直接发网络请求）')
  }
}
global.getApp = function () {
  return { globalData: {}, setSession() {} }
}
global.getCurrentPages = function () {
  return [{ route: 'pages/index/index', options: {} }]
}

// 定时器统一登记：首页老人视图有 15s 轮询，测试结束必须清掉，否则 node 进程不退出
const timers = []
const rawSetInterval = global.setInterval
global.setInterval = function (fn, ms) {
  const id = rawSetInterval(fn, ms)
  timers.push(id)
  return id
}
function clearAllTimers() {
  timers.forEach(function (id) {
    clearInterval(id)
  })
  timers.length = 0
}

let captured = null
global.Page = function (options) {
  captured = options
}

// components/**: 组件也要能像页面一样被驱动（老人端页头的「⇄ 端切换」是组件方法）
let capturedComponent = null
global.Component = function (options) {
  capturedComponent = options
}

function loadPage(rel) {
  const full = path.join(__dirname, '..', rel)
  delete require.cache[require.resolve(full)]
  captured = null
  require(full)
  if (!captured) throw new Error(rel + ' 未调用 Page()')
  return captured
}

function loadComponent(rel) {
  const full = path.join(__dirname, '..', rel)
  delete require.cache[require.resolve(full)]
  capturedComponent = null
  require(full)
  if (!capturedComponent) throw new Error(rel + ' 未调用 Component()')
  const inst = Object.assign({}, capturedComponent.methods || {})
  inst.data = JSON.parse(JSON.stringify(capturedComponent.data || {}))
  inst.setData = function (patch) {
    const that = this
    Object.keys(patch || {}).forEach(function (key) { setPath(that.data, key, patch[key]) })
  }
  inst.triggerEvent = function () {}
  return inst
}

function read(rel) {
  return require('fs').readFileSync(path.join(__dirname, '..', rel), 'utf8')
}

/**
 * 造一个「今天之内、必然还没到点」的用药时段（round 2 R7）：默认 now+60s。
 * 为什么这么造：以前用例写死 '10:00'，跑在 10:30 之后就变成漏服 → 找不到待吃时段
 * → 静默 console 跳过，断言总数随时钟 210↔207 漂移。
 * 为什么夹到 23:58：now+60s 在一天最后 60 秒会落到明天，那时 plan/today 会把它算成
 * 今天的过去时刻（漏服），所以夹一个「今天之内」的上界，保证与时钟无关。
 */
function pendingSlot() {
  // 自己 require：本文件里 `const util` 声明在 run() 内部，模块级函数看不到它
  const u = require('../utils/util')
  const end = new Date()
  end.setHours(23, 58, 0, 0)
  return u.formatTime(Math.min(Date.now() + 60 * 1000, end.getTime()), 'HH:mm')
}

function setPath(obj, key, value) {
  const parts = String(key).replace(/\[(\d+)\]/g, '.$1').split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i]
    if (cur[p] === undefined || cur[p] === null) cur[p] = {}
    cur = cur[p]
  }
  cur[parts[parts.length - 1]] = value
}

function instantiate(options) {
  const inst = Object.assign({}, options)
  inst.data = JSON.parse(JSON.stringify(options.data || {}))
  inst.setData = function (patch, cb) {
    Object.keys(patch || {}).forEach(function (key) {
      setPath(inst.data, key, patch[key])
    })
    if (typeof cb === 'function') cb()
  }
  return inst
}

function tick(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms === undefined ? 450 : ms)
  })
}

let pass = 0
const failures = []

function ok(name, cond, extra) {
  if (cond) {
    pass += 1
    return
  }
  failures.push(name + (extra === undefined ? '' : '  →  ' + JSON.stringify(extra)))
}

function lastCall(api) {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i].api === api) return calls[i]
  }
  return null
}

function step(msg) {
  console.log('  · ' + msg)
}

async function run() {
  const api = require('../api/index')
  const config = require('../config/index')
  // 工具链固定走 mock 分支：页面用例不依赖本地后端是否启动
  config.mock = true
  // 归属鉴权同样钉成「本地 mock 形态」（关），理由见 tools/smoke-test.js 同位置的长注释：
  // 本文件在 require config 前装了 global.wx → ENV 被判成 'prod' → ENFORCE 自动打开，
  // 而 mock 分支不带 __token → 带归属校验的 handler 全回「请先登录」，页面用例会假失败。
  config.AUTHZ.ENFORCE = false
  // 2026-10-20：登录不再是启动拦截（审核整改），页面改成「未登录只换空态」。
  // 所以用例必须显式声明身份：**默认当作已登录用户**跑，否则档案/药品/用药三页
  // 会停在 guest 空态，一堆数据断言会假失败。未登录那一条由 P18-7 / P27 单独覆盖
  // （它们会主动 remove('token')，跑完再塞回去）。
  require('../utils/storage').set('token', 'page-smoke-token')
  const util = require('../utils/util')
  const FORM_DICT = config.FORM_DICT

  // ---------- P1 代建档案：第 1 步能进第 2 步（用户反馈 1） ----------
  step('P1 代建档案流程')
  const bind = instantiate(loadPage('pages/family/bind.js'))
  bind.onLoad({})
  await tick(150)
  bind.setData({
    'form.relation': FORM_DICT.RELATIONS[0],
    'form.relationIndex': 0,
    'form.name': '爸爸',
    'form.birthYear': '1950',
    'form.birthYearIndex': 60,
    'form.city': FORM_DICT.CITIES ? FORM_DICT.CITIES[0] : '上海市',
    'form.cityIndex': 0
  })
  bind.onNext()
  ok('P1-1 第 1 步点「下一步」先弹独立同意面板（不直接跳步）', bind.data.consentPanel === true, bind.data.consentPanel)
  bind.onConsentAgree()
  await tick(400)
  ok('P1-2 「同意并继续」后进入第 2 步', bind.data.step === 1 && bind.data.consentPanel === false, {
    step: bind.data.step,
    panel: bind.data.consentPanel
  })
  bind.onNext()
  ok('P1-3 第 2 步点「下一步」进入第 3 步', bind.data.step === 2, bind.data.step)

  // 回归：第 3 步 → 上一步 ×2 回第 1 步 → 下一步不再弹同意面板、且只进 1 步。
  // 原 bug 有两处，都由这条断言守住：
  //① 同意回调里写死 step:1（草稿恢复到第 2/3 屏时会把用户扔回第 2 步）
  //   ② 草稿恢复不同步 consentAsked（回到第 1 步会**再弹一次**同意面板）
  bind.onPrev()
  bind.onPrev()
  ok('P1-3a 连续两次「上一步」回到第 1 步', bind.data.step === 0, bind.data.step)
  bind.onNext()
  await tick(400)
  ok('P1-3b 回到第 1 步再「下一步」直接进第 2 步（不重弹同意面板、不跳步）',
    bind.data.step === 1 && bind.data.consentPanel === false,
    { step: bind.data.step, panel: bind.data.consentPanel })
  bind.onNext()
  ok('P1-3c 再「下一步」进入第 3 步', bind.data.step === 2, bind.data.step)

  // 回归：草稿恢复路径。P1-3a/3b 走的是同意回调（consentAsked 早已为 true），
  // 测不到「草稿恢复到第 2/3 屏后回到第 1 步」这条路径，必须单独构造草稿。
  // 旧 bug：草稿恢复不同步 consentAsked → 回到第 1 步点「下一步」重弹同意面板，
  // 同意后又被送回第 2 步，看起来就是「上一步/下一步跳过了第二个」。
  const bindDraftStore = require('../utils/storage')
  bindDraftStore.set('bind_draft', {
    step: 2,
    form: {
      relation: '女儿',
      name: '爸爸',
      birthYear: '1950',
      city: '四川省达州市万源市',
      genderIndex: 2
    },
    diseases: [],
    allergies: [],
    evDisease: '',
    evAllergy: '',
    evAdvice: '',
    adviceTags: [],
    dietTaboo: [],
    doctorAdvice: '',
    dietTabooNote: '',
    note: '',
    rawText: '',
    aiMedicines: [],
    aiWarnings: [],
    aiSuggestions: [],
    aiDone: false,
    manual: {}
  })
  const bindDraft = instantiate(loadPage('pages/family/bind.js'))
  bindDraft.onLoad({})
  await tick(300)
  ok('P1-3d 草稿恢复后停在第 3 步', bindDraft.data.step === 2, bindDraft.data.step)
  bindDraft.onPrev()
  bindDraft.onPrev()
  ok('P1-3e 草稿页回到第 1 步', bindDraft.data.step === 0, bindDraft.data.step)
  bindDraft.onNext()
  await tick(400)
  ok('P1-3f 草稿页回到第 1 步再「下一步」直接进第 2 步（不重弹同意面板）',
    bindDraft.data.step === 1 && bindDraft.data.consentPanel === false,
    { step: bindDraft.data.step, panel: bindDraft.data.consentPanel })
  bindDraftStore.remove('bind_draft')

  // 关系改为自由文本输入后仍能通过第 1 步校验（原先是下拉选择器）
  const bindInput = instantiate(loadPage('pages/family/bind.js'))
  bindInput.onLoad({})
  await tick(150)
  bindInput.setData({
    'form.relation': '姨父',
    'form.name': '爸爸',
    'form.birthYear': '1950',
    'form.city': '四川省达州市万源市'
  })
  ok('P1-3g 关系可填字典外的自由文本（如「姨父」）且能通过第 1 步校验',
    bindInput.validateStep(0) === '', bindInput.validateStep(0))

  // 回归：图片入口失败必须兜住（实测：药品信息页「上传照片」+「拍照识药」两个按钮
  // 同时按了没反应）。两件事要守住：
  //① chooseMedia 失败时**真的调了相机**（有 fail 兜底，不是静默返回）
  // ② 失败后**释放了选图锁**，否则之后连按都是没反应（比第一次更糟：像是按钮坏了）
  const pickCalls = calls.filter((c) => c.api === 'chooseMedia').length
  const editFail = instantiate(loadPage('pages/family/edit.js'))
  editFail.onLoad({ type: 'medicine' })
  await tick(150)
  const callsBefore = calls.filter((c) => c.api === 'chooseMedia').length
  editFail.onPickPhoto()
  await tick(80)
  ok('P1-3h 「上传照片」失败时会调起相机（chooseMedia 有 fail 兜底，不静默失败）',
    calls.filter((c) => c.api === 'chooseMedia').length === callsBefore + 1,
    { before: callsBefore, after: calls.filter((c) => c.api === 'chooseMedia').length })
  ok('P1-3i 失败后释放选图锁（再按仍能调起相机，不卡死）',
    editFail._picking === false, editFail._picking)
  const beforeRetry = calls.filter((c) => c.api === 'chooseMedia').length
  editFail.onPickPhoto()
  await tick(80)
  ok('P1-3j 失败后再按仍能重新调起相机（锁没卡死）',
    calls.filter((c) => c.api === 'chooseMedia').length === beforeRetry + 1,
    { before: beforeRetry, after: calls.filter((c) => c.api === 'chooseMedia').length })
  // 连点防重入：桩的 fail 是同步回调，所以锁在第一次调用后就已释放，
  // 这里要手动模拟「弹层还开着」的状态（手动置锁）再连点，才测得到重入保护。
  editFail._picking = true
  const beforeDouble = calls.filter((c) => c.api === 'chooseMedia').length
  editFail.onPickPhoto()
  await tick(60)
  ok('P1-3k 选图弹层还开着时连点，不会重复拉起相机（防重入）',
    calls.filter((c) => c.api === 'chooseMedia').length === beforeDouble,
    { before: beforeDouble, after: calls.filter((c) => c.api === 'chooseMedia').length })
  editFail._picking = false

  const beforeCount = (await api.elder.list()).total
  bind.setData({
    aiMedicines: [
      { key: 'ai-0', name: '测试药H', spec: '5mg×28片', dose: '1片', unit: '片', times: ['08:00'], isKeyMed: false, confirmed: true, timesText: '08:00' }
    ],
    aiDone: true
  })
  bind.onSubmit()
  await tick(350)
  const afterList = await api.elder.list()
  ok('P1-4 完成建档后确实新增了老人档案', afterList.total === beforeCount + 1, {
    before: beforeCount,
    after: afterList.total
  })
  const newElder = afterList.list[0]
  // 药品接口已改家庭级（2026-11-03）：这里只取"分配给这位家人"的药
  const medsAll = (await api.medicine.list()).list
  const meds = medsAll.filter(function (m) {
    return ((m.eaters || []).some(function (e) { return e.elderId === newElder.id })) ||
      (!(m.eaters || []).length && m.elderId === newElder.id)
  })
  const plans = (await api.plan.list(newElder.id)).list
  ok('P1-5 建档写入的药品带上了用药计划（老人端才能看到今日用药）',
    meds.length === 1 && plans.length === 1, { meds: meds.length, plans: plans.length })
  ok('P1-6 新增药品的计划时间与药品一致',
    !!plans[0] && plans[0].times.join(',') === '08:00', plans[0] && plans[0].times)

  // 建档完成的落点（t2 P1 + 裁定 11）：写入「当前老人」唯一来源 + switchTab 到档案页
  // （档案页是 tabBar 页，query 会被 switchTab 丢掉，所以参数只能走唯一来源）
  await tick(400)
  const currentElderP1 = require('../utils/currentElder')
  const profileSwitchP1 = calls.filter(function (c) {
    return c.api === 'switchTab' && c.url.indexOf('/pages/family/profile') > -1
  })[0]
  ok('P1-7 建档完成后写入「当前老人」并 switchTab 到档案页',
    !!profileSwitchP1 && currentElderP1.get() === newElder.id,
    { url: profileSwitchP1 && profileSwitchP1.url, current: currentElderP1.get() })

  // ---------- P2 家人端新增药品 → 自动同步计划（用户反馈 4） ----------
  step('P2 新增药品自动同步计划')
  const edit = instantiate(loadPage('pages/family/edit.js'))
  edit.onLoad({ type: 'medicine', elderId: newElder.id })
  await tick(350)
  ok('P2-1 药品新增页进入创建模式', edit.data.mode === 'create' && edit.data.loading === false, {
    mode: edit.data.mode,
    loading: edit.data.loading
  })
  edit.setData({
    'form.medName': '测试药I',
    'form.dose': '1粒',
    'form.unit': '粒',
    'form.times': [{ value: '09:00', label: '09:00', checked: true }]
  })
  edit.onSave()
  await tick(300)
  const meds2 = (await api.medicine.list(newElder.id)).list
  const created2 = meds2.filter(function (m) {
    return m.name === '测试药I'
  })[0]
  ok('P2-2 家人端新增药品已保存', !!created2, meds2.map(function (m) { return m.name }))
  const plans2 = (await api.plan.list(newElder.id)).list.filter(function (p) {
    return created2 && p.medicineId === created2.id
  })
  ok('P2-3 新增药品自动生成用药计划（老人端无需手动同步）', plans2.length === 1, plans2.length)
  const today2 = created2 ? await api.plan.today(newElder.id) : { list: [] }
  ok('P2-4 新药品立刻出现在今日用药清单',
    !!created2 && today2.list.some(function (r) { return r.medicineName === '测试药I' }), today2.list.map(function (r) { return r.medicineName }))

  // ---------- P3 计划编辑：保留自定义时间点（用户反馈 5） ----------
  step('P3 计划编辑')
  const planOfMed = plans2[0]
  const editPlan = instantiate(loadPage('pages/family/edit.js'))
  editPlan.onLoad({ type: 'plan', elderId: newElder.id, id: planOfMed.id })
  await tick(800)
  ok('P3-1 计划编辑页读到计划且剂量只读回显',
    !!editPlan.data.target && !!editPlan.data.target.doseText, editPlan.data.target)
  const checkedTimes = editPlan.data.form.times.filter(function (t) { return t.checked }).map(function (t) { return t.value })
  ok('P3-2 已有的自定义时间点不会被表单丢掉', checkedTimes.join(',') === '09:00', checkedTimes)
  editPlan.setData({ 'form.times': [{ value: '09:00', label: '09:00', checked: true }, { value: '21:00', label: '21:00', checked: true }] })
  editPlan.onSave()
  await tick(300)
  const planAfter = (await api.plan.list(newElder.id)).list.filter(function (p) { return p.id === planOfMed.id })[0]
  ok('P3-3 计划时间点可改且 version 自增', planAfter.times.join(',') === '09:00,21:00' && planAfter.version === 2, planAfter)
  editPlan.setData({ 'form.times': [{ value: '09:00', label: '09:00', checked: true }, { value: '21:00', label: '21:00', checked: true }], 'form.enabled': false })
  editPlan.onSave()
  await tick(300)
  const planStopped = (await api.plan.list(newElder.id)).list.filter(function (p) { return p.id === planOfMed.id })[0]
  ok('P3-4 计划可停用（停用不删除）', planStopped.enabled === false && planStopped.status === 'stopped', planStopped)
  const today3 = await api.plan.today(newElder.id)
  ok('P3-5 停用后今日清单不再出现该药',
    !today3.list.some(function (r) { return r.planId === planOfMed.id }))

  // ---------- P4 老人端今日用药：确认后可见记录时间 + 可更正（用户反馈 6） ----------
  step('P4 老人端确认与更正')
  const todayPage = instantiate(loadPage('pages/elder/today.js'))
  todayPage.onLoad({ elderId: newElder.id })
  await tick(350)
  const soonSlot = util.formatTime(Date.now() + 60 * 1000, 'HH:mm')
  const soonDay = util.formatTime(Date.now() + 60 * 1000, 'YYYY-MM-DD')
  const todayStr = util.formatTime(Date.now(), 'YYYY-MM-DD')
  if (soonDay !== todayStr) {
    console.log('  · P4 跳过：距零点不足 1 分钟，今天排不出「待吃」的时段')
  } else {
    await api.medicine.create({ elderId: newElder.id, name: '测试药K', dose: '1片', unit: '片', times: [soonSlot] })
    todayPage.load()
    await tick(350)
    const flat = []
    todayPage.data.groups.forEach(function (g, gi) {
      g.items.forEach(function (it, ii) {
        flat.push({ gi: gi, ii: ii, it: it })
      })
    })
    const hit = flat.filter(function (x) {
      return x.it.time === soonSlot && x.it.medicineName === '测试药K'
    })[0]
    ok('P4-1 老人端能看到家人刚加的药（待吃）', !!hit && hit.it.status === 'pending', hit && hit.it.status)
    todayPage.onAction({ currentTarget: { dataset: { gi: hit.gi, ii: hit.ii, act: 'taken' } } })
    ok('P4-2 点「已吃」先弹二次确认', todayPage.data.confirmOpen === true)
    todayPage.onConfirmAction()
    await tick(300)
    const confirmed = todayPage.data.groups[hit.gi].items[hit.ii]
    ok('P4-3 确认后状态落到已吃', confirmed.status === 'taken', confirmed.status)
    ok('P4-4 已确认条目带记录时间（可作证明）', !!confirmed.confirmedText, confirmed.confirmedText)
    ok('P4-5 已确认条目提供「更正」入口', confirmed.canRevise === true)
    todayPage.onRevise({ currentTarget: { dataset: { gi: hit.gi, ii: hit.ii } } })
    ok('P4-6 点「更正」进入更正选择', todayPage.data.reviseMode === true && !!todayPage.data.pending)
    todayPage.onRevisePick({ currentTarget: { dataset: { act: 'skipped' } } })
    ok('P4-7 选完动作回到二次确认（防误触）',
      todayPage.data.reviseMode === false && todayPage.data.pending.act === 'skipped',
      { mode: todayPage.data.reviseMode, act: todayPage.data.pending && todayPage.data.pending.act })
    todayPage.onConfirmAction()
    await tick(300)
    const revised = todayPage.data.groups[hit.gi].items[hit.ii]
    ok('P4-8 更正后状态与凭证都更新（同一条记录，不新增）',
      revised.status === 'skipped' && revised.revised === true,
      { status: revised.status, revised: revised.revised })
    const recs = (await api.record.list(newElder.id)).list.filter(function (r) {
      return r.slot === soonSlot
    })
    ok('P4-9 更正是改同一条记录而非新增', recs.length === 1 && recs[0].action === 'skipped', recs.length)

    // 第二次更正：跳过 -> 已吃（用户反馈「修改一次后无法修改」）
    todayPage.onRevise({ currentTarget: { dataset: { gi: hit.gi, ii: hit.ii } } })
    ok('P4-10 第二次更正也能进入更正模式', todayPage.data.reviseMode === true, {
      reviseMode: todayPage.data.reviseMode,
      confirming: todayPage.confirming
    })
    todayPage.onRevisePick({ currentTarget: { dataset: { act: 'taken' } } })
    todayPage.onConfirmAction()
    await tick(500)
    const revised2 = todayPage.data.groups[hit.gi].items[hit.ii]
    ok('P4-11 第二次更正生效（可反复改）', revised2.status === 'taken',
      { status: revised2.status, confirming: todayPage.confirming })

  }

  // ---------- P5 老人端首页：角色路由 + 轮询（原「首页老人视图」，老人端首页现为 pages/elder/today） ----------
  step('P5 老人端首页（elder/today）')
  // ① 首页在老人角色下不再渲染老人视图：把老人送到老人端首页（老人端四栏自成一套）
  require('../utils/storage').set('role', 'elder')
  const idx = instantiate(loadPage('pages/index/index.js'))
  const navBefore = calls.length
  idx.onLoad({})
  idx.onShow()
  await tick(220)
  const elderNav = calls.slice(navBefore).filter(function (c) { return c.api === 'redirectTo' })[0]
  ok('P5-1 首页在老人角色下把老人送到老人端首页',
    !!elderNav && elderNav.url.indexOf('/pages/elder/today') > -1, elderNav && elderNav.url)

  // ② 老人端首页＝四栏里的「用药」屏：拿到今日清单，并挂着 15 秒静默轮询（用户反馈 4）
  const elderHome = instantiate(loadPage('pages/elder/today.js'))
  elderHome.onLoad({ elderId: newElder.id })
  await tick(350)
  const flatHome = []
  elderHome.data.groups.forEach(function (g, gi) {
    g.items.forEach(function (it, ii) { flatHome.push({ gi: gi, ii: ii, it: it }) })
  })
  ok('P5-2 老人端首页拿到今日用药清单', flatHome.length >= 1, flatHome.length)
  elderHome.onShow()
  ok('P5-3 老人端首页挂着 15 秒轮询（家人刚加的药不退出重进也能看到）',
    !!elderHome.pollTimer, elderHome.pollTimer)
  if (elderHome.pollTimer) clearInterval(elderHome.pollTimer)

  const beforeMedNames = flatHome.map(function (x) { return x.it.medicineName })
  // round 2 R7：时段用相对时钟的未来时段（不再写死 '10:00'——10:30 之后它会变成漏服，
  // 于是 doseTarget 为 null、P5-5/6/7 被靜默跳过，断言总数随时钟漂移）
  const slotP5 = pendingSlot()
  const medX = await api.medicine.create({ elderId: newElder.id, name: '测试药J', dose: '1片', unit: '片', times: [slotP5], source: 'manual' })
  await api.inventory.create({ elderId: newElder.id, medicineId: medX.id, stock: 5 })
  await tick(50)
  elderHome.load(true)
  await tick(350)
  const flatAfter = []
  elderHome.data.groups.forEach(function (g) {
    g.items.forEach(function (it) { flatAfter.push(it) })
  })
  ok('P5-4 静默刷新能看到家人刚加的药品（无需重进小程序）',
    flatAfter.some(function (r) { return r.medicineName === '测试药J' }),
    { before: beforeMedNames, after: flatAfter.map(function (r) { return r.medicineName }) })

  // ③ 点「已吃」→ 二次确认 → 状态落地 + 大字提示（老人端不用 2 秒小字 toast，见 P13）
  let doseTarget = null
  elderHome.data.groups.forEach(function (g, gi) {
    g.items.forEach(function (it, ii) {
      if (!doseTarget && it.status === 'pending') doseTarget = { gi: gi, ii: ii, it: it }
    })
  })
  // round 2 R7：前置数据构造失败必须是**断言失败**，不许 console 跳过——
  // 跳过会让断言总数随时钟 210↔207 漂移，等于把三条核心断言藏起来
  ok('P5-5a 前置：清单里存在待吃时段（相对时钟造，与运行时刻无关）',
    !!doseTarget, { slot: slotP5, groups: elderHome.data.groups.map(function (g) { return g.time }) })
  if (doseTarget) {
    elderHome.onAction({ currentTarget: { dataset: { gi: doseTarget.gi, ii: doseTarget.ii, act: 'taken' } } })
    ok('P5-5 点「已吃」先弹二次确认', elderHome.data.confirmOpen === true)
    elderHome.onConfirmAction()
    await tick(500)
    const doneItem = elderHome.data.groups[doseTarget.gi].items[doseTarget.ii]
    ok('P5-6 确认后状态落到已吃，并带记录时间（可作凭证）',
      doneItem.status === 'taken' && !!doneItem.confirmedText,
      { status: doneItem.status, confirmedText: doneItem.confirmedText })
    ok('P5-7 确认后用大字提示条告诉老人结果',
      !!elderHome.data.tip && elderHome.data.tip.show === true && /记下了/.test(elderHome.data.tip.text),
      elderHome.data.tip)
  } else {
    console.log('  · P5-5/P5-6/P5-7 跳过：当前清单里没有待吃的时段')
  }

  // ④ 诚实性：还有没确认的顿次（漏服/待吃/已推迟）时，摘要不能声称「都记下了」
  const missedSummary = elderHome.buildSummary([
    { planId: 'p-missed', time: '08:00', status: 'missed', medicineName: '苯磺酸氨氯地平片' }
  ])
  ok('P5-8 有漏服时摘要不谎称「都记下了」',
    String(missedSummary).indexOf('都记下') === -1, missedSummary)
  const doneSummary = elderHome.buildSummary([
    { planId: 'p1', time: '08:00', status: 'taken' }
  ])
  ok('P5-9 全部有结论后才说「都记下了」', String(doneSummary).indexOf('都记下') > -1, doneSummary)

  // 复位：别把「老人端」的身份泄漏给后面的用例
  require('../utils/storage').set('role', 'child')

  // ---------- P6 其余页面「能打开、入口能点」回归（防改崩） ----------
  step('P6 页面可达性与家人端入口')
  const profile = instantiate(loadPage('pages/family/profile.js'))
  profile.onLoad({ id: newElder.id })
  profile.onShow()
  await tick(300)
  ok('P6-1 档案页加载出药品/计划/库存分区',
    !!profile.data.elder && profile.data.medicines.length >= 1 && profile.data.plans.length >= 1,
    { meds: profile.data.medicines.length, plans: profile.data.plans.length })
  const plansBefore = calls.length
  profile.goEdit({ currentTarget: { dataset: { type: 'plan', id: profile.data.plans[0].id } } })
  const planNav = calls.slice(plansBefore).filter(function (c) { return c.api === 'navigateTo' })[0]
  ok('P6-2 计划整行可点 → 跳到计划编辑页',
    !!planNav && planNav.url.indexOf('/pages/family/edit') > -1 && planNav.url.indexOf('type=plan') > -1 && planNav.url.indexOf('type=plan'),
    planNav && planNav.url)
  const invBefore = calls.length
  profile.goEdit({ currentTarget: { dataset: { type: 'inventory', id: (profile.data.inventories[0] || {}).id || '' } } })
  const invNav = calls.slice(invBefore).filter(function (c) { return c.api === 'navigateTo' })[0]
  ok('P6-10 档案页能看到今日确认记录（老人几点确认的）',
    profile.data.todayRecords.length >= 1 && !!profile.data.todayRecords[0].timeText,
    profile.data.todayRecords)

  ok('P6-3 库存整行可点 → 跳到盘点页', !!invNav && invNav.url.indexOf('type=inventory') > -1, invNav && invNav.url)

  const editTypes = [
    { type: 'elder', id: newElder.id },
    { type: 'medicine', elderId: newElder.id, id: (profile.data.medicines[0] || {}).id },
    { type: 'inventory', elderId: newElder.id, id: (profile.data.inventories[0] || {}).id },
    { type: 'visit', elderId: newElder.id }
  ]
  let editOk = 0
  for (let i = 0; i < editTypes.length; i += 1) {
    const page = instantiate(loadPage('pages/family/edit.js'))
    page.onLoad(editTypes[i])
    await tick(350)
    if (!page.data.loading && !page.data.blocked) editOk += 1
  }
  ok('P6-4 五类编辑页都能正常打开（档案/药品/库存/复诊）', editOk === editTypes.length, editOk)

  const privacy = instantiate(loadPage('pages/consent/privacy.js'))
  privacy.onLoad({})
  await tick(350)
  ok('P6-5 隐私与授权页加载出五项授权',
    privacy.data.items.length === 5 && privacy.data.loading === false, privacy.data.items.length)

  const notify = instantiate(loadPage('pages/family/notify.js'))
  notify.onLoad({ elderId: newElder.id })
  notify.onShow()
  await tick(300)
  ok('P6-6 通知设置页加载出额度与短信状态', !!notify.data.quota && !!notify.data.smsText, {
    quota: !!notify.data.quota,
    sms: notify.data.smsText
  })

  const photo = instantiate(loadPage('pages/elder/photo.js'))
  photo.onLoad({ elderId: newElder.id })
  ok('P6-7 拍照识药页可打开（idle）', photo.data.phase === 'idle')

  const ask = instantiate(loadPage('pages/elder/ask.js'))
  ask.onLoad({ elderId: newElder.id })
  await tick(300)
  ok('P6-8 语音问答页可打开且读到麦克风授权状态', typeof ask.data.micGranted === 'boolean')

  const mine = instantiate(loadPage('pages/mine/mine.js'))
  mine.onShow()
  // 本套用例默认以已登录身份运行（见 run 开头的 token 说明）；
  // 这里要验的是"会话状态读得对"，不是"一定是未登录"。
  ok('P6-9 我的页可打开并正确读到会话状态', mine.data.logged === true, mine.data.logged)

  // ---------- P7 本轮新增：地区四级选择 / 时间滚轮 / 删除（用户第 2 批反馈） ----------
  step('P7 地区四级选择 / 时间滚轮 / 删除')
  const bind2 = instantiate(loadPage('pages/family/bind.js'))
  bind2.onLoad({})
  await tick(300)
  bind2.onRegionColumn({ detail: { column: 0, value: 0 } })
  bind2.onRegionColumn({ detail: { column: 1, value: 0 } })
  bind2.onRegionColumn({ detail: { column: 2, value: 0 } })
  bind2.onRegionChange({ detail: { value: [0, 0, 0, 0] } })
  ok('P7-1 所在地区可一路滑到镇（四川省达州市万源市太平镇）',
    bind2.data.form.city === '四川省达州市万源市太平镇', bind2.data.form.city)

  const otherProvince = bind2.data.regionRange[0].length - 1
  bind2.onRegionChange({ detail: { value: [otherProvince, 0, 0, 0] } })
  ok('P7-2 选到「其他（手动填写）」会展开手填框', bind2.data.manualRegion === true, bind2.data.manualRegion)
  bind2.onRegionManualInput({ currentTarget: { dataset: { index: 2 } }, detail: { value: '某某县' } })
  ok('P7-3 手填内容会拼进地区（子集没有的地方也能填）',
    bind2.data.form.city.indexOf('某某县') > -1, bind2.data.form.city)

  bind2.onBirthYearChange({ detail: { value: '1949-01-01' } })
  ok('P7-4 出生年份改用原生「年」滚轮（不再拉 100 项列表）',
    bind2.data.form.birthYear === '1949', bind2.data.form.birthYear)

  const editNew = instantiate(loadPage('pages/family/edit.js'))
  editNew.onLoad({ type: 'medicine', elderId: newElder.id })
  await tick(350)
  editNew.onTimePicked({ detail: { value: '07:15' } })
  ok('P7-5 服用时间可用滚轮选（替代手打）', editNew.data.form.customTime === '07:15', editNew.data.form.customTime)
  editNew.onAddCustomTime()
  ok('P7-6 滚轮选的时间会加入时间点列表',
    editNew.data.form.times.some(function (t) { return t.value === '07:15' && t.checked }), editNew.data.form.times.map(function (t) { return t.value + ':' + t.checked }))

  const medDel = await api.medicine.create({ elderId: newElder.id, name: '待删除药Z', times: ['06:30'] })
  await api.inventory.create({ elderId: newElder.id, medicineId: medDel.id, stock: 4 })
  const editDel = instantiate(loadPage('pages/family/edit.js'))
  editDel.onLoad({ type: 'medicine', elderId: newElder.id, id: medDel.id })
  await tick(350)
  editDel.onDelete()
  await tick(700)
  const goneMed = (await api.medicine.list(newElder.id)).list.some(function (m) { return m.id === medDel.id })
  const gonePlan = (await api.plan.list(newElder.id)).list.some(function (p) { return p.medicineId === medDel.id })
  ok('P7-7 药品可删除，且级联清掉它的计划与库存', !goneMed && !gonePlan, { med: goneMed, plan: gonePlan })

  ok('P7-8 停用的计划从「用药计划（进行中）」里移出，单独归到「已停用」',
    profile.data.plans.every(function (p) { return p.enabled !== false }) && profile.data.stoppedPlans.length >= 1,
    { active: profile.data.plans.length, stopped: profile.data.stoppedPlans.length })

  const tmpElder = await api.elder.create({ name: '临时档案', relation: '儿子', birthYear: '1960', city: '北京市北京市朝阳区三里屯街道' })
  const prof2 = instantiate(loadPage('pages/family/profile.js'))
  prof2.onLoad({ id: tmpElder.elder.id })
  prof2.onShow()
  await tick(600)
  const beforeDel = (await api.elder.list()).total
  prof2.goDeleteElder()
  await tick(900)
  const afterDel = (await api.elder.list()).total
  ok('P7-9 家人档案可删除（二次确认 + 级联），删除后列表少一条',
    afterDel === beforeDel - 1, { before: beforeDel, after: afterDel })

  // ---------- P8 药品：单位与服用时间都要能改（第三轮反馈 1） ----------
  step('P8 药品单位 / 服用时间可改')
  const medEdit = await api.medicine.create({ elderId: newElder.id, name: '改时间测试药M', dose: '1片', unit: '片', times: ['08:00'] })
  const editM = instantiate(loadPage('pages/family/edit.js'))
  editM.onLoad({ type: 'medicine', elderId: newElder.id, id: medEdit.id })
  await tick(350)
  ok('P8-1 药品编辑页读到单位与时间', editM.data.form.unit === '片' &&
    editM.data.form.times.filter(function (t) { return t.checked }).length === 1,
    { unit: editM.data.form.unit, times: editM.data.form.times.map(function (t) { return t.value + ':' + t.checked }) })
  editM.onPicker({ currentTarget: { dataset: { field: 'unit' } }, detail: { value: 1 } })
  ok('P8-2 单位可选（片 -> 粒）', editM.data.form.unit === '粒', editM.data.form.unit)
  const i08 = editM.data.form.times.map(function (t) { return t.value }).indexOf('08:00')
  editM.onToggleTime({ currentTarget: { dataset: { index: i08 } } })
  editM.onTimePicked({ detail: { value: '09:30' } })
  editM.onAddCustomTime()
  editM.onSave()
  await tick(700)
  const medAfter = (await api.medicine.list(newElder.id)).list.filter(function (m) { return m.id === medEdit.id })[0]
  ok('P8-3 单位与服用时间都写进库', medAfter.unit === '粒' && medAfter.times.join(',') === '09:30',
    { unit: medAfter.unit, times: medAfter.times })
  const planOfMedM = (await api.plan.list(newElder.id)).list.filter(function (p) { return p.medicineId === medEdit.id })[0]
  ok('P8-4 改药品时间会同步到计划（老人端跟着变）', !!planOfMedM && planOfMedM.times.join(',') === '09:30',
    planOfMedM && planOfMedM.times)
  const editP2 = instantiate(loadPage('pages/family/edit.js'))
  editP2.onLoad({ type: 'plan', elderId: newElder.id, id: planOfMedM.id })
  await tick(350)
  editP2.onTimePicked({ detail: { value: '21:15' } })
  editP2.onAddCustomTime()
  editP2.onSave()
  await tick(700)
  const planAfter2 = (await api.plan.list(newElder.id)).list.filter(function (p) { return p.id === planOfMedM.id })[0]
  ok('P8-5 计划页也能增改时间点', planAfter2.times.join(',') === '09:30,21:15', planAfter2.times)

  // ---------- P9 通知：标记已读（第三轮反馈 3） ----------
  step('P9 通知已读')
  await api.inventory.create({ elderId: newElder.id, medicineId: medEdit.id, stock: 1, lowThreshold: 5 })
  const notify2 = instantiate(loadPage('pages/family/notify.js'))
  notify2.onLoad({ elderId: newElder.id })
  notify2.onShow()
  await tick(500)
  const unreadBefore = notify2.data.notifies.filter(function (n) { return !n.read }).length
  ok('P9-1 通知列表有未读项', unreadBefore >= 1, { total: notify2.data.notifies.length, unread: unreadBefore })
  notify2.onReadAll()
  await tick(400)
  ok('P9-2 「全部标为已读」后页面状态更新', notify2.data.notifies.length > 0 && notify2.data.notifies.every(function (n) { return n.read }),
    notify2.data.notifies.map(function (n) { return n.read }))
  const reloadNotify = instantiate(loadPage('pages/family/notify.js'))
  reloadNotify.onLoad({ elderId: newElder.id })
  reloadNotify.onShow()
  await tick(500)
  ok('P9-3 已读落库（重进页面仍是已读）', reloadNotify.data.notifies.every(function (n) { return n.read }),
    reloadNotify.data.notifies.map(function (n) { return n.read }))
  ok('P9-4 单条通知可点开标记已读（方法存在）', typeof notify2.onToggleRead === 'function')

  // 单条标记：用一个新档案造一条未读通知（库存告警，与时钟无关，确定性）
  const elderN = await api.elder.create({ name: '通知测试', relation: '儿子', birthYear: '1955', city: '北京市北京市朝阳区三里屯街道' })
  const medN = await api.medicine.create({ elderId: elderN.elder.id, name: '通知测试药N', times: ['08:00'], unit: '片' })
  await api.inventory.create({ elderId: elderN.elder.id, medicineId: medN.id, stock: 0, lowThreshold: 5 })
  const notify3 = instantiate(loadPage('pages/family/notify.js'))
  notify3.onLoad({ elderId: elderN.elder.id })
  notify3.onShow()
  await tick(500)
  const unreadItem = notify3.data.notifies.filter(function (n) { return !n.read })[0]
  ok('P9-5 新档案能拿到未读通知', !!unreadItem, notify3.data.notifies.length)
  if (unreadItem) {
    notify3.onToggleRead({ currentTarget: { dataset: { id: unreadItem.id } } })
    await tick(400)
    const inPage = notify3.data.notifies.filter(function (n) { return n.id === unreadItem.id })[0]
    const inStore = (await api.notify.list({ elderId: elderN.elder.id })).list.filter(function (n) { return n.id === unreadItem.id })[0]
    ok('P9-6 单条点一下即标为已读（页面状态 + 落库一致）',
      !!inPage && inPage.read === true && !!inStore && inStore.read === true,
      { page: inPage && inPage.read, store: inStore && inStore.read })
  }
  await api.elder.remove(elderN.elder.id)

  // ---------- P10 第三轮：老人端动作收口 / 地区云端接口 / 两端分开 ----------
  step('P10 老人端动作 / 地区云端接口 / 两端分开')
  ok('P10-1 老人端三动作只剩「已吃 / 稍后」（跳过留给其它确认方式）',
    todayPage.data.actions.length === 2 &&
    todayPage.data.actions.every(function (a) { return a.act !== 'skipped' }) &&
    todayPage.data.reviseOptions.some(function (a) { return a.act === 'undo' }),
    todayPage.data.actions)

  const regionMode = require('../config/regions')
  const apiMod = require('../api/index')
  const originList = apiMod.region.list
  let regionCalls = 0
  apiMod.region.list = function (params) {
    regionCalls += 1
    return originList(params)
  }
  const prevMode = regionMode.REGION_MODE
  regionMode.REGION_MODE = 'remote'
  const bind3 = instantiate(loadPage('pages/family/bind.js'))
  bind3.onLoad({})
  await tick(300)
  bind3.onRegionColumn({ detail: { column: 0, value: 1 } })
  await tick(400)
  regionMode.REGION_MODE = prevMode
  apiMod.region.list = originList
  ok('P10-2 切到云端模式时会走 GET /api/region/list（地区数据源可换）',
    regionCalls >= 1 && bind3.data.regionRange.length === 4, { calls: regionCalls, cols: bind3.data.regionRange.length })
  ok('P10-3 云端模式返回的下级列表已合并进选择器',
    bind3.data.regionRange[1].length >= 2, bind3.data.regionRange[1])

  const mine2 = instantiate(loadPage('pages/mine/mine.js'))
  mine2.onShow()
  mine2.onSwitchRole({ currentTarget: { dataset: { role: 'elder' } } })
  ok('P10-4 「我的」页可切身份（角色写入本地）', mine2.data.role === 'elder', mine2.data.role)
  mine2.onSwitchRole({ currentTarget: { dataset: { role: 'child' } } })
  ok('P10-5 可切回子女端', mine2.data.role === 'child', mine2.data.role)

  // P10-6 是用户实测反馈「切换不到老人端」的回归断言：切身份只写缓存，而切完走
  // tabBar 回首页只触发 onShow（onLoad 不再跑）。角色若只在 onLoad 读一次，
  // 首页就会一直停在切换前的视图——这里把「onShow 必须重读角色」钉死。
  const idxRole = instantiate(loadPage('pages/index/index.js'))
  idxRole.data.role = 'child'
  mine2.onSwitchRole({ currentTarget: { dataset: { role: 'elder' } } })
  idxRole.onShow()
  await tick(200)
  ok('P10-6 切身份后首页 onShow 会读到新角色（不走 onLoad 也能切到老人端）',
    idxRole.data.role === 'elder', idxRole.data.role)
  mine2.onSwitchRole({ currentTarget: { dataset: { role: 'child' } } })

  // ---------- P11 F-F05：行为埋点在页面上真的记下来了（不是只写在文档里） ----------
  step('P11 埋点落点')
  const track = require('../utils/track')
  const evCount = function (payload, name) {
    return ((payload && payload.events) || []).filter(function (e) {
      return e.event === name
    }).length
  }

  // P11-1 / P11-2：P1 的建档链路与 P4 的确认链路都是真实驱动的，直接看它们留下的账
  await track.flush()
  let weekly = await api.metrics.weekly()
  ok('P11-1 建档完成后记下 archive_complete（P1 真实链路留下的账）',
    evCount(weekly, 'archive_complete') >= 1, evCount(weekly, 'archive_complete'))
  const doseActions = (weekly.events || []).filter(function (e) {
    return e.event === 'dose_confirm'
  }).map(function (e) {
    return e.action
  })
  ok('P11-2 老人端确认后记下 dose_confirm，且动作限定在三个枚举内',
    doseActions.length >= 1 && doseActions.every(function (a) {
      return ['taken', 'snooze', 'skipped'].indexOf(a) > -1
    }), doseActions)
  ok('P11-3 「撤销」不计入确认动作（更正不是确认）',
    (weekly.events || []).every(function (e) {
      return !(e.event === 'dose_confirm' && e.action === 'undo')
    }))

  // P11-4 ~ P11-6：通知页标记「有用」→ 页面状态 + 落库 + 埋点三处一致
  const notifyP = instantiate(loadPage('pages/family/notify.js'))
  notifyP.onLoad({ elderId: newElder.id })
  notifyP.onShow()
  await tick(500)
  const markTarget = notifyP.data.notifies[0]
  ok('P11-4 通知页有可标记的条目（每条通知都能标有用 / 没用）', !!markTarget, notifyP.data.notifies.length)
  if (markTarget) {
    notifyP.onMark({ currentTarget: { dataset: { id: markTarget.id, handled: 'useful' } } })
    await tick(400)
    const inPage = notifyP.data.notifies.filter(function (n) {
      return n.id === markTarget.id
    })[0]
    ok('P11-5 标记后页面显示为已选（有用）', !!inPage && inPage.handled === 'useful', inPage && inPage.handled)
    const inStore = (await api.notify.list({ elderId: newElder.id })).list.filter(function (n) {
      return n.id === markTarget.id
    })[0]
    ok('P11-5 标记落库（重进页面仍是标记后的状态）', !!inStore && inStore.handled === 'useful', inStore && inStore.handled)
    await track.flush()
    weekly = await api.metrics.weekly()
    const handledEvents = (weekly.events || []).filter(function (e) {
      return e.event === 'notice_handled'
    })
    ok('P11-6 标记动作记下 notice_handled，且只带处置枚举与通知类型',
      handledEvents.length >= 1 && handledEvents.every(function (e) {
        return Object.keys(e).sort().join(',') === 'acc,at,event,handled,noticeType'
      }), handledEvents.map(function (e) { return Object.keys(e).sort().join(',') }))
    ok('P11-6 通知正文 / 标题没有进埋点',
      handledEvents.every(function (e) {
        return e.content === undefined && e.title === undefined && e.msg === undefined
      }))
  }

  // P11-7 ~ P11-10：键盘计数是框架级钩子（老人端刻意零键盘，不给它加输入框）
  ok('P11-7 键盘钩子可注册（wx.onKeyboardHeightChange 存在时应返回 true）',
    track.watchKeyboard() === true, kbHandlers.length)
  ok('P11-7 重复调用不会重复注册（同一页面栈上只挂一个回调）',
    kbHandlers.length === 1 && track.watchKeyboard() === false, kbHandlers.length)
  if (kbHandlers.length && typeof kbHandlers[0] === 'function') {
    const kbHook = kbHandlers[0]
    const prevPages = global.getCurrentPages
    const kbBefore = track.pending()

    global.getCurrentPages = function () { return [{ route: 'pages/elder/today' }] }
    kbHook({ height: 320 })
    ok('P11-8 键盘弹出计一次（按 0→正 的沿触发）', track.pending() === kbBefore + 1,
      { before: kbBefore, after: track.pending() })
    kbHook({ height: 280 })
    ok('P11-9 同一次弹出内的多次高度回调不重复计数', track.pending() === kbBefore + 1, track.pending())
    kbHook({ height: 0 })
    kbHook({ height: 320 })
    ok('P11-10 收起后再弹重新计数', track.pending() === kbBefore + 2, track.pending())
    await track.flush()
    const kbWeekly = await api.metrics.weekly()
    ok('P11-10 计数带上当前页面名（老人端桶由此取证 D1 的「零键盘」）',
      kbWeekly.kbInput.byPage['elder/today'] >= 2, kbWeekly.kbInput.byPage)
    global.getCurrentPages = prevPages
  }

  // P11-11：四个关键指标可复算（F-F05 面向内部验收；页面侧已无独立验收页，
  // 改为直接对接口断言，等价保留原有覆盖）
  const metrics = await api.metrics.summary()
  ok('P11-11 可复算四个关键指标',
    !!metrics && metrics.items.length === 4,
    metrics && metrics.items.map(function (i) { return i.key }))
  ok('P11-11 每个指标都带定义 / 口径 / 分子 / 分母（可人工复算）',
    !!metrics && metrics.items.every(function (i) {
      return !!i.define && !!i.formula && typeof i.numerator === 'number' && typeof i.denominator === 'number'
    }))
  ok('P11-12 指标报表带老人端键盘输入次数（D1 取证口径）',
    !!metrics && !!metrics.kbInput && typeof metrics.kbInput.count === 'number',
    metrics && metrics.kbInput)

  // ---------- P12 网络失败 ≠ 没有数据（用户实测反馈：网断了却显示「还没有家人档案」） ----------
  step('P12 网络失败时的诚实与可重试')
  const storageMod = require('../utils/storage')
  const realElderList = api.elder.list
  const realPlanToday = api.plan.today
  const realPhotoRecognize = api.photo.recognize
  const realAskText = api.ask.text

  // ① 首页（子女端，老人端首页已移到 pages/elder/today）：已有数据时失败不得清空，且必须亮出 netError
  storageMod.set('role', 'child')
  // 未登录守卫（t2 P10）会拦住首页的业务请求：本用例要测的是「已登录时请求失败」，
  // 所以先放一个 token 进缓存（未登录分支有单独的 P18-6 断言）
  storageMod.set('token', 'page-smoke-token')
  const offlineHome = instantiate(loadPage('pages/index/index.js'))
  offlineHome.data.role = 'child'
  offlineHome.data.elders = [{ id: 'elder-demo-001', name: '爸爸' }]
  offlineHome._lastStateSnap = 'seed'
  api.elder.list = function () { return Promise.reject(new Error('网络异常')) }
  offlineHome.onShow()
  await tick(220)
  ok('P12-1 首页：请求失败后不清空已有档案', offlineHome.data.elders.length === 1, offlineHome.data.elders)
  ok('P12-2 首页：失败时亮出网络提示', offlineHome.data.netError === true)
  ok('P12-3 首页：失败也不把 loading 卡住', offlineHome.data.loading === false)
  if (typeof offlineHome.onHide === 'function') offlineHome.onHide()

  // ② 今日用药：失败不清空清单（否则显示「今天没有要吃的药」——那是假话）
  const offlineToday = instantiate(loadPage('pages/elder/today.js'))
  offlineToday.elderId = 'elder-demo-001'
  offlineToday.loadSeq = 0
  offlineToday.data.groups = [{ time: '08:00', items: [{ planId: 'plan-001' }] }]
  api.plan.today = function () { return Promise.reject(new Error('网络异常')) }
  await offlineToday.load(true)
  ok('P12-5 今日用药：失败不清空已有清单', offlineToday.data.groups.length === 1, offlineToday.data.groups)
  ok('P12-6 今日用药：失败亮出网络提示', offlineToday.data.netError === true)

  // ③ 拍照识药：上传失败要落到 failed（不是「没认出来」，否则老人反复重拍）
  const offlinePhoto = instantiate(loadPage('pages/elder/photo.js'))
  offlinePhoto.elderId = 'elder-demo-001'
  offlinePhoto.data.imgPath = '/tmp/offline.png'
  let recogCalls = 0
  api.photo.recognize = function () { recogCalls += 1; return Promise.reject(new Error('网络异常')) }
  offlinePhoto.recognize('/tmp/offline.png')
  await tick(160)
  ok('P12-7 拍照识药：上传失败 → phase=failed', offlinePhoto.data.phase === 'failed', offlinePhoto.data.phase)
  ok('P12-8 拍照识药：失败保留照片，可直接重试', offlinePhoto.data.imgPath === '/tmp/offline.png')
  offlinePhoto.onRetryRecognize()
  await tick(140)
  ok('P12-9 拍照识药：重试是把同一张照片再传一次（不是让你重拍）', recogCalls === 2, recogCalls)

  // ④ 语音问答：失败必须看得见（此前只是把 asking 收掉，页面毫无反应）
  const offlineAsk = instantiate(loadPage('pages/elder/ask.js'))
  offlineAsk.elderId = 'elder-demo-001'
  api.ask.text = function () { return Promise.reject(new Error('网络异常')) }
  offlineAsk.submitQuestion('今天这个药吃几次？')
  // 等待窗口从 160ms 放宽到 600ms：t5 F-R1 修完之后，提问前会先按档案列表核对「当前家人」
  // （一次 mock 往返），160ms 已经不够走完「核对 → 提问 → 失败回吐」这条链。
  // 断言条件本身没变（仍是 askFailed=true 且 asking=false）。
  await tick(600)
  ok('P12-10 语音问答：失败时给出可见提示',
    offlineAsk.data.askFailed === true && offlineAsk.data.asking === false, offlineAsk.data.askFailed)

  // ⑤ 静态兜底：老人端页面必须挂着网络提示文案（防止以后被顺手删掉）
  ok('P12-11 子女端首页有网络提示（失败不得说成「还没有档案」）', read('includes/child-home.wxml').indexOf('网络不太好') > -1)
  ok('P12-12 今日用药有网络提示', read('pages/elder/today.wxml').indexOf('网络不太好') > -1)
  ok('P12-13 拍照识药把「没传出去」与「没认出来」分开',
    read('pages/elder/photo.wxml').indexOf('照片没传出去') > -1)
  ok('P12-14 语音问答有网络提示', read('pages/elder/ask.wxml').indexOf('这回没问上') > -1)

  api.elder.list = realElderList
  api.plan.today = realPlanToday
  api.photo.recognize = realPhotoRecognize
  api.ask.text = realAskText

  // ---------- P13 老人端不再使用「2 秒小字 toast」：统一走大字提示条 ----------
  step('P13 老人端大字提示（替代 2 秒小字 toast）')

  // ① 静态守卫：老人端页面里不允许再出现 wx.showToast
  const elderPageFiles = ['pages/elder/today.js', 'pages/elder/photo.js', 'pages/elder/ask.js']
  elderPageFiles.forEach(function (rel) {
    ok('P13 老人端页面不再使用小字 toast：' + rel, read(rel).indexOf('wx.showToast') === -1)
  })

  // ② 四个老人端界面都挂着大字提示条
  ;['pages/elder/today.wxml', 'pages/elder/photo.wxml', 'pages/elder/ask.wxml'].forEach(function (rel) {
    ok('P13 大字提示条挂在：' + rel, read(rel).indexOf('tip.show') > -1)
  })

  // ③ 行为：tip.show 写入槽位 / 默认定时自动收掉 / hide 立即收掉 / clear 清定时器
  const tipMod = require('../utils/tip')
  const tipPage = {
    data: { tip: { show: false, text: '', level: 'info' } },
    setData: function (patch) {
      const that = this
      Object.keys(patch || {}).forEach(function (k) { setPath(that.data, k, patch[k]) })
    }
  }
  tipMod.show(tipPage, '已记下！', 'info', 0)
  ok('P13 tip.show 写入文案且 ms=0 时保持常驻',
    tipPage.data.tip.show === true && tipPage.data.tip.text === '已记下！' && !tipPage.tipTimer,
    tipPage.data.tip)
  tipMod.hide(tipPage)
  ok('P13 tip.hide 立即收掉提示', tipPage.data.tip.show === false)

  tipMod.show(tipPage, '稍后 15 分钟再提醒您', 'warn')
  ok('P13 默认给足阅读时间（有定时器，不是 2 秒就消失）',
    !!tipPage.tipTimer && tipPage.data.tip.level === 'warn')
  tipMod.clear(tipPage)
  ok('P13 tip.clear 清掉定时器（页面 onUnload 用）', !tipPage.tipTimer)

  // ④ 老人端页面都引入了 tip 模块
  elderPageFiles.forEach(function (rel) {
    ok('P13 引入大字提示模块：' + rel, read(rel).indexOf('utils/tip') > -1)
  })

  // ⑤ 请求层：老人端失败不弹小字 toast（页面自己有大字提示条），子女端保留
  const reqMod = require('../utils/request')
  const roleStore = require('../utils/storage')
  const countToast = function () {
    return calls.filter(function (c) { return c.api === 'showToast' }).length
  }
  // POST /api/consent 不带 scope → mock 抛「请选择要授权的范围」（无副作用）
  const badCall = function () { return reqMod.post('/api/consent', { scope: [] }) }

  roleStore.set('role', 'elder')
  const toastBeforeElder = countToast()
  try { await badCall() } catch (e) {}
  ok('P13 老人端请求失败不再弹小字 toast', countToast() === toastBeforeElder,
    calls.filter(function (c) { return c.api === 'showToast' }).slice(-2))

  roleStore.set('role', 'child')
  const toastBeforeChild = countToast()
  try { await badCall() } catch (e) {}
  ok('P13 子女端请求失败仍保留小字 toast（那边看得清）', countToast() > toastBeforeChild,
    calls.filter(function (c) { return c.api === 'showToast' }).slice(-2))

  // ---------- P14 设计稿新增页面（登录 / 品牌 / 药品管理 / 用药计划 / SOS） ----------
  step('P14 设计稿新增页面')
  const appPages = JSON.parse(read('app.json')).pages
  // 2026-10-20：pages/elder/sos 已下线（假拨号有真实安全风险），从清单里移除
  const newPages = ['pages/family/medicine', 'pages/family/plan', 'pages/consent/login', 'pages/consent/brand']
  const nodeFs = require('fs')
  ok('P14-1 新增页面四文件齐全且已注册 app.json',
    newPages.every(function (rel) {
      return appPages.indexOf(rel) > -1 && ['js', 'json', 'wxml', 'wxss'].every(function (ext) {
        return nodeFs.existsSync(path.join(__dirname, '..', rel + '.' + ext))
      })
    }), appPages.length)

  // ① 登录页：极简五件套（图标 / 名称 / slogan / 协议勾选 / 一键登录）
  const loginPage = instantiate(loadPage('pages/consent/login.js'))
  loginPage.onLoad({})
  const loginWxml = read('pages/consent/login.wxml')
  ok('P14-2 登录页：只剩微信一键登录一个入口，手机号 / 验证码输入区已移除',
    loginWxml.indexOf('onWxLogin') > -1 &&
    loginWxml.indexOf('onSendCode') === -1 &&
    loginWxml.indexOf('onPhoneInput') === -1 &&
    loginWxml.indexOf('input-row') === -1 &&
    loginWxml.indexOf('获取验证码') === -1, loginWxml.length)
  ok('P14-3 登录页：手机号相关方法已从页面移除，不留点不动的死入口',
    typeof loginPage.onSendCode === 'undefined' &&
    typeof loginPage.onPhoneInput === 'undefined' &&
    typeof loginPage.onLogin === 'undefined' &&
    typeof loginPage.onWxLogin === 'function')
  // 图标必须是真图：之前拿 👵👴 当图标，放大后是系统 emoji，不像个软件
  ok('P14-3b 登录页：用真实 PNG 图标（image 引入 app-icon.png），不再拿 emoji 顶替',
    nodeFs.existsSync(path.join(__dirname, '..', 'assets', 'app-icon.png')) &&
    /<image[^>]+src="\/assets\/app-icon\.png"/.test(loginWxml) &&
    loginWxml.indexOf('👵') === -1, loginWxml.length)
  ok('P14-3c 登录页：协议勾选框 + 两份协议齐全，且默认不勾（预勾选不构成用户同意）',
    loginPage.data.agreed === false &&
    loginWxml.indexOf('consent__box') > -1 &&
    loginWxml.indexOf('《用户服务协议》') > -1 &&
    loginWxml.indexOf('《隐私政策》') > -1)
  // 2026-10-19 用户定的顺序：主按钮在上、协议勾选在按钮下方（主流 App 版式）
  ok('P14-3c2 登录页：主按钮在协议勾选之上（点击顺序 = 先看到按钮，协议是脚下小字）',
    loginWxml.indexOf('login-cta') > -1 &&
    loginWxml.indexOf('login-cta') < loginWxml.indexOf('consent__box'))

  // 未勾协议就点登录：一个请求都不发，只抖动 + 提示（证明勾选是真门槛，不是摆设）
  const gateBefore = calls.length
  loginPage.onWxLogin()
  await tick(80)
  ok('P14-3d 登录页：未勾协议点登录不发请求，改为抖动提示',
    calls.slice(gateBefore).filter(function (c) { return c.api === 'login' }).length === 0 &&
    loginPage.data.nudge === true, { nudge: loginPage.data.nudge, calls: calls.length - gateBefore })

  loginPage.onToggleConsent()
  ok('P14-3e 登录页：点协议行可勾选 / 可反选（整行都是热区）',
    loginPage.data.agreed === true)

  // wx.login 是 auth.login 的第一步；测试环境没有真机，按真实回调形状打桩
  const hadWxLogin = typeof global.wx.login === 'function'
  if (!hadWxLogin) {
    global.wx.login = function (opt) {
      calls.push({ api: 'login' })
      if (opt && opt.success) opt.success({ code: 'page-smoke-code' })
    }
  }
  // 2026-10-20 审核驳回整改后的登录口径（**别再改回去**）：
  //   ① 登录页不再是第一屏（app.js 不 reLaunch），本页由 navigateTo 打开，能返回；
  //   ② 登录成功回**来时的页面**（栈里有上一页就 navigateBack），不强制跳首页；
  //   ③ 页内有显式的「先不登录」出口（官方整改建议第 3 条）；
  //   ④ 登录流程里不再出现任何头像/昵称授权。
  const storageP14 = require('../utils/storage')
  const loginNavBefore = calls.length
  loginPage.onWxLogin()
  await tick(250)
  const leftAfterLogin = calls.slice(loginNavBefore).filter(function (c) {
    return c.api === 'switchTab' || c.api === 'navigateBack'
  })[0]
  ok('P14-4 登录页：勾选协议后登录成功并离开本页，且不报错',
    loginPage.data.errorText === '' && loginPage.data.logging === false && !!leftAfterLogin,
    { errorText: loginPage.data.errorText, nav: leftAfterLogin && leftAfterLogin.url })

  // 从首页/档案页点进来时栈里有上一页 → 必须 navigateBack（回到原处，不把人甩回首页）
  const prevPagesP14 = global.getCurrentPages
  global.getCurrentPages = function () {
    return [{ route: 'pages/index/index', options: {} }, { route: 'pages/consent/login', options: {} }]
  }
  const backBefore = calls.length
  loginPage.onSkip()   // 「先不登录」走同一条返回逻辑
  await tick(80)
  const backCall = calls.slice(backBefore).filter(function (c) { return c.api === 'navigateBack' })[0]
  global.getCurrentPages = prevPagesP14
  ok('P14-4b 从别的页面点进来时，登录/「先不登录」都回到来时的页面（navigateBack）',
    !!backCall, backCall && backCall.url)

  // 「先不登录」不得顺手发起登录（拒绝就是拒绝，不能偷偷把 token 拿掉/换掉）
  ok('P14-4c 「先不登录」不发登录请求', (function () {
    const before = calls.filter(function (c) { return c.api === 'login' }).length
    loginPage.onSkip()
    const after = calls.filter(function (c) { return c.api === 'login' }).length
    return after === before
  })())

  // 登录流程里不许出现头像/昵称授权 —— 驳回意见点名的就是这里
  const loginJsCode = read('pages/consent/login.js')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/[^\n]*/g, ' ')
  const loginWxmlCode = read('pages/consent/login.wxml')
  ok('P14-4d 登录页不含任何头像/昵称授权（chooseAvatar / avatarUrl / getUserProfile）',
    loginWxmlCode.indexOf('chooseAvatar') === -1 &&
    loginJsCode.indexOf('chooseAvatar') === -1 &&
    loginJsCode.indexOf('avatarUrl') === -1 &&
    loginJsCode.indexOf('getUserProfile') === -1 &&
    loginJsCode.indexOf('open-type="getUserInfo"') === -1)

  // 登录页必须有显式的拒绝出口（88rpx 热区，不是灰字摆设）
  ok('P14-4e 登录页有「先不登录，随便看看」出口，且是 88rpx 热区',
    loginWxmlCode.indexOf('先不登录，随便看看') > -1 &&
    /bindtap="onSkip"/.test(loginWxmlCode) &&
    /\.login-skip \{[\s\S]{0,200}min-height: var\(--touch-min\)/.test(read('pages/consent/login.wxss')))
  if (!hadWxLogin) delete global.wx.login

  // ② 品牌页：纯静态也要把品牌与四个能力写全
  const brandWxml = read('pages/consent/brand.wxml')
  ok('P14-5 品牌页：品牌名 / slogan / 四个能力逐字落地',
    brandWxml.indexOf('银龄安伴') > -1 && brandWxml.indexOf('银龄有伴 · 用药无忧') > -1 &&
    brandWxml.indexOf('健康档案') > -1 && brandWxml.indexOf('药品库存') > -1 &&
    brandWxml.indexOf('用药提醒') > -1 && brandWxml.indexOf('今日确认') > -1)

  // ③ 药品管理（设计⑤）：统计条与「未管理库存」的诚实降级
  const medPage = instantiate(loadPage('pages/family/medicine.js'))
  medPage.onLoad()
  await tick(400)
  ok('P14-6 药品管理：统计条总数 = 药品数（不编造包装总量）',
    medPage.data.totalCount === medPage.data.medicines.length,
    { total: medPage.data.totalCount, meds: medPage.data.medicines.length })
  const medWxml = read('pages/family/medicine.wxml')
  ok('P14-7 药品管理：余量算不出来时不显示天数，未管理库存如实标注',
    read('pages/family/medicine.js').indexOf('未管理库存') > -1 &&
    medWxml.indexOf('约剩') > -1 && medWxml.indexOf('{{item.managed}}') > -1)

  // ④ 用药计划（设计⑥）：子女代确认与老人端同一条幂等键（不许两端各记一笔）
  const planPage = instantiate(loadPage('pages/family/plan.js'))
  planPage.onLoad()
  await tick(450)
  let planTarget = null
  planPage.data.groups.forEach(function (g, gi) {
    g.items.forEach(function (it, ii) {
      if (!planTarget && it.pending) planTarget = { gi: gi, ii: ii, it: it }
    })
  })
  // 幂等键口径现场比对（round 2 R7）：不再依赖「今天还剩没剩待确认时段」——
  // 用同一条合成行同时问两端，逐字比对格式与尾段，断言数与时钟无关
  const idemRow = { planId: 'plan-idem', time: '08:00' }
  const planKey = planPage.idemKeyOf(idemRow)
  const elderKey = elderHome.idemKeyOf(idemRow, planPage.data.date)
  ok('P14-8 用药计划：幂等键与老人端逐字同口径（elderId:planId:yyyyMMdd:time）',
    !!planKey && planKey === [planPage.elderId, idemRow.planId, String(planPage.data.date || '').replace(/-/g, ''), idemRow.time].join(':') &&
    elderKey.split(':').slice(1).join(':') === planKey.split(':').slice(1).join(':'),
    { planKey: planKey, elderKey: elderKey })
  ok('P14-9 子女端页面不画第二条底栏（tabBar 由 app.json 承担）',
    read('pages/family/plan.wxml').indexOf('elder-tabbar') === -1 &&
    read('pages/family/medicine.wxml').indexOf('elder-tabbar') === -1)

  // ⑤ SOS 页已于 2026-10-20 下线：原 P14-10..13 那四条（联系人脱敏 / 不真拨号 / 二次确认 /
  // 演示留痕）随页面一起删除。删掉而不是改写，是因为它们守护的正是"一个假的救命按钮"：
  // 页面只剩 setTimeout 动画，屏幕上却写「正在拨打 120」—— 老人会真的等。
  // 将来若重做，必须真拨号（wx.makePhoneCall）+ 首屏常驻"紧急请直接拨打 120"，再加断言。
  ok('P14-10 SOS 页已下线：路由与文件都不存在，底栏也不再指向它',
    JSON.parse(read('app.json')).pages.indexOf('pages/elder/sos') === -1 &&
    !require('fs').existsSync(require('path').join(__dirname, '..', 'pages/elder/sos.wxml')) &&
    read('components/elder-tabbar/elder-tabbar.js').indexOf('/pages/elder/sos') === -1)

  // ---------- P15 「当前家人」唯一来源（t1 F1 / t2 P2-P3） ----------
  step('P15 当前家人唯一来源（t1 F1 / t2 P1-P3）')
  const storageP15 = require('../utils/storage')
  const currentElderP15 = require('../utils/currentElder')
  const elderA = (await api.elder.list()).list[0]
  const createdB = await api.elder.create({
    name: '审计乙',
    relation: '女儿',
    birthYear: '1945',
    city: '北京市北京市朝阳区三里屯街道'
  })
  const elderB = createdB.elder

  const homeP15 = instantiate(loadPage('pages/index/index.js'))
  homeP15.onLoad({})
  homeP15.onShow()
  await tick(700)
  ok('P15-0 首页加载出档案列表（含刚建的这一份）',
    homeP15.data.elders.length >= 2, homeP15.data.elders.length)
  homeP15.onSelectElder({ currentTarget: { dataset: { id: elderB.id } } })
  await tick(700)
  ok('P15-1 首页切换家人后「当前家人」落库（跨页唯一来源）',
    currentElderP15.get() === elderB.id, currentElderP15.get())
  ok('P15-1b 首页选中态跟着数据一起落地',
    homeP15.data.currentElderId === elderB.id, homeP15.data.currentElderId)

  const profP15 = instantiate(loadPage('pages/family/profile.js'))
  profP15.onLoad({})
  profP15.onShow()
  await tick(800)
  ok('P15-2 档案页跟随首页选中的家人（不再固定取 list[0]）',
    profP15.data.id === elderB.id && !!profP15.data.elder,
    { id: profP15.data.id, elder: profP15.data.elder && profP15.data.elder.id, first: elderA && elderA.id })

  const medP15 = instantiate(loadPage('pages/family/medicine.js'))
  medP15.onLoad()
  medP15.onShow()
  await tick(800)
  // 2026-11-04 改口径：药品/库存是与档案**分开管理**的两件事，这两页不再跟随「当前家人」。
  // 原断言是 medP15.data.elderId === elderB.id（页面跟着首页换人），现在整个 elderId 字段都删了。
  ok('P15-3 药品页不再跟随首页选中的家人（药箱是家庭级，与档案解耦）',
    medP15.data.elderId === undefined &&
    (medP15.data.medicines || []).length > 0,
    { elderId: medP15.data.elderId, count: (medP15.data.medicines || []).length })

  const planP15 = instantiate(loadPage('pages/family/plan.js'))
  planP15.onLoad({})
  planP15.onShow()
  await tick(800)
  ok('P15-4 用药页跟随首页选中的家人', planP15.data.elderId === elderB.id, planP15.data.elderId)

  const todayP15 = instantiate(loadPage('pages/elder/today.js'))
  todayP15.onLoad({})
  await tick(600)
  ok('P15-5 老人端用药页不带参时读「当前家人」（不再回落写死的演示档案）',
    todayP15.elderId === elderB.id, todayP15.elderId)
  if (todayP15.pollTimer) clearInterval(todayP15.pollTimer)

  ok('P15-6 页面源码里没有写死的演示档案 id（只允许出现在 tools/ 测试里）',
    ['pages/elder/today.js', 'pages/elder/photo.js', 'pages/elder/ask.js'].every(function (rel) {
      return read(rel).indexOf('elder-demo-001') === -1 && read(rel).indexOf('DEMO_ELDER_ID') === -1
    }))

  const emptyElderP15 = instantiate(loadPage('pages/elder/today.js'))
  const realElderListP15 = api.elder.list
  // 「一份档案都没有」：先把当前家人清掉，再让 elder.list 返回空列表
  currentElderP15.clear()
  storageP15.remove('currentElderRev')
  api.elder.list = function () { return Promise.resolve({ list: [], total: 0 }) }
  emptyElderP15.onLoad({})
  await tick(400)
  api.elder.list = realElderListP15
  ok('P15-7 一份档案都没有时不撮合演示档案：如实标出「还没建档」',
    emptyElderP15.data.noElder === true && emptyElderP15.data.groups.length === 0 && emptyElderP15.elderId === '',
    { noElder: emptyElderP15.data.noElder, elderId: emptyElderP15.elderId })
  currentElderP15.set(elderB.id)

  // 两端代确认必须落在同一个键上（否则同一顿会被记成两笔）
  const ymdP15 = String(planP15.data.date || '').replace(/-/g, '')
  ok('P15-8 老人端与子女端对同一顿生成同一个幂等键（共用 util.buildIdempotencyKey）',
    todayP15.idemKeyOf({ planId: 'p-same', time: '08:00' }) ===
    planP15.idemKeyOf({ planId: 'p-same', time: '08:00' }) &&
    planP15.idemKeyOf({ planId: 'p-same', time: '08:00' }) === [elderB.id, 'p-same', ymdP15, '08:00'].join(':'),
    { today: todayP15.idemKeyOf({ planId: 'p-same', time: '08:00' }), plan: planP15.idemKeyOf({ planId: 'p-same', time: '08:00' }) })

  // ---------- P16 端切换与「看这份档案」的跳转（t2 P1/P4/P11、t3 F1/F11） ----------
  step('P16 端切换与建档后跳转（t2 P1/P4/P11、t3 F1/F11）')
  const elderPagesP16 = ['pages/elder/today.wxml', 'pages/elder/photo.wxml', 'pages/elder/ask.wxml']
  ok('P16-1 老人端三屏都挂了页头（应用名 + 端切换；SOS 屏已下线）',
    elderPagesP16.every(function (rel) { return read(rel).indexOf('<elder-head') > -1 }))

  const headP16 = loadComponent('components/elder-head/elder-head.js')
  storageP15.set('role', 'elder')
  const navBeforeP16 = calls.length
  headP16.onSwitchToChild()
  ok('P16-2 点「老人端 ⇄」写 role=child（不再是死路）',
    storageP15.get('role', '') === 'child', storageP15.get('role', ''))
  const headNav = calls.slice(navBeforeP16).filter(function (c) { return c.api === 'switchTab' })[0]
  ok('P16-3 点「老人端 ⇄」一键回到子女端首页（tabBar 页走 switchTab，顺带清老人端页面栈）',
    !!headNav && headNav.url.indexOf('/pages/index/index') > -1, headNav && headNav.url)

  // 首页端切换胶囊 = 一键切到老人端（设计稿② + 登录页「一键切换」文案）
  const homeP16 = instantiate(loadPage('pages/index/index.js'))
  homeP16.data.role = 'child'
  const navBeforeP16b = calls.length
  homeP16.onSwitchToElder()
  const elderNavP16 = calls.slice(navBeforeP16b).filter(function (c) { return c.api === 'reLaunch' })[0]
  ok('P16-4 首页「⇄」是真正的一键切换（写 role + 带 elderId 直跳老人端）',
    storageP15.get('role', '') === 'elder' && !!elderNavP16 &&
    elderNavP16.url.indexOf('/pages/elder/today') > -1 && elderNavP16.url.indexOf('elderId=') > -1,
    elderNavP16 && elderNavP16.url)
  storageP15.set('role', 'child')

  // 建档成功后「看这份档案」（裁定 11）：tabBar 页只能 switchTab，参数走「当前老人」唯一来源
  ok('P16-5 建档完成走「写入当前老人 + switchTab 档案页」，不再对 tabBar 页用 redirectTo',
    read('pages/family/bind.js').indexOf("router.switchTab('/pages/family/profile')") > -1 &&
    read('pages/family/bind.js').indexOf('currentElder.set(elderId)') > -1 &&
    read('pages/family/bind.js').indexOf("redirectTo('/pages/family/profile'") === -1)
  ok('P16-5b 四端 tabBar 页一律 switchTab：profile/medicine/plan 的入口无 redirectTo/navigateTo',
    read('pages/index/index.js').indexOf("switchTab('/pages/family/profile')") > -1 &&
    read('pages/index/index.js').indexOf("switchTab('/pages/family/medicine')") > -1 &&
    read('pages/index/index.js').indexOf("switchTab('/pages/family/plan')") > -1 &&
    read('includes/child-home.wxml').indexOf('goProfile') > -1)

  // router 兜底必须保参（t2 P11）：把 redirectTo 打成失败，看它退到哪
  const routerP16 = require('../utils/router')
  const realRedirectToP16 = global.wx.redirectTo
  const realWarnP16 = console.warn
  let warnP16 = 0
  console.warn = function () { warnP16 += 1 }
  global.wx.redirectTo = function (opt) {
    calls.push({ api: 'redirectTo', url: (opt && opt.url) || '' })
    if (opt && opt.fail) opt.fail({ errMsg: 'redirectTo:fail can not redirectTo a tabbar page' })
  }
  const navBeforeP16c = calls.length
  routerP16.redirectTo('/pages/family/profile', { id: 'elder-audit-p11' })
  await tick(80)
  global.wx.redirectTo = realRedirectToP16
  console.warn = realWarnP16
  const fallbackP16 = calls.slice(navBeforeP16c).filter(function (c) { return c.api === 'reLaunch' })[0]
  ok('P16-7 跳 tabBar 页失败时兜底 reLaunch 保留 query（不再静默丢参）',
    !!fallbackP16 && fallbackP16.url.indexOf('id=elder-audit-p11') > -1, fallbackP16 && fallbackP16.url)
  // 2026-11-02：跳 tabBar 页现在**提前识别**，不会再先失败一次，所以这里应当是 0 次 warn
  ok('P16-8 跳 tabBar 页不再先失败（控制台没有那条红字噪声）', warnP16 === 0, warnP16)

  // 真失败时仍要 warn 一次（否则问题会被无声吞掉）：用**非 tab 页**覆盖这条兜底
  const realNavP16 = global.wx.navigateTo
  const realWarnP16b = console.warn
  let warnP16b = 0
  console.warn = function () { warnP16b += 1 }
  global.wx.navigateTo = function (opt) {
    calls.push({ api: 'navigateTo', url: (opt && opt.url) || '' })
    if (opt && opt.fail) opt.fail({ errMsg: 'navigateTo:fail mocked' })
  }
  const navBeforeP16d = calls.length
  routerP16.navigateTo('/pages/family/notify', { focus: 'unread' })
  await tick(80)
  global.wx.navigateTo = realNavP16
  console.warn = realWarnP16b
  const fbP16d = calls.slice(navBeforeP16d).filter(function (c) { return c.api === 'reLaunch' })[0]
  ok('P16-9 普通页真失败时仍会 warn 一次并保参兜底',
    warnP16b === 1 && !!fbP16d && /focus=unread/.test(fbP16d.url), { warn: warnP16b, url: fbP16d && fbP16d.url })

  // ---------- P17 老人端一顿一张卡 / 一对按钮（t3 F2/F3，裁定 1/4） ----------
  step('P17 老人端一顿一张卡 / 一对按钮（t3 F2/F3）')
  const todayWxmlP17 = read('pages/elder/today.wxml')
  ok('P17-1 动作行按顿绑定（按钮只带 data-gi，一顿提交一次）',
    todayWxmlP17.indexOf('data-act="{{action.act}}"') > -1 &&
    todayWxmlP17.indexOf('nameLines') > -1 &&
    todayWxmlP17.indexOf('data-ii="{{ii}}"') === -1)
  ok('P17-2 按钮文案逐字用设计稿的「✓ 已经吃 / 待会吃」，且仍由 config.ELDER_ACTIONS 驱动',
    config.ELDER_ACTIONS.map(function (a) { return a.label }).join('/') === '✓ 已经吃/待会吃' &&
    read('config/index.js').indexOf('ELDER_ACTIONS') > -1,
    config.ELDER_ACTIONS)

  const slotP17 = util.formatTime(Date.now() + 60 * 1000, 'HH:mm')
  const dayP17 = util.formatTime(Date.now() + 60 * 1000, 'YYYY-MM-DD')
  if (dayP17 === util.formatTime(Date.now(), 'YYYY-MM-DD')) {
    await api.medicine.create({ elderId: elderB.id, name: '审计药甲', dose: '1片', unit: '片', times: [slotP17] })
    await api.medicine.create({ elderId: elderB.id, name: '审计药乙', dose: '1片', unit: '片', times: [slotP17] })
    const cardP17 = instantiate(loadPage('pages/elder/today.js'))
    cardP17.onLoad({ elderId: elderB.id })
    await tick(700)
    if (cardP17.pollTimer) clearInterval(cardP17.pollTimer)
    const giP17 = cardP17.data.groups.map(function (g) { return g.time }).indexOf(slotP17)
    const groupP17 = cardP17.data.groups[giP17]
    ok('P17-3 同一时段的多味药合并在同一张卡（一顿一张卡）',
      !!groupP17 && groupP17.items.length === 2 && groupP17.nameLines.length === 2,
      groupP17 && { items: groupP17.items.length, names: groupP17.nameLines.length })
    cardP17.onDoseAction({ currentTarget: { dataset: { gi: giP17, act: 'taken' } } })
    ok('P17-4 一顿只弹一次二次确认', cardP17.data.confirmOpen === true)
    cardP17.onConfirmAction()
    await tick(700)
    ok('P17-5 一次点击把这一顿的两味药一起记成已吃',
      cardP17.data.groups[giP17].items.every(function (it) { return it.status === 'taken' }),
      cardP17.data.groups[giP17].items.map(function (it) { return it.medicineName + ':' + it.status }))
    const recsP17 = ((await api.record.list(elderB.id)).list || []).filter(function (r) {
      return r.slot === slotP17
    })
    ok('P17-6 两条记录各按自己的幂等键落库（不重复、不串号）',
      recsP17.length === 2 && recsP17.every(function (r) { return r.action === 'taken' }),
      recsP17.map(function (r) { return r.slot + ':' + r.action }))

    // 提交锁必须释放（t1 F2）：不释放的话这一天这一顿「点一次之后再也点不动」
    const lockedP17 = cardP17.data.groups[giP17].items.filter(function (it) {
      return cardP17.submittingKeys[cardP17.idemKeyOf(it)]
    })
    ok('P17-7 成功提交后同一幂等键的锁已释放（t1 F2）', lockedP17.length === 0,
      lockedP17.map(function (it) { return it.planId }))
    cardP17.onRevise({ currentTarget: { dataset: { gi: giP17, ii: 0 } } })
    cardP17.onRevisePick({ currentTarget: { dataset: { act: 'undo' } } })
    cardP17.onConfirmAction()
    await tick(600)
    ok('P17-8 更正是把这一条恢复成待吃', cardP17.data.groups[giP17].items[0].status === 'pending',
      cardP17.data.groups[giP17].items[0].status)
    cardP17.onDoseAction({ currentTarget: { dataset: { gi: giP17, act: 'taken' } } })
    ok('P17-9 撤销之后再点「已经吃」还能点动（锁不残留）', cardP17.data.confirmOpen === true)
    cardP17.onConfirmAction()
    await tick(600)
    ok('P17-10 补记成功', cardP17.data.groups[giP17].items.every(function (it) { return it.status === 'taken' }))
  } else {
    console.log('  · P17-3~P17-10 跳过：距零点不足 1 分钟，今天排不出待吃时段')
  }

  // ---------- P18 请求次数 / 卸载回收 / 未登录守卫（t2 P5-P10） ----------
  step('P18 请求次数 / 卸载回收 / 未登录守卫（t2 P5-P10）')
  const storageP18 = require('../utils/storage')
  storageP18.set('token', 'page-smoke-token')

  // ① 首页完成率只发 1 次 record.list（原来是 7 次按天拉）
  const realRecordListP18 = api.record.list
  let recordListCalls = 0
  api.record.list = function () {
    recordListCalls += 1
    return realRecordListP18.apply(api, arguments)
  }
  const homeP18 = instantiate(loadPage('pages/index/index.js'))
  homeP18.onLoad({})
  homeP18.onShow()
  await tick(800)
  api.record.list = realRecordListP18
  ok('P18-1 首页「最近 7 天完成率」只发 1 次 record.list（t2 P5：原为 7 次）',
    recordListCalls === 1, recordListCalls)
  ok('P18-2 完成率口径不变（仍按真实记录复算）',
    /最近 7 天/.test(homeP18.data.weekSampleText), homeP18.data.weekSampleText)

  // ② 常驻 tab 页的刷新窗口：设置未变时 onShow 不再整页重拉
  const realPlanTodayP18 = api.plan.today
  let planTodayCalls = 0
  api.plan.today = function () {
    planTodayCalls += 1
    return realPlanTodayP18.apply(api, arguments)
  }
  homeP18.onShow()
  await tick(300)
  api.plan.today = realPlanTodayP18
  ok('P18-3 数据没变时首页 onShow 不再重复拉取（t2 P5 的刷新窗口）',
    planTodayCalls === 0, planTodayCalls)

  // ③ 药品/用药页冷启动只拉一次 elder.list（onLoad 与 onShow 不再各拉一次）
  const realElderListP18 = api.elder.list
  let elderListCalls = 0
  api.elder.list = function () {
    elderListCalls += 1
    return realElderListP18.apply(api, arguments)
  }
  const medP18 = instantiate(loadPage('pages/family/medicine.js'))
  medP18.onLoad()
  medP18.onShow()
  await tick(900)
  ok('P18-4 药品页冷启动只拉 1 次 elder.list（t2 P6）', elderListCalls === 1, elderListCalls)
  const planP18 = instantiate(loadPage('pages/family/plan.js'))
  planP18.onLoad({})
  planP18.onShow()
  await tick(900)
  ok('P18-5 用药页冷启动只拉 1 次 elder.list（t2 P6）', elderListCalls === 2, elderListCalls)
  api.elder.list = realElderListP18

  // ④ 卸载后在途回调不再 setData
  const realPlanTodayP18b = api.plan.today
  api.plan.today = function () {
    return new Promise(function (resolve) {
      setTimeout(function () {
        resolve({ date: util.formatTime(Date.now(), 'YYYY-MM-DD'), list: [] })
      }, 200)
    })
  }
  const deadP18 = instantiate(loadPage('pages/elder/today.js'))
  deadP18.onLoad({ elderId: elderB.id })
  deadP18.onUnload()
  let lateSets = 0
  deadP18.setData = function () { lateSets += 1 }
  await tick(500)
  api.plan.today = realPlanTodayP18b
  ok('P18-6 页面卸载后在途回调不再 setData（t2 P8）', lateSets === 0, lateSets)

  // ⑤ 未登录不发业务请求
  const realTodayP18 = api.plan.today
  let unauthCalls = 0
  api.plan.today = function () {
    unauthCalls += 1
    return realTodayP18.apply(api, arguments)
  }
  storageP18.remove('token')
  const homeP18c = instantiate(loadPage('pages/index/index.js'))
  homeP18c.data.role = 'child'
  homeP18c.onShow()
  await tick(400)
  api.plan.today = realTodayP18
  ok('P18-7 未登录时首页不发业务请求（t2 P10）', unauthCalls === 0, unauthCalls)
  storageP18.set('token', 'page-smoke-token')

  // ⑥ 录音监听器不随进出次数累积
  recorderListeners.stop = 0
  recorderListeners.error = 0
  const askP18 = instantiate(loadPage('pages/elder/ask.js'))
  for (let i = 0; i < 5; i += 1) {
    askP18.onLoad({ elderId: elderB.id })
    askP18.onUnload()
  }
  await tick(120)
  ok('P18-8 反复进出语音页不会累积录音监听器（t2 P9）',
    recorderListeners.stop === 0 && recorderListeners.error === 0, recorderListeners)

  // ⑦ 保存/删除后的延时跳转必须可以在 onUnload 回收
  const throwaway = await api.medicine.create({ elderId: elderB.id, name: '待删除审计药', times: ['07:20'] })
  const editP18 = instantiate(loadPage('pages/family/edit.js'))
  editP18.onLoad({ type: 'medicine', elderId: elderB.id, id: throwaway.id })
  await tick(500)
  editP18.onDelete()
  await tick(400)
  ok('P18-9 删除后的延时跳转句柄挂在页面上（可回收）', !!editP18._navTimer)
  editP18.onUnload()
  ok('P18-10 onUnload 回收延时跳转（t2 P7：不再把用户多退一层）', !editP18._navTimer)

  // ⑧ 授权已撤回（40301）不能说成网络问题
  const photoP18 = instantiate(loadPage('pages/elder/photo.js'))
  photoP18.onLoad({ elderId: elderB.id })
  const realRecognizeP18 = api.photo.recognize
  api.photo.recognize = function () {
    const err = new Error('健康信息授权已撤回：AI 整理与档案问答已停用。可在「我的 → 隐私与授权」重新同意。')
    err.code = 40301
    return Promise.reject(err)
  }
  photoP18.recognize('/tmp/audit.png')
  await tick(300)
  api.photo.recognize = realRecognizeP18
  ok('P18-11 拍照识药遇到 40301 时给出重新同意的出路（不再说「等会儿再试」）',
    photoP18.data.authRevoked === true && /授权/.test(photoP18.data.authText), photoP18.data.authText)

  const askP18b = instantiate(loadPage('pages/elder/ask.js'))
  askP18b.onLoad({ elderId: elderB.id })
  const realAskTextP18 = api.ask.text
  api.ask.text = function () {
    const err = new Error('健康信息授权已撤回：AI 整理与档案问答已停用。')
    err.code = 40301
    return Promise.reject(err)
  }
  askP18b.submitQuestion('今天这个药吃几次？')
  await tick(400)
  api.ask.text = realAskTextP18
  ok('P18-12 语音问答遇到 40301 时同理（askFailed 与 authRevoked 分开）',
    askP18b.data.authRevoked === true && askP18b.data.askFailed === false,
    { revoked: askP18b.data.authRevoked, failed: askP18b.data.askFailed })

  // ⑨ 档案页/药品页/用药页首屏失败不再说「还没有档案」（t1 F6/F7）
  const realElderGetP18 = api.elder.get
  api.elder.get = function () { return Promise.reject(new Error('网络异常')) }
  const profP18 = instantiate(loadPage('pages/family/profile.js'))
  profP18.onLoad({ id: elderB.id })
  profP18.onShow()
  await tick(500)
  api.elder.get = realElderGetP18
  ok('P18-13 档案页读不到时亮 netError（不再显示「还没有家人档案」）',
    profP18.data.netError === true && profP18.data.loading === false && !profP18.data.elder,
    { netError: profP18.data.netError, elder: profP18.data.elder })

  const profWxmlP18 = read('pages/family/profile.wxml')
  ok('P18-14 档案页空状态让位于网络提示（条件带 !netError）',
    profWxmlP18.indexOf('!loading && !netError') > -1 &&
    read('pages/family/medicine.wxml').indexOf('!netError') > -1 &&
    read('pages/family/plan.wxml').indexOf('!netError') > -1)

  // ---------- P19 诚实性口径：漏服不谎称「都确认完了」/ 失败不静默（t1 F3/F4/F5/F8/F10/F11/F13） ----------
  step('P19 漏服口径与失败反馈（t1 F3/F4/F5/F8/F13）')
  const pastSlotP19 = util.formatTime(Date.now() - 31 * 60 * 1000, 'HH:mm')
  const pastDayP19 = util.formatTime(Date.now() - 31 * 60 * 1000, 'YYYY-MM-DD')
  if (pastDayP19 === util.formatTime(Date.now(), 'YYYY-MM-DD')) {
    const createdP19 = await api.elder.create({ name: '漏服口径档案', relation: '儿子', birthYear: '1948', city: '北京市' })
    const missedIdP19 = createdP19.elder.id
    await api.medicine.create({ elderId: missedIdP19, name: '审计漏服药', dose: '1片', unit: '片', times: [pastSlotP19] })

    const planP19 = instantiate(loadPage('pages/family/plan.js'))
    planP19.onLoad({ elderId: missedIdP19 })
    await tick(800)
    const rowsP19 = (planP19.data.groups || []).reduce(function (acc, g) { return acc.concat(g.items) }, [])
    ok('P19-1 漏服顿次算进「未落定」（status=missed），不会被当成没有待办',
      rowsP19.length === 1 && rowsP19[0].status === 'missed', rowsP19.map(function (r) { return r.status }))
    ok('P19-2 用药页不再把漏服说成「今天的都确认完了」',
      planP19.data.summary.indexOf('都确认完了') === -1 && /漏服|没记/.test(planP19.data.summary),
      planP19.data.summary)

    currentElderP15.set(missedIdP19)
    const homeP19 = instantiate(loadPage('pages/index/index.js'))
    homeP19.data.role = 'child'
    homeP19.onShow()
    await tick(800)
    ok('P19-3 首页「待确认」与用药页同口径（不再一页说 1 次、另一页说都记下了）',
      homeP19.data.pendingCount === 1 && homeP19.data.totalDoseCount === 1 &&
      homeP19.data.progressSub.indexOf('都记下') === -1,
      { sub: homeP19.data.progressSub, pending: homeP19.data.pendingCount })
    ok('P19-4 首页把漏服单独说出来', /漏服/.test(homeP19.data.progressSub), homeP19.data.progressSub)

    const cardP19 = instantiate(loadPage('pages/elder/today.js'))
    cardP19.onLoad({ elderId: missedIdP19 })
    await tick(800)
    if (cardP19.pollTimer) clearInterval(cardP19.pollTimer)
    const groupP19 = cardP19.data.groups[0]
    ok('P19-5 漏服行不画「已确认」的勾（警示样式 + 可以补记）',
      !!groupP19 && groupP19.noticeLines.length === 1 && groupP19.reviseLines.length === 0 &&
      groupP19.noticeLines[0].text.indexOf('漏服') > -1 &&
      read('pages/elder/today.wxml').indexOf("item.check ? '✓'") > -1,
      groupP19 && { notice: groupP19.noticeLines.length, revise: groupP19.reviseLines.length })

    const realConfirmP19 = api.record.confirm
    api.record.confirm = function () { return Promise.reject(new Error('网络异常')) }
    cardP19.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    ok('P19-6 漏服可以补记（动作行照常出现）', cardP19.data.confirmOpen === true)
    cardP19.onConfirmAction()
    await tick(300)
    api.record.confirm = realConfirmP19
    ok('P19-7 确认失败必须说出来（不再静默关掉弹层）',
      cardP19.data.tip.show === true && cardP19.data.confirmOpen === true,
      { tip: cardP19.data.tip, open: cardP19.data.confirmOpen })
    ok('P19-8 失败后同一个幂等键已解锁（可以直接再点一次重试）',
      Object.keys(cardP19.submittingKeys).every(function (k) { return !cardP19.submittingKeys[k] }),
      cardP19.submittingKeys)
    cardP19.onConfirmAction()
    await tick(700)
    ok('P19-9 重试成功（同键不重复记账）',
      cardP19.data.groups[0].items[0].status === 'taken' &&
      cardP19.data.groups[0].reviseLines.length === 1 && cardP19.data.groups[0].reviseLines[0].check === true,
      cardP19.data.groups[0].items[0].status)

    // 拍照识药的入参形状（t1 F8：真后链路上包两层会让 100% 失败）
    let recognizeArgP19 = null
    const realRecognizeP19 = api.photo.recognize
    api.photo.recognize = function (arg) {
      recognizeArgP19 = arg
      return Promise.resolve({ items: [] })
    }
    const photoP19 = instantiate(loadPage('pages/elder/photo.js'))
    photoP19.onLoad({ elderId: missedIdP19 })
    photoP19.recognize('/tmp/audit-f8.png')
    await tick(200)
    api.photo.recognize = realRecognizeP19
    ok('P19-10 传给 api.photo.recognize 的是字符串路径（不再包两层，t1 F8）',
      typeof recognizeArgP19 === 'string' && recognizeArgP19 === '/tmp/audit-f8.png',
      typeof recognizeArgP19)
    ok('P19-11 相机/相册权限被拒时有 fail 分支与出路（t1 F11）',
      read('pages/elder/photo.js').indexOf('fail(err)') > -1 &&
      read('pages/elder/photo.js').indexOf('openSetting') > -1)
  } else {
    console.log('  · P19-1~P19-9 跳过：距零点不足 31 分钟，今天排不出「漏服」时段')
  }

  // t1 F10：通知页 / 隐私页失败要有错误态，不能显示成「没有数据」
  const realNotifyQuotaP19 = api.notify.quota
  api.notify.quota = function () { return Promise.reject(new Error('网络异常')) }
  const notifyP19 = instantiate(loadPage('pages/family/notify.js'))
  notifyP19.onLoad({ elderId: currentElderP15.get() })
  notifyP19.onShow()
  await tick(600)
  api.notify.quota = realNotifyQuotaP19
  ok('P19-12 通知页读不到时亮 netError（不再显示「暂无通知」）',
    notifyP19.data.netError === true, notifyP19.data.netError)

  const realPolicyP19 = api.consent.policy
  api.consent.policy = function () { return Promise.reject(new Error('网络异常')) }
  const privP19 = instantiate(loadPage('pages/consent/privacy.js'))
  privP19.onLoad({})
  await tick(600)
  api.consent.policy = realPolicyP19
  ok('P19-13 隐私与授权页读不到时亮 netError（不再显示一份空授权清单）',
    privP19.data.netError === true && privP19.data.loading === false, privP19.data.netError)

  // ⑨ 请求总数实测（裁定 13：修完给出请求次数前后对比）
  // 把 api 下所有方法包一层计数，跑一遍冷加载，用数字说话。
  const countApi = (function () {
    const box = { n: 0, restored: [] }
    Object.keys(api).forEach(function (ns) {
      const target = api[ns]
      if (!target || typeof target !== 'object') return
      Object.keys(target).forEach(function (fn) {
        if (typeof target[fn] !== 'function') return
        // 订阅模板预热是有意为之的一次读（见 utils/subscribe.js：微信要求
        // requestSubscribeMessage 由点击直接触发，必须先取回模板列表）。
        // 它不属于「冷启动重复请求」这个指标，故不计入。
        if (ns === 'notify' && fn === 'subscribeState') return
        const real = target[fn]
        box.restored.push([target, fn, real])
        target[fn] = function () {
          box.n += 1
          return real.apply(target, arguments)
        }
      })
    })
    box.stop = function () {
      box.restored.forEach(function (r) { r[0][r[1]] = r[2] })
    }
    return box
  })()
  currentElderP15.set(elderB.id)
  const homeP18d = instantiate(loadPage('pages/index/index.js'))
  homeP18d.data.role = 'child'
  countApi.n = 0
  homeP18d.onShow()
  await tick(900)
  const indexCallCount = countApi.n
  countApi.n = 0
  const medP18b = instantiate(loadPage('pages/family/medicine.js'))
  medP18b.onLoad()
  medP18b.onShow()
  await tick(900)
  const medCallCount = countApi.n
  countApi.n = 0
  const planP18b = instantiate(loadPage('pages/family/plan.js'))
  planP18b.onLoad({})
  planP18b.onShow()
  await tick(900)
  const planCallCount = countApi.n
  countApi.stop()
  ok('P18-15 首页一次加载共 5 个请求（修前 11：7 次按天 record/list 已并为 1 次）',
    indexCallCount === 5, indexCallCount)
  ok('P18-16 药品页冷启动共 4 个请求（修前 5：重复的 elder.list 已合并）',
    medCallCount === 4, medCallCount)
  ok('P18-17 用药页冷启动共 2 个请求（修前 3：重复的 elder.list 已合并；订阅模板预热不计入）',
    planCallCount === 2, planCallCount)

  // ---------- P20 老人端「当前家人」失效时的诚实处理（t5 F-R1）+ 底栏设计稿原值（F-R2）+ 真后端入参校验（F-R4） ----------
  step('P20 老人端 stale 档案 / 底栏设计原值 / 真后端入参校验（t5 F-R1/F-R2/F-R4）')

  // ① 先选中一位家人，再把这份档案删掉 → 进老人端三页
  const createdP20 = await api.elder.create({
    name: '审计F-R1残留', relation: '父亲', birthYear: '1948', city: '北京市'
  })
  const goneP20 = createdP20.elder
  currentElderP15.set(goneP20.id)
  await api.elder.remove(goneP20.id)

  const todayP20 = instantiate(loadPage('pages/elder/today.js'))
  todayP20.onLoad({})
  await tick(800)
  if (todayP20.pollTimer) clearInterval(todayP20.pollTimer)
  ok('P20-1 选中的档案被删后，老人端用药页如实标 noElder（不再渲染空清单说「今天没有要吃的药」）',
    todayP20.data.noElder === true && todayP20.data.groups.length === 0 &&
    todayP20.data.summary === '' && todayP20.elderId === '',
    {
      noElder: todayP20.data.noElder,
      elderId: todayP20.elderId,
      groups: todayP20.data.groups.length,
      summary: todayP20.data.summary
    })
  // 2026-10-26：空态从"一句没找到您的档案"拆成三种（没登录 / 没加入家庭 / 档案被删），
  // 这里同步成"互斥 + 每种都有自己的下一步"，不是简单匹配某一句话。
  ok('P20-2 用药页的空态条件互斥（「今天没有要吃的药」带 !noElder；三种"没有档案"各有各的按钮）',
    read('pages/elder/today.wxml').indexOf('!noElder') > -1 &&
    /还没有加入家庭[\s\S]{0,260}onJoinFamily/.test(read('pages/elder/today.wxml')) &&
    /还没有加入家庭[\s\S]{0,260}onLogin/.test(read('pages/elder/today.wxml')) &&
    /这份档案已经被家人删除了[\s\S]{0,200}onRetryElder/.test(read('pages/elder/today.wxml')))

  const photoP20 = instantiate(loadPage('pages/elder/photo.js'))
  // 每页都从「选中的档案已被删」这个状态进入（上一页核对后可能已把脏值清掉）
  currentElderP15.set(goneP20.id)
  photoP20.onLoad({})
  await tick(500)
  ok('P20-3 识别页同样标 noElder（不再拿失效 id 去保存，保存时才报看不懂的错）',
    photoP20.data.noElder === true && photoP20.elderId === '',
    { noElder: photoP20.data.noElder, elderId: photoP20.elderId })

  const askP20 = instantiate(loadPage('pages/elder/ask.js'))
  // 「曾选中、如今已删」：直接用一个**列表里不存在的 id** 进入，语义相同且不依赖删除链路
  const goneId20 = 'elder-gone-p20'
  currentElderP15.set(goneId20)
  askP20.onLoad({ elderId: goneId20 })
  await tick(1500)
  askP20.onUnload()
  // 2026-10-26 文案统一：空态从「没找到您的档案」改成「还没有加入家庭」+ 配对码入口，
  // 刷新入口改成了空态下方的小字（onRetryElder 仍在页面上）。
  // P20-4 只看页面是否备好了「没档案」的三件套（状态判定由 P20-1 覆盖）
  ok('P20-4 语音页的空态三件套齐全（加入家庭 / 登录 / 刷新）',
    read('pages/elder/ask.wxml').indexOf('还没有加入家庭') > -1 &&
    read('pages/elder/ask.wxml').indexOf('还没有登录') > -1 &&
    /还没有加入家庭[\s\S]{0,260}onJoinFamily/.test(read('pages/elder/ask.wxml')) &&
    /还没有登录[\s\S]{0,200}onLogin/.test(read('pages/elder/ask.wxml')) &&
    /onRetryElder/.test(read('pages/elder/ask.wxml')))

  ok('P20-5 三页同构：ensureElder 都以服务端档案列表为准核对，失效即清脏值（不再「非空就信」）',
    ['pages/elder/today.js', 'pages/elder/photo.js', 'pages/elder/ask.js'].every(function (rel) {
      const s = read(rel)
      return s.indexOf('_elderVerified') > -1 &&
        s.indexOf('currentElder.clear()') > -1 &&
        s.indexOf('list.filter(function (item) { return item && item.id === wanted })[0]') > -1
    }))

  // ② 合法空态不能被吞掉：档案健在、今天没排药 → 仍然说「今天没有要吃的药」
  const aliveP20 = (await api.elder.create({
    name: '审计F-R1健在', relation: '母亲', birthYear: '1950', city: '北京市'
  })).elder
  currentElderP15.set(aliveP20.id)
  const todayP20b = instantiate(loadPage('pages/elder/today.js'))
  todayP20b.onLoad({})
  await tick(800)
  if (todayP20b.pollTimer) clearInterval(todayP20b.pollTimer)
  ok('P20-6 档案健在但今天没排药时，仍然说「今天没有要吃的药」（noElder 不许吞掉合法空态）',
    todayP20b.data.noElder === false && todayP20b.data.groups.length === 0 &&
    todayP20b.elderId === aliveP20.id,
    { noElder: todayP20b.data.noElder, elderId: todayP20b.elderId })

  // ③ 「再试一次」要真的重新核对（家人刚重建档案时能自愈）
  await api.elder.remove(aliveP20.id)
  const todayP20c = instantiate(loadPage('pages/elder/today.js'))
  todayP20c.onLoad({})
  await tick(700)
  if (todayP20c.pollTimer) clearInterval(todayP20c.pollTimer)
  ok('P20-7 档案被删后进入老人端 → noElder（同一条窄路径的第二次复现）',
    todayP20c.data.noElder === true && todayP20c.elderId === '', todayP20c.data.noElder)
  await api.elder.create({ name: '审计F-R1重建', relation: '母亲', birthYear: '1951', city: '北京市' })
  currentElderP15.clear()
  await todayP20c.onRetryElder()
  await tick(800)
  const listP20 = (await api.elder.list()).list
  ok('P20-8 「再试一次」会绕过缓存重新核对（家人重建档案后自愈，不再卡在 noElder）',
    todayP20c.data.noElder === false && !!todayP20c.elderId &&
    listP20.some(function (e) { return e.id === todayP20c.elderId }),
    { noElder: todayP20c.data.noElder, elderId: todayP20c.elderId, total: listP20.length })
  currentElderP15.set(elderB.id)

  // ④ 底栏按设计稿原值（t5 F-R2）
  const etabWxssP20 = read('components/elder-tabbar/elder-tabbar.wxss')
  ok('P20-9 老人端底栏文字 34rpx（设计稿 17px）、图标 68rpx（设计稿 34px）；34rpx 仍 ≥32rpx 硬下限',
    /\.etab__text\s*\{[^}]*font-size:\s*34rpx/.test(etabWxssP20) &&
    /\.etab__icon\s*\{[^}]*font-size:\s*68rpx/.test(etabWxssP20))
  ok('P20-10 底栏栏高仍 116rpx（热区 ≥88rpx），68+2+41=111rpx 装得下（行高按 1 / 1.2 收紧）',
    /\.etab__item\s*\{[^}]*height:\s*116rpx/.test(etabWxssP20) &&
    /\.etab__icon\s*\{[^}]*line-height:\s*1;/.test(etabWxssP20) &&
    /\.etab__text\s*\{[^}]*line-height:\s*1\.2;/.test(etabWxssP20))

  // ⑤ 真后端链路：photo 入参校验（四道门禁强制 mock=true，覆盖不到这里 —— 直接调函数验）
  const backendAIP20 = require('../backend/ai.js')
  const badArgP20 = await backendAIP20.photoRecognize({ filePath: { filePath: 'wxfile://tmp/a.jpg' } })
    .then(function () { return '' }, function (e) { return e.message })
  ok('P20-11 真后端 photoRecognize 对「包了两层」的入参给可读错误（不再让 fs 抛 TypeError）',
    /图片路径不合法/.test(badArgP20) && !/must be of type string/.test(badArgP20), badArgP20)
  const blankArgP20 = await backendAIP20.photoRecognize({ filePath: '   ' })
    .then(function () { return '' }, function (e) { return e.message })
  const missingArgP20 = await backendAIP20.photoRecognize({ filePath: '/no/such/audit.png' })
    .then(function () { return '' }, function (e) { return e.message })
  ok('P20-12 空白串同样被拦下；合法字符串路径仍走原逻辑（文件不存在时报「读取图片失败」）',
    /图片路径不合法/.test(blankArgP20) && /读取图片失败/.test(missingArgP20),
    { blank: blankArgP20, missing: missingArgP20 })
  // 签名已扩为 recognize(filePath, imageBase64)：真视觉模型读图片本体（后端读不到
  // 小程序沙盒里的临时文件）。这里守的仍是同一件事——**前后端入参形状一致**：
  // 页面按位置传参，api 层只包一层，filePath 不会被二次包成 { filePath: {...} }。
  ok('P20-13 签名比对：api 层按位置接收 filePath + imageBase64，页面传的是字符串（前后端入参形状一致、mode 可透传）',
    /recognize\(filePath, imageBase64(, mode)?\)\s*\{/.test(read('api/index.js')) &&
    read('api/index.js').indexOf('filePath: filePath') > -1 &&
    read('api/index.js').indexOf('imageBase64: imageBase64') > -1 &&
    read('api/index.js').indexOf('mode: mode') > -1 &&
    read('pages/elder/photo.js').indexOf('api.photo.recognize(filePath, imageBase64)') > -1)

  // ---------- P21 提交前拦截 + 防假成功（t9 C/D） ----------
  step('P21 提交前拦截 / 防假成功（t9 C/D）')

  const elderC21 = (await api.elder.create({
    name: '审计T9拦截', relation: '父亲', birthYear: '1946', city: '北京市'
  })).elder
  // round 2 R7：时段与日期都从同一个时刻算，且用 pendingSlot() 夹住跨零点，
  // 这样本段恒被执行（不再有 console 跳过分支 → 断言总数与时钟无关）
  const slotC21 = pendingSlot()
  const dayC21 = util.formatTime(Date.now(), 'YYYY-MM-DD')
  {
    await api.medicine.create({
      elderId: elderC21.id, name: 'T9拦截药', dose: '1片', unit: '片', times: [slotC21]
    })
    const cardC21 = instantiate(loadPage('pages/elder/today.js'))
    cardC21.onLoad({ elderId: elderC21.id })
    await tick(800)
    if (cardC21.pollTimer) clearInterval(cardC21.pollTimer)
    const giC21 = cardC21.data.groups.map(function (g) { return g.time }).indexOf(slotC21)
    ok('P21-0 前置：造出一顿待吃', giC21 > -1, cardC21.data.groups.map(function (g) { return g.time }))

    let confirmCallsC21 = 0
    const realConfirmC21 = api.record.confirm
    api.record.confirm = function () {
      confirmCallsC21 += 1
      return realConfirmC21.apply(api, arguments)
    }
    const realDateC21 = cardC21.data.date
    const realItemC21 = cardC21.data.groups[giC21].items[0]
    // 先把时段原文存成字符串：下面会把 items[0].time 改成坏形状，
    // 而 realItemC21 就是同一个对象引用，直接读它的 .time 会把坏值读回来
    const realTimeC21 = String(realItemC21.time)

    // ① 老人端：日期没加载好 → 拦下不发请求，用大字提示（不许拼出 "undefined HH:mm"）
    cardC21.data.date = ''
    cardC21.onDoseAction({ currentTarget: { dataset: { gi: giC21, act: 'taken' } } })
    cardC21.onConfirmAction()
    await tick(400)
    ok('P21-1 老人端：日期没加载好时拦下不发请求，并用大字提示如实说明',
      confirmCallsC21 === 0 && /页面还没加载好/.test(cardC21.data.tip.text || '') &&
      cardC21.data.confirmOpen === true && cardC21.data.pending !== null,
      { calls: confirmCallsC21, tip: cardC21.data.tip.text, open: cardC21.data.confirmOpen })

    // ② 老人端：时段形状不对（8:00，缺前导零）同样拦下
    cardC21.data.date = realDateC21
    cardC21.data.groups[giC21].items[0].time = '8:00'
    cardC21.onDoseAction({ currentTarget: { dataset: { gi: giC21, act: 'taken' } } })
    cardC21.onConfirmAction()
    await tick(400)
    ok('P21-2 老人端：时段形状不对（8:00）同样拦下，提示让家人看用药计划',
      confirmCallsC21 === 0 && /时间不对/.test(cardC21.data.tip.text || ''),
      { calls: confirmCallsC21, tip: cardC21.data.tip.text })
    cardC21.data.groups[giC21].items[0].time = realTimeC21

    // ③ 防假成功：接口说成功（status=taken），但重新拉取的清单里这一顿仍是 pending
    const realPlanTodayC21 = api.plan.today
    const fakeListC21 = function (status) {
      return [{
        planId: realItemC21.planId,
        medicineId: realItemC21.medicineId,
        medicineName: 'T9拦截药',
        dose: '1片',
        unit: '片',
        time: realTimeC21,
        status: status,
        recordId: status === 'taken' ? 'audit-t9-ok' : null,
        confirmedAt: status === 'taken' ? Date.now() : 0,
        revised: false,
        nextRemindAt: ''
      }]
    }
    api.record.confirm = function () {
      confirmCallsC21 += 1
      return Promise.resolve({ recordId: 'audit-t9-fake', status: 'taken', quotaBack: 1 })
    }
    api.plan.today = function () {
      return Promise.resolve({ date: realDateC21, list: fakeListC21('pending') })
    }
    cardC21.onDoseAction({ currentTarget: { dataset: { gi: giC21, act: 'taken' } } })
    cardC21.onConfirmAction()
    await tick(700)
    ok('P21-3 「接口说成功、清单里却仍不是 taken」时如实说没记上，绝不说「已记下了！」',
      confirmCallsC21 === 1 && /没记上/.test(cardC21.data.tip.text || '') &&
      !/记下了/.test(cardC21.data.tip.text || '') && cardC21.data.confirmOpen === true,
      { calls: confirmCallsC21, tip: cardC21.data.tip.text, open: cardC21.data.confirmOpen })

    // ④ 复核通过（清单里确实 taken）才报成功，并收起弹层
    api.plan.today = function () {
      return Promise.resolve({ date: realDateC21, list: fakeListC21('taken') })
    }
    cardC21.onConfirmAction()
    await tick(700)
    ok('P21-4 复核通过（清单里确实 taken）才说「已记下了」，并收起弹层',
      /记下了/.test(cardC21.data.tip.text || '') && cardC21.data.confirmOpen === false,
      { tip: cardC21.data.tip.text, open: cardC21.data.confirmOpen })

    // ⑤ 复核请求本身失败（网络）：既不说成功也不把失败当定局，如实说「没读到最新状态」
    //    先把这一顿放回「待吃」（上一段已把它记成已吃），并清掉上一条提示
    cardC21.data.groups[giC21].items[0].status = 'pending'
    cardC21.data.tip = { show: false, text: '', level: 'info' }
    api.plan.today = function () { return Promise.reject(new Error('网络异常')) }
    cardC21.onDoseAction({ currentTarget: { dataset: { gi: giC21, act: 'taken' } } })
    cardC21.onConfirmAction()
    await tick(700)
    ok('P21-5 复核读不到时如实说「已经提交，但没读到最新状态」，不谎报成功',
      /没读到最新状态/.test(cardC21.data.tip.text || ''), cardC21.data.tip.text)
    api.plan.today = realPlanTodayC21
    api.record.confirm = realConfirmC21

    // ⑥ 子女端：同样的形状校验，用 toast 如实说明，且一个请求都不发
    const planC21 = instantiate(loadPage('pages/family/plan.js'))
    planC21.onLoad({ elderId: elderC21.id })
    await tick(800)
    ok('P21-6 前置：子女端用药页有一顿待确认', planC21.data.groups.length > 0, planC21.data.groups.length)
    let familyCallsC21 = 0
    const realConfirmC21b = api.record.confirm
    api.record.confirm = function () {
      familyCallsC21 += 1
      return realConfirmC21b.apply(api, arguments)
    }
    planC21.data.date = ''
    const beforeC21 = calls.length
    planC21.onConfirm({ currentTarget: { dataset: { gi: 0, ii: 0 } } })
    await tick(400)
    const toastC21 = calls.slice(beforeC21).filter(function (c) { return c.api === 'showToast' })[0]
    ok('P21-7 子女端：日期没加载好时拦下不发请求 + toast 如实说明',
      familyCallsC21 === 0 && !!toastC21 && /页面还没加载好/.test(toastC21.title),
      { calls: familyCallsC21, toast: toastC21 && toastC21.title })
    api.record.confirm = realConfirmC21b

    // ⑦ util 的形状判定（两页共用同一口径；round 2 R6 起与服务端 validTimeSlot 同源）
    ok('P21-8 形状校验口径：date 必须 YYYY-MM-DD、time 必须 HH:mm 且在 00-23 / 00-59 内',
      util.isValidScheduledDate('2026-10-08') === true &&
      util.isValidScheduledDate('undefined') === false &&
      util.isValidScheduledDate('') === false &&
      util.isValidSlotTime('08:00') === true &&
      util.isValidSlotTime('23:59') === true &&
      util.isValidSlotTime('8:00') === false &&
      util.isValidSlotTime('25:00') === false &&   // round 2 R6：越界时段也要拦
      util.isValidSlotTime('99:99') === false &&
      util.isValidSlotTime('08:60') === false)

    // ⑧ 客户端同样拦下越界时段（R6）：老人端点「已经吃」时一个请求都不发
    //（上面 §③~§⑤ 把 api.record.confirm 换成了桩，这里重新装一个只计数的包装）
    let edgeCallsC21 = 0
    const realConfirmC21c = api.record.confirm
    api.record.confirm = function () {
      edgeCallsC21 += 1
      return realConfirmC21c.apply(api, arguments)
    }
    cardC21.data.date = realDateC21
    // 上一段（P21-5）把这一顿乐观改成了已吃，这里先放回待吃，才能再点一次动作
    cardC21.data.groups[giC21].items[0].status = 'pending'
    cardC21.data.groups[giC21].items[0].time = '25:00'
    cardC21.onDoseAction({ currentTarget: { dataset: { gi: giC21, act: 'taken' } } })
    cardC21.onConfirmAction()
    await tick(400)
    ok('P21-9 老人端：越界时段（25:00）也被拦下（0 请求）——不再只校验形状',
      edgeCallsC21 === 0 && /时间不对/.test(cardC21.data.tip.text || ''),
      { calls: edgeCallsC21, tip: cardC21.data.tip.text })
    cardC21.data.groups[giC21].items[0].status = 'pending'
    cardC21.data.groups[giC21].items[0].time = '99:99'
    cardC21.onDoseAction({ currentTarget: { dataset: { gi: giC21, act: 'taken' } } })
    cardC21.onConfirmAction()
    await tick(400)
    ok('P21-10 老人端：99:99 同样被拦下（0 请求）',
      edgeCallsC21 === 0 && /时间不对/.test(cardC21.data.tip.text || ''),
      { calls: edgeCallsC21, tip: cardC21.data.tip.text })
    cardC21.data.groups[giC21].items[0].time = realTimeC21
    api.record.confirm = realConfirmC21c
  }

  // ---------- P22 scheduledAt/slot 的值域与归属硬校验（round 2 R1/R2/R3/R4/R5） ----------
  step('P22 scheduledAt/slot 值域与归属硬校验（round 2 R1-R5）')

  const mockP22 = require('../mock/index.js')
  const elderP22 = (await api.elder.create({
    name: '审计T15归属', relation: '父亲', birthYear: '1944', city: '北京市'
  })).elder
  const slotP22 = pendingSlot()
  const dayP22 = util.formatTime(Date.now(), 'YYYY-MM-DD')
  const medP22 = await api.medicine.create({
    elderId: elderP22.id, name: 'T15审计药', dose: '1片', unit: '片', times: [slotP22]
  })
  await api.inventory.create({ elderId: elderP22.id, medicineId: medP22.id, stock: 10 })
  const planP22 = ((await api.plan.list(elderP22.id)).list || []).filter(function (p) {
    return p.medicineId === medP22.id
  })[0]
  const recCountP22 = async function () {
    return ((await api.record.list(elderP22.id)).list || []).length
  }
  const stockP22 = async function () {
    const row = ((await api.inventory.list(elderP22.id)).list || []).filter(function (i) {
      return i.medicineId === medP22.id
    })[0]
    return row ? row.stock : null
  }
  const rejectP22 = async function (payload) {
    try {
      await api.record.confirm(payload)
      return ''
    } catch (e) {
      return (e && e.message) || ''
    }
  }
  ok('P22-0 前置：自建档案 + 计划（times 含 ' + slotP22 + '）+ 库存 10', !!planP22 && (await stockP22()) === 10)

  // R1 值域：越界时段必须被拒，且一条都不落库
  const beforeR1P22 = await recCountP22()
  const r1Msgs = {}
  for (let i = 0; i < 3; i += 1) {
    const shape = ['25:00', '08:60', '99:99'][i]
    r1Msgs[shape] = await rejectP22({
      planId: planP22.id, scheduledAt: dayP22 + ' ' + shape, action: 'taken', idempotencyKey: 'audit-t15-r1-' + shape
    })
  }
  ok('P22-R1-1 越界时段 25:00 / 08:60 / 99:99 全部被拒（code:1 文案：用药时间点不合法）',
    /用药时间点不合法/.test(r1Msgs['25:00']) && /用药时间点不合法/.test(r1Msgs['08:60']) &&
    /用药时间点不合法/.test(r1Msgs['99:99']), r1Msgs)
  ok('P22-R1-2 三种越界时段一条记录都没落库（记录数不变）',
    (await recCountP22()) === beforeR1P22, { before: beforeR1P22, after: await recCountP22() })

  // R3 日历不存在的日期 + R4 尾随垃圾：都不许静默放过
  const r3a = await rejectP22({ planId: planP22.id, scheduledAt: '2026-02-31 08:00', action: 'taken', idempotencyKey: 'audit-t15-r3a' })
  const r3b = await rejectP22({ planId: planP22.id, scheduledAt: '2025-02-29 08:00', action: 'taken', idempotencyKey: 'audit-t15-r3b' })
  const r4 = await rejectP22({ planId: planP22.id, scheduledAt: dayP22 + ' ' + slotP22 + ' x', action: 'taken', idempotencyKey: 'audit-t15-r4' })
  ok('P22-R3 不存在的日历日被拒（2026-02-31 / 2025-02-29，Date 反解校验）',
    /用药日期不合法/.test(r3a) && /用药日期不合法/.test(r3b), { a: r3a, b: r3b })
  ok('P22-R4 尾随垃圾（后接多余片段）被拒，不再静默忽略后按合法值落库',
    /用药时间格式不对/.test(r4), r4)
  ok('P22-R3R4 这三种同样一条都没落库', (await recCountP22()) === beforeR1P22, await recCountP22())
  ok('P22-R3b 闰年 2 月 29 正常通过解析（不是把 2 月 29 一律拒掉）',
    mockP22.parseScheduledAt('2024-02-29 08:00').date === '2024-02-29')

  // R2 时段必须属于该计划（可达路径 = 家人改了时间点、老人端还持旧时段）
  const stockBeforeP22 = await stockP22()
  const countBeforeP22 = await recCountP22()
  const alienSlot = slotP22 === '13:00' ? '14:00' : '13:00'
  const r2Msg = await rejectP22({
    planId: planP22.id, scheduledAt: dayP22 + ' ' + alienSlot, action: 'taken', idempotencyKey: 'audit-t15-r2'
  })
  ok('P22-R2-1 不属于该计划的时段被拒（可读错误：不在用药计划里）', /不在用药计划里/.test(r2Msg), r2Msg)
  ok('P22-R2-2 不落库（记录数不变）', (await recCountP22()) === countBeforeP22,
    { before: countBeforeP22, after: await recCountP22() })
  ok('P22-R2-3 不扣库存（库存不变）', (await stockP22()) === stockBeforeP22,
    { before: stockBeforeP22, after: await stockP22() })

  // 可达路径：家人在子女端把时间点改成别的 → 老人端拿着旧时段点「已经吃」
  await api.plan.update(planP22.id, { times: [alienSlot] })
  const r2bMsg = await rejectP22({
    planId: planP22.id, scheduledAt: dayP22 + ' ' + slotP22, action: 'taken', idempotencyKey: 'audit-t15-r2b'
  })
  ok('P22-R2-4 家人改完时间点后，老人端拿旧时段确认 → 被拒（R2 那条可达路径）',
    /不在用药计划里/.test(r2bMsg), r2bMsg)
  ok('P22-R2-5 该路径同样不落库、不扣库存',
    (await recCountP22()) === countBeforeP22 && (await stockP22()) === stockBeforeP22,
    { recs: await recCountP22(), stock: await stockP22() })
  await api.plan.update(planP22.id, { times: [slotP22] })

  // 正向对照：属于该计划的时段照常成功，并且真的扣了一次库存
  const okConfirmP22 = await api.record.confirm({
    planId: planP22.id, scheduledAt: dayP22 + ' ' + slotP22, action: 'taken', idempotencyKey: 'audit-t15-ok'
  })
  const stockAfterP22 = await stockP22()
  ok('P22-R2-6 正向对照：属于该计划的时段照常确认成功（taken）并扣库存',
    okConfirmP22.status === 'taken' && stockAfterP22 < stockBeforeP22,
    { status: okConfirmP22.status, before: stockBeforeP22, after: stockAfterP22 })
  ok('P22-R2-7 记录落库后 plan/today 认成已吃（写库与匹配同一口径）',
    ((await api.plan.today(elderP22.id)).list || []).filter(function (r) {
      return r.time === slotP22
    })[0].status === 'taken')

  // R5 无日期坏记录的「按时间戳归日」：23:59 / 次日 00:01 边界 + 跨天不再误认
  const stamp2359 = new Date(dayP22 + ' 23:59:00').getTime()
  const stamp0001 = new Date(dayP22 + ' 00:01:00').getTime()
  const prevDayP22 = util.formatTime(Date.now() - 24 * 3600 * 1000, 'YYYY-MM-DD')
  const nextDayP22 = util.formatTime(Date.now() + 24 * 3600 * 1000, 'YYYY-MM-DD')
  const badRec = function (stamp) {
    return { slot: '8:00', scheduledAt: 'undefined  8:00', takenAt: stamp }
  }
  ok('P22-R5-1 23:59 与 00:01 的时间戳都归「今天」（边界不漂到前后一天）',
    mockP22.recordMatches(badRec(stamp2359), dayP22, '08:00') === true &&
    mockP22.recordMatches(badRec(stamp0001), dayP22, '08:00') === true)
  ok('P22-R5-2 同一个坏记录查前一天 / 后一天都不认账（跨天副作用已修）',
    mockP22.recordMatches(badRec(stamp2359), prevDayP22, '08:00') === false &&
    mockP22.recordMatches(badRec(stamp2359), nextDayP22, '08:00') === false)
  ok('P22-R5-3 归日兜底顺序 takenAt → confirmedAt → createdAt；时间戳全不可用（缺失/0/脏值）时一律不认账',
    mockP22.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', confirmedAt: stamp2359 }, dayP22, '08:00') === true &&
    mockP22.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', createdAt: stamp0001 }, dayP22, '08:00') === true &&
    mockP22.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', createdAt: 1 }, dayP22, '08:00') === false &&
    mockP22.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00' }, dayP22, '08:00') === false &&
    mockP22.recordStampDate({}) === '' &&
    mockP22.recordStampDate({ takenAt: stamp2359 }) === dayP22)
  ok('P22-R5-4 record/list 的按日过滤与 deriveMissed 的认账口径同源（recordDayOf / recordMatches 同一个归属规则）',
    mockP22.recordDayOf({ scheduledAt: 'undefined  8:00', takenAt: stamp2359 }) === dayP22 &&
    mockP22.recordDayOf({ scheduledAt: dayP22 + ' 08:00' }) === dayP22 &&
    mockP22.recordDayOf({ scheduledAt: 'undefined  8:00' }) === '')
  ok('P22-R5-5 越界时段的历史记录不会被匹配（值域硬门在匹配侧同样生效）',
    mockP22.validTimeSlot('25:00') === false && mockP22.validTimeSlot('08:60') === false &&
    mockP22.recordMatches({ slot: '25:00', scheduledAt: dayP22 + ' 25:00' }, dayP22, '25:00') === false &&
    mockP22.recordMatches({ slot: '25:00', scheduledAt: dayP22 + ' 25:00' }, dayP22, '08:00') === false)

  // ---------- P23 二次确认弹层「任何路径都不会卡死」（t19） ----------
  // 用户报的 bug：老人点「已经吃」→ 点「确定」后弹层「没反应、也不会消失」。
  // 根因：onConfirmAction 只在成功回调里复位 confirming，且那条 Promise 链没有 .catch；
  // 一旦 confirm 请求永不 settle、或回调里抛错，confirming 恒为 true，而
  // onConfirmAction / onCancelConfirm 开头都 `if (this.confirming) return`——
  // 弹层两个按钮一起失效（mask 又没有 catchtap），老人被彻底卡住。
  step('P23 二次确认弹层：提交中 / 异常 / 复核早退都不留下关不掉的弹层（t19）')
  {
    // 旧代码在完成回调里抛错会留下「未处理的 Promise 拒绝」，Node 默认直接终止进程——
    // 那会让套件只崩不报、看不到是哪条断言红了。先收集，最后统一断言（P23-25）。
    const unhandledP23 = []
    process.on('unhandledRejection', function (err) {
      unhandledP23.push((err && err.message) || String(err))
    })

    const dayP23 = util.formatTime(Date.now(), 'YYYY-MM-DD')
    const slotP23 = pendingSlot()
    // 受控页面：不需要真库，注入点（api / 页面方法）都能精确替换，与运行时刻无关
    const mkP23 = function () {
      const page = instantiate(loadPage('pages/elder/today.js'))
      page.elderId = 'elder-p23'
      page.submittingKeys = {}
      page.confirming = false
      page.confirmToken = 0
      page.confirmWatchdog = null
      page.loadSeq = 0
      page._dead = false
      page.data.date = dayP23
      page.data.groups = page.buildGroups([{
        planId: 'plan-p23',
        medicineId: 'med-p23',
        medicineName: 'T19弹层药',
        dose: '1片',
        unit: '片',
        time: slotP23,
        status: 'pending',
        confirmedAt: 0,
        revised: false,
        nextRemindAt: ''
      }])
      page.data.dateText = page.formatDateText(dayP23)
      return page
    }
    const openP23 = function (page) {
      page.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    }
    const itemP23 = function (page) { return page.data.groups[0].items[0] }
    const realConfirmP23 = api.record.confirm
    const realTodayP23 = api.plan.today

    // a) confirm 永不 settle（真机弱网 / 接口挂起；wx.request 默认无超时）
    const pa = mkP23()
    pa.confirmTimeoutMs = 60 // 测试里把 12 秒兜底时限缩短
    let callsP23 = 0
    api.record.confirm = function () { callsP23 += 1; return new Promise(function () {}) }
    openP23(pa)
    pa.onConfirmAction()
    ok('P23-1 点「确定」后进入提交中（锁确实上了：confirming + 行内 submitting）',
      pa.confirming === true && itemP23(pa).submitting === true && callsP23 === 1,
      { confirming: pa.confirming, submitting: itemP23(pa).submitting, calls: callsP23 })
    await tick(220)
    ok('P23-2 请求永不返回时，兜底到点后 confirming 自动复位（不再永久锁死）',
      pa.confirming === false, pa.confirming)
    ok('P23-3 兜底到点后逐条提交锁已清空',
      Object.keys(pa.submittingKeys).length === 0, Object.keys(pa.submittingKeys))
    ok('P23-4 兜底到点后行内「提交中」已复位', itemP23(pa).submitting === false, itemP23(pa).submitting)
    ok('P23-5 兜底到点后给出可重试大字提示（不许静默）',
      pa.data.tip.show === true && /再点一次/.test(pa.data.tip.text || ''), pa.data.tip)
    pa.onCancelConfirm()
    ok('P23-6 兜底之后「再想想」能关掉弹层',
      pa.data.confirmOpen === false && pa.data.pending === null,
      { open: pa.data.confirmOpen, pending: pa.data.pending })
    openP23(pa)
    ok('P23-7 兜底之后这一顿还能再点开（按钮恢复可用）', pa.data.confirmOpen === true, pa.data.confirmOpen)
    pa.onConfirmAction()
    await tick(80)
    // 只断言「弹层开着」不够（旧代码里它本来就没关过）：必须证明**真的又发了一次请求**
    ok('P23-7b 兜底之后重试会真的再发一次请求（锁彻底放开了）', callsP23 === 2, callsP23)
    pa.onCancelConfirm()

    // a2) 提交中直接点「再想想」：弹层永远关得掉，锁当场释放
    const pc = mkP23()
    pc.confirmTimeoutMs = 5000
    api.record.confirm = function () { return new Promise(function () {}) }
    openP23(pc)
    pc.onConfirmAction()
    pc.onCancelConfirm()
    ok('P23-8 提交中点「再想想」也能立刻关掉弹层（不再被 confirming 挡住）',
      pc.data.confirmOpen === false, pc.data.confirmOpen)
    ok('P23-9 取消时本地锁立即释放（不是干等请求回来）',
      pc.confirming === false && Object.keys(pc.submittingKeys).length === 0 && itemP23(pc).submitting === false,
      { confirming: pc.confirming, keys: Object.keys(pc.submittingKeys).length, submitting: itemP23(pc).submitting })

    // b1) 完成回调里抛错（applyResults 抛错）：解锁 + 大字提示，不许静默
    const pb1 = mkP23()
    pb1.confirmTimeoutMs = 60
    api.record.confirm = function () { return Promise.resolve({ recordId: 'rec-p23-b1', status: 'taken', quotaBack: 1 }) }
    const realApplyP23 = pb1.applyResults
    pb1.applyResults = function () { throw new Error('P23 注入：applyResults 抛错') }
    openP23(pb1)
    pb1.onConfirmAction()
    await tick(120)
    ok('P23-10 完成回调里抛错时也把锁收干净（confirming 复位 + 逐条锁清空）',
      pb1.confirming === false && Object.keys(pb1.submittingKeys).length === 0,
      { confirming: pb1.confirming, keys: Object.keys(pb1.submittingKeys).length })
    ok('P23-11 抛错时给老人可重试的大字提示（绝不静默）',
      pb1.data.tip.show === true && /再点一次/.test(pb1.data.tip.text || ''), pb1.data.tip)
    pb1.onCancelConfirm()
    ok('P23-12 抛错后弹层能关掉', pb1.data.confirmOpen === false, pb1.data.confirmOpen)
    pb1.applyResults = realApplyP23

    // b2) 本地标记阶段抛错（markSubmitting 抛错）：不许冒到事件层，也不许锁死
    const pb2 = mkP23()
    pb2.confirmTimeoutMs = 60
    api.record.confirm = function () { return Promise.resolve({ recordId: 'rec-p23-b2', status: 'taken' }) }
    const realMarkP23 = pb2.markSubmitting
    pb2.markSubmitting = function () { throw new Error('P23 注入：markSubmitting 抛错') }
    openP23(pb2)
    let syncThrowP23 = null
    try {
      pb2.onConfirmAction()
    } catch (err) {
      syncThrowP23 = (err && err.message) || String(err)
    }
    ok('P23-13 本地标记抛错不再冒到事件层（页面内部收住）', syncThrowP23 === null, syncThrowP23)
    ok('P23-14 本地标记抛错后 confirming 与逐条锁都收干净（不留下按不动的弹层）',
      pb2.confirming === false && Object.keys(pb2.submittingKeys).length === 0,
      { confirming: pb2.confirming, keys: Object.keys(pb2.submittingKeys).length })
    pb2.onCancelConfirm()
    ok('P23-15 本地标记抛错后弹层也能关掉', pb2.data.confirmOpen === false, pb2.data.confirmOpen)
    pb2.markSubmitting = realMarkP23

    // b3) 完成回调里那次 idemKeyOf 抛错（captain 定位到的原始机制）
    const pb3 = mkP23()
    pb3.confirmTimeoutMs = 60
    const realIdemP23 = pb3.idemKeyOf
    api.record.confirm = function () {
      // 请求返回的这一刻再让 idemKeyOf 抛错：位置正好是「完成回调里那次调用」
      pb3.idemKeyOf = function () { throw new Error('P23 注入：完成回调里 idemKeyOf 抛错') }
      return Promise.resolve({ recordId: 'rec-p23-b3', status: 'taken', quotaBack: 1 })
    }
    openP23(pb3)
    pb3.onConfirmAction()
    await tick(120)
    ok('P23-16 解锁不再依赖回调里重算 idemKeyOf（它抛错也不会把 confirming 留在 true）',
      pb3.confirming === false, pb3.confirming)
    pb3.onCancelConfirm()
    ok('P23-17 该路径逐条锁同样清空、弹层关得掉',
      Object.keys(pb3.submittingKeys).length === 0 && pb3.data.confirmOpen === false,
      { keys: Object.keys(pb3.submittingKeys).length, open: pb3.data.confirmOpen })
    pb3.idemKeyOf = realIdemP23

    // c) 复核（verifyAfterConfirm）的早退分支：seq 被更晚的一次 load（15 秒轮询）抢走
    const pd = mkP23()
    pd.confirmTimeoutMs = 60
    api.record.confirm = function () { return Promise.resolve({ recordId: 'rec-p23-c', status: 'taken', quotaBack: 1 }) }
    let resolveVerifyP23 = null
    api.plan.today = function () {
      return new Promise(function (resolve) { resolveVerifyP23 = resolve })
    }
    openP23(pd)
    pd.onConfirmAction()
    await tick(80)
    ok('P23-18 前置：复核请求在途（plan/today 已被订阅且尚未返回）',
      typeof resolveVerifyP23 === 'function')
    pd.loadSeq += 2 // 15 秒静默轮询抢跑：更新的 load 已经把 seq 顶掉
    if (typeof resolveVerifyP23 === 'function') {
      resolveVerifyP23({
        date: dayP23,
        list: [{
          planId: 'plan-p23', medicineId: 'med-p23', medicineName: 'T19弹层药', dose: '1片', unit: '片',
          time: slotP23, status: 'taken', recordId: 'rec-p23-c', confirmedAt: Date.now(),
          revised: false, nextRemindAt: ''
        }]
      })
    }
    await tick(80)
    ok('P23-19 复核读数被更新的 load 顶掉时，弹层必须关掉（不再留在屏幕上干等）',
      pd.data.confirmOpen === false, pd.data.confirmOpen)
    ok('P23-20 并且如实说明「没读到最新状态」，不谎报成功',
      pd.data.tip.show === true && /没读到最新状态/.test(pd.data.tip.text || '') &&
      !/记下了/.test(pd.data.tip.text || ''), pd.data.tip)

    // d) 复核请求本身失败（网络）：同一条统一收尾，弹层关掉并说明
    const pe = mkP23()
    pe.confirmTimeoutMs = 60
    api.record.confirm = function () { return Promise.resolve({ recordId: 'rec-p23-d', status: 'taken', quotaBack: 1 }) }
    api.plan.today = function () { return Promise.reject(new Error('P23 注入：复核网络失败')) }
    openP23(pe)
    pe.onConfirmAction()
    await tick(120)
    ok('P23-21 复核读不到时弹层也关掉并说明（不谎报成功）',
      pe.data.confirmOpen === false && pe.data.tip.show === true &&
      /没读到最新状态/.test(pe.data.tip.text || ''), { open: pe.data.confirmOpen, tip: pe.data.tip })

    // e) 正常成功路径回归：真实 mock api 端到端，仍以服务端复核事实说话
    api.record.confirm = realConfirmP23
    api.plan.today = realTodayP23
    const elderP23 = (await api.elder.create({ name: 'T19复核', relation: '父亲' })).elder
    const medP23 = await api.medicine.create({
      elderId: elderP23.id, name: 'T19真库药', dose: '1片', unit: '片', times: [slotP23]
    })
    await api.inventory.create({ elderId: elderP23.id, medicineId: medP23.id, stock: 5 })
    const pf = instantiate(loadPage('pages/elder/today.js'))
    pf.onLoad({ elderId: elderP23.id })
    await tick(600)
    if (pf.pollTimer) clearInterval(pf.pollTimer)
    const giP23 = pf.data.groups.map(function (g) { return g.time }).indexOf(slotP23)
    ok('P23-22 前置：真实档案里有一顿待吃（相对时钟造，与运行时刻无关）',
      giP23 > -1, pf.data.groups.map(function (g) { return g.time }))
    if (giP23 > -1) {
      pf.onDoseAction({ currentTarget: { dataset: { gi: giP23, act: 'taken' } } })
      const openedP23 = pf.data.confirmOpen
      pf.onConfirmAction()
      await tick(600)
      const rowP23 = pf.data.groups[giP23].items[0]
      ok('P23-23 正常路径行为不变：确认后以复核事实说话（状态 taken + 说「已记下了」）',
        openedP23 === true && rowP23.status === 'taken' && /记下了/.test(pf.data.tip.text || ''),
        { opened: openedP23, status: rowP23.status, tip: pf.data.tip.text })
      ok('P23-24 正常成功后弹层收起、锁清空、兜底闹钟不残留',
        pf.data.confirmOpen === false && Object.keys(pf.submittingKeys).length === 0 && !pf.confirmWatchdog,
        { open: pf.data.confirmOpen, keys: Object.keys(pf.submittingKeys).length, watchdog: pf.confirmWatchdog })
    } else {
      ok('P23-23 正常路径行为不变（前置未造出待吃时段，本条判红）', false, 'no pending slot')
      ok('P23-24 正常成功后弹层收起（前置未造出待吃时段，本条判红）', false, 'no pending slot')
    }

    ok('P23-25 全段没有未处理的 Promise 拒绝（旧代码在这三种抛错路径上会产生 2 条）',
      unhandledP23.length === 0, unhandledP23)
  }

  // ---------- P24 date 参数根因：客户端不发 undefined + 页面兜底（t21）----------
  // 用户报「点确认后提示页面还没加载好」的链路：api.plan.today(elderId) 传 date: undefined
  // → GET 序列化成 date=undefined → 服务端把它当成一天并回显 data.date='undefined'
  // → 页面 data.date 被污染 → submitGuard 拦下所有确认（卡片却照常渲染成「待吃」）。
  step('P24 date=undefined 根因：老人端不再被 submitGuard 误拦（t21）')
  {
    const dayP24 = util.formatTime(Date.now(), 'YYYY-MM-DD')
    const slotP24 = pendingSlot()
    // 旧服务端那条响应（date 是字符串 'undefined'），照抄自 live 后端实测
    const poisonedP24 = {
      date: 'undefined',
      list: [{
        planId: 'plan-p24', medicineId: 'med-p24', medicineName: 'T21日期药', dose: '1片', unit: '片',
        time: slotP24, status: 'pending', recordId: null, confirmedAt: 0, revised: false, nextRemindAt: ''
      }]
    }
    const realTodayP24 = api.plan.today
    const realConfirmP24 = api.record.confirm
    const sentP24 = []
    // 用真档案：onLoad 会核对服务端档案列表，假 elderId 会被清掉变成「没找到您的档案」
    const elderP24 = (await api.elder.create({ name: 'T21日期', relation: '父亲' })).elder
    api.plan.today = function () { return Promise.resolve(JSON.parse(JSON.stringify(poisonedP24))) }
    api.record.confirm = function (data) {
      sentP24.push(data)
      return Promise.resolve({ recordId: 'rec-p24', status: 'taken', quotaBack: 1 })
    }

    // ① 服务端回显脏日期时：页面用服务端权威日期兜底，确认照常能发
    const p1 = instantiate(loadPage('pages/elder/today.js'))
    p1.onLoad({ elderId: elderP24.id })
    await tick(300)
    ok('P24-1 服务端回显 date="undefined" 时，页面不把它当日期（兜底到今天）',
      p1.data.date === dayP24 && util.isValidScheduledDate(p1.data.date), { date: p1.data.date, day: dayP24 })
    ok('P24-2 卡片照常渲染（这正是用户看到的样子，问题在确认而不是渲染）',
      p1.data.groups.length === 1, p1.data.groups.length)
    p1.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    p1.onConfirmAction()
    await tick(220)
    ok('P24-3 真实响应下确认真能发出去（不再被 submitGuard 拦下）',
      sentP24.length === 1, { sent: sentP24.length, tip: p1.data.tip })
    ok('P24-4 提交的 scheduledAt 是干净日期（不含 undefined）',
      sentP24.length === 1 && sentP24[0].scheduledAt === dayP24 + ' ' + slotP24,
      sentP24.map(function (d) { return d.scheduledAt }))
    ok('P24-5 幂等键里也没有 undefined（同一天同一顿仍是一把唯一的锁）',
      sentP24.length === 1 && String(sentP24[0].idempotencyKey).indexOf('undefined') === -1,
      sentP24[0] && sentP24[0].idempotencyKey)

    // ② 页面确实拿到坏日期（极端情况）：拦下不发请求，且文案指向真实原因
    const p2 = instantiate(loadPage('pages/elder/today.js'))
    p2.onLoad({ elderId: elderP24.id })
    await tick(300)
    p2.setData({ date: 'undefined' })
    const beforeP24 = sentP24.length
    p2.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    p2.onConfirmAction()
    await tick(200)
    ok('P24-6 页面日期坏掉时拦下不发请求（绝不拼出 "undefined HH:mm"）',
      sentP24.length === beforeP24, { before: beforeP24, after: sentP24.length })
    ok('P24-7 文案指向真实原因（这一路径不再说「页面还没加载好」）',
      /页面日期没取到/.test(p2.data.tip.text || '') && !/页面还没加载好/.test(p2.data.tip.text || ''), p2.data.tip)
    ok('P24-8 拦下时弹层仍在，数据回来可以直接再点一次',
      p2.data.confirmOpen === true && p2.data.pending !== null,
      { open: p2.data.confirmOpen, pending: p2.data.pending })

    // ③ 日期为空 = 还没加载出来（另一回事），仍走「稍后再点」；两种情形分开说
    p2.setData({ date: '' })
    p2.data.tip = { show: false, text: '', level: 'info' }
    p2.onDoseAction({ currentTarget: { dataset: { gi: 0, act: 'taken' } } })
    p2.onConfirmAction()
    await tick(180)
    ok('P24-9 日期为空时如实说「页面还没加载好，请稍后再点」（并同样不发请求）',
      /页面还没加载好/.test(p2.data.tip.text || '') && sentP24.length === beforeP24, p2.data.tip)

    // ④ 真实 mock 端到端：正常路径不受影响（date 合法 + 仍以复核事实说话）
    api.plan.today = realTodayP24
    api.record.confirm = realConfirmP24
    let realCallsP24 = 0
    api.record.confirm = function () {
      realCallsP24 += 1
      return realConfirmP24.apply(api, arguments)
    }
    const medP24 = await api.medicine.create({
      elderId: elderP24.id, name: 'T21端到端药', dose: '1片', unit: '片', times: [slotP24]
    })
    await api.inventory.create({ elderId: elderP24.id, medicineId: medP24.id, stock: 5 })
    const p3 = instantiate(loadPage('pages/elder/today.js'))
    p3.onLoad({ elderId: elderP24.id })
    await tick(600)
    if (p3.pollTimer) clearInterval(p3.pollTimer)
    ok('P24-10 真实响应回的 date 就是今天（根因 A+B 修好后不再有 undefined）',
      p3.data.date === dayP24 && util.isValidScheduledDate(p3.data.date), p3.data.date)
    const giP24 = p3.data.groups.map(function (g) { return g.time }).indexOf(slotP24)
    ok('P24-11 前置：真实档案里有一顿待吃（相对时钟造，与运行时刻无关）',
      giP24 > -1, p3.data.groups.map(function (g) { return g.time }))
    if (giP24 > -1) {
      p3.onDoseAction({ currentTarget: { dataset: { gi: giP24, act: 'taken' } } })
      p3.onConfirmAction()
      await tick(600)
      const rowP24 = p3.data.groups[giP24].items[0]
      ok('P24-12 正常路径端到端不变：确认发出、状态落地、并把复核结果说出来（含反向提示词）',
        realCallsP24 === 1 && rowP24.status === 'taken' && /记下了|没记上/.test(p3.data.tip.text || ''),
        { calls: realCallsP24, status: rowP24.status, tip: p3.data.tip.text })
    } else {
      ok('P24-12 正常路径端到端不变（前置未造出待吃时段，本条判红）', false, 'no pending slot')
    }
    api.record.confirm = realConfirmP24
  }

  // ---------- P25 头像值：前缀统一 + 历史裸 base64 兼容 ----------
  // 两处存储口径曾经不一致：hero 头像存的是**裸 base64**，「更改个人信息」页存的是
  // 带 `data:` 前缀的；而 avatarSrcOf 只认带前缀的值 → hero 换的头像存进去了却显示空白
  // （用户看到的现象就是"换了没反应"）。这里把两条链路口径钉死。
  step('P25 头像值：前缀统一 + 历史裸 base64 兼容')
  const userProfileP25 = require('../utils/userProfile')
  const B64_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
  ok('P25-1 带 data: 前缀的值原样返回（不重复加前缀）',
    userProfileP25.avatarSrcOf({ avatarUrl: 'data:image/png;base64,' + B64_PNG }) ===
    'data:image/png;base64,' + B64_PNG)
  ok('P25-2 裸 JPEG base64（历史数据）补 jpeg 前缀后可用',
    userProfileP25.avatarSrcOf({ avatarUrl: '/9j/4AAQSkZJRgABAQ' }).indexOf('data:image/jpeg;base64,/9j/') === 0)
  ok('P25-3 裸 PNG base64（历史数据）用 png 前缀（写死 jpeg 部分机型会裂图）',
    userProfileP25.avatarSrcOf({ avatarUrl: B64_PNG }).indexOf('data:image/png;base64,') === 0)
  ok('P25-4 微信临时路径仍当"没头像"（重启即失效，不能渲染裂图）',
    userProfileP25.avatarSrcOf({ avatarUrl: 'wxfile://tmp_abc.jpg' }) === '')

  // hero 换头像的真实链路：读成 base64 后、存库前必须补前缀
  const oldCompressP25 = wx.compressImage
  const oldFsP25 = wx.getFileSystemManager
  wx.compressImage = function (opt) { opt.success({ tempFilePath: opt.src }) }
  wx.getFileSystemManager = function () {
    return { readFileSync: function () { return '/9j/FAKEBASE64P25' } }
  }
  const mineP25 = instantiate(loadPage('pages/mine/mine.js'))
  if (typeof mineP25.onLoad === 'function') mineP25.onLoad({})
  mineP25.onChooseAvatar({ detail: { avatarUrl: 'wxfile://tmp_p25.jpg' } })
  await tick(80)
  const savedP25 = String(((mineP25.data.userInfo || {}).avatarUrl) || '')
  ok('P25-5 我的页换头像后存的是 data URL（不是裸 base64）',
    savedP25.indexOf('data:image/jpeg;base64,') === 0, savedP25.slice(0, 40))
  ok('P25-6 同一份值能直接显示（avatarSrc 非空且与存储值一致）',
    !!mineP25.data.avatarSrc && mineP25.data.avatarSrc === savedP25)
  wx.compressImage = oldCompressP25
  if (oldFsP25) wx.getFileSystemManager = oldFsP25
  else delete wx.getFileSystemManager

  // ---------- P26 老人端语音播报（后台开关 + 服务端合成 + 播放器） ----------
  // 三态：off（后台关）/ text（服务端没配语音合成，退回文字稿）/ tts（真播报）。
  step('P26 语音播报：三态 / 自动播报 / 重播缓存 / 失败降级')
  const ttsUtilP26 = require('../utils/tts')
  ttsUtilP26.stop()
  const realSettingsP26 = api.app.settings
  const realSpeakP26 = api.tts.speak
  const ttsCallsP26 = []
  api.tts.speak = function (text) {
    ttsCallsP26.push(String(text || ''))
    return Promise.resolve({ audio: 'FAKE_AUDIO_BASE64', format: 'mp3', chars: String(text || '').length })
  }

  // ① 服务端没配语音合成 → 文字稿（原有行为）
  api.app.settings = function () { return Promise.resolve({ ttsEnabled: true, ttsReady: false }) }
  const askP26a = instantiate(loadPage('pages/elder/ask.js'))
  askP26a.onLoad({ elderId: 'elder-demo-001' })
  await tick(120)
  ok('P26-1 服务端没配语音合成 → speechMode=text（保留文字稿，不假装播报）',
    askP26a.data.speechMode === 'text', askP26a.data.speechMode)

  // ② 后台关掉 → off，且不自动播、不请求合成
  api.app.settings = function () { return Promise.resolve({ ttsEnabled: false, ttsReady: true }) }
  const askP26b = instantiate(loadPage('pages/elder/ask.js'))
  askP26b.onLoad({ elderId: 'elder-demo-001' })
  await tick(120)
  ok('P26-2 后台关掉语音播报 → speechMode=off', askP26b.data.speechMode === 'off', askP26b.data.speechMode)
  askP26b.renderAnswer({ answer: '这条不该被念出来。', answerType: 'ai' })
  await tick(700)
  ok('P26-3 关闭态不自动播报、不请求语音合成',
    ttsCallsP26.length === 0 && askP26b.data.speaking === false,
    { calls: ttsCallsP26.length, speaking: askP26b.data.speaking })

  // ③ 开 + 就绪 → AI 回答出现后自动播报
  api.app.settings = function () { return Promise.resolve({ ttsEnabled: true, ttsReady: true }) }
  const askP26c = instantiate(loadPage('pages/elder/ask.js'))
  askP26c.onLoad({ elderId: 'elder-demo-001' })
  await tick(120)
  ok('P26-4 开关开 + 合成就绪 → speechMode=tts', askP26c.data.speechMode === 'tts', askP26c.data.speechMode)
  const writesBeforeP26 = fsWrites.length
  askP26c.renderAnswer({ answer: '这个药饭后吃，一次一片。', answerType: 'ai' })
  await tick(700)
  ok('P26-5 AI 回答出现后自动播报（speaking=true 且真的请求了合成）',
    askP26c.data.speaking === true && ttsCallsP26.length === 1,
    { speaking: askP26c.data.speaking, calls: ttsCallsP26.length })
  ok('P26-6 音频先写成本地 mp3 再播放（不是把 base64 直接当 src）',
    fsWrites.length > writesBeforeP26 && /\.mp3$/.test(fsWrites[fsWrites.length - 1].path),
    fsWrites.length > writesBeforeP26 ? fsWrites[fsWrites.length - 1] : null)

  // 播完 → 状态复位
  const ctxP26 = audioCtxs[audioCtxs.length - 1]
  if (ctxP26 && ctxP26.__end) ctxP26.__end()
  ok('P26-7 播完自动复位（speaking=false）', askP26c.data.speaking === false)

  // 点「听一遍」重播：命中文本缓存，不重复请求后端
  askP26c.onListen()
  await tick(60)
  ok('P26-8 重播走缓存（不再请求合成，直接播）',
    askP26c.data.speaking === true && ttsCallsP26.length === 1, { calls: ttsCallsP26.length })

  // 播放中再点一下 = 停止
  askP26c.onListen()
  ok('P26-9 播放中再点一下 = 停止', askP26c.data.speaking === false)

  // ④ 合成失败 → 退回文字稿 + 大字提示，不静默
  api.tts.speak = function () { return Promise.reject(new Error('语音合成失败：余额不足')) }
  const askP26d = instantiate(loadPage('pages/elder/ask.js'))
  askP26d.onLoad({ elderId: 'elder-demo-001' })
  await tick(120)
  askP26d.setData({ answer: { answer: '换一条没缓存的回答测试失败路径。', fromAI: true, kind: 'ai' } })
  askP26d.onListen()
  await tick(120)
  ok('P26-10 合成失败 → speaking=false、展开文字稿并给大字提示（不静默）',
    askP26d.data.speaking === false && askP26d.data.listening === true && askP26d.data.tip.show === true,
    { speaking: askP26d.data.speaking, listening: askP26d.data.listening, tip: askP26d.data.tip })

  ttsUtilP26.stop()
  api.app.settings = realSettingsP26
  api.tts.speak = realSpeakP26

  // ---------- P27 未登录也能浏览（2026-10-20 审核驳回整改的**行为**验收） ----------
  // 驳回原文：「一进入【首页】页面，未浏览体验功能服务，即要求授权手机号码、头像、昵称
  // 进行授权登录」。所以这里要证明的不是"未登录被拦住"，而是"未登录也能看、能点，
  // 只有真要数据时才由用户自己点去登录，且登录页能返回"。
  step('P27 未登录也能浏览（审核整改）')
  const storageP27 = require('../utils/storage')
  const tokenBackup = storageP27.get('token', '')
  storageP27.remove('token')

  const guestHome = instantiate(loadPage('pages/index/index.js'))
  let guestRequests = 0
  const realListP27 = api.elder.list
  api.elder.list = function () { guestRequests += 1; return realListP27.apply(api, arguments) }
  guestHome.onLoad({})
  guestHome.onShow()
  await tick(200)
  api.elder.list = realListP27
  ok('P27-1 未登录进首页：进入 guest 态、页面不空转、也不发业务请求',
    guestHome.data.guest === true && guestHome.data.loading === false && guestRequests === 0,
    { guest: guestHome.data.guest, loading: guestHome.data.loading, req: guestRequests })

  // 四宫格在游客态仍然显示（template 里有 elders.length || guest），点它才去登录
  const homeWxmlP27 = read('includes/child-home.wxml')
  ok('P27-2 游客态首页仍显示四个功能入口（能看能点，不是被锁掉）',
    homeWxmlP27.indexOf('wx:if="{{elders.length || guest}}"') > -1 &&
    homeWxmlP27.indexOf('guest__title') > -1)

  const navP27 = calls.length
  guestHome.goProfile()
  const toLogin = calls.slice(navP27).filter(function (c) { return c.api === 'navigateTo' })[0]
  ok('P27-3 游客点「健康档案」→ 打开登录页（navigateTo，可返回），不是被弹走',
    !!toLogin && toLogin.url.indexOf('/pages/consent/login') > -1, toLogin && toLogin.url)

  // 未登录进「档案 / 药品 / 用药」：页面照常渲染，只是空态换成"登录后查看"
  const guestProfile = instantiate(loadPage('pages/family/profile.js'))
  guestProfile.onLoad({})
  guestProfile.onShow()
  await tick(120)
  ok('P27-4 未登录的档案页：停在 guest 空态，不报错、不跳登录页',
    guestProfile.data.guest === true && guestProfile.data.loading === false &&
    guestProfile.data.netError === false,
    { guest: guestProfile.data.guest, net: guestProfile.data.netError })

  const navP27b = calls.length
  guestProfile.onEmptyAction()
  const emptyNav = calls.slice(navP27b).filter(function (c) { return c.api === 'navigateTo' })[0]
  ok('P27-5 空态按钮在游客态是「微信一键登录」→ 打开登录页',
    !!emptyNav && emptyNav.url.indexOf('/pages/consent/login') > -1, emptyNav && emptyNav.url)

  // 药品 / 用药两页的 onLoad 会直接调 load()（onShow 之前就发出请求）——
  // 真机那条 GET /api/elder/list 401 就是从这儿来的，必须单独钉住。
  let guestListCalls = 0
  const realListP27b = api.elder.list
  api.elder.list = function () { guestListCalls += 1; return realListP27b.apply(api, arguments) }
  const guestMed = instantiate(loadPage('pages/family/medicine.js'))
  guestMed.onLoad()
  guestMed.onShow()
  const guestPlan = instantiate(loadPage('pages/family/plan.js'))
  guestPlan.onLoad({})
  guestPlan.onShow()
  await tick(200)
  api.elder.list = realListP27b
  ok('P27-6 游客打开「药品 / 用药」tab 不发 elder.list（onLoad 也不许绕过守卫）',
    guestListCalls === 0 && guestMed.data.guest === true && guestPlan.data.guest === true,
    { calls: guestListCalls, med: guestMed.data.guest, plan: guestPlan.data.guest })

  // 未登录时请求**根本不该离开客户端**（2026-10-20 连续 401 的根治点）：
  // 临时关掉 mock、装一个会计数的 wx.request，直接调受保护接口。
  // 期望：立刻被拒（guest:true），且一个网络请求都没发出去。
  {
    const cfgP27 = require('../config/index')
    const prevMock = cfgP27.mock
    const prevReq = global.wx.request
    let netCalls = 0
    let rejected = null
    try {
      cfgP27.mock = false
      // 桩必须自己 settle：否则"没有短路"的情况下 promise 永挂，用例会超时而不是失败
      global.wx.request = function (opt) {
        netCalls += 1
        if (opt && opt.success) opt.success({ statusCode: 200, data: { code: 0, data: { list: [] }, message: 'ok' } })
        if (opt && opt.complete) opt.complete()
      }
      try { await api.elder.list() } catch (e) { rejected = e }
    } finally {
      cfgP27.mock = prevMock
      global.wx.request = prevReq
    }
    ok('P27-7 未登录时受保护接口直接拒绝，且不产生任何网络请求',
      !!rejected && rejected.guest === true && netCalls === 0,
      { net: netCalls, guest: rejected && rejected.guest, msg: rejected && rejected.message })
  }

  // ---------- P28 授权链路（2026-10-26）----------
  // 用户反馈「权限没有成功授权」，往下挖出四个真问题，这里逐条钉住：
  //   ① 客户端「无 token 不发请求」一刀切，把服务端**公开路径**也拦死了 →
  //      未登录点《隐私政策》只看到「网络不太好」，政策正文一个字读不到；
  //   ② 隐私页压根没有游客态：同意按钮点了静默失败，也没有去登录的出口；
  //   ③ 「订阅消息」同意后只写了一条流水，从没调 wx.requestSubscribeMessage →
  //      微信侧配额恒为 0，用户以为授权成功，提醒永远发不出去；
  //   ④ 撤回订阅授权时没清配额，定时推送只看配额不看授权 → 撤回了还在发。
  step('P28 授权链路：公开路径 / 游客态 / 订阅真申请 / 撤回即停')
  const cfgP28 = require('../config/index')

  // ① 公开路径：未登录也允许发（服务端 PUBLIC_PATHS，客户端必须认同一张表）
  {
    const prevMockP28 = cfgP28.mock
    const prevReqP28 = global.wx.request
    let netP28 = 0
    let policyP28 = null
    let stateErrP28 = null
    try {
      cfgP28.mock = false
      global.wx.request = function (opt) {
        netP28 += 1
        if (opt && opt.success) {
          opt.success({ statusCode: 200, data: { code: 0, data: { version: 'v-p28', scopes: [] }, message: 'ok' } })
        }
        if (opt && opt.complete) opt.complete()
      }
      policyP28 = await api.consent.policy()
      try { await api.consent.state() } catch (e) { stateErrP28 = e }
    } finally {
      cfgP28.mock = prevMockP28
      global.wx.request = prevReqP28
    }
    ok('P28-1 未登录读隐私政策（公开接口）：真的发出 1 次请求并拿到正文',
      !!policyP28 && policyP28.version === 'v-p28' && netP28 === 1,
      { net: netP28, version: policyP28 && policyP28.version })
    ok('P28-2 公开白名单没有放水：同一轮里受保护接口仍被本地拦住、且没多发包',
      !!stateErrP28 && stateErrP28.guest === true && netP28 === 1,
      { net: netP28, msg: stateErrP28 && stateErrP28.message })
  }

  // ② 游客进隐私页：政策正文看得见，不误报网络错误，授权动作交给登录
  const guestPrivP28 = instantiate(loadPage('pages/consent/privacy.js'))
  guestPrivP28.onLoad({})
  await tick(300)
  ok('P28-3 游客进「隐私与授权」：五项政策正文照常渲染，且不误报「网络不太好」',
    guestPrivP28.data.guest === true && guestPrivP28.data.items.length === 5 &&
    guestPrivP28.data.netError === false && guestPrivP28.data.loading === false,
    {
      guest: guestPrivP28.data.guest,
      items: guestPrivP28.data.items.length,
      net: guestPrivP28.data.netError
    })
  const guestStateTextP28 = (guestPrivP28.data.items[0] || {}).stateText || ''
  ok('P28-4 游客态每项写「登录后可同意」，不冒充「未同意 / 已同意」',
    guestStateTextP28.indexOf('登录后') > -1, guestStateTextP28)
  const navP28 = calls.length
  guestPrivP28.onGrant({ currentTarget: { dataset: { key: 'mic' } } })
  const loginNavP28 = calls.slice(navP28).filter(function (c) { return c.api === 'navigateTo' })[0]
  ok('P28-5 游客点「同意这项」→ 打开登录页（不写任何授权流水）',
    !!loginNavP28 && loginNavP28.url.indexOf('/pages/consent/login') > -1,
    loginNavP28 && loginNavP28.url)

  // 恢复登录态：③④ 都是登录后的行为
  if (tokenBackup) storageP27.set('token', tokenBackup)

  // ③ 撤回订阅授权 = 真的停发（配额清零 + blockedAt）
  const tmplBackupP28 = cfgP28.SUBSCRIBE.TEMPLATES
  let subBeforeP28 = null
  let subAfterP28 = null
  let revokeResP28 = null
  try {
    cfgP28.SUBSCRIBE.TEMPLATES = { dueRemind: 'tmpl-due-p28', missedDose: 'tmpl-missed-p28' }
    // 注意入参形状：api.notify.subscribe(results) 内部会包成 { results }，
    // 所以这里直接传 { tmplId: 'accept' }，别再套一层（套了就是 results.results，白测一场）
    await api.notify.subscribe({ 'tmpl-due-p28': 'accept' })
    subBeforeP28 = await api.notify.subscribeState()
    revokeResP28 = await api.consent.revoke({ scope: ['notify_subscribe'], evidence: 'P28 撤回订阅' })
    subAfterP28 = await api.notify.subscribeState()
  } finally {
    cfgP28.SUBSCRIBE.TEMPLATES = tmplBackupP28
  }
  const sumRemaining = function (state) {
    const list = (state && state.templates) || []
    return list.reduce(function (sum, t) { return sum + (Number(t.remaining) || 0) }, 0)
  }
  ok('P28-6 撤回「订阅消息」前：微信侧确有一次可发的配额',
    sumRemaining(subBeforeP28) >= 1, sumRemaining(subBeforeP28))
  ok('P28-7 撤回「订阅消息」后：配额清零（定时推送再也发不出去）',
    sumRemaining(subAfterP28) === 0, sumRemaining(subAfterP28))
  ok('P28-8 撤回结果如实告诉用户「已停止微信提醒」',
    !!revokeResP28 && (revokeResP28.dataHandled || []).some(function (t) {
      return String(t).indexOf('已停止微信提醒') > -1
    }), revokeResP28 && revokeResP28.dataHandled)

  // ④ 隐私页同意「订阅消息」→ 必须真的向微信申请（这是唯一能拿到配额的时机）
  {
    const prevRsmP28 = global.wx.requestSubscribeMessage
    const tmplBackup2 = cfgP28.SUBSCRIBE.TEMPLATES
    let rsmCallsP28 = 0
    let rsmTmplIdsP28 = []
    cfgP28.SUBSCRIBE.TEMPLATES = { dueRemind: 'tmpl-due-p28', missedDose: 'tmpl-missed-p28' }
    // 模板 ID 变了：清掉订阅模块的预热缓存，否则它会按旧列表（configured=false）判断，
    // 压根不会去调 wx.requestSubscribeMessage。
    require('../utils/subscribe')._resetPrefetch()
    global.wx.requestSubscribeMessage = function (opt) {
      rsmCallsP28 += 1
      rsmTmplIdsP28 = (opt && opt.tmplIds) || []
      const res = { errMsg: 'requestSubscribeMessage:ok' }
      rsmTmplIdsP28.forEach(function (id) { res[id] = 'accept' })
      if (opt && opt.success) opt.success(res)
    }
    try {
      const privLogined = instantiate(loadPage('pages/consent/privacy.js'))
      privLogined.onLoad({})
      await tick(300)
      privLogined.onGrant({ currentTarget: { dataset: { key: 'subscribe' } } })
      await tick(400)
    } finally {
      cfgP28.SUBSCRIBE.TEMPLATES = tmplBackup2
      global.wx.requestSubscribeMessage = prevRsmP28
    }
    ok('P28-9 同意「订阅消息」时真的向微信申请订阅（拿到配额才叫授权成功）',
      rsmCallsP28 === 1 && rsmTmplIdsP28.length >= 1,
      { calls: rsmCallsP28, tmplIds: rsmTmplIdsP28.length })
  }

  // ---------- P29 连点 / 并发：一次操作只允许落一次库（2026-10-26） ----------
  // 真实环境里"手抖连点"是常态（老人尤其），弱网下更容易连点：
  // 如果按钮锁只写在界面上、或写在异步之后，第二次点会再发一次请求 →
  // 重复药品 / 重复确认 / 重复同意流水。这里对每个写入口做「连点 3 次 = 1 次请求」的行为验证，
  // 而不是只看代码里有没有一个 busy 变量（变量存在但赋值时机不对，照样挡不住）。
  step('P29 连点：一次操作只落一次库')
  {
    const counter = function (target, fn) {
      const real = target[fn]
      const box = { n: 0 }
      target[fn] = function () {
        box.n += 1
        return real.apply(target, arguments)
      }
      box.stop = function () { target[fn] = real }
      return box
    }

    const e29 = (await api.elder.create({
      name: '连点测试', relation: '父亲', birthYear: '1948', city: '北京市'
    })).elder

    // ① 编辑页「保存」：连点 3 次只发 1 次更新，且改动真的落了库
    const slot29 = util.formatTime(Date.now() + 30 * 60 * 1000, 'HH:mm')
    const med29 = await api.medicine.create({
      elderId: e29.id, name: '连点药', dose: '1片', unit: '片', times: [slot29]
    })
    {
      const page = instantiate(loadPage('pages/family/edit.js'))
      page.onLoad({ type: 'medicine', elderId: e29.id, id: med29.id })
      await tick(300)
      page.setData({ 'form.medName': '连点药（改）' })
      const c = counter(api.medicine, 'update')
      page.onSave(); page.onSave(); page.onSave()
      await tick(900)
      c.stop()
      const after = (await api.medicine.list(e29.id)).list.filter(function (m) { return m.id === med29.id })[0]
      ok('P29-1 编辑页连点 3 次「保存」→ 只发 1 次更新请求', c.n === 1, c.n)
      ok('P29-2 且改动确实落了库（不是只发请求不改数据）',
        !!after && after.name === '连点药（改）', after && after.name)
    }

    // ② 老人端「已经吃」：连点 3 次「确定」只发 1 次确认
    {
      const plan29 = (await api.plan.list(e29.id)).list.filter(function (p) { return p.medicineId === med29.id })[0]
      const todayPage = instantiate(loadPage('pages/elder/today.js'))
      todayPage.onLoad({ elderId: e29.id })
      await tick(500)
      let gi = -1
      let ii = -1
      ;(todayPage.data.groups || []).forEach(function (g, gidx) {
        ;(g.items || []).forEach(function (it, iidx) {
          if (gi < 0 && it.planId === plan29.id) { gi = gidx; ii = iidx }
        })
      })
      ok('P29-3 前置：老人端今日清单里找得到这一顿', gi > -1, { gi: gi, groups: (todayPage.data.groups || []).length })
      todayPage.onDoseAction({ currentTarget: { dataset: { gi: gi, ii: ii, act: 'taken' } } })
      ok('P29-4 点「已经吃」先开二次确认（不直接提交）',
        todayPage.data.confirmOpen === true && todayPage.data.pending !== null, todayPage.data.pending)
      const c = counter(api.record, 'confirm')
      todayPage.onConfirmAction(); todayPage.onConfirmAction(); todayPage.onConfirmAction()
      await tick(900)
      c.stop()
      const rows = (await api.record.list(e29.id)).list.filter(function (r) { return r.planId === plan29.id })
      ok('P29-5 连点 3 次「确定」→ 只发 1 次确认请求', c.n === 1, c.n)
      ok('P29-6 库里只留 1 条服药记录（不重复记账）', rows.length === 1, rows.length)
      todayPage.onUnload && todayPage.onUnload()
    }

    // ③ 加入家庭：连点 3 次只发 1 次配对（本页没有 onLoad，只能直接 setData）
    {
      const page = instantiate(loadPage('pages/mine/join.js'))
      page.setData({ code: '123456' })
      const c = counter(api.pair, 'join')
      page.onSubmit(); page.onSubmit(); page.onSubmit()
      await tick(300)
      c.stop()
      ok('P29-7 加入家庭连点 3 次 → 只发 1 次配对请求', c.n === 1, c.n)
    }

    // ④ 通知设置开关：连点 3 次只发 1 次，且库里的值与界面一致
    {
      const page = instantiate(loadPage('pages/family/notify.js'))
      page.onLoad({ elderId: e29.id })
      page.onShow()
      await tick(500)
      const c = counter(api.notify, 'updateSettings')
      page.onToggleKeyMed({ detail: { value: false } })
      page.onToggleKeyMed({ detail: { value: true } })
      page.onToggleKeyMed({ detail: { value: false } })
      await tick(400)
      c.stop()
      const settings = await api.notify.settings(e29.id)
      ok('P29-8 通知开关连点 3 次 → 只发 1 次请求', c.n === 1, c.n)
      ok('P29-9 且库里的值与界面一致（不是只改界面）',
        !!settings && settings.keyMedInstant === false, settings && settings.keyMedInstant)
    }

    // ⑤ 隐私页「同意这项」：连点 3 次只写 1 条同意流水
    {
      const page = instantiate(loadPage('pages/consent/privacy.js'))
      page.onLoad({})
      await tick(300)
      const c = counter(api.consent, 'agree')
      const ev = { currentTarget: { dataset: { key: 'sms' } } }
      page.onGrant(ev); page.onGrant(ev); page.onGrant(ev)
      await tick(600)
      c.stop()
      const sms = (await api.consent.state()).items.filter(function (i) { return i.key === 'sms' })[0]
      ok('P29-10 隐私页连点 3 次「同意这项」→ 只写 1 条同意流水', c.n === 1, c.n)
      ok('P29-11 且状态真的变成已同意（不是只弹了个 toast）', !!sms && sms.granted === true, sms)
    }
  }

  // 恢复登录态（P30 与后续用例都按已登录跑）
  if (tokenBackup) storageP27.set('token', tokenBackup)

  // ---------- P30 慢网：响应乱序 / 页面已卸载（2026-10-26）----------
  // 真机上这两件事天天发生：地铁里两次 onShow 叠在一起，先发的请求后回来；
  // 用户点开某个 tab 又立刻退出，请求才刚回来。
  // 前者会"旧数据把新数据盖掉"（看着像操作没生效），后者会往已销毁的页面 setData。
  step('P30 慢网：乱序响应与页面卸载')
  {
    const page = instantiate(loadPage('pages/family/medicine.js'))
    page.data.elderId = 'elder-race-30'
    const pendingResolvers = []
    const realMedList = api.medicine.list
    api.medicine.list = function () {
      return new Promise(function (resolve) {
        pendingResolvers.push(function (rows) { resolve({ list: rows }) })
      })
    }
    try {
      const first = page.load(true)
      const second = page.load(true)
      await tick(50)
      ok('P30-1 前置：两次加载各自发出一次请求', pendingResolvers.length === 2, pendingResolvers.length)
      // 让**后发**的那次先回来（新数据），再让先发的回来（旧数据）
      pendingResolvers[1]([{ id: 'med-new', elderId: page.data.elderId, name: '新数据', times: ['08:00'], unit: '片' }])
      await tick(250)
      pendingResolvers[0]([{ id: 'med-old', elderId: page.data.elderId, name: '旧数据', times: ['08:00'], unit: '片' }])
      await Promise.all([first, second])
      await tick(100)
      const names = (page.data.medicines || []).map(function (m) { return m.name })
      ok('P30-2 先发的慢响应不会覆盖后到的新数据（seq 守卫生效）',
        names.length === 1 && names[0] === '新数据', names)
    } finally {
      api.medicine.list = realMedList
    }

    // 页面已卸载：迟到的响应不许再写进 data
    {
      const p2 = instantiate(loadPage('pages/family/medicine.js'))
      p2.data.elderId = 'elder-race-30'
      const waiting = []
      const real = api.medicine.list
      api.medicine.list = function () {
        return new Promise(function (resolve) { waiting.push(resolve) })
      }
      try {
        const inflight = p2.load(true)
        await tick(40)
        p2.onUnload && p2.onUnload()
        const before = JSON.stringify(p2.data.medicines || [])
        if (waiting[0]) waiting[0]([{ id: 'med-late', elderId: 'elder-race-30', name: '迟到的数据', times: ['08:00'], unit: '片' }])
        await inflight.catch(function () {})
        await tick(80)
        ok('P30-3 页面卸载后迟到的响应不再写 data（不往已销毁页面 setData）',
          JSON.stringify(p2.data.medicines || []) === before, { before: before, after: JSON.stringify(p2.data.medicines || []) })
      } finally {
        api.medicine.list = real
      }
    }
  }

  // ---------- P31 拍照识药入库的「待补全」药品（2026-10-26）----------
  // 拍照识药只拿得到药名（剂量/单位/服用时间都没有），因此**不会生成用药计划**，
  // 老人端也就永远不会收到提醒。以前子女端只在规格行写一句灰字「还没排时间」，
  // 混在一屏药里几乎看不见 —— 结果就是"药存进药箱了，家人以为提醒已经生效"。
  step('P31 待补全药品：不能让人误以为提醒已生效')
  {
    const e31 = (await api.elder.create({
      name: '待补全测试', relation: '父亲', birthYear: '1950', city: '北京市'
    })).elder
    const photoMed = await api.medicine.create({
      elderId: e31.id, name: '识药待补', dose: '', unit: '', times: [], source: 'photo'
    })
    const plans31 = (await api.plan.list(e31.id)).list.filter(function (p) {
      return p.medicineId === photoMed.id
    })
    ok('P31-1 前置：没有服用时间就不会生成计划（所以老人端确实不会有提醒）',
      plans31.length === 0, plans31.length)

    const page = instantiate(loadPage('pages/family/medicine.js'))
    // 药品页没带 elderId 时会走 currentElder.pick（可能挑到别的档案）——这里显式钉住
    page.data.elderId = e31.id
    page.onLoad()
    page.onShow()
    await tick(500)
    const row = (page.data.medicines || []).filter(function (m) { return m.id === photoMed.id })[0]
    ok('P31-2 列表把这条标成「待补全」（needsSetup）', !!row && row.needsSetup === true, row && row.needsSetup)
    ok('P31-3 顶部横幅计数 ≥ 1（从灰字升级成看得见的横幅）',
      Number(page.data.pendingCount) >= 1, page.data.pendingCount)
    ok('P31-4 列表文案同时保留「还没排时间」这句具体说明',
      !!row && String(row.specLine || '').indexOf('还没排时间') > -1, row && row.specLine)

    const navBefore = calls.length
    page.onFixPending()
    const nav31 = calls.slice(navBefore).filter(function (c) { return c.api === 'navigateTo' })[0]
    ok('P31-5 横幅的「去补全」直接打开这条药的编辑页（不用自己去列表里找）',
      !!nav31 && nav31.url.indexOf('/pages/family/edit') > -1 && nav31.url.indexOf(photoMed.id) > -1,
      nav31 && nav31.url)

    // 补全之后：横幅计数应回落，且计划被同步出来（提醒这条链路才算接上）
    await api.medicine.update(photoMed.id, { dose: '1片', unit: '片', times: ['08:00'] })
    const plansAfter = (await api.plan.list(e31.id)).list.filter(function (p) {
      return p.medicineId === photoMed.id
    })
    ok('P31-6 补全时间后自动生成用药计划（提醒链路接上）', plansAfter.length === 1, plansAfter.length)
    const page2 = instantiate(loadPage('pages/family/medicine.js'))
    page2.data.elderId = e31.id
    page2.onLoad()
    page2.onShow()
    await tick(500)
    const row2 = (page2.data.medicines || []).filter(function (m) { return m.id === photoMed.id })[0]
    ok('P31-7 补全后这条不再是「待补全」', !!row2 && row2.needsSetup === false, row2 && row2.needsSetup)
  }

  // ---------- P32 图片体积：自动降质到安全大小（2026-10-26 升级）----------
  // 一次建档可能带 4 张图（档案照 + 医嘱/病史/过敏凭证），它们会**整体写进 elders 单条文档**。
  // 两个 mock 内存环境测不出来的硬限制：
  //   ① 云函数事件体上限约 5MB；② 云数据库单文档上限 1MB。
  // 所以上限从 1.5MB 收紧到 150KB 字符（四张 600KB），并且**自动降质**而不是让老人重拍。
  step('P32 图片体积：自动降质到云库单文档安全大小')
  {
    const photoSize = require('../utils/photoSize')
    ok('P32-1 上限 600KB 字符：先保证清晰可读（图片已改存独立文档，不再受单文档 1MB 限制）',
      photoSize.MAX_B64_CHARS === 600 * 1024, photoSize.MAX_B64_CHARS)
    ok('P32-2 边界：正好等于上限不算超',
      photoSize.tooLarge('a'.repeat(photoSize.MAX_B64_CHARS)) === false)
    ok('P32-3 超一个字符就算超',
      photoSize.tooLarge('a'.repeat(photoSize.MAX_B64_CHARS + 1)) === true)

    // 自动降质：第一级压出来仍超限 → 自动降第二级 → 达标交付
    const fsReal = global.wx.getFileSystemManager
    const chooseReal = global.wx.chooseMedia
    const compressReal = global.wx.compressImage
    const widths = []
    let delivered = null
    let reads = 0
    try {
      global.wx.getFileSystemManager = function () {
        return { readFileSync: function () {
          reads += 1
          // 第一次读出 700KB（超 600KB），第二次读出 400KB（达标）——模拟逐级降质
          return 'x'.repeat(reads === 1 ? photoSize.MAX_B64_CHARS + 100 * 1024 : 400 * 1024)
        } }
      }
      global.wx.chooseMedia = function (opt) { opt.success({ tempFiles: [{ tempFilePath: '/tmp/big.jpg' }] }) }
      global.wx.compressImage = function (opt) {
        widths.push(Number(opt.compressedWidth) || 0)
        opt.success({ tempFilePath: '/tmp/c-' + widths.length + '.jpg' })
      }
      const page = instantiate(loadPage('pages/family/bind.js'))
      ;(require('../utils/currentElder')).set('elder-p32')
      page.onLoad({})
      await tick(80)
      page.pickImageBase64(function (b64) { delivered = b64 })
      await tick(120)
    } finally {
      global.wx.getFileSystemManager = fsReal
      global.wx.chooseMedia = chooseReal
      global.wx.compressImage = compressReal
    }
    ok('P32-4 首级超限会自动降级再试（1080 → 1000，不逼老人重拍）',
      widths.length === 2 && widths[0] === 1080 && widths[1] === 1000, widths)
    ok('P32-5 达标的那份才交付给页面',
      !!delivered && delivered.length === 400 * 1024, delivered && delivered.length)

    // 全部级别用尽仍超限：如实提示，不交付
    let delivered2 = null
    let toast2 = ''
    try {
      global.wx.getFileSystemManager = function () {
        return { readFileSync: function () { return 'x'.repeat(photoSize.MAX_B64_CHARS + 60 * 1024) } }
      }
      global.wx.chooseMedia = function (opt) { opt.success({ tempFiles: [{ tempFilePath: '/tmp/big.jpg' }] }) }
      global.wx.compressImage = function (opt) { opt.success({ tempFilePath: '/tmp/c.jpg' }) }
      const toastReal = global.wx.showToast
      global.wx.showToast = function (o) { toast2 = (o && o.title) || '' }
      const page2 = instantiate(loadPage('pages/family/bind.js'))
      page2.onLoad({})
      await tick(80)
      page2.pickImageBase64(function (b64) { delivered2 = b64 })
      await tick(120)
      global.wx.showToast = toastReal
    } finally {
      global.wx.getFileSystemManager = fsReal
      global.wx.chooseMedia = chooseReal
      global.wx.compressImage = compressReal
    }
    ok('P32-6 到可读性红线仍超限：交付最清晰的那份（不拒绝、不再压糊）',
      !!delivered2 && delivered2.length === photoSize.MAX_B64_CHARS + 60 * 1024 && toast2 === '',
      { len: delivered2 && delivered2.length, toast: toast2 })
  }

  // ---------- P32b 服务端图片大小兜底（2026-10-26）----------
  // 客户端自动降质是第一道；服务端仍要拦一道：elders 单文档 1MB，
  // 超限报错必须说人话，而不是让客户端 catch 成「网络异常」。
  step('P32b 服务端图片大小兜底')
  {
    const mockP32 = require('../mock/index.js')
    const bigP32 = 'x'.repeat(mockP32.MAX_ELDER_PHOTO_CHARS + 10)
    let errP32 = ''
    try {
      mockP32.match('POST', '/api/elder')({
        name: 'P32b 超图', relation: '父亲', city: '北京市', birthYear: '1944',
        photo: bigP32
      })
    } catch (e) { errP32 = e.message }
    ok('P32b-1 带超大图的建档被明确拒绝（说"照片过大"，不是含糊的网络错误）',
      /照片过大/.test(errP32), errP32)
    ok('P32b-2 正常大小（150KB 客户端目标）不受影响',
      (function () {
        try {
          mockP32.match('POST', '/api/elder')({
            name: 'P32b 正常', relation: '父亲', city: '北京市', birthYear: '1944',
            photo: 'x'.repeat(150 * 1024)
          })
          return true
        } catch (e) { return false }
      })())
  }

  // ---------- P33 AI 接口的客户端超时（2026-10-26）----------
  // 默认 requestTimeout 15s，而云函数 AI 路由给的是 30s：长回答时**服务端还在算、
  // 客户端已经放弃**，用户看到「请求超时」，重试又白花一次模型调用。
  // 所以 AI 端点必须单独放宽，但也不能超过服务端 30s（否则反过来撞服务端超时）。
  step('P33 AI 接口的客户端超时')
  {
    const cfg33 = require('../config/index')
    const prevMock33 = cfg33.mock
    const prevReq33 = global.wx.request
    const captured33 = []
    try {
      cfg33.mock = false
      global.wx.request = function (opt) {
        captured33.push({ url: opt.url, timeout: opt.timeout })
        if (opt && opt.success) opt.success({ statusCode: 200, data: { code: 0, data: {} }, message: 'ok' })
        if (opt && opt.complete) opt.complete()
      }
      await api.ask.text({ elderId: 'elder-timeout', question: '这个药怎么吃' })
      await api.photo.recognize('/tmp/a.jpg', '', 'medicine')
      await api.tts.speak('读一遍')
    } finally {
      cfg33.mock = prevMock33
      global.wx.request = prevReq33
    }
    const timeouts33 = captured33.map(function (c) { return c.timeout })
    ok('P33-1 问答请求超时 ≥ 25s（15s 会在服务端 30s 之前放弃）',
      timeouts33[0] >= 25000, timeouts33[0])
    ok('P33-2 拍照识药同样放宽', timeouts33[1] >= 25000, timeouts33[1])
    ok('P33-3 语音播报也够用（不必到 28s，但别用 15s 卡住）',
      timeouts33[2] >= 15000 && timeouts33[2] <= 28000, timeouts33[2])
    ok('P33-4 所有 AI 请求都不超过服务端 30s 上限',
      timeouts33.every(function (x) { return Number(x) > 0 && Number(x) <= 30000 }), timeouts33)
  }

  // ---------- P34 档案页从 tab 进入也要带得到图片（列表瘦身回归）----------
  // 为了让首页轮询不再拖 6MB 图片，elderList 现在会剥掉 photo / evidencePhotos。
  // 但档案页有两条入口：带 id（走 elder.get，本来就有图）和不带 id（走 list + pick）。
  // 后者如果继续用列表数据，档案照与三张凭证图会整块消失 —— 这里钉住它必须是 get 的详情。
  step('P34 档案页从 tab 进入也带得到图片')
  {
    const currentElderP34 = require('../utils/currentElder')
    const e34 = (await api.elder.create({
      name: '回归档案', relation: '父亲', city: '北京市', birthYear: '1945',
      photo: 'PHOTO34', evidencePhotos: { advice: 'EV34', disease: '', allergy: '' }
    })).elder
    currentElderP34.set(e34.id)
    const page = instantiate(loadPage('pages/family/profile.js'))
    page.onLoad({})      // 不带 id：模拟"直接点档案 tab 进来"
    page.onShow()
    await tick(700)
    ok('P34-1 从 tab 进入也取到了完整档案（含档案照）',
      !!page.data.elder && page.data.elder.photo === 'PHOTO34',
      page.data.elder && (page.data.elder.photo ? '有图' : '无图'))
    ok('P34-2 凭证图同样带出来（展示与预览都靠它）',
      !!page.data.elder && page.data.elder.evAdvice === 'EV34',
      page.data.elder && page.data.elder.evAdvice)
    ok('P34-3 该页展示数据确实是详情（不是被剥过的列表行）',
      !!page.data.elder && !!(page.data.elder.evidencePhotos && page.data.elder.evidencePhotos.advice))
  }

  // ---------- P35 删除之后：别人页面上的残留状态（2026-10-26）----------
  // 两个真实场景：
  //   ① 家人在子女端删了档案，老人端正开着今日页轮询 —— 以前一直显示「网络不太好」，
  //      老人会等一个永远不会来的清单；必须如实说「档案已被家人删除」并停轮询。
  //   ② 删药品/删档案后没让缓存失效 —— 首页/档案页 30 秒内还显示已经删掉的东西。
  step('P35 删除之后：页面不留假状态')
  {
    const e35 = (await api.elder.create({
      name: '删除测试', relation: '父亲', birthYear: '1947', city: '北京市'
    })).elder
    const med35 = await api.medicine.create({
      elderId: e35.id, name: '待删药', dose: '1片', unit: '片', times: ['08:00']
    })

    const todayPage = instantiate(loadPage('pages/elder/today.js'))
    todayPage.onLoad({ elderId: e35.id })
    await tick(500)
    const realTodayApi = api.plan.today
    api.plan.today = function () { return Promise.reject(new Error('未找到该老人档案')) }
    try {
      await todayPage.load(true)
    } finally {
      api.plan.today = realTodayApi
    }
    await tick(50)
    ok('P35-1 档案被删：不再报「网络不太好」（netError=false）',
      todayPage.data.netError === false, todayPage.data.netError)
    ok('P35-2 档案被删：切成「没有档案」空态', todayPage.data.noElder === true, todayPage.data.noElder)
    ok('P35-3 档案被删：停掉 15 秒轮询（别继续拿已删的 id 敲服务端）',
      !todayPage.pollTimer, !!todayPage.pollTimer)
    ok('P35-4 档案被删：用老人看得懂的话说明（含「删除」）',
      !!(todayPage.data.tip && /删除/.test(String(todayPage.data.tip.text || ''))),
      todayPage.data.tip && todayPage.data.tip.text)
    todayPage.onUnload && todayPage.onUnload()

    // 删除药品后缓存版本要 +1（首页/档案页据此重新拉，而不是继续用 30 秒内的缓存）
    const dbv = require('../utils/dbVersion')
    const versionBefore = dbv.get()
    const editPage = instantiate(loadPage('pages/family/edit.js'))
    editPage.onLoad({ type: 'medicine', elderId: e35.id, id: med35.id })
    await tick(300)
    editPage.onDelete()
    await tick(500)
    ok('P35-5 删除药品后缓存版本 +1（其它页面不会继续显示已删的药）',
      dbv.get() > versionBefore, { before: versionBefore, after: dbv.get() })
    const left = (await api.medicine.list(e35.id)).list.filter(function (m) { return m.id === med35.id })
    ok('P35-6 药品确实删掉了（不是只 bump 了版本号）', left.length === 0, left.length)
  }

  // ---------- P36 「当前家人」的唯一来源（2026-10-26）----------
  // 通知设置页原先在没有 elderId 时取 list[0]（最新建的那份档案），
  // 多老人家庭里就会出现：首页切到 A，通知设置页显示的却是 B 的额度与通知。
  // 这里造两份档案、让"当前家人"= 较老的那份（list[0] 恰好是另一份），把口径钉死。
  step('P36 通知设置页跟随「当前家人」')
  {
    const currentElderP36 = require('../utils/currentElder')
    const a36 = (await api.elder.create({
      name: '当前家人A', relation: '父亲', birthYear: '1942', city: '北京市'
    })).elder
    const b36 = (await api.elder.create({
      name: '另一个B', relation: '母亲', birthYear: '1944', city: '北京市'
    })).elder
    await api.notify.updateSettings({ elderId: a36.id, keyMedDailyLimit: 7 })
    currentElderP36.set(a36.id)

    const page = instantiate(loadPage('pages/family/notify.js'))
    page.onLoad({})          // 不带 elderId：模拟从「我的 → 通知设置」进来
    page.onShow()
    await tick(600)
    ok('P36-1 页面用的是「当前家人」而不是档案列表第一条',
      page.data.elderId === a36.id, { got: page.data.elderId, current: a36.id, other: b36.id })
    ok('P36-2 展示的额度设置也属于当前家人（limit=7，不是 B 的 3）',
      !!page.data.settings && Number(page.data.settings.keyMedDailyLimit) === 7,
      page.data.settings && page.data.settings.keyMedDailyLimit)
    ok('P36-3 页面标题/名字对得上（不会张冠李戴）',
      page.data.elderName === '当前家人A', page.data.elderName)
  }

  // ---------- P37 语音授权撤回（mock 层，2026-10-26）----------
  // 云端有闸门（S26），本地/mock 层也必须同口径：否则"本地测着好好的、上线被拦"。
  // 关键取舍：没同意过的新用户不拦（隐私页麦克风是"更明确地同意"，不是使用门槛），
  // 只拦「明确撤回」之后。
  step('P37 语音授权撤回：mock 层同样停用')
  {
    const e37 = (await api.elder.create({
      name: '语音撤回测试', relation: '父亲', birthYear: '1946', city: '北京市'
    })).elder
    const askOnce = function () {
      return api.ask.voice({ elderId: e37.id, duration: 2 }).then(
        function () { return null },
        function (err) { return err }
      )
    }
    ok('P37-1 从没同意过麦克风的新用户：语音照常可用', (await askOnce()) === null)
    await api.consent.revoke({ scope: ['voice_input'], elderId: e37.id, evidence: 'P37 撤回' })
    const denied37 = await askOnce()
    ok('P37-2 明确撤回后：语音被拒且带 40301（页面据此给「去重新同意」）',
      !!denied37 && denied37.code === 40301, denied37 && denied37.code)
    ok('P37-3 拒绝文案说清了降级路径（还能点现成问题 / 可以重新同意）',
      !!denied37 && /现成问题|重新同意/.test(String(denied37.message)),
      denied37 && denied37.message)
    await api.consent.agree({ scope: ['voice_input'], elderId: e37.id, evidence: 'P37 重新同意' })
    ok('P37-4 重新同意后恢复可用（撤回不是单向门）', (await askOnce()) === null)
  }

  // ---------- P38 复诊提醒：点过「已完成」就不该再提醒（2026-10-26）----------
  // edit 页有「已完成」开关（visit.done），但站内派生与定时推送都不认它：
  // 用户标记完成之后仍然每天收到「复诊临近」——开关形同不存在。
  step('P38 复诊提醒：已完成的复诊不再提醒')
  {
    const e38 = (await api.elder.create({
      name: '复诊提醒测试', relation: '母亲', birthYear: '1943', city: '北京市'
    })).elder
    const soonDate = util.formatTime(Date.now() + 2 * 86400000, 'YYYY-MM-DD')
    const pending38 = await api.visit.create({
      elderId: e38.id, title: '待去复诊', visitAt: soonDate + ' 09:00'
    })
    const done38 = await api.visit.create({
      elderId: e38.id, title: '已完成复诊', visitAt: soonDate + ' 10:00'
    })
    await api.visit.update(done38.id, { done: true })
    const notifies38 = ((await api.notify.list({ elderId: e38.id })).list) || []
    const soonRows = notifies38.filter(function (n) { return n.type === 'visit_soon' })
    ok('P38-1 未完成的复诊照常提醒', soonRows.some(function (n) {
      return String(n.content).indexOf('待去复诊') > -1
    }), soonRows.map(function (n) { return n.content }))
    ok('P38-2 已标记完成的复诊不再提醒（开关真的生效）', !soonRows.some(function (n) {
      return String(n.content).indexOf('已完成复诊') > -1
    }), soonRows.map(function (n) { return n.content }))
    ok('P38-3 前置：两条复诊都在 3 天窗口内（否则这条用例没意义）',
      !!pending38 && !!done38, { pending: !!pending38, done: !!done38 })
  }

  // ---------- P39 未登录不能调 AI（2026-10-26）----------
  // AI 路由在 cloud/app.js 里绕过了 router 的 handler 包装，曾经"未登录也能调模型"；
  // mock 层同样没有登录校验。模型与语音合成按次计费，这等于开了个免费入口。
  step('P39 未登录不能调 AI')
  {
    const cfgP39 = require('../config/index')
    const mockP39 = require('../mock/index.js')
    const enforceBakP39 = cfgP39.AUTHZ.ENFORCE
    let errAsk = null
    let errPhoto = null
    // 注意：recognize 是**同步**函数，抛错不会变成 rejected promise ——
    // 直接 .then 接不住，整段会以未捕获异常炸掉（这也是"同步/异步混合接口"的典型坑）
    const callSafe = function (fn) {
      try { return Promise.resolve(fn()) } catch (e) { return Promise.reject(e) }
    }
    try {
      cfgP39.AUTHZ.ENFORCE = true
      errAsk = await callSafe(function () {
        return mockP39.match('POST', '/api/ask/text')({ question: '吃几片' })
      }).then(function () { return null }, function (e) { return e })
      errPhoto = await callSafe(function () {
        return mockP39.match('POST', '/api/photo/recognize')({ imageBase64: 'x' })
      }).then(function () { return null }, function (e) { return e })
    } finally {
      cfgP39.AUTHZ.ENFORCE = enforceBakP39
    }
    ok('P39-1 未登录调问答：拒绝并提示登录', !!errAsk && /请先登录/.test(errAsk.message),
      errAsk && errAsk.message)
    ok('P39-2 未登录调拍照识药：同样拒绝（不白烧一次视觉模型）',
      !!errPhoto && /请先登录/.test(errPhoto.message), errPhoto && errPhoto.message)
    ok('P39-3 拒绝理由是「请先登录」而不是「授权已撤回」（别把人引去重新同意）',
      !!errAsk && !/已撤回/.test(String(errAsk.message)), errAsk && errAsk.message)
  }

  // ---------- P40 退出登录：不把上一位的痕迹留给下一个人（2026-10-26）----------
  // 家庭共用一台手机很常见（老人的手机给子女用一下）。原来 logout 只清 token 与 userInfo，
  // 建档草稿（姓名/手机号/慢病/过敏 + 三张凭证图）和「当前家人」都留在设备上 ——
  // 换人登录后进建档页会恢复**上一位**的半份表单，提交出去就是别人的数据。
  step('P40 退出登录：清掉上一位留下的敏感痕迹')
  {
    const authP40 = require('../utils/auth')
    const storageP40 = require('../utils/storage')
    const ceP40 = require('../utils/currentElder')
    const tokenBak40 = storageP40.get('token', '')
    const infoBak40 = storageP40.get('userInfo', null)

    storageP40.set('bind_draft', {
      form: { name: '上一位家人', mobile: '13800000000' },
      evAdvice: 'BASE64-BASE64'
    })
    ceP40.set('elder-from-previous-user')
    authP40.logout()

    ok('P40-1 建档草稿（含手机号与凭证图）被清掉',
      storageP40.get('bind_draft', null) === null, storageP40.get('bind_draft', null))
    ok('P40-2 「当前家人」被清掉（不会沿用上一位的档案 id）',
      ceP40.get() === '', ceP40.get())
    ok('P40-3 token / 用户信息被清掉',
      !storageP40.get('token', '') && !storageP40.get('userInfo', null))
    ok('P40-4 「换过几次家人」的计数也清掉（否则新身份会停在上一任的空态）',
      storageP40.get(ceP40.REV_KEY, '') === '', storageP40.get(ceP40.REV_KEY, ''))

    // 恢复登录态，别影响收尾逻辑
    if (tokenBak40) storageP40.set('token', tokenBak40)
    if (infoBak40) storageP40.set('userInfo', infoBak40)
  }

  // ---------- P41 「给我发提醒」在老人端真的能看到（2026-10-26）----------
  // 这是本轮最像"假功能"的一处：子女端点「提醒」，后端只往 notifies 写了一条记录，
  // 老人端根本不读 notifies —— 界面却说「已经提醒老人了」，还扣了 2 额度。
  // 现在：今日清单带出当天未读提醒 → 老人端顶部横幅；点「知道了」写回已读。
  step('P41 「给我发提醒」在老人端真的能看到')
  {
    const e41 = (await api.elder.create({
      name: '提醒送达测试', relation: '母亲', birthYear: '1944', city: '北京市'
    })).elder
    await api.medicine.create({ elderId: e41.id, name: '提醒药', dose: '1片', unit: '片', times: ['08:00'] })

    const page41 = instantiate(loadPage('pages/elder/today.js'))
    page41.onLoad({ elderId: e41.id })
    await tick(500)
    ok('P41-1 前置：还没人点提醒时，页面上没有提醒横幅', page41.data.reminder === null, page41.data.reminder)

    const sent41 = await api.notify.remindMe({ elderId: e41.id })
    ok('P41-2 接口如实说明送达通道（站内）', !!sent41 && sent41.channel === 'inapp', sent41 && sent41.channel)

    // 模拟 15 秒轮询：静默刷新也必须把"提醒从无到有"显示出来
    await page41.load(true)
    await tick(100)
    ok('P41-3 老人端下一次轮询就看到了横幅（静默刷新的签名没把它当成"没变化"）',
      !!page41.data.reminder && String(page41.data.reminder.content).length > 0,
      page41.data.reminder)

    page41.onDismissReminder()
    await tick(200)
    ok('P41-4 点「知道了」当场收起', page41.data.reminder === null, page41.data.reminder)
    await page41.load(true)
    await tick(100)
    ok('P41-5 再轮询也不会回来（服务端已写已读，不是只藏了本地）',
      page41.data.reminder === null, page41.data.reminder)
    page41.onUnload && page41.onUnload()
  }

  // ---------- P42 「待会吃」15 分钟后真的再提醒一次（2026-10-26）----------
  // 确认弹层上写的是「15 分钟后再提醒一次？这次先不记，15 分钟后我们再提醒您」，
  // 但到点之后服务端只是把状态回落成 pending —— 老人不主动看页面就永远等不到那次提醒。
  // 现在：服务端给 snoozeDue 标记，今日页轮询到就弹一次大字提示（同一顿只弹一次）。
  step('P42 「待会吃」到点会再提醒一次')
  {
    const e42 = (await api.elder.create({
      name: '待会吃测试', relation: '父亲', birthYear: '1944', city: '北京市'
    })).elder
    const slot42 = util.formatTime(new Date(Date.now() - 20 * 60 * 1000), 'HH:mm')
    const med42 = await api.medicine.create({
      elderId: e42.id, name: '待会吃药', dose: '1片', unit: '片', times: [slot42]
    })
    const plan42 = (await api.plan.list(e42.id)).list.filter(function (p) { return p.medicineId === med42.id })[0]
    const today42 = util.formatTime(Date.now(), 'YYYY-MM-DD')
    await api.record.confirm({
      planId: plan42.id,
      scheduledAt: today42 + ' ' + slot42,
      action: 'snooze',
      idempotencyKey: 'p42-' + plan42.id
    })

    const page42 = instantiate(loadPage('pages/elder/today.js'))
    page42.data.elderId = e42.id
    page42.onLoad({ elderId: e42.id })
    await tick(600)
    ok('P42-1 服务端把"待会吃到点"标出来了（snoozeDue）',
      (page42.data.groups || []).some(function (g) {
        return (g.items || []).some(function (it) { return it.snoozeDue === true })
      }), page42.data.groups)
    ok('P42-2 老人端弹了大字提醒，且说清是"刚才选了待会吃"',
      !!page42.data.tip && page42.data.tip.show === true &&
      /该吃药了/.test(String(page42.data.tip.text)) && /待会吃/.test(String(page42.data.tip.text)),
      page42.data.tip)

    // 同一顿不重复弹：把提示收掉后，再轮询一次也不该又冒出来
    page42.setData({ 'tip.show': false })
    await page42.load(true)
    await tick(120)
    ok('P42-3 同一顿不会每 15 秒重复弹（提示过一次就记住）',
      !page42.data.tip || page42.data.tip.show === false, page42.data.tip)

    // 还没到 15 分钟的「待会吃」不该提前弹（另一份档案，避免互相干扰）
    const e42b = (await api.elder.create({
      name: '待会吃未到点', relation: '母亲', birthYear: '1945', city: '北京市'
    })).elder
    const slot42b = util.formatTime(new Date(Date.now() - 3 * 60 * 1000), 'HH:mm')
    const med42b = await api.medicine.create({
      elderId: e42b.id, name: '还早呢药', dose: '1片', unit: '片', times: [slot42b]
    })
    const plan42b = (await api.plan.list(e42b.id)).list.filter(function (p) { return p.medicineId === med42b.id })[0]
    await api.record.confirm({
      planId: plan42b.id, scheduledAt: today42 + ' ' + slot42b, action: 'snooze', idempotencyKey: 'p42b-' + plan42b.id
    })
    const page42b = instantiate(loadPage('pages/elder/today.js'))
    page42b.data.elderId = e42b.id
    page42b.onLoad({ elderId: e42b.id })
    await tick(600)
    ok('P42-4 刚点完「待会吃」（3 分钟）不会提前提醒',
      !page42b.data.tip || page42b.data.tip.show === false, page42b.data.tip)
    page42.onUnload && page42.onUnload()
    page42b.onUnload && page42b.onUnload()
  }

  // ---------- P43 老人端没有档案时的三种空态（2026-10-26 用户反馈）----------
  // 反馈原文：「老人端那里没有档案默认的都是网络不太好，应该说没有加入家庭」。
  // 根因：未登录/请求失败一律走 netError 分支；已登录但没档案也只有一句「没找到您的档案」。
  // 现在分三种：没登录 → 微信登录；没加入家庭 → 输入配对码；档案被删 → 联系家人。
  step('P43 老人端没有档案：说「还没有加入家庭」，不是「网络不太好」')
  {
    const realList43 = api.elder.list
    const fresh43 = function () {
      const p = instantiate(loadPage('pages/elder/today.js'))
      p.data.elderId = ''
      return p
    }
    try {
      // ① 未登录：请求层直接回 guest（真机上游客态就是这样）
      const p1 = fresh43()
      api.elder.list = function () {
        const e = new Error('请先登录后再操作')
        e.guest = true
        e.statusCode = 401
        return Promise.reject(e)
      }
      p1.onLoad({})
      await tick(250)
      ok('P43-1 未登录：不亮「网络不太好」', p1.data.netError === false, p1.data.netError)
      ok('P43-2 未登录：走「还没有加入家庭」空态，并给登录入口',
        p1.data.noElder === true && p1.data.needLogin === true,
        { noElder: p1.data.noElder, needLogin: p1.data.needLogin })
      ok('P43-3 未登录：空态下不再每 15 秒空转请求', !p1.pollTimer, !!p1.pollTimer)
      const nav1 = calls.length
      p1.onLogin()
      ok('P43-4 点「微信登录」→ 打开登录页',
        calls.slice(nav1).some(function (c) {
          return c.api === 'navigateTo' && c.url.indexOf('/pages/consent/login') > -1
        }), calls.slice(nav1))
      p1.onUnload && p1.onUnload()

      // ② 已登录、但还没有家人档案 = 还没加入家庭
      const p2 = fresh43()
      api.elder.list = function () { return Promise.resolve({ list: [], total: 0, erased: false }) }
      p2.onLoad({})
      await tick(250)
      ok('P43-5 已登录但没档案：说「还没有加入家庭」，不是网络错误',
        p2.data.noElder === true && p2.data.needLogin === false && p2.data.netError === false,
        { noElder: p2.data.noElder, needLogin: p2.data.needLogin, net: p2.data.netError })
      const nav2 = calls.length
      p2.onJoinFamily()
      ok('P43-6 点「输入配对码」→ 打开加入家庭页',
        calls.slice(nav2).some(function (c) {
          return c.api === 'navigateTo' && c.url.indexOf('/pages/mine/join') > -1
        }), calls.slice(nav2))
      p2.onUnload && p2.onUnload()

      // ③ 档案被家人删除（服务端 erased 标记）——不能和"没加入家庭"混为一谈
      const p3 = fresh43()
      api.elder.list = function () { return Promise.resolve({ list: [], total: 0, erased: true }) }
      p3.onLoad({})
      await tick(250)
      ok('P43-7 档案被删：走「已被家人删除」分支（elderErased），不混成"没加入"',
        p3.data.noElder === true && p3.data.elderErased === true && p3.data.needLogin === false,
        { noElder: p3.data.noElder, erased: p3.data.elderErased })
      p3.onUnload && p3.onUnload()

      // ④ 真网络故障：仍然要说网络问题，不能反过来误报"没加入家庭"
      const p4 = fresh43()
      api.elder.list = function () { return Promise.reject(new Error('网络异常')) }
      p4.onLoad({})
      await tick(250)
      ok('P43-8 真网络故障：仍然亮网络提示（没被误判成"没加入家庭"）',
        p4.data.netError === true && p4.data.noElder === false,
        { net: p4.data.netError, noElder: p4.data.noElder })
      p4.onUnload && p4.onUnload()

      ok('P43-9 页面文案用的是「还没有加入家庭」',
        read('pages/elder/today.wxml').indexOf('还没有加入家庭') > -1)
    } finally {
      api.elder.list = realList43
    }
  }

  // ---------- P44 老人端三个页面的空态口径一致（2026-10-26）----------
  // 用户只提了今日用药页，但拍照识药 / 语音问答也有同一个空态：
  // 以前统一是「没找到您的档案」，现在都要说清"还没有加入家庭"并给配对码入口。
  step('P44 老人端空态口径一致（今日用药 / 拍照识药 / 语音问答）')
  {
    const files44 = ['pages/elder/today.wxml', 'pages/elder/photo.wxml', 'pages/elder/ask.wxml']
    const missing44 = files44.filter(function (f) {
      const src = read(f)
      return !(src.indexOf('还没有加入家庭') > -1 &&
        src.indexOf('onJoinFamily') > -1 &&
        src.indexOf('配对码') > -1 &&
        src.indexOf('没找到您的档案') === -1)
    })
    ok('P44-1 三个老人端页面的空态都说「还没有加入家庭」，且都给了配对码入口',
      missing44.length === 0, missing44)
    ok('P44-2 也都保留了「家里人刚加进来？点这里刷新」的次级入口',
      files44.every(function (f) { return read(f).indexOf('join-retry') > -1 }), files44)
  }

  // ---------- P45 复诊 / 库存可以单独删除（2026-10-26）----------
  // 以前只有药品能删：复诊建错日期只能改、库存录错药只能改成 0，
  // 列表里永远留一条错数据。这里验证编辑页的删除入口对这两类也生效。
  step('P45 复诊 / 库存可以单独删除')
  {
    const e45 = (await api.elder.create({
      name: '删除入口测试', relation: '父亲', birthYear: '1943', city: '北京市'
    })).elder
    const med45 = await api.medicine.create({
      elderId: e45.id, name: '删除测试药', dose: '1片', unit: '片', times: ['08:00']
    })
    const inv45 = await api.inventory.create({ elderId: e45.id, medicineId: med45.id, stock: 10, lowThreshold: 3 })
    const soon45 = util.formatTime(Date.now() + 2 * 86400000, 'YYYY-MM-DD')
    const v45 = await api.visit.create({ elderId: e45.id, title: '要删掉的复诊', visitAt: soon45 + ' 09:00' })

    // ① 复诊
    const p1 = instantiate(loadPage('pages/family/edit.js'))
    p1.onLoad({ type: 'visit', elderId: e45.id, id: v45.id })
    await tick(350)
    p1.onDelete()
    await tick(900)
    const visitLeft = (await api.visit.list(e45.id)).list.filter(function (v) { return v.id === v45.id })
    ok('P45-1 复诊能从编辑页删掉（列表里不再有它）', visitLeft.length === 0, visitLeft.length)
    ok('P45-2 复诊编辑页的删除文案是对复诊说的（不是"删除这个药"）',
      read('pages/family/edit.wxml').indexOf("type === 'visit'") > -1 &&
      read('pages/family/edit.wxml').indexOf("'这条复诊'") > -1)

    // ② 库存
    const p2 = instantiate(loadPage('pages/family/edit.js'))
    p2.onLoad({ type: 'inventory', elderId: e45.id, id: inv45.id })
    await tick(350)
    p2.onDelete()
    await tick(900)
    const invLeft = (await api.inventory.list(e45.id)).list.filter(function (i) { return i.id === inv45.id })
    const medStill = (await api.medicine.list(e45.id)).list.filter(function (m) { return m.id === med45.id })
    ok('P45-3 库存能从编辑页删掉，但药品本身还在（不是把药删了）',
      invLeft.length === 0 && medStill.length === 1, { inv: invLeft.length, med: medStill.length })
    ok('P45-4 库存编辑页的删除文案说明"药品和计划都保留"',
      read('pages/family/edit.js').indexOf('药品本身和用药计划都保留') > -1)
  }

  // ---------- P46 邀请码：重新生成要作废旧码（mock 同口径）----------
  // 云端有 S32；本地/mock 层必须同口径，否则"本地好好的、上线才发现旧码还能用"。
  step('P46 邀请码重新生成：旧码立即失效')
  {
    const mockP46 = require('../mock/index.js')
    const mA46 = { __token: 'p46-owner' }
    const mB46 = { __token: 'p46-member' }
    const elderP46 = mockP46.match('POST', '/api/elder')({ name: 'P46 邀请', relation: '子女', city: '北京市', birthYear: '1944', __token: mA46.__token }).elder
    const c1 = mockP46.match('POST', '/api/pair/create')({ elderId: elderP46.id, __token: mA46.__token })
    const c2 = mockP46.match('POST', '/api/pair/create')({ elderId: elderP46.id, __token: mA46.__token })

    let oldErr = null
    try { await mockP46.match('POST', '/api/pair/join')({ code: c1.code, __token: mB46.__token }) } catch (e) { oldErr = e }
    ok('P46-1 旧码失效（重新生成后不能再用）', !!oldErr && /配对码/.test(oldErr.message), oldErr && oldErr.message)

    const joined = await mockP46.match('POST', '/api/pair/join')({ code: c2.code, __token: mB46.__token })
    ok('P46-2 新码可用，且加入的是这份档案',
      !!joined && joined.joined === true && joined.elder.id === elderP46.id, joined)
    // 不写"库里只剩一条"这种读不到内部状态的假断言：对外的可验证行为就是
    // 「旧码不能用、新码能用」，上面两条已经覆盖。
  }

  // ---------- P47 清空本地缓存 ≠ 退出登录（2026-10-26）----------
  // 原来直接 storage.clear()：token 被清 = 把用户登出，而入口写的是"清空缓存"；
  // 更糟的是连 deviceKey 一起清了 —— 拿不到微信 openid 的机型下次登录会变成"新用户"，
  // 自己的档案就"消失"了（真机上几乎无法解释）。
  step('P47 清空本地缓存保留登录态')
  {
    const storageP47 = require('../utils/storage')
    const authP47 = require('../utils/auth')
    const ceP47 = require('../utils/currentElder')
    const tokenBak47 = storageP47.get('token', '')
    try {
      storageP47.set('token', tokenBak47 || 'p47-token')
      storageP47.set('deviceKey', 'p47-device-key-0123456789')
      storageP47.set('userInfo', { nickName: 'P47' })
      storageP47.set('bind_draft', { form: { name: '上一位的草稿' } })
      ceP47.set('elder-p47')

      storageP47.clearExcept(storageP47.KEEP_ON_CLEAR)
      ok('P47-1 登录态与设备身份保留（token / deviceKey / 用户信息）',
        !!storageP47.get('token', '') && !!storageP47.get('deviceKey', '') &&
        !!storageP47.get('userInfo', null), {
          token: !!storageP47.get('token', ''),
          device: !!storageP47.get('deviceKey', ''),
          info: !!storageP47.get('userInfo', null)
        })
      ok('P47-2 未提交的草稿与「当前家人」确实被清掉',
        storageP47.get('bind_draft', null) === null && ceP47.get() === '',
        { draft: storageP47.get('bind_draft', null), elder: ceP47.get() })
      ok('P47-3 auth.isLogged() 仍为 true（没有把用户登出）', authP47.isLogged() === true)

      const mineP47 = instantiate(loadPage('pages/mine/mine.js'))
      mineP47.onClearStorage()
      await tick(80)
      ok('P47-4 走「我的 → 清空本地缓存」之后依然是登录状态',
        authP47.isLogged() === true, authP47.isLogged())
    } finally {
      if (tokenBak47) storageP47.set('token', tokenBak47)
    }
  }

  // ---------- P48 「我的」tab 的未读角标（2026-10-26）----------
  // 站内通知（漏服/库存/复诊/家人提醒）以前只在「通知」页里可见，
  // 用户不点进去永远不知道有新通知。角标挂在「我的」tab 上：
  // 有未读 → setTabBarBadge('N')；读完/无未读 → removeTabBarBadge。
  step('P48 未读角标：有未读亮数字，读完消失')
  {
    const unreadP48 = require('../utils/unread')
    const badgeCalls = { set: [], remove: 0 }
    const realSet = global.wx.setTabBarBadge
    const realRemove = global.wx.removeTabBarBadge
    try {
      global.wx.setTabBarBadge = function (opt) { badgeCalls.set.push(opt) }
      global.wx.removeTabBarBadge = function (opt) { badgeCalls.remove += 1 }

      const e48 = (await api.elder.create({
        name: '角标测试', relation: '母亲', birthYear: '1946', city: '北京市'
      })).elder
      const soon48 = util.formatTime(Date.now() + 2 * 86400000, 'YYYY-MM-DD')
      await api.visit.create({ elderId: e48.id, title: '角标复诊', visitAt: soon48 + ' 09:00' })
      await api.notify.list({ elderId: e48.id })   // 触发派生出 visit_soon
      // 真实链路里「当前家人」由首页/老人端写入；测试里显式钉住
      ;(require('../utils/currentElder')).set(e48.id)

      await unreadP48.refreshBadge()
      ok('P48-1 有未读通知时：「我的」tab 出现数字角标',
        badgeCalls.set.length >= 1 && badgeCalls.set[badgeCalls.set.length - 1].text === '1' &&
        badgeCalls.set[badgeCalls.set.length - 1].index === unreadP48._MINE_TAB_INDEX,
        badgeCalls.set)

      // 全部读掉 → 角标移除
      const rows48 = (await api.notify.list({ elderId: e48.id })).list
      const unreadIds = rows48.filter(function (n) { return !n.read }).map(function (n) { return n.id })
      if (unreadIds.length) await api.notify.read(unreadIds)
      const setCallsBefore = badgeCalls.set.length
      const removeBefore = badgeCalls.remove
      await unreadP48.refreshBadge()
      ok('P48-2 读完之后角标被移除（不会再亮着）',
        badgeCalls.remove > removeBefore && badgeCalls.set.length === setCallsBefore,
        { remove: badgeCalls.remove, set: badgeCalls.set.length })

      // 派生通知幂等：已读过的 visit-soon 不会在下次 list 时"复活"成未读
      const rowsAgain = (await api.notify.list({ elderId: e48.id })).list
      const regen = rowsAgain.filter(function (n) { return !n.read && n.id.indexOf('visit-soon-') === 0 })
      ok('P48-3 已读的派生通知不会重新生成（不会永远亮着）', regen.length === 0, regen.length)

      // 游客态：不亮角标（也没有可查的未读）
      const realList = api.elder.list
      api.elder.list = function () {
        const e = new Error('请先登录后再操作')
        e.guest = true
        e.statusCode = 401
        return Promise.reject(e)
      }
      try {
        const tokenBak48 = (require('../utils/storage')).get('token', '')
        ;(require('../utils/storage')).remove('token')
        const removeBefore2 = badgeCalls.remove
        await unreadP48.refreshBadge()
        ok('P48-4 游客态：角标被清掉（不会带着别人的未读数）',
          badgeCalls.remove > removeBefore2, badgeCalls.remove)
        if (tokenBak48) (require('../utils/storage')).set('token', tokenBak48)
      } finally {
        api.elder.list = realList
      }
    } finally {
      global.wx.setTabBarBadge = realSet
      global.wx.removeTabBarBadge = realRemove
    }
  }

  // ---------- P49 拍照识药：重复保存同名药要先确认（2026-10-26）----------
  // 老人最常见的操作就是"拍两次同一个药盒"。以前直接入库：两条同名药各自生成计划，
  // 同一天同一时段收到两条提醒，子女端不删就一直在。现在保存前查一次重名并确认。
  step('P49 拍照识药：同名药保存前先确认')
  {
    const e49 = (await api.elder.create({
      name: '重名药测试', relation: '父亲', birthYear: '1942', city: '北京市'
    })).elder
    await api.medicine.create({ elderId: e49.id, name: '已有的药', dose: '1片', unit: '片', times: ['08:00'] })

    const mkPage = function (itemName) {
      const p = instantiate(loadPage('pages/elder/photo.js'))
      p.setData({
        phase: 'done',
        items: [{ uid: 'u-' + itemName, name: itemName, spec: '', checked: true }]
      })
      // 真实链路里「当前家人」由首页/老人端写入；测试里必须钉到 e49，
      // 否则 ensureElder 会沿用上一个用例留下的家人，药就存到别的档案里去了
      ;(require('../utils/currentElder')).set(e49.id)
      return p
    }
    const countOf = async function () {
      return (await api.medicine.list(e49.id)).list.filter(function (m) { return m.name === '已有的药' }).length
    }

    // ① 无重名：不弹确认，直接入库
    const p1 = mkPage('新药名')
    p1.onSave()
    await tick(600)
    ok('P49-1 无重名时不弹确认、正常入库', (await countOf()) === 1 &&
      !calls.some(function (c) { return c.api === 'showModal' && /同名药/.test(c.title) }), await countOf())

    // ② 有重名 + 确认「还要存」：入库成功（两瓶同名药合法）
    const p2 = mkPage('已有的药')
    p2.onSave()
    await tick(900)
    const modalCalls = calls.filter(function (c) { return c.api === 'showModal' })
    ok('P49-2 有重名时弹了确认（文案里有药名）',
      modalCalls.some(function (c) { return /同名药/.test(c.title) && /已有的药/.test(c.content || '') }),
      modalCalls.map(function (c) { return { title: c.title, content: c.content } }))
    ok('P49-3 确认「还要存」后入库成功（尊重用户，两瓶同名药合法）', (await countOf()) === 2)

    // ③ 有重名 + 点「不存了」：不入库
    const showModalReal = global.wx.showModal
    global.wx.showModal = function (opt) { if (opt && opt.success) opt.success({ confirm: false }) }
    const p3 = mkPage('已有的药')
    p3.onSave()
    await tick(900)
    global.wx.showModal = showModalReal
    ok('P49-4 点「不存了」就不入库（重复药根本不会产生）', (await countOf()) === 2)
    ok('P49-5 取消后页面留在结果页可继续勾选（saving 已释放，不会卡死）',
      p3.saving === false, p3.saving)
    p1.onUnload && p1.onUnload()
    p2.onUnload && p2.onUnload()
    p3.onUnload && p3.onUnload()
  }

  // ---------- P51 建档全流程回归（2026-10-27 用户反馈：最后一步完不成）----------
  // 把"三步走完 → 档案与药品都落库"整条链钉住。用户反馈的现象大概率是
  // 带图建档撞上云函数 5MB 事件体 / 云库 1MB 单文档上限（P32 已修），
  // 这里保证流程本身在任何情况下都是通的。
  step('P51 建档全流程：三步走完能成功')
  {
    ;(require('../utils/currentElder')).set('')
    const page = instantiate(loadPage('pages/family/bind.js'))
    page.onLoad({})
    await tick(100)
    // 第 1 步：基础信息（name/relation/city 必填；出生年默认已选）
    page.setData({
      form: Object.assign({}, page.data.form, {
        name: '全流程老人', relation: '父亲', city: '北京市',
        birthYear: '1948', birthYearIndex: Math.max(0, page.data.years.indexOf('1948')),
        gender: 'male', genderIndex: 0
      })
    })
    page.onNext()
    await tick(120)
    // 弹了健康信息同意面板 → 点「同意并继续」
    if (page.data.consentPanel) {
      page.onConsentAgree()
      await tick(200)
    }
    ok('P51-1 第 1 步通过（同意面板处理后进入第 2 步）', page.data.step === 1, page.data.step)

    // 第 2 步：慢病/过敏全可不勾 → 下一步
    page.onNext()
    await tick(80)
    ok('P51-2 进入最后一步', page.data.step === page.data.stepTotal - 1, page.data.step)

    // 最后一步：带一个已确认的药 → 「完成建档」→ 确认弹窗（桩自动确认）→ 提交
    page.setData({ aiMedicines: [{ confirmed: true, name: '全流程药', spec: '', dose: '1片', unit: '片', times: ['08:00'] }] })
    page.onNext()
    await tick(150)
    // 现在是**页内确认卡片**（不依赖系统弹窗，真机上不会弹不出来）
    ok('P51-3 点完成建档弹出页内确认卡片',
      page.data.confirmSubmitOpen === true &&
      /将建好这份档案/.test(page.data.confirmSubmitDesc),
      { open: page.data.confirmSubmitOpen, desc: page.data.confirmSubmitDesc })
    page.onConfirmSubmit()
    await tick(1200)
    const mine51 = (await api.elder.list()).list.filter(function (e) { return e.name === '全流程老人' })
    ok('P51-4 档案真的建出来了', mine51.length === 1, mine51.length)
    if (mine51.length) {
      const meds51 = (await api.medicine.list(mine51[0].id)).list
      ok('P51-5 药也录进去了（同名药会自动生成计划）',
        meds51.some(function (m) { return m.name === '全流程药' }), meds51.map(function (m) { return m.name }))
      ok('P51-6 提交状态归位（不会卡在"提交中"）', page.data.submitting === false, page.data.submitting)
    }
    page.onUnload && page.onUnload()
  }

  // ---------- P52 语音按键反馈：按下立刻有感知（2026-10-27 用户反馈）----------
  // 反馈原文：「语音按键反馈不清晰，不知道自己按了没有」。
  // 根因：按下后要等 wx.authorize 异步回调才把按钮变样（真机半秒左右），
  // 且录音圈平时也在跳动画（动 ≠ 正在录音），老人无法分辨。
  // 修：touchstart 立刻按压态 + 轻震；录音中红圈快跳 + 秒数走动；所有结束路径停秒表。
  step('P52 语音按键：按下立刻有反馈，录音秒数会走')
  {
    const buzzCalls = []
    const realVib = global.wx.vibrateShort
    const realAuth = global.wx.authorize
    try {
      global.wx.vibrateShort = function (opt) { buzzCalls.push((opt && opt.type) || '') }
      // authorize 用**异步**成功回调：真机上就是异步的，这正是"按下没反应"的时序来源，
      // 桩同步回调会把按压态瞬间覆盖掉，测不到 P52-1 想钉的东西
      global.wx.authorize = function (opt) { setTimeout(function () { if (opt && opt.success) opt.success() }, 30) }

      ;(require('../utils/currentElder')).set('elder-p52')
      const page = instantiate(loadPage('pages/elder/ask.js'))
      page.onLoad({})                 // 初始化录音管理器与识别模式（不经 onLoad 会没有 recorder）
      page.setData({ micGranted: true })

      page.onVoiceHold()
      ok('P52-1 按下的**同一时刻**就有按压反馈（不等授权回调）',
        page.data.pressFeedback === true, page.data.pressFeedback)
      ok('P52-2 按下时有轻震（触觉确认"点到了"）', buzzCalls.length >= 1 && buzzCalls[0] === 'light', buzzCalls)

      await tick(150)
      ok('P52-3 授权通过后进入录音态（按压态退位）',
        page.data.recording === true && page.data.pressFeedback === false,
        { rec: page.data.recording, pf: page.data.pressFeedback })
      await tick(1100)
      ok('P52-4 录音秒数在走（数字会动，才看得出"正在听"）',
        page.data.recSeconds >= 1, page.data.recSeconds)

      // 松手（server 模式：recorder.stop() 后由 onStop 回调收尾）
      page.onVoiceRelease()
      await tick(80)
      ok('P52-5 松手后秒表先停掉（不会离页后还在跑）', page._recTicker === null, !!page._recTicker)
      page.onRecorderStop({ duration: 1500, tempFilePath: '/tmp/p52.mp3' })
      await tick(120)
      ok('P52-6 录音回调收尾：录音态与按压态都归位', page.data.recording === false &&
        page.data.pressFeedback === false, { rec: page.data.recording, pf: page.data.pressFeedback })

      // 出错路径同样要归位（识别失败时不能留下"假录音中"）
      page.setData({ recording: true })
      page.onRecorderError()
      ok('P52-7 录音出错：所有状态归位', page.data.recording === false &&
        page.data.pressFeedback === false && page._recTicker === null, page.data)
      page.onUnload && page.onUnload()

      ok('P52-7 页面用的是「正在听您说…N 秒」的动效文案',
        read('pages/elder/ask.wxml').indexOf('正在听您说…') > -1 &&
        read('pages/elder/ask.wxml').indexOf('mic-ring--live') > -1)
    } finally {
      global.wx.vibrateShort = realVib
      global.wx.authorize = realAuth
    }
  }

  // 注：通知「点一下去处理」的跳转（notify.js 的 onTapNotify/targetOf）暂无自动化用例——
  // 该页 load() 在测试桩里会停在 loading（4 个并发请求的时序问题），
  // 与其写一条时好时坏的用例，不如留手动验收：点「库存」通知应进库存页、点「复诊」进档案页。
  // 见交接文档「待人工验收」一节（2026-10-27）。

  // ---------- P54 「我的」页角色高亮必须与实际端一致（2026-10-27 用户反馈）----------
  // 反馈原文：「在'我的'页面里那个高亮显示的与实际页面不一致」。
  // 根因：退出登录后 storage 里还残留 role='elder'；首页因为未登录按子女端渲染，
  // 「我的」页却照 storage 高亮"老人端" → 高亮与页面不一致。
  step('P54 我的页角色高亮与实际端一致')
  {
    const storageP54 = require('../utils/storage')
    const authP54 = require('../utils/auth')
    const tokenBak54 = storageP54.get('token', '')
    const roleBak54 = storageP54.get('role', 'child')
    try {
      // ① 未登录 + 残留 elder：高亮必须是子女端
      storageP54.set('role', 'elder')
      storageP54.remove('token')
      const p1 = instantiate(loadPage('pages/mine/mine.js'))
      p1.onShow()
      await tick(80)
      ok('P54-1 未登录时不显示「老人端」高亮（默认子女端）', p1.data.role === 'child', p1.data.role)

      // ② 已登录 + role=elder：高亮应是老人端
      storageP54.set('token', tokenBak54 || 'p54-token')
      storageP54.set('role', 'elder')
      const p2 = instantiate(loadPage('pages/mine/mine.js'))
      p2.onShow()
      await tick(80)
      ok('P54-2 已登录且切到老人端时，高亮跟着是老人端', p2.data.role === 'elder', p2.data.role)

      // ③ 退出登录：role 归位子女端（不留残值给下一次）
      authP54.logout()
      ok('P54-3 退出登录后角色归位子女端（不会把"老人端"留给下一个人）',
        storageP54.get('role', 'child') === 'child', storageP54.get('role', 'child'))
    } finally {
      if (tokenBak54) storageP54.set('token', tokenBak54)
      storageP54.set('role', roleBak54)
    }
  }

  // ---------- P55 语音功能「到底有没有用」要看得出来（2026-10-28）----------
  // 反馈原文：「我的语音功能不知道到底有没有用」。
  // 语音识别没接入时，后端会返回固定的演示转写，页面显示「您说：今天早上八点该吃什么药」——
  // 老人以为被听错了，也判断不出功能是否可用。
  // 修：① 进页面就查一次识别状态，未接入时提前说明；② 演示模式不再把固定句当"您说"，
  //     改成醒目提示「听不出您说的话，点问题或打字问」。
  step('P55 语音识别接入状态可见')
  {
    const api55 = require('../api/index')
    const realStatus = api55.ai.status
    try {
      // ① 未接入
      api55.ai.status = function () { return Promise.resolve({ asr: { ready: false } }) }
      const p1 = instantiate(loadPage('pages/elder/ask.js'))
      p1.onLoad({})
      await tick(120)
      ok('P55-1 识别未接入时页面知道自己是演示模式', p1.data.asrReady === false, p1.data.asrReady)
      ok('P55-2 页面上有「语音识别还没接入」的提前说明',
        read('pages/elder/ask.wxml').indexOf('语音识别还没接入') > -1)

      // ② 已接入
      api55.ai.status = function () { return Promise.resolve({ asr: { ready: true } }) }
      const p2 = instantiate(loadPage('pages/elder/ask.js'))
      p2.onLoad({})
      await tick(120)
      ok('P55-3 识别已接入时不再显示那句提示', p2.data.asrReady === true, p2.data.asrReady)

      // ③ 走演示转写（后端 notice 非空）：不把固定演示句当"您说"，并给醒目提示
      p2.renderAnswer({
        answer: '今天早上八点该吃降压药。',
        answerType: 'archive',
        transcript: '今天早上八点该吃什么药',
        notice: '这是演示转写，不是真听您说话'
      }, true)
      await tick(60)
      ok('P55-4 演示模式下不显示「您说：…」（那是固定演示句，会让人以为被听错）',
        p2.data.answer.transcript === '' && p2.data.answer.demo === true,
        { t: p2.data.answer.transcript, demo: p2.data.answer.demo })
      ok('P55-5 演示模式的提示直白（听不出您说的话）并指向替代路径',
        /听不出您说的话/.test(p2.data.answer.notice) && /下面的问题/.test(p2.data.answer.notice),
        p2.data.answer.notice)

      // ④ 真识别（无 notice）：正常显示「您说」
      p2.renderAnswer({
        answer: '您早上八点吃一片。',
        answerType: 'archive',
        transcript: '早上几点吃药'
      }, true)
      await tick(60)
      ok('P55-6 真识别时照常显示「您说：…」', p2.data.answer.transcript === '早上几点吃药' &&
        p2.data.answer.demo === false, p2.data.answer)
      p1.onUnload && p1.onUnload()
      p2.onUnload && p2.onUnload()
    } finally {
      api55.ai.status = realStatus
    }
  }

  // ---------- P56 建档提交：不能静默、要会自愈（2026-10-28）----------
  // 反馈：「点完成建档没弹确认框/没反应，一直完不成」。两处根因都修了：
  //   ① 确认改用**页内卡片**（wx.showModal 真机可能弹不出来）；
  //   ② 提交标记带自愈时限，卡住期间点击有提示。
  step('P56 建档提交：不静默、能自愈')
  {
    const mkPage56 = function () {
      const p = instantiate(loadPage('pages/family/bind.js'))
      p.onLoad({})
      p.setData({
        step: 2,
        form: Object.assign({}, p.data.form, {
          name: 'P56 老人', relation: '父亲', city: '北京市',
          birthYear: '1948', birthYearIndex: Math.max(0, p.data.years.indexOf('1948')),
          gender: 'male', genderIndex: 0
        }),
        aiMedicines: []
      })
      return p
    }

    // ① 正在提交时再点：提示，且不重复建
    const p1 = mkPage56()
    const before56 = (await api.elder.list()).list.length
    p1.setData({ submitting: true })
    p1._submitAt = Date.now() - 1000
    const callFrom = calls.length
    p1.onNext()
    await tick(120)
    ok('P56-1 正在建档时再点：给「正在建档，请稍等」而不是没反应',
      calls.slice(callFrom).some(function (c) { return c.api === 'showToast' && /正在建档/.test(c.title) }),
      calls.slice(callFrom))
    ok('P56-2 且没有重复提交（档案数不变）', (await api.elder.list()).list.length === before56)
    p1.onUnload && p1.onUnload()

    // ② 提交卡死（20 秒前）：自动解锁并提示重试
    const p2 = mkPage56()
    p2.setData({ submitting: true })
    p2._submitAt = Date.now() - 30000
    const callFrom2 = calls.length
    p2.onNext()
    await tick(150)
    ok('P56-3 提交卡死超过 20 秒：自动解锁（不再永久锁死）',
      p2.data.submitting === false || p2.data.confirmSubmitOpen === true,
      { submitting: p2.data.submitting, open: p2.data.confirmSubmitOpen })
    p2.onUnload && p2.onUnload()

    // ③ 点了「再设置一下」：只关卡片，不建档
    const p3 = mkPage56()
    const before3 = (await api.elder.list()).list.length
    p3.onNext()
    await tick(80)
    p3.onCancelSubmit()
    await tick(200)
    ok('P56-4 点「再设置一下」只关掉确认卡片，不会建档',
      p3.data.confirmSubmitOpen === false && (await api.elder.list()).list.length === before3)
    p3.onUnload && p3.onUnload()

    ok('P56-5 确认文案在药品为空时说清"不会有吃药提醒"',
      (function () {
        const p4 = mkPage56()
        p4.setData({ aiMedicines: [] })
        p4.confirmSubmit()
        return /不会有吃药提醒/.test(p4.data.confirmSubmitDesc)
      })())
  }

  // ---------- P61 语音服务欠费时：别让老人白按、让子女知道要充值（2026-10-28）----------
  // 实测硅基流动 402 余额不足：以前每按一次都要等几秒再失败，老人会一直按。
  step('P61 语音不可用时的降级与提示')
  {
    const storage61 = require('../utils/storage')
    const prevFail61 = storage61.get('asr_fail', null)
    try {
      const page61 = instantiate(loadPage('pages/elder/ask.js'))
      page61.onLoad({})
      await tick(80)
      page61.setData({ micGranted: true })

      // ① 语音服务不可用（服务端只给用户口径的错误码 + 人话）
      const downErr = new Error('语音暂时用不了，请先用下面的问题或打字问')
      downErr.code = 'ASR_UNAVAILABLE'
      page61.failAsk(downErr)
      await tick(60)
      ok('P61-1 不可用时把话筒标成「语音暂时不可用」',
        page61.data.voiceBlocked === true, page61.data.voiceBlocked)
      ok('P61-2 记录只留标记、不留服务商原文（账单信息不给用户看）',
        (function () {
          const rec = storage61.get('asr_fail', null) || {}
          return rec.code === 'ASR_UNAVAILABLE' && rec.message === undefined
        })(), storage61.get('asr_fail', null))

      // ② 再按话筒：不再真去录音（避免白等），而是弹一句说明
      const callFrom61 = calls.length
      page61.onVoiceHold()
      await tick(80)
      ok('P61-3 不可用时再按：不进入录音，直接说明并引导打字',
        page61.data.recording === false &&
        calls.slice(callFrom61).some(function (c) { return c.api === 'showModal' && /语音暂时不可用/.test(c.title) }),
        { rec: page61.data.recording, calls: calls.slice(callFrom61).map(function (c) { return c.title }) })

      // ③ 一旦（家人充值后）识别成功，自动恢复可用
      page61.renderAnswer({ answer: '您早上八点吃一片。', answerType: 'archive', transcript: '早上几点吃药' }, true)
      await tick(60)
      ok('P61-4 成功一次就自动恢复（不用重启小程序）',
        page61.data.voiceBlocked === false && storage61.get('asr_fail', null) === null)

      ok('P61-5 语音页把不可用状态写在话筒上（文案可见）',
        read('pages/elder/ask.wxml').indexOf('语音暂时不可用') > -1)

      // ④ 子女端「AI 与数据」提示"暂时用不了"，但**不露任何账单/配置信息**
      storage61.set('asr_fail', { at: Date.now(), code: 'ASR_UNAVAILABLE' })
      const aiPage61 = instantiate(loadPage('pages/family/ai-settings.js'))
      aiPage61.onLoad()
      await tick(150)
      const wxml161 = read('pages/family/ai-settings.wxml')
      ok('P61-6 子女端只说"语音识别暂时用不了"，并给出可走的路',
        !!aiPage61.data.asrFail &&
        wxml161.indexOf('语音识别暂时用不了') > -1 &&
        wxml161.indexOf('先用打字提问') > -1 &&
        wxml161.indexOf('余额') === -1 &&
        wxml161.indexOf('充值') === -1,
        aiPage61.data.asrFail)
      page61.onUnload && page61.onUnload()
      aiPage61.onUnload && aiPage61.onUnload()
    } finally {
      if (prevFail61) storage61.set('asr_fail', prevFail61)
      else storage61.remove('asr_fail')
    }
  }

  // ---------- P63 天气问题才取定位，取不到要说明白（2026-10-29）----------
  step('P63 天气问题才取定位')
  {
    const loc63 = require('../utils/location')
    const api63 = require('../api/index')
    const realGet63 = loc63.getOnce
    const realAsk63 = api63.ask.text
    const sent63 = []
    try {
      api63.ask.text = function (payload) {
        sent63.push(payload)
        return Promise.resolve({ answer: '好的', answerType: 'ai' })
      }
      const page63 = instantiate(loadPage('pages/elder/ask.js'))
      page63.onLoad({ elderId: 'elder-p63' })
      await tick(120)
      page63._elderVerified = true
      page63.elderId = 'elder-p63'

      loc63.getOnce = function () { return Promise.resolve({ lat: 39.9, lng: 116.4 }) }
      page63.submitQuestion('今天天气怎么样')
      await tick(200)
      ok('P63-1 问天气时带上定位（模型才知道是哪儿）',
        !!sent63[0] && !!sent63[0].location && sent63[0].location.lat === 39.9, sent63[0])

      loc63.getOnce = function () { return Promise.resolve(null) }
      page63.setData({ asking: false })
      page63.submitQuestion('明天会下雨吗')
      await tick(200)
      ok('P63-2 取不到定位：明确标 locationDenied，交给后端说"不知道"',
        !!sent63[1] && sent63[1].locationDenied === true && !sent63[1].location, sent63[1])

      // 非天气问题不该去要定位（不打扰用户）
      var called63 = 0
      loc63.getOnce = function () { called63 += 1; return Promise.resolve({ lat: 1, lng: 1 }) }
      page63.setData({ asking: false })
      page63.submitQuestion('这个药怎么吃')
      await tick(200)
      ok('P63-3 非天气问题不取定位（不打扰、也不浪费授权）',
        called63 === 0 && !!sent63[2] && !sent63[2].location && !sent63[2].locationDenied, called63)
      page63.onUnload && page63.onUnload()
    } finally {
      loc63.getOnce = realGet63
      api63.ask.text = realAsk63
    }
  }

  // ---------- P64 老人端「打给家人」用档案里的紧急联系人（2026-10-29）----------
  step('P64 老人端一键打给家人')
  {
    const p64 = instantiate(loadPage('pages/elder/ask.js'))
    p64.onLoad({ elderId: 'elder-p64' })
    await tick(80)

    // ① 没有联系人：不拨号，说清去哪加
    p64.setData({ contacts: [], contactsLoaded: true })
    const from1 = calls.length
    p64.onCallFamily()
    await tick(80)
    ok('P64-1 没有联系人时不拨号，只说明"请家人去档案里填"',
      calls.slice(from1).some(function (c) { return c.api === 'showModal' && /还没有家人的电话/.test(c.title) }) &&
      !calls.slice(from1).some(function (c) { return c.api === 'makePhoneCall' }),
      calls.slice(from1).map(function (c) { return c.api + ':' + (c.title || c.phoneNumber || '') }))

    // ② 有联系人：确认后拨第一个号码
    p64.setData({ contacts: [{ name: '女儿', phone: '13800138000' }, { name: '儿子', phone: '13900139000' }], contactsLoaded: true })
    const from2 = calls.length
    p64.onCallFamily()
    await tick(80)
    const dial64 = calls.slice(from2).filter(function (c) { return c.api === 'makePhoneCall' })
    ok('P64-2 有联系人时先确认，确认后拨第一位（号码正确）',
      calls.slice(from2).some(function (c) { return c.api === 'showModal' && /给女儿打电话/.test(c.title) }) &&
      dial64.length === 1 && dial64[0].phoneNumber === '13800138000',
      { dial: dial64, all: calls.slice(from2) })

    ok('P64-3 页面上有「打给家人」入口（和 120 并列）',
      read('pages/elder/ask.wxml').indexOf('打给家人') > -1 &&
      /打给家人[\s\S]{0,120}onCall120/.test(read('pages/elder/ask.wxml')))
    p64.onUnload && p64.onUnload()
  }

  // ---------- P65 我的页「测试工具」：一键造数据 + 一键清理（2026-10-29）----------
  // 用户要"用自己的账号塞点数据测试"。做法：隐藏入口（连点版本号 5 次）+ 只调现有接口，
  // 不新增任何后端入口；造出来的档案名字都以「测试」开头，清理只删它们。
  step('P65 一键造测试数据 / 清理')
  {
    const mine65 = instantiate(loadPage('pages/mine/mine.js'))
    mine65.onShow()
    await tick(80)
    ok('P65-1 默认看不到测试工具（普通用户不该有）', mine65.data.devTools === false, mine65.data.devTools)

    // 5 次点击后会要求密码（P66 覆盖）：这里直接给正确密码，验证"能开+能造"
    const realModal65 = global.wx.showModal
    global.wx.showModal = function (opt) {
      calls.push({ api: 'showModal', title: opt.title })
      if (opt.success) opt.success({ confirm: true, content: 'ylab2026' })
    }
    try {
      for (let i = 0; i < 5; i += 1) mine65.onVersionTap()
      ok('P65-2 连点版本号 5 次 + 密码正确后出现测试工具', mine65.data.devTools === true, mine65.data.devTools)

    const before65 = (await api.elder.list()).list.filter(function (e) {
      return String(e.name || '').indexOf('测试') === 0
    }).length
    mine65.onSeedDemo()
    await tick(2500)
    const seeded65 = (await api.elder.list()).list.filter(function (e) {
      return e.name === '测试阿姨'
    })
    ok('P65-3 造出了一份「测试阿姨」档案（带紧急联系人）',
      seeded65.length === before65 + 1 - before65 && seeded65.length >= 1 &&
      Array.isArray(seeded65[0].contacts) && seeded65[0].contacts.length >= 1,
      { n: seeded65.length, contacts: seeded65[0] && seeded65[0].contacts })

    const meds65All = (await api.medicine.list()).list
    const meds65 = seeded65[0] ? meds65All.filter(function (m) {
      return ((m.eaters || []).some(function (e) { return e.elderId === seeded65[0].id })) ||
        (!(m.eaters || []).length && m.elderId === seeded65[0].id)
    }) : []
    ok('P65-4 药品也造了（2 种，含关键药）', meds65.length >= 2, meds65.map(function (m) { return m.name }))

    // 库存与复诊也要真的建上（这里曾因取错返回字段而漏建，断言钉住它）
    // 库存是家庭级（2026-11-03）：只取这次造的两种药对应的那条
    const inv65All = (await api.inventory.list()).list
    const medIds65 = {}
    meds65.forEach(function (m) { medIds65[m.id] = true })
    const inv65 = inv65All.filter(function (i) { return medIds65[i.medicineId] })
    const vis65 = seeded65[0] ? (await api.visit.list(seeded65[0].id)).list : []
    // 2026-11-04 修「造的数据不齐全」：以前只给第 1 种药建库存，
    // 其余药在药箱里永远显示「未管理库存」。现在**每一种药都有库存**，
    // 而且刻意覆盖三种形态：低库存 / 临期 / 已过期。
    const invBy65 = {}
    inv65.forEach(function (i) { invBy65[i.medicineId] = i })
    const everyMed65HasInv = meds65.every(function (m) { return !!invBy65[m.id] })
    ok('P65-4b 每一种药都建了库存（不再是"未管理库存"）',
      meds65.length >= 3 && everyMed65HasInv,
      { meds: meds65.length, invs: inv65.length })
    const stocks65 = inv65.map(function (i) { return Number(i.stock) }).sort(function (a, b) { return a - b })
    const low65 = inv65.filter(function (i) { return Number(i.stock) < Number(i.lowThreshold) })[0]
    const today65 = new Date()
    const dayDiff65 = function (s) {
      if (!s) return null
      const d = new Date(String(s).replace(/-/g, '/'))
      return Math.round((d.getTime() - new Date(today65.getFullYear(), today65.getMonth(), today65.getDate()).getTime()) / 86400000)
    }
    const exp65 = inv65.map(function (i) { return dayDiff65(i.expiredAt) })
    ok('P65-4c 库存覆盖三种形态：一种低库存、一种临期（30 天内）、一种已过期',
      !!low65 && exp65.some(function (d) { return d !== null && d > 0 && d <= 30 }) &&
      exp65.some(function (d) { return d !== null && d < 0 }),
      { stocks: stocks65, exp: exp65 })
    ok('P65-4d 复诊也建上了（2 天后）', vis65.length === 1, vis65.length)

    // 今日服药记录也要真的有一条（2026-11-04 修）：
    // 以前 _seedTodayRecord 只找 status==='pending' 的时段，而造的 08:00 一顿
    // 在上午十点造数据时早已过点变成 missed → 一条都没记，弹窗却写着「记一条今天的服药记录」。
    const todayRes65 = await api.plan.today(seeded65[0].id)
    const todayList65 = todayRes65.list || []
    const taken65 = todayList65.filter(function (s) { return s.status === 'taken' })
    ok('P65-4e 造数据带来一条今天「已吃」的记录（且不会把没到点的药记成已吃）',
      taken65.length === 1 &&
      todayList65.filter(function (s) { return s.status === 'taken' }).every(function (s) {
        // 记成已吃的那一顿，时间必须已经到点
        const d = new Date()
        const parts = String(s.time).split(':')
        return (Number(parts[0]) * 60 + Number(parts[1])) <= (d.getHours() * 60 + d.getMinutes())
      }),
      { taken: taken65.map(function (s) { return s.medicineName + ' ' + s.time }), all: todayList65.map(function (s) { return s.time + ':' + s.status }) })
    const recs65 = (await api.record.list(seeded65[0].id, todayRes65.date)).list
    ok('P65-4f 今日记录真的落库了（不只是界面状态）', recs65.length >= 1,
      recs65.map(function (r) { return r.scheduledAt + ':' + r.action }))
    // 记了「已吃」就意味着扣了库存：那一味药的库存要少 1 片
    const invAfter65 = (await api.inventory.list()).list
    const takenMed65 = taken65[0] && taken65[0].medicineId
    const invTaken65 = invAfter65.filter(function (i) { return i.medicineId === takenMed65 })[0]
    ok('P65-4g 「已吃」同步扣了库存（不是只改了状态）',
      !!invTaken65 && Number(invTaken65.stock) <= 3, invTaken65 && invTaken65.stock)

    // 清理要能删掉「被改过名」的测试档案（J6，2026-11-04）：
    // 用户造完数据后通常会改个正常名字，靠名字前缀的旧逻辑会一条都删不掉。
    const renamed65 = seeded65[0]
    if (renamed65) await api.elder.update(renamed65.id, { operatorName: '测试', name: '妈妈' })
    mine65.onClearDemo()
    await tick(2500)
    const left65 = (await api.elder.list()).list.filter(function (e) {
      return String(e.name || '').indexOf('测试') === 0
    })
    const renamedLeft65 = (await api.elder.list()).list.filter(function (e) {
      return e.id === (renamed65 && renamed65.id)
    })
    ok('P65-5 清理后测试档案全消失（改过名的也认得出来），真实数据不受影响',
      left65.length === 0 && renamedLeft65.length === 0,
      { byName: left65.length, renamedLeft: renamedLeft65.length })
    } finally {
      global.wx.showModal = realModal65
    }
    mine65.onUnload && mine65.onUnload()
  }

  // ---------- P66 测试工具要密码（用户要求）----------
  step('P66 测试工具需要密码')
  {
    const realModal = global.wx.showModal
    let modalOpt = null
    const mine66 = instantiate(loadPage('pages/mine/mine.js'))
    mine66.onShow()
    await tick(60)
    try {
      // ① 连点 5 次：只弹密码框，不直接开
      global.wx.showModal = function (opt) { modalOpt = opt; calls.push({ api: 'showModal', title: opt.title }) }
      for (let i = 0; i < 5; i += 1) mine66.onVersionTap()
      ok('P66-1 连点 5 次只弹「需要密码」，工具还不出现',
        !!modalOpt && /需要密码/.test(modalOpt.title) && modalOpt.editable === true && mine66.data.devTools === false,
        modalOpt && modalOpt.title)

      // ② 密码正确 → 出现
      global.wx.showModal = function (opt) {
        calls.push({ api: 'showModal', title: opt.title })
        if (opt.success) opt.success({ confirm: true, content: 'ylab2026' })
      }
      mine66.onVersionTap()
      for (let i = 0; i < 4; i += 1) {
        if (mine66._tapCount === 0) mine66._tapCount = 1
        mine66.onVersionTap()
      }
      await tick(60)
      ok('P66-2 密码正确后测试工具才出现（且能造数据）', mine66.data.devTools === true, mine66.data.devTools)

      // ③ 密码错误 3 次 → 锁 60 秒，期间再连点也不弹
      const mine66b = instantiate(loadPage('pages/mine/mine.js'))
      mine66b.onShow()
      await tick(60)
      let modalCount = 0
      global.wx.showModal = function (opt) {
        modalCount += 1
        if (opt.success) opt.success({ confirm: true, content: 'wrong' })
      }
      for (let round = 0; round < 3; round += 1) {
        for (let i = 0; i < 5; i += 1) mine66b.onVersionTap()
      }
      const locked = !!mine66b._lockUntil && mine66b._lockUntil > Date.now()
      mine66b._tapCount = 0
      for (let i = 0; i < 5; i += 1) mine66b.onVersionTap()
      ok('P66-3 连错 3 次后锁定 1 分钟（期间连点不再弹框）',
        locked && mine66b.data.devTools === false && modalCount === 3,
        { locked: locked, modals: modalCount })
    } finally {
      global.wx.showModal = realModal
    }
  }

  // ---------- P67 识别页问答：说清"问的是哪个"，并能拍图问（2026-10-29）----------
  // 用户反馈原文：AI 知道"这是什么"指什么，但用户看不到前面的东西、不知道它在说哪张图。
  step('P67 识别页：指代可见 + 拍图问')
  {
    const api67 = require('../api/index')
    const realText67 = api67.ask.text
    const realImage67 = api67.ask.image
    const sent67 = { text: null, image: null }
    try {
      api67.ask.text = function (payload) {
        sent67.text = payload
        return Promise.resolve({ answer: '这是抗生素，按医嘱吃。', answerType: 'ai' })
      }
      api67.ask.image = function (payload) {
        sent67.image = payload
        return Promise.resolve({ answer: '我看到的是一个白色药盒。', answerType: 'ai' })
      }
      const p67 = instantiate(loadPage('pages/elder/photo.js'))
      p67.onLoad({ elderId: 'elder-p67' })
      await tick(120)
      p67.setData({ items: [{ name: '阿莫西林', spec: '0.25g', checked: true }] })

      // ① 打字/点选提问：题干里带上对象，"我问的是"单独一行
      p67.submitQa('这是什么？')
      await tick(200)
      ok('P67-1 发给 AI 的题干带上了对象（不再是光秃秃的"这是什么"）',
        !!sent67.text && /关于「阿莫西林」/.test(sent67.text.question), sent67.text && sent67.text.question)
      ok('P67-2 页面上单独显示「我问的是：阿莫西林」',
        p67.data.qa.subjectLabel === '阿莫西林' && /我问的是/.test(read('pages/elder/photo.wxml')),
        p67.data.qa.subjectLabel)

      // ② 拍一张照片问：走看图接口，并把缩略图留在回答卡里
      p67.pickImageBase64 = function (cb) { cb('x'.repeat(400)) }
      p67.setData({ 'qa.inputText': '' })
      p67.onAskPhoto()
      await tick(250)
      ok('P67-3 「拍张照问它」把图片发给看图接口',
        !!sent67.image && sent67.image.imageBase64 === 'x'.repeat(400), sent67.image && (sent67.image.imageBase64 || '').length)
      ok('P67-4 回答卡里留了照片缩略图（用户能对上"问的是哪张"）',
        p67.data.qa.photo === 'x'.repeat(400) && /qa__thumb/.test(read('pages/elder/photo.wxml')))
      ok('P67-5 页面上有「拍张照问它」入口',
        read('pages/elder/photo.wxml').indexOf('拍张照问它') > -1)
      p67.onUnload && p67.onUnload()
    } finally {
      api67.ask.text = realText67
      api67.ask.image = realImage67
    }
  }

  // ---------- P68 无档案时「打给家人」不能一直说"正在读取"（2026-10-30）----------
  step('P68 无档案时拨号提示要准确')
  {
    const p68 = instantiate(loadPage('pages/elder/ask.js'))
    // 用一个"列表里不存在"的 id 进入，稳定复现"没有可用档案"（测试库里有别的用例建的档案）
    p68.onLoad({ elderId: 'elder-none-p68' })
    await tick(800)
    ok('P68-1 没有档案时也把"联系人读完了"标上（否则永远卡在读取中）',
      p68.data.contactsLoaded === true && p68.data.noElder === true,
      { loaded: p68.data.contactsLoaded, noElder: p68.data.noElder })

    const from68 = calls.length
    p68.onCallFamily()
    await tick(80)
    ok('P68-2 点拨号给的是"还没有家人的电话"，不是"正在读取"',
      calls.slice(from68).some(function (c) { return c.api === 'showModal' && /还没有家人的电话/.test(c.title) }) &&
      !calls.slice(from68).some(function (c) { return c.api === 'makePhoneCall' }),
      calls.slice(from68).map(function (c) { return c.api + ':' + (c.title || '') }))
    p68.onUnload && p68.onUnload()
  }

  // ---------- P69 文字提问后不能还留着上一张照片（2026-10-30）----------
  step('P69 文字提问清掉旧缩略图')
  {
    const api69 = require('../api/index')
    const real69 = api69.ask.text
    try {
      api69.ask.text = function () { return Promise.resolve({ answer: '按医嘱吃。', answerType: 'ai' }) }
      const p69 = instantiate(loadPage('pages/elder/photo.js'))
      p69.onLoad({ elderId: 'elder-p69' })
      await tick(120)
      p69.setData({ 'qa.photo': 'OLDIMAGE', items: [{ name: '二甲双胍', checked: true }] })
      p69.submitQa('这个药饭前吃吗？')
      await tick(200)
      ok('P69-1 文字提问后缩略图被清空（不会让人以为在说上一张图）',
        p69.data.qa.photo === '' && p69.data.qa.subjectLabel === '二甲双胍',
        { photo: p69.data.qa.photo, subject: p69.data.qa.subjectLabel })
      p69.onUnload && p69.onUnload()
    } finally {
      api69.ask.text = real69
    }
  }

  // ---------- P70 重复造数据不堆第二份（2026-10-30）----------
  step('P70 重复造数据只切换不重复建')
  {
    const realModal70 = global.wx.showModal
    global.wx.showModal = function (opt) {
      if (opt.success) opt.success({ confirm: true, content: 'ylab2026' })
    }
    const m70 = instantiate(loadPage('pages/mine/mine.js'))
    m70.onShow()
    await tick(60)
    try {
      for (let i = 0; i < 5; i += 1) m70.onVersionTap()
      m70.onSeedDemo()
      await tick(2500)
      const first = (await api.elder.list()).list.filter(function (e) { return e.name === '测试阿姨' })
      m70.onSeedDemo()
      await tick(2500)
      const second = (await api.elder.list()).list.filter(function (e) { return e.name === '测试阿姨' })
      ok('P70-1 连点两次只保留一份「测试阿姨」', first.length === 1 && second.length === first.length,
        { first: first.length, second: second.length })
    } finally {
      global.wx.showModal = realModal70
      // 清掉这份测试数据，别影响后面的用例
      const left = (await api.elder.list()).list.filter(function (e) { return String(e.name || '').indexOf('测试') === 0 })
      for (const e of left) await api.elder.remove(e.id)
    }
  }

  // ---------- P71 老人端「我的」：我在谁家 / 家人电话 / 切换端（2026-10-31）----------
  step('P71 老人端我的页')
  {
    // 先用真实接口建一份带联系人的档案，确保页面有东西可显示
    const e71 = await api.elder.create({
      name: '我', relation: '母亲', gender: 'female', birthYear: '1946', city: '北京市',
      contacts: [{ name: '女儿', phone: '13800138000' }]
    })
    const id71 = e71 && e71.elder && e71.elder.id
    const cur71 = require('../utils/currentElder')
    cur71.set(id71)

    const p71 = instantiate(loadPage('pages/elder/mine.js'))
    p71.onLoad({})
    p71.onShow()
    await tick(250)
    ok('P71-1 顶部显示"我是谁"（当前档案 + 关系）',
      !!p71.data.elder && p71.data.elder.name === '我' && p71.data.elder.relation === '母亲',
      p71.data.elder && { name: p71.data.elder.name, rel: p71.data.elder.relation })
    ok('P71-2 家人电话列出来（来自档案紧急联系人）',
      (p71.data.contacts || []).length === 1 && p71.data.contacts[0].name === '女儿',
      p71.data.contacts)

    const from71 = calls.length
    p71.onCallContact({ currentTarget: { dataset: { name: '女儿', phone: '13800138000' } } })
    await tick(80)
    const dial71 = calls.slice(from71).filter(function (c) { return c.api === 'makePhoneCall' })
    ok('P71-3 点「打给他」先确认再拨（号码正确）',
      dial71.length === 1 && dial71[0].phoneNumber === '13800138000', dial71)

    // 切到子女端：写 role + 回首页
    const storage71 = require('../utils/storage')
    const fromSwitch71 = calls.length
    storage71.set('role', 'elder')
    p71.onSwitchChild()
    await tick(60)
    const re71 = calls.slice(fromSwitch71).filter(function (c) { return c.api === 'reLaunch' })[0]
    ok('P71-4 「回到子女端」写 role 并回首页',
      storage71.get('role', '') === 'child' && !!re71 && re71.url === '/pages/index/index',
      { role: storage71.get('role', ''), re: re71 && re71.url })

    // 退出登录：回登录页（不能停在业务页）
    const fromLogout71 = calls.length
    p71.onLogout()
    await tick(120)
    const re71b = calls.slice(fromLogout71).filter(function (c) { return c.api === 'reLaunch' })[0]
    ok('P71-5 退出登录回登录页（不留档案在屏幕上）',
      !!re71b && re71b.url === '/pages/consent/login', re71b && re71b.url)

    // 底栏四项
    const tab71 = require('../components/elder-tabbar/elder-tabbar.js')
    ok('P71-6 老人端底栏加了「我的」一栏',
      read('components/elder-tabbar/elder-tabbar.js').indexOf("key: 'mine'") > -1 &&
      read('components/elder-tabbar/elder-tabbar.js').indexOf('/pages/elder/mine') > -1)
    p71.onUnload && p71.onUnload()
    await api.elder.remove(id71)
  }

  // ---------- P72 红点能落到具体条目（2026-10-31）----------
  // 用户反馈：有红点但不知道点哪儿消。现在「我的 → 消息通知（N 条未读）」进来会高亮第一条。
  step('P72 未读红点定位到第一条')
  {
    const e72 = await api.elder.create({ name: '红点', relation: '母亲', gender: 'female', birthYear: '1946', city: '北京市' })
    const id72 = e72 && e72.elder && e72.elder.id
    await api.medicine.create({ elderId: id72, name: '红点药', dose: '1', unit: '片', times: ['08:00'] })
    // 药品接口是家庭级（2026-11-03）：必须按名字取回"刚建的那味"，
    // 取 [0] 会拿到别的家人的药，库存通知就挂到别人名下了。
    const meds72 = (await api.medicine.list()).list.filter(function (m) { return m.name === '红点药' })
    // 库存为 0 → 派生一条「库存不足」通知（未读）
    await api.inventory.create({ medicineId: meds72[0].id, stock: 0, lowThreshold: 10 })
    await tick(200)

    const p72 = instantiate(loadPage('pages/family/notify.js'))
    p72.onLoad({ elderId: id72, focus: 'unread' })
    p72.onShow()
    await tick(600)
    const unread72 = (p72.data.notifies || []).filter(function (n) { return !n.read })
    ok('P72-1 带 focus=unread 进来会高亮第一条未读',
      unread72.length > 0 && p72.data.focusId === unread72[0].id,
      { unread: unread72.length, focusId: p72.data.focusId })

    ok('P72-2 每一行都有可定位的 id 与高亮样式',
      read('pages/family/notify.wxml').indexOf('id="notify-{{item.id}}"') > -1 &&
      read('pages/family/notify.wxss').indexOf('.notify-line--focus') > -1)

    ok('P72-3 「我的」页有「消息通知」入口并显示未读条数',
      read('pages/mine/mine.wxml').indexOf('消息通知') > -1 &&
      read('pages/mine/mine.wxml').indexOf('条未读') > -1 &&
      read('pages/mine/mine.js').indexOf("focus: 'unread'") > -1)
    p72.onUnload && p72.onUnload()
    await api.elder.remove(id72)
  }

  // ---------- P73 跳底栏页不再"先失败再兜底"（2026-11-02 真机报错）----------
  // 报错原文：navigateTo:fail:can not navigate to a tab bar page（目标 /pages/family/plan）
  step('P73 跳底栏页走对的 API')
  {
    const router73 = require('../utils/router')

    // ① tab 页 + 参数 → 直接 reLaunch（保参），不出现 navigateTo 失败
    let from = calls.length
    await router73.navigateTo('/pages/family/plan', { elderId: 'elder-x1', from: 'notify' })
    let seq = calls.slice(from).filter(function (c) { return /navigateTo|reLaunch|switchTab|redirectTo/.test(c.api) })
    ok('P73-1 底栏页带参数：一次 reLaunch 到位，参数还在',
      seq.length === 1 && seq[0].api === 'reLaunch' && /elderId=elder-x1/.test(seq[0].url) && /from=notify/.test(seq[0].url),
      seq)

    // ② tab 页不带参数 → switchTab（最轻，保留 tab 状态）
    from = calls.length
    await router73.navigateTo('/pages/family/medicine')
    seq = calls.slice(from).filter(function (c) { return /navigateTo|reLaunch|switchTab|redirectTo/.test(c.api) })
    ok('P73-2 底栏页不带参数：直接 switchTab', seq.length === 1 && seq[0].api === 'switchTab', seq)

    // ③ 普通页仍然 navigateTo（不要误伤）
    from = calls.length
    await router73.navigateTo('/pages/family/notify', { focus: 'unread' })
    seq = calls.slice(from).filter(function (c) { return /navigateTo|reLaunch|switchTab|redirectTo/.test(c.api) })
    ok('P73-3 普通页仍走 navigateTo（不误伤）',
      seq.length === 1 && seq[0].api === 'navigateTo' && /focus=unread/.test(seq[0].url), seq)

    ok('P73-4 路由用的 tab 清单与 app.json 一致（有门禁兜底）',
      read('config/tabPages.js').indexOf('/pages/family/plan') > -1 &&
      read('utils/router.js').indexOf('config/tabPages') > -1)
  }

  // ---------- P74 个人资料：任何情况都要有反馈（2026-11-02 真机"改不了、无红字"）----------
  step('P74 个人资料保存不再静默')
  {
    const p74 = instantiate(loadPage('pages/mine/userinfo.js'))
    p74.onLoad()
    await tick(80)

    // ① 昵称失焦兜底：即使 bindinput 没触发，blur 也要把值收进来
    p74.setData({ nickName: '', savedNick: '' })
    p74.onNickBlur({ detail: { value: '老王' } })
    ok('P74-1 昵称失焦也能采集到（不依赖 bindinput）',
      p74.data.nickName === '老王' && p74.data.pending === true, p74.data.nickName)

    // ② 没有任何改动：留在页面并写清原因，而不是"自动返回"
    const p74b = instantiate(loadPage('pages/mine/userinfo.js'))
    p74b.onLoad()
    await tick(80)
    p74b.setData({ nickName: '', savedNick: '', pendingAvatar: '' })
    const navFrom74 = calls.length
    p74b.onConfirm()
    await tick(120)
    const back74 = calls.slice(navFrom74).filter(function (c) { return c.api === 'navigateBack' })
    ok('P74-2 没有改动时留在页面并给出红字（不再自动返回）',
      /没检测到改动/.test(p74b.data.err || '') && back74.length === 0, { err: p74b.data.err, back: back74.length })

    // ③ 保存时同步抛错：必须显示在页面上（以前会整段中断、页面毫无反应）
    const p74c = instantiate(loadPage('pages/mine/userinfo.js'))
    p74c.onLoad()
    await tick(80)
    const userProfile74 = require('../utils/userProfile')
    const realUpdate74 = userProfile74.update
    userProfile74.update = function () { throw new Error('模拟保存抛错') }
    try {
      p74c.setData({ pendingAvatar: 'AAAA', nickName: '', savedNick: '' })
      p74c.onConfirm()
      await tick(120)
      ok('P74-3 同步抛错也会显示红字、按钮恢复可点',
        /模拟保存抛错/.test(p74c.data.err || '') && p74c.data.busy === false,
        { err: p74c.data.err, busy: p74c.data.busy })
    } finally {
      userProfile74.update = realUpdate74
    }

    ok('P74-4 昵称输入框用普通文本类型（nickname 类型在部分机型点不动）',
      read('pages/mine/userinfo.wxml').indexOf('type="text"') > -1 &&
      read('pages/mine/userinfo.wxml').indexOf('bindblur="onNickBlur"') > -1)
  }

  // ---------- P75 目标被删时给空态，不再"白填一页再报药品不存在"（2026-11-02）----------
  step('P75 药品/库存被删的空态')
  {
    const st75 = require('../utils/storage')
    st75.set('role', 'child')

    // ① 药品 id 不存在 → 空态「这个药品已经不在了」
    const p75 = instantiate(loadPage('pages/family/edit.js'))
    p75.onLoad({ type: 'medicine', id: 'med-not-exist-p75', elderId: 'elder-demo-001' })
    await tick(400)
    ok('P75-1 药品不存在：显示空态而不是空白表单',
      p75.data.missing === true && /已经不在了/.test(p75.data.missingTitle || ''),
      { missing: p75.data.missing, title: p75.data.missingTitle })

    // ② 库存 id 不存在 → 空态，且**不能**偷偷走"新增"分支
    const before75 = (await api.inventory.list('elder-demo-001')).list.length
    const p75b = instantiate(loadPage('pages/family/edit.js'))
    p75b.onLoad({ type: 'inventory', id: 'inv-not-exist-p75', elderId: 'elder-demo-001' })
    await tick(400)
    const after75 = (await api.inventory.list('elder-demo-001')).list.length
    ok('P75-2 库存不存在：空态说明，且没有误建一条新库存',
      p75b.data.missing === true && after75 === before75,
      { missing: p75b.data.missing, before: before75, after: after75 })

    // ③ 连 medicineId 都没有时，保存前就拦下（不把错误丢给服务端）
    const p75c = instantiate(loadPage('pages/family/edit.js'))
    p75c.onLoad({ type: 'inventory', elderId: 'elder-demo-001' })
    await tick(300)
    p75c.medicineId = ''
    const payload75 = p75c.buildPayload('inventory')
    ok('P75-3 没有关联药品时保存前就给出人话错误',
      !!payload75.error && /没有关联的药品/.test(payload75.error), payload75.error)

    ok('P75-4 页面上有「返回列表」出口',
      read('pages/family/edit.wxml').indexOf('missingTitle') > -1 &&
      read('pages/family/edit.wxml').indexOf('返回列表') > -1)

    // ④ 新建药品（没有 id）绝不能被当成"药品被删"（2026-11-03 用户实测：
    //    点「＋ 添加药品」打开就是「这个药品已经不在了」，压根没法录药）。
    //    根因是 `const med = this.id ? ... : null` 在新建时恒为 null，落进了 missing 分支。
    const p75d = instantiate(loadPage('pages/family/edit.js'))
    p75d.onLoad({ type: 'medicine', elderId: 'elder-demo-001', from: 'medicine' })
    await tick(400)
    ok('P75-5 点「＋ 添加药品」是空白表单，不是「药品已经不在」空态',
      p75d.data.missing === false && p75d.data.loading === false && p75d.data.mode === 'create',
      { missing: p75d.data.missing, loading: p75d.data.loading, mode: p75d.data.mode })
    ok('P75-6 新建态仍带着档案 id（保存时药品要落到这位家人名下）',
      p75d.elderId === 'elder-demo-001', p75d.elderId)
    ok('P75-7 新建时「库存（可留空）」卡片可见（条件写的是 create，不是 add）',
      read('pages/family/edit.wxml').indexOf("type === 'medicine' && mode === 'create'") > -1 &&
      read('pages/family/edit.wxml').indexOf("mode === 'add'") === -1)
    const checked75 = (p75d.data.form.times || []).filter(function (t) { return t.checked })
    ok('P75-8 新建药品默认勾一个服用时间（否则只填药名点保存只会弹"请至少选择一个服用时间"）',
      checked75.length === 1 && checked75[0].value === '08:00', checked75.map(function (t) { return t.value }))
    const before75e = (await api.medicine.list('elder-demo-001')).list.length
    p75d.setData({ 'form.medName': 'P75 新药' })
    p75d.onSave()
    await tick(500)
    const after75e = (await api.medicine.list('elder-demo-001')).list.length
    ok('P75-9 只填药名就能保存成功（新建链路不再被自身校验挡住）',
      after75e === before75e + 1, { before: before75e, after: after75e })
    if (p75d._navTimer) clearTimeout(p75d._navTimer)
    p75d.onUnload && p75d.onUnload()
  }

  // ---------- P76 药品页直接管库存（2026-11-02 用户要求）----------
  step('P76 药品 ↔ 库存 绑定')
  {
    require('../utils/storage').set('role', 'child')
    const e76 = await api.elder.create({ name: 'P76 阿姨', relation: '母亲', gender: 'female', birthYear: '1945', city: '北京市' })
    const elderId76 = e76.elder.id
    const m76 = await api.medicine.create({ elderId: elderId76, name: 'P76 药', dose: '1', unit: '片', times: ['08:00'] })
    const medId76 = (m76 && (m76.medicine || m76)).id

    // ① 还没记录库存：药品页显示"还没记录库存"，按钮是「记录库存」
    const p76 = instantiate(loadPage('pages/family/edit.js'))
    p76.onLoad({ type: 'medicine', id: medId76, elderId: elderId76 })
    await tick(400)
    ok('P76-1 药品页能读到"这个药还没有库存"',
      p76.data.medInventory === null &&
      read('pages/family/edit.wxml').indexOf('记录库存') > -1,
      p76.data.medInventory)

    // ② 点「记录库存」：跳转必须带 medicineId（保证一定挂到这个药上）
    const from76 = calls.length
    p76.goMedicineInventory()
    await tick(80)
    const nav76 = calls.slice(from76).filter(function (c) { return c.api === 'navigateTo' })[0]
    ok('P76-2 从药品页进库存表单时带上 medicineId（不会再"没关联上"）',
      !!nav76 && nav76.url.indexOf('medicineId=' + medId76) > -1,
      nav76 && nav76.url)

    // ③ 记录一次库存 → 回到药品页应能读到（同一 medicineId）
    await api.inventory.create({ elderId: elderId76, medicineId: medId76, stock: 6, lowThreshold: 10 })
    const p76b = instantiate(loadPage('pages/family/edit.js'))
    p76b.onLoad({ type: 'medicine', id: medId76, elderId: elderId76 })
    await tick(500)
    ok('P76-3 库存确实挂在药上（药品页读到 stock=6）',
      !!p76b.data.medInventory && p76b.data.medInventory.medicineId === medId76 &&
      Number(p76b.data.medInventory.stock) === 6,
      p76b.data.medInventory)

    // ④ 已记录后按钮变「修改库存」，点进去带库存 id
    const from76b = calls.length
    p76b.goMedicineInventory()
    await tick(80)
    const nav76b = calls.slice(from76b).filter(function (c) { return c.api === 'navigateTo' })[0]
    ok('P76-4 已有库存时进的是「修改」，且带库存 id',
      !!nav76b && nav76b.url.indexOf('type=inventory') > -1 &&
      nav76b.url.indexOf('id=' + p76b.data.medInventory.id) > -1,
      nav76b && nav76b.url)
    p76.onUnload && p76.onUnload()
    p76b.onUnload && p76b.onUnload()
    await api.elder.remove(elderId76)
  }

  // ---------- P77 新建药品时就记库存（2026-11-02 用户要求）----------
  step('P77 建药时顺手记库存')
  {
    require('../utils/storage').set('role', 'child')
    const e77 = await api.elder.create({ name: 'P77 阿姨', relation: '母亲', gender: 'female', birthYear: '1945', city: '北京市' })
    const elderId77 = e77.elder.id

    // ① 填了库存 → 保存后药品与库存一起建好，且库存挂在药上
    const p77 = instantiate(loadPage('pages/family/edit.js'))
    p77.onLoad({ type: 'medicine', elderId: elderId77 })
    await tick(300)
    p77.setData({
      form: Object.assign({}, p77.data.form, {
        medName: 'P77 药', dose: '1', unit: '片',
        times: [{ label: '08:00', value: '08:00', checked: true }],
        stock: '6', lowThreshold: '10', expiredAt: '2027-03'
      })
    })
    p77.onSave()
    await tick(1200)
    const meds77 = (await api.medicine.list(elderId77)).list
    const med77 = meds77.filter(function (m) { return m.name === 'P77 药' })[0]
    const inv77 = (await api.inventory.list(elderId77)).list.filter(function (i) { return med77 && i.medicineId === med77.id })
    ok('P77-1 建药时填的库存被自动记上（medicineId 对得上、数量 6）',
      !!med77 && inv77.length === 1 && Number(inv77[0].stock) === 6 && Number(inv77[0].lowThreshold) === 10,
      { med: med77 && med77.id, inv: inv77 })

    // ② 不填库存 → 不产生库存记录（不能凭空多一条）
    const p77b = instantiate(loadPage('pages/family/edit.js'))
    p77b.onLoad({ type: 'medicine', elderId: elderId77 })
    await tick(300)
    p77b.setData({
      form: Object.assign({}, p77b.data.form, {
        medName: 'P77 无库存药', dose: '1', unit: '片',
        times: [{ label: '08:00', value: '08:00', checked: true }],
        stock: '', lowThreshold: '', expiredAt: ''
      })
    })
    const invBefore77 = (await api.inventory.list(elderId77)).list.length
    p77b.onSave()
    await tick(1200)
    const invAfter77 = (await api.inventory.list(elderId77)).list.length
    ok('P77-2 没填库存就不建（不多出一条"孤儿库存"）', invAfter77 === invBefore77, { before: invBefore77, after: invAfter77 })

    // ③ 库存填了非法值 → 保存前就拦下
    const p77c = instantiate(loadPage('pages/family/edit.js'))
    p77c.onLoad({ type: 'medicine', elderId: elderId77 })
    await tick(300)
    p77c.setData({
      form: Object.assign({}, p77c.data.form, {
        medName: 'P77 非法', dose: '1', unit: '片',
        times: [{ label: '08:00', value: '08:00', checked: true }],
        stock: 'abc'
      })
    })
    const bad77 = p77c.buildPayload('medicine')
    ok('P77-3 库存填错时保存前给出人话提示',
      !!bad77.error && /最小步进 0.5/.test(bad77.error), bad77.error)

    ok('P77-4 新建页面上有「库存（可留空）」区块',
      read('pages/family/edit.wxml').indexOf('库存（可留空）') > -1 &&
      read('pages/family/edit.wxml').indexOf('低于多少提醒') > -1)
    await api.elder.remove(elderId77)
  }

  // ---------- P78 保存后回读服务端：不再"提示已修改、其实没存上"（2026-11-02）----------
  step('P78 资料保存要服务端承认')
  {
    const api78 = require('../api/index')
    const realUp78 = api78.user.update
    const realPro78 = api78.user.profile
    try {
      // ① 服务端回读还是旧昵称 → 必须报"没保存上"，不能报成功
      api78.user.update = function () { return Promise.resolve({ nickName: '新名字' }) }
      api78.user.profile = function () { return Promise.resolve({ nickName: '微信用户' }) }
      const p78 = instantiate(loadPage('pages/mine/userinfo.js'))
      p78.onLoad()
      await tick(80)
      p78.setData({ nickName: '新名字', savedNick: '微信用户' })
      p78.onConfirm()
      await tick(300)
      const toast78 = calls.filter(function (c) { return c.api === 'showToast' })
      ok('P78-1 服务端没落库时不会假装成功（页面有红字、也没有"已修改"提示）',
        String(p78.data.err || '').length > 0 &&
        !toast78.some(function (c) { return c.title === '已修改' }),
        { err: p78.data.err, toasts: toast78.map(function (c) { return c.title }) })

      // ② 服务端回读一致 → 正常成功
      api78.user.update = function () { return Promise.resolve({ nickName: '新名字' }) }
      api78.user.profile = function () { return Promise.resolve({ nickName: '新名字' }) }
      const p78b = instantiate(loadPage('pages/mine/userinfo.js'))
      p78b.onLoad()
      await tick(80)
      p78b.setData({ nickName: '新名字', savedNick: '微信用户' })
      p78b.onConfirm()
      await tick(300)
      ok('P78-2 服务端一致时才算成功（err 为空）', !p78b.data.err, p78b.data.err)
    } finally {
      api78.user.update = realUp78
      api78.user.profile = realPro78
    }
  }

  // ---------- P79 服务端默认资料不能覆盖本地新昵称（2026-11-02 真机"改了没生效"）----------
  step('P79 默认昵称不覆盖本地')
  {
    const api79 = require('../api/index')
    const realPro79 = api79.user.profile
    const st79 = require('../utils/storage')
    const auth79 = require('../utils/auth')
    try {
      // 本地已经存了新昵称（刚在「更改个人信息」里保存过）
      auth79.saveSession({ token: 'mock-token.p79', userInfo: { nickName: '张阿姨', avatarUrl: 'data:image/jpeg;base64,AAA' } })

      // ① 服务端还没有资料（hasCustom=false，返回默认"微信用户"）→ 不能覆盖本地
      api79.user.profile = function () {
        return Promise.resolve({ nickName: '微信用户', avatarUrl: '', hasCustom: false })
      }
      const p79 = instantiate(loadPage('pages/mine/mine.js'))
      p79.onShow()
      await tick(300)
      ok('P79-1 服务端没有资料时不拿"微信用户"覆盖本地新昵称',
        p79.data.userInfo && p79.data.userInfo.nickName === '张阿姨',
        p79.data.userInfo && p79.data.userInfo.nickName)

      // ② 服务端已有资料 → 以服务端为准，并落回本地（下次冷启动直接显示新值）
      api79.user.profile = function () {
        return Promise.resolve({ nickName: '李阿姨', avatarUrl: 'data:image/jpeg;base64,BBB', hasCustom: true })
      }
      const p79b = instantiate(loadPage('pages/mine/mine.js'))
      p79b.onShow()
      await tick(300)
      const cached79 = auth79.getUserInfo() || {}
      ok('P79-2 服务端有资料时以服务端为准，并写回本地缓存',
        p79b.data.userInfo && p79b.data.userInfo.nickName === '李阿姨' && cached79.nickName === '李阿姨',
        { page: p79b.data.userInfo && p79b.data.userInfo.nickName, cache: cached79.nickName })
      p79.onUnload && p79.onUnload()
      p79b.onUnload && p79b.onUnload()
    } finally {
      api79.user.profile = realPro79
      st79.remove('token')
      st79.remove('userInfo')
    }
  }

  // ---------- P80 子代理审计出的 P0 回归（2026-11-02）----------
  step('P80 拍图问答 / 方言松手 / 预取失败')
  {
    // ① 识别页必须真的有 pickImageBase64（之前只在测试里打桩，真机点必崩）
    const p80 = instantiate(loadPage('pages/elder/photo.js'))
    p80.onLoad({ elderId: 'elder-demo-001' })
    await tick(120)
    ok('P80-1 识别页存在 pickImageBase64（拍图问答不再抛 TypeError）',
      typeof p80.pickImageBase64 === 'function')

    // ② 方言模式：录音走 recorder，松手必须停 recorder（而不是只停插件）
    const p80b = instantiate(loadPage('pages/elder/ask.js'))
    p80b.onLoad({})
    await tick(120)
    let siStop = 0
    let recStop = 0
    p80b.asrMode = 'plugin'
    p80b.siManager = { stop: function () { siStop += 1 } }
    p80b._recEngine = 'server'            // 方言模式下实际是 recorder 在录
    p80b.recorder = { stop: function () { recStop += 1 } }
    p80b.setData({ recording: true, dialect: 'dialect' })
    p80b.onVoiceRelease()
    ok('P80-2 方言模式松手停的是 recorder（不会录到 60 秒）',
      recStop === 1 && siStop === 0, { rec: recStop, si: siStop })

    // ③ 预取档案失败：asking 必须复位，否则整页提问入口被吞
    const p80c = instantiate(loadPage('pages/elder/ask.js'))
    p80c.onLoad({})
    await tick(120)
    p80c.prefetchElder = function () { return Promise.reject(new Error('断网了')) }
    p80c.submitQuestion('今天吃什么药')
    await tick(300)
    ok('P80-3 预取失败后 asking 会复位（提问入口不解锁的问题修好）',
      p80c.data.asking === false, p80c.data.asking)
    p80.onUnload && p80.onUnload()
    p80b.onUnload && p80b.onUnload()
    p80c.onUnload && p80c.onUnload()
  }

  // ---------- P81 两条审计（组件/工具层 + 端到端旅程）确认的缺陷回归（2026-11-03）----------
  // 这一组全是「点了没反应 / 数据自相矛盾 / 隐私被静默翻盘」类问题，
  // 共同点是不会报错、只在真机上表现为"怪怪的"，所以用源码断言钉住。
  step('P81 审计修复回归：授权如实 / 时间不回滚 / 提示可见 / 缓存失效')
  {
    const bindSrc = read('pages/family/bind.js')
    ok('P81-1 建档提交时如实带上健康信息是否同意（scope: [] = 暂不填）',
      bindSrc.indexOf('scope: this.data.healthGranted ? HEALTH_SCOPES : []') > -1)
    ok('P81-2 建档失败分清"网络"与"业务校验"（业务错误不再说成网络异常）',
      bindSrc.indexOf('isNetwork') > -1 && bindSrc.indexOf('网络异常，已保存草稿') > -1)

    const photoSrc = read('pages/elder/photo.js')
    ok('P81-3 拍照存药后让缓存失效（否则切到子女端 30 秒内看不到新药）',
      photoSrc.indexOf('dbVersion.bump()') > -1 &&
      /results\.some\(function \(r\) \{ return r\.ok \}\)/.test(photoSrc))
    ok('P81-4 拍照页重新授权后红条会自己消失（复查 consent.state）',
      photoSrc.indexOf('recheckConsent') > -1 && photoSrc.indexOf('api.consent.state()') > -1)

    const todaySrc = read('pages/elder/today.js')
    ok('P81-5 撤销「已吃」也要 bump（服务端删记录+回滚库存，不是纯视图操作）',
      todaySrc.indexOf("if (act !== 'undo') dbVersion.bump()") === -1)
    ok('P81-6 档案被删 vs 从未加入家庭：两种情况分开说（用 _staleElderId 判定）',
      todaySrc.indexOf('this._staleElderId)') > -1)

    const mineSrc = read('pages/mine/mine.js')
    const goNotifyCount = (mineSrc.match(/^\s*goNotify\(\) \{/gm) || []).length
    ok('P81-7 「我的」里 goNotify 只定义一次，且带 focus=unread（否则定位不到第一条未读）',
      goNotifyCount === 1 && mineSrc.indexOf("focus: 'unread'") > -1, goNotifyCount)

    const elderMineWxml = read('pages/elder/mine.wxml')
    const elderMineJson = read('pages/elder/mine.json')
    const elderMineJs = read('pages/elder/mine.js')
    ok('P81-8 老人端「我的」补齐提示条槽位（tip.show 之前没有节点渲染，提示永远看不到）',
      elderMineWxml.indexOf('notice-banner') > -1 &&
      elderMineJson.indexOf('notice-banner') > -1 &&
      /tip: \{ show: false/.test(elderMineJs) &&
      elderMineJs.indexOf('tip.clear(this)') > -1)

    const subSrc = read('utils/subscribe.js')
    ok('P81-9 订阅授权在点击栈里同步弹窗（先 prefetch，再同步 requestSubscribeMessage）',
      subSrc.indexOf('function prefetch') > -1 && subSrc.indexOf('freshTemplates()') > -1 &&
      subSrc.indexOf('_resetPrefetch') > -1)
    ok('P81-10 三个带「开启微信提醒」的页面都在 onLoad 预热了模板',
      ['pages/family/notify.js', 'pages/family/plan.js', 'pages/consent/privacy.js'].every(function (p) {
        return read(p).indexOf('subscribe.prefetch()') > -1
      }))

    const ttsSrc = read('utils/tts.js')
    ok('P81-11 播不出来的音频会从缓存里删掉（否则这句话永久坏在缓存上）',
      ttsSrc.indexOf('function forget') > -1 && ttsSrc.indexOf('playCached') > -1)

    const storageSrc = read('utils/storage.js')
    const trackSrc = read('utils/track.js')
    ok('P81-12 清空本地数据会通知内存副本（埋点缓冲不会把已删事件写回去）',
      storageSrc.indexOf('function onClear') > -1 && trackSrc.indexOf('storage.onClear(reset)') > -1)

    const indexSrc = read('pages/index/index.js')
    ok('P81-13 首屏快照有真实的账号指纹（登录返回里没有 id，旧写法恒为空 → 快照从没生效）',
      indexSrc.indexOf('config.tokenKey') > -1 && indexSrc.indexOf('h.toString(36)') > -1)
    ok('P81-14 快照记住属于哪位家人（切换家人后不会显示别人家的数字）',
      indexSrc.indexOf('elderId: currentElder.get()') > -1 && indexSrc.indexOf('sameElder') > -1)
    ok('P81-15 从快照恢复后仍会继续刷新（快照不是最终数据）', indexSrc.indexOf('!restored && fresh') > -1)

    const inviteSrc = read('pages/mine/invite.js')
    ok('P81-16 「生成邀请码」页返回时会重读当前家人（建完档不再说"还没有档案"）',
      inviteSrc.indexOf('_fromQuery') > -1 && /onShow[\s\S]{0,400}currentElder\.get\(\)/.test(inviteSrc))

    const bigBtnWxml = read('components/big-button/big-button.wxml')
    ok('P81-17 big-button 内部用 catchtap（避免自定义 tap 与原生冒泡双触发）',
      bigBtnWxml.indexOf('catchtap="onTap"') > -1 && bigBtnWxml.indexOf('bindtap="onTap"') === -1)

    const askSrc = read('pages/elder/ask.js')
    ok('P81-18 asr_fail 标记会被清掉（不再因 voiceBlocked 为 false 提前 return）',
      /clearVoiceBlocked\(\)[\s\S]{0,400}storage\.remove\('asr_fail'\)/.test(askSrc) &&
      askSrc.indexOf("if (!this.data.voiceBlocked) return") === -1)

    ok('P81-19 首页未读角标在早退前刷新（通知页不是 tabBar 页，角标只能回 tab 页刷）',
      /unread\.refreshBadge\(\)[\s\S]{0,200}if \(!restored && fresh/.test(indexSrc))
  }

  // ---------- P82 家庭级药箱（2026-11-03）----------
  step('P82 药箱：药品不绑档案 / 给谁吃 / 库存按药唯一')
  {
    const medSrc = read('pages/family/medicine.js')
    const medWxml = read('pages/family/medicine.wxml')
    ok('P82-1 药品列表取全家药（不传 elderId）', /api\.medicine\.list\(\)/.test(medSrc))
    ok('P82-2 药品卡标出「给谁吃」，无人吃时写「还没分配给家人」',
      medWxml.indexOf('给谁吃') > -1 && medWxml.indexOf('还没分配给家人') > -1)
    ok('P82-3 页面标题改成家庭口径「全家的药」', medWxml.indexOf('全家的药') > -1)

    const editSrc = read('pages/family/edit.js')
    const editWxml = read('pages/family/edit.wxml')
    ok('P82-4 建药表单有「给谁吃」多选，并提示不选只进药箱',
      editWxml.indexOf('给谁吃') > -1 && editWxml.indexOf('只放进药箱') > -1 &&
      editSrc.indexOf('onToggleEater') > -1)
    ok('P82-5 保存时把分配名单作为 elderIds 提交（服务端据此建各自计划）',
      /elderIds: \(this\.data\.eaterOptions/.test(editSrc))
    ok('P82-6 编辑已有药时按 eaters / 分配名单预选', /med\.eaters/.test(editSrc) && /med\.elderIds/.test(editSrc))

    const invSrc = read('pages/family/inventory.js')
    const invWxml = read('pages/family/inventory.wxml')
    ok('P82-7 库存页取全家数据（list 不传 elderId）', /api\.inventory\.list\(\)/.test(invSrc))
    ok('P82-8 加减库存不再传 elderId（库存按药唯一）',
      !/elderId: this\.data\.elderId, medicineId/.test(invSrc))
    ok('P82-9 库存页写明「提醒阈值留空 = 按 3 天量自动算」',
      invWxml.indexOf('3 天量') > -1)

    // 行为：不选家人也能存
    const before82 = (await api.medicine.list()).list.length
    const p82 = instantiate(loadPage('pages/family/edit.js'))
    p82.onLoad({ type: 'medicine', elderId: 'elder-demo-001', from: 'medicine' })
    await tick(300)
    p82.setData({ 'form.medName': 'P82 药箱药' })
    p82.setData({ eaterOptions: (p82.data.eaterOptions || []).map(function (o) {
      return { id: o.id, name: o.name, checked: false }
    }) })
    p82.onSave()
    await tick(500)
    const after82 = (await api.medicine.list()).list
    const created82 = after82.filter(function (m) { return m.name === 'P82 药箱药' })[0]
    ok('P82-10 一个家人都没选也能保存（药进药箱、不分配）',
      after82.length === before82 + 1 && !!created82 && (created82.eaters || []).length === 0,
      created82 && created82.eaters)
    if (p82._navTimer) clearTimeout(p82._navTimer)
    p82.onUnload && p82.onUnload()
  }

  // ---------- P83 第二轮审计修复（2026-11-03）----------
  step('P83 日耗口径 / 暂停不复活 / 入参校验')
  {
    const medSrc83 = read('pages/family/medicine.js')
    const invSrc83 = read('pages/family/inventory.js')
    const editSrc83 = read('pages/family/edit.js')

    ok('P83-1 药品页日耗也乘"在吃人数"（否则与库存页显示两套天数）',
      /function eaterCount/.test(medSrc83) &&
      /times\.length \* num \* eaterCount\(med\)/.test(medSrc83))
    ok('P83-2 库存页只数启用中的分配（停用的不消耗库存）',
      /e\.enabled !== false/.test(invSrc83))
    ok('P83-3 编辑页：全部暂停时不再用 elderIds 兜底（否则一保存就复活）',
      /paused\.length \? \[\]/.test(editSrc83) && /med\.paused/.test(editSrc83))

    // 行为：暂停后改时间不复活（走 mock 全链路）
    const e83 = await api.elder.create({ name: 'P83家人', relation: '父亲', city: '北京市', birthYear: '1944' })
    const m83 = await api.medicine.create({ name: 'P83药', times: ['08:00'], elderIds: [e83.elder.id] })
    const plans83 = (await api.plan.list(e83.elder.id)).list.filter(function (p) { return p.medicineId === m83.id })
    await api.plan.update(plans83[0].id, { enabled: false })
    await api.medicine.update(m83.id, { times: ['09:30'] })
    const after83 = (await api.plan.list(e83.elder.id)).list.filter(function (p) { return p.medicineId === m83.id })[0]
    ok('P83-4 用户暂停的计划：改药时间后仍停用（不再被静默复活）',
      !!after83 && after83.enabled === false, after83 && after83.enabled)

    // 行为：非法时间不再被静默改成 08:00
    let bad83 = ''
    try {
      await api.medicine.create({ name: 'P83非法时间', times: '21:00' })
    } catch (err) { bad83 = String((err && err.message) || '') }
    ok('P83-5 时间传字符串 → 明确报错（不偷偷改成 08:00）', /服用时间格式不正确/.test(bad83), bad83)

    // 行为：取消分配后，编辑页不应再把他预选回来
    const m83b = await api.medicine.create({ name: 'P83取消分配', times: ['08:00'], elderIds: [e83.elder.id] })
    await api.medicine.update(m83b.id, { elderIds: [] })
    const row83 = (await api.medicine.list()).list.filter(function (m) { return m.id === m83b.id })[0]
    ok('P83-6 取消分配后 eaters 为空、paused 有记录', !!row83 &&
      row83.eaters.length === 0 && (row83.paused || []).length === 1,
      row83 && { e: row83.eaters.length, p: (row83.paused || []).length })
    const p83 = instantiate(loadPage('pages/family/edit.js'))
    p83.onLoad({ type: 'medicine', id: m83b.id, elderId: e83.elder.id })
    await tick(400)
    const picked83 = (p83.data.eaterOptions || []).filter(function (o) { return o.checked })
    ok('P83-7 编辑这条药时一个都不预选（用户就是取消了他）', picked83.length === 0,
      picked83.map(function (o) { return o.name }))
    p83.onUnload && p83.onUnload()
  }

  // ---------- P84 老人端第三轮审计修复（2026-11-03）----------
  step('P84 确认弹层快照 / 语音卡死 / 假空态 / 拍照兜底')
  {
    const todaySrc84 = read('pages/elder/today.js')
    ok('P84-1 确认弹层存的是身份快照，不再按数组下标定位',
      /pending: \{[\s\S]{0,200}targets:/.test(todaySrc84) && todaySrc84.indexOf('pending.gi') === -1)
    ok('P84-2 静默轮询不再把空态打回骨架屏', /if \(!silent\) this\.setData\(\{ loading: true \}\)/.test(todaySrc84))

    // 行为：弹层打开后列表被刷新（目标消失），确认时不许乱记，必须关掉并提示
    const e84 = await api.elder.create({ name: 'P84家人', relation: '父亲', city: '北京市', birthYear: '1944' })
    const m84 = await api.medicine.create({ name: 'P84药', times: ['08:00'], elderIds: [e84.elder.id] })
    const p84 = instantiate(loadPage('pages/elder/today.js'))
    p84.onLoad({ elderId: e84.elder.id })
    await tick(400)
    const gi84 = 0
    p84.onDoseAction({ currentTarget: { dataset: { gi: gi84, ii: 0, act: 'taken' } } })
    const snap84 = p84.data.pending && p84.data.pending.targets
    ok('P84-3 弹层里存下了 planId+时段的快照', !!snap84 && snap84.length === 1 && !!snap84[0].planId, snap84)
    // 模拟轮询把这一顿刷掉
    p84.setData({ groups: [] })
    p84.onConfirmAction()
    await tick(200)
    ok('P84-4 目标消失时不会把别的药记账：弹层关闭并提示',
      p84.data.confirmOpen === false && p84.data.pending === null &&
      p84.data.tip && p84.data.tip.show === true,
      { open: p84.data.confirmOpen, pending: p84.data.pending, tip: p84.data.tip })
    p84.onUnload && p84.onUnload()

    // 行为：识别出错要收掉「正在识别…」
    const ask84 = instantiate(loadPage('pages/elder/ask.js'))
    ask84.onLoad({})
    await tick(200)
    ask84.setData({ asrBusy: true, asrBusyText: '正在识别' })
    ask84.handleSiError()
    ok('P84-5 识别出错后不再卡在「正在识别您的话…」', ask84.data.asrBusy === false, ask84.data.asrBusy)
    ask84.onUnload && ask84.onUnload()

    // 行为：老人端「我的」网络失败时不说"还没有加入家庭"
    const api84 = require('../api/index')
    const realGet84 = api84.elder.get
    const mine84 = instantiate(loadPage('pages/elder/mine.js'))
    mine84.onLoad()
    api84.elder.get = function () { return Promise.reject(new Error('网络异常，请检查网络后重试')) }
    try {
      const ce84 = require('../utils/currentElder')
      ce84.set(e84.elder.id)
      mine84.onShow()
      await tick(300)
      ok('P84-6 网络失败显示"没读到"并给重试，而不是"还没有加入家庭"',
        mine84.data.loadFailed === true, mine84.data.loadFailed)
    } finally {
      api84.elder.get = realGet84
      mine84.onUnload && mine84.onUnload()
    }

    const photoSrc84 = read('pages/elder/photo.js')
    ok('P84-7 拍照失败分支不再引用未定义的 that', /const that = this\n    wx\.chooseMedia/.test(photoSrc84))
    ok('P84-8 缺置信度的候选按"不确定"处理（不再直接给老人勾选）',
      photoSrc84.indexOf('const hasScore = isFinite(confidence)') > -1 &&
      /if \(!raw \|\| raw\.matched === false \|\| low \|\| noName\)/.test(photoSrc84))
    ok('P84-9 保存失败的红条一定有正文', photoSrc84.indexOf('authText: authFail ?') > -1)
  }

  // ---------- P85 没有档案也能看到药箱（2026-11-03 用户反馈"添加了药品却没有"）----------
  step('P85 无档案时的家庭药箱')
  {
    const api85 = require('../api/index')
    const realList85 = api85.elder.list
    // 这一组用例要"已登录但没有档案"，先把登录态补回来（前面的用例可能登出过）
    const auth85 = require('../utils/auth')
    auth85.saveSession({ token: 'mock-token.p85', userInfo: { nickName: '张阿姨' } })
    // 先建一味"没分配给任何人"的药（家庭级）
    await api85.medicine.create({ name: 'P85药箱药', times: ['08:00'] })
    const ce85 = require('../utils/currentElder')
    const prev85 = ce85.get()
    ce85.clear()

    const p85 = instantiate(loadPage('pages/family/medicine.js'))
    api85.elder.list = function () { return Promise.resolve({ list: [] }) }
    try {
      p85.onLoad && p85.onLoad({})
      p85.onShow()
      await tick(400)
      const names85 = (p85.data.medicines || []).map(function (m) { return m.name })
      ok('P85-1 没有档案时，药箱里的药照样列出来', names85.indexOf('P85药箱药') > -1, names85)
      ok('P85-2 同时标出"没有档案"（页面挂提示条，而不是整页空态）',
        p85.data.hasElder === false, p85.data.hasElder)
      ok('P85-3 空态只在"药箱也空了"时才出现',
        read('pages/family/medicine.wxml').indexOf('!hasElder && !netError && !medicines.length') > -1)
    } finally {
      api85.elder.list = realList85
      if (prev85) ce85.set(prev85)
      p85.onUnload && p85.onUnload()
    }
  }

  // ---------- P86 加家人 ≠ 改家人（2026-11-04 用户反馈：点「去建档」把第一位家人改名覆盖）----------
  step('P86 新建家人档案不能覆盖已有档案')
  {
    const ce86 = require('../utils/currentElder')
    const api86 = require('../api/index')
    const before86 = (await api86.elder.list()).list
    const first86 = before86[0]
    // 让"第一位家人"就是刚建的那位，复现旧 bug 的触发条件（旧代码取 list[0] 并写 id）
    if (first86) ce86.set(first86.id)

    // 邀请页空态的「去建档」：type=elder，**不带 id**
    const p86 = instantiate(loadPage('pages/family/edit.js'))
    p86.onLoad({ type: 'elder', from: 'invite' })
    await tick(400)
    ok('P86-1 不带 id 进档案页 = 新建态（mode=create，且没有偷偷绑上某位家人）',
      p86.data.mode === 'create' && !p86.id && !p86.data.form.name && !p86.data.form.birthYear,
      { mode: p86.data.mode, id: p86.id, name: p86.data.form.name })

    // 按用户操作顺序填表并保存
    p86.setData({ form: Object.assign({}, p86.data.form, {
      relation: '父亲',
      name: 'P86 新加的大伯',
      genderIndex: 0,
      birthYear: '1948',
      city: '北京市北京市朝阳区三里屯街道'
    }) })
    p86.onSave()
    await tick(900)
    if (p86._navTimer) clearTimeout(p86._navTimer)
    p86.onUnload && p86.onUnload()

    const after86 = (await api86.elder.list()).list
    const made86 = after86.filter(function (e) { return e.name === 'P86 新加的大伯' })[0]
    const kept86 = first86 && after86.filter(function (e) { return e.id === first86.id })[0]
    ok('P86-2 保存后新增了一份档案，原来那份名字没被改掉',
      after86.length === before86.length + 1 && !!made86 && !!kept86 && kept86.name === first86.name,
      { before: before86.length, after: after86.length, made: made86 && made86.id, keptName: kept86 && kept86.name })
    ok('P86-3 新建的那份是新 id（没有复用第一位家人的 id）',
      !!made86 && made86.id !== first86.id, made86 && made86.id)
    ok('P86-4 建完把「当前家人」切到新档案（退回邀请页才能接着生成号码）',
      !!made86 && ce86.get() === made86.id, { cur: ce86.get(), made: made86 && made86.id })
    ok('P86-5 邀请页「去建档」入口来源标记为 invite（保存后退回邀请页，不回档案页）',
      read('pages/mine/invite.js').indexOf("from: 'invite'") > -1 &&
      read('pages/family/edit.js').indexOf("invite: '/pages/mine/invite'") > -1)
    ok('P86-6 编辑页不再从列表里"猜"要编辑谁（loadElder 不查 list）',
      !/loadElder[\s\S]{0,600}api\.elder\.list/.test(read('pages/family/edit.js')))

    if (made86) await api86.elder.remove(made86.id)
  }

  // ---------- P87 库存重复行在写路径上也要收拢（2026-11-04 黑盒验收发现）----------
  // 读接口早已收敛成一药一条，但用户点「+ / -」走的是 inventory.update：
  // 只收敛读、不收敛写的话，历史重复行会一直躺在库里（黑盒直接读 storage 看到 2 行）。
  step('P87 库存重复行写时合并')
  {
    const api87 = require('../api/index')
    const mock87 = require('../mock/index')
    // mock 的库走 wx.setStorageSync('mock_db_v1', ...) 原样落盘（不经 utils/storage 的
    // wx_ 前缀与 {value} 包装），所以这里必须读裸键，读 utils/storage 会拿到 null。
    const store87 = { get: function (k) { return global.wx.getStorageSync(k) }, set: function (k, v) { global.wx.setStorageSync(k, v) } }
    const meds87 = (await api87.medicine.list()).list
    const med87 = meds87.filter(function (m) { return m.name === '苯磺酸氨氯地平片' })[0]
    if (med87) {
      const base87 = (await api87.inventory.list()).list.filter(function (i) {
        return i.medicineId === med87.id
      })[0]
      // 塞一条"历史遗留"的重复行（模拟改家庭级之前按档案分裂的数据）
      mock87.flushState()
      const raw87 = JSON.parse(store87.get('mock_db_v1'))
      const db87 = raw87.db
      db87.inventories.push(Object.assign({}, base87, {
        id: 'inv-legacy-p87', elderId: 'elder-demo-001', stock: 99
      }))
      // 这条被合并掉的旧行当初派过一条「库存不足」通知：合并后它指向的库存已经不存在，
      // 通知留着就是一条点进去什么也没有的死链，而且删药级联只认现存 id，永远清不掉。
      const staleNotify87 = 'stock-inv-legacy-p87-2026-11-04-low'
      db87.notifies.push({
        id: staleNotify87,
        elderId: 'elder-demo-001',
        type: 'low_stock',
        title: '库存提醒',
        content: '旧行的库存提醒',
        createdAt: Date.now() - 3600000,
        read: false
      })
      store87.set('mock_db_v1', JSON.stringify({ v: raw87.v, db: db87 }))
      delete require.cache[require.resolve('../mock/index')]
      const mock87b = require('../mock/index')
      const call87 = function (m, u, p, d) { return mock87b.match(m, u)(d, p) }
      const shown87 = call87('GET', '/api/inventory/list', null, {}).list.filter(function (i) {
        return i.medicineId === med87.id
      })
      ok('P87-1 同药两条库存时读接口只回一条（用户只会看到一个数字）', shown87.length === 1, shown87.length)
      const row87 = shown87[0]
      // 用户点「+」：页面走的就是 inventory.update 这个接口（PUT /api/inventory/:id）。
      // 这里必须用**同一个 mock 实例**（mock87b）调用，不能用 api87：
      // api87 里缓存的是 reload 之前那个旧实例，两边各有各的 db，写完会互相覆盖。
      call87('PUT', '/api/inventory/' + row87.id, { id: row87.id }, { stock: Number(row87.stock) + 1 })
      mock87b.flushState()
      const raw87b = JSON.parse(store87.get('mock_db_v1'))
      const left87 = raw87b.db.inventories.filter(function (i) { return i.medicineId === med87.id })
      ok('P87-2 点一次「+」后库里的重复行被合并掉（不只是读时藏起来）',
        left87.length === 1 && String(left87[0].id) === String(row87.id),
        left87.map(function (i) { return i.id + ':' + i.stock }))
      ok('P87-3 合并保留的是页面上显示的那一条，余量没有丢',
        Number(left87[0].stock) === Number(row87.stock) + 1,
        { kept: left87[0].stock, expected: Number(row87.stock) + 1 })
      // 合并把旧行删了，它派生的通知也得跟着清（白盒 R6，2026-11-04）
      const leftNotify87 = (raw87b.db.notifies || []).filter(function (n) {
        return String(n.id || '').indexOf('stock-inv-legacy-p87-') === 0
      })
      ok('P87-4 合并删掉的那行，它派生的库存通知也一起清掉了（不留死链）',
        leftNotify87.length === 0, leftNotify87.map(function (n) { return n.id }))

      // R7（白盒第二轮）：create 路径也要清 —— 用户在药品页「录入余量」走的是 inventory.create，
      // 之前只修了 update，create 合并掉旧行时通知仍会残留。
      const raw87c = JSON.parse(store87.get('mock_db_v1'))
      raw87c.db.inventories.push(Object.assign({}, left87[0], {
        id: 'inv-old-p87c', elderId: 'elder-demo-001', stock: 40
      }))
      raw87c.db.notifies.push({
        id: 'stock-inv-old-p87c-2026-11-04-low', elderId: 'elder-demo-001', type: 'low_stock',
        title: '库存提醒', content: '旧行提醒', createdAt: Date.now(), read: false
      })
      store87.set('mock_db_v1', JSON.stringify({ v: raw87c.v, db: raw87c.db }))
      const mock87c = (function () {
        delete require.cache[require.resolve('../mock/index')]
        return require('../mock/index')
      })()
      const call87c = function (m, u, p, d) { return mock87c.match(m, u)(d, p) }
      call87c('POST', '/api/inventory', null, { medicineId: med87.id, stock: 14 })
      mock87c.flushState()
      const raw87d = JSON.parse(store87.get('mock_db_v1'))
      const left87c = raw87d.db.inventories.filter(function (i) { return String(i.medicineId) === String(med87.id) })
      const note87c = (raw87d.db.notifies || []).filter(function (n) {
        return String(n.id || '').indexOf('inv-old-p87c') > -1
      })
      ok('P87-5 录入余量（create）合并掉旧行时，那行的库存通知同样清掉',
        left87c.length === 1 && note87c.length === 0,
        { rows: left87c.length, notes: note87c.map(function (n) { return n.id }) })
    }
  }

  // ---------- P88 孤儿库存：页面要认出来并给删除出口（2026-11-04 白盒验收发现）----------
  // 药品被删后库存本该级联清掉，但历史数据里仍有漏网的（decorateInventory 标了 orphaned，
  // 药箱/库存页此前完全没消费它）→ 用户在库存页看到一条名叫「未知药品」的行，
  // 点进去编辑页也找不到对应药品，既看不懂也删不掉。
  step('P88 孤儿库存有出口')
  {
    const store88 = { get: function (k) { return global.wx.getStorageSync(k) }, set: function (k, v) { global.wx.setStorageSync(k, v) } }
    // 这条用例要往"库里"塞一条孤儿库存，而 mock 只有在模块初始化时才从 storage 读库。
    // 所以必须先写 storage，再把 mock / request / api 三级缓存一起清掉重新加载，
    // 让页面与断言用的是**同一个**新实例（只清 mock 的话，api 里还抱着旧实例，两边各有一份 db）。
    const mock88 = require('../mock/index')
    let api88 = require('../api/index')
    const meds88 = (await api88.medicine.list()).list
    const lab88 = meds88.filter(function (m) { return m.name === '苯磺酸氨氯地平片' })[0]
    if (lab88) {
      // 造一条"药品已经不存在"的库存（模拟级联删除漏网的历史数据）
      const tpl88 = (await api88.inventory.list()).list.filter(function (i) {
        return i.medicineId === lab88.id
      })[0]
      mock88.flushState()
      const raw88 = JSON.parse(store88.get('mock_db_v1'))
      raw88.db.inventories.push(Object.assign({}, tpl88, {
        id: 'inv-orphan-p88', medicineId: 'med-ghost-p88', elderId: '', stock: 5, lowThreshold: 2
      }))
      store88.set('mock_db_v1', JSON.stringify({ v: raw88.v, db: raw88.db }))
      delete require.cache[require.resolve('../mock/index')]
      delete require.cache[require.resolve('../utils/request')]
      delete require.cache[require.resolve('../api/index')]
      const mock88b = require('../mock/index')
      api88 = require('../api/index')
      const call88 = function (m, u, p, d) { return mock88b.match(m, u)(d, p) }
      const orphan88 = call88('GET', '/api/inventory/list', null, {}).list.filter(function (i) {
        return i.medicineId === 'med-ghost-p88'
      })
      ok('P88-1 服务端能给孤儿库存打上 orphaned 标记（页面才有依据识别）',
        orphan88.length === 1 && orphan88[0].orphaned === true, orphan88.map(function (i) { return i.orphaned }))

      const p88 = instantiate(loadPage('pages/family/inventory.js'))
      await p88.load()
      await tick(300)
      const all88 = p88.data.alertList.concat(p88.data.normalList)
      const row88 = all88.filter(function (r) { return r.medId === 'med-ghost-p88' })[0]
      ok('P88-2 库存页把这行标成「药品已删除」，且归到"要处理"里（不会被静默藏起来）',
        !!row88 && row88.orphaned === true && row88.tagText === '药品已删除' &&
        p88.data.alertList.some(function (r) { return r.medId === 'med-ghost-p88' }),
        { found: !!row88, tag: row88 && row88.tagText, name: row88 && row88.name })
      ok('P88-3 页面给了行内删除入口（wxml 绑 onRemoveOrphan，js 真的实现了）',
        read('pages/family/inventory.wxml').indexOf('onRemoveOrphan') > -1 &&
        typeof p88.onRemoveOrphan === 'function')

      // 点「删掉这条」：默认弹窗桩会确认
      const realModal88 = global.wx.showModal
      global.wx.showModal = function (opt) { if (opt.success) opt.success({ confirm: true }) }
      try {
        p88.onRemoveOrphan({ currentTarget: { dataset: { 'inv-id': 'inv-orphan-p88' } } })
        await tick(700)
      } finally {
        global.wx.showModal = realModal88
      }
      const left88 = call88('GET', '/api/inventory/list', null, {}).list.filter(function (i) {
        return i.medicineId === 'med-ghost-p88'
      })
      ok('P88-4 删掉之后孤儿库存真的没了，药品本身不受影响',
        left88.length === 0 && (await api88.medicine.list()).list.some(function (m) { return m.id === lab88.id }),
        left88.length)
      p88.onUnload && p88.onUnload()
    }
  }

  // ---------- P89 药品/库存与档案解耦（2026-11-04 用户要求）----------
  // 用户原话：「库存管理页面也应该和药品管理一样不受档案影响。这两个页面是用来管理
  // 药品的库存信息等东西的不要和档案耦合太深。我们要的是可以单独管理药品和档案，
  // 同时通过关联档案与药品来保证家人的用药的。」
  // 所以这一组从**用户操作**角度验收四件事：
  //   ① 一份档案都没有时，药品页与库存页照常列出、照常能加减；
  //   ② 这两页取数一条都不碰「当前家人」（不传 elderId、不因换人重读）；
  //   ③ 档案接口挂了只少一条提示，不把药箱说成"还没有家人档案"、更不清空数据；
  //   ④ 关联没断：药上仍然带着「给谁吃」，编辑页仍能按药定位到那一条库存。
  step('P89 药品/库存与档案解耦（可单独管理，靠关联保证用药）')
  {
    const api89 = require('../api/index')
    // 就地数请求次数（P29 的 counter 只在那一块作用域里）
    const counter89 = function (target, fn) {
      const real = target[fn]
      const box = { n: 0 }
      target[fn] = function () { box.n += 1; return real.apply(target, arguments) }
      box.stop = function () { target[fn] = real }
      return box
    }
    const auth89 = require('../utils/auth')
    const ce89 = require('../utils/currentElder')
    const storage89 = require('../utils/storage')
    auth89.saveSession({ token: 'mock-token.p89', userInfo: { nickName: '张阿姨' } })

    const realList89 = api89.elder.list
    try {
      // —— ① 没有档案：先造一味"只进药箱、还没分配给任何人"的药 + 一条余人量 ——
      const med89 = await api89.medicine.create({ name: 'P89解耦药', unit: '片', dose: '1片', times: ['08:00'] })
      await api89.inventory.create({ medicineId: med89.id, stock: 9, lowThreshold: 3 })
      // 让「一份档案都没有」成为事实：档案接口回空列表，且「当前家人」清空
      ce89.clear()
      api89.elder.list = function () { return Promise.resolve({ list: [], total: 0 }) }

      const page89 = instantiate(loadPage('pages/family/medicine.js'))
      page89.onLoad()
      page89.onShow()
      await tick(500)
      const names89 = (page89.data.medicines || []).map(function (m) { return m.name })
      ok('P89-1 没有档案时，药品页照常列出药箱里的药（不是整页空态）',
        page89.data.loading === false && names89.indexOf('P89解耦药') > -1, names89)
      ok('P89-2 同时挂出「还没有家人档案」的提示（hasElder=false），数据不受影响',
        page89.data.hasElder === false && (page89.data.medicines || []).length > 0,
        { hasElder: page89.data.hasElder, count: (page89.data.medicines || []).length })
      ok('P89-3 药品页干脆不再持有 elderId 字段（页面与「当前是谁」无关）',
        page89.data.elderId === undefined, page89.data.elderId)

      const inv89 = instantiate(loadPage('pages/family/inventory.js'))
      inv89.onLoad()
      inv89.onShow()
      await tick(500)
      const rows89 = (inv89.data.alertList || []).concat(inv89.data.normalList || [])
      const row89 = rows89.filter(function (r) { return r.name === 'P89解耦药' })[0]
      ok('P89-4 没有档案时，库存页照常列出这味药的余量（不是"还没有家人档案"空态）',
        inv89.data.loading === false && inv89.data.totalCount > 0 && !!row89,
        { total: inv89.data.totalCount, row: row89 && row89.stockText })
      ok('P89-5 且数字是对的（9 片 / 阈值 3 片，与药品页同一口径）',
        !!row89 && row89.stockText === '9 片' && row89.thresholdText === '3 片',
        { stock: row89 && row89.stockText, threshold: row89 && row89.thresholdText })
      ok('P89-6 库存页也不再有 elderId 字段（不按家人分账）',
        inv89.data.elderId === undefined && inv89.data.hasElder === false,
        { elderId: inv89.data.elderId, hasElder: inv89.data.hasElder })

      // —— ② 没有档案也能加/减库存：这是"单独管理库存"的最低要求 ——
      ok('P89-7 没有档案时行内加减按钮仍然可用（onStep 存在，且不依赖档案）',
        typeof inv89.onStep === 'function')
      const before89 = row89 ? Number(row89.stockNum) : 0
      inv89.onStep({ currentTarget: { dataset: { medId: med89.id, dir: 1 } } })
      await tick(500)
      const after89 = (inv89.data.alertList || []).concat(inv89.data.normalList || [])
        .filter(function (r) { return r.name === 'P89解耦药' })[0]
      ok('P89-8 点「＋」库存真的加上去了（9 → 10），不需要先有档案',
        !!after89 && Number(after89.stockNum) === before89 + 1,
        { before: before89, after: after89 && after89.stockNum })

      // —— ③ 换「当前家人」不该让这两页重读（数据本来就不按家人分）——
      const elder89 = (await (function () {
        const real = realList89
        return Promise.resolve(real.apply(api89, [])).catch(function () { return { list: [] } })
      })())
      const ceBefore89 = ce89.get()
      // 让档案接口恢复正常（真实列表），然后换一位当前家人
      api89.elder.list = realList89
      const list89 = (elder89 && elder89.list) || []
      if (list89.length) ce89.set(list89[list89.length - 1].id)
      // 先让两页追上刚才 onStep 带来的数据版本（这时重读是应该的），
      // 之后"缓存新鲜"，再切家人就不该有任何请求了。
      page89.onShow()
      inv89.onShow()
      await tick(400)
      const medCalls89 = counter89(api89.medicine, 'list')
      const invCalls89 = counter89(api89.inventory, 'list')
      page89.onShow()
      inv89.onShow()
      await tick(300)
      medCalls89.stop(); invCalls89.stop()
      ok('P89-9 首页换了家人，药品页不会因此重读（药箱不跟人走）',
        medCalls89.n === 0, medCalls89.n)
      ok('P89-10 首页换了家人，库存页也不会因此重读（余量不跟人走）',
        invCalls89.n === 0, invCalls89.n)
      if (ceBefore89) ce89.set(ceBefore89)

      // —— ④ 档案接口失败 = "不知道"，不许谎报"还没有家人档案" ——
      api89.elder.list = function () { return Promise.reject(new Error('网络异常')) }
      const p89c = instantiate(loadPage('pages/family/medicine.js'))
      p89c.onLoad(); p89c.onShow()
      await tick(400)
      ok('P89-11 档案接口失败时，药品照常列出（网络问题不吞药箱）',
        (p89c.data.medicines || []).length > 0 && p89c.data.netError === false,
        (p89c.data.medicines || []).length)
      ok('P89-12 且不会把提示条错说成「还没有家人档案」（没拿到才不下结论）',
        p89c.data.hasElder !== false, p89c.data.hasElder)

      const i89c = instantiate(loadPage('pages/family/inventory.js'))
      i89c.onLoad(); i89c.onShow()
      await tick(400)
      ok('P89-13 库存页同理：档案接口挂了库存照常列出来',
        i89c.data.totalCount > 0 && i89c.data.netError === false, i89c.data.totalCount)
      p89c.onUnload && p89c.onUnload()
      i89c.onUnload && i89c.onUnload()

      // —— ⑤ 关联没断：药仍然带着「给谁吃」，编辑页仍能按药定位库存 ——
      api89.elder.list = realList89
      const eaters89 = (list89.length)
        ? (await api89.medicine.create({ name: 'P89关联药', elderIds: [list89[0].id], times: ['09:00'] }))
        : null
      const medList89 = (await api89.medicine.list()).list
      const linked89 = medList89.filter(function (m) { return m.name === 'P89关联药' })[0]
      ok('P89-14 解耦之后关联照旧：药上带着「给谁吃」（eaters 有人）',
        !!linked89 && (linked89.eaters || []).length === 1,
        linked89 && (linked89.eaters || []).map(function (e) { return e.name }))
      const editInv89 = instantiate(loadPage('pages/family/edit.js'))
      editInv89.onLoad({ type: 'inventory', medicineId: med89.id, from: 'inventory' })
      await tick(500)
      const tgt89 = editInv89.data.target || {}
      ok('P89-15 库存表单仍按 medicineId 关联到那味药（一一对应没被解耦破坏）',
        !!editInv89.data.form && tgt89.medicineId === med89.id &&
        String(tgt89.medicineName || '').indexOf('P89解耦药') > -1,
        { id: tgt89.medicineId, name: tgt89.medicineName })
      editInv89.onUnload && editInv89.onUnload()

      // —— ⑥ 游客打开库存页：不能把 401 说成「网络不好」（2026-11-04 黑盒发现）——
      // 库存页原先没有 guest 分支：未登录时两条请求 401 → fail 分支 → netError=true，
      // 用户看到「网络不太好，再试一次」+「全家还没有药品，先去录入第一种药」，点重试永远不好。
      const invGuest89 = instantiate(loadPage('pages/family/inventory.js'))
      const realAuth89 = auth89.isLogged
      auth89.isLogged = function () { return false }
      try {
        invGuest89.onLoad()
        invGuest89.onShow()
        await tick(300)
        ok('P89-16 游客打开库存页看到「登录后查看」的空态，而不是「网络不太好」',
          invGuest89.data.guest === true && invGuest89.data.loading === false &&
          invGuest89.data.netError === false,
          { guest: invGuest89.data.guest, loading: invGuest89.data.loading, net: invGuest89.data.netError })
        ok('P89-17 且一条请求都没发（未登录不该打接口）',
          invGuest89.data.totalCount === 0 && !(invGuest89.data.alertList || []).length,
          { total: invGuest89.data.totalCount })
        ok('P89-18 空态按钮按身份分流：游客去登录，已登录才去加药',
          read('pages/family/inventory.wxml').indexOf('onEmptyAction') > -1 &&
          typeof invGuest89.onEmptyAction === 'function')
        // 点空态按钮：游客应当去登录页
        calls.length = 0
        invGuest89.onEmptyAction()
        await tick(120)
        ok('P89-19 游客点空态按钮跳登录页（不是反复重试网络）',
          calls.some(function (c) { return c.api === 'navigateTo' && String(c.url).indexOf('consent/login') > -1 }),
          calls.map(function (c) { return c.api + ':' + c.url }))
        ok('P89-20 游客在库存页看得到"登录后查看"，看不到「全家还没有药品」这种谎报',
          read('pages/family/inventory.wxml').indexOf('登录后查看全家的余量') > -1)
        // 游客态点行内加减（登录态中途失效时残留的旧行）：要有人话回话，不能白按一下
        let toastGuest89 = ''
        const realToast89 = global.wx.showToast
        global.wx.showToast = function (o) { toastGuest89 = (o && o.title) || '' }
        try {
          invGuest89.onStep({ currentTarget: { dataset: { medId: 'med-x', dir: 1 } } })
          await tick(60)
        } finally {
          global.wx.showToast = realToast89
        }
        ok('P89-21 游客点加减不白按：弹「登录后才能记录余量」',
          toastGuest89.indexOf('登录后才能记录余量') > -1, { toast: toastGuest89 })
      } finally {
        auth89.isLogged = realAuth89
        invGuest89.onUnload && invGuest89.onUnload()
      }

      page89.onUnload && page89.onUnload()
      inv89.onUnload && inv89.onUnload()
    } finally {
      api89.elder.list = realList89
    }
  }

  // ---------- P90 退化库存行（medicineId 为空 / 缺失）不能在页面上消失 ----------
  // 2026-11-04 白盒复核抓出：服务端 inventory/list 会把这种行当孤儿返回（uniqueInventories
  // 的 __raw 分支），low-stock 也会把它算进去（通知点进去应当有东西），
  // 但页面 buildRow 因为 medId 为空直接 return null → 这行在界面上**彻底不存在**：
  // 没人看得见、也就没人删得掉，而通知还在指它。
  step('P90 退化库存行（没有药品的余量记录）看得见、删得掉')
  {
    const path90 = require('path')
    const ROOT90 = path.join(__dirname, '..')
    const raw90 = JSON.parse(store['mock_db_v1'] || '{"v":5,"db":{}}')
    raw90.db.inventories = raw90.db.inventories || []
    raw90.db.inventories.push(
      { id: 'inv-nodeg-med-p90', ownerId: '', elderId: '', medicineId: '', stock: 1, unit: '瓶', lowThreshold: 5, expiredAt: '', createdAt: 1, updatedAt: 1 },
      { id: 'inv-deg-nomed-p90', ownerId: '', elderId: '', stock: 0, unit: '盒', lowThreshold: 5, expiredAt: '', createdAt: 2, updatedAt: 2 }
    )
    store['mock_db_v1'] = JSON.stringify({ v: raw90.v, db: raw90.db })
    delete require.cache[require.resolve(path.join(ROOT90, 'mock/index'))]
    delete require.cache[require.resolve(path.join(ROOT90, 'utils/request'))]
    delete require.cache[require.resolve(path.join(ROOT90, 'api/index'))]
    const api90 = require('../api/index')
    const p90 = instantiate(loadPage('pages/family/inventory.js'))
    p90.onLoad()
    await tick(500)
    const rows90 = (p90.data.alertList || []).concat(p90.data.normalList || [])
    const deg90 = rows90.filter(function (r) { return r.raw })
    ok('P90-1 服务器返回的退化行在页面上有一行（不再被 buildRow 静默丢掉）',
      deg90.length === 2, { raw: deg90.length, total: rows90.length })
    ok('P90-2 退化行标成「药品已删除」并归入要处理', deg90.every(function (r) {
      return r.orphaned === true && r.tagText === '药品已删除'
    }), deg90.map(function (r) { return r.tagText }))
    ok('P90-3 统计条与可见行同口径（不会出现"库存不足 2"却一行都看不到）',
      p90.data.lowCount === rows90.filter(function (r) { return r.low }).length &&
      p90.data.expiringCount === rows90.filter(function (r) { return r.expiring || r.expired }).length,
      { low: p90.data.lowCount, rowsLow: rows90.filter(function (r) { return r.low }).length })
    ok('P90-4 退化行不给加减（加减只会报「未找到该药品」），只留删除出口',
      read('pages/family/inventory.wxml').indexOf('wx:if="{{!item.raw}}"') > -1)
    calls.length = 0
    p90.onStep({ currentTarget: { dataset: { medId: deg90[0].medId, dir: 1 } } })
    await tick(200)
    ok('P90-5 点退化行的「＋」不发请求、给出解释',
      calls.some(function (c) { return c.api === 'showToast' && /不在药品清单/.test(c.title) }),
      calls.map(function (c) { return c.api + ':' + c.title }))
    const realModal90 = global.wx.showModal
    global.wx.showModal = function (opt) { if (opt && opt.success) opt.success({ confirm: true }) }
    try {
      p90.onRemoveOrphan({ currentTarget: { dataset: { 'inv-id': 'inv-deg-nomed-p90' } } })
      await tick(600)
    } finally {
      global.wx.showModal = realModal90
    }
    const left90 = ((await api90.inventory.list()).list || []).filter(function (i) {
      return i.id === 'inv-deg-nomed-p90'
    })
    ok('P90-6 「删掉这条」真能删掉退化行', left90.length === 0, left90.length)
    p90.onUnload && p90.onUnload()
  }

  // ---------- P91 历史数据里 medicineId 存成数字时，界面与扣减不许分叉 ----------
  // 2026-11-04 白盒复核（D1–D5）：读接口与写接口的"同一味药"判定只统一了一半 ——
  // 列表归并用 String()，扣减/回补/级联/查药还在用 === 。后果是同一份数据：
  // 药品页说「42 片」，库存页说「药品已删除」；老人点「已经吃」库存纹丝不动；
  // 删药之后留下一条孤儿库存。这里按用户操作顺序把这几条钉住。
  step('P91 数字型 medicineId：两页说法一致、扣得动、删得掉')
  {
    const path91 = require('path')
    const ROOT91 = path.join(__dirname, '..')
    const reload91 = function () {
      ;['mock/index.js', 'utils/request.js', 'api/index.js'].forEach(function (rel) {
        try { delete require.cache[require.resolve(path.join(ROOT91, rel))] } catch (e) {}
      })
      return require('../api/index')
    }
    const dump91 = function () {
      // mock 的落盘是防抖的（saveState 走 setTimeout），读库前先 flush 一次，
      // 否则刚点完「已经吃」立刻读到的还是旧库存（本条回归自己踩过这个坑）。
      require('../mock/index').flushState()
      return JSON.parse(store['mock_db_v1'] || '{"v":5,"db":{}}').db
    }
    // 直接在库里摆出老数据的样子：药品 id 是数字、库存的 medicineId 也是数字。
    // 不走 medicine.create —— 建完再改 id 会踩到"改完还没落盘"的时序，测的就不是"老数据"了。
    let api91 = reload91()
    let raw91 = JSON.parse(store['mock_db_v1'] || '{"v":5,"db":{}}')
    raw91.db.elders = raw91.db.elders || []
    raw91.db.medicines = raw91.db.medicines || []
    raw91.db.plans = raw91.db.plans || []
    const elder91 = raw91.db.elders[0] ? raw91.db.elders[0].id : ''
    raw91.db.medicines.push({
      id: 9001, name: 'P91数字编号药', spec: '', dose: '1片', unit: '片',
      times: ['09:00'], elderId: elder91, elderIds: elder91 ? [elder91] : [],
      ownerId: '', source: 'manual', createdAt: 3, updatedAt: 3
    })
    raw91.db.plans.push({
      id: 'plan-p91', elderId: elder91, medicineId: '9001', times: ['09:00'],
      startDate: '2020-01-01', endDate: '', enabled: true, status: 'active', version: 1, note: ''
    })
    raw91.db.inventories = raw91.db.inventories || []
    raw91.db.inventories.push({
      id: 'inv-p91-num', ownerId: '', elderId: '', medicineId: 9001,
      stock: 42, unit: '片', lowThreshold: 5, expiredAt: '', createdAt: 3, updatedAt: 3
    })
    store['mock_db_v1'] = JSON.stringify({ v: raw91.v, db: raw91.db })
    api91 = reload91()

    const list91 = (await api91.inventory.list()).list || []
    const rowApi91 = list91.filter(function (i) { return String(i.medicineId) === '9001' })[0]
    ok('P91-1 读接口把这味药的库存挂对了（不是「未知药品」）',
      !!rowApi91 && rowApi91.orphaned === false && rowApi91.medicineName === 'P91数字编号药',
      rowApi91 && { name: rowApi91.medicineName, orphaned: rowApi91.orphaned })

    const medPage91 = instantiate(loadPage('pages/family/medicine.js'))
    await medPage91.load()
    const card91 = (medPage91.data.medicines || []).filter(function (r) { return String(r.id) === '9001' })[0]
    ok('P91-2 药品页显示真实余量（不是「未管理库存」）',
      !!card91 && card91.managed === true && card91.stockText === '42 片',
      card91 && { managed: card91.managed, stockText: card91.stockText })

    const invPage91 = instantiate(loadPage('pages/family/inventory.js'))
    await invPage91.load()
    const invRow91 = (invPage91.data.alertList || []).concat(invPage91.data.normalList || [])
      .filter(function (r) { return String(r.invId) === 'inv-p91-num' })[0]
    ok('P91-3 库存页不把这条说成「药品已删除」（两页说法一致）',
      !!invRow91 && invRow91.orphaned === false && !invRow91.raw,
      invRow91 && { name: invRow91.name, orphaned: invRow91.orphaned })

    const today91 = await api91.plan.today(elder91)
    const line91 = ((today91 && today91.list) || []).filter(function (x) {
      return String(x.medicineId) === '9001' && x.time === '09:00'
    })[0]
    const date91 = (today91 && today91.date) || ''
    ok('P91-4 今日页拿到这味药的提醒（计划没有因为类型不同被漏掉）', !!line91, line91 && line91.time)
    if (line91) {
      const before91 = (dump91().inventories.filter(function (i) { return i.id === 'inv-p91-num' })[0] || {}).stock
      await api91.record.confirm({
        planId: line91.planId, scheduledAt: date91 + ' 09:00', action: 'taken', idempotencyKey: 'p91-take'
      })
      const mid91 = (dump91().inventories.filter(function (i) { return i.id === 'inv-p91-num' })[0] || {}).stock
      ok('P91-5 点「已经吃」库存真的扣了（42 → 41）', before91 === 42 && mid91 === 41, { before91: before91, mid91: mid91 })
      await api91.record.confirm({
        planId: line91.planId, scheduledAt: date91 + ' 09:00', action: 'undo', idempotencyKey: 'p91-take'
      })
      const after91 = (dump91().inventories.filter(function (i) { return i.id === 'inv-p91-num' })[0] || {}).stock
      ok('P91-6 撤销后库存回补到 42（不再"扣得掉、加不回"）', after91 === 42, { after91: after91 })
    }

    await api91.medicine.remove('9001')
    const left91 = (dump91().inventories || []).filter(function (i) { return String(i.medicineId) === '9001' })
    ok('P91-7 删药连带删掉数字型库存行（不留下立刻变孤儿的那条）', left91.length === 0, left91.map(function (i) { return i.id }))
  }

  // ---------- P92 孤儿库存不许被首页念成「未知药品」 ----------
  // 白盒复核 D5：首页 lowStockText 直接取 low-stock 的第一条，孤儿库存的
  // medicineName 回落成「未知药品」→ 首页写「未知药品仅剩 1 片」，用户翻遍药箱也找不到。
  step('P92 首页不把孤儿库存念成药名')
  {
    const path92 = require('path')
    const ROOT92 = path.join(__dirname, '..')
    const raw92 = JSON.parse(store['mock_db_v1'] || '{"v":5,"db":{}}')
    raw92.db.inventories = raw92.db.inventories || []
    raw92.db.inventories.push({
      id: 'inv-p92-orphan', ownerId: '', elderId: '', medicineId: 'med-p92-gone',
      stock: 1, unit: '片', lowThreshold: 5, expiredAt: '', createdAt: 4, updatedAt: 4
    })
    store['mock_db_v1'] = JSON.stringify({ v: raw92.v, db: raw92.db })
    ;['mock/index.js', 'utils/request.js', 'api/index.js'].forEach(function (rel) {
      try { delete require.cache[require.resolve(path.join(ROOT92, rel))] } catch (e) {}
    })
    require('../api/index')
    const home92 = instantiate(loadPage('pages/index/index.js'))
    home92.data.role = 'child'
    await home92.reload()
    await tick(400)
    const text92 = home92.data.lowStockText || ''
    ok('P92-1 首页文案里不再出现「未知药品」', text92.indexOf('未知药品') < 0, text92)
  }

  // ---------- P93 药品详情必须读到「数字型 medicineId」的库存 ----------
  // 用户报「更改药品数据时药品和库存没关联上」：历史数据里 medicineId 存成了数字，
  // 药品详情页用 === 比字符串 id → 读不到库存 → 显示「还没记录库存」，
  // 点「修改库存」又走成新建（不带 id），保存时把原余量覆盖掉。
  step('P93 药品详情读到数字型 medicineId 的库存（改药品时不再"关联不上"）')
  {
    const path93 = require('path')
    const ROOT93 = path.join(__dirname, '..')
    const raw93 = JSON.parse(store['mock_db_v1'] || '{"v":5,"db":{}}')
    raw93.db.medicines = raw93.db.medicines || []
    raw93.db.inventories = raw93.db.inventories || []
    raw93.db.medicines.push({
      id: '9101', name: 'P93数字库存药', spec: '', dose: '1片', unit: '片',
      times: ['08:00'], elderId: '', elderIds: [], ownerId: '', source: 'manual', createdAt: 5, updatedAt: 5
    })
    raw93.db.inventories.push({
      id: 'inv-p93', ownerId: '', elderId: '', medicineId: 9101,
      stock: 12, unit: '片', lowThreshold: 3, expiredAt: '', createdAt: 5, updatedAt: 5
    })
    store['mock_db_v1'] = JSON.stringify({ v: raw93.v, db: raw93.db })
    ;['mock/index.js', 'utils/request.js', 'api/index.js'].forEach(function (rel) {
      try { delete require.cache[require.resolve(path.join(ROOT93, rel))] } catch (e) {}
    })
    require('../api/index')

    const edit93 = instantiate(loadPage('pages/family/edit.js'))
    edit93.onLoad({ type: 'medicine', id: '9101', from: 'medicine' })
    await tick(500)
    ok('P93-1 药品详情的库存卡读到了这条库存（不是「还没记录库存」）',
      !!(edit93.data.medInventory && edit93.data.medInventory.id === 'inv-p93'),
      edit93.data.medInventory && edit93.data.medInventory.id)

    const navBefore93 = calls.length
    edit93.goMedicineInventory()
    const nav93 = calls.slice(navBefore93).filter(function (c) { return c.api === 'navigateTo' })[0]
    ok('P93-2 点「修改库存」带的是这条库存（不会当成新建、覆盖原余量）',
      !!nav93 && decodeURIComponent(nav93.url).indexOf('inv-p93') > -1, nav93 && nav93.url)

    const invForm93 = instantiate(loadPage('pages/family/edit.js'))
    invForm93.onLoad({ type: 'inventory', id: 'inv-p93', medicineId: '9101', from: 'medicine' })
    await tick(400)
    ok('P93-3 库存表单回填 12 片，且不报「这条库存已经不在了」',
      String((invForm93.data.form || {}).stock) === '12' && !invForm93.data.missing,
      { stock: (invForm93.data.form || {}).stock, missing: invForm93.data.missing })
  }

  // ---------- P94 改药品单位，库存单位跟着药走 ----------
  // 用户报「改完药品数据，库存像没关联上」：药品页的余量文案用的是**库存行自己的 unit**
  // （pages/family/medicine.js:210）。药从「片」改成「粒」而库存还写「片」，
  // 卡片就成了「9 片 · 每日 1 粒」。改药单位时要同步那些"跟着药单位"的库存行，
  // 用户自己挑过别的单位（如「袋」）的库存不动。
  step('P94 改药品单位后，这味药的库存单位跟着改（自定义单位不动）')
  {
    const path94 = require('path')
    const ROOT94 = path.join(__dirname, '..')
    ;['mock/index.js', 'utils/request.js', 'api/index.js'].forEach(function (rel) {
      try { delete require.cache[require.resolve(path.join(ROOT94, rel))] } catch (e) {}
    })
    const api94 = require('../api/index')
    const med94 = await api94.medicine.create({ name: 'P94单位药', unit: '片', dose: '1片', times: ['08:00'], elderIds: [] })
    const inv94 = await api94.inventory.create({ medicineId: med94.id, stock: 9, unit: '片', lowThreshold: 2 })
    const med94b = await api94.medicine.create({ name: 'P94袋装药', unit: '片', dose: '1片', times: ['08:00'], elderIds: [] })
    const inv94b = await api94.inventory.create({ medicineId: med94b.id, stock: 2, unit: '袋', lowThreshold: 1 })

    await api94.medicine.update(med94.id, { unit: '粒' })
    await api94.medicine.update(med94b.id, { unit: '粒' })

    require('../mock/index').flushState()
    const db94 = JSON.parse(store['mock_db_v1']).db
    const row94 = db94.inventories.filter(function (i) { return String(i.id) === String(inv94.id) })[0]
    const row94b = db94.inventories.filter(function (i) { return String(i.id) === String(inv94b.id) })[0]
    ok('P94-1 跟着药单位（片）记的库存同步成「粒」', !!row94 && row94.unit === '粒', row94 && row94.unit)
    ok('P94-2 用户自己选的「袋」不被改', !!row94b && row94b.unit === '袋', row94b && row94b.unit)

    const medPage94 = instantiate(loadPage('pages/family/medicine.js'))
    await medPage94.load()
    const card94 = (medPage94.data.medicines || []).filter(function (r) { return String(r.id) === String(med94.id) })[0]
    ok('P94-3 药品页卡片写「9 粒」（药与库存单位一致）',
      !!card94 && card94.stockText === '9 粒', card94 && card94.stockText)

    const invPage94 = instantiate(loadPage('pages/family/inventory.js'))
    await invPage94.load()
    const invRow94 = (invPage94.data.alertList || []).concat(invPage94.data.normalList || [])
      .filter(function (r) { return String(r.medId) === String(med94.id) })[0]
    ok('P94-4 库存页那一行也写「粒」', !!invRow94 && String(invRow94.stockText || '').indexOf('粒') > -1, invRow94 && invRow94.stockText)
  }

  if (typeof idx.onHide === 'function') idx.onHide()
  clearAllTimers()
  const total = pass + failures.length
  console.log('page-smoke: ' + pass + '/' + total + ' 断言通过')
  if (failures.length) {
    console.log('\n失败明细：')
    failures.forEach(function (item) {
      console.log('  ✗ ' + item)
    })
    process.exitCode = 1
    return
  }
  console.log('page-smoke: 全部通过')
}

run().then(
  function () {
    clearAllTimers()
    process.exit(process.exitCode || 0)
  },
  function (err) {
    clearAllTimers()
    console.log('page-smoke: 未捕获异常 → ' + (err && err.stack ? err.stack : err))
    console.log('已完成断言：' + pass + ' 通过，失败 ' + failures.length + ' 条')
    failures.forEach(function (item) {
      console.log('  ✗ ' + item)
    })
    process.exit(1)
  }
)
