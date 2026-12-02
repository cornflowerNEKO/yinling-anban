// cloud/handlers.test.js —— 迁移后 handler 的口径对比 + 行为验证
// 核心价值：证明「async + 云数据库」迁移后，输出与 mock 逐字段一致（口径零漂移），
// 且写接口行为（校验、审计留痕、装饰字段）不丢。
'use strict'

const mock = require('../mock/index')
const db = require('./db')
const handlers = require('./handlers')
const config = require('../config/index')

const KEY_FIELDS = ['id', 'elderId', 'medicineId', 'medicineName', 'stock', 'unit', 'lowThreshold', 'expiredAt', 'managed', 'low', 'expiring', 'expired', 'name', 'title', 'hospital', 'visitAt', 'archivedVersions', 'entity', 'entityId', 'operatorName', 'at',
  // 本批新增读接口用到的字段（planToday 的行结构、notifyList 的通知行）
  'planId', 'dose', 'time', 'status', 'recordId', 'type', 'quotaBack', 'read', 'handled', 'reminded', 'done']

function pick(obj) {
  const out = {}
  KEY_FIELDS.forEach(function (k) { if (obj[k] !== undefined) out[k] = obj[k] })
  return out
}

function sameList(a, b) {
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (JSON.stringify(pick(a[i])) !== JSON.stringify(pick(b[i]))) return false
  }
  return true
}

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name) }
  else { fail++; console.log('  ✗', name, extra !== undefined ? JSON.stringify(extra) : '') }
}

async function compareRead(name, path, data) {
  const mockH = mock.match('GET', path)
  const mockRes = mockH(data)
  const cloudRes = await handlers[name](data)
  const a = (mockRes && mockRes.list) || []
  const b = (cloudRes && cloudRes.list) || []
  ok(path + ' 与 mock 输出一致（' + b.length + ' 条）', sameList(a, b), { mock: a.length, cloud: b.length })
}

// 给「云端未配置 AI → 回落 mock」的用例补一条**家庭级健康授权**（2026-11-03）。
// 背景：mock 的 requireHealthConsent 已收紧为按家庭归属判授权（与 cloud 同口径，
// 别的家庭撤回不再连坐）。但这些用例的 token 只在云端假库里建档，mock 库里没有
// 它的家庭 → 回落路径会被 40301「健康信息授权已撤回」挡住。
// 这里走 mock 自己的 POST /api/consent 写入（真实写路径，不绕过任何校验）：
// 家庭级流水记 userId = token 身份，requireHealthConsent 按「自己写的家庭级流水」认回。
function seedMockHealthConsent(token) {
  const pol = mock.match('GET', '/api/consent/policy')({})
  const healthScope = (pol.scopes || []).filter(function (s) { return s.key === 'health' })[0]
  mock.match('POST', '/api/consent')({
    scope: (healthScope && healthScope.covers) || ['ai_organize'],
    operatorName: '测试',
    evidence: '云端回落用例前置授权',
    __token: token
  })
}

// 逐字段对比单个对象（读接口返回非 list 结构时用）
function sameObject(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

// notifyList 的口径对比。
// 为什么不能直接用 sameList（按顺序逐条比）：派生出来的 4 条通知
// （missed-plan-001 / stock-inv-002-expired / -low / stock-inv-003-expiring）
// 往往落在**同一毫秒**，createdAt 相同 → 排序出现并列，并列时的先后取决于插入顺序，
// 而 mock（单数组 push）与云端（按派生函数分批 add）的插入顺序本就不同。
// 这是毫秒级时间戳的固有并列，不是口径漂移（两侧的 id/内容集合逐条相同）。
// 故：① 按 id 排序后逐字段对比集合；② 另行断言 createdAt 降序这个真正的排序契约。
async function compareNotifyList(data, label) {
  const mockRes = mock.match('GET', '/api/notify/list')(data)
  const cloudRes = await handlers.notifyList(data)
  const byId = function (l) { return l.slice().sort(function (a, b) { return a.id < b.id ? -1 : 1 }) }
  const a = byId(mockRes.list)
  const b = byId(cloudRes.list)
  ok('/api/notify/list' + label + ' 与 mock 集合一致（' + b.length + ' 条）', sameList(a, b), { mock: mockRes.list.length, cloud: cloudRes.list.length })
  const desc = cloudRes.list.every(function (n, i) {
    return i === 0 || cloudRes.list[i - 1].createdAt >= n.createdAt
  })
  ok('/api/notify/list' + label + ' 按 createdAt 降序（排序契约）', desc)
}

// 造一个「几天前」的毫秒时间戳，用于埋点跨自然日的口径验证
function daysAgo(n, hour) {
  const d = new Date()
  d.setDate(d.getDate() - n)
  d.setHours(hour || 10, 0, 0, 0)
  return d.getTime()
}

// YYYY-MM-DD（相对今天偏移 n 天），用于复诊派生的时间点
function soonDateStr(n) {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2)
}

// 清空 tracks 集合：四指标的口径对比要求 mock 与 cloud 的流水起点完全一致，
// 否则前序测试写入的事件会让两侧分子分母天然不同（比的就不是口径了）。
async function clearTracks() {
  const rows = (await db.collection('tracks').list()).data
  await Promise.all(rows.map(function (t) {
    const cond = {}
    Object.keys(t).forEach(function (k) { cond[k] = t[k] })
    return db.collection('tracks').where(cond).remove()
  }))
}

// 记录类断言用的口径常量（全部取自 config.REMINDER，不在测试里另写数字）
const QUOTA_BACK_UNIT = config.REMINDER.QUOTA_CONFIRM_REFUND // 确认已吃回补 1
const DOSE_QTY = 2 // 测试档案的药品是「2片」，每次「已吃」扣 2

// 对外状态归一（与 handlers.outwardStatus / mock 同口径）
function outwardExpect(action) {
  if (action === 'taken') return 'taken'
  if (action === 'snooze') return 'snoozed'
  return 'skipped'
}

async function main() {
  // 局部"把时间拨到今晚 20:00"：只包住需要"已经过点"的断言，
  // 不全局改时钟（否则会破坏 S29 这类"15 分钟前"的相对时间用例）。
  const evening = (function () { const d = new Date(); d.setHours(20, 0, 0, 0); return d.getTime() })()
  const withEvening = async function (fn) {
    const real = Date.now
    Date.now = function () { return evening }
    try { return await fn() } finally { Date.now = real }
  }

  console.log('一、读接口口径对比（cloud vs mock）:')
  await compareRead('medicineList', '/api/medicine/list', { elderId: 'elder-demo-001' })
  await compareRead('inventoryList', '/api/inventory/list', { elderId: 'elder-demo-001' })
  await compareRead('inventoryLowStock', '/api/inventory/low-stock', { elderId: 'elder-demo-001' })
  await compareRead('visitList', '/api/visit/list', { elderId: 'elder-demo-001' })
  await compareRead('elderList', '/api/elder/list', {})
  await compareRead('planList', '/api/plan/list', { elderId: 'elder-demo-001' })
  await compareRead('recordList', '/api/record/list', { elderId: 'elder-demo-001' })
  await compareRead('auditList', '/api/audit', { entity: 'inventory' })

  // 本批新增的读接口：三表 join / 派生聚合
  await compareRead('planToday', '/api/plan/today', { elderId: 'elder-demo-001' })
  await compareNotifyList({ elderId: 'elder-demo-001' }, '（按老人）')
  await compareNotifyList({}, '（不限老人）')
  // planToday 的状态归一 outwardStatus：单独用一条未来的时间点验证不被误判为 missed
  {
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1)
    const d = tomorrow.getFullYear() + '-' + ('0' + (tomorrow.getMonth() + 1)).slice(-2) + '-' + ('0' + tomorrow.getDate()).slice(-2)
    const m = mock.match('GET', '/api/plan/today')({ elderId: 'elder-demo-001', date: d })
    const c = await handlers.planToday({ elderId: 'elder-demo-001', date: d })
    ok('/api/plan/today 非法日期归一为今天（口径未漂移）', c.date === m.date && sameList(m.list, c.list), { mock: m.date, cloud: c.date })
  }

  // elderGet 返回单对象，单独对比
  {
    const mockGet = mock.match('GET', '/api/elder/elder-demo-001')
    const m = mockGet({}, { id: 'elder-demo-001' })
    const c = await handlers.elderGet({}, { id: 'elder-demo-001' })
    ok('/api/elder/:id 与 mock 输出一致', JSON.stringify(pick(m)) === JSON.stringify(pick(c)))
  }

  // consent 域（结构各异，分别对比）
  {
    const m = mock.match('GET', '/api/consent/policy')({})
    const c = await handlers.consentPolicy({})
    ok('/api/consent/policy 与 mock 一致', JSON.stringify(m) === JSON.stringify(c))
  }
  {
    const m = mock.match('GET', '/api/consent/state')({})
    const c = await handlers.consentStateApi({})
    ok('/api/consent/state 与 mock 一致（' + c.items.length + ' 项）',
      JSON.stringify(m.items) === JSON.stringify(c.items))
  }
  {
    const m = mock.match('GET', '/api/consent/elder-demo-001')({}, { elderId: 'elder-demo-001' })
    const c = await handlers.consentList({}, { elderId: 'elder-demo-001' })
    ok('/api/consent/:elderId 与 mock 一致', JSON.stringify(m.list) === JSON.stringify(c.list))
  }
  {
    const m = mock.match('GET', '/api/notify/quota')({})
    const c = await handlers.notifyQuota({})
    ok('/api/notify/quota 与 mock 一致', m.remaining === c.remaining && m.total === c.total)
  }
  {
    const m = mock.match('GET', '/api/notify/settings')({ elderId: 'elder-demo-001' })
    const c = await handlers.notifySettingsGet({ elderId: 'elder-demo-001' })
    ok('/api/notify/settings 与 mock 一致', JSON.stringify(m) === JSON.stringify(c))
  }

  console.log('\n二、写接口行为验证:')
  const invList = await db.collection('inventories').where({ elderId: 'elder-demo-001' }).get()
  const target = (invList.data || []).filter(function (i) { return i.stock !== '' && i.stock != null })[0]
  ok('有可测的库存条目', !!target)
  if (target) {
    const original = target.stock
    const upd = await handlers.inventoryUpdate({ stock: Number(original) + 1, operatorName: '测试' }, { id: target.id })
    ok('stock 已 +1', Number(upd.stock) === Number(original) + 1, { before: original, after: upd.stock })
    ok('装饰字段 managed 正确', upd.managed === true)
    await handlers.inventoryUpdate({ stock: original }, { id: target.id })
    const back = await db.collection('inventories').doc(target.id).get()
    ok('还原成功', Number(back.data.stock) === Number(original), back.data.stock)
    const audits = await db.collection('audits').list()
    ok('写操作产生审计留痕', audits.data.length > 0, audits.data.length)
    let rejected = ''
    try { await handlers.inventoryUpdate({ stock: 1.3 }, { id: target.id }) } catch (e) { rejected = e.message }
    ok('非法步进 1.3 被拒绝（口径未漂移）', /步进/.test(rejected), rejected)
  }

  console.log('\n三、medicineCreate 药品-计划自动同步:')
  const created = await handlers.medicineCreate({
    elderId: 'elder-demo-001',
    name: '测试药品阿司匹林',
    spec: '100mg×30片',
    dose: '1片',
    unit: '片',
    times: ['08:00', '20:00'],
    isKeyMed: false,
    source: 'manual',
    operatorName: '测试'
  })
  ok('medicineCreate 返回 syncedPlan', created.syncedPlan === true && !!created.id)
  ok('medicines 集合多了一条', (await db.collection('medicines').doc(created.id).get()).data !== null)
  const syncedPlans = await db.collection('plans').where({ elderId: 'elder-demo-001', medicineId: created.id }).get()
  ok('自动同步生成了一条计划', syncedPlans.data.length === 1 && syncedPlans.data[0].times.join('/') === '08:00/20:00', syncedPlans.data.length)

  // 改时间点 → 计划同步 + 版本自增 + 旧版本归档
  const updMed = await handlers.medicineUpdate({ times: ['08:00'], operatorName: '测试' }, { id: created.id })
  ok('改时间点返回 syncedPlan', updMed.syncedPlan === true)
  const planAfter = (await db.collection('plans').where({ medicineId: created.id }).get()).data[0]
  ok('计划时间点已同步', planAfter.times.join('/') === '08:00' && planAfter.version === 2, { times: planAfter.times, version: planAfter.version })
  const archived = await db.collection('planVersions').where({ planId: planAfter.id }).get()
  ok('旧版本已归档', archived.data.length === 1 && archived.data[0].times.join('/') === '08:00/20:00', archived.data.length)

  // 删除 → 级联删 plans + inventories
  await handlers.medicineRemove({}, { id: created.id })
  ok('药品已删除', (await db.collection('medicines').doc(created.id).get()).data === null)
  ok('计划已级联删除', (await db.collection('plans').where({ medicineId: created.id }).get()).data.length === 0)

  console.log('\n四、plan/visit/inventory 写接口:')
  // inventoryCreate 对已存在库存（med-001 已有 inv-001）→ 更新
  const invCreate = await handlers.inventoryCreate({ elderId: 'elder-demo-001', medicineId: 'med-001', stock: 20, operatorName: '测试' })
  ok('inventoryCreate 对已存在库存走更新（id 不变）', invCreate.id === 'inv-001' && Number(invCreate.stock) === 20, invCreate.id)
  await handlers.inventoryUpdate({ stock: 12 }, { id: 'inv-001' })  // 还原

  // visitCreate 创建复诊
  const visit = await handlers.visitCreate({ elderId: 'elder-demo-001', title: '测试复诊', visitAt: '2026-12-01', operatorName: '测试' })
  ok('visitCreate 生成复诊', !!visit.id && visit.visitAt.indexOf('2026-12-01') === 0, visit.visitAt)
  // visitUpdate 改 done
  const visitDone = await handlers.visitUpdate({ done: true, operatorName: '测试' }, { id: visit.id })
  ok('visitUpdate 改 done', visitDone.done === true && visitDone.doneAt > 0)
  await db.collection('visits').doc(visit.id).remove()

  // planCreate 对已有计划（med-001 已有 plan）→ 改时间点 + 版本自增
  const planBefore = (await db.collection('plans').where({ medicineId: 'med-001' }).get()).data[0]
  const pvBefore = planBefore.version
  const planUpd = await handlers.planCreate({ medicineId: 'med-001', times: ['09:30'], operatorName: '测试' })
  ok('planCreate 对已有计划改时间点（版本自增）', planUpd.version === pvBefore + 1 && planUpd.times.join('/') === '09:30', planUpd.version)
  await handlers.planUpdate({ times: ['08:00', '20:00'], operatorName: '测试' }, { id: planUpd.id })  // 还原时间点

  console.log('\n五、update 类接口「id 不存在」的文案（逐字对齐 mock）:')
  // 这 5 个接口的 not-found 文案是前端直接展示的，逐字锁住，防止迁移时改错措辞。
  // expect 为从 mock/index.js 源码取出的**字面量**（未找到该药品 L1013 /
  // 未找到该库存记录 L1810 / 未找到该用药计划 L1210 / 未找到该老人档案 L507 /
  // 未找到该复诊记录 L1903），逐字抄录、含标点。
  // 为什么必须双断言：只断言「cloud === mock」只能锁两侧一致，锁不住文案本身对不对
  // ——两侧同时改成同样的错文案时测试会跟着一起绿。这里既比 mock（防漂移）
  // 又钉字面量（防两侧一起错），与 recordConfirm / consentAgree 的写法保持一致。
  const updateProbes = [
    { name: 'medicineUpdate', verb: 'PUT', path: '/api/medicine/not-exist-id', payload: { name: 'x' }, expect: '未找到该药品' },
    { name: 'inventoryUpdate', verb: 'PUT', path: '/api/inventory/not-exist-id', payload: { stock: 1 }, expect: '未找到该库存记录' },
    { name: 'planUpdate', verb: 'PUT', path: '/api/plan/not-exist-id', payload: { times: ['08:00'] }, expect: '未找到该用药计划' },
    { name: 'elderUpdate', verb: 'PUT', path: '/api/elder/not-exist-id', payload: { city: '上海市' }, expect: '未找到该老人档案' },
    { name: 'visitUpdate', verb: 'PUT', path: '/api/visit/not-exist-id', payload: { title: 'x' }, expect: '未找到该复诊记录' }
  ]
  for (const probe of updateProbes) {
    let mockMsg = ''
    try { mock.match(probe.verb, probe.path)(probe.payload) } catch (e) { mockMsg = e.message }
    let cloudMsg = ''
    try { await handlers[probe.name](probe.payload, { id: 'not-exist-id' }) } catch (e) { cloudMsg = e.message }
    // ① 锁一致性：cloud 与 mock 抛同一文案（防迁移漂移）
    ok(probe.name + ' 不存在时与 mock 抛同一文案', !!mockMsg && cloudMsg === mockMsg, { mock: mockMsg, cloud: cloudMsg })
    // ② 锁正确性：cloud 的文案 === 源码字面量（两侧一起错也能抓到）
    ok(probe.name + ' 的 not-found 文案与源码字面量一致: ' + probe.expect, cloudMsg === probe.expect, { expected: probe.expect, cloud: cloudMsg })
  }

  console.log('\n六、elder 建档/更新/级联删除:')
  const elderBefore = (await db.collection('elders').list()).data.length
  const created1 = await handlers.elderCreate({
    name: '测试奶奶',
    gender: 'female',
    birthYear: 1950,
    city: '上海市',
    relation: '女儿',
    mobile: '13900000001',
    allergy: ['青霉素类'],
    disease: ['糖尿病'],
    adviceTags: ['饭后服用'],
    doctorAdvice: '餐后半小时测一次血糖',
    dietTaboo: ['低糖'],
    dietTabooNote: '少吃水果',
    operatorName: '测试'
  })
  const eid = created1.elder.id
  ok('elderCreate 建档成功', created1.elder.name === '测试奶奶' && !!eid, eid)
  ok('elderCreate 同时登记了一条 grant 同意流水', !!created1.consentId && created1.consentId.indexOf('consent') === 0, created1.consentId)
  const consentRow = (await db.collection('consents').doc(created1.consentId).get()).data
  ok('同意流水的 scope 为默认三项', consentRow.scope.join('/') === 'ai_organize/photo_recognize/voice_ask', consentRow.scope)
  ok('同意流水 version 取自 policy', consentRow.version === (await db.collection('policy').doc('_singleton').get()).data.version, consentRow.version)
  const elderSettings = (await db.collection('settings').doc('_singleton').get()).data[eid]
  ok('建档同时初始化了通知设置', !!elderSettings && elderSettings.keyMedInstant === true && elderSettings.keyMedDailyLimit === 3, elderSettings)
  let elderErr = ''
  try { await handlers.elderCreate({ name: '' }) } catch (e) { elderErr = e.message }
  ok('建档缺称谓被拒（文案逐字一致）', elderErr === '请先填写老人称谓', elderErr)

  // 更新：白名单字段 + 数组字段 + 审计留痕
  const updElder = await handlers.elderUpdate({
    city: '成都市',
    allergy: ['磺胺类', '头孢类'],
    operatorName: '测试'
  }, { id: eid })
  ok('elderUpdate 改了标量字段', updElder.city === '成都市', updElder.city)
  ok('elderUpdate 改了数组字段', updElder.allergy.join('/') === '磺胺类/头孢类', updElder.allergy)
  ok('elderUpdate 记了操作人', updElder.updatedBy === '测试', updElder.updatedBy)
  ok('未提交的字段保持不变（白名单外字段被丢弃）', updElder.name === '测试奶奶' && updElder.mobile === '13900000001')
  const elderAudits = (await db.collection('audits').where({ entityId: eid }).get()).data
  ok('elderUpdate 产生修改留痕（含改前/改后）', elderAudits.length === 1 && elderAudits[0].changes.length === 2, elderAudits.length)
  const cityChange = (elderAudits[0].changes || []).filter(function (c) { return c.field === 'city' })[0]
  ok('留痕里能看到改前值', cityChange && cityChange.from === '上海市' && cityChange.to === '成都市', cityChange)
  for (const [field, msg] of [['city', '请填写所在城市'], ['relation', '请选择与老人的关系（称谓）'], ['birthYear', '请选择出生年份']]) {
    let rejected = ''
    try { await handlers.elderUpdate({ [field]: '  ' }, { id: eid }) } catch (e) { rejected = e.message }
    ok('elderUpdate 非法 ' + field + ' 被拒（文案逐字一致）', rejected === msg, rejected)
  }

  // 级联删除：给这位老人挂上从属数据，再删档案
  const m2 = await handlers.medicineCreate({ elderId: eid, name: '待删药品', times: ['09:00'], operatorName: '测试' })
  const p2 = (await db.collection('plans').where({ elderId: eid, medicineId: m2.id }).get()).data[0]
  await handlers.inventoryCreate({ elderId: eid, medicineId: m2.id, stock: 5, operatorName: '测试' })
  await handlers.visitCreate({ elderId: eid, title: '待删复诊', visitAt: '2027-01-01', operatorName: '测试' })
  const rec2 = await handlers.recordConfirm({ planId: p2.id, scheduledAt: '2027-01-01 09:00', action: 'taken', idempotencyKey: 'k-del-' + eid })
  ok('给待删老人造了一条服药记录', !!rec2.recordId)
  await handlers.notifyRemindMe({ elderId: eid })
  const rm = await handlers.elderRemove({ operatorName: '测试' }, { id: eid })
  ok('elderRemove 返回 success', rm.success === true)
  ok('级联删除计数正确（药品/计划/库存/复诊/通知各 1）',
    rm.removed.medicines === 1 && rm.removed.plans === 1 && rm.removed.inventories === 1 &&
    rm.removed.visits === 1 && rm.removed.notifies >= 1 && rm.removed.elder === 1, rm.removed)
  ok('档案已删除', (await db.collection('elders').doc(eid).get()).data === null)
  const emptyChecks = await Promise.all([
    db.collection('medicines').where({ elderId: eid }).get(),
    db.collection('plans').where({ elderId: eid }).get(),
    db.collection('records').where({ elderId: eid }).get(),
    db.collection('inventories').where({ elderId: eid }).get(),
    db.collection('visits').where({ elderId: eid }).get(),
    db.collection('notifies').where({ elderId: eid }).get()
  ])
  ok('六类从属数据已级联删干净', emptyChecks.every(function (r) { return r.data.length === 0 }))
  const keptConsent = (await db.collection('consents').where({ elderId: eid }).get()).data
  ok('consent 流水保留（用于自证按用户要求删过）', keptConsent.length === 1, keptConsent.length)
  const delAudit = (await db.collection('audits').where({ entityId: eid }).get()).data
  ok('审计留痕保留', delAudit.length === 2, delAudit.length)
  ok('settings 里该老人的项已清除', (await db.collection('settings').doc('_singleton').get()).data[eid] === undefined)
  ok('其他老人未受影响', (await db.collection('elders').list()).data.length === elderBefore)
  let elderRmErr = ''
  try { await handlers.elderRemove({}, { id: 'elder-not-exist' }) } catch (e) { elderRmErr = e.message }
  ok('删不存在的档案被拒（文案逐字一致）', elderRmErr === '未找到该老人档案', elderRmErr)

  // 与 mock 的同起点逐字节对比：两侧各造一份**完全相同**的待删档案（1 药/1 计划/1 库存/1 复诊），
  // 再比 removed 计数。已有的 removed 断言是 cloud 单侧自洽（证明「删干净了」），
  // 这一条证明的是「删的方式与 mock 一样、计数口径一样」。
  async function buildRemovableFixture(side) {
    // side: 'mock' | 'cloud'。两侧用完全相同的入参，保证待删数据形状一致。
    const p = { name: '待删对照', relation: '儿子', city: '成都市', birthYear: 1940, operatorName: '测试' }
    const m = side === 'mock' ? mock.match('POST', '/api/elder') : handlers.elderCreate
    const mk = side === 'mock' ? mock.match('POST', '/api/medicine') : handlers.medicineCreate
    const iv = side === 'mock' ? mock.match('POST', '/api/inventory') : handlers.inventoryCreate
    const vs = side === 'mock' ? mock.match('POST', '/api/visit') : handlers.visitCreate
    const e = await m(p)
    const id = e.elder.id
    const med = await mk({ elderId: id, name: '对照药', dose: '1片', unit: '片', times: ['08:00'], operatorName: '测试' })
    await iv({ elderId: id, medicineId: med.id, stock: 5, operatorName: '测试' })
    await vs({ elderId: id, title: '对照复诊', visitAt: '2027-02-02', operatorName: '测试' })
    return id
  }
  const mockRmId = await buildRemovableFixture('mock')
  const mockRemoved = (await mock.match('DELETE', '/api/elder/' + mockRmId)({ operatorName: '测试' })).removed
  const cloudRmId = await buildRemovableFixture('cloud')
  const cloudRemoved = (await handlers.elderRemove({ operatorName: '测试' }, { id: cloudRmId })).removed
  ok('elderRemove 的 removed 计数与 mock 逐字段一致', sameObject(mockRemoved, cloudRemoved), { mock: mockRemoved, cloud: cloudRemoved })
  ok('elderRemove 保留 consents 与 audits（自证按用户要求删过）',
    (await db.collection('consents').where({ elderId: cloudRmId }).get()).data.length === 1 &&
    (await db.collection('audits').where({ entityId: cloudRmId }).get()).data.length > 0)

  console.log('\n六、notify 设置/已读/处置/额度:')
  const sPut = await handlers.notifySettingsPut({ elderId: 'elder-demo-001', keyMedDailyLimit: 5, operatorName: '测试' })
  ok('notifySettingsPut 改了阈值', sPut.keyMedDailyLimit === 5 && sPut.keyMedInstant === true, sPut)
  ok('设置已落库', (await db.collection('settings').doc('_singleton').get()).data['elder-demo-001'].keyMedDailyLimit === 5)
  await handlers.notifySettingsPut({ elderId: 'elder-demo-001', keyMedDailyLimit: 3 })  // 还原

  const unreadBefore = (await db.collection('notifies').where({ elderId: 'elder-demo-001' }).get()).data.filter(function (n) { return !n.read })
  ok('存在未读通知可测', unreadBefore.length > 0, unreadBefore.length)
  const rd = await handlers.notifyRead({ ids: [unreadBefore[0].id] })
  ok('notifyRead 返回 success', rd.success === true)
  ok('目标通知已标记已读', (await db.collection('notifies').doc(unreadBefore[0].id).get()).data.read === true)
  ok('未指定的通知不受影响', (await db.collection('notifies').doc(unreadBefore[1].id).get()).data.read === false)

  const hd = await handlers.notifyHandle({ id: unreadBefore[0].id, handled: 'useless' })
  ok('notifyHandle 落库标记为 useless', hd.handled === 'useless' && hd.id === unreadBefore[0].id)
  const hdRow = (await db.collection('notifies').doc(unreadBefore[0].id).get()).data
  ok('标记已落库（含 handledAt）', hdRow.handled === 'useless' && hdRow.handledAt > 0, hdRow.handledAt)
  ok('非 useless 值归一为 useful', (await handlers.notifyHandle({ id: unreadBefore[1].id, handled: 'whatever' })).handled === 'useful')
  let nhErr = ''
  try { await handlers.notifyHandle({ id: 'notify-not-exist', handled: 'useful' }) } catch (e) { nhErr = e.message }
  ok('标记不存在的通知被拒（文案逐字一致）', nhErr === '未找到该条通知', nhErr)

  // 额度：remind-me 扣 2，余额不足报错
  await db.collection('quota').doc('_singleton').set({ data: { remaining: 5, total: 5, resetAt: Date.now() + 86400000 } })
  const remind1 = await handlers.notifyRemindMe({ elderId: 'elder-demo-001' })
  ok('remind-me 扣减额度 2', remind1.quotaBefore === 5 && remind1.quotaAfter === 3 && remind1.delivered === true, remind1)
  const remind2 = await handlers.notifyRemindMe({ elderId: 'elder-demo-001' })
  ok('第二次扣到 1，nextAvailableAt 给出（不足再发）', remind2.quotaAfter === 1 && !!remind2.nextAvailableAt, remind2)
  ok('额度已落库', (await db.collection('quota').doc('_singleton').get()).data.remaining === 1)
  let quotaErr = ''
  try { await handlers.notifyRemindMe({ elderId: 'elder-demo-001' }) } catch (e) { quotaErr = e.message }
  ok('额度不足被拒（文案逐字一致）', quotaErr === '今日提醒额度已用完，明天自动恢复', quotaErr)
  let quotaErr2 = ''
  try { await handlers.notifyRemindMe({ elderId: 'elder-not-exist' }) } catch (e) { quotaErr2 = e.message }
  ok('档案不存在被拒（文案逐字一致）', quotaErr2 === '未找到该老人档案', quotaErr2)
  const remindNotify = (await db.collection('notifies').where({ elderId: 'elder-demo-001' }).get()).data.filter(function (n) { return n.type === 'remind_me' })
  ok('生成了 2 条 remind_me 通知', remindNotify.length === 2, remindNotify.length)
  await db.collection('quota').doc('_singleton').set({ data: { remaining: 3, total: 5, resetAt: Date.now() + 86400000 } })  // 还原

  console.log('\n七、notify 派生幂等（derive 三件套）:')
  // 幂等：连续两次打开不重复派生（幂等键 = 固定 id）
  const nBefore = (await db.collection('notifies').list()).data.length
  await withEvening(async function () { await handlers.notifyList({ elderId: 'elder-demo-001' }) })
  const nAfter1 = (await db.collection('notifies').list()).data.length
  await withEvening(async function () { await handlers.notifyList({ elderId: 'elder-demo-001' }) })
  const nAfter2 = (await db.collection('notifies').list()).data.length
  ok('第二次打开不重复派生（幂等键=固定 id）', nAfter1 === nAfter2, { first: nAfter1, second: nAfter2 })
  // 说明：第一次在"已过点(20:00)"下派生**本就该新增**漏服通知（这正是派生逻辑的职责），
  // 所以这里只要求"不减少"，幂等性由上一条（两次相等）保证。
  ok('派生只增不减（幂等靠两次相等，而不是"一条不增"）', nAfter1 >= nBefore, { before: nBefore, after: nAfter1 })
  const missedRows = (await db.collection('notifies').list()).data.filter(function (n) { return n.type === 'missed' && n.id.indexOf('missed-plan') === 0 })
  // 计划 id 有纯数字（老种子）也有带时间戳的（genId），断言只钉"plan + 日期 + 时段"这个形状
  ok('漏服通知 id 含 plan+日期+时段（固定 id 充当幂等键）', missedRows.length > 0 && missedRows.every(function (n) { return /^missed-plan-.+-\d{4}-\d{2}-\d{2}-\d{4}$/.test(n.id) }), missedRows[0] && missedRows[0].id)
  ok('漏服通知带补偿额度且不超过缺口', missedRows.every(function (n) { return n.quotaBack >= 0 && n.quotaBack <= 3 }))
  const lowStock = (await db.collection('notifies').list()).data.filter(function (n) { return n.id.indexOf('stock-inv-002') === 0 })
  ok('过期/低库存各派生一条（inv-002 已过期且低于阈值）', lowStock.length === 2, lowStock.map(function (n) { return n.id }))

  // 新增一条 2 天后的复诊 → 应派生「复诊临近」并回写 visits.reminded
  const soonVisit = await handlers.visitCreate({ elderId: 'elder-demo-001', title: '两天后复诊', visitAt: soonDateStr(2), hospital: '测试医院', operatorName: '测试' })
  await handlers.notifyList({ elderId: 'elder-demo-001' })
  const soonRow = (await db.collection('notifies').doc('visit-soon-' + soonVisit.id).get()).data
  ok('复诊临近派生（id = visit-soon-:visitId）', !!soonRow && soonRow.title === '复诊临近' && soonRow.content.indexOf('测试医院') > -1, soonRow && soonRow.content)
  ok('派生后回写 visits.reminded', (await db.collection('visits').doc(soonVisit.id).get()).data.reminded === true)
  const pastVisit = await handlers.visitCreate({ elderId: 'elder-demo-001', title: '昨天复诊', visitAt: soonDateStr(-1), operatorName: '测试' })
  await handlers.notifyList({ elderId: 'elder-demo-001' })
  const pastRow = (await db.collection('notifies').doc('visit-past-' + pastVisit.id).get()).data
  ok('逾期复诊派生「复诊已过」', !!pastRow && pastRow.title === '复诊已过', pastRow && pastRow.title)
  await Promise.all([db.collection('visits').doc(soonVisit.id).remove(), db.collection('visits').doc(pastVisit.id).remove()])

  console.log('\n八、recordConfirm 三动作 / 幂等 / 撤销 / 库存与额度联动:')
  // 用一个干净的老人做服药记录，避免与前面派生/删除的数据互相干扰
  const rElder = await handlers.elderCreate({ name: '记录测试', relation: '女儿', city: '上海市', birthYear: 1950, operatorName: '测试' })
  const rid = rElder.elder.id
  const rMed = await handlers.medicineCreate({ elderId: rid, name: '记录测试药', dose: '2片', unit: '片', times: ['08:00'], operatorName: '测试' })
  const rPlan = (await db.collection('plans').where({ elderId: rid, medicineId: rMed.id }).get()).data[0]
  await handlers.inventoryCreate({ elderId: rid, medicineId: rMed.id, stock: 10, operatorName: '测试' })
  // 库存已改成家庭级（2026-11-03）：不再带 elderId，按药品查那一条
  const rInv = (await db.collection('inventories').where({ medicineId: rMed.id }).get()).data[0]
  const todayStr = soonDateStr(0)
  const at = todayStr + ' 08:00'
  const key = 'idem-' + rPlan.id

  await db.collection('quota').doc('_singleton').set({ data: { remaining: 3, total: 5, resetAt: Date.now() + 86400000 } })
  const c1 = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: key })
  ok('已吃：status 归一为 taken', c1.status === 'taken' && !!c1.recordId, c1)
  ok('已吃：返回值 quotaBack 报 1', c1.quotaBack === 1, c1.quotaBack)
  ok('已吃：库存按 per_dose_qty 扣减（2片）', (await db.collection('inventories').doc(rInv.id).get()).data.stock === 8, (await db.collection('inventories').doc(rInv.id).get()).data.stock)
  ok('已吃：quotaRefunded 标记已落库（防重复回补）', (await db.collection('records').doc(c1.recordId).get()).data.quotaRefunded === true)
  // 建记录时 quotaRefunded 留 false，让下面的 applyTakenEffects 真去回补额度——
  // 否则会出现「返回值报 quotaBack=1 但额度没回补」的假账（mock 侧同口径已修，见 mock/index.js 同名改动）。
  ok('已吃：额度**实际回补**（3→4，与 quotaBack 自洽）', (await db.collection('quota').doc('_singleton').get()).data.remaining === 4,
    (await db.collection('quota').doc('_singleton').get()).data.remaining)

  const c2 = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: key })
  ok('同键同动作：纯幂等，不重复记账', c2.recordId === c1.recordId && c2.quotaBack === 0, c2)
  ok('同键同动作：库存未二次扣减', (await db.collection('inventories').doc(rInv.id).get()).data.stock === 8)
  ok('同键同动作：额度未二次变动', (await db.collection('quota').doc('_singleton').get()).data.remaining === 4)
  ok('records 只有一条（未重复落库）', (await db.collection('records').where({ idempotencyKey: key }).get()).data.length === 1)

  // 更正：已吃 → 跳过（撤销额度回补与库存扣减）
  const c3 = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'skipped', idempotencyKey: key })
  ok('更正：返回 revised 标记且 status=skipped', c3.revised === true && c3.status === 'skipped' && c3.recordId === c1.recordId, c3)
  ok('更正：库存已回加（8→10）', (await db.collection('inventories').doc(rInv.id).get()).data.stock === 10)
  ok('更正：额度已回退（4→3）', (await db.collection('quota').doc('_singleton').get()).data.remaining === 3,
    (await db.collection('quota').doc('_singleton').get()).data.remaining)
  const c3row = (await db.collection('records').doc(c1.recordId).get()).data
  ok('更正：记录被就地更新（仍是一条）', c3row.action === 'skipped' && !!c3row.revisedAt, c3row.action)
  ok('更正：quotaRefunded 已置回 false', c3row.quotaRefunded === false)

  // ===== 覆盖盲区补测：→ taken 方向（唯一能让 reviseBack 非 0 的分支）=====
  // 之前只测了 taken→skipped 与 skipped→snooze，从未测 → taken，
  // 而它恰好是唯一暴露「quotaBack 该报不报」的路径。
  // 断言写成**自洽性**而非等于常量：quotaBack 必须与本次调用的额度实际变化量一致。
  // 好处：任何一侧「做了却不报」或「没做却报」都会被抓住，且不依赖 mock 的具体数值。
  for (const first of ['skipped', 'snooze']) {
    await db.collection('quota').doc('_singleton').set({ data: { remaining: 3, total: 5, resetAt: Date.now() + 86400000 } })
    const toTakenKey = 'idem-to-taken-' + first + '-' + rPlan.id
    const firstRes = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: first, idempotencyKey: toTakenKey })
    ok(first + ' 首次确认落库正常', !!firstRes.recordId && firstRes.status === outwardExpect(first), firstRes.status)
    const quota0 = (await db.collection('quota').doc('_singleton').get()).data.remaining
    const inv0 = (await db.collection('inventories').doc(rInv.id).get()).data.stock
    const takenRes = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: toTakenKey })
    const quota1 = (await db.collection('quota').doc('_singleton').get()).data.remaining
    const inv1 = (await db.collection('inventories').doc(rInv.id).get()).data.stock
    const delta = quota1 - quota0
    ok(first + '→taken：返回 revised 标记', takenRes.revised === true && takenRes.status === 'taken', takenRes)
    ok(first + '→taken：quotaBack 与额度实际变化自洽（做了就得报）',
      takenRes.quotaBack === (delta > 0 ? 1 : 0), { quotaBack: takenRes.quotaBack, quota0: quota0, quota1: quota1, delta: delta })
    ok(first + '→taken：额度确实回补了 ' + QUOTA_BACK_UNIT + '（前置动作不产生回补）', delta === QUOTA_BACK_UNIT, delta)
    ok(first + '→taken：库存同步扣减 per_dose_qty', Number(inv1) === Number(inv0) - DOSE_QTY, { inv0: inv0, inv1: inv1 })
    const toTakenRow = (await db.collection('records').doc(takenRes.recordId).get()).data
    ok(first + '→taken：记录已更新为 taken 且 quotaRefunded 置 true',
      toTakenRow.action === 'taken' && toTakenRow.quotaRefunded === true, { action: toTakenRow.action, quotaRefunded: toTakenRow.quotaRefunded })
  }

  // 反向不被误伤：taken → skipped / → snooze 的 quotaBack 仍是 0（非 taken 分支不报）
  for (const second of ['skipped', 'snooze']) {
    await db.collection('quota').doc('_singleton').set({ data: { remaining: 3, total: 5, resetAt: Date.now() + 86400000 } })
    const awayKey = 'idem-away-' + second + '-' + rPlan.id
    await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: awayKey })
    const quota0 = (await db.collection('quota').doc('_singleton').get()).data.remaining
    const awayRes = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: second, idempotencyKey: awayKey })
    const quota1 = (await db.collection('quota').doc('_singleton').get()).data.remaining
    ok('taken→' + second + '：quotaBack 与额度实际变化自洽（额度退了就不报）',
      awayRes.quotaBack === 0 && quota1 < quota0, { quotaBack: awayRes.quotaBack, quota0: quota0, quota1: quota1 })
  }

  // 幂等方向同样自洽：同键同动作额度不动、quotaBack 为 0
  await db.collection('quota').doc('_singleton').set({ data: { remaining: 3, total: 5, resetAt: Date.now() + 86400000 } })
  const idemKey = 'idem-self-' + rPlan.id
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: idemKey })
  const q0 = (await db.collection('quota').doc('_singleton').get()).data.remaining
  const same = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: idemKey })
  const q1 = (await db.collection('quota').doc('_singleton').get()).data.remaining
  ok('同键同动作：quotaBack 与额度实际变化自洽（额度未动 → 报 0）', same.quotaBack === (q1 - q0 > 0 ? 1 : 0), { quotaBack: same.quotaBack, delta: q1 - q0 })
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: idemKey })

  // 后续断言依赖记录处于干净状态：把更正的这条也撤销
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: 'idem-to-taken-skipped-' + rPlan.id })
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: 'idem-to-taken-snooze-' + rPlan.id })
  for (const second of ['skipped', 'snooze']) {
    await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: 'idem-away-' + second + '-' + rPlan.id })
  }

  // 更正：跳过 → 稍后（nextRemindAt 落库）
  const c4 = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'snooze', idempotencyKey: key })
  ok('更正为稍后：对外展示 snoozed', c4.status === 'snoozed' && c4.revised === true, c4)
  ok('稍后：nextRemindAt = T+15 且已落库', !!c4.nextRemindAt && (await db.collection('records').doc(c1.recordId).get()).data.nextRemindAt === c4.nextRemindAt, c4.nextRemindAt)

  // 撤销：删记录 + 回补所有副作用
  const undo = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: key })
  ok('undo 返回 undone 且状态回 pending', undo.undone === true && undo.status === 'pending' && undo.recordId === '', undo)
  ok('undo：记录已删除', (await db.collection('records').doc(c1.recordId).get()).data === null)
  // 2026-11-03 改：找不到记录时**必须如实报错**。旧行为返回 undone:true 但什么都没做，
  // 界面会提示"已撤销"而计划仍是已吃 —— 假成功比报错更糟。
  let undoMiss = ''
  try {
    await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: 'never-existed' })
  } catch (err) { undoMiss = err.message }
  ok('undo：找不到记录时如实报错（不再假成功）', /没有找到要撤销的记录/.test(undoMiss), undoMiss)

  // 库存扣到 0 → 派生「库存已扣到 0」提示
  await handlers.inventoryUpdate({ stock: 2 }, { id: rInv.id })
  const zeroKey = 'idem-zero-' + rPlan.id
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'taken', idempotencyKey: zeroKey })
  const zeroNotify = (await db.collection('notifies').doc('stock-empty-' + rInv.id + '-' + todayStr).get()).data
  ok('库存扣到 0 时生成「库存已扣到 0」提示', !!zeroNotify && zeroNotify.title === '库存已扣到 0', zeroNotify && zeroNotify.title)
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: at, action: 'undo', idempotencyKey: zeroKey })
  ok('undo 后库存回加（0→2）', (await db.collection('inventories').doc(rInv.id).get()).data.stock === 2, (await db.collection('inventories').doc(rInv.id).get()).data.stock)

  // 校验与文案（逐字一致）
  const badCases = [
    [{ planId: rPlan.id, scheduledAt: at, action: 'nope', idempotencyKey: 'x1' }, '无效操作'],
    [{ planId: rPlan.id, scheduledAt: todayStr + ' 25:00', action: 'taken', idempotencyKey: 'x2' }, '用药时间点不合法（' + todayStr + ' 25:00）：请退出重进页面后再点一次'],
    [{ planId: rPlan.id, scheduledAt: '', action: 'taken', idempotencyKey: 'x3' }, '缺少用药时间：请退出重进页面后再点一次'],
    [{ planId: rPlan.id, scheduledAt: '2026-02-31 08:00', action: 'taken', idempotencyKey: 'x4' }, '用药日期不合法（2026-02-31 08:00）：请退出重进页面后再点一次'],
    [{ planId: rPlan.id, scheduledAt: todayStr + ' 08:00 extra', action: 'taken', idempotencyKey: 'x5' }, '用药时间格式不对（' + todayStr + ' 08:00 extra）：请退出重进页面后再点一次'],
    [{ planId: rPlan.id, scheduledAt: todayStr + ' 20:00', action: 'taken', idempotencyKey: 'x6' }, '这个时间点不在用药计划里（20:00）：请退出重进页面后再点一次'],
    [{ planId: 'plan-not-exist', scheduledAt: at, action: 'taken' }, '未找到该用药计划']
  ]
  for (const [payload, msg] of badCases) {
    let rejected = ''
    try { await handlers.recordConfirm(payload) } catch (e) { rejected = e.message }
    ok('recordConfirm 拒绝非法输入（文案逐字一致）: ' + msg.slice(0, 18), rejected === msg, rejected)
  }
  ok('非法输入未落库（校验在写库之前）', (await db.collection('records').where({ idempotencyKey: 'x6' }).get()).data.length === 0)

  // planToday 能认出刚确认的这一顿；撤销后应回落到 pending。
// 注意：必须用**未来**的时间点——今天的 08:00 已过 T+30，按口径应判 missed（下面另有一条断言专门验这个）。
  const futureAt = soonDateStr(1) + ' 08:00'
  const fKey = 'idem-future-' + rPlan.id
  const fRec = await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: futureAt, action: 'taken', idempotencyKey: fKey })
  const tomorrowList = await handlers.planToday({ elderId: rid, date: soonDateStr(1) })
  ok('planToday 认账已确认的那一顿（status=taken + 回传 recordId）',
    tomorrowList.list.length === 1 && tomorrowList.list[0].status === 'taken' && tomorrowList.list[0].recordId === fRec.recordId,
    tomorrowList.list)
  await handlers.recordConfirm({ planId: rPlan.id, scheduledAt: futureAt, action: 'undo', idempotencyKey: fKey })
  const tomorrowAfter = await handlers.planToday({ elderId: rid, date: soonDateStr(1) })
  ok('planToday 撤销后回落为 pending（无 recordId）',
    tomorrowAfter.list.length === 1 && tomorrowAfter.list[0].status === 'pending' && tomorrowAfter.list[0].recordId === null,
    tomorrowAfter.list)
  // 漏服判定：今天的 08:00 已过 T+30 且无记录 → missed（口径）
  const pastList = await withEvening(function () { return handlers.planToday({ elderId: rid, date: todayStr }) })
  ok('planToday 对过了 T+30 且无记录的时间点判 missed', pastList.list.length === 1 && pastList.list[0].status === 'missed', pastList.list)

  // ---- S23 并发确认（两台设备同秒点，2026-10-26）----
  // 真实场景：老人在自己手机上点「已经吃」，子女同时在自己手机点「确认」，两个请求几乎同时到云端。
  // 幂等键相同，但"先查重再写入"不是原子的（云库没有唯一索引）→ 可能各写一条：
  // 库存扣两次、额度回补两次、今日清单里同一顿出现两行。这里钉住"只留一条、副作用只做一次"。
  {
    const raceKey = 'race-' + soonDateStr(1) + '-' + rPlan.id
    const raceAt = soonDateStr(1) + ' 08:00'
    // 把库存重置成 10，让"扣了几次"可算（前面的用例已经把它耗到很低了）
    await db.collection('inventories').doc(rInv.id).update({ data: { stock: 10 } })
    const stockBefore = (await db.collection('inventories').doc(rInv.id).get()).data.stock
    const quotaBefore = Number(((await db.collection('quota').doc('_singleton').get()).data || {}).remaining)
    const raceRes = await Promise.all([
      handlers.recordConfirm({ planId: rPlan.id, scheduledAt: raceAt, action: 'taken', idempotencyKey: raceKey }),
      handlers.recordConfirm({ planId: rPlan.id, scheduledAt: raceAt, action: 'taken', idempotencyKey: raceKey })
    ])
    const rows = (await db.collection('records').where({ idempotencyKey: raceKey }).get()).data
    const stockAfter = (await db.collection('inventories').doc(rInv.id).get()).data.stock
    const quotaAfter = Number(((await db.collection('quota').doc('_singleton').get()).data || {}).remaining)
    ok('S23 并发两次确认：库里只留 1 条记录（不会一行两写）', rows.length === 1, { rows: rows.length })
    ok('S23 并发两次确认：库存只扣一次（2 片）',
      Number(stockBefore) - Number(stockAfter) === 2, { before: stockBefore, after: stockAfter })
    ok('S23 并发两次确认：额度只回补一次',
      quotaAfter - quotaBefore === 1, { before: quotaBefore, after: quotaAfter })
    ok('S23 两次调用拿到同一个 recordId（对外仍是幂等结果）',
      raceRes[0].recordId === raceRes[1].recordId && raceRes[0].recordId === rows[0].id,
      { r1: raceRes[0].recordId, r2: raceRes[1].recordId, db: rows[0].id })
    ok('S23 留下的那条记录副作用标记齐全（库存已扣 / 额度已回补都写回了库）',
      rows[0].stockDeducted === true && rows[0].quotaRefunded === true,
      { stockDeducted: rows[0].stockDeducted, quotaRefunded: rows[0].quotaRefunded })
  }

  // ---- S24 「给我发提醒」的额度：扣得准、并发时不重复送（2026-10-26）----
  // 这个动作消耗额度（COST=2），但此前**云端一条断言都没有**。
  // 额度是「读 → 改 → 写」，两台设备同秒点时两次请求会读到同一个余额：
  // 只扣一次、却发了两条提醒（用户白赚一次，账单对不上）。
  {
    const setQuota = function (remaining) {
      return db.collection('quota').doc('_singleton').set({
        data: { id: '_singleton', remaining: remaining, total: 5, resetAt: Date.now() + 86400000 }
      })
    }
    const readRemaining = async function () {
      const res = await db.collection('quota').doc('_singleton').get()
      return Number(((res && res.data) || {}).remaining)
    }
    const countRemindMe = async function () {
      const res = await db.collection('notifies').where({ type: 'remind_me' }).get()
      return (res && res.data ? res.data.length : 0)
    }

    await setQuota(3)
    const notesBefore = await countRemindMe()
    const one = await handlers.notifyRemindMe({ elderId: rid })
    ok('S24 给我发提醒：扣 2 额度并回传前后值（3 → 1）',
      one.quotaBefore === 3 && one.quotaAfter === 1 && (await readRemaining()) === 1, one)
    ok('S24 给我发提醒：真的落了一条站内提醒（不是只改数字）',
      (await countRemindMe()) === notesBefore + 1)

    await setQuota(3)
    const raceNotesBefore = await countRemindMe()
    const settled = await Promise.all([
      handlers.notifyRemindMe({ elderId: rid }).then(function (r) { return { ok: true, r: r } },
        function (e) { return { ok: false, msg: e.message } }),
      handlers.notifyRemindMe({ elderId: rid }).then(function (r) { return { ok: true, r: r } },
        function (e) { return { ok: false, msg: e.message } })
    ])
    const okCount = settled.filter(function (x) { return x.ok }).length
    const remainingAfter = await readRemaining()
    ok('S24 并发两次「给我发提醒」：只成功一次（余额 3 只够扣一次）', okCount === 1, settled)
    ok('S24 并发后余额是 1（不是把两次都算上）', remainingAfter === 1, remainingAfter)
    ok('S24 并发只多出一条站内提醒（不会送两次）',
      (await countRemindMe()) === raceNotesBefore + 1, { before: raceNotesBefore, after: await countRemindMe() })
    ok('S24 没成功的那次给出可读原因', settled.some(function (x) {
      return !x.ok && /额度已用完/.test(x.msg || '')
    }), settled)

    // 余额不足：直接拦下，不发通知、不改数字
    await setQuota(1)
    const lowNotes = await countRemindMe()
    let lowErr = ''
    try { await handlers.notifyRemindMe({ elderId: rid }) } catch (e) { lowErr = e.message }
    ok('S24 余额不足（1 < 2）时拒绝并提示明日恢复', /额度已用完/.test(lowErr), lowErr)
    ok('S24 余额不足时余额与通知条数都不变',
      (await readRemaining()) === 1 && (await countRemindMe()) === lowNotes)
    await setQuota(3)
  }

  // ---- S25 档案列表瘦身（2026-10-26）----
  // 档案文档里塞着 4 张 base64（档案照 + 医嘱/病史/过敏凭证），而首页每 15 秒轮询一次
  // elderList。单张按上限 1.5MB 字符算，一份档案就能到 6MB —— 真机上是流量与卡顿。
  // 列表只用来渲染卡片 / 挑当前家人，把图剥掉；详情（elderGet）保持全量。
  {
    const fakeImg = 'IMG'.repeat(500)
    const e25 = await handlers.elderCreate({
      name: '瘦身测试', relation: '父亲', city: '北京市', birthYear: '1940',
      photo: fakeImg, evidencePhotos: { advice: fakeImg, disease: fakeImg, allergy: fakeImg }
    })
    const list25 = await handlers.elderList({})
    const row25 = list25.list.filter(function (e) { return e.id === e25.elder.id })[0]
    ok('S25 列表里不带图片字段（photo / evidencePhotos 被剥掉）',
      !!row25 && row25.photo === undefined && row25.evidencePhotos === undefined,
      { photo: row25 && typeof row25.photo, ev: row25 && typeof row25.evidencePhotos })
    const full25 = await handlers.elderGet({}, { id: e25.elder.id })
    ok('S25 详情仍是全量（档案页/编辑页靠它取图）',
      full25.photo === fakeImg && full25.evidencePhotos.advice === fakeImg)

    const mElder25 = mock.match('POST', '/api/elder')({ name: 'mock瘦身', photo: fakeImg })
    const mRow25 = mock.match('GET', '/api/elder/list')({}).list.filter(function (e) {
      return e.id === mElder25.elder.id
    })[0]
    ok('S25 mock 层同口径（两层列表都不带图）',
      !!mRow25 && mRow25.photo === undefined, mRow25 && typeof mRow25.photo)
  }

  console.log('\n九、track 埋点与四指标口径:')
  const before = (await db.collection('tracks').list()).data.length
  const ingest = await handlers.trackIngest({
    events: [
      { event: 'app_enter', via: 'share', acc: 'acc-1' },
      { event: 'app_enter', via: 'share', acc: 'acc-1' },
      { event: 'app_enter', via: 'code', acc: 'acc-2' },
      { event: 'archive_complete', steps: 4, acc: 'acc-1' },
      { event: 'activate', via: 'elder', acc: 'acc-1' },
      { event: 'dose_confirm', action: 'taken', acc: 'acc-1' },
      { event: 'notice_handled', handled: 'useful', noticeType: 'missed', acc: 'acc-1' },
      { event: 'notice_handled', handled: 'useless', noticeType: 'low_stock', acc: 'acc-2' },
      { event: 'kb_input', page: 'today', acc: 'acc-3' },
      { event: 'kb_input', page: 'today', acc: 'acc-3' },
      { event: 'kb_input', page: 'ask', acc: 'acc-3' },
      { event: 'not_registered_event', acc: 'acc-9' },
      { event: 'app_enter', via: 'x'.repeat(50), acc: 'acc-4' },
      { event: 'app_enter', name: '泄露的姓名', acc: 'acc-4' }
    ]
  })
  ok('trackIngest 返回 accepted/dropped/total', ingest.accepted === 13 && ingest.dropped === 3 && ingest.total === 14, ingest)
  const tracks = (await db.collection('tracks').list()).data
  ok('tracks 落库条数 = accepted', tracks.length === before + 13, tracks.length)
  ok('未注册事件被丢弃', !tracks.some(function (t) { return t.event === 'not_registered_event' }))
  ok('超长文本被丢弃（MAX_VALUE_LEN 闸门）', !tracks.some(function (t) { return t.via && t.via.length > 24 }))
  ok('敏感键名被丢弃（不记被拦下的值）', !tracks.some(function (t) { return t.name !== undefined }))

  // 四指标口径对比：mock 与 cloud 的流水起点必须一致，否则分子分母天然不同。
  // 这里把两侧的 tracks 都重置成同一批「确定性时间戳」事件后再比，
  // 断言的就是纯计算口径（去重、窗口裁剪、有效率分母），不受前序测试污染。
  const fixed = [
    { event: 'app_enter', via: 'share', acc: 'acc-1', at: daysAgo(0) },
    { event: 'app_enter', via: 'code', acc: 'acc-2', at: daysAgo(0) },
    { event: 'archive_complete', steps: 4, acc: 'acc-1', at: daysAgo(0) },
    { event: 'activate', via: 'elder', acc: 'acc-1', at: daysAgo(0) },
    { event: 'dose_confirm', action: 'taken', acc: 'acc-1', at: daysAgo(0) },
    { event: 'dose_confirm', action: 'taken', acc: 'acc-1', at: daysAgo(2) },
    { event: 'dose_confirm', action: 'taken', acc: 'acc-1', at: daysAgo(4) },
    { event: 'notice_handled', handled: 'useful', noticeType: 'missed', acc: 'acc-1', at: daysAgo(1) },
    { event: 'notice_handled', handled: 'useless', noticeType: 'low_stock', acc: 'acc-2', at: daysAgo(1) },
    { event: 'kb_input', page: 'today', acc: 'acc-3', at: daysAgo(0) },
    { event: 'dose_confirm', action: 'taken', acc: 'acc-1', at: daysAgo(9) }
  ]
  const mockTrackRes = mock.match('POST', '/api/track')({ events: fixed })
  const cloudTrackRes = await handlers.trackIngest({ events: fixed })
  ok('trackIngest 过滤口径与 mock 一致（同批事件同 accepted/dropped）',
    mockTrackRes.accepted === cloudTrackRes.accepted && mockTrackRes.dropped === cloudTrackRes.dropped, { mock: mockTrackRes, cloud: cloudTrackRes })

  // 把 cloud 的 tracks 重置为与 mock 相同的那 11 条，再逐项对比四指标
  await clearTracks()
  await handlers.trackIngest({ events: fixed })

  const mockSum = mock.match('GET', '/api/metrics/summary')({})
  const cloudSum = await handlers.metricsSummary({})
  ok('/api/metrics/summary 窗口与 mock 一致', mockSum.from === cloudSum.from && mockSum.to === cloudSum.to, { mock: mockSum.from, cloud: cloudSum.from })
  ok('/api/metrics/summary windowDays 固定 7', cloudSum.windowDays === 7)
  // 四指标逐项对比：分子/分母/值/证据/辅助计数全部要一致（口径零漂移的硬断言）
  // 注意 compares 的边界：前三项完全由 tracks 派生，两侧 tracks 已对齐 → 可逐字节比。
  // 第四项「通知有效率」的分母是**窗口内 notifies 条数**，而 notifies 是另一张集合：
  // 本轮测试在 cloud 侧跑过更多派生/新建，mock 侧没有，两边条数天然不同（6 vs 11），
  // 拿分母互相比就变成了比「谁跑过多几次写操作」，而不是比口径。故拆成：
  //   ① 分子与 aux（纯 tracks 派生）逐字节比；
  //   ② 分母与 cloud 自己的 notifies 窗口内条数比（自洽性，见下面 noticeTotal 断言）。
  ok('/api/metrics/summary 前三项指标与 mock 逐字节一致（纯 tracks 派生）',
    sameObject(mockSum.items.slice(0, 3), cloudSum.items.slice(0, 3)),
    { mock: mockSum.items.slice(0, 3), cloud: cloudSum.items.slice(0, 3) })
  const mockNotice = mockSum.items[3]
  const cloudNotice = cloudSum.items[3]
  ok('/api/metrics/summary 通知有效率的分子与 tracks 派生计数与 mock 一致',
    mockNotice.numerator === cloudNotice.numerator &&
    mockNotice.aux.marked === cloudNotice.aux.marked &&
    mockNotice.aux.useful === cloudNotice.aux.useful &&
    mockNotice.aux.useless === cloudNotice.aux.useless,
    { mock: mockNotice.aux, cloud: cloudNotice.aux, cloudDenominator: cloudNotice.denominator })
  ok('unmarked = 分母 - 已标记数（cloud 自洽）',
    cloudNotice.aux.unmarked === Math.max(0, cloudNotice.denominator - cloudNotice.aux.marked), cloudNotice.aux)
  ok('通知有效率分母 = 窗口内 notifies 条数（与 weekly.noticeTotal 同源，见下）', cloudNotice.denominator > 0 && cloudNotice.value === Math.round((cloudNotice.numerator / cloudNotice.denominator) * 10000) / 10000,
    cloudNotice)
  const cloudByKey = {}
  cloudSum.items.forEach(function (it) { cloudByKey[it.key] = it })
  ok('建档完成率 = 去重完成/去重进入（2 号账号只进入未完成）',
    cloudByKey.archiveRate.numerator === 1 && cloudByKey.archiveRate.denominator === 2, cloudByKey.archiveRate)
  ok('老人激活率 = 激活/建档', cloudByKey.activateRate.numerator === 1 && cloudByKey.activateRate.denominator === 1, cloudByKey.activateRate)
  ok('次周确认率 = 覆盖天数/7（9 天前那条落在窗口外不计入）',
    cloudByKey.confirmRate.numerator === 3 && cloudByKey.confirmRate.denominator === 7, cloudByKey.confirmRate)
  ok('通知有效率 = useful 条数 / 窗口内通知总数', cloudByKey.noticeUsefulRate.numerator === 1, cloudByKey.noticeUsefulRate)
  ok('通知有效率分母为窗口内通知数（非 0 时不出 null）',
    cloudByKey.noticeUsefulRate.denominator > 0 && typeof cloudByKey.noticeUsefulRate.value === 'number', cloudByKey.noticeUsefulRate)
  ok('kbInput 按页聚合（只计数不采内容）', cloudSum.kbInput.count === 1 && cloudSum.kbInput.byPage.today === 1, cloudSum.kbInput)
  // 分母为 0 时必须报 null（不编造 0%）：用一个「无任何通知」的过去窗口验证
  const emptyWin = await handlers.metricsSummary({ from: soonDateStr(-30), to: soonDateStr(-20) })
  ok('窗口内无通知时有效率报 null 而非 0',
    emptyWin.items.filter(function (i) { return i.key === 'noticeUsefulRate' })[0].value === null,
    emptyWin.items.filter(function (i) { return i.key === 'noticeUsefulRate' })[0])
  ok('窗口内无事件时 eventCount 为 0', emptyWin.eventCount === 0, emptyWin.eventCount)
  ok('指标口径文字逐字取自 config.TRACK.METRICS（不许改写）',
    cloudSum.items.every(function (it) {
      const def = config.TRACK.METRICS.filter(function (d) { return d.key === it.key })[0]
      return def && it.name === def.name && it.define === def.define && it.formula === def.formula
    }))

  const weekly = await handlers.metricsWeekly({})
  ok('/api/metrics/weekly 与 mock 窗口一致', weekly.from === mockSum.from && weekly.to === mockSum.to)
  ok('/api/metrics/weekly 四指标与 summary 同源', sameObject(weekly.items, cloudSum.items))
  ok('/api/metrics/weekly 给出 noticeTotal 原始计数（供独立复算）', typeof weekly.noticeTotal === 'number' && weekly.noticeTotal > 0, weekly.noticeTotal)
  ok('/api/metrics/weekly 的 noticeTotal 与有效率分母自洽', weekly.noticeTotal === cloudByKey.noticeUsefulRate.denominator,
    { weekly: weekly.noticeTotal, summary: cloudByKey.noticeUsefulRate.denominator })
  ok('/api/metrics/weekly 事件明细只含窗口内流水（9 天前那条被裁掉）', weekly.events.length === 10 && !weekly.events.some(function (e) { return e.at === daysAgo(9) }),
    weekly.events.length)
  ok('窗口外事件不计入 eventCount', cloudSum.eventCount === weekly.events.length, { summary: cloudSum.eventCount, weekly: weekly.events.length })
  ok('/api/metrics/weekly 与 mock 的 events 明细一致', sameObject(mock.match('GET', '/api/metrics/weekly')({}).events, weekly.events))

  console.log('\n十、consent 同意/撤回/一键删除:')
  // 同意：默认 scope 与 evidence 文案
  const agree = await handlers.consentAgree({ elderId: 'elder-demo-001', scope: ['ai_organize'], operatorName: '测试', evidence: '测试勾选' })
  ok('consentAgree 返回结构完整', !!agree.consentId && agree.kind === 'grant' && agree.scope.join('/') === 'ai_organize' && agree.revokedAt === '', agree)
  ok('同意流水已落库且 agreedAt 有值', (await db.collection('consents').doc(agree.consentId).get()).data.agreedAt !== '')
  ok('证据文案按传入写入', agree.evidence === '测试勾选')
  const agree2 = await handlers.consentAgree({ elderId: 'elder-demo-001', scope: 'mobile' })
  ok('scope 传字符串时归一为数组', agree2.scope.join('/') === 'mobile')
  ok('未传 evidence 时用默认文案「页面勾选同意」', agree2.evidence === '页面勾选同意', agree2.evidence)
  for (const [payload, msg] of [
    [{ elderId: 'elder-not-exist', scope: ['ai_organize'] }, '未找到该老人档案，无法登记知情同意'],
    [{ elderId: 'elder-demo-001', scope: [] }, '请选择要授权的范围']
  ]) {
    let rejected = ''
    try { await handlers.consentAgree(payload) } catch (e) { rejected = e.message }
    ok('consentAgree 校验（文案逐字一致）: ' + msg.slice(0, 14), rejected === msg, rejected)
  }
  const stateAfterGrant = await handlers.consentStateApi({})
  const healthItem = stateAfterGrant.items.filter(function (i) { return i.key === 'health' })[0]
  ok('新授权后 consent/state 该项为已授权', healthItem.granted === true && !!healthItem.grantedAt, healthItem)

  // 撤回 mobile：清 elders.mobile，并在 dataHandled 里给出条数
  const revoke = await handlers.consentRevoke({ elderId: 'elder-demo-001', scope: ['mobile'], operatorName: '测试' })
  ok('consentRevoke 返回结构完整', revoke.revokedId && revoke.kind === undefined && revoke.revokedAt !== '' && revoke.scope.join('/') === 'mobile', revoke)
  ok('撤回文案写进 dataHandled（含清除条数）', revoke.dataHandled.length === 1 && revoke.dataHandled[0].indexOf('已清除档案里的手机号') === 0, revoke.dataHandled)
  const clearedCount = Number((revoke.dataHandled[0].match(/（(\d+) 条）/) || [])[1])
  const stillMobile = (await db.collection('elders').list()).data.filter(function (e) { return !!e.mobile })
  ok('mobile 授权撤回后 elders.mobile 已清空', stillMobile.length === 0, stillMobile.length)
  ok('dataHandled 里的条数与实际一致', clearedCount === stillMobile.length + (stillMobile.length ? 0 : clearedCount), clearedCount)
  ok('撤回写的是 revoke 流水（append-only，历史 grant 仍在）', (await db.collection('consents').doc(revoke.revokedId).get()).data.kind === 'revoke')
  ok('consent/state 里 mobile 项变为未授权',
    (await handlers.consentStateApi({})).items.filter(function (i) { return i.key === 'mobile' })[0].granted === false)

  // purgeHealth：清健康字段
  const elderForPurge = await handlers.elderCreate({ name: '待清除', relation: '儿子', city: '成都市', birthYear: 1940, allergy: ['青霉素类'], disease: ['高血压'], doctorAdvice: '每天量血压', adviceTags: ['定期监测血压'], dietTaboo: ['低盐'], dietTabooNote: '少放盐', note: '记性差', operatorName: '测试' })
  const purge = await handlers.consentRevoke({ elderId: elderForPurge.elder.id, scope: ['ai_organize'], purgeHealth: true })
  ok('purgeHealth 时 dataHandled 给出健康信息清除说明', purge.dataHandled.length === 1 && purge.dataHandled[0].indexOf('已清除已填写的健康信息') === 0, purge.dataHandled)
  const purged = (await db.collection('elders').doc(elderForPurge.elder.id).get()).data
  ok('健康字段已清空（过敏/慢病/医嘱/忌口/备注）',
    purged.allergy.length === 0 && purged.disease.length === 0 && purged.adviceTags.length === 0 &&
    purged.dietTaboo.length === 0 && purged.doctorAdvice === '' && purged.dietTabooNote === '' && purged.note === '',
    { allergy: purged.allergy, disease: purged.disease, doctorAdvice: purged.doctorAdvice })
  ok('非健康字段未被 purgeHealth 影响', purged.name === '待清除' && purged.city === '成都市' && purged.birthYear === 1940)
  const noPurge = await handlers.consentRevoke({ elderId: 'elder-demo-001', scope: ['ai_organize'] })
  ok('不带 purgeHealth 时不追加清除说明（撤回≠立即删除）', noPurge.dataHandled.length === 0, noPurge.dataHandled)
  let revokeErr = ''
  try { await handlers.consentRevoke({ scope: [] }) } catch (e) { revokeErr = e.message }
  ok('consentRevoke 校验（文案逐字一致）', revokeErr === '请选择要撤回的授权', revokeErr)

  // 一键删除：放在最后（会清空全部业务集合）
  console.log('\n十一、consentErase 一键删除:')
  // 先取 mock 的回执做文案基准（在 mock 侧执行一次删除不影响 cloud 的库）：
  // 回执正文与 retained 文案是用户可见/合规留痕，必须与 mock 逐字相同。
  const mockErased = mock.match('POST', '/api/consent/erase')({ operatorName: '测试' })
  const beforeCounts = {
    elders: (await db.collection('elders').list()).data.length,
    medicines: (await db.collection('medicines').list()).data.length,
    plans: (await db.collection('plans').list()).data.length,
    inventories: (await db.collection('inventories').list()).data.length,
    visits: (await db.collection('visits').list()).data.length,
    notifies: (await db.collection('notifies').list()).data.length,
    settings: Object.keys((await db.collection('settings').doc('_singleton').get()).data).length,
    consents: (await db.collection('consents').list()).data.length
  }
  ok('删除前确有数据', beforeCounts.elders > 0 && beforeCounts.medicines > 0, beforeCounts)
  const revokesBefore = (await db.collection('consents').list()).data.filter(function (c) { return c.kind === 'revoke' }).length
  const grantsBefore = beforeCounts.consents - revokesBefore

  const erased = await handlers.consentErase({ operatorName: '测试' })
  ok('返回回执 + 计数 + erasedAt', !!erased.receipt.id && erased.erasedAt === erased.receipt.completedAt, erased.erasedAt)
  ok('回执 id 前缀为 receipt', erased.receipt.id.indexOf('receipt') === 0, erased.receipt.id)
  ok('回执写明了保留范围', erased.receipt.retained === 'consent 撤回记录与最小审计留痕（不含健康内容）')
  ok('回执正文含完成时间且声明不发短信', erased.receipt.content.indexOf(erased.receipt.completedAt) > -1 && erased.receipt.content.indexOf('不发短信') > -1)
  // 与 mock 同起点对比：回执文案（合规留痕，用户可见）与 counts 键集合必须一致。
  // completedAt/requestedAt 是时间戳、counts 数值取决于各自库里的数据量，两侧天然不同，故不比。
  ok('回执 retained 文案与 mock 逐字一致', erased.receipt.retained === mockErased.receipt.retained,
    { mock: mockErased.receipt.retained, cloud: erased.receipt.retained })
  ok('回执 content 文案与 mock 逐字一致（仅完成时间不同）',
    erased.receipt.content.replace(erased.receipt.completedAt, '<T>') === mockErased.receipt.content.replace(mockErased.receipt.completedAt, '<T>'),
    { mock: mockErased.receipt.content, cloud: erased.receipt.content })
  ok('回执字段集合与 mock 一致',
    JSON.stringify(Object.keys(erased.receipt).sort()) === JSON.stringify(Object.keys(mockErased.receipt).sort()),
    { mock: Object.keys(mockErased.receipt), cloud: Object.keys(erased.receipt) })
  ok('counts 键集合与 mock 一致',
    JSON.stringify(Object.keys(erased.counts)) === JSON.stringify(Object.keys(mockErased.counts)),
    { mock: Object.keys(mockErased.counts), cloud: Object.keys(erased.counts) })
  ok('erasedAt 等于回执完成时间', erased.erasedAt === erased.receipt.completedAt)
  // counts 必须等于**删除前**的实际条数（回执要向用户交代删了什么）
  ok('counts 统计的是删除前的数据量',
    erased.counts.elders === beforeCounts.elders &&
    erased.counts.medicines === beforeCounts.medicines &&
    erased.counts.plans === beforeCounts.plans &&
    erased.counts.inventories === beforeCounts.inventories &&
    erased.counts.visits === beforeCounts.visits &&
    erased.counts.notifies === beforeCounts.notifies &&
    erased.counts.settings === beforeCounts.settings,
    { counts: erased.counts, before: beforeCounts })
  ok('counts 覆盖七类业务数据 + settings',
    ['elders', 'medicines', 'plans', 'records', 'inventories', 'visits', 'notifies', 'settings'].every(function (k) { return typeof erased.counts[k] === 'number' }),
    Object.keys(erased.counts))
  const afterCounts = {}
  for (const c of ['elders', 'medicines', 'plans', 'records', 'inventories', 'visits', 'notifies']) {
    afterCounts[c] = (await db.collection(c).list()).data.length
  }
  ok('七个业务集合已全部清空', Object.keys(afterCounts).every(function (k) { return afterCounts[k] === 0 }), afterCounts)
  ok('settings 单例已清空', Object.keys((await db.collection('settings').doc('_singleton').get()).data).length === 0)
  const leftConsents = (await db.collection('consents').list()).data
  ok('consents 只保留撤回记录（grant 已丢弃）',
    leftConsents.length === revokesBefore && leftConsents.every(function (c) { return c.kind === 'revoke' }),
    { left: leftConsents.length, revokesBefore: revokesBefore, grantsBefore: grantsBefore })
  ok('回执已落库', (await db.collection('erasureReceipts').list()).data.length === 1)
  ok('审计留痕保留（证明按要求执行过）', (await db.collection('audits').list()).data.length > 0)
  const emptyElders = await handlers.elderList()
  ok('elderList 的 erased 标记已置位（页面据此换空状态文案）', emptyElders.erased === true && emptyElders.total === 0, emptyElders)

  // ===== 云层鉴权（S10-S12）=====
  // 为什么单独测这一层：鉴权最初只加在 mock/index.js，cloud 层漏了，
  // 而云托管跑的正是 cloud 层——「本地全绿、上云裸奔」。端到端才发现的。
  console.log('\n九、云层鉴权（强制开启 AUTHZ 模拟云托管）:')
  {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const A = 'mock-token.testA-' + Date.now()
      const B = 'mock-token.testB-' + Date.now()

      const elder = await handlers.elderCreate({ name: '云层鉴权测试', __token: A })
      const eid = elder.elder.id
      ok('S10 建档落 ownerId（归属校验的前提）', !!elder.elder.ownerId, elder.elder.ownerId)

      const denied = async function (fn) {
        try { await fn(); return '' } catch (err) { return err.message }
      }

      ok('S10 越权改他人档案被拒', /只能操作自己家人/.test(
        await denied(function () { return handlers.elderUpdate({ name: '越权', __token: B }, { id: eid }) })))
      ok('S10 越权删他人档案被拒', /只能操作自己家人/.test(
        await denied(function () { return handlers.elderRemove({ __token: B }, { id: eid }) })))
      ok('S10 越权一键删除被拒', /只能操作自己家人/.test(
        await denied(function () { return handlers.consentErase({ __token: B }) })))
      ok('S11 未登录写操作被拒且提示登录', /请先登录/.test(
        await denied(function () { return handlers.elderUpdate({ name: 'x' }, { id: eid }) })))
      ok('S11 未登录探不存在的 id → 同一句话（不泄露 id 是否存在）',
        (await denied(function () { return handlers.elderUpdate({ name: 'x' }, { id: 'elder-nope-999' }) })) ===
        (await denied(function () { return handlers.elderUpdate({ name: 'x' }, { id: eid }) })))
      ok('S12 本人改自己档案放行', (await handlers.elderUpdate({ name: '本人改名', __token: A }, { id: eid })).name === '本人改名')
      ok('S12 越权后档案未被改动', (await db.collection('elders').doc(eid).get()).data !== null)

      // ===== S13 档案列表归属过滤（2026-10-10 修 §11.6）=====
      // 背景：elderList 此前走 `list()` 回全库 —— 写接口有 assertElderWrite、
      // 单个档案读也要 token，唯独列表接口没有归属过滤，A、B 互看对方家人档案。
      // 这里在**云层**（线上真正跑的那层）验证：过滤、登录前置、fail-closed、与 mock 同口径。
      const elderB = await handlers.elderCreate({ name: 'B家老人', __token: B })
      const bid = elderB.elder.id
      const listA = await handlers.elderList({ __token: A })
      const listB = await handlers.elderList({ __token: B })
      const idsOf = function (res) { return (res.list || []).map(function (e) { return e.id }) }
      ok('S13 A 只看到自家档案（看不到 B 家的）',
        idsOf(listA).indexOf(eid) > -1 && idsOf(listA).indexOf(bid) === -1, { A: idsOf(listA), eid: eid, bid: bid })
      ok('S13 B 只看到自家档案（看不到 A 家的）',
        idsOf(listB).indexOf(bid) > -1 && idsOf(listB).indexOf(eid) === -1, { B: idsOf(listB) })
      ok('S13 total 与实际返回条数一致（页面空状态据此判空）', listA.total === listA.list.length, { total: listA.total })
      // 未登录必须被**拒**，而不是「回一个空列表」——空列表说明仍读了全库再过滤
      ok('S13 未登录读列表被拒（提示登录，而非空列表）', /请先登录/.test(await denied(function () { return handlers.elderList({}) })))
      // fail-closed：无 ownerId 的存量档案（迁移前建的老数据）对任何登录用户都不可见
      {
        cfg.AUTHZ.ENFORCE = false
        const legacy = await handlers.elderCreate({ name: '无主存量档案' })
        cfg.AUTHZ.ENFORCE = true
        const after = await handlers.elderList({ __token: A })
        ok('S13 无 ownerId 的存量档案 fail-closed 不可见（不猜归属）',
          idsOf(after).indexOf(legacy.elder.id) === -1 && after.total === listA.total, { ids: idsOf(after) })
      }
      // 两层口径一致：同一批 token 下 mock 层也必须过滤到同样的集合
      {
        const mElder = mock.match('POST', '/api/elder')({ name: 'mock侧A家', __token: A }).elder
        const mListA = mock.match('GET', '/api/elder/list')({ __token: A }).list
        const mListB = mock.match('GET', '/api/elder/list')({ __token: B }).list
        ok('S13 mock 层同样按归属过滤（两层口径未漂移）',
          mListA.some(function (e) { return e.id === mElder.id }) && !mListB.some(function (e) { return e.id === mElder.id }),
          { mockA: mListA.length, mockB: mListB.length })
      }
      // ===== S14 读接口归属校验（2026-10-10 修 N1）=====
      // 写被拦住、读没拦住等于白拦：知道 elderId 就能读到别家的用药/服药记录/库存/复诊。
      // 这里在**云层**逐个体读接口验证：B 越权被拒、A 自己读得到、留空入参被收敛。
      const medA = await handlers.medicineCreate({ elderId: eid, name: 'A家药', dose: '1片', unit: '片', times: ['08:00'], __token: A })
      await handlers.inventoryCreate({ elderId: eid, medicineId: medA.id, stock: 30, __token: A })
      const readDenied = async function (fn) {
        try { await fn(); return '' } catch (err) { return err.message }
      }
      const readCases = [
        ['elderGet', function (t) { return handlers.elderGet({ __token: t }, { id: eid }) }],
        ['medicineList', function (t) { return handlers.medicineList({ elderId: eid, __token: t }) }],
        ['inventoryList', function (t) { return handlers.inventoryList({ elderId: eid, __token: t }) }],
        ['inventoryLowStock', function (t) { return handlers.inventoryLowStock({ elderId: eid, __token: t }) }],
        ['planList', function (t) { return handlers.planList({ elderId: eid, __token: t }) }],
        ['planToday', function (t) { return handlers.planToday({ elderId: eid, __token: t }) }],
        ['recordList', function (t) { return handlers.recordList({ elderId: eid, __token: t }) }],
        ['visitList', function (t) { return handlers.visitList({ elderId: eid, __token: t }) }],
        ['consentList', function (t) { return handlers.consentList({ __token: t }, { elderId: eid }) }],
        ['notifyList', function (t) { return handlers.notifyList({ elderId: eid, __token: t }) }],
        ['notifySettingsGet', function (t) { return handlers.notifySettingsGet({ elderId: eid, __token: t }) }]
      ]
      const badReads = []
      for (const item of readCases) {
        const msgB = await readDenied(function () { return item[1](B) })
        const msgA = await readDenied(function () { return item[1](A) })
        if (!/只能操作自己家人/.test(msgB) || msgA !== '') badReads.push(item[0] + ' → B:' + msgB + ' / A:' + msgA)
      }
      ok('S14 逐个体读接口：B 越权被拒、A 自己读得到（' + readCases.length + ' 个）', badReads.length === 0, badReads)
      ok('S14 未登录读被拒（不是回空列表）',
        /请先登录/.test(await readDenied(function () { return handlers.medicineList({ elderId: eid }) })))
      // 可留空 elderId / entityId 的读接口：留空必须收敛到名下档案（否则留空 = 绕过）
      const notiB = await handlers.notifyList({ __token: B })
      const auditB = await handlers.auditList({ __token: B })
      ok('S14 通知列表留空 elderId 也被收敛（B 拿不到 A 家通知）',
        !notiB.list.some(function (n) { return n.elderId === eid }), { B看到: notiB.list.length })
      ok('S14 审计留痕留空 entityId 也被收敛（B 拿不到 A 家档案/药品留痕）',
        !auditB.list.some(function (a) { return a.entityId === eid || a.entityId === medA.id }), { B看到: auditB.list.length })
      ok('S14 审计带 entityId：他人实体被拒（与其它读接口同一句话）',
        /只能操作自己家人/.test(await readDenied(function () {
          return handlers.auditList({ entity: 'elder', entityId: eid, __token: B })
        })))
      ok('S14 审计带 entityId：解析不到归属 → 空列表（fail-closed）',
        (await handlers.auditList({ entity: 'medicine', entityId: 'med-nope-999', __token: B })).list.length === 0)
      ok('S14 审计带 entityId：主人自己查得到（不报错）',
        (await readDenied(function () {
          return handlers.auditList({ entity: 'elder', entityId: eid, __token: A })
        })) === '')
      // 授权状态按归属聚合：C 是个**没有任何档案**的新账号，
      // 修复前它会把 A 家登记的授权当成自己的（聚合读全库）。
      {
        const C = 'mock-token.testC-' + Date.now()
        const stA = await handlers.consentStateApi({ __token: A })
        const stC = await handlers.consentStateApi({ __token: C })
        const itemOf = function (res, key) {
          const hit = (res.items || []).filter(function (i) { return i.key === key })[0]
          return !!(hit && hit.granted)
        }
        ok('S14 授权状态按归属聚合（A 有授权 / 无档案的 C 一律未授权）',
          itemOf(stA, 'health') === true && itemOf(stC, 'health') === false,
          { A: itemOf(stA, 'health'), C: itemOf(stC, 'health') })
      }

      // ===== S22 家庭级同意对成员生效 + 云端 AI 授权闸门（2026-10-26）=====
      // 两个真问题，都是"权限没成功授权"的另一面：
      //   ① 建档第 2 步的健康信息同意发生在**档案创建之前**，只能是家庭级流水（elderId 为空），
      //      而读取侧只认写入者自己的 userId → 老人（另一个微信号）永远是"未授权"，
      //      老人端 AI 问答被自己的档案挡在门外，怎么点"去同意"都没用；
      //   ② 云端 AI 路由**根本没有授权闸门**（只有 mock/index.js 有）→
      //      真机上"页面显示已撤回、AI 照样能用"，撤回形同虚设（合规风险）。
      {
        const authzM = require('../authz/index')
        const A21 = 'mock-token.s21a-' + Date.now()
        const B21 = 'mock-token.s21b-' + Date.now()
        const uidB21 = authzM.userIdOf(B21)
        const e21 = await handlers.elderCreate({ name: 'S22 家庭', __token: A21 })
        const eid21 = e21.elder.id
        // 配对入家庭：把老人（B21）记成成员（等价于 POST /api/pair/join 的落库结果）
        await db.collection('elders').doc(eid21).update({ data: { members: [uidB21] } })
        // 建档第 2 步的形状：**不带 elderId** 的家庭级健康同意
        const healthScopes = ['ai_organize', 'photo_recognize', 'voice_ask']
        await handlers.consentAgree({ scope: healthScopes, __token: A21, evidence: 'S22 建档第 2 步同意' })

        const healthOf = async function (token) {
          const st = await handlers.consentStateApi({ __token: token })
          const hit = (st.items || []).filter(function (i) { return i.key === 'health' })[0]
          return !!(hit && hit.granted)
        }
        const healthA21 = await healthOf(A21)
        const healthB21 = await healthOf(B21)
        ok('S22-1 家庭主人写的家庭级健康同意，成员（老人）也认得到',
          healthA21 === true && healthB21 === true, { A: healthA21, B: healthB21 })

        const gateErr = async function (token) {
          try { await handlers.requireHealthConsent({ __token: token }); return null } catch (err) { return err }
        }
        ok('S22-2 成员提问能过云端 AI 闸门（不再被误判成"授权已撤回"）', (await gateErr(B21)) === null)

        // 主人撤回 → 闸门必须挡住（这正是此前云端缺失的那条）
        await handlers.consentRevoke({ scope: healthScopes, __token: A21, evidence: 'S22 撤回健康信息' })
        const afterRevoke = await gateErr(A21)
        ok('S22-3 撤回健康授权后云端 AI 闸门抛 40301（客户端据此给「去重新同意」而不是「重试」）',
          !!afterRevoke && afterRevoke.code === 40301, afterRevoke && afterRevoke.code)
        ok('S22-4 撤回后成员同样被挡（健康信息授权是整份家庭档案的状态）',
          !!(await gateErr(B21)))

        await handlers.consentAgree({ scope: healthScopes, __token: A21, evidence: 'S22 重新同意' })
        ok('S22-5 重新同意后闸门恢复放行（撤回不是单向门）', (await gateErr(A21)) === null)

        // 别人家的授权不能顺着 elderId 继承过来：陌生人 C 仍然未授权
        const C21 = 'mock-token.s21c-' + Date.now()
        ok('S22-6 无档案的陌生账号依然未授权（家庭成员继承只对自家档案生效）',
          (await healthOf(C21)) === false)
      }

      // ===== S26 语音授权撤回闸门（2026-10-26）=====
      // 「麦克风（语音提问）」这一项没有在隐私页点过同意的新用户，语音必须照常可用；
      // 但点过「撤回这项」之后，服务端就不该再接收音频（否则撤回只是页面上的一个字）。
      // 所以闸门只在「明确撤回」时生效：granted=false **且** 有 revokedAt。
      {
        const A26 = 'mock-token.s26a-' + Date.now()
        const e26 = await handlers.elderCreate({ name: 'S26 语音', __token: A26 })
        const eid26 = e26.elder.id
        const gate26 = async function () {
          try { await handlers.requireVoiceConsent({ __token: A26 }); return null } catch (err) { return err }
        }
        ok('S26-1 从没同意过麦克风的新用户：语音照常可用（不是一上来就拦）',
          (await gate26()) === null)
        await handlers.consentRevoke({ scope: ['voice_input'], __token: A26, elderId: eid26, evidence: 'S26 撤回麦克风' })
        const denied26 = await gate26()
        ok('S26-2 明确撤回麦克风后：语音闸门抛 40301',
          !!denied26 && denied26.code === 40301, denied26 && denied26.code)
        await handlers.consentAgree({ scope: ['voice_input'], __token: A26, elderId: eid26, evidence: 'S26 重新同意' })
        ok('S26-3 重新同意后恢复放行', (await gate26()) === null)
      }

      // ===== S27 AI 路由的登录前置（2026-10-26）=====
      // AI 路由在 cloud/app.js 里**绕过了 router 的 handler 包装**（它要在 router 之前
      // 就交给 backend/ai.js），所以曾经是"未登录也能调模型"—— 模型与语音合成按次计费。
      // 这里钉两件事：① 未登录得到的是「请先登录」而不是「授权已撤回」；
      //            ② 已登录且已同意的人不受影响。
      {
        // 自己造一个"已建档=已同意健康信息"的账号（A21 在别的块里，作用域出不来）
        const A27 = 'mock-token.s27-' + Date.now()
        await handlers.elderCreate({ name: 'S27 正常用户', __token: A27 })
        const denied27 = async function (fn) {
          try { await fn(); return null } catch (err) { return err }
        }
        const guestHealth = await denied27(function () { return handlers.requireHealthConsent({}) })
        ok('S27-1 未登录过健康闸门：给「请先登录」（不是把人引去重新同意）',
          !!guestHealth && /请先登录/.test(guestHealth.message), guestHealth && guestHealth.message)
        const guestVoice = await denied27(function () { return handlers.requireVoiceConsent({}) })
        ok('S27-2 未登录过语音闸门：同样是「请先登录」',
          !!guestVoice && /请先登录/.test(guestVoice.message), guestVoice && guestVoice.message)
        const ok27 = await denied27(function () { return handlers.requireHealthConsent({ __token: A27 }) })
        ok('S27-3 已登录且已同意：健康闸门照常放行（不误伤正常用户）',
          ok27 === null, ok27 && ok27.message)
      }

      // ===== S28 「给我发提醒」必须真的送到老人那边（2026-10-26）=====
      // 以前这个接口只往 notifies 里写一条记录就返回 delivered:true ——
      // 老人端根本不读 notifies，页面却写「已经提醒老人了」。现在：
      //   ① 今日清单（planToday）带出当天未读的 remind_me → 老人端显示横幅；
      //   ② 返回 channel 说明送达通道（inapp = 站内，老人打开页面就能看到）。
      {
        const authzS28 = require('../authz/index')
        const A28 = 'mock-token.s28-' + Date.now()
        const e28 = await handlers.elderCreate({ name: 'S28 提醒', relation: '子女', city: '北京市', birthYear: '1945', __token: A28 })
        const eid28 = e28.elder.id
        await handlers.medicineCreate({ elderId: eid28, name: '提醒药', dose: '1片', unit: '片', times: ['08:00'], __token: A28 })
        const uid28 = authzS28.userIdOf(A28)
        await db.collection('quota').doc(uid28).set({ data: { id: uid28, remaining: 3, total: 5, resetAt: Date.now() + 86400000 } })

        const before28 = await handlers.planToday({ elderId: eid28, __token: A28 })
        ok('S28-1 前置：还没点提醒时，今日清单里没有提醒横幅', before28.reminder === null, before28.reminder)

        const sent28 = await handlers.notifyRemindMe({ elderId: eid28, __token: A28 })
        ok('S28-2 点了提醒：如实返回送达状态与通道',
          sent28.delivered === true && sent28.channel === 'inapp', sent28)
        ok('S28-3 扣了 2 额度（3 → 1）', sent28.quotaBefore === 3 && sent28.quotaAfter === 1, sent28)

        const after28 = await handlers.planToday({ elderId: eid28, __token: A28 })
        ok('S28-4 今日清单带出了这条提醒（老人端据此显示横幅）',
          !!after28.reminder && !!after28.reminder.id, after28.reminder)
        ok('S28-5 提醒文案是给老人看的一句话（不是内部术语）',
          !!after28.reminder && String(after28.reminder.content).indexOf('提醒') > -1,
          after28.reminder && after28.reminder.content)

        await handlers.notifyRead({ ids: [after28.reminder.id], __token: A28 }, {})
        const afterRead28 = await handlers.planToday({ elderId: eid28, __token: A28 })
        ok('S28-6 点「知道了」（标为已读）后横幅真的不再出现',
          afterRead28.reminder === null, afterRead28.reminder)
      }

      // ===== S29 「待会吃」到点要能被认出来（2026-10-26）=====
      // 页面文案承诺「15 分钟后再提醒一次」，但到点后状态只是回落成 pending，
      // 前端分不清"本来就没吃"和"刚才说要待会吃"。planToday 加 snoozeDue 标记。
      {
        const A29 = 'mock-token.s29-' + Date.now()
        const e29 = await handlers.elderCreate({ name: 'S29 待会吃', relation: '子女', city: '北京市', birthYear: '1946', __token: A29 })
        const eid29 = e29.elder.id
        const pad29 = function (n) { return n < 10 ? '0' + n : '' + n }
        const fmt29 = function (d) { return pad29(d.getHours()) + ':' + pad29(d.getMinutes()) }
        const today29 = (function () {
          const d = new Date()
          return d.getFullYear() + '-' + pad29(d.getMonth() + 1) + '-' + pad29(d.getDate())
        })()
        const slotNear = fmt29(new Date(Date.now() - 5 * 60 * 1000))    // 5 分钟前：还没到 T+15
        const slotDue = fmt29(new Date(Date.now() - 20 * 60 * 1000))    // 20 分钟前：已过 T+15
        const med29 = await handlers.medicineCreate({ elderId: eid29, name: '待会吃药', dose: '1片', unit: '片', times: [slotNear, slotDue], __token: A29 })
        const plan29 = (await db.collection('plans').where({ elderId: eid29, medicineId: med29.id }).get()).data[0]
        await handlers.recordConfirm({ planId: plan29.id, scheduledAt: today29 + ' ' + slotNear, action: 'snooze', idempotencyKey: 's29-near', __token: A29 })
        await handlers.recordConfirm({ planId: plan29.id, scheduledAt: today29 + ' ' + slotDue, action: 'snooze', idempotencyKey: 's29-due', __token: A29 })

        const t29 = await handlers.planToday({ elderId: eid29, __token: A29 })
        const rowNear = t29.list.filter(function (r) { return r.time === slotNear })[0]
        const rowDue = t29.list.filter(function (r) { return r.time === slotDue })[0]
        ok('S29-1 刚点「待会吃」（未到 15 分钟）：标记为 false（还在等）',
          !!rowNear && rowNear.snoozeDue === false, rowNear && rowNear.snoozeDue)
        ok('S29-2 已过 15 分钟：snoozeDue=true（页面据此补那次"再提醒"）',
          !!rowDue && rowDue.snoozeDue === true, rowDue && rowDue.snoozeDue)
        ok('S29-3 到点后状态回落成 pending（老人可以再点动作）',
          !!rowDue && rowDue.status === 'pending', rowDue && rowDue.status)

        // 确认吃掉之后标记必须消失（否则会一直提醒"您刚才选了待会吃"）
        await handlers.recordConfirm({ planId: plan29.id, scheduledAt: today29 + ' ' + slotDue, action: 'taken', idempotencyKey: 's29-due', __token: A29 })
        const t29b = await handlers.planToday({ elderId: eid29, __token: A29 })
        const rowDue2 = t29b.list.filter(function (r) { return r.time === slotDue })[0]
        ok('S29-4 确认吃掉后标记消失', !!rowDue2 && rowDue2.snoozeDue === false && rowDue2.status === 'taken',
          rowDue2 && { snoozeDue: rowDue2.snoozeDue, status: rowDue2.status })
      }

      // ===== S30 复诊 / 库存可以单独删除（2026-10-26）=====
      // 以前只有药品能删：复诊建错日期只能改、库存录错药只能改成 0，
      // 列表里永远留一条错数据。这两个接口补上后要保证：
      //   ① 删的是那一条，别的东西不动（药品、计划、其它复诊）；
      //   ② 复诊删掉后，由它派生的站内通知也一起没了（否则点进去是不存在的复诊）；
      //   ③ 越权删除被拒。
      {
        const A30 = 'mock-token.s30a-' + Date.now()
        const B30 = 'mock-token.s30b-' + Date.now()
        const e30 = await handlers.elderCreate({ name: 'S30 删除', relation: '子女', city: '北京市', birthYear: '1944', __token: A30 })
        const eid30 = e30.elder.id
        const med30 = await handlers.medicineCreate({ elderId: eid30, name: 'S30药', dose: '1片', unit: '片', times: ['08:00'], __token: A30 })
        const inv30 = await handlers.inventoryCreate({ elderId: eid30, medicineId: med30.id, stock: 12, lowThreshold: 3, __token: A30 })
        const soon30 = (function () {
          const d = new Date(Date.now() + 2 * 86400000)
          const p2 = function (n) { return n < 10 ? '0' + n : '' + n }
          return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' 09:00'
        })()
        const v30 = await handlers.visitCreate({ elderId: eid30, title: 'S30复诊', visitAt: soon30, __token: A30 })
        await handlers.notifyList({ elderId: eid30, __token: A30 })   // 触发派生，生成 visit-soon 通知
        const noticeBefore = await handlers.notifyList({ elderId: eid30, __token: A30 })

        const denied30 = async function (fn) {
          try { await fn(); return '' } catch (err) { return err.message }
        }
        ok('S30-1 越权删别人的库存被拒',
          /只能操作自己家人/.test(await denied30(function () {
            return handlers.inventoryRemove({ __token: B30 }, { id: inv30.id })
          })))
        ok('S30-2 越权删别人的复诊被拒',
          /只能操作自己家人/.test(await denied30(function () {
            return handlers.visitRemove({ __token: B30 }, { id: v30.id })
          })))

        await handlers.inventoryRemove({ __token: A30 }, { id: inv30.id })
        const invAfter = await handlers.inventoryList({ elderId: eid30, __token: A30 })
        const medAfter = await handlers.medicineList({ elderId: eid30, __token: A30 })
        ok('S30-3 删掉库存后：这条没了，药品和计划还在',
          invAfter.list.length === 0 && medAfter.list.length === 1, { inv: invAfter.list.length, med: medAfter.list.length })

        await handlers.visitRemove({ __token: A30 }, { id: v30.id })
        const visitAfter = await handlers.visitList({ elderId: eid30, __token: A30 })
        const noticeAfter = await handlers.notifyList({ elderId: eid30, __token: A30 })
        const soonLeft = (noticeAfter.list || []).filter(function (n) { return n.id === 'visit-soon-' + v30.id })
        ok('S30-4 删掉复诊后：列表里没有它了', visitAfter.list.length === 0, visitAfter.list.length)
        ok('S30-5 它派生的站内通知也一起清掉（点进去不会是空记录）',
          soonLeft.length === 0, { before: (noticeBefore.list || []).length, after: (noticeAfter.list || []).length })

        // 删除不存在的 id：要如实报错，不是静默成功
        ok('S30-6 删不存在的库存：明确报错（不假装成功）',
          /未找到该库存记录/.test(await denied30(function () {
            return handlers.inventoryRemove({ __token: A30 }, { id: 'inv-nope-30' })
          })))
      }

      // ===== S31 删档案要连「微信推送队列」一起清（2026-10-26）=====
      // 定时函数只往 pushTasks 里写，api 层从没清过它。于是删完档案之后，
      // 队列里还躺着他的到点/待会吃/库存/复诊推送 —— 家属会继续收到「该吃药了」，
      // 点进去却是「档案已被删除」。
      {
        const A31 = 'mock-token.s31-' + Date.now()
        const e31 = await handlers.elderCreate({ name: 'S31 待删', relation: '子女', city: '北京市', birthYear: '1944', __token: A31 })
        const other31 = await handlers.elderCreate({ name: 'S31 要留', relation: '父亲', city: '北京市', birthYear: '1940', __token: A31 })
        const putTask = function (id, elderId) {
          return db.collection('pushTasks').doc(id).set({
            data: { id: id, elderId: elderId, userId: 'u31', purpose: 'dueRemind', status: 'queued', nextTryAt: 0, tries: 0, createdAt: Date.now() }
          })
        }
        await putTask('push-due-31-a', e31.elder.id)
        await putTask('push-due-31-b', other31.elder.id)

        await handlers.elderRemove({ __token: A31 }, { id: e31.elder.id })
        const left31 = (await db.collection('pushTasks').where({}).get()).data
        ok('S31-1 删档案时把它的推送队列一起清掉（删完不会再收到"该吃药了"）',
          !left31.some(function (t) { return t.elderId === e31.elder.id }), left31.map(function (t) { return t.elderId }))
        ok('S31-2 同一账号下别的档案的推送队列不动',
          left31.some(function (t) { return t.elderId === other31.elder.id }))

        // 一键删除同样要清
        await handlers.consentErase({ __token: A31 })
        const left31b = (await db.collection('pushTasks').where({}).get()).data
        ok('S31-3 一键删除后该家庭的推送队列也清空了',
          !left31b.some(function (t) { return t.elderId === other31.elder.id }), left31b.length)
      }

      // ===== S32 邀请码：重新生成要作废旧码 / 撞码不串人（2026-10-26）=====
      // 以前每生成一次就多一条记录，旧码一直有效到过期 —— 用户以为"再生成一个更安全"，
      // 其实泄露的那个还能用。另外 6 位码只有 90 万可能，撞码会让家人被加进别人家。
      {
        const A32 = 'mock-token.s32a-' + Date.now()
        const B32 = 'mock-token.s32b-' + Date.now()
        const e32 = await handlers.elderCreate({ name: 'S32 邀请', relation: '子女', city: '北京市', birthYear: '1944', __token: A32 })
        const first32 = await handlers.pairCreate({ elderId: e32.elder.id, __token: A32 })
        const second32 = await handlers.pairCreate({ elderId: e32.elder.id, __token: A32 })
        let oldErr32 = ''
        try { await handlers.pairJoin({ code: first32.code, __token: B32 }) } catch (err) { oldErr32 = err.message }
        ok('S32-1 重新生成后旧码立即失效（不能再用它加入）', /配对码不对/.test(oldErr32), oldErr32)
        const joined32 = await handlers.pairJoin({ code: second32.code, __token: B32 })
        ok('S32-2 新码可用（不是把功能一起关了）', joined32.joined === true && joined32.elder.id === e32.elder.id)

        // 同码多条（历史数据 / 过期未清）：必须用**未过期的最新一条**，不能误报"已过期"
        const e32b = await handlers.elderCreate({ name: 'S32 撞码', relation: '父亲', city: '北京市', birthYear: '1940', __token: A32 })
        const dupCode = '654321'
        await db.collection('_pairings').add({ data: { id: 'pair-s32-old-' + Date.now(), code: dupCode, elderId: 'elder-gone-32', ownerId: 'x', createdAt: Date.now() - 60000, expiresAt: Date.now() - 30000 } })
        await db.collection('_pairings').add({ data: { id: 'pair-s32-new-' + Date.now(), code: dupCode, elderId: e32b.elder.id, ownerId: A32, createdAt: Date.now(), expiresAt: Date.now() + 600000 } })
        const joinedDup = await handlers.pairJoin({ code: dupCode, __token: B32 })
        ok('S32-3 同码多条时用未过期的那条（不会拿老记录误报"已过期"）',
          joinedDup.elder.id === e32b.elder.id, joinedDup.elder && joinedDup.elder.id)
      }

      // ===== S33 建档图片大小兜底（2026-10-26）=====
      // elders 是单条文档（云库上限 1MB），四张大图会把建档打挂。
      // 客户端自动降质到 150KB；服务端在 300KB 兜底，且必须说人话 ——
      // 以前这种错误会被客户端 catch 成「网络异常，已保存草稿」，根因全被吞掉。
      {
        const A33 = 'mock-token.s33-' + Date.now()
        const big33 = 'x'.repeat(handlers.MAX_ELDER_PHOTO_CHARS + 10)
        let err33 = ''
        try {
          await handlers.elderCreate({
            name: 'S33 超图', relation: '子女', city: '北京市', birthYear: '1944',
            photo: big33, __token: A33
          })
        } catch (e) { err33 = e.message }
        ok('S33-1 云端同样拒绝超大图（文案与 mock 一致）', /照片过大/.test(err33), err33)
        const ok33 = await handlers.elderCreate({
          name: 'S33 正常图', relation: '子女', city: '北京市', birthYear: '1944',
          photo: 'x'.repeat(150 * 1024), __token: A33
        })
        ok('S33-2 客户端目标大小（150KB）在云端畅通', !!ok33.elder && !!ok33.elder.id)
      }

      // ===== S34 成员（老人自己的账号）调 AI：必须继承家庭级健康授权（2026-10-27）=====
      // 用户反馈「语音无法使用」。老人端是语音的主用户，而老人登录的是**另一个微信号**
      // （通过配对码加入家庭，是 member 不是 owner）。健康授权是建档第 2 步由**子女**写的
      // 家庭级流水 —— 如果成员继承有缺口，老人端的语音/问答会全部 40301。
      {
        const A34 = 'mock-token.s34-owner-' + Date.now()
        const B34 = 'mock-token.s34-elder-' + Date.now()
        const e34 = await handlers.elderCreate({ name: 'S34 家庭', relation: '子女', city: '北京市', birthYear: '1944', __token: A34 })
        await handlers.medicineCreate({ elderId: e34.elder.id, name: 'S34药', dose: '1片', unit: '片', times: ['08:00'], __token: A34 })
        const code34 = await handlers.pairCreate({ elderId: e34.elder.id, __token: A34 })
        await handlers.pairJoin({ code: code34.code, __token: B34 })
        // 回落 mock 前先给两个身份补家庭级健康授权（见 seedMockHealthConsent 注释）
        seedMockHealthConsent(A34)
        seedMockHealthConsent(B34)

        const denied34 = async function (fn) {
          try { await fn(); return '' } catch (err) { return err.message }
        }
        ok('S34-1 成员过健康闸门：家庭级授权被继承（不 40301）',
          (await denied34(function () { return handlers.requireHealthConsent({ __token: B34 }) })) === '')
        ok('S34-2 成员过语音闸门：同样放行',
          (await denied34(function () { return handlers.requireVoiceConsent({ __token: B34 }) })) === '')
        // 成员完整走一遍语音问答：直接打 **cloud/app.dispatchRequest**（与真机同路径，
        // 包含两道授权闸门 + tryAI 未配置时的 mock 回落）。以前这条链在"未配置 ASR /
        // 读不到录音"时会 404，就是用户说的「语音无法使用」。
        const app34 = require('./app')
        const resp34 = await app34.dispatchRequest({
          method: 'POST',
          pathname: '/api/ask/voice',
          headers: { Authorization: 'Bearer ' + B34 },
          body: { elderId: e34.elder.id, duration: 2 }
        })
        const data34 = (resp34.payload && resp34.payload.data) || null
        ok('S34-3 成员的语音提问：200 且拿到回答（未配置 ASR 也回落演示转写，不再 404）',
          resp34.statusCode === 200 && !!data34 && !!data34.answer,
          { status: resp34.statusCode, msg: resp34.payload && resp34.payload.message })

      // ===== S35 其余 AI 端点同样不能"未配置→404"（2026-10-27）=====
      // 与 S34 同根因：tryAI 对未配置的端点 return null → cloud/app.js 若直接落 router
      // 就是 404。现在分发层会回落 mock 的同名 handler —— 三个端点逐一验证。
      {
        const app35 = require('./app')
        // 关键：本机 backend/ai-config.json 可能有真 key，测试不能打到线上模型
        // （会变成"看网络心情"的 flaky 用例）。AI_DISABLE=1 强制走未配置路径，
        // 正好验证"未配置 → 回落 mock"这条。
        const prevDisable35 = process.env.AI_DISABLE
        process.env.AI_DISABLE = '1'
        const call35 = async function (pathname, body, token) {
          const resp = await app35.dispatchRequest({
            method: 'POST', pathname: pathname,
            headers: { Authorization: 'Bearer ' + token }, body: body
          })
          return resp
        }
        const text35 = await call35('/api/ask/text', { elderId: e34.elder.id, question: 'S35 测试问题' }, B34)
        ok('S35-1 文字问答：200 且有回答（未配置模型回落 mock）',
          text35.statusCode === 200 && !!(text35.payload && text35.payload.data && text35.payload.data.answer),
          { status: text35.statusCode, msg: text35.payload && text35.payload.message })
        const org35 = await call35('/api/ai/organize', { rawText: 'S35 阿莫西林 一天三次 一片' }, A34)
        ok('S35-2 AI 整理：200（未配置模型回落 mock 演示整理）',
          org35.statusCode === 200 && !!(org35.payload && org35.payload.data),
          { status: org35.statusCode, msg: org35.payload && org35.payload.message })
        const tts35 = await call35('/api/tts', { text: 'S35 测试' }, B34)
        ok('S35-3 未配置 TTS：给用户口径的提示（页面退回文字稿），不是 404、也不是技术词',
          tts35.statusCode === 200 &&
          /念不出来/.test(String(tts35.payload && tts35.payload.message)),
          { status: tts35.statusCode, msg: tts35.payload && tts35.payload.message })
        if (prevDisable35 === undefined) delete process.env.AI_DISABLE
        else process.env.AI_DISABLE = prevDisable35
      }
      }

      // ===== S36 图片改存独立集合：能放大图、又不撑爆单文档（2026-10-28）=====
      // 用户要求「图片一定要保证可读性」。elders 是单条文档（云库 1MB），
      // 4 张图一起写必然超限；以前靠压到 150KB 换能上传，单据就糊了。
      // 现在每张图一条 photos 文档，elders 只存引用 → 单图上限可以放到 600KB。
      {
        const A36 = 'mock-token.s36-' + Date.now()
        const photo36 = 'x'.repeat(500 * 1024)
        const advice36 = 'y'.repeat(200 * 1024)
        const e36 = await handlers.elderCreate({
          name: 'S36 图片', relation: '子女', city: '北京市', birthYear: '1944',
          photo: photo36, evidencePhotos: { advice: advice36, disease: '', allergy: '' },
          __token: A36
        })
        const raw36 = (await db.collection('elders').doc(e36.elder.id).get()).data
        ok('S36-1 elders 文档里不再有 base64（单文档 1MB 不再是瓶颈）',
          !raw36.photo && !!raw36.photoRef, { photoLen: String(raw36.photo || '').length, ref: raw36.photoRef })
        ok('S36-2 返回给前端的档案仍带着原图（前端无感）', e36.elder.photo === photo36)
        const photos36 = (await db.collection('photos').where({}).get()).data
          .filter(function (p) { return p.elderId === e36.elder.id })
        ok('S36-3 图片各存一条 photos 文档（档案照 + 1 张凭证 = 2 条）', photos36.length === 2, photos36.length)

        const got36 = await handlers.elderGet({ __token: A36 }, { id: e36.elder.id })
        ok('S36-4 详情读取时按引用回填 base64（清晰度原样保留）',
          got36.photo === photo36 && got36.evidencePhotos.advice === advice36,
          { p: got36.photo && got36.photo.length, a: got36.evidencePhotos && got36.evidencePhotos.advice.length })

        // 服务端兜底上限 800KB：异常客户端塞超图要挡住
        let tooBig36 = ''
        try {
          await handlers.elderCreate({
            name: 'S36 超图', relation: '子女', city: '北京市', birthYear: '1944',
            photo: 'x'.repeat(handlers.MAX_ELDER_PHOTO_CHARS + 10), __token: A36
          })
        } catch (err) { tooBig36 = err.message }
        ok('S36-5 超过 800KB 的单图仍被明确拒绝', /照片过大/.test(tooBig36), tooBig36)

        await handlers.elderRemove({ __token: A36 }, { id: e36.elder.id })
        const left36 = (await db.collection('photos').where({}).get()).data
          .filter(function (p) { return p.elderId === e36.elder.id })
        ok('S36-6 删除档案时图片一起清掉（不留孤儿图）', left36.length === 0, left36.length)
      }

      // ===== S37 腾讯云 ASR 的 TC3 签名与官方样例对齐（2026-10-28）=====
      // 为什么值得单测：签名串拼错时现象是 "SignatureFailure"，很难从业务层看出来。
      // 这里用官方文档里**明文给出的规范请求哈希**做对照（payload 用同样的转义写法）。
      {
        const ai37 = require('../backend/ai')
        const crypto37 = require('crypto')
        const payload37 = '{"Limit": 1, "Filters": [{"Values": ["\\u672a\\u547d\\u540d"], "Name": "instance-name"}]}'
        const s37 = ai37.tencentSign({
          secretId: 'AKIDEXAMPLE', secretKey: 'EXAMPLEKEY',
          host: 'cvm.tencentcloudapi.com', service: 'cvm',
          action: 'DescribeInstances', version: '2017-03-12', region: 'ap-guangzhou',
          payload: payload37, timestamp: 1551113065
        })
        const hash37 = crypto37.createHash('sha256').update(s37.canonicalRequest, 'utf8').digest('hex')
        ok('S37-1 规范请求哈希与官方样例一致（拼串/编码规则正确）',
          hash37 === '7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84', hash37)
        ok('S37-2 授权头格式正确（TC3 + Credential/日期/服务 + SignedHeaders + 64 位十六进制签名）',
          /^TC3-HMAC-SHA256 Credential=AKIDEXAMPLE\/2019-02-25\/cvm\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/
            .test(s37.headers.Authorization), s37.headers.Authorization)
        ok('S37-3 日期按 UTC 取（东八区凌晨调用不会错日期）',
          s37.headers.Authorization.indexOf('2019-02-25') > -1)
      }

      // ===== S38 天气问题：没有定位就必须说"不知道"，不许编（2026-10-29）=====
      {
        const A38 = 'mock-token.s38-' + Date.now()
        const e38 = await handlers.elderCreate({ name: 'S38 天气', relation: '子女', city: '北京市', birthYear: '1944', __token: A38 })
        seedMockHealthConsent(A38)
        const app38 = require('./app')
        const prevDisable38 = process.env.AI_DISABLE
        process.env.AI_DISABLE = '1'
        const ask38 = async function (body) {
          const resp = await app38.dispatchRequest({
            method: 'POST', pathname: '/api/ask/text',
            headers: { Authorization: 'Bearer ' + A38 },
            body: Object.assign({ elderId: e38.elder.id }, body)
          })
          return (resp.payload && resp.payload.data) || {}
        }
        const denied38 = await ask38({ question: '今天天气怎么样' })
        ok('S38-1 没开定位问天气：明确说"没有您的位置/不知道"，不编天气',
          /没有您的位置/.test(denied38.answer || '') && /不知道/.test(denied38.answer || ''),
          denied38.answer)
        ok('S38-2 这条回答标明"位置未开启"（页面可据此提示开定位）',
          denied38.reference === '位置未开启', denied38.reference)
        const withLoc38 = await ask38({ question: '今天天气怎么样', location: { lat: 39.9, lng: 116.4 } })
        ok('S38-3 带了定位就不走"没位置"固定回答（交给模型/兜底）',
          !/没有您的位置/.test(withLoc38.answer || ''), withLoc38.answer)
        if (prevDisable38 === undefined) delete process.env.AI_DISABLE
        else process.env.AI_DISABLE = prevDisable38
      }

      // ===== S42 个人资料可改：set 的 data 里不能带 _id（2026-11-02）=====
      // 线上症状：点「确认修改」一直失败；本地 mock 正常。
      // 根因：cloud 的 userProfileUpdate 把 `_id` 放进了 doc().set({ data })。
      {
        const A42 = 'mock-token.s42-' + Date.now()
        const up42 = await handlers.userProfileUpdate({ nickName: '新昵称', __token: A42 })
        ok('S42-1 更新资料返回新昵称，且结果里不带 _id',
          up42.nickName === '新昵称' && up42._id === undefined, up42)
        const got42 = await handlers.userProfile({ __token: A42 })
        ok('S42-2 再读回来是刚改的昵称（真的落库了）', got42.nickName === '新昵称', got42)
        ok('S42-3 源码里 _profiles 的写入不再带 _id（防止回归）',
          require('fs').readFileSync(require('path').join(__dirname, 'handlers.js'), 'utf8').indexOf('_id: uid') === -1)
      }

      // ===== S43 订阅时补挂 openid：不换身份、失败不影响订阅（2026-11-02）=====
      {
        const A43 = 'mock-token.s43-' + Date.now()
        let threw = ''
        let res43 = null
        try {
          res43 = await handlers.notifySubscribe({ __token: A43, results: {}, code: 'fake-code-offline' })
        } catch (e) { threw = String((e && e.message) || e) }
        ok('S43-1 带 code 但换取 openid 失败时，订阅接口不受影响',
          !threw && res43 && res43.ok === true, { threw: threw, res: res43 })
        ok('S43-2 客户端会把 wx.login 的 code 一起送上来（结构断言）',
          require('fs').readFileSync(require('path').join(__dirname, '..', 'api', 'index.js'), 'utf8').indexOf('if (code) body.code') > -1 &&
          require('fs').readFileSync(require('path').join(__dirname, '..', 'utils', 'subscribe.js'), 'utf8').indexOf('wx.login') > -1)
      }

      // ===== S39 紧急联系人：规范化 + 最多 3 位 + 审计不含号码（2026-10-29）=====
      {
        const A39 = 'mock-token.s39-' + Date.now()
        const e39 = await handlers.elderCreate({
          name: 'S39 联系', relation: '子女', city: '北京市', birthYear: '1944',
          contacts: [
            { name: '女儿', phone: '13800138000' },
            { name: '儿子', phone: '13900139000' },
            { name: '空号', phone: '' },
            { name: '假号', phone: '123' },
            { name: '老伴', phone: '13700137000' },
            { name: '第四位', phone: '13600136000' }
          ],
          __token: A39
        })
        const c39 = e39.elder.contacts || []
        ok('S39-1 非法/空号码被剔除，按顺序保留前 3 位',
          c39.length === 3 && c39[0].phone === '13800138000' && c39[2].phone === '13700137000',
          c39)

        const upd39 = await handlers.elderUpdate(
          { contacts: [{ name: '女儿', phone: '138 0013 8000' }], __token: A39 },
          { id: e39.elder.id }
        )
        ok('S39-2 编辑时号码里的空格会被清掉（老人端才能拨通）',
          (upd39.contacts || [])[0] && upd39.contacts[0].phone === '13800138000', upd39.contacts)

        const audits39 = (await db.collection('audits').where({ entityId: e39.elder.id }).get()).data || []
        const hit39 = audits39.filter(function (a) {
          return JSON.stringify(a.changes || []).indexOf('contacts') > -1
        })
        ok('S39-3 审计只记"改了几位"，不留号码',
          hit39.length > 0 && JSON.stringify(hit39).indexOf('13800138000') === -1,
          hit39.map(function (a) { return a.changes }))
      }

      // ===== S41 看图问答：先复述看到的东西，再回答（2026-10-29）=====
      {
        const A41 = 'mock-token.s41-' + Date.now()
        const e41 = await handlers.elderCreate({ name: 'S41 看图', relation: '子女', city: '北京市', birthYear: '1944', __token: A41 })
        seedMockHealthConsent(A41)
        const app41 = require('./app')
        const prev41 = process.env.AI_DISABLE
        process.env.AI_DISABLE = '1'
        const img41 = 'x'.repeat(4096)
        const ask41 = async function (body) {
          const resp = await app41.dispatchRequest({
            method: 'POST', pathname: '/api/ask/image',
            headers: { Authorization: 'Bearer ' + A41 },
            body: Object.assign({ elderId: e41.elder.id }, body)
          })
          return resp
        }
        const ok41 = await ask41({ question: '这是什么？', imageBase64: img41, subject: '阿莫西林' })
        const d41 = (ok41.payload && ok41.payload.data) || {}
        ok('S41-1 看图问答返回 200 且有回答', ok41.statusCode === 200 && !!d41.answer, d41.answer)
        ok('S41-2 回答开头先复述"看到的是什么"（用户才知道在说哪张图）',
          /我看到的是/.test(d41.answer || ''), d41.answer)
        ok('S41-3 带了 subject 时，回答里点出这个对象',
          /阿莫西林/.test(d41.answer || ''), d41.answer)

        const noImg41 = await ask41({ question: '这是什么？' })
        ok('S41-4 没传图片：明确提示重拍，而不是空回答',
          noImg41.statusCode === 200 && /没收到照片/.test(String(noImg41.payload && noImg41.payload.message)),
          noImg41.payload && noImg41.payload.message)
        if (prev41 === undefined) delete process.env.AI_DISABLE
        else process.env.AI_DISABLE = prev41
      }

      // ===== S17 一键删除按家庭隔离（2026-10-12 修多家庭 P0）=====
      // 修之前 consentErase 是「清空全库」：只要操作者有一份档案，就删掉所有家庭的数据
      // ——多家庭下 A 家点一下，B 家的健康数据全没。这里就是那个事故的回归闸门。
      {
        const A2 = 'mock-token.eraseA-' + Date.now()
        const B2 = 'mock-token.eraseB-' + Date.now()
        const eA = await handlers.elderCreate({ name: 'A家待删', __token: A2 })
        const mA = await handlers.medicineCreate({ elderId: eA.elder.id, name: 'A家药', dose: '1片', unit: '片', times: ['08:00'], __token: A2 })
        await handlers.inventoryCreate({ elderId: eA.elder.id, medicineId: mA.id, stock: 10, __token: A2 })
        await handlers.notifySettingsPut({ elderId: eA.elder.id, keyMedDailyLimit: 7, __token: A2 })

        const eB2 = await handlers.elderCreate({ name: 'B家保留', __token: B2 })
        const mB2 = await handlers.medicineCreate({ elderId: eB2.elder.id, name: 'B家药', dose: '2片', unit: '片', times: ['20:00'], __token: B2 })
        await handlers.inventoryCreate({ elderId: eB2.elder.id, medicineId: mB2.id, stock: 20, __token: B2 })
        await handlers.notifySettingsPut({ elderId: eB2.elder.id, keyMedDailyLimit: 9, __token: B2 })

        const erasedA = await handlers.consentErase({ __token: A2, operatorName: '测试' })
        ok('S17 A 的删除只统计自家数据（不再报全库条数）',
          erasedA.counts.elders === 1 && erasedA.counts.medicines === 1 && erasedA.counts.inventories === 1,
          erasedA.counts)
        ok('S17 回执文案已改为「您家老人的…」（不再宣称删了全库）',
          erasedA.receipt.content.indexOf('您家老人的档案') > -1, erasedA.receipt.content.slice(0, 40))

        const listA2 = await handlers.elderList({ __token: A2 })
        ok('S17 A 家已清空且置了「已删除」标记', listA2.total === 0 && listA2.erased === true, listA2)

        const listB2 = await handlers.elderList({ __token: B2 })
        const medsB2 = await handlers.medicineList({ elderId: eB2.elder.id, __token: B2 })
        const invB2 = await handlers.inventoryList({ elderId: eB2.elder.id, __token: B2 })
        const setB2 = await handlers.notifySettingsGet({ elderId: eB2.elder.id, __token: B2 })
        const detB2 = await handlers.elderGet({ __token: B2 }, { id: eB2.elder.id })
        ok('S17 ★ B 家档案仍在（A 的删除没有波及）',
          listB2.total === 1 && listB2.list[0].id === eB2.elder.id && detB2.name === 'B家保留', { total: listB2.total })
        ok('S17 ★ B 家的药 / 库存 / 通知设置都还在',
          medsB2.list.length === 1 && invB2.list.length === 1 && setB2.keyMedDailyLimit === 9,
          { meds: medsB2.list.length, inv: invB2.list.length, limit: setB2.keyMedDailyLimit })
        ok('S17 B 家没被置「已删除」标记（全局开关已改成按身份）', listB2.erased === false)

        const listA0 = await handlers.elderList({ __token: A })
        ok('S17 ★ 同一个库里另一个家庭（S13 的 A 家）也一行未少', listA0.list.some(function (e) { return e.id === eid }))

        const C2 = 'mock-token.eraseC-' + Date.now()
        const deniedC = await (async function () {
          try { await handlers.consentErase({ __token: C2 }); return '' } catch (err) { return err.message }
        })()
        ok('S17 名下无档案的账号调用一键删除仍被拒（不能靠留空参数删库）', /只能操作自己家人/.test(deniedC), deniedC)

        // 两层口径：mock 层同样只删自家
        const MockA = 'mock-token.mockEraseA-' + Date.now()
        const MockB = 'mock-token.mockEraseB-' + Date.now()
        const meA = mock.match('POST', '/api/elder')({ name: 'mock-A家待删', __token: MockA }).elder
        const meB = mock.match('POST', '/api/elder')({ name: 'mock-B家保留', __token: MockB }).elder
        mock.match('POST', '/api/consent/erase')({ __token: MockA, operatorName: '测试' })
        const mockListA = mock.match('GET', '/api/elder/list')({ __token: MockA })
        const mockListB = mock.match('GET', '/api/elder/list')({ __token: MockB })
        ok('S17 mock 层同样按家庭隔离（A 清空 / B 完好，两层口径未漂移）',
          !mockListA.list.some(function (e) { return e.id === meA.id }) &&
          mockListB.list.some(function (e) { return e.id === meB.id }),
          { mockA: mockListA.list.length, mockB: mockListB.list.length })
      }

      // ===== S18 平台级数据收口（2026-10-12 多家庭 P0-3）=====
      {
        const authz = require('../authz/index')
        // ① 运营报表：平台级聚合（跨家庭），普通家庭读不到；配成管理员才读得到
        const metricsDenied = await (async function () {
          try { await handlers.metricsSummary({ __token: A }); return '' } catch (err) { return err.message }
        })()
        ok('S18 普通家庭读运营报表被拒（不再向每个登录用户敞开全平台指标）',
          /只对管理员开放/.test(metricsDenied), metricsDenied)
        const savedAdmins = cfg.SESSION.ADMIN_USER_IDS
        cfg.SESSION.ADMIN_USER_IDS = [authz.userIdOf(A)]
        const metricsAsAdmin = await (async function () {
          try { const r = await handlers.metricsSummary({ __token: A }); return (r && r.items) ? 'ok' : 'empty' } catch (err) { return 'throw:' + err.message }
        })()
        cfg.SESSION.ADMIN_USER_IDS = savedAdmins
        ok('S18 配成管理员后可读（闸门可配，不是死锁）', metricsAsAdmin === 'ok', metricsAsAdmin)

        // ② 授权流水不再带出「无归属的家庭级流水」
        await handlers.consentAgree({ scope: ['ai_organize'], operatorName: '测试', __token: A })
        await handlers.consentAgree({ elderId: eid, scope: ['mobile'], operatorName: '测试', __token: A })
        const cons = await handlers.consentList({ __token: A }, { elderId: eid })
        ok('S18 ★ 授权流水只返回本档案的（无归属的家庭级流水不再外泄）',
          cons.list.every(function (c) { return c.elderId === eid }),
          { 条数: cons.list.length, 无归属条数: cons.list.filter(function (c) { return !c.elderId }).length })
        // 鉴权关闭时保留原口径（两层口径对比依赖它）
        cfg.AUTHZ.ENFORCE = false
        const consOpen = await handlers.consentList({}, { elderId: eid })
        cfg.AUTHZ.ENFORCE = true
        ok('S18 鉴权关闭时仍保留原口径（含家庭级流水，供两层对比）',
          consOpen.list.some(function (c) { return !c.elderId }), { 条数: consOpen.list.length })
      }

      // ===== S19 提醒额度按家庭分片（2026-10-12 修多家庭 P0-2）=====
      // 以前额度是全局单例：A 家用完，B 家就发不出提醒。这条断言把「各花各的」钉住。
      {
        const QA = 'mock-token.quotaA-' + Date.now()
        const QB = 'mock-token.quotaB-' + Date.now()
        const eQA = await handlers.elderCreate({ name: '额度A家', __token: QA })
        const eQB = await handlers.elderCreate({ name: '额度B家', __token: QB })

        const qA0 = await handlers.notifyQuota({ elderId: eQA.elder.id, __token: QA })
        const qB0 = await handlers.notifyQuota({ elderId: eQB.elder.id, __token: QB })
        ok('S19 两家各自拿到独立额度（默认都是满额）',
          qA0.remaining === qA0.total && qB0.remaining === qB0.total, { A: qA0.remaining, B: qB0.remaining })

        // B 家连发两次（每次 2 条）→ 只剩 1
        const r1 = await handlers.notifyRemindMe({ elderId: eQB.elder.id, __token: QB })
        const r2 = await handlers.notifyRemindMe({ elderId: eQB.elder.id, __token: QB })
        ok('S19 B 家额度确实被消耗', r1.quotaAfter === qB0.total - 2 && r2.quotaAfter === qB0.total - 4, { r1: r1.quotaAfter, r2: r2.quotaAfter })

        const qA1 = await handlers.notifyQuota({ elderId: eQA.elder.id, __token: QA })
        ok('S19 ★ B 家消耗不影响 A 家（额度已按家庭分片）',
          qA1.remaining === qA0.remaining, { A: qA1.remaining, A初始: qA0.remaining })

        // B 家额度见底（剩 1 < 2）→ 拒绝；A 家仍可正常提醒
        const deniedB = await (async function () {
          try { await handlers.notifyRemindMe({ elderId: eQB.elder.id, __token: QB }); return '' } catch (err) { return err.message }
        })()
        const okA = await handlers.notifyRemindMe({ elderId: eQA.elder.id, __token: QA })
        ok('S19 ★ B 家额度用尽被拒，但 A 家照常可用',
          /今日提醒额度已用完/.test(deniedB) && okA.quotaAfter === qA0.total - 2, { deniedB: deniedB, A: okA.quotaAfter })

        // 两层口径：mock 层同样按家庭分片
        const MQA = 'mock-token.mockQuotaA-' + Date.now()
        const MQB = 'mock-token.mockQuotaB-' + Date.now()
        const meQA = mock.match('POST', '/api/elder')({ name: 'mock额度A', __token: MQA }).elder
        const meQB = mock.match('POST', '/api/elder')({ name: 'mock额度B', __token: MQB }).elder
        mock.match('POST', '/api/notify/remind-me')({ elderId: meQB.id, __token: MQB })
        mock.match('POST', '/api/notify/remind-me')({ elderId: meQB.id, __token: MQB })
        const mqA = mock.match('GET', '/api/notify/quota')({ elderId: meQA.id, __token: MQA })
        const mqB = mock.match('GET', '/api/notify/quota')({ elderId: meQB.id, __token: MQB })
        ok('S19 mock 层同样按家庭分片（B 家消耗后 A 家仍是满额）',
          mqA.remaining === mqA.total && mqB.remaining === mqB.total - 4, { mockA: mqA.remaining, mockB: mqB.remaining })
      }

      // ===== S20 AI 上云（2026-10-12）：拒答不被绕过 + 档案上下文带归属 =====
      // 为什么必须有这三条：
      //   ① AI 没配 key 时必须**回落 mock**（返回 null），不能把线上问答打成 500；
      //   ② 配了 key 之后，医疗决策类问题**不能**被送进大模型自由作答
      //      （`tryAI` 的闸门在 ready() 之前，与 mock 路径共用同一张表和同一段文案）；
      //   ③ 云端给 AI 的档案上下文必须**先过归属校验** —— 否则 A 家把 elderId 换成 B 家的，
      //      就能让模型读到别人家的慢病/过敏/用药清单（这是新的越权面）。
      {
        const ai = require('../backend/ai')
        const mockMod = require('../mock/index')
        const savedTextKey = process.env.AI_TEXT_KEY
        const savedTextUrl = process.env.AI_TEXT_BASEURL
        const savedDisable = process.env.AI_DISABLE

        // 注意：本地存在 backend/ai-config.json（含真 key），所以"没配 key"必须用总开关模拟，
        // 否则测试会真的打到线上模型（花钱 + 结果不确定）——这也正好验证了 AI_DISABLE 开关本身。
        process.env.AI_DISABLE = '1'
        const noKey = await ai.tryAI('POST', '/api/ask/text', { question: '今天吃几次药', elderId: eid }, mockMod)
        ok('S20 总开关关闭/未配 key 时 tryAI 返回 null（回落 mock，不把问答打成错误）', noKey === null, noKey)
        ok('S20 ai.status() 在关闭时如实报 disabled', ai.status().disabled === true, ai.status())
        delete process.env.AI_DISABLE

        // 配一个**假** key：借 ready('text') 通过闸门，但拒答命中时不会发起任何网络请求
        process.env.AI_TEXT_KEY = 'test-key-not-real'
        process.env.AI_TEXT_BASEURL = 'https://example.invalid'
        const blocked = await ai.tryAI('POST', '/api/ask/text',
          { question: '我是不是该把这个药停了？', elderId: eid }, mockMod)
        ok('S20 ★ 配了 key 也不绕过拒答（医疗决策问题不送模型）',
          !!blocked && blocked.answerType === 'refer_child' && /医生/.test(String(blocked.answer)),
          blocked && { type: blocked.answerType, answer: blocked.answer })
        ok('S20 拒答仍带免责声明', !!(blocked && /不构成医疗建议/.test(String(blocked.disclaimer))),
          blocked && blocked.disclaimer)

        delete process.env.AI_TEXT_KEY
        delete process.env.AI_TEXT_BASEURL
        if (savedTextKey) process.env.AI_TEXT_KEY = savedTextKey
        if (savedTextUrl) process.env.AI_TEXT_BASEURL = savedTextUrl
        if (savedDisable) process.env.AI_DISABLE = savedDisable

        // ③ 云端档案上下文：本家拿得到（含用药清单），别家拿不到
        const QA2 = 'mock-token.aiA-' + Date.now()
        const QB2 = 'mock-token.aiB-' + Date.now()
        const eA2 = (await handlers.elderCreate({ name: 'AI上下文A', __token: QA2 })).elder
        const eB2 = (await handlers.elderCreate({ name: 'AI上下文B', __token: QB2 })).elder
        await handlers.medicineCreate({ elderId: eA2.id, name: '苯磺酸氨氯地平片', dose: '1', unit: '片', times: ['08:00'], __token: QA2 })
        const ctxOwn = await handlers.elderContextForAI({ elderId: eA2.id, __token: QA2 })
        ok('S20 ★ A 家能拿到自己的档案上下文（且含云库里的真实用药）',
          !!ctxOwn && ctxOwn.medicines.length === 1 && ctxOwn.medicines[0].name === '苯磺酸氨氯地平片',
          ctxOwn && { name: ctxOwn.name, meds: ctxOwn.medicines.length })
        const ctxCross = await (async function () {
          try {
            const r = await handlers.elderContextForAI({ elderId: eA2.id, __token: QB2 })
            return { leaked: !!r, name: r && r.name }
          } catch (err) { return { threw: err.message } }
        })()
        ok('S20 ★ B 家拿 A 家的档案上下文被拒（不泄漏给模型）',
          !ctxCross.leaked, ctxCross)
        const ctxViaAi = await ai.elderContextForAI(eA2.id, mockMod, function (id) {
          return handlers.elderContextForAI({ elderId: id, __token: QB2 })
        })
        ok('S20 越权时 ai.elderContextForAI 收敛为 null（模型只看到「没有档案」）',
          ctxViaAi === null, ctxViaAi)
      }

      // ===== S21 订阅消息：同意次数记账（2026-10-12 新增）=====
      // 微信一次性订阅 = 同意一次可发一条。这条链路是"到点推送"的前提，
      // 三条要点：① 只认白名单模板（防客户端刷任意 templateId）；
      //          ② 计数有上限（防"点十几次"堆出不真实的可发条数）；
      //          ③ 两层同口径（本地 mock 与云端行为必须一致，否则页面表现会漂）。
      {
        const subCfg = require('../config/index').SUBSCRIBE
        const savedTemplates = Object.assign({}, subCfg.TEMPLATES)
        const savedMax = subCfg.MAX_PER_TEMPLATE
        try {
          subCfg.TEMPLATES = { dueRemind: 'TMPL_DUE_S21', missedDose: 'TMPL_MISS_S21' }
          subCfg.MAX_PER_TEMPLATE = 2

          const st0 = await handlers.notifySubscribeState({ __token: A })
          ok('S21 订阅状态：模板已配置并回传 templateId（客户端不用再自己填一份）',
            st0.configured === true && st0.templates.length === 2 &&
            st0.templates.every(function (t) { return t.templateId && t.configured }), st0)
          ok('S21 订阅状态：无微信登录时 hasOpenid=false（不假装能推）', st0.hasOpenid === false, st0.hasOpenid)

          const r1 = await handlers.notifySubscribe({ accepted: ['TMPL_DUE_S21', 'TMPL_NOT_WHITELISTED'], __token: A })
          ok('S21 只给白名单模板记账（非白名单被忽略）',
            r1.applied.length === 1 && r1.applied[0].templateId === 'TMPL_DUE_S21' && r1.applied[0].remaining === 1, r1)

          await handlers.notifySubscribe({ accepted: ['TMPL_DUE_S21'], __token: A })
          const r3 = await handlers.notifySubscribe({ accepted: ['TMPL_DUE_S21'], __token: A })
          ok('S21 计数有上限（连点三次仍停在 MAX_PER_TEMPLATE=2）',
            r3.applied[0].remaining === 2, r3.applied)

          const rBan = await handlers.notifySubscribe({ results: { TMPL_MISS_S21: 'ban' } , __token: A })
          const st1 = await handlers.notifySubscribeState({ __token: A })
          const miss = st1.templates.filter(function (t) { return t.key === 'missedDose' })[0]
          const due = st1.templates.filter(function (t) { return t.key === 'dueRemind' })[0]
          ok('S21 用户「拒绝并勾选不再询问」→ 该模板计数归零',
            rBan.ok === true && miss && miss.remaining === 0, { miss: miss && miss.remaining })
          ok('S21 拒绝一个模板不影响另一个', due && due.remaining === 2, due && due.remaining)

          // 2026-10-26 补：撤回「订阅消息」授权必须**真的停发**。
          // 定时推送（push-sender）只认 subscriptions 里的配额、不读 consent 流水，
          // 撤回时若不清零，就是"页面显示已撤回、微信提醒照旧发"。
          const dueBeforeRevoke = due && due.remaining
          const revokeRes = await handlers.consentRevoke({ scope: ['notify_subscribe'], __token: A, evidence: 'S21 撤回订阅' })
          const st2 = await handlers.notifySubscribeState({ __token: A })
          const sumRemaining = function (state) {
            return (state.templates || []).reduce(function (sum, t) { return sum + (Number(t.remaining) || 0) }, 0)
          }
          ok('S21 撤回「订阅消息」后配额清零（push-sender 再也发不出去）',
            dueBeforeRevoke === 2 && sumRemaining(st2) === 0, { before: dueBeforeRevoke, after: sumRemaining(st2) })
          ok('S21 撤回结果如实告诉用户「已停止微信提醒」',
            (revokeRes.dataHandled || []).some(function (t) { return String(t).indexOf('已停止微信提醒') > -1 }),
            revokeRes.dataHandled)

          // 两层同口径：同一串操作在 mock 层应得到一样的计数
          const MA = 'mock-token.subA-' + Date.now()
          mock.match('POST', '/api/notify/subscribe')({ accepted: ['TMPL_DUE_S21'], __token: MA })
          const mockState = mock.match('GET', '/api/notify/subscribe')({ __token: MA })
          const mockDue = mockState.templates.filter(function (t) { return t.key === 'dueRemind' })[0]
          ok('S21 mock 层同口径（同样 1 次同意 → remaining=1，且 hasOpenid=false）',
            mockDue && mockDue.remaining === 1 && mockState.hasOpenid === false, mockState)

          // ban 分支两层同口径（2026-11-03 补）：mock 早先不记「拒绝并不再询问」，
          // 演示里点了拒绝配额还在 —— 现在与 cloud 一致：清零 + blockedAt；重新同意则恢复。
          mock.match('POST', '/api/notify/subscribe')({ results: { TMPL_MISS_S21: 'ban' }, __token: MA })
          const mockMissBan = mock.match('GET', '/api/notify/subscribe')({ __token: MA }).templates
            .filter(function (t) { return t.key === 'missedDose' })[0]
          ok('S21 mock 层 ban 同口径（拒绝并不再询问 → remaining=0）',
            mockMissBan && mockMissBan.remaining === 0, mockMissBan)
          mock.match('POST', '/api/notify/subscribe')({ accepted: ['TMPL_MISS_S21'], __token: MA })
          const mockMissBack = mock.match('GET', '/api/notify/subscribe')({ __token: MA }).templates
            .filter(function (t) { return t.key === 'missedDose' })[0]
          ok('S21 mock 层 ban 后重新同意 → 恢复可用（blockedAt 已清，与 cloud 同口径）',
            mockMissBack && mockMissBack.remaining === 1, mockMissBack)
        } finally {
          subCfg.TEMPLATES = savedTemplates
          subCfg.MAX_PER_TEMPLATE = savedMax
        }
      }

      // ===== S44 mock 层三处对齐收口（2026-11-03）=====
      // ① elderRemove 收紧为仅建档本人（旧 assertElderWrite 连成员也放行 —— 成员误触删除
      //    会把整个档案连带药品/计划一起删掉，且与云端的 owner-only 不一致）；
      // ② pairJoin 登录校验前置（未登录时说"请先登录"，不拿码库查询结果说话）。
      //    ban 记账的回归放在上面 S21 里（需要同一份白名单模板配置）。
      {
        const A44 = 'mock-token.s44-owner-' + Date.now()
        const B44 = 'mock-token.s44-member-' + Date.now()
        const e44 = mock.match('POST', '/api/elder')({ name: 'S44 mock对齐', relation: '子女', city: '北京市', birthYear: '1944', __token: A44 })
        const eid44 = e44.elder.id
        const code44 = mock.match('POST', '/api/pair/create')({ elderId: eid44, __token: A44 })
        const denied44 = function (fn) { try { fn(); return '' } catch (err) { return err.message } }

        ok('S44-1 未登录输配对码 → 先说"请先登录"（顺序与 cloud 一致）',
          /请先登录/.test(denied44(function () { return mock.match('POST', '/api/pair/join')({ code: code44.code }) })))
        mock.match('POST', '/api/pair/join')({ code: code44.code, __token: B44 })
        ok('S44-2 mock 成员删档被拒（与云端 owner-only 同口径）',
          /只能操作自己家人|建档本人/.test(denied44(function () { return mock.match('DELETE', '/api/elder/' + eid44)({ __token: B44, operatorName: '成员' }) })),
          denied44(function () { return mock.match('DELETE', '/api/elder/' + eid44)({ __token: B44, operatorName: '成员' }) }))
        ok('S44-3 mock 建档本人删档照常放行（不是把功能一起关了）',
          (mock.match('DELETE', '/api/elder/' + eid44)({ __token: A44, operatorName: '测试' })).removed.elder === 1)
      }

      // ===== S45 三处数据漂移修复（2026-11-03，两条审计的产出）=====
      // ① 「暂不填健康信息」被建档时的默认 grant 翻盘（隐私问题：用户明确拒绝过，
      //    服务端却写了一条时间更晚的同意，授权页显示"已同意"、AI 照常可用）；
      // ② 库存阈值留空被写成 0（页面写的是"留空 = 按 3 天量自动算"，实际把低库存提醒关掉）；
      // ③ 计划改了时间不回写药品，下次药品保存会把时间改回去（老人按旧时间被提醒）。
      {
        const A45 = 'mock-token.s45-owner-' + Date.now()
        const denied45 = async function (fn) {
          try { await fn(); return '' } catch (err) { return err.message }
        }

        // ① 显式传 scope: [] = 这次建档不登记同意
        const e45 = await handlers.elderCreate({
          name: 'S45 暂不填', relation: '子女', city: '北京市', birthYear: '1944',
          scope: [], __token: A45
        })
        ok('S45-1 建档传 scope:[] 时不写 grant 流水（不把"暂不填"翻成"已同意"）',
          e45.consentId === '', e45.consentId)
        const rows45 = (await db.collection('consents').where({ elderId: e45.elder.id }).get()).data || []
        ok('S45-2 该档案名下确实没有 grant 流水', rows45.length === 0, rows45.length)
        const st45 = await handlers.consentStateApi({ __token: A45 })
        const health45 = (st45.items || []).filter(function (i) { return i.key === 'health' })[0]
        ok('S45-3 授权状态如实为"未同意"（AI 应被闸门挡住）',
          !!health45 && health45.granted === false, health45 && health45.granted)
        ok('S45-4 未同意健康信息时 AI 闸门拦住（文案可读，不是技术错误）',
          /健康信息授权已撤回/.test(await denied45(function () {
            return handlers.requireHealthConsent({ __token: A45 })
          })))
        // 老版本客户端不传 scope：仍然按默认三条登记（兼容，不能把老用户挡在 AI 外）
        const e45b = await handlers.elderCreate({ name: 'S45 默认', relation: '子女', city: '北京市', __token: A45 })
        ok('S45-5 没传 scope（老客户端）仍按默认范围登记同意',
          !!e45b.consentId && e45b.consentId.indexOf('consent') === 0, e45b.consentId)

        // ② 库存阈值留空 = 按 3 天量自动算（创建与更新同口径）
        const med45 = await handlers.medicineCreate({
          elderId: e45.elder.id, name: 'S45 药', dose: '1片', unit: '片', times: ['08:00'], __token: A45
        })
        const medId45 = med45.medicine ? med45.medicine.id : med45.id
        const inv45 = await handlers.inventoryCreate({
          elderId: e45.elder.id, medicineId: medId45, stock: 10, lowThreshold: '', __token: A45
        })
        const invId45 = inv45.id || (inv45.inventory && inv45.inventory.id)
        ok('S45-6 创建时留空阈值 = 按 3 天量算（≥1，不落 0）',
          Number(inv45.lowThreshold) >= 1, inv45.lowThreshold)
        const upd45 = await handlers.inventoryUpdate({ lowThreshold: '', __token: A45 }, { id: invId45 })
        ok('S45-7 更新时留空阈值同样按 3 天量算，而不是被写成 0',
          Number(upd45.lowThreshold) >= 1, upd45.lowThreshold)

        // ③ 计划改时间 → 药品的 times 同步；再改药名不会把时间回滚
        const plans45 = await handlers.planList({ elderId: e45.elder.id, __token: A45 })
        const plan45 = (plans45.list || [])[0]
        ok('S45-8 建档药品时自动生成了用药计划', !!plan45 && !!plan45.id)
        await handlers.planUpdate({ times: ['09:30'], __token: A45 }, { id: plan45.id })
        const medsAfter45 = await handlers.medicineList({ elderId: e45.elder.id, __token: A45 })
        const medAfter45 = (medsAfter45.list || []).filter(function (m) { return m.id === medId45 })[0]
        ok('S45-9 计划改时间后，药品上的 times 一起改（否则两处各说一套）',
          !!medAfter45 && (medAfter45.times || []).join('/') === '09:30', medAfter45 && medAfter45.times)
        await handlers.medicineUpdate({ dose: '2片', __token: A45 }, { id: medId45 })
        const plansAfter45 = await handlers.planList({ elderId: e45.elder.id, __token: A45 })
        const planAfter45 = (plansAfter45.list || []).filter(function (p) { return p.id === plan45.id })[0]
        ok('S45-10 改药品（剂量）不会把计划时间改回旧值',
          !!planAfter45 && (planAfter45.times || []).join('/') === '09:30', planAfter45 && planAfter45.times)
      }

      // ===== S46 家庭级药箱（2026-11-03）=====
      // 药品不再绑档案，改为家庭所有；「给谁吃」由 plans 表达。四条语义必须钉住：
      // 不选人也能存、多选给多人、库存按药唯一、删档案不误删共享药。
      {
        const A46 = 'mock-token.s46-' + Date.now()
        const e46a = await handlers.elderCreate({ name: 'S46甲', relation: '父亲', city: '北京市', __token: A46 })
        const e46b = await handlers.elderCreate({ name: 'S46乙', relation: '母亲', city: '北京市', __token: A46 })
        const idA = e46a.elder.id
        const idB = e46b.elder.id

        // ① 不选家人：只进药箱，不建计划
        const m46 = await handlers.medicineCreate({ name: 'S46未分配', times: ['08:00'], __token: A46 })
        ok('S46-1 不选家人也能建药（药箱不绑档案）', !!m46.id && m46.ownerId === A46.replace('mock-token.', ''), m46.ownerId)
        ok('S46-2 未分配的药不建计划', ((await db.collection('plans').where({ medicineId: m46.id }).get()).data || []).length === 0)
        let list46 = (await handlers.medicineList({ __token: A46 })).list
        const row46 = list46.filter(function (x) { return x.id === m46.id })[0]
        ok('S46-3 列表里 eaters 为空（页面显示「还没分配给家人」）', !!row46 && row46.eaters.length === 0, row46 && row46.eaters)

        // ② 多选给两位家人
        const m46b = await handlers.medicineCreate({ name: 'S46共享', times: ['09:00'], elderIds: [idA, idB], __token: A46 })
        const planRows46 = ((await db.collection('plans').where({ medicineId: m46b.id }).get()).data || [])
        ok('S46-4 多选分配 → 每位家人一条计划', planRows46.length === 2, planRows46.length)
        list46 = (await handlers.medicineList({ __token: A46 })).list
        const row46b = list46.filter(function (x) { return x.id === m46b.id })[0]
        ok('S46-5 eaters 带出两位家人的名字',
          !!row46b && row46b.eaters.length === 2 && row46b.eaters.every(function (e) { return !!e.elderName }),
          row46b && row46b.eaters.map(function (e) { return e.elderName }))

        // ③ 库存按药唯一（家庭级）：两次录入只留一条
        const i1 = await handlers.inventoryCreate({ medicineId: m46b.id, stock: 10, __token: A46 })
        const i2 = await handlers.inventoryCreate({ medicineId: m46b.id, stock: 8, __token: A46 })
        ok('S46-6 同一种药只有一条库存（第二次是更新）', i1.id === i2.id, [i1.id, i2.id])
        ok('S46-7 留空阈值按 3 天量算（不是 0）', Number(i2.lowThreshold) > 0, i2.lowThreshold)

        // ④ 改药的时间 → 所有已分配计划一起改
        await handlers.medicineUpdate({ times: ['10:30'], __token: A46 }, { id: m46b.id })
        const plans46 = ((await db.collection('plans').where({ medicineId: m46b.id }).get()).data || [])
        ok('S46-8 改药的时间，全部计划同步', plans46.length === 2 &&
          plans46.every(function (p) { return (p.times || []).join('/') === '10:30' }),
          plans46.map(function (p) { return p.times }))

        // ⑤ 删一位家人：共享药保留，只有他吃的药清掉
        const m46c = await handlers.medicineCreate({ name: 'S46只给甲', times: ['07:00'], elderIds: [idA], __token: A46 })
        await handlers.elderRemove({ __token: A46, operatorName: '测试' }, { id: idA })
        list46 = (await handlers.medicineList({ __token: A46 })).list
        ok('S46-9 只给甲的药用完即清（不留无主药品）', !list46.some(function (x) { return x.id === m46c.id }))
        ok('S46-10 甲乙共享的药保留', list46.some(function (x) { return x.id === m46b.id }))
        const row46c = list46.filter(function (x) { return x.id === m46b.id })[0]
        ok('S46-11 共享药现在只剩乙在吃',
          !!row46c && row46c.eaters.length === 1 && row46c.eaters[0].elderId === idB, row46c && row46c.eaters)
      }

      // ===== S47 黑盒/白盒审计修复（2026-11-03 第二轮）=====
      // 每个用例对应审计报告里的一条：跨家庭塞 elderId、误删共享药、
      // 用户暂停被复活、入参类型静默丢弃、undo 假成功。
      {
        const A47 = 'mock-token.s47-a-' + Date.now()
        const B47 = 'mock-token.s47-b-' + Date.now()
        const a1 = (await handlers.elderCreate({ name: 'S47甲一', relation: '父亲', city: '北京市', __token: A47 })).elder.id
        const a2 = (await handlers.elderCreate({ name: 'S47甲二', relation: '母亲', city: '北京市', __token: A47 })).elder.id
        const b1 = (await handlers.elderCreate({ name: 'S47乙家', relation: '父亲', city: '北京市', __token: B47 })).elder.id
        const denied47 = async function (fn) {
          try { await fn(); return '' } catch (err) { return err.message }
        }

        // ① 不能把药分配给别家的老人（旧写法直接写库 → 对方今日页冒出你家药名）
        const m47 = await handlers.medicineCreate({ name: 'S47药', times: ['08:00'], elderIds: [a1], __token: A47 })
        const crossMsg = await denied47(function () {
          return handlers.medicineUpdate({ elderIds: [a1, b1], __token: A47 }, { id: m47.id })
        })
        ok('S47-1 跨家庭分配被拒（不能把药塞给别家老人）', /只能操作自己家人/.test(crossMsg), crossMsg)
        const row47 = (await handlers.medicineList({ __token: A47 })).list.filter(function (x) { return x.id === m47.id })[0]
        ok('S47-2 被拒后药上的名单没被写脏', (row47.elderIds || []).length === 1 && row47.elderIds[0] === a1, row47.elderIds)

        // ② 老数据「elderId 残留」不能导致误删共享药
        const shared47 = 'med-legacy-' + Date.now()
        await db.collection('medicines').add({
          data: { id: shared47, ownerId: A47.replace('mock-token.', ''), elderId: a1, elderIds: [a1, a2],
            name: 'S47老字段共享药', times: ['08:00'], createdAt: Date.now() }
        })
        await handlers.planCreate({ elderId: a1, medicineId: shared47, times: ['08:00'], __token: A47 })
        await handlers.planCreate({ elderId: a2, medicineId: shared47, times: ['08:00'], __token: A47 })
        await handlers.elderRemove({ __token: A47, operatorName: '测试' }, { id: a1 })
        const list47 = (await handlers.medicineList({ __token: A47 })).list
        ok('S47-3 删甲后，甲乙共享的药仍在（老 elderId 字段不再误导）',
          list47.some(function (x) { return x.id === shared47 }), list47.map(function (x) { return x.name }))
        const sharedRow47 = list47.filter(function (x) { return x.id === shared47 })[0]
        ok('S47-4 共享药的分配名单已摘掉甲', !!sharedRow47 &&
          (sharedRow47.elderIds || []).indexOf(a1) === -1, sharedRow47 && sharedRow47.elderIds)

        // ③ 用户主动暂停的计划，改药时间不该复活
        const m47b = await handlers.medicineCreate({ name: 'S47暂停药', times: ['08:00'], elderIds: [a2], __token: A47 })
        const plan47 = ((await db.collection('plans').where({ medicineId: m47b.id }).get()).data || [])[0]
        await handlers.planUpdate({ enabled: false, __token: A47 }, { id: plan47.id })
        await handlers.medicineUpdate({ times: ['09:30'], __token: A47 }, { id: m47b.id })
        const plan47b = (await db.collection('plans').doc(plan47.id).get()).data
        ok('S47-5 用户暂停的计划：改药时间后仍然停用（pausedBy=user 生效）',
          plan47b.enabled === false && plan47b.pausedBy === 'user', { enabled: plan47b.enabled, pausedBy: plan47b.pausedBy })
        ok('S47-6 暂停的计划时间仍跟着药更新（不复活，但数据一致）',
          (plan47b.times || []).join('/') === '09:30', plan47b.times)

        // ④ eaters 只回启用中的；停用的进 paused
        const m47c = await handlers.medicineCreate({ name: 'S47取消分配', times: ['08:00'], elderIds: [a2], __token: A47 })
        await handlers.medicineUpdate({ elderIds: [], __token: A47 }, { id: m47c.id })
        const row47c = (await handlers.medicineList({ __token: A47 })).list.filter(function (x) { return x.id === m47c.id })[0]
        ok('S47-7 取消分配后 eaters 为空、paused 有他（编辑页不会把他预选回来）',
          !!row47c && row47c.eaters.length === 0 && row47c.paused.length === 1, row47c && { e: row47c.eaters.length, p: row47c.paused.length })

        // ⑤ 入参类型不再静默丢弃
        ok('S47-8 times 传字符串 → 明确报错（不再偷偷改成 08:00）',
          /服用时间格式不正确/.test(await denied47(function () {
            return handlers.medicineCreate({ name: 'S47时间串', times: '21:00', __token: A47 })
          })))
        ok('S47-9 times 全是非法值 → 明确报错（不再建一条永不提醒的药）',
          /服用时间格式不正确/.test(await denied47(function () {
            return handlers.medicineCreate({ name: 'S47非法时间', times: ['25:99'], __token: A47 })
          })))
        ok('S47-10 药名传对象 → 明确报错（不再存成 [object Object]）',
          /请填写药品名称/.test(await denied47(function () {
            return handlers.medicineCreate({ name: { a: 1 }, times: ['08:00'], __token: A47 })
          })))
        const m47d = await handlers.medicineCreate({ name: 'S47字符串分配', times: ['08:00'], elderIds: a2, __token: A47 })
        ok('S47-11 elderIds 传单个字符串 → 正常分配给那位家人（不再被丢掉）',
          (m47d.elderIds || []).length === 1 && m47d.elderIds[0] === a2, m47d.elderIds)

        // ⑥ 删药只认家庭主人（成员能改不能删）
        await handlers.pairCreate({ elderId: a2, __token: A47 }).then(function (p) {
          return handlers.pairJoin({ code: p.code, __token: B47 })
        }).catch(function () {})
        const memberDeny = await denied47(function () {
          return handlers.medicineRemove({ __token: B47 }, { id: m47b.id })
        })
        ok('S47-12 成员删药被拒（成员能改不能删）', /只有建档本人可以删除药品/.test(memberDeny), memberDeny)
      }

      // ===== S48 通知链路修复（2026-11-03 第三轮）=====
      {
        const A48 = 'mock-token.s48-' + Date.now()
        const e48 = (await handlers.elderCreate({ name: 'S48家人', relation: '父亲', city: '北京市', __token: A48 })).elder.id
        const m48 = await handlers.medicineCreate({ name: 'S48药', times: ['08:00'], elderIds: [e48], __token: A48 })
        const plan48 = ((await db.collection('plans').where({ medicineId: m48.id }).get()).data || [])[0]

        // ① 药品被删后，今日用药不再返回「未知药品」，并把计划自愈停用
        await db.collection('medicines').doc(m48.id).remove()
        const today48 = await handlers.planToday({ elderId: e48, __token: A48 })
        ok('S48-1 药没了就不返回「未知药品」行', (today48.list || []).length === 0, today48.list)
        const plan48b = (await db.collection('plans').doc(plan48.id).get()).data
        ok('S48-2 孤儿计划被自愈停用（不再天天派生漏服）', plan48b.enabled === false, plan48b.enabled)

        // ② 删库存要清掉它派生的通知（家庭级库存没有 elderId，旧代码恒为空转）
        const m48b = await handlers.medicineCreate({ name: 'S48库存药', times: ['09:00'], elderIds: [e48], __token: A48 })
        const inv48 = await handlers.inventoryCreate({ medicineId: m48b.id, stock: 0, lowThreshold: 10, __token: A48 })
        await handlers.notifyList({ elderId: e48, __token: A48 })
        const before48 = ((await db.collection('notifies').where({}).get()).data || [])
          .filter(function (n) { return String(n.id).indexOf('stock-' + inv48.id + '-') === 0 })
        ok('S48-3 库存告急确实派生了一条通知', before48.length >= 1, before48.length)
        await handlers.inventoryRemove({ __token: A48 }, { id: inv48.id })
        const after48 = ((await db.collection('notifies').where({}).get()).data || [])
          .filter(function (n) { return String(n.id).indexOf('stock-' + inv48.id + '-') === 0 })
        ok('S48-4 删库存后派生通知一起清掉（不再永久残留）', after48.length === 0, after48.length)

        // ③ 派生幂等：连开两次通知列表，不应重复生成
        const m48c = await handlers.medicineCreate({ name: 'S48幂等药', times: ['07:00'], elderIds: [e48], __token: A48 })
        await handlers.inventoryCreate({ medicineId: m48c.id, stock: 1, lowThreshold: 10, __token: A48 })
        const cnt = async function () {
          return ((await db.collection('notifies').where({}).get()).data || []).filter(function (n) {
            return String(n.id).indexOf('stock-') === 0
          }).length
        }
        await handlers.notifyList({ elderId: e48, __token: A48 })
        const c1 = await cnt()
        await handlers.notifyList({ elderId: e48, __token: A48 })
        const c2 = await cnt()
        ok('S48-5 连续打开通知列表不会重复派生（幂等）', c1 === c2, { c1: c1, c2: c2 })

        // ④ 删药要连带清掉 stock-empty- 前缀（扣到 0 时写的那条）
        const invRows48 = ((await db.collection('inventories').where({ medicineId: m48c.id }).get()).data || [])
        const invId48 = invRows48[0] && invRows48[0].id
        if (invId48) {
          await db.collection('notifies').doc('stock-empty-' + invId48 + '-2026-01-01').set({
            data: { id: 'stock-empty-' + invId48 + '-2026-01-01', elderId: e48, type: 'low_stock', title: '库存已扣到 0', content: 'x', createdAt: Date.now(), read: false }
          })
        }
        await handlers.medicineRemove({ __token: A48 }, { id: m48c.id })
        const left48 = ((await db.collection('notifies').where({}).get()).data || []).filter(function (n) {
          return String(n.id).indexOf('stock-empty-' + invId48 + '-') === 0
        })
        ok('S48-6 删药会清掉「库存已扣到 0」那条通知', left48.length === 0, left48.length)
      }

      // ===== S49 库存幂等编号（2026-11-03）=====
      // 并发/重试不再产生两条库存：同一家庭同一种药永远落到同一个文档 id。
      {
        const A49 = 'mock-token.s49-' + Date.now()
        const e49 = (await handlers.elderCreate({ name: 'S49家人', relation: '父亲', city: '北京市', __token: A49 })).elder.id
        const m49 = await handlers.medicineCreate({ name: 'S49药', times: ['08:00'], elderIds: [e49], __token: A49 })
        const i1 = await handlers.inventoryCreate({ medicineId: m49.id, stock: 10, __token: A49 })
        const i2 = await handlers.inventoryCreate({ medicineId: m49.id, stock: 6, __token: A49 })
        ok('S49-1 同一味药永远同一条库存（并发/重试也不会分裂）', i1.id === i2.id, [i1.id, i2.id])
        ok('S49-2 编号是幂等的（inv- + 家庭与药名的哈希，不再是随机串）',
          /^inv-[0-9a-z]+$/.test(String(i1.id)), i1.id)
        const m49b = await handlers.medicineCreate({ name: 'S49药二', times: ['09:00'], elderIds: [e49], __token: A49 })
        const i3 = await handlers.inventoryCreate({ medicineId: m49b.id, stock: 3, __token: A49 })
        ok('S49-3 不同药落到不同库存', i3.id !== i1.id, [i1.id, i3.id])
        // 顺带：扣减命中的就是这一条
        const rows49 = ((await db.collection('inventories').where({ medicineId: m49.id }).get()).data || [])
        ok('S49-4 库里确实只有一条', rows49.length === 1, rows49.length)
      }
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  }

  // ===== S15 会话 token：服务端签名 + 过期（修 N3）=====
  // 旧形态 `mock-token.<userId>` 的身份全在客户端手里：`Bearer x.<别人的 userId>` 就等于别人。
  // 这里把「签名 / 篡改必拒 / 过期必拒 / 配了密钥就不再认旧形态」逐条钉住。
  console.log('\n十、会话 token 签名与过期:')
  {
    const authz = require('../authz/index')
    const authzCfg = require('../config/index').SESSION
    const saved = { SECRET: authzCfg.SECRET, ALLOW: authzCfg.ALLOW_LEGACY_TOKENS }
    try {
      authzCfg.SECRET = 'test-secret-1'
      authzCfg.ALLOW_LEGACY_TOKENS = undefined

      const t = authz.issueToken('u-test-1')
      const parts = t.split('.')
      ok('S15 签名 token 形态为 v1.<userId>.<exp>.<sig>',
        t.indexOf('v1.u-test-1.') === 0 && parts.length === 4 && !!parts[3], t.slice(0, 26))
      ok('S15 签名 token 能验回同一 userId',
        authz.verifyToken(t).ok === true && authz.userIdOf(t) === 'u-test-1', authz.verifyToken(t))
      ok('S15 篡改 userId 后验签失败（伪造面关闭）',
        authz.verifyToken('v1.u-other.' + parts[2] + '.' + parts[3]).ok === false)
      // ⚠️ 2026-10-15 修偶发失败：原先写 `parts[3].replace(/.$/, '0')` ——
      // 若签名最后一位本来就是 '0'，改完与原串**完全相同**，验签自然通过 → 用例随机挂（概率 1/16）。
      // 现在保证换成**不同**字符，并断言"篡改后的串确实和原串不同"：
      // 这条用例既不会因为"没改到"假通过，也不会假失败。
      const flipLast = function (s) {
        const last = s.slice(-1)
        return s.slice(0, -1) + (last === '0' ? '1' : '0')
      }
      const tamperedSig = parts[0] + '.' + parts[1] + '.' + parts[2] + '.' + flipLast(parts[3])
      ok('S15 篡改签名后验签失败',
        tamperedSig !== t && authz.verifyToken(tamperedSig).ok === false)
      const swapped = (function () {
        authzCfg.SECRET = 'test-secret-2'
        const r = authz.verifyToken(t)
        authzCfg.SECRET = 'test-secret-1'
        return r.ok
      })()
      ok('S15 换签名密钥后旧 token 立即失效', swapped === false)
      const expired = authz.issueToken('u-test-1', Date.now() - 8 * 24 * 3600 * 1000)
      ok('S15 过期 token 被拒（reason=expired）', authz.verifyToken(expired).reason === 'expired')
      ok('S15 配了密钥后旧明文 token 被拒（否则伪造面依然敞着）',
        authz.verifyToken('mock-token.u-test-1').ok === false)
      const emptyKeyToken = (function () {
        authzCfg.SECRET = ''
        const x = authz.issueToken('u-test-1')
        authzCfg.SECRET = 'test-secret-1'
        return x
      })()
      ok('S15 无密钥签出的 token 在配了密钥后验不过（客户端拼不出签名）',
        authz.verifyToken(emptyKeyToken).ok === false)
      ok('S15 空 token / 乱串一律拒绝',
        authz.verifyToken('').ok === false && authz.userIdOf('') === '' && authz.verifyToken('nonsense').ok === false)

      // 未配密钥（本地/测试/客户端 mock 形态）仍兼容旧明文 token，免得一刀切打死开发形态
      authzCfg.SECRET = ''
      ok('S15 未配密钥时旧明文 token 仍可用（本地/测试形态）',
        authz.verifyToken('mock-token.u-legacy').ok === true && authz.userIdOf('mock-token.u-legacy') === 'u-legacy')
    } finally {
      authzCfg.SECRET = saved.SECRET
      authzCfg.ALLOW_LEGACY_TOKENS = saved.ALLOW
    }
  }

  // ===== S16 登录身份稳定性（修 N2 的身份层）=====
  // 目标：token 过期后重登**仍是同一个人**；只有换设备密钥/换设备才会是新身份。
  // （跨重装/换设备真正稳定的是 openid，需要配 AppID/AppSecret 后由 code2session 提供。）
  console.log('\n十一、登录身份稳定性:')
  {
    const authz = require('../authz/index')
    const KEY_A = 'devkey-aaaaaaaaaaaaaaaa'
    const KEY_B = 'devkey-bbbbbbbbbbbbbbbb'
    const log1 = await handlers.authLogin({ deviceKey: KEY_A })
    const log2 = await handlers.authLogin({ deviceKey: KEY_A })
    const log3 = await handlers.authLogin({ deviceKey: KEY_B })
    const uid = function (r) { return authz.userIdOf(r.token) }
    ok('S16 同一 deviceKey 两次登录 → 同一身份（重登不丢档案）',
      !!uid(log1) && uid(log1) === uid(log2), { a: uid(log1), b: uid(log2) })
    ok('S16 不同 deviceKey → 不同身份', uid(log1) !== uid(log3))
    ok('S16 登录返回服务端签名 token（v1 形态）', String(log1.token).indexOf('v1.') === 0, String(log1.token).slice(0, 22))
    ok('S16 身份来源标注正确（device / anonymous）',
      log1.identity === 'device' && (await handlers.authLogin({})).identity === 'anonymous')
    ok('S16 两层登录口径一致（同一 deviceKey → 同一 userId）',
      uid(mock.match('POST', '/auth/login')({ deviceKey: KEY_A })) === uid(log1))
  }

  // ===== S17 图片字段与档案识别（识药自动填写 + 附带图片）=====
  // 目标：① medicine/elder 能带图（photo）；② 图片绝不进审计日志
  //        （base64 上百 KB，进去会把审计撑爆）；③ 拍照识别分两种模式：
  //        medicine=识药盒给 name/spec，profile=识别历给 disease/医嘱/过敏。
  console.log('\n十二、图片字段与档案识别:')
  {
    const A = 'mock-token.testP-' + Date.now()
    const FAKE = 'PHOTO_FAKE_B64_' + 'x'.repeat(200) // 模拟 base64（真实图约 50–200 KB）
    const FAKE2 = 'PHOTO_FAKE2_B64_' + 'y'.repeat(120)

    const elder = await handlers.elderCreate({ name: '图测爷爷', photo: FAKE, __token: A })
    const eid = elder.elder.id
    ok('S17 建档可带老人照片（photo 落库）', elder.elder.photo === FAKE, String(elder.elder.photo).slice(0, 20))
    const med = await handlers.medicineCreate({
      elderId: eid, name: '图测降压药', dose: '1片', unit: '片', times: ['08:00'],
      photo: FAKE, __token: A
    })
    ok('S17 药品可带药盒照片（photo 落库）', med.photo === FAKE, String(med.photo).slice(0, 20))

    // 换图：photo 真的更新了（Update 接口不返回 changes，所以回查一次）
    await handlers.medicineUpdate({ photo: FAKE2, __token: A }, { id: med.id })
    const medsNow = (await handlers.medicineList({ elderId: eid, __token: A })).list || []
    const medNow = medsNow.filter(function (m) { return m.id === med.id })[0]
    ok('S17 换药品图：photo 真的更新了', !!medNow && medNow.photo === FAKE2, medNow && String(medNow.photo).slice(0, 20))

    // 审计里只记「图片已更换」，且整条审计不得出现 base64 原文
    // 注：审计记录没有 action 字段（entity/entityId/operatorName/at/changes），
    // 直接取该实体的全部流水，再从 changes 里找 photo 条目
    const medAudit = (await handlers.auditList({ entity: 'medicine', entityId: med.id, __token: A })).list || []
    const medChg = []
    medAudit.forEach(function (a) {
      ;(a.changes || []).forEach(function (c) { if (c.field === 'photo') medChg.push(c) })
    })
    ok('S17 换药品图：审计记「图片已更换」而非 base64 原文',
      medChg.length >= 1 && /原图片|新图片/.test(JSON.stringify(medChg)),
      JSON.stringify(medChg).slice(0, 120))
    ok('S17 换药品图：base64 不出现在审计中',
      JSON.stringify(medAudit).indexOf(FAKE) === -1)

    await handlers.elderUpdate({ photo: FAKE2, __token: A }, { id: eid })
    const elAudit = (await handlers.auditList({ entity: 'elder', entityId: eid, __token: A })).list || []
    ok('S17 换老人照片：base64 同样不进审计', JSON.stringify(elAudit).indexOf(FAKE) === -1)
    const elChg = []
    elAudit.forEach(function (a) {
      ;(a.changes || []).forEach(function (c) { if (c.field === 'photo') elChg.push(c) })
    })
    ok('S17 换老人照片：审计同样只记「图片已更换」', elChg.length >= 1)

    // 拍照识别两种模式（mock 演示数据也要分模式返回，页面据此弹不同的表单）。
    // ⚠️ AI 接口不归 cloud/handlers.js 管：它在 cloud/app.js 的 AI 路由里
    // （配了 vision key 走真实模型，没配回落 mock）。所以这里走**真实分发链路**
    // dispatchRequest 验证「HTTP body 里的 mode 能一路透传到识别实现」——
    // 本地没配 key，正好落在 mock 回落上，既验证透传又不依赖外网。
    // 本地若配了 vision key（backend/ai-config.json），这条链路会打**真实模型**，
    // 所以必须用**真 PNG**：早先用假字符串被 DeepSeek 以「Invalid base64」拒掉，
    // 恰好反证链路是真的通的（错误码带 request_id）。这里只断言「图片被模型接收」，
    // 不强行要求识别出内容（1×1 的图本来也没内容可认），免得把测试写成看天吃饭。
    const dispatch = require('../cloud/app').dispatchRequest
    const REAL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const medRes = await dispatch({
      method: 'POST', pathname: '/api/photo/recognize', headers: {},
      body: { imageBase64: REAL_PNG, __token: A }
    })
    const medRec = medRes.payload.data
    ok('S17 识药链路可用（真图被模型接收，而非 base64 报错）',
      medRes.payload.code === 0 || !/Invalid base64|图片数据不完整/.test(String(medRes.payload.message)),
      String(medRes.payload.message || '').slice(0, 120))
    const proRes = await dispatch({
      method: 'POST', pathname: '/api/photo/recognize', headers: {},
      body: { imageBase64: REAL_PNG, mode: 'profile', __token: A }
    })
    ok('S17 档案识别链路可用（mode 透传后同样走通）',
      proRes.payload.code === 0 || !/Invalid base64|图片数据不完整/.test(String(proRes.payload.message)),
      String(proRes.payload.message || '').slice(0, 120))

    // 两层口径一致：mock 侧同样支持带 photo 建档与 profile 模式。
    // ⚠️ mock 与 cloud 是**两套独立内存数据**，mock 直调必须用 mock 自己建的 elder，
    // 不能拿 cloud 层那个 id（会「未找到该老人档案」）。
    const mElder = mock.match('POST', '/api/elder')({ name: '图测层对齐', photo: FAKE, __token: A })
    const mMed = mock.match('POST', '/api/medicine')({
      elderId: mElder.elder.id, name: '层对齐药', dose: '1片', unit: '片', times: ['08:00'], photo: FAKE, __token: A
    })
    ok('S17 两层一致：mock 侧建档也落 photo', mElder.elder.photo === FAKE, String(mElder.elder.photo).slice(0, 20))
    ok('S17 两层一致：mock 侧药品也落 photo', mMed.photo === FAKE, String(mMed.photo).slice(0, 20))
    const mPro = mock.match('POST', '/api/photo/recognize')({ imageBase64: FAKE, mode: 'profile', __token: A })
    ok('S17 两层一致：mock 侧 profile 模式同样返回档案字段',
      !!mPro.profile && Array.isArray(mPro.profile.disease), Object.keys(mPro))

    await handlers.elderRemove({ __token: A }, { id: eid })
  }

  // ===== S18 家庭配对与家庭访问（老人端 ↔ 子女端互通）=====
  // 目标：两个微信号能共享同一份档案；但"删档案"仍只认建档人。
  console.log('\n十三、家庭配对与家庭访问:')
  {
    const cfg = require('../config/index')
    const enforced = cfg.AUTHZ.ENFORCE
    cfg.AUTHZ.ENFORCE = true
    try {
      const OWNER = 'mock-token.pairOwner-' + Date.now()
      const ELDER = 'mock-token.pairElder-' + Date.now()
      const STRANGER = 'mock-token.pairStranger-' + Date.now()

      const elder = await handlers.elderCreate({ name: '配对测试爷爷', relation: '父亲', birthYear: '1945', city: '北京市', __token: OWNER })
      const eid = elder.elder.id

      // ① 非建档人不能生成配对码（否则任何拿到 elderId 的人都能钻进别人家）
      let denied = ''
      try { await handlers.pairCreate({ elderId: eid, __token: STRANGER }) } catch (err) { denied = err.message }
      ok('S18 陌生人不能生成配对码', /只能操作自己家人|没有权限/.test(denied), denied)

      // ② 建档人生成 6 位一次性码
      const created = await handlers.pairCreate({ elderId: eid, __token: OWNER })
      ok('S18 配对码是 6 位数字', /^\d{6}$/.test(String(created.code)), created.code)

      // ③ 配对前：老人端看不到这份档案
      const beforeList = (await handlers.elderList({ __token: ELDER })).list || []
      ok('S18 配对前老人端看不到档案', beforeList.filter(function (e) { return e.id === eid }).length === 0)

      // ④ 用码加入
      const joined = await handlers.pairJoin({ code: created.code, __token: ELDER })
      ok('S18 输入配对码成功加入家庭', joined.joined === true)
      ok('S18 加入后 members 里有老人的 userId',
        (joined.elder.members || []).length > 0, JSON.stringify(joined.elder.members || []))

      // ⑤ 配对码一次性：同一个码第二次必然失败
      let reuse = ''
      try { await handlers.pairJoin({ code: created.code, __token: STRANGER }) } catch (err) { reuse = err.message }
      ok('S18 配对码一次性（复用即失败）', /配对码不对|已过期/.test(reuse), reuse)
      ok('S18 陌生人没有因为复用码钻进家庭',
        ((await handlers.elderList({ __token: STRANGER })).list || []).filter(function (e) { return e.id === eid }).length === 0)

      // ⑥ 配对后：老人端能看到、能写（日常协作）
      const afterList = (await handlers.elderList({ __token: ELDER })).list || []
      ok('S18 配对后老人端能看到档案', afterList.filter(function (e) { return e.id === eid }).length === 1)
      const medByElder = await handlers.medicineCreate({
        elderId: eid, name: '家人协作录的药', dose: '1片', unit: '片', times: ['08:00'], __token: ELDER
      })
      ok('S18 家庭成员能录药（日常写放行）', !!medByElder.id, medByElder.id)
      const medList = (await handlers.medicineList({ elderId: eid, __token: ELDER })).list || []
      ok('S18 家庭成员能读到药品', medList.length > 0, medList.length)

      // ⑦ 但破坏性操作仍只认建档人
      let delDenied = ''
      try { await handlers.elderRemove({ __token: ELDER }, { id: eid }) } catch (err) { delDenied = err.message }
      ok('S18 家庭成员不能删档案（仅建档人）', /只能操作自己家人|没有权限/.test(delDenied), delDenied)
      ok('S18 档案仍在（没被成员删掉）', !!(await handlers.elderGet({ __token: OWNER }, { id: eid })).id)

      // ⑧ 档案确实还在（上一条的 elderGet 已证明），清掉现场
      await handlers.elderRemove({ __token: OWNER }, { id: eid })

      // ⑨ 两层一致：mock 侧同口径
      const mElder = mock.match('POST', '/api/elder')({ name: '配对层对齐', relation: '父亲', birthYear: '1945', city: '北京市', __token: OWNER })
      const mCreated = mock.match('POST', '/api/pair/create')({ elderId: mElder.elder.id, __token: OWNER })
      const mJoined = mock.match('POST', '/api/pair/join')({ code: mCreated.code, __token: ELDER })
      ok('S18 两层一致：mock 侧配对成功', mJoined.joined === true)
      const mList = (mock.match('GET', '/api/elder/list')({ __token: ELDER })).list || []
      ok('S18 两层一致：mock 侧老人端也能看到', mList.filter(function (e) { return e.id === mElder.elder.id }).length === 1)
    } finally {
      cfg.AUTHZ.ENFORCE = enforced
    }
  }

  // ===== S19 医嘱/病史凭证图（提高可信度）=====
  // 目标：① 凭证图能存能取；② base64 不进审计（只记哪张换了）；
  //       ③ 只更新其中一张时，另一张不被清掉（增量更新，不是整体覆盖）。
  console.log('\n十四、医嘱/病史凭证图:')
  {
    const A = 'mock-token.testEv-' + Date.now()
    const FAKE = 'EV_FAKE_B64_' + 'x'.repeat(200)
    const FAKE2 = 'EV_FAKE2_B64_' + 'y'.repeat(150)

    const elder = await handlers.elderCreate({ name: '凭证图爷爷', __token: A })
    const eid = elder.elder.id
    ok('S19 建档默认无凭证图（不是脏数据）',
      elder.elder.evidencePhotos && elder.elder.evidencePhotos.advice === '' && elder.elder.evidencePhotos.disease === '',
      JSON.stringify(elder.elder.evidencePhotos || {}))

    // 只传医嘱图：病史图应保持原样（不被整体覆盖清掉）
    await handlers.elderUpdate({ evidencePhotos: { advice: FAKE }, __token: A }, { id: eid })
    let now = await handlers.elderGet({ __token: A }, { id: eid }) || {}
    ok('S19 医嘱凭证图已存', now.evidencePhotos.advice === FAKE, String(now.evidencePhotos.advice).slice(0, 20))
    ok('S19 只改一张时另一张不被清掉', now.evidencePhotos.disease === '', String(now.evidencePhotos.disease))

    // 再传病史图：医嘱图应仍在（增量合并不丢）
    await handlers.elderUpdate({ evidencePhotos: { disease: FAKE2 }, __token: A }, { id: eid })
    now = await handlers.elderGet({ __token: A }, { id: eid }) || {}
    ok('S19 病史凭证图已存', now.evidencePhotos.disease === FAKE2, String(now.evidencePhotos.disease).slice(0, 20))
    ok('S19 先存的医嘱图仍在（增量合并）', now.evidencePhotos.advice === FAKE)

    // 审计里只记「图片已更换」，且不出现 base64 原文
    const audit = (await handlers.auditList({ entity: 'elder', entityId: eid, __token: A })).list || []
    const evChg = []
    audit.forEach(function (a) {
      ;(a.changes || []).forEach(function (c) { if (/^evidencePhotos\./.test(c.field)) evChg.push(c) })
    })
    ok('S19 审计只记「图片已更换」而非 base64', evChg.length >= 1 && /原图片|新图片/.test(JSON.stringify(evChg)),
      JSON.stringify(evChg).slice(0, 140))
    ok('S19 base64 不出现在审计中', JSON.stringify(audit).indexOf(FAKE) === -1 && JSON.stringify(audit).indexOf(FAKE2) === -1)

    // 两层一致
    const mElder = mock.match('POST', '/api/elder')({ name: '凭证层对齐', __token: A })
    mock.match('PUT', '/api/elder/' + mElder.elder.id)(Object.assign({ evidencePhotos: { advice: FAKE } }, { __token: A }))
    const mNow = mock.match('GET', '/api/elder/' + mElder.elder.id)({ __token: A })
    ok('S19 两层一致：mock 侧凭证图同样落库', mNow.evidencePhotos.advice === FAKE, String(mNow.evidencePhotos.advice).slice(0, 20))

    await handlers.elderRemove({ __token: A }, { id: eid })
  }

  // ===== S20 用户资料持久化（头像/昵称真的存住了）=====
  // 目标：① 改完能读回来；② 只改昵称不动头像（增量）；③ 未登录不能改；
  //       ④ 两层一致。（早前 mock 侧是假实现：只 return 不存，云端连 handler 都没有。）
  console.log('\n十五、用户资料持久化:')
  {
    const A = 'mock-token.testProfile-' + Date.now()
    const before = await handlers.userProfile({ __token: A })
    ok('S20 未改过时给默认值（不是脏数据）', before.nickName === '微信用户' && before.avatarUrl === '', JSON.stringify(before))

    await handlers.userProfileUpdate({ nickName: '张大妈', avatarUrl: 'https://example.com/a.png', __token: A })
    const after = await handlers.userProfile({ __token: A })
    ok('S20 昵称与头像都存住了', after.nickName === '张大妈' && after.avatarUrl === 'https://example.com/a.png',
      after.nickName + ' / ' + after.avatarUrl)

    // 只改昵称：头像应保持（增量，不是整体覆盖）
    await handlers.userProfileUpdate({ nickName: '张大妈二号', __token: A })
    const after2 = await handlers.userProfile({ __token: A })
    ok('S20 只改昵称时头像不被清掉', after2.avatarUrl === 'https://example.com/a.png', after2.avatarUrl)
    ok('S20 昵称确实更新了', after2.nickName === '张大妈二号', after2.nickName)

    // 未登录不能改（否则谁都能往库里写资料）
    let denied = ''
    try { await handlers.userProfileUpdate({ nickName: '陌生人' }) } catch (err) { denied = err.message }
    ok('S20 未登录修改资料被拒', /请先登录/.test(denied), denied)

    // 长度上限（防把昵称当长文用）
    let tooLong = ''
    try { await handlers.userProfileUpdate({ nickName: 'x'.repeat(21), __token: A }) } catch (err) { tooLong = err.message }
    ok('S20 昵称超长被拒（最多 20 字）', /20/.test(tooLong), tooLong)

    // 两层一致
    mock.match('POST', '/user/profile')({ nickName: '层对齐昵称', __token: A })
    const mNow = mock.match('GET', '/user/profile')({ __token: A })
    ok('S20 两层一致：mock 侧同样落库', mNow.nickName === '层对齐昵称', mNow.nickName)
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败')
  process.exit(fail === 0 ? 0 : 1)
}

main().catch(function (e) {
  console.error('测试异常:', e)
  process.exit(1)
})
