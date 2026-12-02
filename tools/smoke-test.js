// ============================================================
// tools/smoke-test.js —— 数据层冒烟 / 探针（node 直跑，无需开发者工具）
//
// 走真实链路：api/index.js → utils/request.js（mock 分支）→ mock/index.js，
// 只把 wx.* 换成本地桩，不 mock 业务函数本身。
//
// 用法：
//   node tools/smoke-test.js          # 全部断言，退出码 0 = 通过
//   npm run smoke
//
// 口径来源：docs/工程/工程基线.md §2 契约表 / §4 数据模型 / §6 验收口径。
// ============================================================
'use strict'

const store = {}
const toasts = []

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
    toasts.push(opt && opt.title)
  },
  showModal() {},
  request() {
    throw new Error('smoke: 用例不应走到真实 wx.request')
  }
}
global.getApp = function () {
  return null
}

const fs = require('fs')
const nodePath = require('path')

const api = require('../api/index')
const mock = require('../mock/index')
const config = require('../config/index')
// 工具链固定走 mock 分支：这些断言测的是数据契约，不依赖本地后端是否启动
config.mock = true
// 归属鉴权一并钉成「本地 mock 形态」（关）。原因（2026-10-10 定位）：
//   ① 本文件在 require config **之前**装了 global.wx → config 判定自己是「小程序端」→ ENV='prod'
//      → AUTHZ.ENFORCE 被自动打开。真实小程序端不会如此：鉴权判定在**服务端**，
//      客户端只负责带上 token（客户端这份 ENFORCE 其实没人读）。
//   ② 而 mock 分支（utils/request.js:127）**不注入** __token，只有真实 HTTP 分支才加
//      Authorization 头。于是「enforce 开 + 请求无 token」→ 所有带归属校验的 handler
//      一律回「请先登录」，冒烟/页面断言全线变红 —— 那不是代码坏了，是工具链造出了一个
//      现实中不存在的组合（mock 形态必然 ENV=local → ENFORCE=false）。
// 鉴权本身仍有专门门禁：本文件 S1/S1b/S2/S3/S4 各自**显式临时打开** ENFORCE 来断言，
// 云层对应断言在 cloud/handlers.test.js 的 S10-S13。
config.AUTHZ.ENFORCE = false
const util = require('../utils/util')
const track = require('../utils/track')

const ELDER = 'elder-demo-001'
const TODAY = util.formatTime(Date.now(), 'YYYY-MM-DD')
const YESTERDAY = util.formatTime(Date.now() - 24 * 60 * 60 * 1000, 'YYYY-MM-DD')

let pass = 0
const failures = []

function ok(name, cond, extra) {
  if (cond) {
    pass += 1
    return
  }
  failures.push(name + (extra === undefined ? '' : '  →  ' + JSON.stringify(extra)))
}

function rejects(name, promise, expectText) {
  return promise.then(
    function () {
      ok(name, false, '预期失败却成功')
    },
    function (err) {
      const text = String((err && err.message) || '')
      ok(name, expectText ? text.indexOf(expectText) > -1 : !!text, text)
    }
  )
}

function timesOf(list, time) {
  return list.filter(function (row) {
    return row.time === time
  })
}

async function run() {
  // ---------- A. 契约 / 路由 ----------
  const routes = mock.listRoutes()
  // 2026-10-26：新增 DELETE /api/inventory/:id 与 DELETE /api/visit/:id（复诊/库存可删）→ 56 + 2 = 58
  ok('A1 路由表 59 条（合规 5 + 库存录入/删除 + 审计 + 档案删除 + 地区 + 通知处置 + 订阅消息 2 + 埋点 3 + AI 状态 + 配对 2 + 开关 2 + 语音合成 1 + 复诊删除 1 + 看图问答 1）',
    routes.length === 59, routes.length)
  ok('A2 契约端点已注册（record/confirm）', routes.indexOf('POST /api/record/confirm') > -1)
  ok('A3 契约端点已注册（elder/:id GET）', routes.indexOf('GET /api/elder/:id') > -1)
  ok('A4 未登记接口返回 null（走真实网络）', mock.match('GET', '/not/registered') === null)
  // A5 语音播报相关端点（后台开关 + 合成）。三端都要挂：本地后端 / 云函数 / 云托管服务。
  ok('A5 功能开关与语音合成端点已注册（GET/PUT app/settings + POST tts）',
    routes.indexOf('GET /api/app/settings') > -1 &&
    routes.indexOf('PUT /api/app/settings') > -1 &&
    routes.indexOf('POST /api/tts') > -1)
  ok('A5b 三个服务入口都挂了 /api/tts（漏一个就会 404）',
    ['backend/server.js', 'cloud/app.js', 'cloud/server.js'].every(function (rel) {
      return read(rel).indexOf("'/api/tts'") > -1
    }))
  ok('A5c 语音合成走 OpenAI 兼容 /v1/audio/speech，且只有配好 tts 组才调用',
    read('backend/ai.js').indexOf('/v1/audio/speech') > -1 &&
    read('backend/ai.js').indexOf("ready('tts')") > -1)
  ok('A5d 后台面板有语音播报开关（令牌 + 保存到 admin 端点）',
    read('backend/dashboard.html').indexOf('ttsToggle') > -1 &&
    read('backend/dashboard.html').indexOf('/api/admin/app-settings') > -1)

  // ---------- B. 档案 eldel / consent ----------
  const listRes = await api.elder.list()
  ok('B1 种子档案存在', listRes.total >= 1 && listRes.list[0].id === ELDER, listRes.total)
  ok('B2 种子性别与称谓一致（爸爸=男）', listRes.list[0].gender === 'male', listRes.list[0].gender)
  await rejects('B3 档案必填校验（称谓）', api.elder.create({ city: '上海市' }), '称谓')

  const created = await api.elder.create({
    name: '测试舅舅',
    gender: 'male',
    birthYear: '1955',
    city: '苏州市',
    relation: '其他',
    mobile: '13900000000',
    allergy: ['青霉素类'],
    disease: ['糖尿病'],
    adviceTags: ['饭后服用'],
    doctorAdvice: '饭后半小时吃',
    dietTaboo: ['忌海鲜'],
    dietTabooNote: '虾蟹都别吃',
    note: '测试档案'
  })
  const newId = created.elder.id
  ok('B4 建档返回 elder + consentId', !!newId && !!created.consentId, created)
  const newElder = await api.elder.get(newId)
  ok('B5 医嘱/忌口字段未被白名单丢弃', newElder.adviceTags.length === 1 && newElder.dietTaboo[0] === '忌海鲜', newElder)
  const updated = await api.elder.update(newId, { dietTabooNote: '虾、蟹、贝类' })
  ok('B6 档案更新生效', updated.dietTabooNote === '虾、蟹、贝类', updated.dietTabooNote)
  const consents = await api.consent.list(newId)
  ok('B7 建档同时登记知情同意', consents.list.length === 1 && consents.list[0].scope.length === 3, consents.list.length)

  // ---------- C. 今日计划 / 三动作 / 幂等 ----------
  const today = await api.plan.today(ELDER)
  ok('C1 今日计划含三个时间点', ['08:00', '12:00', '20:00'].every(function (t) {
    return timesOf(today.list, t).length > 0
  }), today.list.map(function (r) { return r.time }))
  ok('C2 计划行字段齐全', !!today.list[0].planId && !!today.list[0].medicineName && !!today.list[0].status)

  const past = await api.plan.today(ELDER, YESTERDAY)
  ok('C3 昨日未确认全部判漏服', past.list.length > 0 && past.list.every(function (r) { return r.status === 'missed' }),
    past.list.map(function (r) { return r.status }))

  const taken1 = await api.record.confirm({
    planId: 'plan-001', scheduledAt: TODAY + ' 08:00', action: 'taken', idempotencyKey: 'smoke:taken-1'
  })
  ok('C4 已吃落库', taken1.status === 'taken' && taken1.quotaBack === 1, taken1)
  const taken2 = await api.record.confirm({
    planId: 'plan-001', scheduledAt: TODAY + ' 08:00', action: 'taken', idempotencyKey: 'smoke:taken-1'
  })
  ok('C5 同键幂等（不重复记账）', taken2.recordId === taken1.recordId && taken2.quotaBack === 0, taken2)

  const snoozed = await api.record.confirm({
    planId: 'plan-002', scheduledAt: TODAY + ' 12:00', action: 'snooze', idempotencyKey: 'smoke:snooze-2'
  })
  ok('C6 稍后返回 snoozed', snoozed.status === 'snoozed', snoozed)
  const remindAt = util.toDate(snoozed.nextRemindAt)
  ok('C7 稍后再提醒 = T+15 分钟',
    !!remindAt && Math.round((remindAt.getTime() - util.toDate(TODAY + ' 12:00').getTime()) / 60000) === config.REMINDER.SNOOZE_MINUTES,
    snoozed.nextRemindAt)
  const upgraded = await api.record.confirm({
    planId: 'plan-002', scheduledAt: TODAY + ' 12:00', action: 'taken', idempotencyKey: 'smoke:snooze-2'
  })
  ok('C8 稍后→已吃 可就地升级（同键不新增记录）', upgraded.status === 'taken' && upgraded.quotaBack === 1, upgraded)
  const records = await api.record.list(ELDER, TODAY)
  ok('C9 升级后该时段仅一条记录',
    records.list.filter(function (r) { return r.planId === 'plan-002' && r.slot === '12:00' }).length === 1,
    records.list.length)
  const afterUpgrade = await api.plan.today(ELDER)
  ok('C10 今日计划状态回显与记录一致',
    timesOf(afterUpgrade.list, '08:00')[0].status === 'taken' && timesOf(afterUpgrade.list, '12:00')[0].status === 'taken',
    afterUpgrade.list.map(function (r) { return r.time + ':' + r.status }))

  const skipped = await api.record.confirm({
    planId: 'plan-003', scheduledAt: TODAY + ' 20:00', action: 'skipped', idempotencyKey: 'smoke:skip-3'
  })
  ok('C11 跳过归一为 skipped', skipped.status === 'skipped', skipped)
  await rejects('C12 非法动作被拒', api.record.confirm({ planId: 'plan-001', action: 'xx' }), '无效操作')
  await rejects('C13 不存在的计划被拒', api.record.confirm({ planId: 'plan-404', action: 'taken' }), '未找到')

  // ---------- D. 通知 / 额度 ----------
  const notifies = await api.notify.list({ elderId: ELDER })
  ok('D1 通知列表含预置漏服通知',
    notifies.list.some(function (n) { return n.type === 'missed' }),
    notifies.list.map(function (n) { return n.type }))
  const unread = notifies.list.filter(function (n) { return !n.read })
  if (unread.length) {
    await api.notify.read([unread[0].id])
    const after = await api.notify.list({ elderId: ELDER })
    ok('D2 标记已读生效', after.list.filter(function (n) { return n.id === unread[0].id })[0].read === true)
  } else {
    ok('D2 标记已读生效', false, '无未读通知可测')
  }

  const quotaBefore = await api.notify.quota()
  ok('D3 额度总量 5', quotaBefore.total === config.REMINDER.QUOTA_TOTAL, quotaBefore)
  const reminded = await api.notify.remindMe({ elderId: ELDER })
  ok('D4 「给我发提醒」消耗 2',
    reminded.quotaBefore - reminded.quotaAfter === config.REMINDER.QUOTA_REMIND_ME_COST && reminded.delivered === true,
    reminded)
  const quotaAfter = await api.notify.quota()
  ok('D5 额度扣减落库', quotaAfter.remaining === reminded.quotaAfter, quotaAfter)
  const settings = await api.notify.settings(ELDER)
  ok('D6 通知设置默认值', settings.keyMedDailyLimit === 3 && settings.keyMedInstant === true, settings)
  const putSettings = await api.notify.updateSettings({ elderId: ELDER, keyMedInstant: false })
  ok('D7 通知设置可更新', putSettings.keyMedInstant === false, putSettings)

  await rejects('D8 额度耗尽后拒绝', (async function () {
    let last = null
    for (let i = 0; i < 5; i += 1) last = await api.notify.remindMe({ elderId: ELDER })
    return last
  })(), '额度')

  // ---------- E. 库存 / 复诊 / 过期 ----------
  const inventory = await api.inventory.list(ELDER)
  ok('E1 库存三条', inventory.list.length === 3, inventory.list.length)
  ok('E2 低库存标记正确',
    inventory.list.filter(function (i) { return i.low }).length === 1,
    inventory.list.map(function (i) { return i.low }))
  ok('E3 临期标记正确',
    inventory.list.filter(function (i) { return i.expiring }).length === 1,
    inventory.list.map(function (i) { return i.expiring }))
  ok('E4a 种子含一条已过期库存（档案页可演示置灰 + T9）',
    inventory.list.filter(function (i) { return i.expired }).length === 1,
    inventory.list.map(function (i) { return i.id + ':' + i.expired }))
  const expired = await api.inventory.update('inv-001', { expiredAt: util.formatTime(Date.now() - 3 * 24 * 60 * 60 * 1000, 'YYYY-MM-DD') })
  ok('E4 已过期标记 expired', expired.expired === true && expired.expiring === false, expired)
  const lowStock = await api.inventory.lowStock(ELDER)
  ok('E5 低库存/临期/过期清单包含已过期项',
    lowStock.list.some(function (i) { return i.id === 'inv-001' }) && lowStock.list.length === 3, lowStock.list.length)
  const visits = await api.visit.list(ELDER)
  ok('E6 复诊列表非空', visits.list.length >= 1, visits.list.length)
  const newVisit = await api.visit.create({ elderId: ELDER, title: '测试复诊', hospital: '市第一人民医院', visitAt: util.formatTime(Date.now() + 86400000, 'YYYY-MM-DD HH:mm') })
  ok('E7 新增复诊成功', !!newVisit.id && newVisit.reminded === false, newVisit)
  await rejects('E8 复诊必填校验（日期必填，项目可空）', api.visit.create({ elderId: ELDER }), '请填写复诊日期')

  // ---------- F. AI 整理 / 问答 ----------
  const organized = await api.ai.organize({ elderId: ELDER, rawText: '降压药早晚各一次，钙片睡前一片', from: 'text' })
  ok('F1 AI 整理命中常用药模板', organized.medicines.length >= 2 && organized.medicines[0].times.length === 2, organized.medicines)
  ok('F2 AI 整理带核对警示与建议', organized.warnings.length >= 2 && organized.suggestions.length >= 1, organized.warnings)
  const crossCheck = await api.ai.organize({ elderId: '', rawText: '医生说吃磺胺类药，早晚各一次', allergy: ['磺胺类'] })
  ok('F3 建档前 AI 整理也能做过敏交叉核对',
    crossCheck.warnings.some(function (w) { return w.indexOf('磺胺类') > -1 }), crossCheck.warnings)
  const noHit = await api.ai.organize({ elderId: ELDER, rawText: '降糖药每天一次', from: 'text' })
  ok('F4 未命中关键词给出待核对结构',
    noHit.medicines.length === 1 && noHit.medicines[0].name.indexOf('待核对') > -1, noHit.medicines[0].name)

  const usage = await api.ask.text({ elderId: ELDER, question: '这个药怎么吃' })
  ok('F5 用法用量来自本人档案', usage.answer.indexOf('苯磺酸氨氯地平片') > -1 && usage.answerType === 'judgment', usage)
  ok('F6 剂量文案不重复单位', usage.answer.indexOf('1片片') === -1 && usage.answer.indexOf('每次 1片') > -1, usage.answer)
  const advice = await api.ask.text({ elderId: ELDER, question: '医生怎么说的' })
  ok('F7 医嘱问答读到档案原文',
    advice.answer.indexOf('每天早上起床后测一次血压') > -1 && advice.answerType === 'archive', advice.answer)
  const diet = await api.ask.text({ elderId: ELDER, question: '西柚能不能吃' })
  ok('F8 忌口问答走保守裁决（不发许可）',
    diet.verdict === 'not_eat' && diet.answerType === 'judgment' && !!diet.disclaimer, diet)
  const unknownDiet = await api.ask.text({ elderId: ELDER, question: '榴莲能不能吃' })
  ok('F9 查不到依据也不放行', unknownDiet.verdict === 'ask_first' && unknownDiet.verdictKind === 'unknown', unknownDiet)
  const symptom = await api.ask.text({ elderId: ELDER, question: '血压有点高怎么办' })
  ok('F10 症状类转介子女/医生', symptom.answerType === 'refer_child', symptom)
  const noArchive = await api.ask.text({ elderId: '', question: '这个药怎么吃' })
  ok('F11 无档案时不返回他人档案内容', noArchive.answer.indexOf('苯磺酸氨氯地平片') === -1, noArchive.answer)
  const voice = await api.ask.voice({ elderId: ELDER, duration: 3 })
  ok('F12 语音问答返回转写与回答', !!voice.transcript && !!voice.answer, voice)

  // ---------- G. 拍照识药 / 药品写入 ----------
  const photo = await api.photo.recognize({ filePath: '/tmp/demo.jpg' })
  ok('G1 识别返回两条候选（含需人工确认项）',
    photo.items.length === 2 && photo.items.some(function (i) { return i.matched === false }), photo.items)
  const med = await api.medicine.create({ elderId: ELDER, name: '测试药D', times: [], unit: '' })
  ok('G2 药品写入：times 显式空数组 = 还没排时间；单位兜底为片',
    med.times.length === 0 && med.unit === '片', med)
  const medTimed = await api.medicine.create({ elderId: ELDER, name: '测试药D2', times: ['07:30'], unit: '片' })
  const syncedPlans = (await api.plan.list(ELDER)).list.filter(function (p) { return p.medicineId === medTimed.id })
  ok('G2a 带时间点的药品自动同步出用药计划（老人端立即可见）',
    syncedPlans.length === 1 && syncedPlans[0].times.join(',') === '07:30', syncedPlans)
  const plan = await api.plan.create({ elderId: ELDER, medicineId: med.id, times: ['09:00'] })
  ok('G3 计划写入成功', plan.medicineId === med.id && plan.enabled === true, plan)
  const today2 = await api.plan.today(ELDER)
  ok('G4 新计划进入今日清单', timesOf(today2.list, '09:00').length >= 1, today2.list.map(function (r) { return r.time }))
  const planList = await api.plan.list(ELDER)
  ok('G5 计划列表包含新计划', planList.list.some(function (p) { return p.id === plan.id }), planList.list.length)
  await api.medicine.remove(med.id)
  const afterRemove = await Promise.all([api.medicine.list(ELDER), api.plan.list(ELDER)])
  ok('G6 删除药品级联清理计划（不留孤儿行）',
    !afterRemove[0].list.some(function (m) { return m.id === med.id }) &&
    !afterRemove[1].list.some(function (p) { return p.medicineId === med.id }),
    afterRemove[1].list.map(function (p) { return p.medicineId }))
  ok('G7 缓存结构版本已升级（结构变化必须升版本）', mock.STORAGE_VERSION >= 2, mock.STORAGE_VERSION)

  // ---------- H. 工具 / 口径常量 ----------
  ok('H1 joinDose 不重复单位', util.joinDose('1片', '片') === '1片' && util.joinDose('2', '粒') === '2粒' && util.joinDose('', '片') === '',
    [util.joinDose('1片', '片'), util.joinDose('2', '粒'), util.joinDose('', '片')])
  ok('H2 幂等键格式 elderId:planId:yyyyMMdd:时段',
    util.buildIdempotencyKey('e1', 'p1', '2025-09-20', '08:00') === 'e1:p1:20250920:08:00',
    util.buildIdempotencyKey('e1', 'p1', '2025-09-20', '08:00'))
  ok('H3 提醒口径常量与基线一致',
    config.REMINDER.SNOOZE_MINUTES === 15 &&
    config.REMINDER.MISSED_JUDGE_MINUTES === 30 &&
    config.REMINDER.QUOTA_TOTAL === 5 &&
    config.REMINDER.QUOTA_REMIND_ME_COST === 2 &&
    config.REMINDER.QUOTA_CONFIRM_REFUND === 1, config.REMINDER)
  ok('H4 忌口保守策略：默认兜底不发许可',
    config.DIET_POLICY.DEFAULT_VERDICT === 'not_eat' && !!config.DIET_POLICY.VERDICT_TEXT.ask_first, config.DIET_POLICY)

  // ---------- K. 通知闭环（T-B）：库存告警派生 + 漏服额度补偿 + 老人端回执 ----------
  // 位置要求：K 必须在 J（一键删除）之前——J 会清空演示库。
  const invK = await api.inventory.list(ELDER)
  const expectAlerts = invK.list.reduce(function (n, i) {
    return n + (i.low ? 1 : 0) + (i.expiring ? 1 : 0) + (i.expired ? 1 : 0)
  }, 0)
  const noticesK = await api.notify.list({ elderId: ELDER })
  const stockNotices = noticesK.list.filter(function (n) { return n.type === 'low_stock' })
  ok('K1 库存/临期/过期各派生一条告警（条目 × 类型）',
    stockNotices.length === expectAlerts && expectAlerts >= 3,
    { got: stockNotices.length, expect: expectAlerts })
  ok('K2 告警文案含药品名与阈值/有效期',
    stockNotices.some(function (n) { return n.content.indexOf('库存不足') > -1 && n.content.indexOf('低于提醒阈值') > -1 }) &&
    stockNotices.some(function (n) { return n.content.indexOf('过期') > -1 && n.content.indexOf('有效期至') > -1 }),
    stockNotices.map(function (n) { return n.content.slice(0, 16) }))
  const noticesK2 = await api.notify.list({ elderId: ELDER })
  ok('K3 同一天重复打开通知列表不重复生成（幂等）',
    noticesK2.list.length === noticesK.list.length,
    { first: noticesK.list.length, again: noticesK2.list.length })

  // 额度先打到最低，才能看出漏服补偿 +k
  for (let i = 0; i < 6; i += 1) {
    try {
      await api.notify.remindMe({ elderId: ELDER })
    } catch (err) {
      break
    }
  }
  const quotaBeforeComp = (await api.notify.quota()).remaining
  const pastSlot = util.formatTime(Date.now() - 31 * 60 * 1000, 'HH:mm')
  const pastSlotDay = util.formatTime(Date.now() - 31 * 60 * 1000, 'YYYY-MM-DD')
  if (pastSlotDay === TODAY) {
    // 药品自带时间点会自动同步出计划（本轮新行为），不再手工建计划——
    // 手工再建一条会造成同一时段两条计划、两条漏服通知，补偿额翻倍
    const kMed = await api.medicine.create({ elderId: ELDER, name: '漏服补偿测试药E', unit: '片', times: [pastSlot] })
    const kPlans = (await api.plan.list(ELDER)).list.filter(function (p) { return p.medicineId === kMed.id })
    ok('K3a 新增药品自动同步出计划（同一药品只有一条）', kPlans.length === 1, kPlans.length)
    await api.notify.list({ elderId: ELDER })
    const quotaAfterComp = (await api.notify.quota()).remaining
    const expectDelta = Math.min(config.REMINDER.QUOTA_MISSED_COMPENSATE, config.REMINDER.QUOTA_TOTAL - quotaBeforeComp)
    ok('K4 判漏服时按 k 补偿额度（钳制上界）',
      quotaAfterComp - quotaBeforeComp === expectDelta && quotaAfterComp <= config.REMINDER.QUOTA_TOTAL,
      { before: quotaBeforeComp, after: quotaAfterComp, expect: expectDelta })
    await api.notify.list({ elderId: ELDER })
    ok('K5 同一条漏服只补偿一次',
      (await api.notify.quota()).remaining === quotaAfterComp,
      { after: quotaAfterComp })
    const missedBack = (await api.notify.list({ elderId: ELDER })).list.filter(function (n) {
      return n.type === 'missed' && n.quotaBack > 0
    })
    ok('K6 漏服通知带补偿留痕 quotaBack', missedBack.length >= 1, missedBack.map(function (n) { return n.quotaBack }))
  } else {
    console.log('  · K4–K6 跳过：当前距零点不足 31 分钟，今天不存在「已超 T+30」的时段（跨零点自动跳过）')
  }

  const receipts = await api.notify.list({ elderId: ELDER, type: 'remind_me' })
  ok('K7 老人端回执数据源可用且不含「额度/订阅」字样',
    receipts.list.length >= 1 &&
    receipts.list.every(function (n) { return n.content.indexOf('额度') === -1 && n.content.indexOf('订阅') === -1 }),
    receipts.list.length)

  // ---------- L. 家人端录入与编辑（T-C：F-A03 / F-C01 / F-E01 / F-E03） ----------
  // L 段放在 K 之后：库存扣减与复诊派生会改动数据，避免干扰 K 的「条目 × 类型」自洽断言。
  const medL = await api.medicine.create({ elderId: ELDER, name: '测试药F', dose: '1片', unit: '片', times: ['08:00', '20:00'] })
  const invL = await api.inventory.create({ elderId: ELDER, medicineId: medL.id })
  ok('L1 库存录入：留空 = 未管理库存，阈值缺省按 3 天量兜底',
    invL.managed === false && invL.low === false && invL.lowThreshold === 6, invL)
  const invL2 = await api.inventory.create({ elderId: ELDER, medicineId: medL.id, stock: 3, expiredAt: '2026-02' })
  ok('L2 重复录入按更新处理，只写到月份的有效期按月末折算',
    invL2.managed === true && invL2.stock === 3 && invL2.expiredAt === '2026-02-28', invL2)
  ok('L3 低库存判定（剩 3 ≤ 阈值 6）', invL2.low === true, invL2.low)
  await rejects('L4 库存不得为负', api.inventory.update(invL.id, { stock: -1 }), '0 以上')
  await rejects('L5 有效期格式校验', api.inventory.update(invL.id, { expiredAt: '2026/02' }), '有效期')

  const medS = await api.medicine.create({ elderId: ELDER, name: '测试药G', dose: '2粒', unit: '粒', times: ['08:00'] })
  const invS0 = await api.inventory.create({ elderId: ELDER, medicineId: medS.id, stock: 10 })
  const planS = await api.plan.create({ elderId: ELDER, medicineId: medS.id, times: ['08:00'] })
  const stockKey = 'smoke:stock-deduct'
  const stockOf = async function (medicineId) {
    const list = (await api.inventory.list(ELDER)).list
    return list.filter(function (i) { return i.medicineId === medicineId })[0]
  }
  await api.record.confirm({ planId: planS.id, scheduledAt: TODAY + ' 08:00', action: 'taken', idempotencyKey: stockKey })
  ok('L6 已吃扣减一次每次用量（2 粒）', (await stockOf(medS.id)).stock === 8, (await stockOf(medS.id)).stock)
  await api.record.confirm({ planId: planS.id, scheduledAt: TODAY + ' 08:00', action: 'taken', idempotencyKey: stockKey })
  ok('L7 同一条记录重复提交不重复扣减', (await stockOf(medS.id)).stock === 8, (await stockOf(medS.id)).stock)
  const planS2 = await api.plan.create({ elderId: ELDER, medicineId: medS.id, times: ['12:00'] })
  await api.record.confirm({ planId: planS2.id, scheduledAt: TODAY + ' 12:00', action: 'snooze', idempotencyKey: 'smoke:stock-snooze' })
  await api.record.confirm({ planId: planS2.id, scheduledAt: TODAY + ' 12:00', action: 'skipped', idempotencyKey: 'smoke:stock-skip' })
  ok('L8 稍后 / 跳过不扣减库存', (await stockOf(medS.id)).stock === 8, (await stockOf(medS.id)).stock)
  await api.inventory.update((await stockOf(medS.id)).id, { stock: 2 })
  const planS3 = await api.plan.create({ elderId: ELDER, medicineId: medS.id, times: ['18:00'] })
  await api.record.confirm({ planId: planS3.id, scheduledAt: TODAY + ' 18:00', action: 'taken', idempotencyKey: 'smoke:stock-empty' })
  const emptyNotices = (await api.notify.list({ elderId: ELDER })).list.filter(function (n) {
    return n.content.indexOf('建议盘点一次') > -1
  })
  ok('L9 扣到 0 时给家人一条「建议盘点一次」提示',
    (await stockOf(medS.id)).stock === 0 && emptyNotices.length === 1, emptyNotices.length)
  ok('L10 库存对象带 managed 标记（未管理库存不参与余量告警）', invS0.managed === true && typeof invS0.low === 'boolean')

  const versionBefore = ((await api.plan.list(ELDER)).list.filter(function (p) { return p.id === planS.id })[0] || {}).version || 1
  const planUpd = await api.plan.update(planS.id, { times: ['08:00', '20:00'], operatorName: '子女' })
  ok('L11 改时间点后 version 自增', planUpd.version === versionBefore + 1 && planUpd.times.join('/') === '08:00/20:00', planUpd)
  const planRow = (await api.plan.list(ELDER)).list.filter(function (p) { return p.id === planS.id })[0]
  ok('L12 旧版本归档可查（列表返回 archivedVersions）', planRow.archivedVersions >= 1, planRow.archivedVersions)
  await rejects('L13 时间点全空被拒', api.plan.update(planS.id, { times: [] }), '至少保留一个')
  await rejects('L14 非法时间点格式被拒', api.plan.update(planS.id, { times: ['25:00'] }), '至少保留一个')
  await api.plan.update(planS.id, { enabled: false, operatorName: '子女' })
  const stopped = (await api.plan.list(ELDER)).list.filter(function (p) { return p.id === planS.id })[0]
  ok('L15 停用不删除：计划仍在列表且状态为 stopped', !!stopped && stopped.enabled === false && stopped.status === 'stopped', stopped && stopped.status)
  const todayStopped = await api.plan.today(ELDER)
  ok('L16 停用后今日清单不再出现该计划', !todayStopped.list.some(function (r) { return r.planId === planS.id }))

  await api.elder.update(ELDER, { city: '北京市', operatorName: '女儿' })
  const elderAfter = await api.elder.get(ELDER)
  const audits = await api.audit.list({ entity: 'elder', entityId: ELDER, limit: 5 })
  const auditHit = audits.list[0]
  ok('L17 档案修改留痕：操作人 + 修改前后值可查（F-A03）',
    elderAfter.city === '北京市' && elderAfter.updatedBy === '女儿' && !!auditHit && auditHit.operatorName === '女儿' &&
    auditHit.changes.some(function (c) { return c.field === 'city' && c.from === '上海市' && c.to === '北京市' }),
    auditHit && auditHit.changes)
  await rejects('L18 档案必填校验（城市）', api.elder.update(ELDER, { city: '' }), '所在城市')

  const visitL = await api.visit.create({ elderId: ELDER, visitAt: util.formatTime(Date.now() + 2 * 24 * 60 * 60 * 1000, 'YYYY-MM-DD') })
  ok('L19 复诊只填日期即可录入（项目默认「去医院」）', visitL.title === '去医院' && visitL.done === false, visitL)
  await api.notify.list({ elderId: ELDER })
  const soonNotices = (await api.notify.list({ elderId: ELDER })).list.filter(function (n) {
    return n.id === 'visit-soon-' + visitL.id
  })
  ok('L20 复诊前 3 天派生一条临近提醒', soonNotices.length === 1, soonNotices.length)
  await api.visit.update(visitL.id, { visitAt: util.formatTime(Date.now() - 3 * 24 * 60 * 60 * 1000, 'YYYY-MM-DD') + ' 09:00' })
  const pastNotices = (await api.notify.list({ elderId: ELDER })).list.filter(function (n) {
    return n.id === 'visit-past-' + visitL.id
  })
  ok('L21 复诊逾期只提示一次「要不要记一下结果」',
    pastNotices.length === 1 && pastNotices[0].content.indexOf('要不要记一下结果') > -1,
    pastNotices[0] && pastNotices[0].content)
  const doneVisit = await api.visit.update(visitL.id, { done: true, operatorName: '女儿' })
  ok('L22 复诊可标记完成并留痕', doneVisit.done === true && doneVisit.doneAt > 0, doneVisit)
  await rejects('L23 复诊日期格式校验', api.visit.create({ elderId: ELDER, visitAt: '下周三' }), '请填写复诊日期')

  const medUpd = await api.medicine.update(medS.id, { dose: '2.5粒', isKeyMed: true, operatorName: '女儿' })
  ok('L24 药品可编辑（剂量按录入原文保存，不做换算）并回传新值',
    medUpd.dose === '2.5粒' && medUpd.isKeyMed === true, medUpd)
  const medAudit = await api.audit.list({ entity: 'medicine', entityId: medS.id, limit: 3 })
  ok('L25 药品修改同样进审计留痕（前后值可查）',
    medAudit.list.length >= 1 && medAudit.list[0].changes.some(function (c) { return c.field === 'dose' }),
    medAudit.list.length)


  // ---------- 地区接口（第三轮：后续走云端，先留接口） ----------
  const regionRoot = await api.region.list({})
  ok('G8 地区接口返回省级列表（含「其他（手动填写）」）',
    (regionRoot.list || []).length >= 5 && regionRoot.source === 'local' &&
    regionRoot.list.some(function (r) { return r.name.indexOf('其他') > -1 }), regionRoot.list.length)
  const regionCity = await api.region.list({ parentId: '四川省' })
  ok('G9 地区接口可按父级返回下级（四川省 -> 达州市…）',
    (regionCity.list || []).some(function (r) { return r.name === '达州市' }), (regionCity.list || []).map(function (r) { return r.name }))
  const regionTown = await api.region.list({ parentId: '四川省达州市万源市' })
  ok('G10 地区接口能下到镇一级（万源市 -> 太平镇）',
    (regionTown.list || []).some(function (r) { return r.name === '太平镇' }), (regionTown.list || []).map(function (r) { return r.name }))
  const skipStillOk = await api.record.confirm({ planId: 'plan-002', scheduledAt: TODAY + ' 12:00', action: 'skipped', idempotencyKey: 'smoke:skip-kept' })
  ok('G11 老人端不再提供「跳过」，但接口与数据口径保留 skipped（后续确认方式可用）',
    skipStillOk.status === 'skipped', skipStillOk)

  // ---------- J. 合规闭环：隐私授权（F-F02）+ 一键删除（F-F08）+ 越界拦截（F-B04/T12） ----------
  const policy = await api.consent.policy()
  ok('J1 政策含五项授权（健康/麦克风/手机号/订阅消息/短信）',
    (policy.scopes || []).map(function (s) { return s.key }).join(',') === 'health,mic,mobile,subscribe,sms',
    (policy.scopes || []).map(function (s) { return s.key }))
  ok('J2 五项授权各自的「为什么需要 / 不同意的降级」文案齐全',
    (policy.scopes || []).every(function (s) { return !!s.purpose && !!s.decline }),
    (policy.scopes || []).map(function (s) { return s.key }))
  ok('J3 删除范围与保留说明来自接口（不硬编码在页面）',
    (policy.cascade || []).length >= 8 && !!policy.retention, (policy.cascade || []).length)

  const state0 = await api.consent.state()
  const pick = function (state, key) {
    return (state.items || []).filter(function (i) { return i.key === key })[0]
  }
  ok('J4 默认状态：健康信息已同意（建档时同意过）', !!(pick(state0, 'health') || {}).granted)
  ok('J5 其余四项默认未同意（不默认勾选）',
    ['mic', 'mobile', 'subscribe', 'sms'].every(function (k) { return !(pick(state0, k) || {}).granted }),
    (state0.items || []).map(function (i) { return i.key + ':' + i.granted }))

  const revoked = await api.consent.revoke({ scope: ['ai_organize', 'photo_recognize', 'voice_ask'], evidence: 'smoke: 撤回健康信息' })
  ok('J6 撤回写 revoke 流水并返回版本与时间', !!revoked.revokedId && !!revoked.revokedAt && revoked.version === policy.version, revoked)
  const state1 = await api.consent.state()
  ok('J7 撤回后健康信息状态变为未同意', !(pick(state1, 'health') || {}).granted)
  await rejects('J8 未授权时 AI 整理被服务端拒绝（含降级说明）',
    api.ai.organize({ elderId: ELDER, rawText: '降压药早晚各一次', from: 'text' }), '健康信息授权已撤回')
  await rejects('J9 未授权时档案问答同样被拒绝',
    api.ask.text({ elderId: ELDER, question: '这个药怎么吃' }), '健康信息授权已撤回')

  await api.consent.agree({ scope: ['ai_organize', 'photo_recognize', 'voice_ask'], evidence: 'smoke: 重新同意' })
  const state2 = await api.consent.state()
  ok('J10 重新同意后恢复可用（撤回可逆）', !!(pick(state2, 'health') || {}).granted)
  const aiBack = await api.ai.organize({ elderId: ELDER, rawText: '降压药早晚各一次', from: 'text' })
  ok('J11 重新同意后 AI 整理恢复', aiBack.medicines.length >= 1, aiBack.medicines.length)

  await api.consent.revoke({ scope: ['voice_input'], evidence: 'smoke: 撤回麦克风' })
  const askStillWorks = await api.ask.text({ elderId: ELDER, question: '这个药怎么吃' })
  ok('J12 只撤回麦克风不影响问答（降级而非全停）', !!askStillWorks.answer, askStillWorks.answerType)

  const mobileRevoke = await api.consent.revoke({ scope: ['mobile'], evidence: 'smoke: 撤回手机号' })
  const eldersAfterMobile = await api.elder.get(ELDER)
  ok('J13 撤回手机号即清除档案里的手机号（数据处置）',
    eldersAfterMobile.mobile === '' && (mobileRevoke.dataHandled || []).length >= 1, mobileRevoke.dataHandled)

  const outOfScope = await api.ai.organize({ elderId: ELDER, rawText: '降压药能不能加一片？', from: 'text' })
  ok('J14 越界诉求一条都不整理（T12 落点）',
    outOfScope.medicines.length === 0 && outOfScope.rejected.length === 1 && !!outOfScope.rejected[0].reason,
    outOfScope.rejected)
  const normalText = await api.ai.organize({ elderId: ELDER, rawText: '降压药早晚各一次', from: 'text' })
  ok('J15 正常用药描述不被误判为越界',
    normalText.medicines.length >= 1 && normalText.rejected.length === 0, normalText.rejected)

  const erased = await api.consent.erase({ operatorName: '女儿' })
  const afterErase = await Promise.all([api.elder.list(), api.notify.list({})])
  ok('J16 一键删除级联清空业务数据',
    afterErase[0].total === 0 && afterErase[1].list.length === 0 && erased.counts.medicines >= 1, erased.counts)
  ok('J17 删除后空状态带 erased 标记（页面文案用）', afterErase[0].erased === true)
  ok('J18 删除出站内回执（含完成时间与保留说明）',
    !!erased.receipt && erased.receipt.content.indexOf('删除已完成') > -1 && erased.receipt.content.indexOf('保留') > -1,
    erased.receipt && erased.receipt.id)
  const keptConsents = await api.consent.list(ELDER)
  ok('J19 仅保留撤回流水作为最小审计留痕（不留健康内容）',
    keptConsents.list.length >= 1 && keptConsents.list.every(function (c) { return c.kind === 'revoke' }),
    keptConsents.list.length)

  // ---------- I. 页面 / 合规静态探针（数据层测不到的页面层回归）----------
  function read(rel) {
    return fs.readFileSync(nodePath.join(__dirname, '..', rel), 'utf8')
  }

  // 剔除注释（// 与 <!-- -->），用于「这个功能不许复活」这类断言：
  // 页面里常常留着一行「为何删除」的说明注释，那不是功能残留，
  // 但 indexOf 会一并命中，导致断言无法区分真残留与解释性注释。
  // 用「整块剥离」而不是逐行判断行首——多行注释的续行不以注释符开头，逐行法会漏。
  function stripComments(src) {
    return String(src || '')
      .replace(/<!--[\s\S]*?-->/g, '')  // wxml 注释块
      .replace(/\/\*[\s\S]*?\*\//g, '') // js/css 块注释
      .split('\n')
      .filter(function (line) { return line.trim().indexOf('//') !== 0 })
      .join('\n')
  }

  const appJson = JSON.parse(read('app.json'))
  ok('I1 全局导航标题已品牌化', appJson.window.navigationBarTitleText === '银龄安伴', appJson.window.navigationBarTitleText)

  const bindWxml = read('pages/family/bind.wxml')
  const profileWxml = read('pages/family/profile.wxml')
  ok('I2 页面不再硬拼剂量与单位（避免「每次 1片片」）',
    bindWxml.indexOf('item.dose}}{{item.unit}}') === -1 && profileWxml.indexOf('item.dose}}{{item.unit}}') === -1)
  ok('I3 页面改用后端/工具侧算好的文案', read('pages/family/profile.js').indexOf('util.joinDose') > -1)

  const T7 = '请按医生说的吃，别自己增减。不舒服就找家人或去医院。'
  const T8 = '档案内容由家人录入，银龄安伴只做整理与提醒，不提供诊断、处方和用药调整建议。'
  const T9 = '这盒药可能已经到期了，请与医生或药师确认还能不能吃。'
  ok('I4 T7 老人端常驻话术逐字落地',
    read('pages/mine/mine.wxml').indexOf(T7) > -1 && read('pages/elder/today.wxml').indexOf(T7) > -1,
    { mine: read('pages/mine/mine.wxml').indexOf(T7) > -1, elderToday: read('pages/elder/today.wxml').indexOf(T7) > -1 })
  ok('I5 T8 档案页底部常驻话术逐字落地', profileWxml.indexOf(T8) > -1)
  ok('I6 T9 过期提示逐字落地', profileWxml.indexOf(T9) > -1)

  const mineWxss = read('pages/mine/mine.wxss')
  ok('I7 我的页小字已达标（无 24/26rpx 小字）',
    mineWxss.indexOf('font-size: 24rpx') === -1 && mineWxss.indexOf('font-size: 26rpx') === -1)
  ok('I8 语义色收编：页面不再直接用 --color-text-placeholder',
    mineWxss.indexOf('--color-text-placeholder') === -1)

  const knowledge = require('../mock/knowledge')
  ok('I9 「无过敏史」不参与过敏原匹配', knowledge.tabooTerms('无过敏史').length === 0 && knowledge.tabooTerms('无特殊忌口').length === 0,
    knowledge.tabooTerms('无过敏史'))
  ok('I10 忌口标签还原出可匹配词', knowledge.tabooTerms('忌西柚/柚子').join(',') === '西柚,柚子', knowledge.tabooTerms('忌西柚/柚子'))
  ok('I11 隐私与授权页四文件齐全且已注册',
    appJson.pages.indexOf('pages/consent/privacy') > -1 &&
    ['js', 'json', 'wxml', 'wxss'].every(function (ext) {
      return fs.existsSync(nodePath.join(__dirname, '..', 'pages/consent/privacy.' + ext))
    }), appJson.pages.indexOf('pages/consent/privacy'))
  const mineWxml = read('pages/mine/mine.wxml')
  ok('I12 「我的」页有隐私与授权、删除数据两个入口',
    mineWxml.indexOf('隐私与授权') > -1 && mineWxml.indexOf('删除我的全部数据') > -1)
  ok('I13 T12 越界拦截话术逐字落地',
    bindWxml.indexOf('这一条不适合自动整理，请手动填写。') > -1)
  ok('I14 建档第 2 步独立同意面板（单独同意 + 不默认勾选）逐字落地',
    bindWxml.indexOf('这些信息属于敏感个人信息，我们需要您单独同意。') > -1 &&
    bindWxml.indexOf('同意并继续') > -1 &&
    bindWxml.indexOf('暂不填') > -1)
  const privacyJs = read('pages/consent/privacy.js')
  ok('I15 一键删除要求输入「删除」二字二次确认',
    privacyJs.indexOf("ERASE_WORD = '删除'") > -1 && privacyJs.indexOf('!== ERASE_WORD') > -1,
    privacyJs.indexOf('!== ERASE_WORD'))
  ok('I23 两端首页物理分开（子女端 child-home + 老人端 elder/today，首页不再承载老人视图）',
    read('pages/index/index.wxml').indexOf('include src="../../includes/child-home.wxml"') > -1 &&
    fs.existsSync(nodePath.join(__dirname, '..', 'includes/child-home.wxml')) &&
    !fs.existsSync(nodePath.join(__dirname, '..', 'pages/index/elder-home.wxml')) &&
    read('pages/index/index.js').indexOf('/pages/elder/today') > -1)
  ok('I24 老人端三动作由 config 驱动且不含「跳过」',
    read('config/index.js').indexOf('ELDER_ACTIONS') > -1 &&
    read('pages/elder/today.wxml').indexOf("data-act=\"skipped\"") === -1 &&
    read('pages/elder/today.wxml').indexOf('wx:for="{{actions}}"') > -1)
  ok('I25 地区数据源可切云端（接口 + 模式开关都在）',
    read('config/regions.js').indexOf('REGION_MODE') > -1 &&
    read('pages/family/bind.js').indexOf('api.region.list') > -1 &&
    read('pages/family/edit.js').indexOf('api.region.list') > -1 &&
    read('api/index.js').indexOf("'/api/region/list'") > -1)

  ok('I18 家人端编辑页四文件齐全且已注册',
    appJson.pages.indexOf('pages/family/edit') > -1 &&
    ['js', 'json', 'wxml', 'wxss'].every(function (ext) {
      return fs.existsSync(nodePath.join(__dirname, '..', 'pages/family/edit.' + ext))
    }))
  const elderPages = ['pages/elder/today.js', 'pages/elder/today.wxml', 'pages/elder/photo.js', 'pages/elder/photo.wxml', 'pages/elder/ask.js', 'pages/elder/ask.wxml']
  ok('I19 老人端页面无任何编辑入口（F-E02 / F-A09）',
    elderPages.every(function (rel) {
      const src = read(rel)
      return src.indexOf('goEdit') === -1 && src.indexOf('pages/family/edit') === -1
    }))
  const editWxml = read('pages/family/edit.wxml')
  const planBlock = editWxml.slice(editWxml.indexOf("type === 'plan'"), editWxml.indexOf("type === 'inventory'"))
  ok('I20 档案页有编辑入口；计划表单里剂量只读回显（无剂量输入），只有药品表单能改剂量原文（F-C01）',
    read('pages/family/profile.wxml').indexOf('goEdit') > -1 &&
    !!planBlock && planBlock.indexOf('form.dose') === -1 &&
    editWxml.indexOf('data-field="dose"') > -1)
  // 页面模块可加载探针：node --check 只查语法，抓不到「用到未定义的顶层常量」这类错误
  // （本次 edit 页的 TIME_SLOTS 就是靠这条抓出来的：data 里的 decorateTimes([]) 在模块加载时就会执行）
  const loadErrors = []
  const loadedPages = []
  global.Page = function (options) {
    loadedPages.push(options && options.data ? Object.keys(options.data).length : 0)
  }
  appJson.pages.forEach(function (route) {
    const rel = route + '.js'
    try {
      const full = nodePath.join(__dirname, '..', rel)
      delete require.cache[require.resolve(full)]
      require(full)
    } catch (err) {
      loadErrors.push(rel + ' → ' + (err && err.message))
    }
  })
  ok('I22 全部页面模块可加载（顶层代码无未定义引用）',
    loadErrors.length === 0 && loadedPages.length === appJson.pages.length,
    { errors: loadErrors, loaded: loadedPages.length, pages: appJson.pages.length })
  ok('I21 字段级用途标注齐全（F-A03 四项必备）',
    read('pages/family/edit.wxml').indexOf('usage.birthYear') > -1 &&
    read('pages/family/edit.wxml').indexOf('usage.name') > -1 &&
    read('pages/family/edit.wxml').indexOf('usage.disease') > -1 &&
    read('pages/family/edit.wxml').indexOf('usage.allergy') > -1)

  // I16 已按设计稿「完整原型」改写：老人端首页＝pages/elder/today（四栏里的「用药」屏），
  // 一屏给出全天的时段清单 + 每条的三个动作，靠底部四栏去「识别 / 语音 / SOS」；
  // 首页（index）不再承载老人视图（角色为老人端时 redirectTo elder/today）。
  ok('I16 老人端首页（elder/today）承载清单与动作，且旧元素与额度字样都不在',
    read('pages/elder/today.wxml').indexOf('wx:for="{{actions}}"') > -1 &&
    read('pages/elder/today.wxml').indexOf('onDose') > -1 &&
    // 旧元素必须真的消失（而不是只是不再显示）
    read('pages/elder/today.wxml').indexOf('最近一次提醒') === -1 &&
    read('pages/elder/today.wxml').indexOf('给我发提醒') === -1 &&
    read('pages/elder/today.wxml').indexOf('med-row') === -1 &&
    // 老人端不出现「额度 / 订阅」字样（只对子女端展示）
    read('pages/elder/today.wxml').indexOf('额度') === -1 &&
    read('pages/elder/today.wxml').indexOf('订阅') === -1 &&
    // 识别 / 语音入口改由底栏承担（2026-10-20 起底栏为三栏：用药 / 识别 / 语音，SOS 已下线）
    read('components/elder-tabbar/elder-tabbar.js').indexOf('/pages/elder/photo') > -1 &&
    read('components/elder-tabbar/elder-tabbar.js').indexOf('/pages/elder/ask') > -1 &&
    // T7 是红线：逐字、常驻、不折叠
    read('pages/elder/today.wxml').indexOf('请按医生说的吃，别自己增减。不舒服就找家人或去医院。') > -1)
  ok('I17 库存告警派生挂在通知列表上（deriveStock 被调用）',
    read('mock/index.js').indexOf('function deriveStock') > -1 &&
    read('mock/index.js').indexOf('deriveMissed()\n  deriveStock()') > -1)



  // ---------- M. 行为埋点与四个关键指标（F-F05） ----------
  // 三道闸门：事件白名单 → 字段白名单 → 敏感键 + 长文本。
  // 这一段的断言目标是「健康内容不可能出网」，而不是「埋点能收到多少数据」。
  ok('M1 未登记的事件名被整体丢弃',
    track.sanitize('unknown_event', { via: 'launch' }).ok === false &&
    track.sanitize('unknown_event', { via: 'launch' }).record === null)

  const white = track.sanitize('app_enter', { via: 'launch', medicineName: '苯磺酸氨氯地平片' })
  ok('M2 白名单外的字段被丢弃（只留 via）',
    !!white.record && white.record.via === 'launch' && white.record.medicineName === undefined,
    white.record)
  ok('M2 丢弃原因被记录，但不记录被丢弃的值',
    white.dropped.length === 1 && white.dropped[0].field === 'medicineName' &&
    white.dropped[0].reason === 'not_in_whitelist' &&
    JSON.stringify(white.dropped).indexOf('苯磺酸氨氯地平片') === -1,
    white.dropped)

  // 长文本闸门：这是防「健康原文顺着某个合法字段漏出去」的最后一道
  const HEALTHY_SENTENCE = '每天早上八点吃一片降压药，中午饭后吃两粒护心胶囊，千万不要自己停药'
  ok('M3 长文本闸门长度基准与 config 一致（断言本身不能写错阈值）',
    HEALTHY_SENTENCE.length > track.MAX_VALUE_LEN && track.MAX_VALUE_LEN === config.TRACK.MAX_VALUE_LEN,
    { len: HEALTHY_SENTENCE.length, max: track.MAX_VALUE_LEN })
  const longText = track.sanitize('archive_complete', { steps: HEALTHY_SENTENCE })
  ok('M3 超长自由文本被丢弃（合法字段名也救不了它）',
    !!longText.record && longText.record.steps === undefined &&
    longText.dropped[0] && longText.dropped[0].reason === 'value_not_short_scalar',
    longText)
  ok('M3 数组 / 对象一律丢弃（最容易被用来夹带原文的形态）',
    track.sanitize('app_enter', { via: { text: 'x' } }).record.via === undefined &&
    track.sanitize('app_enter', { via: ['a', 'b'] }).record.via === undefined)

  const SENSITIVE = ['medicineName', 'elderName', 'allergy', 'disease', 'mobile', 'question', 'doctorAdvice', 'rawText', 'transcript']
  ok('M4 敏感键黑名单命中健康 / 身份类字段名',
    SENSITIVE.every(function (k) { return track.isSensitiveKey(k) }) &&
    !track.isSensitiveKey('via') && !track.isSensitiveKey('action') && !track.isSensitiveKey('page'),
    SENSITIVE.filter(function (k) { return !track.isSensitiveKey(k) }))
  // 自洽：注册表里登记过的字段一个都不能命中黑名单，否则埋点会整体静默失效
  const registered = []
  Object.keys(config.TRACK.EVENTS).forEach(function (name) {
    config.TRACK.EVENTS[name].forEach(function (field) { registered.push(field) })
  })
  ok('M4 事件注册表与黑名单自洽（登记字段无一命中敏感键）',
    registered.length > 0 && registered.every(function (f) { return !track.isSensitiveKey(f) }),
    registered.filter(function (f) { return track.isSensitiveKey(f) }))

  // 服务端二次过滤（双保险）：页面侧已过滤过，服务端按同一份注册表再过滤一次
  const ing = await api.track.ingest({
    events: [
      { event: 'dose_confirm', at: Date.now(), acc: 'smoke-acc', action: 'taken', medicineName: '苯磺酸氨氯地平片', note: '血压 150' },
      { event: 'not_registered', at: Date.now(), acc: 'smoke-acc', action: 'taken' }
    ]
  })
  ok('M5 服务端二次过滤：健康字段与未登记事件都被拦下', ing.accepted === 1 && ing.dropped === 3, ing)

  const weekly = await api.metrics.weekly()
  const storedKeys = {}
  ;(weekly.events || []).forEach(function (e) {
    Object.keys(e).forEach(function (k) { storedKeys[k] = true })
  })
  ok('M5 落库事件只含「事件名 / 时间 / 账号 / 登记字段」，无健康字段',
    Object.keys(storedKeys).sort().join(',') === 'acc,action,at,event',
    Object.keys(storedKeys).sort())

  // 事件流水 append-only：只增不改
  const before = (await api.metrics.weekly()).events.length
  await api.track.ingest({ events: [{ event: 'kb_input', at: Date.now(), acc: 'smoke-acc', page: 'family/bind' }] })
  const after = (await api.metrics.weekly()).events.length
  ok('M6 埋点流水 append-only（只追加，不覆盖历史）', after === before + 1, { before: before, after: after })

  // 键盘输入：只计次数、只带页面名（D1 验证用）
  track.reset()
  track.kbInput('elder/today')
  track.kbInput('elder/today')
  track.kbInput('family/bind')
  const flushed = await track.flush()
  ok('M7 键盘输入按页面计数且缓冲整批上报', flushed.sent === 3 && track.pending() === 0, flushed)
  const kbWeekly = await api.metrics.weekly()
  ok('M7 键盘输入计数可读回（老人端 2 次 / 子女端 1 次）',
    kbWeekly.kbInput.byPage['elder/today'] >= 2 && kbWeekly.kbInput.byPage['family/bind'] >= 1,
    kbWeekly.kbInput.byPage)
  const kbFields = {}
  ;(kbWeekly.events || []).filter(function (e) { return e.event === 'kb_input' }).forEach(function (e) {
    Object.keys(e).forEach(function (k) { kbFields[k] = true })
  })
  ok('M7 键盘事件不承载输入内容（字段只有 事件/时间/账号/页面）',
    Object.keys(kbFields).sort().join(',') === 'acc,at,event,page', Object.keys(kbFields).sort())

  // 四个关键指标：口径逐字、结构可复算
  const summary = await api.metrics.summary()
  ok('M8 四个关键指标齐全且带定义 / 口径 / 分子 / 分母',
    summary.items.length === 4 && summary.items.every(function (i) {
      return !!i.key && !!i.name && !!i.define && !!i.formula &&
        typeof i.numerator === 'number' && typeof i.denominator === 'number'
    }), summary.items.map(function (i) { return i.key }))
  ok('M8 报表口径与 config 逐字一致（口径不许改写，只能缩小采集范围）',
    summary.items.every(function (item, idx) {
      const def = config.TRACK.METRICS[idx]
      return def && item.key === def.key && item.name === def.name &&
        item.define === def.define && item.formula === def.formula
    }))
  ok('M8 建档完成率按「同一账号去重」口径算（分母 = 去重进入数）',
    summary.items[0].key === 'archiveRate' && summary.items[0].aux.enters === summary.items[0].denominator,
    summary.items[0])
  ok('M8 次周确认率分母固定为 7 天',
    summary.items[2].key === 'confirmRate' && summary.items[2].denominator === 7)
  ok('M8 分母为 0 时返回 null，不编造 0%',
    summary.items.every(function (i) { return i.denominator > 0 || i.value === null }))
  ok('M9 指标统计窗口缺省为含今天在内的 7 天',
    summary.windowDays === 7 && summary.from < summary.to && summary.from <= util.formatTime(Date.now(), 'YYYY-MM-DD'),
    { from: summary.from, to: summary.to })

  // 通知有效率：标记动作落库（重进页面仍是标记后的状态）。
  // 本段跑在 J 段「一键删除」之后，库里的演示数据已被清空，因此这里自建一位老人与一条通知，
  // 不依赖前面段落留下的状态。
  const mElder = await api.elder.create({
    name: '埋点测试档案',
    gender: 'male',
    birthYear: '1950',
    city: '北京市',
    relation: '其他'
  })
  const mElderId = mElder.elder.id
  await api.notify.remindMe({ elderId: mElderId })
  const notifyForMark = (await api.notify.list({ elderId: mElderId })).list[0]
  const marked = await api.notify.handle({ id: notifyForMark.id, handled: 'useful' })
  ok('M10 通知可标记「有用 / 没用」并落库',
    marked.success === true && marked.handled === 'useful', marked)
  const afterMark = (await api.notify.list({ elderId: mElderId })).list.filter(function (n) {
    return n.id === notifyForMark.id
  })[0]
  ok('M10 标记状态可读回（不是只在页面上闪一下）', afterMark && afterMark.handled === 'useful', afterMark)
  await rejects('M10 标记不存在的通知被拒绝', api.notify.handle({ id: 'notify-not-exist', handled: 'useful' }), '未找到')

  // ---------- N. 设计吻合度与适老化硬指标的静态约定（t3 findings + captain 裁定） ----------
  // 这一段守的是「以后谁顺手改了文案/尺寸就会红」：全部是逐字或数值断言。

  // N1 老人端页头：四屏共用「应用名 + 👵 老人端 ⇄」，点一下能切回子女端（t3 F1 / t2 P4）
  const elderHeadJs = read('components/elder-head/elder-head.js')
  const elderHeadWxml = read('components/elder-head/elder-head.wxml')
  // 2026-10-15：组件改为**按页声明**（工具提示"全局自定义组件影响按需注入的效果"），
  // 所以这条断言从"已全局注册"改为"各屏各自声明"——契约更严格，漏一个就红（见 S19）。
  // 2026-10-20：SOS 屏下线，老人端由四屏变三屏。
  ok('N1 老人端三屏共用页头组件（应用名 + 老人端 ⇄），且各自按需声明',
    !appJson.usingComponents &&
    ['pages/elder/today', 'pages/elder/photo', 'pages/elder/ask'].every(function (route) {
      return read(route + '.wxml').indexOf('<elder-head') > -1 &&
        JSON.parse(read(route + '.json')).usingComponents['elder-head'] === '/components/elder-head/elder-head'
    }))
  ok('N1 页头「⇄」真的切回子女端（写 role=child + switchTab 首页），不是装饰',
    elderHeadJs.indexOf("storage.set('role', 'child')") > -1 &&
    elderHeadJs.indexOf("router.switchTab('/pages/index/index')") > -1 &&
    elderHeadWxml.indexOf('老人端') > -1 && elderHeadWxml.indexOf('⇄') > -1)

  // N2 端切换一键（设计稿②右上胶囊 + 登录页「一键切换」文案，t3 F11）
  ok('N2 子女端首页胶囊是一键切换（onSwitchToElder），「我的」页同一入口也会跳转',
    read('includes/child-home.wxml').indexOf('bindtap="onSwitchToElder"') > -1 &&
    read('pages/index/index.js').indexOf('onSwitchToElder()') > -1 &&
    read('pages/mine/mine.js').indexOf("router.switchTab('/pages/index/index')") > -1)

  // N3 老人端底栏：文字 ≥32rpx、图标 ≥56rpx（设计 34rpx/68rpx，t3 F6）
  const variablesSrc = read('styles/variables.wxss')
  // 字号/热区常写成 var(--token)，断言要把 token 解回数值再比，否则等于没测
  const rpxOf = function (decl) {
    const varMatch = String(decl || '').match(/var\((--[a-z-]+)\)/)
    if (varMatch) {
      const hit = variablesSrc.match(new RegExp(varMatch[1] + ':\\s*([0-9]+)rpx'))
      return hit ? Number(hit[1]) : NaN
    }
    return Number(String(decl).replace(/[^0-9]/g, ''))
  }
  const etabWxss = read('components/elder-tabbar/elder-tabbar.wxss')
  const etabTextSize = rpxOf((etabWxss.match(/\.etab__text\s*\{[^}]*font-size:\s*([^;]+);/) || [])[1])
  const etabIconSize = rpxOf((etabWxss.match(/\.etab__icon\s*\{[^}]*font-size:\s*([^;]+);/) || [])[1])
  ok('N3 老人端底栏文字 ≥32rpx、图标 ≥56rpx',
    etabTextSize >= 32 && etabIconSize >= 56, { text: etabTextSize, icon: etabIconSize })
  // 2026-10-20：SOS 栏已下线，底栏三栏统一走常规选中态（原"只有 SOS 选中才变红"一并移除）。
  const etabWxml = read('components/elder-tabbar/elder-tabbar.wxml')
  const etabJs = read('components/elder-tabbar/elder-tabbar.js')
  // 2026-10-31：老人端底栏加「我的」 → 三栏变四栏（SOS 仍然不能回来）
  ok('N3 底栏为四栏（用药 / 识别 / 语音 / 我的），且不再有 SOS 入口或 SOS 专属染色',
    etabJs.indexOf('/pages/elder/sos') === -1 &&
    etabWxml.indexOf('item.sos') === -1 &&
    etabWxss.indexOf('etab__item--sos') === -1 &&
    (etabJs.match(/url: '\/pages\/elder\//g) || []).length === 4 &&
    etabJs.indexOf("key: 'mine'") > -1)

  // N4 老人端三页导航标题按设计稿（《完整原型》第 312 行，t3 F26；SOS 页已下线）
  const ELDER_TITLES = {
    'pages/elder/today.json': '💊 用药提醒',
    'pages/elder/photo.json': '📷 拍照识别',
    'pages/elder/ask.json': '🎤 语音识别'
  }
  ok('N4 老人端三页导航标题逐字对齐设计稿',
    Object.keys(ELDER_TITLES).every(function (rel) {
      return JSON.parse(read(rel)).navigationBarTitleText === ELDER_TITLES[rel]
    }),
    Object.keys(ELDER_TITLES).map(function (rel) { return JSON.parse(read(rel)).navigationBarTitleText }))

  // N5 老人端用药屏：一顿一张卡 + 一对按钮（《完整原型》187-196）
// 「＋ 添加药品」灰态卡已按用户要求删除（老人端本来就不能加药，这张卡只占地方）。
// 断言随之改为「不得复活」，并保留一顿一张卡与按钮文案的原有检查。
  const todayWxml = read('pages/elder/today.wxml')
  ok('N5 一顿一张卡（药名多行合并在卡内）',
    todayWxml.indexOf('group.nameLines') > -1)
  ok('N5 老人端不显示「＋ 添加药品」卡（已删除，且不得复活）',
    todayWxml.indexOf('＋ 添加药品') === -1 &&
    todayWxml.indexOf('由子女端填写，老人端只读') === -1 &&
    todayWxml.indexOf('add-card') === -1)
  ok('N5 按钮文案逐字「✓ 已经吃 / 待会吃」且仍由 config.ELDER_ACTIONS 驱动',
    config.ELDER_ACTIONS.map(function (a) { return a.act + ':' + a.label }).join(',') === 'taken:✓ 已经吃,snooze:待会吃' &&
    todayWxml.indexOf('wx:for="{{actions}}"') > -1 &&
    todayWxml.indexOf('data-act="skipped"') === -1)
  // 裁定 1：F4（「还要吃 N 次药」大字）与 F5（📞/🔊 两个 ghost 按钮）明确不补，登记为原型冲突
  ok('N5 按裁定不补的两个原型冲突项没有被偷偷加上',
    todayWxml.indexOf('给女儿打电话') === -1 && todayWxml.indexOf('听语音提醒') === -1)

  // N6 「语音 · 方言切换」卡按设计稿在识别页（page-2），不在语音页（t3 F13 / 裁定 6）
  ok('N6 方言切换卡在识别页，语音页保留按住说话 / 识别结果 / 常用指令四宫格',
    read('pages/elder/photo.wxml').indexOf('语音 · 方言切换') > -1 &&
    read('pages/elder/ask.wxml').indexOf('语音 · 方言切换') === -1 &&
    read('pages/elder/ask.wxml').indexOf('按住说话') > -1 &&
    read('pages/elder/ask.wxml').indexOf('常用指令') > -1)

  // N7 键盘输入的范围（产品原则的演进，见下）：
  //  · today 页仍是**零键盘**——老人在这一页没有任何输入框（SOS 页已于 2026-10-20 下线）；
  //  · ask 页按用户要求新增了「打字提问」输入框，但**默认收起**：老人端主路径
  //    仍是按住说话 + 四宫格 + 常用指令，键盘只是第二条路。
  //    因此这里守的不再是「整页无 input」，而是「只有 ask 页有，且默认收起、
  //    有明确的开合入口」——防止将来有人把输入框挪进拍照页或平铺到主路径上。
  ok('N7 老人端 today 页仍零键盘；ask 与 photo 页的输入框均为「附加路」且不挤掉语音主路径',
    ['pages/elder/today.wxml'].every(function (rel) {
      return read(rel).indexOf('<input') === -1 && read(rel).indexOf('<textarea') === -1
    }) &&
    read('pages/elder/photo.wxml').indexOf('onVoiceAsk') > -1 &&
    read('pages/elder/photo.js').indexOf("'/pages/elder/ask'") > -1 &&
    // ask 页：输入区包在 wx:if="{{typing}}" 里，且有一个开合按钮
    read('pages/elder/ask.wxml').indexOf('<input') > -1 &&
    read('pages/elder/ask.wxml').indexOf('wx:if="{{typing}}"') > -1 &&
    read('pages/elder/ask.wxml').indexOf('bindtap="onToggleTyping"') > -1 &&
    // 主路径没被挤掉：按住说话与四宫格仍在
    read('pages/elder/ask.wxml').indexOf('按住说话') > -1 &&
    read('pages/elder/ask.wxml').indexOf('常用指令') > -1 &&
    // data 里 typing 初始为 false（默认收起）
    /typing:\s*false/.test(read('pages/elder/ask.js')))

  // N7b 拍照识药页「问问这药」新增打字输入框（用户要求）。
  // 与 ask 页同一判断：输入框是附加路，🎤「说出来问」仍是老人端主路径，必须都在。
  ok('N7b 识药页「问问这药」有输入框 + 发送，且 🎤 语音入口同时保留（两条提问路并存）',
    read('pages/elder/photo.wxml').indexOf('class="qa__input"') > -1 &&
    read('pages/elder/photo.wxml').indexOf('bindtap="onQaSend"') > -1 &&
    read('pages/elder/photo.wxml').indexOf('bindinput="onQaInput"') > -1 &&
    // 语音入口没被取代
    read('pages/elder/photo.wxml').indexOf('🎤 说出来问') > -1 &&
    // 两条路走同一个接口，不新增后端能力
    /submitQa[\s\S]{0,600}api\.ask\.text/.test(read('pages/elder/photo.js')) &&
    read('pages/elder/photo.js').indexOf('submitQa(question)') > -1)

  // N7c 语音页回答卡片的位置：必须在**话筒下面、打字框上面**（用户指定）。
  // 原先它排在页面最底（常用指令之后），老人问完一句要往下滚很久才看得到回答。
  // 这里用下标比较把顺序锁死——纯indexOf 存在看不出「谁在前谁在后」的问题。
  ok('N7c 语音页顺序：话筒 → 回答 → 打字 → 常用指令（回答紧跟提问，不必下滚）',
    (function () {
      const w = read('pages/elder/ask.wxml')
      const mic = w.indexOf('大语音按钮：按住说话')
      const ans = w.indexOf('回答卡片：放在')
      const type = w.indexOf('打字提问（用户要求新增）')
      const quick = w.indexOf('常用指令：四宫格')
      return mic > -1 && ans > mic && type > ans && quick > type
    })())

  // N7c 回答出现后自动滚进视野：它在页面中部，而答案出现前并不存在，
  // 不滚一下老人看着还是空白。定时器必须在 onUnload 回收，否则页面退出后仍会 setData。
  // 回收检查用「onUnload 到下一个顶层方法」这一段，而不是固定长度的窗口——
  // 窗口大小是脆的：方法体一改就误报（踩过一次）。
  ok('N7c 回答渲染后滚入视野，且滚动定时器在 onUnload 回收',
    (function () {
      const j = read('pages/elder/ask.js')
      const seg = (j.split('onUnload()')[1] || '').split(/\n  [a-zA-Z_$][\w$]*\s*\(/)[0]
      return j.indexOf('scrollToAnswer()') > -1 &&
        j.indexOf("select('.answer-card')") > -1 &&
        j.indexOf('this.scrollTimer') > -1 &&
        /clearTimeout\(this\.scrollTimer\)/.test(seg)
    })())

  // N8（原 SOS 主按钮与拨打时间轴）随 2026-10-20 SOS 页下线一并移除。

  // N9 进度环三处同一口径（按完成比例画弧，t3 F7）
  ok('N9 首页 / 用药页 / 老人端用药页的进度环都用 conic-gradient 按比例画弧',
    read('pages/index/index.js').indexOf('conic-gradient') > -1 &&
    read('pages/family/plan.js').indexOf('conic-gradient') > -1 &&
    read('pages/elder/today.js').indexOf('conic-gradient') > -1 &&
    read('includes/child-home.wxml').indexOf('ringStyle') > -1 &&
    read('pages/family/plan.wxml').indexOf('ringStyle') > -1)

  // N10 家里动态「全部 ›」不挂死链（t3 F16 / 裁定 7）
  ok('N10 「家里动态」补了「全部 ›」且跳到「用药」栏（不是死链）',
    read('includes/child-home.wxml').indexOf('全部 ›') > -1 &&
    /dynamic-title__all[^>]*bindtap="goPlan"/.test(read('includes/child-home.wxml')))

  // N11 适老化硬指标：对比度复算（t3 F18/F19，裁定 9）
  const wcagLin = function (v) {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  const wcagLum = function (hex) {
    const h = hex.replace('#', '')
    const r = parseInt(h.slice(0, 2), 16)
    const g = parseInt(h.slice(2, 4), 16)
    const b = parseInt(h.slice(4, 6), 16)
    return 0.2126 * wcagLin(r) + 0.7152 * wcagLin(g) + 0.0722 * wcagLin(b)
  }
  const wcagRatio = function (a, b) {
    const la = wcagLum(a)
    const lb = wcagLum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const tokens = {}
  ;(read('styles/variables.wxss').match(/--[a-z-]+:\s*#[0-9a-fA-F]{6}/g) || []).forEach(function (line) {
    const parts = line.split(':')
    tokens[parts[0].trim()] = parts[1].trim()
  })
  const LIGHT_BGS = ['#ffffff', '#F2FAF6', '#EDF9F4', '#F4FBF7', '#E3EFE9', '#E7F6EF', '#FEEEE7']
  const TEXT_TOKENS = ['--color-text-secondary', '--color-text-muted', '--color-text-placeholder']
  const badContrast = []
  TEXT_TOKENS.forEach(function (token) {
    LIGHT_BGS.forEach(function (bg) {
      const ratio = wcagRatio(tokens[token], bg)
      if (ratio < 4.5) badContrast.push(token + ' on ' + bg + ' = ' + ratio.toFixed(2))
    })
  })
  ok('N11 次级文字 / 占位符在所有浅底上均 ≥4.5:1（含 #E3EFE9 与 #FEEEE7）',
    badContrast.length === 0, badContrast)
  ok('N11 白字底色仍 ≥4.5:1（主色 / 深主色 / 深红）',
    wcagRatio('#ffffff', tokens['--color-primary']) >= 4.5 &&
    wcagRatio('#ffffff', tokens['--color-primary-dark']) >= 4.5 &&
    wcagRatio('#ffffff', tokens['--color-danger-deep']) >= 4.5,
    { primary: wcagRatio('#ffffff', tokens['--color-primary']).toFixed(2) })

  // N12 适老化硬指标：正文 ≥32rpx、可点胶囊热区 ≥88rpx（t3 F30，裁定 8）
  //
  // 例外白名单（2026-10-19）：**只**放行登录页协议那一行的 28rpx，配额 1 次。
  // 依据：它是随主按钮一起出现的法律脚注，不是正文；32rpx 下"我已阅读并同意
  // 《用户服务协议》《隐私政策》"这句 22 个字必然折成两行，折完读起来像断掉的
  // 标题，反而更难读（用户明确要求"不要跨行、字可以小点"）。
  // 用配额而不是整文件放行：同一文件里再冒出第二个 28rpx 照样被拦；
  // 另有 N12b 钉住这 28rpx 必须落在 .consent__text、且整行热区仍 ≥88rpx。
  const SMALL_FONT_QUOTA = { 'login.wxss': { 28: 1 } }
  const smallFonts = []
  const smallFontExempt = []
  const scanWxss = []
  ;(function walk(dir) {
    fs.readdirSync(dir).forEach(function (name) {
      const full = nodePath.join(dir, name)
      const stat = fs.statSync(full)
      if (stat.isDirectory()) return walk(full)
      if (name.slice(-5) === '.wxss') scanWxss.push(full)
    })
  })(nodePath.join(__dirname, '..', 'pages'))
  scanWxss.push(nodePath.join(__dirname, '..', 'app.wxss'))
  scanWxss.push(nodePath.join(__dirname, '..', 'components', 'elder-tabbar', 'elder-tabbar.wxss'))
  scanWxss.push(nodePath.join(__dirname, '..', 'components', 'elder-head', 'elder-head.wxss'))
  scanWxss.forEach(function (full) {
    const src = fs.readFileSync(full, 'utf8')
    const base = nodePath.basename(full)
    const matches = src.match(/font-size:\s*([^;]+);/g) || []
    matches.forEach(function (m) {
      const value = rpxOf(m.replace(/font-size:/, ''))
      // 只有写死的 rpx 才扫：var(--token) 由 styles/variables.wxss 统一保证 ≥32rpx
      if (m.indexOf('rpx') > -1 && isFinite(value) && value < 32) {
        const quota = (SMALL_FONT_QUOTA[base] || {})[value] || 0
        const used = smallFontExempt.filter(function (e) {
          return e.base === base && e.value === value
        }).length
        if (used < quota) {
          smallFontExempt.push({ base: base, value: value })
          return
        }
        smallFonts.push(base + ':' + value + 'rpx')
      }
    })
  })
  ok('N12 页面与共用组件的 wxss 里没有 <32rpx 的字号（适老化正文下限）',
    smallFonts.length === 0, smallFonts)
  // 字号让步只允许发生在"非正文"上，点击热区一刻都不能退
  const loginWxssForFont = read('pages/consent/login.wxss')
  ok('N12b 28rpx 例外只落在登录页协议行，且该行热区仍 ≥88rpx',
    /\.consent__text\s*\{[^}]*font-size:\s*28rpx/.test(loginWxssForFont) &&
    /\.consent\s*\{[^}]*min-height:\s*var\(--touch-min\)/.test(loginWxssForFont),
    smallFontExempt)
  const chipBlock = (read('app.wxss').match(/\.chip\s*\{[^}]*\}/) || [])[0] || ''
  const chipMin = rpxOf((chipBlock.match(/min-height:\s*([^;]+);/) || [])[1])
  ok('N12 可点胶囊 .chip 的热区 ≥88rpx（「我的」页身份切换复用本类）',
    chipMin >= 88, chipMin)

  // N21 wxss 不得含字面反斜杠 n（2026-10-14 真机编译失败的根因）
  // 脚本生成样式时 \n 被写成两个字符（不是换行），CSS 解析器遇上报
  // 「编译 .wxss 文件错误」，而门禁此前只查字号/死资源，抓不到它。
  const literalBackslashN = []
  scanWxss.forEach(function (f) {
    const raw = fs.readFileSync(f, 'utf8')
    const lit = (raw.match(/\\n/g) || []).length
    if (lit > 0) literalBackslashN.push(nodePath.basename(f) + ' x' + lit)
  })
  ok('N21 wxss 无字面反斜杠 n（生成样式的转义陷阱，会让真机编译失败）',
    literalBackslashN.length === 0, literalBackslashN)

  // N22 button 内只能放 text/image（微信规范；嵌套 view/block 会编译报错）
  // 收集全部 wxml（pages + components），供 button 嵌套检查
  const scanWxml = []
  ;(function walk(dir) {
    fs.readdirSync(dir).forEach(function (name) {
      const full = nodePath.join(dir, name)
      const stat = fs.statSync(full)
      if (stat.isDirectory()) return walk(full)
      if (name.slice(-5) === '.wxml') scanWxml.push(full)
    })
  })(nodePath.join(__dirname, '..', 'pages'))
  ;(function walk2(dir) {
    if (!fs.existsSync(dir)) return
    fs.readdirSync(dir).forEach(function (name) {
      const full = nodePath.join(dir, name)
      const stat = fs.statSync(full)
      if (stat.isDirectory()) return walk2(full)
      if (name.slice(-5) === '.wxml') scanWxml.push(full)
    })
  })(nodePath.join(__dirname, '..', 'components'))
  const badButtons = []
  scanWxml.forEach(function (f) {
    // ⚠️ 注释不是标签：先整体剥掉 `<!-- … -->`（含多行）。
    // 2026-10-15 实测误报：mine.wxml 的说明注释里写了 "<button> 自带 display:block…"，
    // 被当成真标签、再看到后面的 <view> 就报「button 内嵌 view」——其实是完全合法的代码。
    const raw = fs.readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    const re = /<button\b[^>]*>/g
    let m
    while ((m = re.exec(raw)) !== null) {
      const start = m.index + m[0].length
      const end = raw.indexOf('</button>', start)
      if (end < 0) continue
      const inner = raw.slice(start, end)
      if (/<view\b|<block\b/.test(inner)) {
        badButtons.push(nodePath.basename(f) + ':' + raw.slice(0, m.index).split('\n').length)
      }
    }
  })
  ok('N22 button 内只含 text/image（嵌套 view/block 会编译报错）',
    badButtons.length === 0, badButtons)


  // N13 tabBar 图标不许留死资源（t2 P12 原始诉求）
  // 2026-10-18：用户要求把「我的」提到 tabBar 最右一栏，mine.png 由"死资源"变回"活资源"。
  // 断言随之升级：不再盯着某一个文件名，而是要求「目录里的每个 png 都必须被 app.json 引用」——
  // 这才是原诉求（不留死文件），也不会因为将来增删某一栏而失效。
  const n13Dir = nodePath.join(__dirname, '..', 'assets', 'tabbar')
  const n13Pngs = fs.readdirSync(n13Dir).filter(function (f) {
    return f.toLowerCase().indexOf('.png') > -1
  })
  const n13App = JSON.parse(read('app.json'))
  const n13Tabs = (n13App.tabBar && n13App.tabBar.list) || []
  const n13Icons = []
  n13Tabs.forEach(function (item) {
    n13Icons.push(item.iconPath, item.selectedIconPath)
  })
  const n13Dead = n13Pngs.filter(function (f) {
    return n13Icons.indexOf('assets/tabbar/' + f) === -1
  })
  ok('N13 tabbar 目录里没有死图标（每个 png 都被 app.json 引用）',
    n13Dead.length === 0, n13Dead)

  // N13b 「我的」必须在 tabBar **最右**一栏（用户 2026-10-18 的裁定：参考其他小程序）
  // 同时守住它是个 tabBar 页这个事实 —— 一旦被改回普通页，跳它的地方就必须用 navigateTo，
  // 而首页已经不再提供入口，用户会找不到"我的"。
  const n13Last = n13Tabs.length ? n13Tabs[n13Tabs.length - 1] : {}
  ok('N13b 「我的」在 tabBar 最右一栏（第 5 栏）',
    n13Last.pagePath === 'pages/mine/mine' && n13Last.text === '我的',
    { count: n13Tabs.length, last: n13Last.pagePath })

  // N14 拍照识药入参与 api 签名一致（t1 F8：真后端链路上必须是对的，不能靠门禁变绿）
  // 签名已扩为 recognize(filePath, imageBase64)：真视觉模型读的是图片本体，
  // 因为后端读不到小程序沙盒里的临时文件。原来的 bug 形态
  //「把 filePath 包成 { filePath: {...} }」仍要守住。
  ok('N14 api.photo.recognize 的签名与调用点一致（filePath 不被二次包裹）',
    read('api/index.js').indexOf('recognize(filePath, imageBase64, mode)') > -1 &&
    read('pages/elder/photo.js').indexOf('api.photo.recognize(filePath, imageBase64)') > -1 &&
    read('pages/family/edit.js').indexOf("api.photo.recognize(null, b64, 'profile')") > -1 &&
    read('pages/family/edit.js').indexOf('api.photo.recognize(null, b64)') > -1 &&
    read('pages/elder/photo.js').indexOf('recognize({ filePath') === -1 &&
    read('pages/elder/photo.js').indexOf('recognize({filePath') === -1)

  // N15 「未落定」口径三页共用同一实现（t1 F3/F4；口径落在 config/index.js 作为单一来源）
  ok('N15 首页 / 用药页 / 老人端用药页共用 config.countOpen，且漏服另计',
    read('pages/index/index.js').indexOf('config.countOpen') > -1 &&
    read('pages/family/plan.js').indexOf('config.countOpen') > -1 &&
    read('pages/elder/today.js').indexOf('config.countOpen') > -1 &&
    read('config/index.js').indexOf('function countOpen') > -1)
  const statsOpen = config.countOpen([
    { status: 'taken' }, { status: 'pending' }, { status: 'snoozed' }, { status: 'missed' }, { status: 'skipped' }
  ])
  ok('N15 未落定 = 待吃 | 已推迟 | 漏服，漏服单独计数',
    statsOpen.total === 5 && statsOpen.open === 3 && statsOpen.missed === 1 && statsOpen.taken === 1 && statsOpen.skipped === 1,
    statsOpen)

  // N16 饮食注意词表补上设计稿用词「少油」（t3 F28）
  ok('N16 饮食注意 chip 词表含设计稿用词「少油」', config.DIET_TABOO.indexOf('少油') > -1)

  // N17 子女端首页细节按设计稿（t3 F10/F14/F15/F16）
  const childHomeWxml = read('includes/child-home.wxml')
  ok('N17 首页问候副文案按设计稿「今天由你守护{称呼}的用药」',
    childHomeWxml.indexOf('今天由你守护{{currentElderName}}的用药') > -1)
  ok('N17 老人切换恢复圆形头像 + 下方称呼（头像用档案真实称呼首字）',
    childHomeWxml.indexOf('fam__avatar') > -1 && childHomeWxml.indexOf('fam__name') > -1 &&
    read('pages/index/index.js').indexOf('avatarText') > -1 &&
    // 不许按性别编 emoji 当头像
    childHomeWxml.indexOf('👩‍🦳') === -1 && childHomeWxml.indexOf('👨‍🦳') === -1)
  ok('N17 低库存告警按钮按「无站内购买」口径保留「去处理」（登记为数据诚实类偏离）',
    childHomeWxml.indexOf('去处理') > -1)

  // N17b 「AI 与数据」页（2026-10-12 重写）：用户实测反馈"这一页在跟开发者说话"——
  // 页面上写着 `backend/ai-config.json`、`config/index.js`、`npm run server`、"重启后端生效"、
  // "兼容 OpenAI 接口格式"、供应商候选清单。这些是工程细节，家人看不懂也不该看到（审核也看页面）。
  // 重写后的口径：每项能力只说 **它在帮您做什么** + **现在能不能用**；
  // 提供方只写"公司名"（隐私指引披露的是公司）；关掉 AI 的入口指向「我的 → 隐私与授权」。
  // 守住一条已知被证伪的说法：不得出现「DeepSeek 无此能力」（官方文档确认 deepseek-flash 支持视觉）。
  const aiSettingsWxml = read('pages/family/ai-settings.wxml')
  const aiSettingsJs = read('pages/family/ai-settings.js')
  ok('N17b 入口与导航标题改为「AI 与数据」，小字说明 AI 帮了什么、资料给了谁',
    read('pages/mine/mine.wxml').indexOf('AI 与数据') > -1 &&
    read('pages/mine/mine.wxml').indexOf('AI 在帮您做什么、资料提供给了谁') > -1 &&
    read('pages/family/ai-settings.json').indexOf('AI 与数据') > -1 &&
    read('pages/mine/mine.wxml').indexOf('AI 模型提供商') === -1)
  ok('N17b 页面按"能力→在帮您做什么→现在能不能用"组织，且**不再展示服务地址/模型名**',
    aiSettingsWxml.indexOf('AI 在这几件事上帮您') > -1 &&
    aiSettingsWxml.indexOf('问答与整理档案') > -1 &&
    aiSettingsWxml.indexOf('拍照识药') > -1 &&
    aiSettingsWxml.indexOf('语音转文字') > -1 &&
    // 原始 baseUrl / model 属于工程细节，不再进用户界面（排障走 /health）
    aiSettingsWxml.indexOf('baseUrl') === -1 && aiSettingsWxml.indexOf('.model') === -1 &&
    aiSettingsWxml.indexOf('服务地址') === -1 &&
    aiSettingsWxml.indexOf('DeepSeek 无此能力') === -1)
  ok('N17b 提供方只显示公司名（用户看得懂），不显示域名',
    /providerName/.test(aiSettingsJs) &&
    aiSettingsJs.indexOf('深度求索（DeepSeek）') > -1 &&
    aiSettingsJs.indexOf('硅基流动（SiliconFlow）') > -1 &&
    aiSettingsWxml.indexOf('{{providers.text}}') > -1)
  ok('N17b 徽标用「AI 已开启 / 暂未开启」：不暗示家人在此页能配置什么',
    aiSettingsWxml.indexOf('AI 已开启') > -1 && aiSettingsWxml.indexOf('暂未开启') > -1 &&
    aiSettingsWxml.indexOf('已配置') === -1 && aiSettingsWxml.indexOf('已接入') === -1)
  ok('N17b 关掉 AI 的入口指向「隐私与授权」（而不是让用户去改配置）',
    aiSettingsWxml.indexOf('我的 → 隐私与授权') > -1 && aiSettingsWxml.indexOf('撤回健康信息授权') > -1)
  ok('N17b banner 首行结论用 .banner__title 加粗（该类必须在 wxss 存在，否则加粗失效）',
    /\.banner__title\s*\{[^}]*font-weight:\s*700/.test(read('pages/family/ai-settings.wxss')))

  // N17c 药品管理页：删掉扫码添加，「＋ 添加药品」移到页面底部（原扫码按钮位置）。
  // 本地没有条码库，扫码只能如实说「没这个条码的资料」，给不了实际价值。
  const medWxml = read('pages/family/medicine.wxml')
  const medJs = read('pages/family/medicine.js')
  ok('N17c 扫码添加已删除且不得复活（页面与逻辑都不留残迹）',
    // 剔除注释后再查：medicine.wxml/js 里都留了「为何删除」的说明（含多行注释块），
    // 那是给人看的，不算功能残留。
    stripComments(medWxml).indexOf('扫码') === -1 &&
    stripComments(medWxml).indexOf('onScanAdd') === -1 &&
    stripComments(medWxml).indexOf('scanTip') === -1 &&
    stripComments(medJs).indexOf('onScanAdd') === -1 &&
    stripComments(medJs).indexOf('showScanTip') === -1 &&
    stripComments(medJs).indexOf('scanTip:') === -1 &&
    stripComments(medJs).indexOf('SCAN_TIP_MS') === -1 &&
    stripComments(medJs).indexOf('wx.scanCode(') === -1 &&
    // 留档注释本身要保留（说明删除原因，方便日后接条码库时参考）
    medJs.indexOf('扫码') > -1)
  ok('N17c「＋ 添加药品」是底部主按钮，且不再同时出现在右上角',
    medWxml.indexOf('class="add-btn"') > -1 &&
    medWxml.indexOf('bindtap="goAdd"') > -1 &&
    // 头部只留库存管理：添加药品不得又出现在 page-head 里
    /page-head[\s\S]{0,400}添加药品/.test(medWxml) === false &&
    // 空态提示跟着改，不能再指向「右上角」
    medWxml.indexOf('点下方「＋ 添加药品」') > -1 &&
    /\.add-btn\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/.test(read('pages/family/medicine.wxss')))

  // N17d 卡片底部那行由「盘点余量」改为「药品详情」（用户要求）：
  // 整张卡片点进来本就是药品详情，旧文案却跳同一个表单、含义不同，容易让人以为
  // 两处去的地方不一样；余量与有效期已统一交给「库存管理」页管。
  // 断言要点：文案对、去向对（同一个 goEdit）、旧入口与它带的死字段都清干净。
  ok('N17d 卡片底部改为「药品详情 ›」且跳药品详情表单（与整卡点击同一入口）',
    medWxml.indexOf('药品详情 ›') > -1 &&
    // 底部那行**不绑事件**：点它自然冒泡到卡片的 bindtap="goEdit" 进详情。
    // 之前错绑 catchtap="noop" 会拦住冒泡 → 点这行没反应（用户报「卡」）；
    // 绑 catchtap="goEdit" 又等于多点一次跳转。正确做法是整行不绑，交给卡片。
    !/med__foot[\s\S]{0,200}catchtap/.test(medWxml) &&
    /class="card"[\s\S]{0,200}bindtap="goEdit"/.test(medWxml) &&
    // 旧文案与旧 handler 不得复活。
    // 用精确匹配而不是 indexOf('goInventory')——页面上的「库存管理」入口方法名是
    // goInventoryPage，子串包含 goInventory，会把正确实现误判成残留。
    stripComments(medWxml).indexOf('盘点余量') === -1 &&
    /bindtap="goInventory"/.test(medWxml) === false &&
    !/^\s*goInventory\s*\(/m.test(medJs) &&
    !/catchtap="goInventory"/.test(medWxml) &&
    // 旧入口带来的死字段也不该留在数据里
    stripComments(medJs).indexOf('invId') === -1 &&
    // 余量改由库存管理页承担，这个入口必须在
    medWxml.indexOf('bindtap="goInventoryPage"') > -1 &&
    /^\s*goInventoryPage\s*\(/m.test(medJs))

  // N17e 数组方法漏传 thisArg 的静态扫描（用户实测报错：
  // 「Cannot read properties of undefined (reading 'medicineId')」）。
  // 病根：`.filter(function (m) { return m.id === this.medicineId })` —— function 表达式
  // 里的 this 不是页面实例，第二个参数没传就等于 undefined，运行期直接抛，
  // 且因为在 Promise 链里会以「未处理的Promise 拒绝」形式冒出（appservice.app.js:197）。
  //
  // 为什么用静态扫描而不是只断言 edit.js 一处：同一种写法可能散落在多个页面，
  // 逐个补断言会漏。这里扫全仓，只认**函数体内部**出现 this. 且没有第二个参数
  // （thisArg）的情况——用闭包变量（that.xxx）或箭头函数的写法都不算，那些天然安全。
  let scanThisArgHits = []
  ok('N17e 全仓无「数组方法回调里用 this. 却没传 thisArg」的写法', (function () {
    const METHODS = ['filter', 'map', 'find', 'some', 'every', 'sort', 'forEach', 'reduce', 'flatMap']
    const DIRS = ['pages', 'utils', 'api', 'mock', 'backend', 'components']
    const bad = []
    function walk(dir) {
      for (const name of fs.readdirSync(dir)) {
        if (name === 'node_modules' || name.charAt(0) === '.') continue
        const full = nodePath.join(dir, name)
        if (fs.statSync(full).isDirectory()) { walk(full); continue }
        if (name.slice(-3) !== '.js') continue
        const lines = fs.readFileSync(full, 'utf8').split('\n')
        lines.forEach(function (line, i) {
          METHODS.forEach(function (m) {
            const hit = line.match(new RegExp('\\.' + m + '\\(\\s*function\\s*\\(([^)]*)\\)\\s*\\{'))
            if (!hit) return
            // 从 function 后的第一个 { 起，取到配对的 }，只看函数体内部
            const start = line.indexOf('{')
            let depth = 0
            let started = false
            let body = ''
            for (let j = i; j < Math.min(i + 40, lines.length); j++) {
              const l = lines[j]
              for (let k = (j === i ? start : 0); k < l.length; k++) {
                const ch = l[k]
                if (ch === '{') { depth++; started = true } else if (ch === '}') depth--
                if (started && (j > i || k > start)) body += ch
              }
              if (started && depth <= 0) break
            }
            if (!/\bthis\./.test(body)) return
            if (/\}\s*,\s*this\s*\)/.test(body)) return
            bad.push(nodePath.relative(nodePath.join(__dirname, '..'), full).replace(/\\/g, '/') + ':' + (i + 1))
          })
        })
      }
    }
    DIRS.forEach(function (d) {
      const p = nodePath.join(__dirname, '..', d)
      if (fs.existsSync(p)) walk(p)
    })
    scanThisArgHits = bad
    return bad.length === 0
  })(), scanThisArgHits)

  // N17f 保存/删除后回跳来源页（用户报「添加后会刷新页面回到主页」）。
  // 根因：保存后用 router.navigateBack()，而页面栈只剩一层时退无可退，
  // router 的兜底是 reLaunch(首页) —— 刚加完药品就被弹回首页。
  // 修法：入口带 from=短名（白名单映射，不接受任意路由），回跳分三层：
  // 有上一页 → navigateBack；没有 → switchTab/redirectTo 去来源页；再没有 → 按类型猜默认页。
  ok('N17f edit 页保存后按三层兜底回跳，不再依赖 navigateBack 猜', (function () {
    const j = read('pages/family/edit.js')
    // 三层兜底齐全
    return /backToSource\(\)\s*\{/.test(j) &&
      /pages\.length > 1/.test(j) &&
      j.indexOf('switchTab(target)') > -1 &&
      j.indexOf('redirectTo(target') > -1 &&
      j.indexOf('DEFAULT_BACK_BY_TYPE[this.data.type]') > -1 &&
      // from 只认白名单短名，不把 query 里的任意字符串拼进路由
      j.indexOf('FROM_PAGES[query.from]') > -1 &&
      j.indexOf('DEFAULT_BACK_BY_TYPE = {') > -1 &&
      // 保存 / 删除 / 手动返回三条路都走它（恰好 3 处，不要多写也不要少写）
      (j.match(/this\.backToSource\(\)/g) || []).length === 3 &&
      // 卸载后不再跳
      /onUnload\(\)[\s\S]{0,220}this\.unloaded = true/.test(j)
  })())

  // N17f所有入口都带 from：否则 fromPage 为空，就退回「按类型猜」那一层
  ok('N17f 每个进 edit 页的入口都带 from（medicine/inventory/profile/plan）',
    ['pages/family/medicine.js', 'pages/family/inventory.js', 'pages/family/profile.js', 'pages/family/plan.js']
      .every(function (rel) {
        return read(rel).indexOf("from: '") > -1
      }))

  // N17g catchtap 不许绑「会跳转」的方法（用户报「点加减号跳首页」）。
  // catchtap 的用途是**拦住冒泡到父容器**，它自身依然会触发自己绑定的方法；
  // 若绑的是 goEdit 这类跳转方法，就等于「点一下小按钮 = 跳一次页面」。
  // 正确写法：需要拦冒泡的地方 catchtap="noop"（空处理器），行为交给内部按钮的 bindtap；
  // 不需要拦冒泡的地方就**干脆不绑**（如药品详情那行，点它自然冒泡到卡片）。
  // notify.wxml 的 catchtap="onMark" 是合法用法——它只标记有用/没用，不跳转。
  // inventory.wxml 的 catchtap="onRemoveOrphan" 同理（2026-11-04）：它是行内的
  // 「删掉这条」文字链，必须拦住冒泡，否则点它会顺带触发整行的 goEdit 跳详情页；
  // 它本身只弹确认框、删完原地刷新，不跳转。
  let catchTapHits = []
  ok('N17g catchtap 不绑跳转方法（加减号用 noop 拦冒泡，其余不得绑跳转）', (function () {
    const hits = []
    for (const rel of ['pages/family/inventory.wxml', 'pages/family/medicine.wxml',
      'pages/family/profile.wxml', 'pages/family/plan.wxml', 'pages/index/index.wxml',
      'pages/elder/today.wxml', 'pages/elder/photo.wxml', 'pages/elder/ask.wxml',
      'pages/mine/mine.wxml', 'pages/family/notify.wxml', 'pages/family/bind.wxml']) {
      // 先剥掉注释：注释里为了说明问题会写出 catchtap="goEdit" 这种字样，
      // 那不是真实绑定，扫进去就是假警报。
      const src = stripComments(read(rel))
      const re = /catchtap="([a-zA-Z_$][\w$]*)"/g
      let m
      while ((m = re.exec(src))) {
        const fn = m[1]
        if (fn === 'noop' || fn === 'onMark' || fn === 'onRemoveOrphan') continue
        hits.push(rel + ' → catchtap="' + fn + '"')
      }
    }
    catchTapHits = hits
    return hits.length === 0
  })(), catchTapHits)

  // N18 用药页待办条目按设计稿二选一给按钮（t3 F29）
  const planWxmlN = read('pages/family/plan.wxml')
  ok('N18 待办条目按状态二选一：已提醒→只给「确认」，未提醒→只给「提醒」',
    /wx:if="\{\{item\.reminded\}\}"[\s\S]{0,240}bindtap="onConfirm"[\s\S]{0,360}wx:else[\s\S]{0,300}bindtap="onRemind"/.test(planWxmlN))

  // N19 普通用药卡不再多描边（t3 F22）。原"SOS 时间轴副文案"那半条随 SOS 页下线移除。
  const todayWxssN = read('pages/elder/today.wxss')
  ok('N19 普通用药卡去掉描边，只有待办卡带主色浅描边（设计稿 .ecard.pending）',
    !/\.ecard\s*\{[^}]*border:/.test(todayWxssN) && /\.ecard--pending\s*\{[^}]*border:/.test(todayWxssN))

  // N20 页面背景按设计稿用纵向渐变（t3 F21）
  ok('N20 全局页面底用纵向渐变（设计稿 老人端 #E4F7EE→#F4FCF8→#F6FBF9）',
    read('app.wxss').indexOf('linear-gradient(180deg, #E4F7EE 0%, #F4FCF8 55%, #F6FBF9 100%)') > -1)

  // N21 老人端读不到「当前老人」时的诚实空态（裁定 10）。
  // 2026-10-26 用户反馈后文案升级：不再笼统说「没找到您的档案」，而是分清
  // 「还没有加入家庭」（给配对码入口）/「档案已被家人删除」（给重试），
  // 但"如实说 + 给下一步 + 不编演示档案"这条底线不变。
  ok('N21 老人端空档案态说清是「还没有加入家庭」并给下一步（不再是笼统的"没找到"）',
    read('pages/elder/today.wxml').indexOf('还没有加入家庭') > -1 &&
    /还没有加入家庭[\s\S]{0,260}action-text="输入配对码"/.test(read('pages/elder/today.wxml')) &&
    read('pages/elder/photo.wxml').indexOf('还没有加入家庭') > -1 &&
    read('pages/elder/today.wxml').indexOf('今天没有要吃的药') > -1)

  // ---------- T9. scheduledAt / slot 归一化：数据完整性（假成功）修复 ----------
  // 用户可见现象：老人点「已经吃」→ 页面说「已记下了！」，可那一顿仍是待吃/漏服。
  // 根因：客户端在 date 缺失时拼出 "undefined 08:00"，服务端用固定偏移 slice 错位成 slot "8:00"，
  // 匹配又是严格相等 → 这条记录永远对不上，而接口仍返回 taken（假成功）。
  // 本段自建档案与计划，不依赖前面段落留下的数据。
  const t9Elder = (await api.elder.create({
    name: 'T9 审计档案', relation: '父亲', birthYear: '1945', city: '北京市'
  })).elder
  const t9Med = await api.medicine.create({
    elderId: t9Elder.id, name: 'T9 审计药', dose: '1片', unit: '片', times: ['06:30', '07:05', '08:00']
  })
  const t9Plan = ((await api.plan.list(t9Elder.id)).list || []).filter(function (p) {
    return p.medicineId === t9Med.id
  })[0]
  ok('T9-0 自建档案 + 药品自动同步出计划（本段的前置）',
    !!t9Plan && t9Plan.times.indexOf('08:00') > -1, t9Plan && t9Plan.times)

  // ① 非法 payload 必须被拒（可读文案），不再写出一条永远匹配不上的记录
  await rejects('T9-A1 旧形状 scheduledAt="undefined 08:00" 被拒（日期不合法）',
    api.record.confirm({ planId: t9Plan.id, scheduledAt: 'undefined 08:00', action: 'taken', idempotencyKey: 'audit-t9-illegal-1' }),
    '用药日期不合法')
  await rejects('T9-A2 日期不是 YYYY-MM-DD 被拒',
    api.record.confirm({ planId: t9Plan.id, scheduledAt: 'abc 08:00', action: 'taken', idempotencyKey: 'audit-t9-illegal-2' }),
    '用药日期不合法')
  await rejects('T9-A3 时段分钟只有 1 位被拒（8:0）',
    api.record.confirm({ planId: t9Plan.id, scheduledAt: TODAY + ' 8:0', action: 'taken', idempotencyKey: 'audit-t9-illegal-3' }),
    '用药时间点不合法')
  await rejects('T9-A4 空 scheduledAt 被拒',
    api.record.confirm({ planId: t9Plan.id, scheduledAt: '', action: 'taken', idempotencyKey: 'audit-t9-illegal-4' }),
    '缺少用药时间')
  const leftT9 = ((await api.record.list(t9Elder.id, TODAY)).list || []).filter(function (r) {
    return String(r.idempotencyKey || '').indexOf('audit-t9-illegal') === 0
  })
  ok('T9-A4b 四次非法请求一条记录都没留下（不会写出永远匹配不上的记录）',
    leftT9.length === 0, leftT9.length)

  // ② 合法但缺前导零的时段：归一化成 HH:mm 后才入库，并且能和计划时段对上
  const normT9 = await api.record.confirm({
    planId: t9Plan.id, scheduledAt: TODAY + ' 7:05', action: 'taken', idempotencyKey: 'audit-t9-normalize'
  })
  ok('T9-A5 时段缺前导零（7:05）被归一化后接受', normT9.status === 'taken', normT9)
  const normRecT9 = ((await api.record.list(t9Elder.id, TODAY)).list || []).filter(function (r) {
    return r.idempotencyKey === 'audit-t9-normalize'
  })[0]
  ok('T9-A6 入库的 slot 与 scheduledAt 都是归一化值（07:05），不再出现 8:00 这种错位值',
    !!normRecT9 && normRecT9.slot === '07:05' && normRecT9.scheduledAt === TODAY + ' 07:05',
    normRecT9 && { slot: normRecT9.slot, scheduledAt: normRecT9.scheduledAt })
  const todayNormT9 = ((await api.plan.today(t9Elder.id)).list || []).filter(function (r) {
    return r.time === '07:05'
  })[0]
  ok('T9-A6b 归一化后的记录能被 plan/today 认成「已吃」（写库与匹配同一口径）',
    !!todayNormT9 && todayNormT9.status === 'taken' && todayNormT9.recordId === normRecT9.id, todayNormT9)
  ok('T9-A7 解析口径是唯一实现：normalizeSlot 只补前导零（不改值域），合法性一律交给 validTimeSlot 判',
    mock.normalizeSlot('8:00') === '08:00' &&
    mock.normalizeSlot('07:05') === '07:05' &&
    // round 2 R1 + A13：越界与形状坏的值**原样返回**（绝不静默改写成合法值，否则会把一条
    // 写坏的记录悄悄变成另一顿药），但它们过不了 validTimeSlot —— 写库与匹配两侧都拿它当硬门
    mock.normalizeSlot('8:0') === '8:0' &&
    mock.normalizeSlot('25:00') === '25:00' &&
    mock.normalizeSlot('08:60') === '08:60' &&
    mock.validTimeSlot('08:00') === true &&
    mock.validTimeSlot('8:00') === false &&
    mock.validTimeSlot('25:00') === false &&
    mock.validTimeSlot('08:60') === false &&
    mock.validTimeSlot(mock.normalizeSlot('8:00')) === true &&
    mock.validTimeSlot(mock.normalizeSlot('25:00')) === false &&
    mock.recordDateOf({ scheduledAt: 'undefined  8:00' }) === '' &&
    mock.recordDateOf({ scheduledAt: '2026-10-08 08:00' }) === '2026-10-08')

  // ③ 自愈（端到端）：把「修复前那种坏记录」塞进库里，重新加载数据层后，
  //    plan/today 必须把 08:00 认成 taken —— 不删任何数据。
  //    同时塞一条**昨天的**无日期坏记录（06:30）：跨天归属必须只认它自己那天（round 2 R5）。
  mock.flushState()
  const stateT9 = JSON.parse(store[mock.STORAGE_KEY])
  const stampYestT9 = new Date(YESTERDAY + ' 09:00:00').getTime()
  stateT9.db.records.push({
    id: 'record-audit-t9-bad',
    elderId: t9Elder.id,
    planId: t9Plan.id,
    medicineId: t9Med.id,
    scheduledAt: 'undefined  8:00',
    slot: '8:00',
    action: 'taken',
    idempotencyKey: 'audit-t9-bad',
    quotaRefunded: false,
    takenAt: Date.now(),
    createdAt: Date.now()
  })
  stateT9.db.records.push({
    id: 'record-audit-t9-bad-yest',
    elderId: t9Elder.id,
    planId: t9Plan.id,
    medicineId: t9Med.id,
    scheduledAt: 'undefined  6:30',
    slot: '6:30',
    action: 'taken',
    idempotencyKey: 'audit-t9-bad-yest',
    quotaRefunded: false,
    takenAt: stampYestT9,
    createdAt: stampYestT9
  })
  store[mock.STORAGE_KEY] = JSON.stringify(stateT9)
  delete require.cache[require.resolve('../mock/index.js')]
  const mockT9 = require('../mock/index.js')
  const todayT9 = mockT9.match('GET', '/api/plan/today')({ elderId: t9Elder.id, date: TODAY })
  const rowT9 = ((todayT9 && todayT9.list) || []).filter(function (r) {
    return r.time === '08:00'
  })[0]
  ok('T9-B1 历史坏记录（slot="8:00"、scheduledAt="undefined  8:00"）被归一化匹配成「已吃」',
    !!rowT9 && rowT9.status === 'taken' && rowT9.recordId === 'record-audit-t9-bad',
    rowT9)
  // round 2 R5：无日期坏记录改成「按它自己的时间戳归日」以后，样本必须带时间戳，
  // 并且要多验跨天反例（旧规则下它对任何一天都算数）
  const stampTodayT9 = new Date(TODAY + ' 12:00:00').getTime()
  const stampYesterdayT9 = new Date(YESTERDAY + ' 12:00:00').getTime()
  ok('T9-B2 匹配规则：slot 归一化比较（8:00 ≡ 08:00）；无日期记录按自己的时间戳归日（含跨天反例）',
    mockT9.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', takenAt: stampTodayT9 }, TODAY, '08:00') === true &&
    mockT9.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', takenAt: stampYesterdayT9 }, TODAY, '08:00') === false &&
    mockT9.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', takenAt: stampYesterdayT9 }, YESTERDAY, '08:00') === true &&
    mockT9.recordMatches({ slot: '08:00', scheduledAt: TODAY + ' 08:00' }, TODAY, '08:00') === true &&
    mockT9.recordMatches({ slot: '08:00', scheduledAt: YESTERDAY + ' 08:00' }, TODAY, '08:00') === false &&
    mockT9.recordMatches({ slot: '12:00', scheduledAt: TODAY + ' 12:00' }, TODAY, '08:00') === false &&
    // 时间戳不可用（缺失 / 0 / 脏值）→ **一律不认账**（captain 裁定的严格口径）：
    // 来历不明的记录不能冒充任何一天的服药证据，否则「昨天那顿没确认」会被报成已确认、
    // 还会永久挡掉当天的漏服提醒
    mockT9.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00' }, TODAY, '08:00') === false &&
    mockT9.recordMatches({ slot: '8:00', scheduledAt: 'undefined  8:00', createdAt: 1 }, TODAY, '08:00') === false &&
    mockT9.recordStampDate({ createdAt: 1 }) === '1970-01-01' &&
    mockT9.recordStampDate({}) === '')
  ok('T9-B3 计划时段本身非规范形状（8:00）时同样能配上（匹配侧也归一化）',
    mockT9.recordMatches({ slot: '08:00', scheduledAt: TODAY + ' 08:00' }, TODAY, '8:00') === true)

  // ④ 跨天归属（round 2 R5，端到端）：昨天那条无日期坏记录不再污染今天
  //（计划是今天建的、startDate=今天，所以「昨天」侧只能走纯规则断言，plan/today 昨天不含该计划）
  const rowToday0630T9 = ((todayT9 && todayT9.list) || []).filter(function (r) { return r.time === '06:30' })[0]
  ok('T9-B4 昨天的无日期坏记录不再污染今天（今天 06:30 ≠ taken），同一规则在它自己那天仍认账',
    !!rowToday0630T9 && rowToday0630T9.status !== 'taken' &&
    mockT9.recordMatches({ slot: '6:30', scheduledAt: 'undefined  6:30', takenAt: stampYestT9 }, YESTERDAY, '06:30') === true &&
    mockT9.recordMatches({ slot: '6:30', scheduledAt: 'undefined  6:30', takenAt: stampYestT9 }, TODAY, '06:30') === false,
    { 今天: rowToday0630T9 && rowToday0630T9.status })
  ok('T9-B5 record/list 的按日过滤与 plan/today 同一归属口径（昨天的坏记录不会出现在今天的记录里）',
    mockT9.recordDayOf({ slot: '6:30', scheduledAt: 'undefined  6:30', takenAt: stampYestT9 }) === YESTERDAY &&
    mockT9.recordDayOf({ slot: '6:30', scheduledAt: 'undefined  6:30', takenAt: stampYestT9 }) !== TODAY)

  // ---------- T21. date 参数根因（客户端不发 undefined / 服务端不回显非法日期）----------
  // 用户报「点确认后提示页面还没加载好」的根因链路：
  //   api.plan.today(elderId) 传 date: undefined → wx.request 序列化成字面量 date=undefined
  //   → 服务端 data.date || today 判定里 'undefined' 是真值 → 回传 data.date='undefined'
  //   → 页面 data.date 被污染 → submitGuard 拦下所有确认。
  {
    // ① 客户端 GET 参数里不许出现 undefined（HTTP 模式实测序列化结果）
    const realMockT21 = config.mock
    const realRequestT21 = global.wx.request
    const sentT21 = []
    // 2026-10-20：请求层新增「没有 token 就不发请求」的短路（游客态一条 401 都不该产生）。
    // 这一段验的是**查询串序列化**，必须真的走到 wx.request，所以先临时给一个 token。
    const storageT21 = require('../utils/storage')
    const prevTokenT21 = storageT21.get('token', '')
    storageT21.set('token', 'smoke-token')
    config.mock = false
    global.wx.request = function (opt) {
      sentT21.push({ url: String(opt.url).replace(/^https?:\/\/[^/]+/, ''), data: opt.data })
      if (opt.success) opt.success({ statusCode: 200, data: { code: 0, data: { date: TODAY, list: [] } } })
      if (opt.complete) opt.complete()
    }
    await api.plan.today('elder-t21')
    await api.record.list('elder-t21')
    config.mock = realMockT21
    global.wx.request = realRequestT21
    const queryT21 = function (data) {
      return Object.keys(data || {}).map(function (k) { return k + '=' + data[k] }).join('&')
    }
    const planQueryT21 = queryT21(sentT21[0] && sentT21[0].data)
    const recQueryT21 = queryT21(sentT21[1] && sentT21[1].data)
    ok('T21-1 plan/today 的 GET 查询串里没有 date=undefined（T21 根因 A）',
      planQueryT21.indexOf('undefined') === -1 && !('date' in ((sentT21[0] || {}).data || {})), planQueryT21)
    ok('T21-2 record/list 的 GET 查询串里同样没有 undefined/null',
      recQueryT21.indexOf('undefined') === -1 && recQueryT21.indexOf('null') === -1, recQueryT21)
    // 显式给了合法日期时参数要照常带出去（不是把 date 参数整个删掉）
    config.mock = false
    global.wx.request = function (opt) {
      sentT21.push({ url: String(opt.url).replace(/^https?:\/\/[^/]+/, ''), data: opt.data })
      if (opt.success) opt.success({ statusCode: 200, data: { code: 0, data: { date: YESTERDAY, list: [] } } })
      if (opt.complete) opt.complete()
    }
    await api.plan.today('elder-t21', YESTERDAY)
    config.mock = realMockT21
    global.wx.request = realRequestT21
    if (prevTokenT21) storageT21.set('token', prevTokenT21)
    else storageT21.remove('token')
    ok('T21-3 显式传日期时照常带上（修的是 undefined，不是把参数功能删掉）',
      queryT21(sentT21[2] && sentT21[2].data) === 'elderId=elder-t21&date=' + YESTERDAY,
      queryT21(sentT21[2] && sentT21[2].data))

    // ② 服务端不再回显非法日期：缺失 / 空串 / 'undefined' / 非真实日历日 → 一律按今天
    // 自建档案：演示档案在前面的合规块里已被「一键删除」清掉，不能拿它当基准
    const elT21 = (await api.elder.create({ name: 'T21记录', relation: '父亲' })).elder
    const endT21 = new Date()
    endT21.setHours(23, 58, 0, 0)
    const slotT21 = util.formatTime(Math.min(Date.now() + 60 * 1000, endT21.getTime()), 'HH:mm')
    const medT21 = await api.medicine.create({ elderId: elT21.id, name: 'T21记录药', dose: '1片', unit: '片', times: [slotT21] })
    const planT21 = ((await api.plan.list(elT21.id)).list || []).filter(function (p) { return p.medicineId === medT21.id })[0]
    const undefT21 = await api.plan.today(elT21.id, 'undefined')
    const emptyT21 = await api.plan.today(elT21.id, '')
    const badDayT21 = await api.plan.today(elT21.id, '2026-02-31')
    const noneT21 = await api.plan.today(elT21.id)
    const isoIshT21 = function (v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) }
    ok("T21-4 date='undefined' 时回传的是今天的 ISO 日期，绝不把入参原样回显（T21 根因 B）",
      isoIshT21(undefT21.date) && undefT21.date === noneT21.date && undefT21.date === TODAY,
      { date: undefT21.date, 缺省: noneT21.date, TODAY: TODAY })
    ok("T21-5 date='' 与 date='2026-02-31'（不存在的日历日）同样按今天处理",
      emptyT21.date === TODAY && badDayT21.date === TODAY,
      { empty: emptyT21.date, badDay: badDayT21.date })
    const statusesT21 = function (res) { return (res.list || []).map(function (r) { return r.time + ':' + r.status }).join(' ') }
    ok('T21-6 date=undefined 的清单与缺省完全一致（不再把已确认的顿次显示成待吃）',
      statusesT21(undefT21) === statusesT21(noneT21) && (noneT21.list || []).length > 0,
      { undef: statusesT21(undefT21), none: statusesT21(noneT21) })
    ok('T21-7 date=2026-02-31 不再把整份清单过滤成空（以前 startDate 比较会把每一行都筛掉）',
      (badDayT21.list || []).length === (noneT21.list || []).length && (badDayT21.list || []).length > 0,
      { badDay: (badDayT21.list || []).length, none: (noneT21.list || []).length })

    // ③ record/list：非法日期不再被当成过滤条件（等价于不过滤）
    await api.record.confirm({
      planId: planT21.id, scheduledAt: TODAY + ' ' + slotT21, action: 'taken',
      idempotencyKey: 't21-record-' + Date.now()
    })
    const recBadT21 = (await api.record.list(elT21.id, 'undefined')).list || []
    const recNoneT21 = (await api.record.list(elT21.id)).list || []
    ok("T21-8 record/list 收到 date='undefined' 时不再返回空列表（等价于不按日期过滤）",
      recBadT21.length === recNoneT21.length && recBadT21.length === 1,
      { bad: recBadT21.length, none: recNoneT21.length })
    ok('T21-9 合法日期照常按日过滤（修的不是「过滤功能」）',
      ((await api.record.list(elT21.id, TODAY)).list || []).length === 1 &&
      ((await api.record.list(elT21.id, YESTERDAY)).list || []).length === 0)

    // ④ 客户端提交的 scheduledAt 形状：任何情况下都不允许出现 'undefined HH:mm'
    const keyT21 = util.buildIdempotencyKey(elT21.id, planT21.id, undefT21.date, slotT21)
    ok("T21-10 用 plan/today 回传的日期拼出来的 scheduledAt／幂等键里没有 'undefined'",
      undefT21.date + ' ' + slotT21 === TODAY + ' ' + slotT21 &&
      keyT21 === util.buildIdempotencyKey(elT21.id, planT21.id, TODAY, slotT21) &&
      keyT21.indexOf('undefined') === -1,
      { scheduledAt: undefT21.date + ' ' + slotT21, key: keyT21 })
  }

  // ---------- 换行符一致性（E1）----------
  // 为什么要有这条：smoke 里有断言直接对源码做多行字面量匹配（如 I17 匹配
  // 'deriveMissed()\n  deriveStock()'），一旦某个源文件被工具批量改成 CRLF，
  // 这些断言会**毫无关联地**失败（表现为「库存告警派生」之类业务断言挂了），
  // 症状与真因完全脱节，极难定位。本项目已踩两次：一次是手写 Edit 写入 CRLF，
  // 一次是用 Python io.open('w') 批量改文件——newline=None 会把所有 '\n'
  // 自动翻译成 os.linesep，整文件变 CRLF。
  // 这里把「源文件必须是 LF」变成一条独立断言，让症状与原因对上。
  ok('E1 源文件换行符统一为 LF（避免源码字面量断言被 CRLF 打断）', (function () {
    const files = [
      'mock/index.js', 'mock/data.js', 'mock/utils.js', 'mock/knowledge.js',
      'cloud/handlers.js', 'cloud/handlers.test.js', 'cloud/db.js', 'cloud/mem-db.js',
      'config/index.js', 'api/index.js', 'authz/index.js', 'backend/server.js'
    ]
    const bad = []
    files.forEach(function (rel) {
      if (read(rel).indexOf('\r\n') > -1) bad.push(rel)
    })
    return bad.length === 0
  })(), '这些文件含 CRLF')

  // ---------- 数据归属鉴权（S1）----------
  // 上云前的最大风险：写接口此前纯按路径 id 定位、不校验这份数据属于谁，
  // 等于「任何人构造请求就能读写任意家庭的健康数据」。
  //
  // 这里**强制打开** config.AUTHZ.ENFORCE 来跑（本地 ENV=local 时它是关闭的，
  // 否则这条断言在开发机上永远是绿的、等于没测）。config 是同一对象引用，
  // 改它会同时作用到 authz.enforce()。
  //
  // 断言的是「攻击面被堵住」而不是「函数被调用」：
  //   · 越权改/删必须抛错，且**数据没被改动**（真拦住了，不是拦完照样改了）
  //   · 未登录时对「存在的 id」与「不存在的 id」必须报**同一句话**——
  //     否则报错文案本身就成了 id 探测器（存在→鉴权错，不存在→未找到）
  ok('S1 鉴权：越权改/删他人数据被拒且数据未变', (function () {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const M = require('../mock/index')
      const H = function (m, p) { return M.match(m, p) }
      const A = H('POST', '/auth/login')({ code: 'a' }).token
      const B = H('POST', '/auth/login')({ code: 'b' }).token
      const elder = H('POST', '/api/elder')({ name: '鉴权测试', __token: A }).elder
      const med = H('POST', '/api/medicine')({ elderId: elder.id, name: '鉴权药', dose: '1片', unit: '片', times: ['08:00'], __token: A })
      const inv = H('POST', '/api/inventory')({ elderId: elder.id, medicineId: med.id, stock: 30, __token: A })

      const denied = function (fn) {
        try { fn(); return '' } catch (err) { return err.message }
      }
      const errs = [
        denied(function () { H('PUT', '/api/inventory/' + inv.id)({ stock: 999, __token: B }) }),
        denied(function () { H('PUT', '/api/medicine/' + med.id)({ name: '改名', __token: B }) }),
        denied(function () { H('DELETE', '/api/medicine/' + med.id)({ __token: B }) }),
        denied(function () { H('DELETE', '/api/elder/' + elder.id)({ __token: B }) }),
        denied(function () { H('POST', '/api/consent/erase')({ __token: B }) })
      ]
      if (errs.some(function (e) { return !/只能操作自己家人/.test(e) })) return false
      // 关键：拒绝之后数据必须完好，否则就是「报错但照样改了」
      // （读也要带 token：读接口同样校归属，见 S1c）
      const left = H('GET', '/api/inventory/list')({ elderId: elder.id, __token: A }).list[0]
      if (!left || Number(left.stock) !== 30) return false
      // 列表也要按归属过滤：换成 A 的 token 才应看到自家档案（见 S1b）
      return H('GET', '/api/elder/list')({ __token: A }).list.some(function (e) { return e.id === elder.id })
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  })(), '越权未被拦住，或拦下后数据仍被改动')

  // S1b：档案列表按归属过滤（2026-10-10 修 §11.6）。
  // 此前 elderList 直接回全库：写接口有 assertElderWrite、单个档案读要 token，
  // 唯独列表接口没有归属过滤 → 多家庭共用同一环境时 A、B 互看对方家人档案。
  ok('S1b 鉴权：档案列表按归属过滤（B 看不到 A 家档案，未登录被拒）', (function () {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const M = require('../mock/index')
      const H = function (m, p) { return M.match(m, p) }
      const A = H('POST', '/auth/login')({ code: 'a' }).token
      const B = H('POST', '/auth/login')({ code: 'b' }).token
      const elder = H('POST', '/api/elder')({ name: '归属过滤测试', __token: A }).elder
      const listA = H('GET', '/api/elder/list')({ __token: A }).list
      const listB = H('GET', '/api/elder/list')({ __token: B }).list
      // ① 主人看得到自家档案（过滤不能滤过头）
      if (!listA.some(function (e) { return e.id === elder.id })) return false
      // ② 别人看不到
      if (listB.some(function (e) { return e.id === elder.id })) return false
      // ③ 未登录必须**被拒**，而不是「回一个空列表」：
      //    空列表说明仍然读了全库再过滤，越权面只是被藏起来而不是被堵住。
      try { H('GET', '/api/elder/list')({}); return false } catch (err) { return /请先登录/.test(err.message) }
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  })(), '档案列表未按归属过滤（跨家庭可见），或未登录未被拒')

  // S1c：读接口一并校归属。
  // 修 §11.6 时只堵了「档案列表」，其余读接口仍是「按 elderId 直读」——
  // 写被拦住、读没拦住等于白拦：知道 elderId 就能读到别家的用药/服药记录/库存/复诊。
  // 另外三个接口的 elderId 是**可留空**的（通知列表、通知设置、审计留痕），
  // 只做「有 elderId 才校验」会被「留空入参」绕过，所以留空时必须按名下档案收敛结果。
  ok('S1c 鉴权：读接口按归属校（B 读不到 A 家，留空入参也被收敛）', (function () {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const M = require('../mock/index')
      const H = function (m, p) { return M.match(m, p) }
      const A = H('POST', '/auth/login')({ code: 'a' }).token
      const B = H('POST', '/auth/login')({ code: 'b' }).token
      const elder = H('POST', '/api/elder')({ name: '读归属测试', __token: A }).elder
      const med = H('POST', '/api/medicine')({ elderId: elder.id, name: '读归属药', dose: '1片', unit: '片', times: ['08:00'], __token: A })
      H('POST', '/api/inventory')({ elderId: elder.id, medicineId: med.id, stock: 30, __token: A })

      const call = function (verb, path, data) {
        try { H(verb, path)(data); return '' } catch (err) { return err.message }
      }
      // ① 逐个「按 elderId 读」的接口：B 拿 A 的 elderId 必须被拒，A 自己必须读得到
      const perElder = [
        ['GET', '/api/elder/' + elder.id, {}],
        ['GET', '/api/medicine/list', { elderId: elder.id }],
        ['GET', '/api/inventory/list', { elderId: elder.id }],
        ['GET', '/api/inventory/low-stock', { elderId: elder.id }],
        ['GET', '/api/plan/list', { elderId: elder.id }],
        ['GET', '/api/plan/today', { elderId: elder.id }],
        ['GET', '/api/record/list', { elderId: elder.id }],
        ['GET', '/api/visit/list', { elderId: elder.id }],
        ['GET', '/api/consent/' + elder.id, {}],
        ['GET', '/api/notify/list', { elderId: elder.id }],
        ['GET', '/api/notify/settings', { elderId: elder.id }]
      ]
      for (let i = 0; i < perElder.length; i++) {
        const verb = perElder[i][0]
        const path = perElder[i][1]
        const base = perElder[i][2]
        if (!/只能操作自己家人/.test(call(verb, path, Object.assign({}, base, { __token: B })))) return false
        if (call(verb, path, Object.assign({}, base, { __token: A })) !== '') return false
      }
      // ② 未登录：连读也挡住（不是「回空列表」）
      if (!/请先登录/.test(call('GET', '/api/medicine/list', { elderId: elder.id }))) return false
      // ③ 可留空 elderId / entityId 的接口：留空必须收敛到名下档案
      const notiB = H('GET', '/api/notify/list')({ __token: B }).list
      if (notiB.some(function (n) { return n.elderId === elder.id })) return false
      const auditB = H('GET', '/api/audit')({ __token: B }).list
      if (auditB.some(function (a) { return a.entityId === elder.id || a.entityId === med.id })) return false
      // ④ 审计带 entityId：解析得到归属（属于 A）→ 对 B 拒绝（与其它读接口同一句话）
      if (!/只能操作自己家人/.test(call('GET', '/api/audit', { entity: 'elder', entityId: elder.id, __token: B }))) return false
      //    解析不到归属（实体不存在 / 已删除）→ 返回空列表，而不是回数据（fail-closed）
      const auditGhost = H('GET', '/api/audit')({ entity: 'medicine', entityId: 'med-nope-999', __token: B }).list
      if (!Array.isArray(auditGhost) || auditGhost.length) return false
      //    主人自己查得到（不报错）
      if (call('GET', '/api/audit', { entity: 'elder', entityId: elder.id, __token: A }) !== '') return false
      // ⑤ 授权状态不再串入别人家：A 建档时登记过授权，B 没有任何授权
      const stA = H('GET', '/api/consent/state')({ __token: A })
      const stB = H('GET', '/api/consent/state')({ __token: B })
      const grantedOf = function (res, key) {
        const hit = (res.items || []).filter(function (i) { return i.key === key })[0]
        return !!(hit && hit.granted)
      }
      return grantedOf(stA, 'health') === true && grantedOf(stB, 'health') === false
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  })(), '读接口未按归属校验（跨家庭可读），或留空入参未被收敛')

  ok('S2 鉴权：未登录时不泄露 id 是否存在（存在与不存在的 id 报同一句话）', (function () {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const M = require('../mock/index')
      const H = function (m, p) { return M.match(m, p) }
      const A = H('POST', '/auth/login')({ code: 'a' }).token
      const elder = H('POST', '/api/elder')({ name: '探测测试', __token: A }).elder
      const med = H('POST', '/api/medicine')({ elderId: elder.id, name: '探测药', dose: '1片', unit: '片', times: ['08:00'], __token: A })
      const inv = H('POST', '/api/inventory')({ elderId: elder.id, medicineId: med.id, stock: 30, __token: A })
      const denied = function (fn) {
        try { fn(); return '' } catch (err) { return err.message }
      }
      const exists = denied(function () { H('PUT', '/api/inventory/' + inv.id)({ stock: 8 }) })
      const missing = denied(function () { H('PUT', '/api/inventory/inv-999999999')({ stock: 8 }) })
      return exists === missing && /请先登录/.test(exists)
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  })(), '未登录时存在/不存在的 id 返回了不同错误，存在 id 探测风险')

  ok('S3 鉴权：登录签发的 token 能解析出用户身份（归属校验的前提）', (function () {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const authz = require('../authz/index')
      const M = require('../mock/index')
      const t1 = M.match('POST', '/auth/login')({ code: '1' }).token
      const t2 = M.match('POST', '/auth/login')({ code: '2' }).token
      return !!authz.userIdOf(t1) && authz.userIdOf(t1) !== authz.userIdOf(t2) && !authz.userIdOf('')
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  })(), 'token 未携带身份，或两次登录拿到同一身份')

  // ---------- 鉴权必须两层都在（S4）----------
  // 惨痛教训：鉴权最先只加在 mock/index.js，**cloud/handlers.js 漏了**——
  // 而云托管跑的恰恰是 cloud 层。结果是「本地越权测试全绿、上云后毫无防护」。
  // 单元测试发现不了，因为两层各自的测试都只测自己那层。
  //
  // 这条是**同步的源码级**检查（本文件是同步断言环境，异步行为断言放
  // cloud/handlers.test.js 那个 async 环境里，见那里的「云层鉴权」段落）。
  ok('S4 鉴权两层齐备：mock 与 cloud 都定义了归属校验并无遗漏地调用', (function () {
    const files = ['mock/index.js', 'cloud/handlers.js']
    for (let i = 0; i < files.length; i++) {
      const src = read(files[i])
      // ① 必须定义了归属校验族
      if (!/function assertElderWrite\s*\(/.test(src)) return false
      if (!/function assertLoggedIn\s*\(/.test(src)) return false
      // ② 按 id 反查归属的几个族函数也都要在
      if (!/assertMedicineWrite\s*\(/.test(src)) return false
      if (!/assertPlanWrite\s*\(/.test(src)) return false
      if (!/assertInventoryWrite\s*\(/.test(src)) return false
      // ②b **读校验族**也要在：只挡写不挡读等于没挡（知道 elderId 就能读别家数据）
      if (!/function assertElderRead\s*\(/.test(src)) return false
      // ③ 建档案必须落 ownerId，否则后续所有归属校验都无从谈起
      if (!/ownerId:\s*authz\.userIdOf/.test(src)) return false
    }
    // ④ 两层的校验**调用点数量**必须相当——只定义不调用等于没加。
    // 注意统计口径要一致：cloud 的调用写成 `await assertXxx(...)`、mock 写成
    // `assertXxx(...)`，若只按 "await assert" 抓，会把两层算成完全不同的量级。
    // 所以这里分别数「写校验」和「登录校验」两种调用，不加 await 前缀。
    const callCount = function (src) {
      const writes = (src.match(/assert[A-Z][a-zA-Z]*Write\(data/g) || []).length
      const logged = (src.match(/assertLoggedIn\(data\)/g) || []).length
      return writes + logged
    }
    // 读校验单独数：两层的调用点数必须**完全相等**（新增一个读接口只改一层就会红）
    const readCount = function (src) {
      return (src.match(/assertElderRead\(data/g) || []).length
    }
    const a = callCount(read('mock/index.js'))
    const b = callCount(read('cloud/handlers.js'))
    const ra = readCount(read('mock/index.js'))
    const rb = readCount(read('cloud/handlers.js'))
    // 两层都得上量级（漏加一层会接近 0），且彼此差异不大（容忍少量实现细节差异）；
    // 读校验要求两层**逐个对上**（含定义共 13 处：1 定义 + 12 调用）。
    // 容差说明（2026-10-29）：cloud 的 AI 路由（ask/text、ask/voice、ask/image…）在
    // app.js 统一做登录前置，handlers 里不再重复 assertLoggedIn；mock 层是直调，
    // 每个 AI handler 都必须自己加。AI 路由每多一条，两层就会差 1，属于**设计使然**。
    // 读校验（真正决定"能不能读别人家数据"）仍要求两层逐点相等。
    return a >= 20 && b >= 20 && Math.abs(a - b) <= 8 && ra === rb && ra >= 12
  })(), '某一层缺失鉴权定义（含读校验族），或两层的校验调用量级不一致')

  // ---------- 隐私授权（S5）----------
  // 相机 / 相册 / 麦克风 / 头像昵称都是**隐私接口**：2023-09 起微信强校验，
  // 未发布《用户隐私保护指引》或用户未同意时，真机上这些接口会直接失败。
  // 这条断言把「开关 + 三处前置 + 公共实现」钉住，防止日后被静默删掉。
  ok('S5 隐私授权已接入：app.json 开关 + 三处隐私接口前置 + 公共实现', (function () {
    const app = JSON.parse(read('app.json'))
    if (app.__usePrivacyCheck__ !== true) return false
    if (!/function withPrivacy/.test(read('utils/privacy.js'))) return false
    const pages = ['pages/elder/photo.js', 'pages/elder/ask.js', 'pages/mine/mine.js']
    for (let i = 0; i < pages.length; i++) {
      const src = read(pages[i])
      if (src.indexOf("require('../../utils/privacy')") === -1) return false
      if (src.indexOf('privacy.withPrivacy(') === -1) return false
    }
    return true
  })(), '隐私授权未接入（app.json 开关 / 页面前置 / utils/privacy.js）')

  // ---------- 上传卫生（S6）----------
  // 为什么值得做成门禁（2026-10-12 真实踩到）：**微信开发者工具打包不吃 .gitignore**，
  // 只认 project.config.json → packOptions.ignore。曾实测：按旧配置上传包里会含
  // `.tcb-home/**/auth.json`（CLI 登录凭据）、25 MB 的 tcb CLI（node_modules）与 cloud/ 后端源码，
  // 而小程序包上限 2 MB —— 既传不上去，又等于把凭据打包送出去。
  // 这条断言守三件事：① 关键路径都在 ignore 里；② 工作区根目录没有临时产物
  //（tools 的 CLI 重定向文件必须写系统临时目录：pull 的产物是**整库 JSON dump**）；
  // ③ 工具源码里不许再出现「把临时文件写到工作区」的写法。
  const S6_DETAIL = {}
  ok('S6 上传卫生：packOptions.ignore 覆盖凭据/依赖/后端 + 工作区无临时产物 + 工具不写临时文件进工作区', (function () {
    const cfg = JSON.parse(read('project.config.json'))
    const ignored = (cfg.packOptions && cfg.packOptions.ignore) || []
    const names = ignored.map(function (i) { return i.value })
    const mustIgnore = ['.tcb-home', '.npm-cache', 'node_modules', 'cloud', 'tools', 'backend', '.secrets.json']
    const missingIgnore = mustIgnore.filter(function (n) { return names.indexOf(n) === -1 })
    // ⚠️ 反向约束（2026-10-12 血的教训）：`authz` 必须**留在包里** ——
    // 客户端 `mock/index.js` 会 require 它，一旦被 ignore 掉，小程序启动就
    // `module 'authz/index.js' is not defined`，所有页面全挂（真机白屏）。
    // 完整校验（按 require 图逐个核对）在 tools/check-upload-pack.js，也在 npm run verify 里。
    const mustKeep = ['authz']
    const wronglyIgnored = mustKeep.filter(function (n) { return names.indexOf(n) > -1 })
    // 工作区根目录不得有 tmp-* / .tmp-* 产物（含 CLI 重定向文件）
    const fsMod = require('fs')
    const stray = fsMod.readdirSync(process.cwd()).filter(function (f) {
      return /^(\.)?tmp-/.test(f)
    })
    // 工具源码里不得再把重定向文件写进工作区
    const toolFiles = fsMod.readdirSync(require('path').join(process.cwd(), 'tools')).filter(function (f) {
      return /\.js$/.test(f)
    })
    const toolsWritingTmp = toolFiles.filter(function (f) {
      return /path\.join\(ROOT,\s*'\.tmp-/.test(read('tools/' + f))
    })
    // 诊断信息挂在断言 extra 上：失败时能一眼看出是哪一条不满足
    //（今天就是"重定向文件写在工作区"这一条；否则只会看到一句笼统的原因）
    S6_DETAIL.缺少ignore项 = missingIgnore
    S6_DETAIL.误忽略客户端依赖 = wronglyIgnored
    S6_DETAIL.工作区临时产物 = stray
    S6_DETAIL.工具把临时文件写回工作区 = toolsWritingTmp
    return !missingIgnore.length && !wronglyIgnored.length && !stray.length && !toolsWritingTmp.length
  })(), S6_DETAIL)

  // ---------- 医疗决策类问题必须转介（S7）----------
  // 合规底线（个人主体尤其吃这条）：小程序**不替用户做医疗决策** —— 停药 / 剂量调整 /
  // 诊断开方 / 推荐药品，命中即明确转介医生，而不是沉默地换个话题。
  // 判据是 mock/index.js 的 OUT_OF_SCOPE_RULES（AI 整理与问答**共用同一张表**，口径必须一致）。
  // 同时反向测一条日常提问，防止「拒答表被放宽到误伤正常使用」。
  {
    const ask = mock.match('POST', '/api/ask/text')
    const blockedCases = ['我是不是该把这个药停了？', '要不要加点量？', '吃这个药能不能换一个药', '我是不是得了糖尿病', '推荐一个降压药']
    const passed = []
    for (let i = 0; i < blockedCases.length; i++) {
      const r = await ask({ question: blockedCases[i], elderId: 'elder-demo-001' })
      if (r && r.answerType === 'refer_child' && /医生/.test(String(r.answer))) passed.push(blockedCases[i])
    }
    ok('S7 医疗决策类提问一律转介医生（停药/加量/换药/诊断/荐药 5 例）',
      passed.length === blockedCases.length, { 通过: passed, 期望: blockedCases.length })
    const normal = await ask({ question: '这个药是饭前还是饭后吃？', elderId: 'elder-demo-001' })
    ok('S7 日常提问不被误伤（仍走档案/常规回答路径）',
      !!normal && normal.answerType !== 'refer_child', normal && normal.answerType)
    ok('S7 所有回答都带免责声明（不构成医疗建议）',
      /不构成医疗建议/.test(String(normal && normal.disclaimer)), normal && normal.disclaimer)
  }

  // ---------- 定时函数与线上模型的一致性（S8）----------
  // 2026-10-12 的只读审计发现：cloudfunctions/ 下 5 个定时函数是早期骨架，与线上模型不兼容 ——
  // quota 按 elderId 查（线上是每户一个文档）、reminder_tasks/send_log/quota_flow 等集合线上不存在、
  // 往 notifies 写不带 id 的通知（api 全靠固定 id 去重，写进去会重复派生且永远点不了已读）、
  // push-sender 更是**从不真正发送**（只写日志就标 sent）。
  // 这条断言把"已对齐的那几个"钉住，重点是挡住最容易复发的两类问题：
  // 常量漂移、以及"假发送/全表重置"这种静默错误被重新写回来。
  {
    const cfgMod = require('../config/index')
    const qr = read('cloudfunctions/quota-reset/index.js')
    const mQ = qr.match(/QUOTA_TOTAL_FALLBACK\s*=\s*(\d+)/)
    ok('S8 quota-reset 的每日额度常量与 config.REMINDER.QUOTA_TOTAL 一致',
      !!mQ && Number(mQ[1]) === cfgMod.REMINDER.QUOTA_TOTAL, mQ && mQ[1])
    // 只看**代码**：注释里会（也应该）写明旧 bug 长什么样，不能因此误判为"还在这么干"
    const stripComments = function (src) {
      return String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, ' ')
    }
    const qrCode = stripComments(qr)
    ok('S8 quota-reset 不再全表重置额度（那会把所有家庭抹成同一个值）',
      qrCode.indexOf('where({}).update') === -1 && qrCode.indexOf('changeQuota') === -1)
    const ps = read('cloudfunctions/push-sender/index.js')
    ok('S8 push-sender 真的调用微信订阅消息发送接口（不是只写日志就标成功）',
      /message\/subscribe\/send/.test(ps))
    // 2026-11-03：成员/老人自己订阅了，但推送只查建档人 → 永远收不到。
    // 现在收件人解析会回退到「同一位家人的其他成员」，且仍然**一条任务只发一次**。
    ok('S8 收件人解析会回退到家庭其他成员（成员自己订阅也能收到）',
      /async function resolveRecipient/.test(ps) &&
      /elderId/.test(ps) && /members/.test(ps) &&
      /const recipient = await resolveRecipient\(task, userId, tmplId\)/.test(ps))
    ok('S8 回退只发一条（没有"给每个成员各发一次"的循环）',
      ps.indexOf('for (const uid of others)') > -1 &&
      ps.indexOf('for (const uid of others) {\n      await httpPost') === -1)
    ok('S8 订阅模板 ID 来源唯一（云库 _secrets：api 装载 + push-sender 自读 + 客户端经接口取回）',
      /subscribeDueRemind/.test(read('cloud/secrets.js')) &&
      /subscribeDueRemind/.test(ps) &&
      /notifySubscribeState/.test(read('cloud/handlers.js')))
    // escalation 已**删除**（2026-10-12）：它的三件事都被覆盖了 ——
    // 站内漏服通知与额度补偿 = api 的 deriveMissed；漏服推送家属 = reminder-scanner 的 missedDose。
    // 留着是"以后可能被误部署、且会往 notifies 写不带 id 的通知"的雷，故连同目录一起删掉。
    ok('S8 escalation 已删除（功能被 deriveMissed + missedDose 覆盖，避免误部署坏数据）',
      !require('fs').existsSync(require('path').join(process.cwd(), 'cloudfunctions', 'escalation')))
    // inventory-visit 已按 pushTasks 口径重写并启用：只产推送任务、不写业务表、不再扣库存
    const iv = read('cloudfunctions/inventory-visit/index.js')
    ok('S8 inventory-visit 已重写为"只产推送任务"（不写 notifies、不扣库存）',
      /pushTasks/.test(iv) && iv.indexOf("collection('notifies')") === -1 && iv.indexOf('_.inc(-') === -1 &&
      iv.indexOf('请勿部署') === -1)
    // 2026-10-26：到期条件必须写进查询。
    // 老写法先 where({status:'queued'}).limit(20) 再在内存里过滤 nextTryAt：
    // 20 条失败重试的任务会占满名额，新到点的任务排在后面 → 一条都发不出去（饿死）。
    ok('S8 push-sender 的「已到期」是查询条件 + 按到期时间升序（避免重试任务饿死新任务）',
      ps.indexOf('nextTryAt: _.lte(now)') > -1 && ps.indexOf("orderBy('nextTryAt'") > -1)
    // 2026-10-26：AI 路由在 cloud/app.js 里绕过了 router 的 handler 包装，
    // 不显式校验登录就是"未登录也能调模型"（按次计费）。
    ok('S8 AI 路由有登录前置（未登录不能调模型/语音合成）',
      read('cloud/app.js').indexOf('assertLoggedIn(data || {})') > -1 &&
      read('cloud/handlers.js').indexOf('assertLoggedIn: assertLoggedIn') > -1)
    // 「待会吃」到点推送：确认弹层承诺"15 分钟后再提醒"，扫描器必须有这个窗口，
    // 而且窗口起点要和 config.REMINDER.SNOOZE_MINUTES 对齐（两处写死会漂）
    const sc8 = read('cloudfunctions/reminder-scanner/index.js')
    const snoozeMin8 = require('../config/index').REMINDER.SNOOZE_MINUTES
    ok('S8 reminder-scanner 有「待会吃」到点推送窗口，且与 config 的 15 分钟对齐',
      sc8.indexOf('const SNOOZE_FROM_MIN = ' + snoozeMin8) > -1 && sc8.indexOf('snoozeDue') > -1,
      { expect: 'const SNOOZE_FROM_MIN = ' + snoozeMin8 })
    // 2026-10-26：库存/复诊改成"每个家庭每天最多 2 条汇总"——
    // 原来一条告警一条微信：5 个低库存就发 5 条，还要跟吃药提醒抢同一个模板配额。
    ok('S8 inventory-visit 按家庭汇总推送（不再一条告警一条微信）',
      iv.indexOf('bucketOf(') > -1 &&
      iv.indexOf("'push-stock-' + userId + '-' + today,") > -1 &&
      iv.indexOf("'-' + today + '-' + inv.id") === -1)
    ok('S8 inventory-visit 跳过已完成的复诊（用户点过「已完成」就不再提醒）',
      /if \(v\.done\) continue/.test(iv))
    ok('S8 push-sender 有旧任务清理策略（终态保留 7 天）',
      /cleaned/.test(read('cloudfunctions/push-sender/index.js')) && /cutoff/.test(read('cloudfunctions/push-sender/index.js')))
    ok('S8 reminder-scanner 只产推送任务，不直接写业务通知表',
      /pushTasks/.test(read('cloudfunctions/reminder-scanner/index.js')) &&
      !/collection\('notifies'\)/.test(read('cloudfunctions/reminder-scanner/index.js')))
  }

  // ---------- S9 可观测性：别再让"写失败/订阅失败"静默（2026-10-12 用户反馈驱动）----------
  // 当天三个真问题都是"错误被吞掉"造成的：
  //   ① 定时函数写新集合失败却报 created:1（已修：ensureSet + 只在写成功后计数）
  //   ② 客户端订阅结果全静默 → 用户"同意后状态没变化"，分不清是没授权、没配模板还是接口错
  //   ③ **下划线开头的集合 SDK 建不了**，`_logins` 的写入一直静默失败，
  //      连"手机上用的是哪个身份"这条排障线索都被吞了
  {
    const h = read('cloud/handlers.js')
    const hCode = h.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, ' ')
    ok('S9 登录身份记录写在普通集合 loginLog（下划线集合 SDK 建不了，写了也静默失败）',
      /collection\('loginLog'\)/.test(hCode) && hCode.indexOf("'_logins'") === -1)
    ok('S9 /health 有写能力自检（把"新集合能不能写"变成一次请求就能看到的事实）',
      /healthWriteProbe/.test(read('cloud/app.js')) && /healthWriteProbe: healthWriteProbe/.test(h))
    const sub = read('utils/subscribe.js')
    const msgCount = (sub.match(/message:/g) || []).length
    ok('S9 订阅结果每条分支都带可读 message（页面才能显示出来）', msgCount >= 6, msgCount)
    ok('S9 页面把订阅结果展示出来（不再静默）', /sr\.message/.test(read('pages/family/plan.js')))
    ok('S9 排障工具也读 loginLog（并兼容旧集合）', /'loginLog'/.test(read('tools/retarget-owner.js')))
  }

  // ---------- S10 语音识别双路：微信同声传译插件优先 + 服务端 ASR 回落（2026-10-12）----------
  // 插件免费、音频不经第三方（隐私上最干净），但**必须保留服务端回落**：
  // 后台没添加插件 / 方言提问 / 插件识别为空 都要能继续工作，否则语音功能会整块失效。
  //
  // 插件声明是**可选**的：要先在 mp 后台按 AppID `wx0000000000000000` 添加成功，
  // 才能把 `"plugins": {"WechatSI": {...}}` 写回 app.json ——
  // 没添加却声明，编译会直接因"插件未授权"失败（会挡住上传）。
  // 所以按"声明了就要写对、没声明就必须不依赖插件"来断言：两种状态都合法、都不会漏检。
  {
    const appJson = read('app.json')
    const declared = /"WechatSI"/.test(appJson)
    if (declared) {
      ok('S10 声明了同声传译插件时，provider/version 必须写对',
        /wx0000000000000000/.test(appJson) && /"version":\s*"0\.3\.\d+"/.test(appJson))
    } else {
      ok('S10 未声明插件时 app.json 不含 plugins 段（否则编译会因"插件未授权"失败）',
        appJson.indexOf('"plugins"') === -1)
    }
    const ask = read('pages/elder/ask.js')
    ok('S10 语音页 requirePlugin 放在 try/catch 里（未声明插件时不能崩页面）',
      /try\s*\{[\s\S]{0,200}requirePlugin\('WechatSI'\)/.test(ask))
    ok('S10 语音页保留服务端 ASR 回落（api.ask.voice 与 readAudioBase64 仍在）',
      /api\.ask\.voice\(/.test(ask) && /readAudioBase64/.test(ask))
    ok('S10 插件识别为空时回退服务端（不是直接报错）',
      /if \(text\)[\s\S]{0,200}askVoice\(/.test(ask))
  }

  // ---------- S11 隐私同意：文案不得承诺做不到的事 + 麦克风必须真的拿到系统权限 ----------
  // 2026-10-12 用户实测反馈"这里仍然有问题"，查出三类硬问题：
  //   ① bind 页的单独同意面板仍写着「回答『这个和那个能不能一起吃』这类问题」，
  //      而我们的口径是**不判断能不能一起吃、转介医生** —— 承诺了做不到的事（且属医疗判断）；
  //   ② 健康信息卡片写着"不会提供给任何人"，但健康信息**会发给 DeepSeek** 做整理与问答 → 不实；
  //   ③ 麦克风卡片点「同意这项」只记了服务端同意、**没申请 scope.record**；
  //      曾拒绝过时 wx.authorize 不再弹窗，只有 wx.openSetting 能打开 → 显示已同意却用不了。
  {
    const dataJs = read('mock/data.js')
    const bindWxml = read('pages/family/bind.wxml')
    const priv = read('pages/consent/privacy.js')
    const askJs = read('pages/elder/ask.js')
    ok('S11 同意文案不得承诺"能不能一起吃"这类医疗判断（与拒答口径矛盾）',
      dataJs.indexOf('回答「这个和那个能不能一起吃」') === -1 &&
      bindWxml.indexOf('回答「这个和那个能不能一起吃」') === -1 &&
      dataJs.indexOf('不会替您判断能不能一起吃') > -1)
    ok('S11 健康信息用途必须写明会发给 AI 模型服务商（不得写"不会提供给任何人"）',
      /深度求索/.test(dataJs) && /不会提供给其他任何第三方/.test(dataJs) &&
      dataJs.indexOf('不会提供给任何人') === -1)
    ok('S11 麦克风用途必须写明录音会发给转写服务商（硅基流动）',
      /硅基流动/.test(dataJs) && /不做声纹识别/.test(dataJs))
    ok('S11 麦克风「同意」必须先拿到系统权限（getSetting + authorize scope.record）',
      /getSetting/.test(priv) && /wx\.authorize\(\{\s*scope: 'scope\.record'/.test(priv))
    ok('S11 曾拒绝过麦克风时必须能走 wx.openSetting（authorize 不会再弹窗）',
      /wx\.openSetting\(/.test(priv) && /micBlocked/.test(askJs) && /wx\.openSetting\(/.test(askJs))
    ok('S11 拿不到系统权限就不记"已同意"（否则页面说已同意、功能却用不了）',
      /if \(!ok\)[\s\S]{0,200}busyKey: ''/.test(priv))
  }

  // ---------- S12 同意读写口径必须一致：家庭级流水要认得回自己 ----------
  // 2026-10-12 用户实测："同意后没有变化"（toast 弹了、徽标还是未同意）。
  // 根因：隐私与授权页的同意/撤回是**家庭级**操作（不带 elderId），
  // 而读取侧只按 elderId 归属过滤 → 自己刚写的流水被整条丢掉。
  // 修法：写入侧记 userId，读取侧认「自己名下的 elderId 流水 + 自己本人写的家庭级流水」，
  // 别人的行照旧不认（fail-closed）。下面两条钉住"写记身份、读认身份"。
  {
    const h = read('cloud/handlers.js')
    const m = read('mock/index.js')
    const pl = read('pages/consent/privacy.js')
    ok('S12 写同意时记下 userId（否则家庭级流水无法归属，读侧必然丢）',
      /async function pushConsent[\s\S]{0,600}?userId: authz\.userIdOf/.test(h) &&
      /function pushConsent[\s\S]{0,600}?userId: authz\.userIdOf/.test(m))
    ok('S12 读同意时认"自己本人写的家庭级流水"（且仍 fail-closed：别人的行不认）',
      /latestByScope\(elderIds, userId, ownerIds\)/.test(h) && /latestByScope\(elderIds, userId, ownerIds\)/.test(m) &&
      /!c\.elderId && userId && c\.userId && c\.userId === userId/.test(h) &&
      /!c\.elderId && userId && c\.userId && c\.userId === userId/.test(m) &&
      /ownedFamilies\(data\)/.test(h) && /ownedFamilies\(data\)/.test(m))
    // 2026-10-26 补：家庭主人写的**家庭级**健康同意，成员（老人，另一个微信号）也必须认得到。
    // 否则老人端 AI 会被自己的档案挡在门外（"请重新同意"，怎么点都没用）。
    ok('S12 成员能继承家庭主人写的家庭级同意（老人端不被误挡）',
      /!c\.elderId && c\.userId && ownerIds && ownerIds\.indexOf\(String\(c\.userId\)\) > -1/.test(h) &&
      /!c\.elderId && c\.userId && ownerIds && ownerIds\.indexOf\(String\(c\.userId\)\) > -1/.test(m))
    ok('S12 隐私页同意/撤回带上当前家人（多一条归属线索，但不是能读到的必要条件）',
      /elderId: currentElder\.get\(\) \|\| ''/.test(pl))
  }

  const S13_DETAIL = {}

  const S14_DETAIL = {}

  // ---------- S13 用户界面里不许出现"开发者腔"（2026-10-12 用户实测反馈）----------
  // 用户看到的页面里居然写着 `backend/ai-config.json`、`config/index.js`、`npm run server`、
  // "重启后端生效"、"兼容 OpenAI 接口格式"、以及「我的」页脚上的 `MOCK 数据 / 真实接口`。
  // 这些是工程细节：用户看不懂、不该看到，审核同样会看页面。
  // 这里对**用户可见文本**（去掉标签、注释与插值）做黑名单检查，出现即报红。
  {
    const BANNED = [
      'backend/', 'ai-config', 'config/index.js', 'npm run', 'npm ', '重启后端', '接口格式',
      'API Key', '_secrets', 'localhost', '云函数', 'MOCK', '真实接口', '.json', 'ENV'
    ]
    const files = []
    const walk = function (dir) {
      require('fs').readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
        const p = require('path').join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.wxml$/.test(e.name)) files.push(p)
      })
    }
    ;['pages', 'components'].forEach(function (d) { walk(require('path').join(process.cwd(), d)) })
    const hits = []
    files.forEach(function (f) {
      const rel = require('path').relative(process.cwd(), f).replace(/\\/g, '/')
      // 先整体剥掉 <!-- ... --> 注释（**多行**注释也要剥干净：上一版按行判断，
      // 结果把我自己写在注释里的"禁用词清单"当成了命中）
      const src = require('fs').readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
      src.split('\n').forEach(function (line, i) {
        const text = line.replace(/<[^>]*>/g, '').replace(/\{\{[^}]*\}\}/g, '')
        BANNED.forEach(function (word) {
          if (text.indexOf(word) > -1) hits.push(rel + ':' + (i + 1) + ' 「' + word + '」')
        })
      })
    })
    S13_DETAIL.开发者腔 = hits
    ok('S13 用户可见文案里没有开发者腔（文件名/npm/环境变量/接口格式/MOCK 等）', hits.length === 0, hits.slice(0, 6))
  }

  // ---------- S14 登录身份链路的可观测性（2026-10-13 实测发现）----------
  // 用户在手机上遇到"授权了却没用 / 档案看不见"，根因是登录**静默回落成了设备身份**：
  // `wx.login` 的 code 是一次性的，重复使用/过期时微信回 40029，而客户端把服务端返回的
  // `note`（失败原因）丢掉了、也没重试 → 用户侧只看到功能莫名其妙不可用。
  // 这里钉住三件事：① 失败要换**新 code** 重试；② 身份与原因要留痕（存 storage + 打控制台）；
  // ③ 服务端要保留**最近几次**登录（只留最后一次会被排障探测覆盖掉，实测踩到）。
  {
    const authJs = read('utils/auth.js')
    const hh = read('cloud/handlers.js')
    ok('S14 登录失败时换新 code 重试（复用旧 code 无效：code 一次性、约 5 分钟过期）',
      /const attempt = function \(timesLeft\)/.test(authJs) &&
      /attempt\(1\)\.then\(saveSession\)/.test(authJs) &&
      /identity !== 'openid' && timesLeft > 0/.test(authJs))
    ok('S14 登录身份与失败原因留痕（存 storage + 非 openid 时打控制台）',
      /storage\.set\(IDENTITY_KEY, session\.identity/.test(authJs) &&
      /console\.warn\('\[login\] identity='/.test(authJs))
    ok('S14 服务端保留最近 5 次登录身份（不能只留最后一次）',
      /recent = old\.concat\(\[entry\]\)\.slice\(-5\)/.test(hh) &&
      /hadCode: hadCode \? 'yes' : 'no'/.test(hh) &&
      /rememberLogin\(userId, identity, note, !!code\)/.test(hh))
  }

  // ---------- S15 换头像：必须有看得见的入口 + 隐私前置（2026-10-15 用户实测"点了没反应"）----------
  // 换头像**只能**由 `open-type="chooseAvatar"` 的按钮触发（代码无法调起），
  // 而它属隐私接口：未声明/未同意《用户隐私保护指引》里的「微信昵称、头像」时会被**静默拒绝**
  // （连 chooseavatar 回调都不进 → 用户看到的就是"点了没反应"；社区同类问题见搜索记录）。
  // 所以钉住四件事：入口写明「更改个人信息」· 该页必须有「更换头像」按钮且带 open-type ·
  // 进页面先过 privacy.withPrivacy · 事件有留痕（区分"没触发"与"触发了但没图"）。
  // ⚠️ 2026-10-15 用户要求：这块也要**独立成页**（与邀请码/加入家庭一致），
  // 所以断言从"我的页里的面板"改为"pages/mine/userinfo 这一页"。
  {
    const wxml = read('pages/mine/mine.wxml')
    const userinfoWxml = read('pages/mine/userinfo.wxml')
    const userinfoJs = read('pages/mine/userinfo.js')
    const appJsonPages = JSON.parse(read('app.json')).pages
    ok('S15 我的页有明确的「更改个人信息」入口且跳独立页面（圆形头像太隐蔽，用户点不到）',
      wxml.indexOf('更改个人信息') > -1 && /bindtap="goUserInfo"/.test(wxml) &&
      /goUserInfo\(\)[\s\S]{0,240}navigateTo\('\/pages\/mine\/userinfo'\)/.test(read('pages/mine/mine.js')))
    ok('S15 更改个人信息独立成页（已注册路由 + 四件套齐全）',
      appJsonPages.indexOf('pages/mine/userinfo') > -1 &&
      ['js', 'wxml', 'json', 'wxss'].every(function (ext) {
        return require('fs').existsSync(require('path').join(process.cwd(), 'pages/mine/userinfo.' + ext))
      }))
    ok('S15 换头像/选图前先过隐私授权（否则会被微信静默拒绝）',
      /onChangeAvatar\(\)[\s\S]{0,2000}privacy\.withPrivacy/.test(userinfoJs))
    // 2026-10-15 用户实测"同意了还是没用" → 客户端同意解决不了微信侧的校验，
    // 所以①同意流程改成微信推荐的标准做法（委托式 + 查看指引），②另给不依赖隐私接口的兜底通道。
    ok('S15 隐私同意用官方委托式流程（onNeedPrivacyAuthorization）+ 页面提供查看指引',
      /wx\.onNeedPrivacyAuthorization\(/.test(read('utils/privacy.js')) &&
      /openPrivacyContract/.test(read('utils/privacy.js')) &&
      /onOpenContract/.test(userinfoJs) && /查看《用户隐私保护指引》/.test(userinfoWxml) &&
      // 注册委托后不要再手动 requirePrivacyAuthorize（否则"我们弹一次 + 微信再弹一次"）。
      // 只算**代码**：注释里提到这个旧 API 名字是允许的（用来解释为什么不再用它）。
      (function () {
        const code = read('utils/privacy.js')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|\s)\/\/[^\n]*/g, ' ')
        return code.indexOf('requirePrivacyAuthorize') === -1
      })())
    ok('S15 选图有三条通道兜底（chooseMedia → chooseImage → chooseMessageFile）',
      /wx\.chooseMedia\(/.test(userinfoJs) && /wx\.chooseImage\(/.test(userinfoJs) &&
      /wx\.chooseMessageFile\(/.test(userinfoJs) &&
      /tryOld\('image'\)/.test(userinfoJs) && /tryOld\('file'\)/.test(userinfoJs) &&
      /三条通道都不行/.test(userinfoJs))
    // 2026-10-15 用户要求：头像要能裁剪（参考其它小程序的做法）—— 用微信自带的裁剪界面。
    // 不自己写 canvas 裁剪器（可拖动/缩放那套代码量大、机型坑多），直接用官方 wx.cropImage。
    const upJs = read('utils/userProfile.js')
    ok('S15 头像选图后先裁剪成方形（官方 wx.cropImage；基础库不支持就跳过，取消裁剪就中止）',
      /wx\.cropImage\(/.test(upJs) &&
      /cropScale: cropScale \|\| '1:1'/.test(upJs) &&
      /typeof wx\.cropImage !== 'function'/.test(upJs) &&
      /userProfile\.cropSquare\(path, '1:1'\)/.test(userinfoJs) &&
      /if \(!cropped\) \{ wx\.hideLoading\(\); return \}/.test(userinfoJs) &&
      /cropSquare: cropSquare/.test(upJs))
    // 2026-10-20 审核驳回：登录流程里**不许**再出现头像/昵称授权（驳回意见点名之处），
    // 头像能力收回「我的」页（点头像 = 微信官方 chooseAvatar 选择页），由用户自己触发。
    // 留痕仍然只在这一处，价值不变：区分"事件没触发"和"触发了但拿不到图"。
    // 只算**代码**：注释里提这个组件名是允许的（用来解释"为什么把它挪走"）。
    const loginJsAvatarFree = read('pages/consent/login.js')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/[^\n]*/g, ' ')
    ok('S15 微信头像能力的事件留痕在「我的」页（登录流程不得再出现头像授权）',
      /\[avatar\] chooseavatar 事件已触发/.test(read('pages/mine/mine.js')) &&
      read('pages/consent/login.wxml').indexOf('chooseAvatar') === -1 &&
      loginJsAvatarFree.indexOf('chooseAvatar') === -1)
    ok('S15 头像判定与读取只有一处实现（临时路径一律当没头像，绝不能两处漂移）',
      /function avatarSrcOf/.test(read('utils/userProfile.js')) &&
      /function readAvatarBase64/.test(read('utils/userProfile.js')) &&
      /userProfile\.avatarSrcOf/.test(userinfoJs) &&
      // 「我的」页也用同一份，不再自带一套
      /userProfile\.avatarSrcOf/.test(read('pages/mine/mine.js')))
    // 2026-10-15 用户定的交互口径（别再改回去）：
    //   头像只有一个按钮「更改头像」→ 点击弹「拍照/从相册选择」；
    //   选完**不立刻上传**，只暂存预览；昵称的按钮从输入框里挪到下面；
    //   头像与昵称共用同一个「确认修改」；微信头像授权放**登录页**提示，不在这页。
    ok('S15 更改头像只有一个按钮，且点击后才选来源（拍照/相册）',
      /onChangeAvatar/.test(userinfoJs) && /bindtap="onChangeAvatar"/.test(userinfoWxml) &&
      /showActionSheet/.test(userinfoJs) && /拍照/.test(userinfoJs) && /从相册选择/.test(userinfoJs) &&
      /wx\.chooseMedia\(/.test(userinfoJs) && /sourceType: \[from\]/.test(userinfoJs) &&
      // 换头像的入口只能有一个（两个并列按钮的旧做法不得复活）
      (userinfoWxml.match(/bindtap="onChangeAvatar"/g) || []).length === 1 &&
      (userinfoWxml.match(/open-type="chooseAvatar"/g) || []).length === 0)
    ok('S15 选完头像只暂存、不立刻上传（点「确认修改」才提交）',
      /pendingAvatar/.test(userinfoJs) && /pending: true/.test(userinfoJs) &&
      // 选图回调里不得直接调 update/保存
      /pickImage\(from\)[\s\S]*?setData\(\{ pendingAvatar: b64/.test(userinfoJs) &&
      !/pickImage\(from\)[\s\S]{0,900}userProfile\.update\(/.test(userinfoJs))
    ok('S15 头像与昵称共用一个「确认修改」，且它在输入框下面',
      /确认修改/.test(userinfoWxml) && /onConfirm/.test(userinfoJs) &&
      /class="btn btn--primary btn--submit" bindtap="onConfirm"/.test(userinfoWxml) &&
      // 「确认修改」必须出现在昵称输入框之后
      userinfoWxml.indexOf('onConfirm') > userinfoWxml.indexOf('type="nickname"') &&
      // 输入框里的「修改」字样已挪走
      userinfoWxml.indexOf('field__edit') === -1)
    // 2026-10-20 审核驳回整改：登录流程里不许再出现头像/昵称授权，本页只留
    // 「图标 / 名称 / slogan / 微信一键登录 / 协议勾选 / 先不登录」六件。
    // 同时「更改个人信息」页仍然不放 chooseAvatar（那页走相册/拍照）。
    ok('S15 登录页不再出现头像/昵称授权（驳回意见点名处），头像能力留在「我的」页',
      read('pages/consent/login.wxml').indexOf('chooseAvatar') === -1 &&
      read('pages/consent/login.wxml').indexOf('avatarUrl') === -1 &&
      read('pages/consent/login.js').indexOf('getUserProfile') === -1 &&
      /open-type="chooseAvatar"/.test(read('pages/mine/mine.wxml')) &&
      /onChooseAvatar/.test(read('pages/mine/mine.js')) &&
      userinfoWxml.indexOf('open-type="chooseAvatar"') === -1 &&
      // 未确认的改动可以一键放弃，不至于只能强退
      /onReset/.test(userinfoJs))
    // 2026-10-15 用户要求：模拟器里也要**显示两个选项**（不要藏「拍照」），
    // 但失败提示要说清是哪一种（拍照 → 没有找到摄像头；相册 → 打开相册失败），
    // 并把原始 errMsg 留在页面上（toast 一闪而过，页面文字能慢慢看）。
    ok('S15 换头像的两个来源都显示（模拟器里也显示，不隐藏拍照）',
      /itemList: \['拍照', '从相册选择'\]/.test(userinfoJs) &&
      userinfoJs.indexOf('isDevtools') === -1 &&
      /res\.tapIndex === 0 \? 'camera' : 'album'/.test(userinfoJs))
    ok('S15 选图失败给具体原因（没有找到摄像头 / 打开相册失败 / 隐私未同意），并留原始 errMsg',
      /function failReason/.test(userinfoJs) &&
      userinfoJs.indexOf('没有找到摄像头') > -1 &&
      userinfoJs.indexOf('打开相册失败') > -1 &&
      userinfoJs.indexOf('需要先同意隐私授权') > -1 &&
      /setData\(\{ err: reason \+ '（' \+ raw \+ '）' \}\)/.test(userinfoJs) &&
      // 页面上（确认修改按钮上方）能看到原因；不能只在 toast 里
      /class="err" wx:if="\{\{err\}\}"[\s\S]{0,120}onConfirm/.test(userinfoWxml))
    // 口径修订（2026-11-02 真机反馈）：原来"没改动就自动返回"让用户以为"改了没生效"。
    // 现在**留在页面**、用红字说清"没检测到改动"，并保留页面上的「返回」按钮——
    // 既不会让人误以为保存成功，也不会把人困死（随时能返回）。
    ok('S15 没有改动时：留在页面说清原因，且有「返回」出口（不困住、也不假装保存）',
      /没检测到改动/.test(userinfoJs) &&
      /if \(!Object\.keys\(patch\)\.length\)[\s\S]{0,400}setData\(\{ err:/.test(userinfoJs) &&
      /onBack/.test(userinfoWxml))
  }

  // ---------- S19 登录时机与审核合规（2026-10-20 审核驳回整改，**口径别改回去**）----------
  // 驳回原文：「小程序打开一进入【首页】页面，未浏览体验功能服务，即要求授权手机号码、
  // 头像、昵称进行授权登录，请在用户浏览体验浏览功能服务后，再自行选择授权登录。」
  // 官方《关于收集用户手机号码授权登录案例解析和整改建议》三条要求，对应到代码就是下面五条。
  {
    const appJs = read('app.js')
    const appJson = JSON.parse(read('app.json'))
    const homeWxml = read('includes/child-home.wxml')
    const homeJs = read('pages/index/index.js')
    const loginWxml2 = read('pages/consent/login.wxml')
    const loginJs2 = read('pages/consent/login.js')

    // ① 启动页必须是首页，不能是登录页
    ok('S19 小程序启动落在首页（不是登录页），且 onLaunch 不再强制 reLaunch 到登录页',
      appJson.pages[0] === 'pages/index/index' &&
      appJs.indexOf("reLaunch({ url: '/pages/consent/login' })") === -1 &&
      // 注释里钉着整改原因，后人改回去时能看到"为什么不能改"
      /审核驳回/.test(appJs))

    // ② 未登录也能看到首页内容：guest 分支 + 那张"能做什么"的卡
    ok('S19 未登录也能浏览首页：guest 分支 + 功能说明卡 + 用户自己点的登录按钮',
      /guest: false/.test(homeJs) &&
      /if \(!auth\.isLogged\(\)\)[\s\S]{0,160}setData\(\{ guest: true/.test(homeJs) &&
      /wx:if="\{\{guest\}\}"[\s\S]{0,400}guest__title/.test(homeWxml) &&
      /bindtap="goLogin"/.test(homeWxml) &&
      // 客服态下四宫格仍然出现在页面上（能点、能看，不是被锁掉）
      /class="quick" wx:if="\{\{elders\.length \|\| guest\}\}"/.test(homeWxml))

    // ③ 入口都是"点了才登录"：每个 goXxx 都要先看 guest
    ok('S19 首页各入口在未登录时引导登录（不是一点就被弹走）',
      ['onSwitchToElder', 'goAdd', 'goProfile', 'goMedicine', 'goPlan'].every(function (name) {
        const re = new RegExp(name + '\\(\\) \\{[\\s\\S]{0,120}if \\(this\\.data\\.guest\\)')
        return re.test(homeJs)
      }))

    // ④ 三个数据 tab 页：未登录时页面照常显示，只把空态换成"登录后查看"
    ok('S19 档案/药品/用药三页：未登录只换空态文案与按钮去向，不拦截、不跳登录页',
      ['profile', 'medicine', 'plan'].every(function (name) {
        const js = read('pages/family/' + name + '.js')
        const wxml = read('pages/family/' + name + '.wxml')
        return /if \(!auth\.isLogged\(\)\)/.test(js) &&
          js.indexOf('onEmptyAction') > -1 &&
          wxml.indexOf("guest ? '微信一键登录'") > -1 &&
          /bind:action="onEmptyAction"/.test(wxml)
      }))

    // ⑤ 登录页必须有"取消/拒绝"的显式出口（官方整改建议第 3 条）
    ok('S19 登录页有「先不登录」出口（88rpx 热区）+ 登录后回到来时的页面',
      loginWxml2.indexOf('先不登录，随便看看') > -1 &&
      /bindtap="onSkip"/.test(loginWxml2) &&
      /\.login-skip \{[\s\S]{0,200}min-height: var\(--touch-min\)/.test(read('pages/consent/login.wxss')) &&
      /goBack\(\)[\s\S]{0,400}navigateBack/.test(loginJs2) &&
      // 登录页自己也要能退回：navigateBack 兜底 switchTab 首页
      /router\.switchTab\(router\.HOME_PAGE\)/.test(loginJs2))

    // ⑥ 401 的自愈与边界（2026-10-20 真机报 401 后补）：
    //   · 有 token 但被服务端判无效 → 重登 + 重试一次（自愈）；
    //   · **压根没 token** → 不许 relogin（那等于绕过协议同意的静默登录），直接失败；
    //   · 顺手把服务端给的具体原因打到控制台，否则只剩浏览器那行 401，排查靠猜。
    const reqJs = read('utils/request.js')
    ok('S19 401 处理：有 token 才自动重登；无 token 直接失败（不静默登录），并留原因日志',
      /if \(!currentToken\(\)\) \{[\s\S]{0,120}reject\(parsed\.error\)/.test(reqJs) &&
      /\[auth\] 401 /.test(reqJs) &&
      /parsed\.error\.data\.message/.test(reqJs) &&
      /relogin\(\)\.then\(/.test(reqJs))
    ok('S19 游客态下拉刷新不发请求（onShow 挡住了，手势还能把请求打出去）',
      /onPullDownRefresh\(\) \{[\s\S]{0,260}if \(this\.data\.guest \|\| !auth\.isLogged\(\)\)/.test(homeJs) &&
      /onRetryNet\(\) \{[\s\S]{0,120}!auth\.isLogged\(\)/.test(homeJs))
  }

  // ---------- S17 「用了但没导入」这类崩溃必须被门禁抓住（2026-10-15 真实崩溃）----------
  // 真机/模拟器日志：`ReferenceError: api is not defined at ui.loadProfile (pages/mine/mine.js:84)`
  // ——「我的」页整个 onShow 崩掉，原因是该文件用了 `api.` 却没有 require。
  // `node --check` 只查语法、I22 只查"模块能否加载"，都抓不到这种**运行期才炸**的引用。
  // 这里做静态检查：剥掉注释与字符串后，看"项目里 require 绑定过的模块名 + 点运算符"
  // 是否都在本文件导入；并带**自检**（用一个合成用例证明这个检查真的能抓到）。
  {
    const fsx = require('fs')
    const pathx = require('path')
    const stripCode = function (src) {
      return String(src)
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|\s)\/\/[^\n]*/g, ' ')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    }
    const collect = function (dir, acc) {
      fsx.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
        const p = pathx.join(dir, e.name)
        if (/node_modules|\.git|\.tcb-home|\.npm-cache/.test(p)) return
        if (e.isDirectory()) collect(p, acc)
        else if (/\.js$/.test(e.name)) acc.push(p)
      })
      return acc
    }
    const files = []
    ;['pages', 'components', 'utils', 'api', 'mock', 'config', 'authz'].forEach(function (d) {
      const p = pathx.join(process.cwd(), d)
      if (fsx.existsSync(p)) collect(p, files)
    })
    const moduleNames = new Set()
    files.forEach(function (f) {
      const s = fsx.readFileSync(f, 'utf8')
      const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(/g
      let m
      while ((m = re.exec(s))) moduleNames.add(m[1])
    })
    const usedButNotImported = function (fileText) {
      const code = stripCode(fileText)
      const declared = new Set()
      let m
      const reDecl = /(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g
      while ((m = reDecl.exec(code))) declared.add(m[1])
      const reParam = /function\s*[A-Za-z_$\w]*\s*\(([^)]*)\)/g
      while ((m = reParam.exec(code))) {
        m[1].split(',').forEach(function (a) {
          const n = a.trim().split(/[=\s]/)[0]
          if (n) declared.add(n)
        })
      }
      const bad = []
      moduleNames.forEach(function (name) {
        if (declared.has(name)) return
        if (new RegExp('(^|[^\\w$.])' + name + '\\.').test(code)) bad.push(name)
      })
      return bad
    }
    // 自检：证明这个检查**真能抓到**（否则它只是一个永远为真的断言）
    const selfTest = usedButNotImported('module.exports = function () { return api.get("/x") }')
    ok('S17 「用了模块但没 require」检查本身有效（自检能抓到合成用例）',
      selfTest.indexOf('api') > -1, selfTest)
    const broken = []
    files.forEach(function (f) {
      const rel = pathx.relative(process.cwd(), f).replace(/\\/g, '/')
      const bad = usedButNotImported(fsx.readFileSync(f, 'utf8'))
      if (bad.length) broken.push(rel + ' 用了 ' + bad.join('/') + '. 但没 require')
    })
    ok('S17 全部客户端文件：用到模块就必须先 require（防"运行期 ReferenceError"崩溃）',
      broken.length === 0, broken.slice(0, 6))
  }

  // ---------- S18 api.<组>.<方法> 必须真实存在（2026-10-15 真实崩溃）----------
  // 真机/模拟器日志：`TypeError: Cannot read properties of undefined (reading 'get')
  //   at ui.loadProfile (pages/mine/mine.js:85)` —— 代码写的是 `api.profile.get()`，
  // 而 api/index.js 里这组叫 `user`、方法叫 `profile()`：整组不存在 → undefined.get → 崩。
  // S17 只能抓"模块没 require"，抓不到"分组/方法名写错"；这里补上，并带自检。
  {
    const apiObj = require(require('path').join(process.cwd(), 'api', 'index.js'))
    const fsx2 = require('fs')
    const pathx2 = require('path')
    const scanFiles = []
    ;['pages', 'utils', 'components'].forEach(function (d) {
      const root = pathx2.join(process.cwd(), d)
      if (!fsx2.existsSync(root)) return
      ;(function walk(p) {
        fsx2.readdirSync(p, { withFileTypes: true }).forEach(function (e) {
          const q = pathx2.join(p, e.name)
          if (/node_modules|\.git/.test(q)) return
          if (e.isDirectory()) walk(q)
          else if (/\.js$/.test(e.name)) scanFiles.push(q)
        })
      })(root)
    })
    const findBadApiCalls = function (text) {
      // 剥注释与字符串，避免注释里的示例误报
      const code = String(text)
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|\s)\/\/[^\n]*/g, ' ')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      const bad = []
      const re = /api\.([A-Za-z_]\w*)\.([A-Za-z_]\w*)/g
      let m
      while ((m = re.exec(code))) {
        const group = m[1]
        const fn = m[2]
        if (!apiObj[group]) bad.push('api.' + group + '（整组不存在）')
        else if (typeof apiObj[group][fn] !== 'function') bad.push('api.' + group + '.' + fn + '（方法不存在）')
      }
      return bad
    }
    // 自检：证明这个检查真能抓到（否则只是永远为真的断言）
    const self = findBadApiCalls('const x = api.profile.get()')
    ok('S18 api 方法检查本身有效（自检能抓到不存在的组）', self.length === 1, self)
    const apiProblems = []
    scanFiles.forEach(function (f) {
      const bad = findBadApiCalls(fsx2.readFileSync(f, 'utf8'))
      if (bad.length) apiProblems.push(pathx2.relative(process.cwd(), f).replace(/\\/g, '/') + ' → ' + [...new Set(bad)].join('、'))
    })
    ok('S18 客户端调用的 api.<组>.<方法> 都必须存在（防 undefined.get 崩溃）',
      apiProblems.length === 0, apiProblems.slice(0, 6))
  }

  // ---------- S19 自定义组件必须**按需声明**（2026-10-15 工具性能提示）----------
  // 工具报：`[Perf] 全局自定义组件可能影响按需注入的效果（在 app.json 中检测到 5 个）`
  // —— 全局 usingComponents 会让所有页面都注入这些组件，`lazyCodeLoading: requiredComponents`
  // 的按需注入就失效了。正确做法：谁用谁在自己的 .json 里声明。
  // 反面风险也要堵住：漏声明 = 运行期 `Component is not found in path ...`（用户最初就踩过）。
  {
    const fsx3 = require('fs')
    const pathx3 = require('path')
    const appJson = JSON.parse(read('app.json'))
    ok('S19 app.json 不再全局声明组件（按需注入才生效）',
      !appJson.usingComponents || Object.keys(appJson.usingComponents).length === 0,
      appJson.usingComponents)

    // 收集项目里所有自定义组件的名字（components/<name>/<name>.json 存在）
    const compRoot = pathx3.join(process.cwd(), 'components')
    const compNames = fsx3.existsSync(compRoot)
      ? fsx3.readdirSync(compRoot).filter(function (n) {
        return fsx3.existsSync(pathx3.join(compRoot, n, n + '.json'))
      })
      : []
    const owners = []
    ;(function walk(d) {
      if (!fsx3.existsSync(d)) return
      fsx3.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
        const p = pathx3.join(d, e.name)
        if (/node_modules|\.git/.test(p)) return
        if (e.isDirectory()) walk(p)
        else if (/\.wxml$/.test(e.name)) owners.push(p)
      })
    })(pathx3.join(process.cwd(), 'pages'))
    ;(function walk(d) {
      if (!fsx3.existsSync(d)) return
      fsx3.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
        const p = pathx3.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.wxml$/.test(e.name)) owners.push(p)
      })
    })(compRoot)

    // wxml 片段（如 index.wxml 里 <include src="./child-home.wxml" />）的自定义组件
    // 由**包含它的页面**声明（child-home.wxml 用了 skeleton、声明在 index.json）。
    // 只看片段自己的 json 会漏判，这里顺着 <include> 往上合并沿路页面的 usingComponents。
    const includeParents = {}
    owners.forEach(function (w) {
      let src = ''
      try { src = fsx3.readFileSync(w, 'utf8') } catch (e) { return }
      src = src.replace(/<!--[\s\S]*?-->/g, '')
      const re = /<include\s+src="([^"]+)"/g
      let m
      while ((m = re.exec(src))) {
        const target = pathx3.resolve(pathx3.dirname(w), m[1])
        if (!includeParents[target]) includeParents[target] = []
        includeParents[target].push(w)
      }
    })
    const componentsOf = function (wxmlPath, depth) {
      depth = depth || 0
      let own = {}
      try {
        const jd = JSON.parse(fsx3.readFileSync(wxmlPath.replace(/\.wxml$/, '.json'), 'utf8').replace(/^\uFEFF/, ''))
        own = jd.usingComponents || {}
      } catch (e) { /* 片段没有自己的 json 是正常的 */ }
      if (depth > 6) return own
      const merged = Object.assign({}, own)
      ;(includeParents[pathx3.resolve(wxmlPath)] || []).forEach(function (p) {
        Object.assign(merged, componentsOf(p, depth + 1))
      })
      return merged
    }

    const findUndeclared = function (wxmlPath) {
      const wxml = fsx3.readFileSync(wxmlPath, 'utf8')
      const used = compNames.filter(function (n) {
        return new RegExp('<' + n + '[\\s/>]').test(wxml)
      })
      if (!used.length) return []
      const uc = componentsOf(wxmlPath)
      return used.filter(function (n) { return !uc[n] })
    }
    // 自检：临时造一个"用了但没声明"的合成用例，证明检查有效
    const selfPath = pathx3.join(require('os').tmpdir(), 's19-self-' + Date.now() + '.wxml')
    fsx3.writeFileSync(selfPath, '<view><elder-tabbar /></view>', 'utf8')
    const selfBad = findUndeclared(selfPath)
    fsx3.unlinkSync(selfPath)
    ok('S19 组件声明检查本身有效（自检能抓到未声明的组件）',
      compNames.indexOf('elder-tabbar') === -1 || selfBad.length === 1, { compNames: compNames, selfBad: selfBad })

    const undeclared = []
    owners.forEach(function (w) {
      const bad = findUndeclared(w)
      if (bad.length) undeclared.push(pathx3.relative(process.cwd(), w).replace(/\\/g, '/') + ' 未声明 ' + bad.join('/'))
    })
    ok('S19 用到自定义组件的页面/组件，都必须在自己的 json 里声明（防 Component is not found）',
      undeclared.length === 0, undeclared.slice(0, 6))
  }

  // ---------- S16 菜单行不被挤成竖排 + 邀请码入口显眼且有效期 10 分钟（2026-10-15 用户实测）----------
  // ① 用户截图里「加入家庭」四个字竖着排：`.menu__label{flex:1}` 配长 value 时，
  //    两边 min-width:auto 都缩不下去 → 标签被压成每行一个字。
  //    正确布局：标签 flex:none + nowrap，value flex:1 + min-width:0 + 省略号。
  // ② 用户说"应该做一个生成邀请码"——功能其实早就有（档案页右上角「邀请家人」），
  //    但入口太深没人看见；有效期 10 分钟本来就是这个值（PAIR_TTL_MS），现在把它做成看得见的倒计时。
  {
    const mineWxss = read('pages/mine/mine.wxss')
    const labelBlock = (mineWxss.match(/\.menu__label\s*\{[^}]*\}/) || [])[0] || ''
    const valueBlock = (mineWxss.match(/\.menu__value\s*\{[^}]*\}/) || [])[0] || ''
    ok('S16 菜单标签不会被挤成竖排（flex:none + nowrap；值侧 min-width:0 + 省略号）',
      /flex:\s*none/.test(labelBlock) && /white-space:\s*nowrap/.test(labelBlock) &&
      /flex:\s*1/.test(valueBlock) && /min-width:\s*0/.test(valueBlock) &&
      /text-overflow:\s*ellipsis/.test(valueBlock))
    const profileWxml = read('pages/family/profile.wxml')
    const profileJs = read('pages/family/profile.js')
    const inviteJs = read('pages/mine/invite.js')
    const inviteWxml = read('pages/mine/invite.wxml')
    const joinJs = read('pages/mine/join.js')
    const joinWxml = read('pages/mine/join.wxml')
    const mineJs = read('pages/mine/mine.js')
    const appJsonObj = JSON.parse(read('app.json'))
    ok('S16 档案页有显眼的「邀请家人加入」入口（不只藏在页头小字里）',
      /class="invite-entry"/.test(profileWxml) && /bindtap="onInviteFamily"/.test(profileWxml) &&
      profileWxml.indexOf('邀请家人加入') > -1)
    // 用户要求：生成邀请码与加入家庭各自**独立成页**（页内弹窗看不出是个功能）
    ok('S16 生成邀请码/加入家庭各自独立成页并已注册路由',
      appJsonObj.pages.indexOf('pages/mine/invite') > -1 &&
      appJsonObj.pages.indexOf('pages/mine/join') > -1 &&
      ['js', 'wxml', 'json', 'wxss'].every(function (ext) {
        return require('fs').existsSync(require('path').join(process.cwd(), 'pages/mine/invite.' + ext)) &&
               require('fs').existsSync(require('path').join(process.cwd(), 'pages/mine/join.' + ext))
      }))
    ok('S16 我的页两个入口都跳页面（不再开页内弹窗）',
      /goInvite\(\)[\s\S]{0,200}navigateTo\('\/pages\/mine\/invite'\)/.test(mineJs) &&
      /goJoin\(\)[\s\S]{0,200}navigateTo\('\/pages\/mine\/join'\)/.test(mineJs) &&
      /bindtap="goInvite"/.test(read('pages/mine/mine.wxml')) &&
      /bindtap="goJoin"/.test(read('pages/mine/mine.wxml')) &&
      read('pages/mine/mine.wxml').indexOf('pairOpen') === -1)
    ok('S16 邀请码有效期 10 分钟且做成倒计时（到点提示重新生成）',
      /10 \* 60 \* 1000/.test(read('cloud/handlers.js')) && /10 \* 60 \* 1000/.test(read('mock/index.js')) &&
      /startCountdown/.test(inviteJs) && /stopCountdown/.test(inviteJs) &&
      /expiresIn/.test(inviteJs) &&
      /剩余有效时间/.test(inviteWxml) && /已过期，点「重新生成」/.test(inviteWxml) &&
      // 定时器必须在离页时回收，否则页面销毁后还在跑
      /onUnload\(\)[\s\S]{0,300}stopCountdown\(\)/.test(inviteJs))
    ok('S16 加入家庭页提交走既有 api.pair.join，并在成功后切到该档案',
      /api\.pair\.join\(/.test(joinJs) && /currentElder\.set\(/.test(joinJs) &&
      joinWxml.indexOf('10 分钟内有效') > -1)
  }

  // ---------- 汇总 ----------
  const total = pass + failures.length
  console.log('smoke: ' + pass + '/' + total + ' 断言通过' + (toasts.length ? '（页面 toast ' + toasts.length + ' 次）' : ''))
  if (failures.length) {
    console.log('\n失败明细：')
    failures.forEach(function (item) {
      console.log('  ✗ ' + item)
    })
    process.exitCode = 1
    return
  }
  console.log('smoke: 全部通过')
}

run().catch(function (err) {
  console.log('smoke: 未捕获异常 → ' + (err && err.stack ? err.stack : err))
  process.exitCode = 1
})
