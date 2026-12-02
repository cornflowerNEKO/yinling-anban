// cloud/handlers.js —— 迁移后的 handler 集合（方案 B：async + 云数据库）
//
// 从 mock/index.js 逐批迁移。迁移纪律：
//   1) handler 加 async；
//   2) 「内存数组读写」→「db.collection(...) 云数据库 API」；
//   3) 依赖的辅助函数（findXxx / decorateXxx / pushAudit）同步 → async；
//   4) 业务口径一字不改（校验、计算、排序逻辑照搬）。
//
// 与 mock 的差异点（已确认）：
//   · where().get() 返回的是新对象，不再需要 clone（无共享引用问题）；
//   · map(decorateInventory) → Promise.all(list.map(decorateInventory))，因为 decorate 是 async；
//   · saveState() 删除——云数据库即时持久化，无需手动落盘。
'use strict'

const db = require('./db')

const u = require('../mock/utils')
const toDate = u.toDate
const clone = u.clone
const dateTimeStr = u.dateTimeStr
const nextMidnight = u.nextMidnight
const addMinutes = u.addMinutes
const dateStr = u.dateStr

const config = require('../config/index')
const authz = require('../authz/index')
const wxLogin = require('./wx-login')

// 纯函数复用（口径单一来源）：日期归属、日历日校验等直接从 mock 导入，绝不复制一份
// 导致两处口径漂移。mock 的 module.exports 已为 tools 回归导出这些纯函数。
const mockPure = require('../mock/index')
const recordDayOf = mockPure.recordDayOf
const validCalendarDate = mockPure.validCalendarDate
const normalizeSlot = mockPure.normalizeSlot
const recordMatches = mockPure.recordMatches

const REMINDER = require('../config/index').REMINDER
const EXPIRE_SOON_DAYS = REMINDER.EXPIRE_SOON_DAYS
const REMIND_ME_COST = REMINDER.QUOTA_REMIND_ME_COST
// 本批新增接口（notify / record）消费的口径常量，同样只从 config.REMINDER 取，
// 不在此处另立一份数字表——改口径时全体生效，杜绝两处漂移。
const SNOOZE_MIN = REMINDER.SNOOZE_MINUTES // 稍后：T+15 未确认再提醒
const MISSED_MIN = REMINDER.MISSED_JUDGE_MINUTES // 漏服判定：T+30 未确认

// 与 mock 同一口径的"现在"（2026-10-31）：测试可注入 MOCK_NOW_MS 固定时间，
// 生产不设该变量；两层都用它，才能保证 mock/cloud 对拍一致。
function nowMs() {
  const injected = Number(process.env && process.env.MOCK_NOW_MS) || 0
  return injected > 0 ? injected : Date.now()
}
const QUOTA_TAKEN_BACK = REMINDER.QUOTA_CONFIRM_REFUND // 确认已吃回补额度
const QUOTA_MISSED_BACK = REMINDER.QUOTA_MISSED_COMPENSATE // 漏服补偿 k
const QUOTA_TOTAL = REMINDER.QUOTA_TOTAL // 每日额度总量（按家庭分片，每户一份）
const VISIT_SOON_DAYS = REMINDER.VISIT_SOON_DAYS // 复诊临近：3 天内

// 埋点流水保留上限：单一真相源在 config.TRACK.TRACKS_KEEP，mock 侧也从那里取，
// 不再两处各写一遍（原先的按值对齐是全仓唯一一处重复口径，改出漂移的风险点）。
const TRACKS_KEEP = require('../config/index').TRACK.TRACKS_KEEP

// 查询日期归一：非法/缺失一律按**今天**（与 mock 的 queryDate 同源，未导出）。
// 注意与下面 queryDateOrEmpty 的区别：那个「非法 → 空串 = 不过滤」，这个「非法 → 今天」。
function queryDate(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim()
  if (!raw || raw === 'undefined' || raw === 'null') return dateStr(new Date())
  return validCalendarDate(raw) ? raw : dateStr(new Date())
}

// 日期查询参数的清洗（与 mock 的 queryDateOrEmpty 同源，未导出故在此定义，
// 仅 3 行纯逻辑，不含口径判断，只做「非法字面量 → 空串」）。
function queryDateOrEmpty(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim()
  if (!raw || raw === 'undefined' || raw === 'null') return ''
  return validCalendarDate(raw) ? raw : ''
}

// 纯函数 normalizeTimes（时间点去重排序），与 mock 同源（依赖 validTimeSlot）
function normalizeTimes(times) {
  const uniq = []
  ;(Array.isArray(times) ? times : []).forEach(function (t) {
    const v = String(t || '').trim()
    if (mockPure.validTimeSlot(v) && uniq.indexOf(v) === -1) uniq.push(v)
  })
  return uniq.sort()
}

// 并发安全的 id 生成：mock 用内存 seq++（单线程安全），云端多实例并发下会撞号，
// 改用「时间戳36进制 + 随机」保证唯一。前端只用 id 做 key/查询，不依赖格式。
function genId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
}

// 纯函数 parseVisitAt（复诊日期解析，与 mock 同源）
function parseVisitAt(text) {
  const raw = String(text || '').trim()
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/)
  if (!m) return { ok: false, norm: '', date: null }
  const hh = m[4] === undefined ? '09' : m[4]
  const mi = m[5] === undefined ? '00' : m[5]
  if (Number(hh) > 23 || Number(mi) > 59) return { ok: false, norm: '', date: null }
  const norm = m[1] + '-' + m[2] + '-' + m[3] + ' ' + hh + ':' + mi
  const d = toDate(norm)
  if (!d || d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) {
    return { ok: false, norm: '', date: null }
  }
  return { ok: true, norm: norm, date: d }
}

// 纯函数 perDoseQty / defaultLowThreshold（剂量取前导数字 / 默认告警阈值，与 mock 同源）
function perDoseQty(med) {
  const m = String((med && med.dose) || '').match(/(\d+(?:\.\d+)?)/)
  const n = m ? Number(m[1]) : 1
  return isFinite(n) && n > 0 ? n : 1
}

function defaultLowThreshold(med, eaterCount) {
  const times = (med && med.times && med.times.length) || 1
  // 家里几个人吃，日耗就是几倍（2026-11-03：共享药阈值不该还按单人算）
  const eaters = Math.max(1, Number(eaterCount) || 1)
  return Math.max(1, Math.ceil(perDoseQty(med) * times * eaters * 3))
}

// ===== 纯函数（不改，与 mock 同源）=====
function toHalfStep(value) {
  const n = Number(value)
  if (!isFinite(n) || n < 0) return null
  if (Math.round(n * 2) !== n * 2) return null
  return n
}

function parseExpire(text) {
  const raw = String(text === undefined || text === null ? '' : text).trim()
  if (!raw) return { ok: true, norm: '', date: null }
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    const ok = d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3])
    return ok ? { ok: true, norm: raw, date: d } : { ok: false, norm: '', date: null }
  }
  m = raw.match(/^(\d{4})-(\d{2})$/)
  if (m) {
    const month = Number(m[2])
    if (month < 1 || month > 12) return { ok: false, norm: '', date: null }
    const last = new Date(Number(m[1]), month, 0)
    return { ok: true, norm: u.dateStr(last), date: last }
  }
  return { ok: false, norm: '', date: null }
}

// ===== async 化的查询辅助 =====
async function findById(collection, id) {
  if (!id) return null
  const res = await db.collection(collection).doc(id).get()
  return res && res.data ? res.data : null
}

// ===== 图片独立集合（2026-10-28，与 mock 同口径）=====
// elders 是单条文档（云库上限 1MB），档案照 + 3 张凭证一起写必然超限。
// 以前靠"压到 150KB"换能上传，代价是单据看不清；用户要求「一定要保证可读性」，
// 所以每张图单独一条 photos 文档，elders 只存引用（photoRef / evidenceRefs）。
// 兼容旧数据：老记录 photo 里直接是 base64，没有 ref 就原样返回。

// 紧急联系人（2026-10-29）：老人端"打给家人"用的号码，最多 3 个。
// 为什么要单独字段：档案里原来的 mobile 是**老人自己的**号码，拿它当"子女电话"会打错人。
// 规范化：去空名/空号、去非法号码、按号码去重、最多 3 个（顺序即优先级）。
var CONTACT_MAX = 3
function normalizeContacts(input) {
  var list = Array.isArray(input) ? input : []
  var out = []
  var seen = {}
  list.forEach(function (c) {
    if (!c) return
    var name = String(c.name || '').trim().slice(0, 12)
    var phone = String(c.phone || '').replace(/[^0-9-]/g, '')
    // 手机 11 位（1 开头）或座机 7–12 位（可带区号横线）
    var okPhone = /^1[3-9]\d{9}$/.test(phone) || /^0\d{2,3}-?\d{7,8}$/.test(phone) || /^\d{7,8}$/.test(phone)
    if (!okPhone || seen[phone]) return
    seen[phone] = true
    out.push({ name: name || '家人', phone: phone, relation: String(c.relation || '').trim().slice(0, 8) })
  })
  return out.slice(0, CONTACT_MAX)
}

async function savePhoto(elderId, base64) {
  if (!base64) return ''
  await ensureCollection('photos')
  const id = genId('ph')
  await db.collection('photos').doc(id).set({
    data: { id: id, elderId: elderId, data: String(base64), createdAt: Date.now() }
  })
  return id
}

async function loadPhoto(refId) {
  if (!refId) return ''
  const row = await findById('photos', refId)
  return (row && row.data) || ''
}

async function splitElderPhotos(elderId, photo, evidencePhotos) {
  const ev = evidencePhotos || {}
  return {
    photoRef: await savePhoto(elderId, photo),
    evidenceRefs: {
      advice: await savePhoto(elderId, ev.advice),
      disease: await savePhoto(elderId, ev.disease),
      allergy: await savePhoto(elderId, ev.allergy)
    }
  }
}

async function hydrateElderPhotos(elder) {
  if (!elder) return elder
  const out = Object.assign({}, elder)
  if (out.photoRef) out.photo = await loadPhoto(out.photoRef)
  if (out.evidenceRefs) {
    out.evidencePhotos = {
      advice: await loadPhoto(out.evidenceRefs.advice),
      disease: await loadPhoto(out.evidenceRefs.disease),
      allergy: await loadPhoto(out.evidenceRefs.allergy)
    }
  }
  delete out.photoRef
  delete out.evidenceRefs
  return out
}

const findMedicine = function (id) { return findById('medicines', id) }
const findInventory = function (id) { return findById('inventories', id) }
const findPlan = function (id) { return findById('plans', id) }
const findVisit = function (id) { return findById('visits', id) }
const findElder = function (id) { return findById('elders', id) }
const findNotify = function (id) { return findById('notifies', id) }

// ---------- 数据归属校验（与 mock/index.js 同一套规则，只是查询是 async）----------
// ⚠️ 这一层**必须和 mock 层同步存在**：云托管跑的是本文件的 handler，
// 只在 mock 层加鉴权 = 上云后完全没有防护（这个疏漏真实发生过，靠端到端测试才发现）。
// 规则顺序与 mock 层完全一致：先查是否登录（与记录存不存在无关）→ 再查记录 →
// 再校验归属。第一步前置是为了不让「未找到」的报错变成 id 探测器。
async function assertLoggedIn(data) {
  if (!authz.enforce()) return
  if (authz.userIdOf(data && data.__token)) return
  const err = new Error(authz.textOf('no-token'))
  err.code = 403
  throw err
}

// 日常写（改档案、录药、排计划、盘点库存、处置通知）：**家庭访问**——
// owner 与被邀请进 members 的家庭成员都能写。老人端与子女端是两个微信号，
// 不同步放开就等于"家人不能在老人手机上帮他录药"。
async function assertElderWrite(data, elderId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  if (!elderId) return
  const elder = await findById('elders', elderId)
  if (!elder) return
  authz.assertFamilyAccess(data && data.__token, elder)
}

// 破坏性写（删档案、一键清空）：**仅 owner**。
// 家庭成员可以协作录药，但不该能单方面把整个档案删掉——那会影响所有人。
async function assertElderOwnerOnly(data, elderId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  if (!elderId) return
  const elder = await findById('elders', elderId)
  if (!elder) return
  authz.assertOwnership(data && data.__token, elder.ownerId)
}

async function assertMedicineWrite(data, medicineId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const med = await findById('medicines', medicineId)
  if (!med) return
  // 家庭级校验（2026-11-03）：药可能不属于任何档案，不能再拿 med.elderId 当唯一依据
  const fam = await ownedFamilies(data || {})
  const owner = await medicineOwnerId(med)
  const owners = (fam.ownerIds || []).map(String)
  const ok = (owner && owners.indexOf(owner) > -1) || inMyFamily(med, fam)
  if (!ok) {
    const err = new Error('只能操作自己家人的数据')
    err.code = 403
    throw err
  }
}

async function assertPlanWrite(data, planId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const plan = await findById('plans', planId)
  if (plan) await assertElderWrite(data, plan.elderId)
}

async function assertInventoryWrite(data, invId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const inv = await findById('inventories', invId)
  if (!inv) return
  // 家庭级校验（2026-11-03）：库存跟着药走，可能没有 elderId
  const fam = await ownedFamilies(data || {})
  const med = inv.medicineId ? await findMedicine(inv.medicineId) : null
  const owner = inv.ownerId ? String(inv.ownerId) : await medicineOwnerId(med)
  const owners = (fam.ownerIds || []).map(String)
  const ok = (owner && owners.indexOf(owner) > -1) || inMyFamily(inv, fam)
  if (!ok) {
    const err = new Error('只能操作自己家人的数据')
    err.code = 403
    throw err
  }
}

async function assertVisitWrite(data, visitId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const visit = await findById('visits', visitId)
  if (visit) await assertElderWrite(data, visit.elderId)
}

async function assertNotifyWrite(data, notifyId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const n = await findById('notifies', notifyId)
  if (n) await assertElderWrite(data, n.elderId)
}

// ---------- 读接口的归属校验（与写校验同规则、同顺序）----------
// 为什么读也要校验：**写被拦住、读没拦住等于白拦** —— 知道 elderId 就能读到别家的用药、
// 服药记录、库存、复诊与健康字段，而这些恰恰是「上云」要保护的东西。
// 记录不存在时放行：交给 handler 按原口径处理（列表 → 空列表、详情 → 未找到），
// 与写校验的既有取舍保持一致，也不让「档案刚被删」变成前端的一次报错。
async function assertElderRead(data, elderId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  if (!elderId) return
  const elder = await findById('elders', elderId)
  if (!elder) return
  // 家庭访问：owner 本人或其成员都放行（老人端/子女端是两个微信号，必须互通）
  authz.assertFamilyAccess(data && data.__token, elder)
}

// 当前登录者**能访问**的档案 id 集合（owner 的 + 被邀请进 members 的）。
// 返回 null = 不做过滤（鉴权关闭的本地开发形态）。
// 给「入参里可以没有 elderId」的读接口用（不限老人的通知列表、审计留痕）：
// 只做「有 elderId 才查归属」是不够的 —— 留空入参即可绕过，必须按名下档案收敛结果。
async function ownedElderIds(data) {
  if (!authz.enforce()) return null
  const uid = authz.userIdOf(data && data.__token)
  // 云数据库的 where 不支持「数组包含」的 OR 查询，这里取回全部再内存筛：
  // 档案是「每家庭几条」的量级（不是埋点那种十万级），全量读成本可控。
  const res = await db.collection('elders').where({}).get()
  return ((res && res.data) || []).filter(function (e) {
    if (e.ownerId && String(e.ownerId) === String(uid)) return true
    return Array.isArray(e.members) && e.members.map(String).indexOf(String(uid)) > -1
  }).map(function (e) { return e.id })
}

// 我名下（owner 或 member）的档案 + 这些档案的「家庭主人」userId。
// ownerIds 只用于一件事：让**家庭主人写的家庭级同意流水**对家庭成员也生效
// （建档第 2 步的健康信息同意发生在档案创建之前，只能是家庭级流水，见 latestByScope ③）。
async function ownedFamilies(data) {
  const uid = authz.userIdOf(data && data.__token) || ''
  if (!authz.enforce()) return { ids: null, ownerIds: null, uid: uid }
  const res = await db.collection('elders').where({}).get()
  const mine = ((res && res.data) || []).filter(function (e) {
    if (e.ownerId && String(e.ownerId) === String(uid)) return true
    return Array.isArray(e.members) && e.members.map(String).indexOf(String(uid)) > -1
  })
  const ownerIds = []
  mine.forEach(function (e) {
    if (e.ownerId && ownerIds.indexOf(String(e.ownerId)) === -1) ownerIds.push(String(e.ownerId))
  })
  return { ids: mine.map(function (e) { return e.id }), ownerIds: ownerIds, uid: uid }
}

// 库存文档的幂等 id：同一家庭 + 同一种药 = 同一个 id。
// 这样"先查后写"的竞态不再产生两条库存，扣减也不会只落到其中一条上（2026-11-03）。
function inventoryDocId(ownerId, medicineId) {
  const raw = String(ownerId || '') + '|' + String(medicineId || '')
  let h = 5381
  for (let i = 0; i < raw.length; i += 1) h = ((h * 33) ^ raw.charCodeAt(i)) >>> 0
  return 'inv-' + h.toString(36)
}

// 同一个药对应的那**一条**库存：全仓唯一的选取口径（2026-11-04 新增，与 mock 同实现）。
// 为什么必须收成一处：扣减/回补/列表各写一套过滤，家庭级改造后只要有一处还在比 elderId
// （家庭级库存 elderId=''），就会出现"扣得到、回补不到"或"两页显示两个数"。
// 优先级：家庭级正主（elderId 为空）→ 与调用方同档案的老数据 → 列表第一条。
function pickInventoryFor(rows, elderId) {
  const list = (rows || []).filter(Boolean)
  if (!list.length) return null
  const familyLevel = list.filter(function (i) { return !i.elderId })[0]
  if (familyLevel) return familyLevel
  const sameElder = elderId ? list.filter(function (i) { return String(i.elderId) === String(elderId) })[0] : null
  return sameElder || list[0]
}

// 读接口的收敛：历史脏数据可能给同一个药留下多条库存（改家庭级之前按档案分裂的）。
// 列表只回**一条/药**，否则药品页取一条、库存页铺多条，两个页面显示两个数字（2026-11-04 修）。
// 只收敛表现，不删数据——真正的合并在 inventoryCreate 里做（用户主动录一次余量时）。
function uniqueInventories(rows, elderId) {
  const order = []
  const groups = {}
  ;(rows || []).forEach(function (i) {
    if (!i) return
    const key = String(i.medicineId || '')
    // 没有 medicineId 的条目无处归并，原样留着（否则用户看不见也清不掉）
    if (!key) {
      order.push('__raw' + order.length)
      groups[order[order.length - 1]] = [i]
      return
    }
    if (!groups[key]) {
      groups[key] = []
      order.push(key)
    }
    groups[key].push(i)
  })
  return order.map(function (key) { return pickInventoryFor(groups[key], elderId) })
}

// 一味药名下的全部库存行 / 计划行（async 版，与 mock 的 inventoriesOfMedicine 同口径）。
// ⚠️ 不能用 where({ medicineId })：云托管与 mem-db 的 where 都是**严格**比较，
// 历史数据里 medicineId 存成数字时查不到 → 扣减落空、级联删不干净（2026-11-04 白盒复核抓出）。
// 全量读一次再按 String 过滤，与 uniqueInventories / inventoryCreate 的合并口径一致。
async function inventoryRowsOfMedicine(medicineId) {
  const key = String(medicineId || '')
  if (!key) return []
  const res = await db.collection('inventories').where({}).get().catch(function () { return { data: [] } })
  return ((res && res.data) || []).filter(function (x) { return String(x.medicineId || '') === key })
}

async function planRowsOfMedicine(medicineId) {
  const key = String(medicineId || '')
  if (!key) return []
  const res = await db.collection('plans').where({}).get().catch(function () { return { data: [] } })
  return ((res && res.data) || []).filter(function (x) { return String(x.medicineId || '') === key })
}

// ---------- 家庭级资源（药箱）----------
// 2026-11-03：药品与库存不再绑在单个档案上，改为「家庭」所有（ownerId = 家庭主人的 userId），
// 建档/用药时才把某种药**分配**给某位家人（那一步落成 plans，提醒仍由 plans 驱动）。
// 老数据只有 elderId、没有 ownerId，读取时按它所属档案的主人反推，保证历史药还在。
function inMyFamily(rec, fam) {
  if (!rec) return false
  if (!fam || fam.ids === null) return true // 本地/未开鉴权：不过滤（与其它读接口同口径）
  const owners = (fam.ownerIds || []).map(String)
  const elderIds = fam.ids || []
  const owner = String(rec.ownerId || '')
  if (owner && owners.indexOf(owner) > -1) return true
  // 家里一个档案都没有时 ownerIds 为空：此时"我自己名下的药箱"仍要可见，
  // 否则删掉最后一位家人后，药箱里的药连主人自己都看不到、也清不掉（2026-11-03）。
  if (!owners.length && !elderIds.length && owner && String(fam.uid || '') === owner) return true
  if (rec.elderId && elderIds.indexOf(rec.elderId) > -1) return true
  return false
}

// 我的家庭主人 id：成员写数据时也归到主人家（一个家庭一份药箱，不按人分裂）
async function familyOwnerOf(data, fam) {
  const f = fam || (await ownedFamilies(data || {}))
  if (f.ownerIds && f.ownerIds.length) return String(f.ownerIds[0])
  return String(f.uid || '')
}

// 某位老人的档案主人（给老数据反推 ownerId 用）
async function ownerIdOfElderId(elderId) {
  if (!elderId) return ''
  const elder = await findById('elders', elderId)
  return String((elder && elder.ownerId) || '')
}

// 药的主人：优先自己的 ownerId；老数据由 elderId 反推
async function medicineOwnerId(med) {
  if (!med) return ''
  if (med.ownerId) return String(med.ownerId)
  return ownerIdOfElderId(med.elderId)
}

// 「给谁吃」入参归一：数组照收；单个字符串视为一位（老客户端）；其余类型报错。
// 旧写法 `Array.isArray ? ... : (data.elderId ? ...)` 会把 `elderIds: "elder-1"` 静默丢掉，
// 用户明明选了人，保存后却显示"还没分配给家人"（2026-11-03）。
function normalizeElderIds(data) {
  const raw = data ? data.elderIds : undefined
  if (raw !== undefined && raw !== null) {
    if (Array.isArray(raw)) return raw.map(String).filter(Boolean)
    if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : []
    throw new Error('「给谁吃」参数格式不正确')
  }
  const single = data && data.elderId
  return single ? [String(single)] : []
}

// 服用时间入参归一：不传用默认值；传了就必须是数组且至少有一个合法时间。
// 旧写法对 `times: "21:00"` 直接回落默认 08:00、对 `["25:99"]` 静默清空 ——
// 用户设的晚上九点被改成早上八点，或者药建好了却永远不会提醒（2026-11-03）。
function checkedTimes(value, fallback) {
  if (value === undefined || value === null) return fallback.slice()
  if (!Array.isArray(value)) throw new Error('服用时间格式不正确，请重新选择时间')
  const times = normalizeTimes(value)
  if (value.length && !times.length) throw new Error('服用时间格式不正确，请重新选择时间')
  return times
}

// 正在吃这味药的人数（只数启用中的计划）：共享药的日耗与阈值都要按人头算
async function activeEaterCount(medicineId) {
  if (!medicineId) return 1
  try {
    // 用 String 口径取行（2026-11-04）：where 严格比较，数字型 medicineId 会数出 0 个人，
    // 于是阈值回落到单人档，共享药的阈值就偏低。
    const rows = await planRowsOfMedicine(medicineId)
    const n = rows.filter(function (p) { return p.enabled !== false }).length
    return n > 0 ? n : 0
  } catch (e) {
    return 1
  }
}

// 删除类操作只认家庭主人（成员能改不能删）
async function assertMedicineOwnerOnly(data, medicineId) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const med = await findById('medicines', medicineId)
  if (!med) return
  const owner = await medicineOwnerId(med)
  const fam = await ownedFamilies(data || {})
  // 两种拒绝要分开说（2026-11-03）：
  //   · 别家的人 → 「只能操作自己家人」（与其它写接口一致，也避免变成 id 探测器）
  //   · 同家成员 → 「只有建档本人可以删除药品」（能改不能删）
  const inFamily = inMyFamily(Object.assign({}, med, { ownerId: owner }), fam)
  if (!inFamily) {
    const err = new Error('只能操作自己家人的数据')
    err.code = 403
    throw err
  }
  const uid = authz.userIdOf(data && data.__token) || ''
  if (String(owner) !== String(uid)) {
    const err = new Error('只有建档本人可以删除药品')
    err.code = 403
    throw err
  }
}

// 健康信息未授权（撤回，或建档时选了「暂不填」）→ AI 整理 / 档案问答 / 拍照识药统一停用。
// ⚠️ 2026-10-26 补：这条闸门此前**只有 mock 层有**，云端完全没有 ——
// 于是真机上「页面显示已撤回、AI 照样能用」，撤回授权等于没撤（既是合规风险也与文案不符）。
// 文案与 mock/index.js 的 requireHealthConsent 逐字一致，别单独改一处。
async function requireHealthConsent(data) {
  // 未登录必须说「请先登录」而不是「健康信息授权已撤回」——
  // 后者会让客户端把用户引到"去重新同意"，可他没有账号，怎么点都没用。
  await assertLoggedIn(data || {})
  const fam = await ownedFamilies(data || {})
  const state = await consentState(fam.ids, fam.uid, fam.ownerIds)
  const item = (state.items || []).filter(function (i) { return i.key === 'health' })[0]
  if (item && !item.granted) {
    const err = new Error('健康信息授权已撤回：AI 整理与档案问答已停用（提醒与记录不受影响）。可在「我的 → 隐私与授权」重新同意，或改用手动录入。')
    err.code = 40301
    throw err
  }
}

// 语音输入（voice_input）的撤回闸门（2026-10-26）—— 与 mock 同口径：
// 只在**明确撤回**时拦（granted=false 且有 revokedAt）。从没同意过的新用户照常可用，
// 否则所有没点过隐私页麦克风那一项的人都会被挡在语音门外。
async function requireVoiceConsent(data) {
  await assertLoggedIn(data || {})
  const fam = await ownedFamilies(data || {})
  const state = await consentState(fam.ids, fam.uid, fam.ownerIds)
  const item = (state.items || []).filter(function (i) { return i.key === 'mic' })[0]
  if (item && !item.granted && item.revokedAt) {
    const err = new Error('语音授权已撤回：语音提问已停用（可以点下面的现成问题）。可在「我的 → 隐私与授权」重新同意。')
    err.code = 40301
    throw err
  }
}

// ---------- 给 AI 用的档案上下文（2026-10-12 上云）----------
//
// 为什么需要：`backend/ai.js` 原先从 mock 的内存库取档案，而 mock 在云端是**空库** ——
// 于是线上问答永远回「档案里还没有录入药品」（不是模型不行，是没把真实档案喂给它）。
// 这里从**云数据库**取，并且**先过归属校验**：
//   · 越权（别人的 elderId）→ assertElderRead 抛错 → ai.js 的 elderContextForAI 捕获后返回 null
//     → 模型只看到「没有档案」，不会拿到别人家的慢病/过敏/用药清单；
//   · 只读必要字段，不把 note（家人备注）等无关隐私塞进提示词。
// 返回形状与 backend/ai.js 的 buildElderContextForAI 完全一致（两处必须同形）。
async function elderContextForAI(data) {
  data = data || {}
  const elderId = data.elderId
  if (!elderId) return null
  await assertElderRead(data, elderId)
  const elder = await findById('elders', elderId)
  if (!elder) return null
  const meds = (await listAll('medicines')).filter(function (m) { return m.elderId === elderId })
  return {
    name: elder.name || '',
    disease: (elder.disease || []).slice(),
    allergy: (elder.allergy || []).slice(),
    dietTaboo: (elder.dietTaboo || []).slice(),
    adviceTags: (elder.adviceTags || []).slice(),
    doctorAdvice: elder.doctorAdvice || '',
    medicines: meds.map(function (m) {
      return { name: m.name, dose: m.dose, unit: m.unit, times: (m.times || []).slice() }
    })
  }
}

// 「不限老人」的入参（如通知设置）取当前登录者**名下**的第一份档案。
// 以前直接取全库第一条，等于把别人家的档案当成自己的默认档（跨家庭串味）。
async function firstOwnedElderId(data) {
  const owned = await ownedElderIds(data)
  if (owned) return owned.length ? owned[0] : ''
  const rows = await listAll('elders')
  return rows.length ? rows[0].id : ''
}

// 从「实体」反查它归属的老人（审计留痕按 entity/entityId 查询时用）。
// 认不出来的一律返回 '' —— 调用方按 fail-closed 处理，绝不猜归属。
async function elderIdOfEntity(entity, entityId) {
  if (!entityId) return ''
  if (entity === 'elder') {
    // 档案已不存在（含「已被删除」）→ 返回 ''，调用方按 fail-closed 返回空，
    // 免得「知道一个已删档案的 id」就能读到它留下的改前/改后值
    const e = await findById('elders', entityId)
    return e ? String(entityId) : ''
  }
  const map = {
    medicine: 'medicines', plan: 'plans', inventory: 'inventories',
    visit: 'visits', notify: 'notifies', record: 'records'
  }
  const coll = map[entity]
  if (!coll) return ''
  const row = await findById(coll, entityId)
  return (row && row.elderId) || ''
}

// 名下档案 + 其全部从属实体的 id 集合（审计留痕在「不带 entityId」时按它收敛）。
async function ownedEntityIds(elderIds) {
  const set = elderIds.slice()
  const colls = ['medicines', 'plans', 'records', 'inventories', 'visits', 'notifies']
  const rows = await Promise.all(colls.map(function (c) { return listAll(c) }))
  rows.forEach(function (list) {
    list.forEach(function (row) {
      if (row.elderId && elderIds.indexOf(row.elderId) > -1) set.push(row.id)
    })
  })
  return set
}

// 库存装饰的纯计算核心（med 由调用方给，避免批量场景逐条 await 造成 N+1）。
// 内部仍 clone 一份：decorate 会写字段，不能污染库里取回的对象（规则 5）。
function decorateInventorySync(item, med) {
  const out = clone(item)
  out.medicineName = med ? med.name : '未知药品'
  // 药品已删、库存还在：页面上要能认出来并给删除入口，否则这条永远清不掉（2026-11-04）
  out.orphaned = !med
  out.managed = out.stock !== '' && out.stock !== null && out.stock !== undefined && isFinite(Number(out.stock))
  out.low = out.managed && Number(out.stock) <= Number(out.lowThreshold)
  const exp = toDate(out.expiredAt)
  // 过期与临期互斥：已过期的药不该再按「30 天内到期」处理
  out.expired = !!exp && exp.getTime() < Date.now()
  out.expiring = !!exp && !out.expired && exp.getTime() - Date.now() <= EXPIRE_SOON_DAYS * 24 * 60 * 60 * 1000
  return out
}

async function decorateInventory(item) {
  const med = item && item.medicineId ? await findMedicine(item.medicineId) : null
  // 兜底（2026-11-04）：resolveId 已经能跨数字/字符串找药，这里再按 String 扫一遍，
  // 保证「列表页说这药在、别的页说药品已删除」这种自相矛盾不会出现。
  if (med) return decorateInventorySync(item, med)
  const key = String((item && item.medicineId) || '')
  if (!key) return decorateInventorySync(item, null)
  const meds = await mapById('medicines')
  return decorateInventorySync(item, meds[key] || null)
}

// 运营报表（/api/metrics/*）的准入：这是**平台级**数据（跨家庭聚合的埋点与通知计数），
// 不属于任何单个家庭 —— 多家庭上线前必须收口，否则任何登录用户都能读到全平台指标。
// 名单来自 _secrets.adminUserIds 或 env ADMIN_USER_IDS；**没配 = 谁都读不到**（fail-closed：
// 宁可运维先配一次，也不默认敞开）。鉴权关闭的本地/测试形态直接放行（口径对比要用）。
async function assertAdmin(data) {
  await assertLoggedIn(data)
  if (!authz.enforce()) return
  const admins = (config.SESSION && config.SESSION.ADMIN_USER_IDS) || []
  const uid = authz.userIdOf(data && data.__token)
  if (!uid || admins.indexOf(uid) < 0) {
    const err = new Error('该报表只对管理员开放')
    err.code = 403
    throw err
  }
}

async function pushAudit(entity, entityId, by, changes) {
  // 与 mock 的 pushAudit 同口径：先滤掉「改前 == 改后」的条目，整表为空则不写审计。
  const list = (changes || []).filter(function (c) {
    return String(c.from) !== String(c.to)
  })
  if (!list.length) return
  await db.collection('audits').add({
    data: {
      id: 'audit-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6),
      entity: entity,
      entityId: entityId,
      operatorName: by || '子女',
      at: Date.now(),
      changes: list
    }
  })
}

// ===== 集合级批量读取（避免 N+1）=====

// 「集合整体不存在」是否等同于「没有数据」？——在全量读的语义下是的。
// 线上实测（2026-10-10）：`planVersions` 在库里 0 条时，SDK 的 get() 直接报
// `[ResourceNotFound] Db or Table not exist: planVersions`，于是 GET /api/plan/list
// **在任何账号下都失败**（计划页打不开）—— 一个「没有归档版本」的正常状态变成了故障。
// 只吞「不存在」这一类错误，其余照旧抛出，避免把真实故障一起掩盖。
function isMissingCollection(err) {
  return /not exist|不存在|ResourceNotFound|COLLECTION_NOT_EXIST/i.test(String((err && err.message) || ''))
}

// 一次性读全集合。用于「多文档都要关联同一份数据」的场合：
// 先把关联集合整批取回，在内存建 map，而不是在循环里逐条 await（规则 7）。
async function listAll(name) {
  const res = await db.collection(name).list().catch(function (err) {
    if (isMissingCollection(err)) return { data: [] }
    throw err
  })
  return (res && res.data) || []
}

// 整批取回并按 id 建索引（关联查询用）
async function mapById(name) {
  const list = await listAll(name)
  const map = {}
  // 同时按原样与 String 建 key（2026-11-04）：历史数据里 medicineId 存成数字时，
  // meds[item.medicineId] 取不到药 → 界面上这味药被说成「药品已删除」。
  list.forEach(function (doc) {
    map[doc.id] = doc
    const k = String(doc.id || '')
    if (k && !map[k]) map[k] = doc
  })
  return map
}

// 按条件删除并返回删除条数（mock 里 filter 掉数组时顺手计数的等价物）。
// 先 get 数一遍再 remove：mem-db 与真实 SDK 的 remove() 返回值口径不完全一致，
// 显式数一遍才能保证 elderRemove 的 removed 计数与 mock 一致。
// 集合整体不存在时按「0 条」处理（与 listAll 同一容错口径，见 isMissingCollection）。
async function removeWhere(name, where) {
  const res = await db.collection(name).where(where).get().catch(function (err) {
    if (isMissingCollection(err)) return { data: [] }
    throw err
  })
  const rows = (res && res.data) || []
  if (rows.length) await db.collection(name).where(where).remove()
  return rows.length
}

// 清空整集合并返回原有条数（consentErase 用）。空条件 where({}) 在内存桩与
// 真实 SDK 上都表示「匹配全部」。
async function clearCollection(name) {
  return removeWhere(name, {})
}

// 记录归属查找：从已取回的 records 列表里挑出「属于 planId 的 date+slot 这一顿」的那条，
// 多条命中取 createdAt 最大者。与 mock 的 findRecord 逐字同逻辑，只是数据来源从
// db.records 换成调用方批量取回的列表（mock 的 findRecord 闭包读全局数组，无法复用）。
function pickRecord(list, planId, date, slot) {
  let hit = null
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i]
    if (!r || r.planId !== planId) continue
    if (!recordMatches(r, date, slot)) continue
    if (!hit || (r.createdAt || 0) >= (hit.createdAt || 0)) hit = r
  }
  return hit
}

// 幂等键查重（recordConfirm 用）
async function findRecordByKey(key) {
  if (!key) return null
  const res = await db.collection('records').where({ idempotencyKey: key }).get()
  return (res && res.data && res.data[0]) || null
}

// ===== 老人 elder =====

// GET /api/elder/:id —— 读（归属：只读得了自家档案）
async function elderGet(data, params) {
  await assertElderRead(data, params.id)
  const elder = await findById('elders', params.id)
  if (!elder) throw new Error('未找到该老人档案')
  return hydrateElderPhotos(elder)
}

// GET /api/elder/list —— 读（**按归属过滤** + sort + erased 标记）
// 归属过滤：此前 `list()` 回全库档案，A 登录即可看到 B 家老人的姓名/慢病/手机号。
// 与写接口同一套规则、同一顺序：先查是否登录（未登录 403）→ 再只查自己名下的档案。
// 启用时走 where({ ownerId }) 让**数据库**过滤，而不是先 list() 再内存筛：
// 后者在档案数超过 list 上限（1000）时会先被截断，主人的档案可能被别人的挤掉。
// 鉴权关闭时（本地开发/演示）保持原行为，开发体验与门禁不受影响。
async function elderList(data) {
  data = data || {}
  await assertLoggedIn(data)
  let list
  if (authz.enforce()) {
    // 家庭共享：owner 的 + 被邀请进 members 的都要列出来
    // （老人端登录自己的微信，要能看到家人在子女端建的档）
    const ids = await ownedElderIds(data)
    const all = await listAll('elders')
    list = all.filter(function (e) { return ids.indexOf(e.id) > -1 })
  } else {
    list = await listAll('elders')
  }
  list = list.slice().sort(function (a, b) {
    return b.createdAt - a.createdAt
  })
  // erased：本次会话内刚执行过一键删除（存 _meta 单例，云端每实例独立）。
  // 多家庭下不能再用一个全局开关 —— 别人家删过，不该让没删过的家庭也看到「档案已被家人删除」。
  // 归属收敛形态按身份记录（erasedBy[userId]）；鉴权关闭的本地/测试形态仍看全局 erasedAt。
  const metaRes = await db.collection('_meta').doc('_singleton').get()
  const meta = (metaRes && metaRes.data) || {}
  const erased = authz.enforce()
    ? !!(meta.erasedBy && meta.erasedBy[authz.userIdOf(data && data.__token)])
    : !!meta.erasedAt
  // 列表瘦身（2026-10-26，与 mock 同口径）：见 mock/index.js 同名函数上的注释。
  // 首页 15 秒轮询一次，把 4 张 base64 一起拖回来是纯浪费（详情走 elderGet）。
  return { list: list.map(slimElderForList), total: list.length, erased: erased }
}

// 列表用的瘦身：剥掉图片字段（photo / evidencePhotos），其余字段不动。
// 只有 elderList 用；elderGet 仍返回完整对象（档案页/编辑页取的就是它）。
function slimElderForList(elder) {
  if (!elder) return elder
  const out = Object.assign({}, elder)
  delete out.photo
  delete out.evidencePhotos
  delete out.photoRef
  delete out.evidenceRefs
  return out
}

// POST /api/elder —— 写（子女代建档，提交即建档，一并登记知情同意）

// 图片大小兜底（2026-10-26）：客户端虽有自动降质（utils/photoSize.js），
// 服务端仍要拦一道 —— elders 是**单条文档**，云数据库单文档上限 1MB，
// 四张大图直接把建档打挂，而客户端只会看到一句"网络异常"（根因被吞掉）。
// 阈值放宽到 300KB 字符（客户端目标 150KB），只拦真正异常的。
// 服务端兜底上限（客户端目标 600KB）：图片已存独立文档，不受 elders 单文档 1MB 限制。
var MAX_ELDER_PHOTO_CHARS = 800 * 1024
function assertPhotoSizes(data) {
  var fields = []
  if (data && data.photo) fields.push(['photo', data.photo])
  var ev = (data && data.evidencePhotos) || {}
  Object.keys(ev).forEach(function (k) { if (ev[k]) fields.push(['evidencePhotos.' + k, ev[k]]) })
  for (var i = 0; i < fields.length; i += 1) {
    if (String(fields[i][1]).length > MAX_ELDER_PHOTO_CHARS) {
      var err = new Error('照片过大，请重拍后重试（单张会自动压缩，这张压缩后仍太大）')
      err.code = 1
      throw err
    }
  }
}

async function elderCreate(data) {
  data = data || {}
  assertPhotoSizes(data)
  if (!data.name) throw new Error('请先填写老人称谓')
  const now = Date.now()
  const elder = {
    id: genId('elder'),
    // 数据归属：建档人即 owner（与 mock 层一致）
    ownerId: authz.userIdOf(data && data.__token),
    name: String(data.name),
    gender: data.gender || 'unknown',
    birthYear: data.birthYear || '',
    city: data.city || '',
    relation: data.relation || '',
    mobile: data.mobile || '',
    allergy: Array.isArray(data.allergy) ? data.allergy.slice() : [],
    disease: Array.isArray(data.disease) ? data.disease.slice() : [],
    note: data.note || '',
    // 医嘱：adviceTags 为结构化标签（AI 易解析），doctorAdvice 为家属补录的原文
    doctorAdvice: data.doctorAdvice || '',
    adviceTags: Array.isArray(data.adviceTags) ? data.adviceTags.slice() : [],
    // 忌口：dietTaboo 为结构化标签，dietTabooNote 为自定义补充
    dietTaboo: Array.isArray(data.dietTaboo) ? data.dietTaboo.slice() : [],
    dietTabooNote: data.dietTabooNote || '',
    // 老人照片（base64，可为空）：档案页头像位显示，拍照/相册上传
    photo: data.photo || '',
    // 凭证图（base64，可为空）：医嘱/病史各一张。文字是家属转述，图是医生原文，
    // 复诊时拿得出来。同样不进审计日志（只记「图片已更换」）。
    evidencePhotos: data.evidencePhotos || { advice: '', disease: '', allergy: '' },
    contacts: normalizeContacts(data.contacts),
    createdAt: now,
    updatedAt: now
  }
  // 图片搬去 photos 集合，elders 只留引用（2026-10-28，见 savePhoto）
  const refs0 = await splitElderPhotos(elder.id, elder.photo, elder.evidencePhotos)
  elder.photoRef = refs0.photoRef
  elder.evidenceRefs = refs0.evidenceRefs
  elder.photo = ''
  elder.evidencePhotos = { advice: '', disease: '', allergy: '' }
  await db.collection('elders').add({ data: elder })
  // 同意的范围（2026-11-03 修）：客户端在「暂不填健康信息」时会显式传 `scope: []`，
  // 意思是「这次建档不要登记健康信息同意」。旧写法 `data.scope.length ? ... : 默认`
  // 会把空数组也兜成默认三条 —— 而"暂不填"此前已写过一条撤回流水，
  // 于是建档时又补一条**时间更晚**的 grant，授权页翻成"已同意"、AI 照常可用，
  // 用户明确做过的选择被静默推翻。现在：传了数组就照办（空 = 不写同意行），
  // 只有**完全没传 scope**（老版本客户端）才用默认值兜底。
  const scopeGiven = Array.isArray(data.scope)
  const consentScope = scopeGiven
    ? data.scope.filter(function (s) { return !!s }).slice(0, 8)
    : ['ai_organize', 'photo_recognize', 'voice_ask']
  let consentId = ''
  if (consentScope.length) {
    const consent = {
      id: genId('consent'),
      elderId: elder.id,
      scope: consentScope,
      operatorName: data.operatorName || data.relation || '子女',
      kind: 'grant',
      version: (await policyOf()).version,
      at: now,
      agreedAt: dateTimeStr(new Date(now)),
      evidence: '建档提交时一并登记健康信息单独同意'
    }
    await db.collection('consents').add({ data: consent })
    consentId = consent.id
  }
  // 通知设置按 elderId 建默认项（与 mock 的 db.settings[elder.id] = {...} 等价）
  await defaultSettings(elder.id)
  return { elder: clone(await hydrateElderPhotos(elder)), consentId: consentId }
}

// DELETE /api/elder/:id —— 写（级联删除该老人的全部从属数据）
// 保留 consents 撤回记录与 audits（用于自证「按用户要求删过」），不保留任何健康内容。
async function elderRemove(data, params) {
  const id = params.id
  await assertLoggedIn(data)
  const elder = await findElder(id)
  if (!elder) throw new Error('未找到该老人档案')
  // 删档案是破坏性操作：仅建档本人可做（家庭成员可在自己手机上协作录药，但不能删档）
  await assertElderOwnerOnly(data, elder.id)
  // 药箱是家庭级的（2026-11-03）：删档案不再无脑删"挂在他名下的药"，
  // 而是等计划删完后，把**已经没有任何家人吃**的药连同库存一起清掉 ——
  // 既不会误删"另一位家人还在吃"的共享药，也不留下无主的药品/库存（含药名这类敏感信息）。
  const minePlans = ((await db.collection('plans').where({ elderId: id }).get()).data) || []
  const planMedIds = minePlans.map(function (x) { return String(x.medicineId || '') }).filter(Boolean)
  // 逐集合 where 删除 + 计数（mock 里是 filter 掉数组时顺手累加）
  const removed = {
    elder: 1,
    medicines: 0,
    plans: await removeWhere('plans', { elderId: id }),
    records: await removeWhere('records', { elderId: id }),
    inventories: 0,
    visits: await removeWhere('visits', { elderId: id }),
    notifies: await removeWhere('notifies', { elderId: id }),
    // pushTasks（微信推送队列）也要清（2026-10-26）：删完档案后队列里还留着它的
    // 到点/待会吃/库存/复诊推送，家属会在"档案已删除"之后继续收到「该吃药了」，
    // 点进去却是空页面。定时函数只写不算，这里是唯一的清理口。
    pushTasks: await removeWhere('pushTasks', { elderId: id }),
    // 图片（每张一条 photos 文档）
    photos: await removeWhere('photos', { elderId: id })
  }
  // 收尾：没有任何家人再吃的药 → 连药带库存一起删（老数据 medicine.elderId === id 也算它的）
  const orphanMeds = []
  for (let i = 0; i < planMedIds.length; i += 1) {
    const mid = planMedIds[i]
    if (orphanMeds.indexOf(mid) > -1) continue
    const left = await planRowsOfMedicine(mid)
    if (!left.length) orphanMeds.push(mid)
  }
  const legacy = ((await db.collection('medicines').where({ elderId: id }).get()).data) || []
  for (let i = 0; i < legacy.length; i += 1) {
    const m = legacy[i]
    if (!m || !m.id || orphanMeds.indexOf(m.id) > -1) continue
    // 老字段会残留：药最初只给甲，后来又把乙勾上，elderId 仍是甲。
    // 这时删甲不能删药 —— 先确认真的没人吃了（2026-11-03 修数据丢失）。
    const left = await planRowsOfMedicine(m.id)
    if (!left.length) orphanMeds.push(m.id)
  }
  // 从所有药的分配名单里摘掉他；摘完没人吃又没计划的，连药带库存一起清
  const allMedRes = await db.collection('medicines').where({}).get()
  const allMeds = (allMedRes && allMedRes.data) || []
  for (let i = 0; i < allMeds.length; i += 1) {
    const m = allMeds[i]
    if (!m || !Array.isArray(m.elderIds) || m.elderIds.map(String).indexOf(String(id)) === -1) continue
    const next = m.elderIds.map(String).filter(function (x) { return x !== String(id) })
    const patch = { elderIds: next }
    if (String(m.elderId || '') === String(id)) patch.elderId = next.length === 1 ? next[0] : ''
    await db.collection('medicines').doc(m.id).update({ data: patch }).catch(function () {})
    if (!next.length) {
      const left = await planRowsOfMedicine(m.id)
      if (!left.length && orphanMeds.indexOf(m.id) === -1) orphanMeds.push(m.id)
    }
  }
  for (let i = 0; i < orphanMeds.length; i += 1) {
    // 库存按 String 口径找（2026-11-04）：removeWhere 的 where 严格比较，
    // 数字型 medicineId 的旧库存删不掉，会留下一条「药品已删除」的余量。
    const invRows = await inventoryRowsOfMedicine(orphanMeds[i])
    for (let j = 0; j < invRows.length; j += 1) {
      await db.collection('inventories').doc(invRows[j].id).remove().then(function () {
        removed.inventories += 1
      }).catch(function () {})
    }
    const del = await removeWhere('medicines', { id: orphanMeds[i] })
    removed.medicines += del
  }
  await db.collection('elders').doc(id).remove()
  // settings 单例：删掉该老人的设置项（其余老人的设置保留）
  const settingsRes = await db.collection('settings').doc('_singleton').get()
  const settings = (settingsRes && settingsRes.data) || {}
  if (settings[id]) {
    delete settings[id]
    await db.collection('settings').doc('_singleton').set({ data: settings })
  }
  await pushAudit('elder', id, data && data.operatorName, [{ field: 'deleted', from: elder.name || id, to: '（档案已删除）' }])
  return { success: true, removed: removed }
}

// PUT /api/elder/:id —— 写（白名单部分字段）
async function elderUpdate(data, params) {
  assertPhotoSizes(data || {})
  data = data || {}
  await assertLoggedIn(data)
  const elder = await findElder(params.id)
  if (!elder) throw new Error('未找到该老人档案')
  await assertElderWrite(data, elder.id)
  // 白名单：不在表内的字段会被静默丢弃（与 elderCreate 的字段清单保持一致）
  if (data.city !== undefined && !String(data.city).trim()) throw new Error('请填写所在城市')
  if (data.relation !== undefined && !String(data.relation).trim()) throw new Error('请选择与老人的关系（称谓）')
  if (data.birthYear !== undefined && !String(data.birthYear).trim()) throw new Error('请选择出生年份')
  const patch = {}
  const changes = []
  // photo 单独处理：base64 可能上百 KB，绝不能整段进 changes（审计里会存），
  // 也不该用 String() 逐字符比对。只记「图片已更换」。
  if (data.photo !== undefined) {
    changes.push({ field: 'photo', from: elder.photoRef ? '（原图片）' : '', to: data.photo ? '（新图片）' : '' })
    // 图片存进 photos 集合，elders 只留引用（2026-10-28）
    if (elder.photoRef) {
      await db.collection('photos').doc(elder.photoRef).remove().catch(function () {})
    }
    patch.photoRef = await savePhoto(elder.id, data.photo)
    patch.photo = ''
  }
  // 凭证图同样单独处理：base64 不进审计，只记哪张换了
  if (data.evidencePhotos !== undefined) {
    const ev = data.evidencePhotos || {}
    const before = elder.evidencePhotos || { advice: '', disease: '' }
    const evKeys = ['advice', 'disease', 'allergy']
    evKeys.forEach(function (k) {
      const nv = ev[k] !== undefined ? ev[k] : (before[k] || '')
      if (String(nv) !== String(before[k] || '')) {
        changes.push({ field: 'evidencePhotos.' + k, from: before[k] ? '（原图片）' : '', to: nv ? '（新图片）' : '' })
      }
    })
    // 逐张搬进 photos：新图存一条并删旧的；本次没传的保留原引用
    const oldRefs = elder.evidenceRefs || {}
    const nextRefs = {}
    for (let i = 0; i < evKeys.length; i += 1) {
      const k = evKeys[i]
      const incoming = String((data.evidencePhotos || {})[k] || '')
      if (incoming) {
        if (oldRefs[k]) await db.collection('photos').doc(oldRefs[k]).remove().catch(function () {})
        nextRefs[k] = await savePhoto(elder.id, incoming)
      } else {
        nextRefs[k] = oldRefs[k] || ''
      }
    }
    patch.evidenceRefs = nextRefs
    patch.evidencePhotos = { advice: '', disease: '', allergy: '' }
  }
  if (data.contacts !== undefined) {
    const nextContacts = normalizeContacts(data.contacts)
    const beforeCount = (elder.contacts || []).length
    if (nextContacts.length !== beforeCount || JSON.stringify(nextContacts) !== JSON.stringify(elder.contacts || [])) {
      changes.push({ field: 'contacts', from: beforeCount + ' 位', to: nextContacts.length + ' 位' })
    }
    patch.contacts = nextContacts
  }
  const fields = [
    'name', 'gender', 'birthYear', 'city', 'relation', 'mobile',
    'note', 'doctorAdvice', 'dietTabooNote'
  ]
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(elder[f]) !== String(data[f])) changes.push({ field: f, from: elder[f], to: data[f] })
    patch[f] = data[f]
  })
  const listFields = ['allergy', 'disease', 'adviceTags', 'dietTaboo']
  listFields.forEach(function (f) {
    if (!Array.isArray(data[f])) return
    if ((elder[f] || []).join('、') !== data[f].join('、')) {
      changes.push({ field: f, from: (elder[f] || []).join('、'), to: data[f].join('、') })
    }
    patch[f] = data[f].slice()
  })
  patch.updatedAt = Date.now()
  patch.updatedBy = data.operatorName || '子女'
  // F-A03：修改留痕（updated_at + 操作人），服务端可查到修改前后值
  await db.collection('elders').doc(params.id).update({ data: patch })
  await pushAudit('elder', elder.id, patch.updatedBy, changes)
  return await findElder(params.id)
}

// 云数据库的集合**不会**随首次写入自动创建：往不存在的集合 add/update 会直接报
// ResourceNotFound（DATABASE_COLLECTION_NOT_EXIST）。新功能引入新集合
// （_pairings 配对码 / _profiles 用户资料）时必须显式确保它存在。
// 已存在时 createCollection 抛 Duplicate，忽略即可——本函数是幂等的。
async function ensureCollection(name) {
  try {
    await db.createCollection(name)
  } catch (e) {
    // 已存在或权限不足：交给后续真正的写操作去暴露问题
  }
}

// ===== 家庭配对（老人端 ↔ 子女端互通）=====
// 问题：老人端与子女端是两个微信号（两个 openid → 两个 userId）。不配对的话，
// 老人登录自己的微信看不到家人在子女端建的档案。机制：子女端生成 6 位一次性配对码
// （10 分钟有效）→ 老人端输入 → 其 userId 记入该档案的 members。
const PAIR_TTL_MS = 10 * 60 * 1000

async function pairCreate(data) {
  data = data || {}
  if (!data.elderId) throw new Error('缺少档案信息')
  const elder = await findElder(data.elderId)
  if (!elder) throw new Error('未找到该老人档案')
  // 只有建档本人能邀请，否则任何拿到 elderId 的人都能把自己塞进别人家里
  await assertElderOwnerOnly(data, data.elderId)
  await ensureCollection('_pairings')
  const nowMs = Date.now()
  // 重新生成即作废旧码（2026-10-26）：否则"再生成一个更安全"是假的，
  // 之前泄露出去的那个还能一直用到过期。
  await db.collection('_pairings').where({ elderId: elder.id }).remove().catch(function () {})
  // 6 位码只有 90 万个可能，必须查重：撞码会让家人被加进**别人家**
  const existing = await db.collection('_pairings').where({}).get().catch(function () { return { data: [] } })
  const taken = {}
  ;((existing && existing.data) || []).forEach(function (p) {
    if (Number(p.expiresAt) > nowMs) taken[String(p.code)] = true
  })
  let code = ''
  for (let i = 0; i < 20; i += 1) {
    const candidate = String(Math.floor(100000 + Math.random() * 900000))
    if (!taken[candidate]) { code = candidate; break }
  }
  if (!code) throw new Error('暂时生成不出号码，请稍后再试')
  await db.collection('_pairings').add({
    data: {
      id: 'pair-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6),
      code: code, elderId: elder.id, ownerId: elder.ownerId,
      createdAt: nowMs, expiresAt: nowMs + PAIR_TTL_MS
    }
  })
  return {
    code: code, elderName: elder.name, expiresIn: PAIR_TTL_MS / 1000,
    tip: '把这个号码告诉家人，在「我的 → 加入家庭」里输入'
  }
}

async function pairJoin(data) {
  data = data || {}
  const code = String(data.code || '').trim()
  if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位数字配对码')
  const uid = authz.userIdOf(data && data.__token)
  if (!uid) throw new Error('请先登录后再输入配对码')
  const now = Date.now()
  await ensureCollection('_pairings')
  const res = await db.collection('_pairings').where({ code: code }).get()
  const sameCode = (res && res.data) || []
  if (!sameCode.length) throw new Error('配对码不对，请让家人重新生成一个')
  // 同码可能有多条历史记录（过期没清 / 早期数据）：用**未过期的最新一条**，
  // 否则会拿老记录误报"已过期"，而新码其实是好的（2026-10-26）
  const alive = sameCode.filter(function (p) { return Number(p.expiresAt) >= now })
  const rec = (alive.length ? alive : sameCode).sort(function (a, b) {
    return Number(b.createdAt) - Number(a.createdAt)
  })[0]
  // 配对码一次性：先删再用，防止同一码被反复用来加人
  await db.collection('_pairings').doc(rec._id || rec.id).remove()
  if (Number(rec.expiresAt) < now) throw new Error('配对码已过期（10 分钟内有效），请让家人重新生成')
  const elder = await findElder(rec.elderId)
  if (!elder) throw new Error('这份档案已经不在了，请让家人重新建档')
  if (String(uid) === String(elder.ownerId)) {
    return { elder: elder, joined: false, alreadyOwner: true }
  }
  const members = Array.isArray(elder.members) ? elder.members.slice() : []
  if (members.indexOf(uid) < 0) members.push(uid)
  await db.collection('elders').doc(elder.id).update({
    data: { members: members, updatedAt: now, updatedBy: data.operatorName || '家人' }
  })
  return { elder: await findElder(elder.id), joined: true }
}

// ===== 用户资料 profile（头像 / 昵称）=====
// 早前这一层**整个缺失**：mock 有假实现（只 return 不存），cloud 连 handler 都没有，
// 于是「更新头像昵称」在线上永远失效。现在按 userId 落到 _profiles 集合
// （_id = userId，一人一条）。
async function userProfile(data) {
  data = data || {}
  const uid = authz.userIdOf(data && data.__token) || ''
  let rec = null
  if (uid) {
    try { rec = await db.collection('_profiles').doc(uid).get() } catch (e) { rec = null }
  }
  rec = rec && rec.data ? rec.data : null
  return {
    nickName: (rec && rec.nickName) || '微信用户',
    avatarUrl: (rec && rec.avatarUrl) || '',
    mobile: (rec && rec.mobile) || '',
    level: (rec && rec.level) || 'VIP 1',
    registeredAt: (rec && rec.registeredAt) || Date.now(),
    hasCustom: !!rec
  }
}

async function userProfileUpdate(data) {
  data = data || {}
  const uid = authz.userIdOf(data && data.__token) || ''
  if (!uid) throw new Error('请先登录后再修改资料')
  const nickName = String(data.nickName || '').trim()
  if (nickName.length > 20) throw new Error('昵称最多 20 个字')
  await ensureCollection('_profiles')
  let prev = null
  try { prev = await db.collection('_profiles').doc(uid).get() } catch (e) { prev = null }
  prev = prev && prev.data ? prev.data : {}
  // ⚠️ 不要在这里写 `_id`（2026-11-02 修）：`doc(uid).set({ data })` 的 data 里带 `_id`
  // 会被 CloudBase 判为非法参数，整次保存失败——本地 mock 不校验，所以只在线上表现为
  // "个人资料改不了"。文档 id 由 doc(uid) 决定，这里只留业务字段 id。
  const doc = {
    id: uid,
    nickName: nickName || prev.nickName || '微信用户',
    avatarUrl: data.avatarUrl !== undefined ? String(data.avatarUrl || '') : (prev.avatarUrl || ''),
    mobile: data.mobile !== undefined ? String(data.mobile || '') : (prev.mobile || ''),
    level: prev.level || 'VIP 1',
    registeredAt: prev.registeredAt || Date.now(),
    updatedAt: Date.now()
  }
  await db.collection('_profiles').doc(uid).set({ data: doc })
  return doc
}

// ===== 药品 medicine =====

// 药品 <-> 用药计划自动同步（口径与 mock 的 syncPlanForMedicine 一致）：
// 药品有 times 就保证有一条启用中的计划；times 变了同步并 version 自增 + 旧版本归档。
async function syncPlanForMedicine(med, by) {
  if (!med || !med.times || !med.times.length) return null
  // String 口径（2026-11-04）：历史计划里 medicineId 存成数字时认不出已有计划 → 重复建计划，
  // 同一位家人今天这味药会出现两行。
  const allPlans = await planRowsOfMedicine(med.id)
  const target = allPlans.filter(function (p) { return String(p.elderId || '') === String(med.elderId || '') })[0] || null
  if (!target) {
    const now = Date.now()
    const plan = {
      id: genId('plan'),
      elderId: med.elderId,
      medicineId: med.id,
      times: med.times.slice(),
      startDate: u.dateStr(new Date()),
      endDate: '',
      enabled: true,
      status: 'active',
      version: 1,
      note: '随药品自动同步',
      createdAt: now,
      updatedAt: now
    }
    await db.collection('plans').add({ data: plan })
    return plan
  }
  const before = (target.times || []).join('/')
  const after = med.times.join('/')
  if (before === after) return target
  await db.collection('planVersions').add({
    data: {
      id: genId('planver'),
      planId: target.id,
      version: target.version || 1,
      times: (target.times || []).slice(),
      archivedAt: Date.now()
    }
  })
  await db.collection('plans').doc(target.id).update({
    data: { times: med.times.slice(), version: (target.version || 1) + 1, updatedAt: Date.now() }
  })
  await pushAudit('plan', target.id, by, [{ field: 'times', from: before, to: after }])
  return target
}

// 给某位家人建/更新一条用药计划（家庭药箱的"分配"动作，2026-11-03）
// 与 syncPlanForMedicine 的区别：明确指定 elderId，不再依赖 med.elderId。
async function ensurePlanFor(med, elderId, by) {
  if (!med || !med.id || !elderId) return null
  const times = (med.times || []).slice()
  if (!times.length) return null // 还没排时间：只放进药箱，等补全后再分配
  const rowsOfMed = await planRowsOfMedicine(med.id)
  const target = rowsOfMed.filter(function (p) { return String(p.elderId || '') === String(elderId || '') })[0] || null
  if (!target) {
    const now = Date.now()
    const plan = {
      id: genId('plan'),
      elderId: elderId,
      medicineId: med.id,
      times: times,
      startDate: u.dateStr(new Date()),
      endDate: '',
      enabled: true,
      status: 'active',
      version: 1,
      note: '随药品分配自动生成',
      createdAt: now,
      updatedAt: now
    }
    await db.collection('plans').add({ data: plan })
    return plan
  }
  const before = (target.times || []).join('/')
  const after = times.join('/')
  const patch = {}
  if (before !== after) patch.times = times
  // 只有"因取消分配而停用"的才自动恢复；用户在计划页主动暂停的不动（2026-11-03）
  if (target.enabled === false && target.pausedBy !== 'user') {
    patch.enabled = true
    patch.status = 'active'
    patch.pausedBy = ''
  }
  if (!Object.keys(patch).length) return target
  patch.updatedAt = Date.now()
  if (before !== after) {
    // 与 mock 同口径：改时间要归档旧版本并留审计（历史可追溯）
    await db.collection('planVersions').add({
      data: {
        id: genId('planver'),
        planId: target.id,
        version: target.version || 1,
        times: (target.times || []).slice(),
        archivedAt: Date.now()
      }
    })
    patch.version = (target.version || 1) + 1
  }
  await db.collection('plans').doc(target.id).update({ data: patch })
  if (before !== after) {
    await pushAudit('plan', target.id, by, [{ field: 'times', from: before, to: after }])
  }
  return target
}

// 把"给谁吃"同步成 plans：新选中的建计划，取消的**停用**（保留历史与版本，不硬删）
async function syncMedicineAssignments(med, elderIds, by) {
  const targets = (elderIds || []).map(String).filter(Boolean)
  for (let i = 0; i < targets.length; i += 1) {
    if (!(await findById('elders', targets[i]))) throw new Error('未找到该老人档案')
    await ensurePlanFor(med, targets[i], by)
  }
  const plans = await planRowsOfMedicine(med.id)
  for (let i = 0; i < plans.length; i += 1) {
    const p = plans[i]
    const keep = targets.indexOf(String(p.elderId)) > -1
    if (!keep && p.enabled !== false) {
      // pausedBy='assign'：这是"取消分配"导致的停用，重新勾回来可以自动恢复；
      // 用户自己在计划页按的暂停是 'user'，不能被任何"改药时间"的操作顺手复活。
      await db.collection('plans').doc(p.id).update({
        data: { enabled: false, status: 'stopped', pausedBy: 'assign', updatedAt: Date.now() }
      })
    }
  }
}

// GET /api/medicine/list —— 读（归属：按 elderId 校）
async function medicineList(data) {
  data = data || {}
  await assertLoggedIn(data)
  // 老调用方还会传 elderId：先校验访问权，但返回的是**全家**的药（家庭药箱口径，2026-11-03）
  if (data.elderId) await assertElderRead(data, data.elderId)
  const fam = await ownedFamilies(data)
  const res = await db.collection('medicines').where({}).get()
  const meds = (res && res.data) || []
  const mine = meds.filter(function (m) { return inMyFamily(m, fam) })
  // 「给谁吃」由 plans 反查：一次取全量再内存归并（家庭规模很小，避免 N+1）
  let plans = []
  let elders = []
  try {
    const pr = await db.collection('plans').where({}).get()
    plans = (pr && pr.data) || []
    const er = await db.collection('elders').where({}).get()
    elders = (er && er.data) || []
  } catch (e) { /* 集合缺失按空处理 */ }
  const nameOf = {}
  elders.forEach(function (e) { nameOf[e.id] = e.name || '家人' })
  const eatersOf = {}
  const pausedOf = {}
  plans.forEach(function (p) {
    if (!p.medicineId) return
    if (fam.ids !== null && (fam.ids || []).indexOf(p.elderId) === -1) return
    const row = {
      elderId: p.elderId,
      elderName: nameOf[p.elderId] || '家人',
      planId: p.id,
      times: (p.times || []).slice(),
      enabled: p.enabled !== false
    }
    // 只有"启用中"的才算「给谁吃」；已停用的单独给 paused（2026-11-03）。
    // 旧写法把停用的也塞进 eaters，编辑页会把它预选回来 —— 用户取消分配后
    // 只改个药名保存，提醒就被悄悄恢复了。
    const bag = row.enabled ? eatersOf : pausedOf
    ;(bag[p.medicineId] = bag[p.medicineId] || []).push(row)
  })
  return {
    list: mine.map(function (m) {
      return Object.assign({}, m, {
        eaters: eatersOf[m.id] || [],
        paused: pausedOf[m.id] || []
      })
    })
  }
}

// POST /api/medicine —— 写
async function medicineCreate(data) {
  data = data || {}
  await assertLoggedIn(data)
  const fam = await ownedFamilies(data)
  // 分配对象：新的客户端用 elderIds（可多选），老客户端用单个 elderId。
  // 两者都可以为空 —— 空 = 只放进家庭药箱，谁都没吃（不产生提醒）。
  const targets = normalizeElderIds(data)
  for (let i = 0; i < targets.length; i += 1) {
    if (!(await findById('elders', targets[i]))) throw new Error('请先创建老人档案')
    await assertElderWrite(data, targets[i])
  }
  // 药的主人由**目标家人的归属**决定（2026-11-03）：一个账号同时属于两个家庭时，
  // 按 ownerIds[0] 会把药落进另一个家。没有目标家人时才退回"我的家庭"。
  const ownerId = targets.length
    ? (await ownerIdOfElderId(targets[0])) || (await familyOwnerOf(data, fam))
    : (await familyOwnerOf(data, fam))
  if (typeof data.name !== 'string' || !data.name.trim()) throw new Error('请填写药品名称')
  const med = {
    id: genId('med'),
    // 家庭归属（2026-11-03）：药属于"家"，不属于某位家人
    ownerId: ownerId,
    // elderId 只为兼容老读法保留：只有"恰好分配给一位家人"时才写
    elderId: targets.length === 1 ? targets[0] : '',
    // 分配名单（2026-11-03）：即使还没排时间（不建 plan），也要记住"这药是给谁的"，
    // 否则家人补完时间后不知道该给谁建计划，提醒链路就断了。
    elderIds: targets.slice(),
    name: String(data.name),
    spec: data.spec || '',
    dose: data.dose || '',
    unit: data.unit || '片',
    times: checkedTimes(data.times, ['08:00']),
    isKeyMed: !!data.isKeyMed,
    reminderText: data.reminderText || '',
    source: data.source || 'manual',
    // 药盒照片（base64，可为空）：药品列表缩略图；拍照识药时可顺手留存药盒照
    photo: data.photo || '',
    createdAt: Date.now()
  }
  await db.collection('medicines').add({ data: med })
  // 分配：每位选中的家人都落一条 plan（提醒由 plan 驱动）；没选人就不建计划
  for (let i = 0; i < targets.length; i += 1) {
    await ensurePlanFor(med, targets[i], data.operatorName)
  }
  // 老数据兼容：以前用 med.elderId 反查归属，这里由 plan 兜住，不再依赖
  return Object.assign({}, med, { syncedPlan: targets.length > 0 })
}

// PUT /api/medicine/:id —— 写（部分字段）
async function medicineUpdate(data, params) {
  data = data || {}
  await assertLoggedIn(data)
  const med = await findById('medicines', params.id)
  if (!med) throw new Error('未找到该药品')
  await assertMedicineWrite(data, params.id)
  if (data.name !== undefined && (typeof data.name !== 'string' || !data.name.trim())) {
    throw new Error('请填写药品名称')
  }
  const patch = {}
  const changes = []
  // 单位改之前的老值（改完要同步到这条药的库存，见下面 2026-11-04 的说明）
  const oldUnit = med.unit
  // photo 单独处理：base64 不进 changes/审计日志，只记「图片已更换」
  if (data.photo !== undefined && med.photo !== data.photo) {
    changes.push({ field: 'photo', from: med.photo ? '（原图片）' : '', to: data.photo ? '（新图片）' : '' })
    patch.photo = data.photo
  }
  const fields = ['name', 'spec', 'dose', 'unit', 'reminderText', 'source']
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(med[f]) !== String(data[f])) changes.push({ field: f, from: med[f], to: data[f] })
    patch[f] = data[f]
  })
  if (data.times !== undefined) {
    if (!Array.isArray(data.times)) throw new Error('服用时间格式不正确，请重新选择时间')
    const times = normalizeTimes(data.times)
    if (!times.length) throw new Error('请至少保留一个服用时间')
    changes.push({ field: 'times', from: (med.times || []).join('/'), to: times.join('/') })
    patch.times = times
  }
  if (data.isKeyMed !== undefined && !!med.isKeyMed !== !!data.isKeyMed) {
    changes.push({ field: 'isKeyMed', from: !!med.isKeyMed, to: !!data.isKeyMed })
    patch.isKeyMed = !!data.isKeyMed
  }
  patch.updatedAt = Date.now()

  await db.collection('medicines').doc(params.id).update({ data: patch })
  await pushAudit('medicine', params.id, data.operatorName, changes)
  // 单位改了要跟着改这条药的库存（2026-11-04，与 mock 同口径）：
  // 药品页的余量文案用的是库存行自己的 unit，药从「片」改成「粒」而库存还写「片」，
  // 用户看到的就是「库存没跟药走」。只同步本来跟着药单位的行（unit 等于旧药单位或为空），
  // 用户自己挑过别的单位的库存不动。
  if (patch.unit !== undefined && String(oldUnit || '') !== String(patch.unit || '')) {
    const invRows = await inventoryRowsOfMedicine(params.id)
    for (let i = 0; i < invRows.length; i += 1) {
      const row = invRows[i]
      if (String(row.unit || '') === String(oldUnit || '') || !row.unit) {
        await db.collection('inventories').doc(row.id).update({ data: { unit: patch.unit, updatedAt: Date.now() } }).catch(function () {})
      }
    }
  }

  const fresh = await findById('medicines', params.id)
  // 「给谁吃」可多选（2026-11-03）：传 elderIds 就按它重排分配
  let assigned = Array.isArray(fresh.elderIds) ? fresh.elderIds.slice() : []
  if (data.elderIds !== undefined) {
    // 先校验**全部**目标家人都能写，再落名单（2026-11-03）：
    // 旧写法直接写库，等于给自己家的药随便塞一个别家的 elderId，
    // 对方今日页就会冒出你家的药名与剂量，而对方无权删除。
    const next = normalizeElderIds(data)
    for (let i = 0; i < next.length; i += 1) {
      if (!(await findById('elders', next[i]))) throw new Error('未找到该老人档案')
      await assertElderWrite(data, next[i])
    }
    assigned = next
    // 兼容字段同步：取消到只剩一位时跟着变，取消光就清空。
    // 否则 med.elderId 会一直指着"已取消分配"的人，后续删档判断会被它误导（2026-11-03）
    await db.collection('medicines').doc(params.id).update({
      data: { elderIds: assigned, elderId: assigned.length === 1 ? assigned[0] : '' }
    }).catch(function () {})
    await syncMedicineAssignments(fresh, assigned, data.operatorName)
  }
  // 补全/修改时间时，给名单上的每位家人补建计划（拍照存药→家人补时间→提醒接上）
  if (patch.times && assigned.length) {
    for (let i = 0; i < assigned.length; i += 1) {
      await ensurePlanFor(Object.assign({}, fresh, { times: patch.times }), assigned[i], data.operatorName)
    }
  }
  // 时间改了要同步到**所有**已分配的计划：家庭药箱里 times 是药级字段，
  // 只改药不改计划，老人端还按老时间提醒（syncPlanForMedicine 只看单条老 elderId，已不够用）。
  if (patch.times) {
    const rows = await planRowsOfMedicine(params.id)
    for (let i = 0; i < rows.length; i += 1) {
      const p = rows[i]
      if ((p.times || []).join('/') === patch.times.join('/')) continue
      // 与 mock 同口径：归档旧版本 + 审计，再改
      await db.collection('planVersions').add({
        data: {
          id: genId('planver'),
          planId: p.id,
          version: p.version || 1,
          times: (p.times || []).slice(),
          archivedAt: Date.now()
        }
      })
      await db.collection('plans').doc(p.id).update({
        data: { times: patch.times.slice(), version: (p.version || 1) + 1, updatedAt: Date.now() }
      })
      await pushAudit('plan', p.id, data.operatorName,
        [{ field: 'times', from: (p.times || []).join('/'), to: patch.times.join('/') }])
    }
  }
  return Object.assign({}, fresh, { syncedPlan: true })
}

// DELETE /api/medicine/:id —— 写（级联删 plans + inventories；records 保留为历史留痕）
// 删除某个对象派生出来的站内通知（2026-11-02）：
// 通知 id 是幂等键（missed-<planId>-<date>-<time> / stock-<invId>-<date>-<kind>），
// 对象删了但通知留着 → 永久残留、角标降不下去、点进去目标已消失。
// 按前缀清通知（不依赖 elderId）：家庭级资源没有归属家人，
// 旧的 cleanupDerivedNotices 以 elderId 为前提，对它们恒为空转（2026-11-03）。
async function cleanupNoticesByPrefix(prefixes) {
  if (!prefixes || !prefixes.length) return 0
  try {
    const res = await db.collection('notifies').where({}).get()
    const rows = (res && res.data) || []
    const dead = rows.filter(function (n) {
      const id = String(n.id || '')
      return prefixes.some(function (p) { return id.indexOf(p) === 0 })
    })
    for (const n of dead) {
      // 老数据的 _id 不等于业务 id：doc().remove() 内部会按 id 字段再解析一次
      await db.collection('notifies').doc(n.id).remove().catch(function () {})
    }
    return dead.length
  } catch (e) {
    return 0
  }
}

async function cleanupDerivedNotices(elderId, prefixes) {
  if (!elderId || !prefixes || !prefixes.length) return 0
  try {
    const res = await db.collection('notifies').where({ elderId: elderId }).get()
    const rows = (res && res.data) || []
    const dead = rows.filter(function (n) {
      const id = String(n.id || '')
      return prefixes.some(function (p) { return id.indexOf(p) === 0 })
    })
    for (const n of dead) {
      await db.collection('notifies').doc(n.id).remove().catch(function () {})
    }
    return dead.length
  } catch (e) {
    return 0
  }
}

async function medicineRemove(data, params) {
  const id = params.id
  // 删药是破坏性操作（连带删计划/库存/派生通知，且没有回收站）：
  // 与删档案一样只认家庭主人，成员可以协作改药但不能一键抹掉全家的药（2026-11-03）
  await assertMedicineOwnerOnly(data, id)
  const med = await findMedicine(id)
  // 删之前先记下派生的 plan / inventory id（删完就查不到了）
  let planIds = []
  let invIds = []
  let elderIds = []
  try {
    // String 口径取派生行（2026-11-04）：where({medicineId}) 严格比较，数字型查不到，
    // 结果药删掉了、计划和库存原地不动 —— 界面上立刻多出一条孤儿库存。
    const p = await planRowsOfMedicine(id)
    planIds = p.map(function (x) { return String(x.id || '') }).filter(Boolean)
    elderIds = p.map(function (x) { return String(x.elderId || '') }).filter(Boolean)
    const i = await inventoryRowsOfMedicine(id)
    invIds = i.map(function (x) { return String(x.id || '') }).filter(Boolean)
    for (let k = 0; k < p.length; k += 1) await db.collection('plans').doc(p[k].id).remove().catch(function () {})
    for (let k = 0; k < i.length; k += 1) await db.collection('inventories').doc(i[k].id).remove().catch(function () {})
  } catch (e) { /* 查不到就跳过清理，别因此删不掉药 */ }
  await db.collection('medicines').doc(id).remove()
  const prefixes = []
  planIds.forEach(function (p) { prefixes.push('missed-' + p + '-') })
  invIds.forEach(function (v) {
    prefixes.push('stock-' + v + '-')
    // 扣到 0 时写的是 stock-empty- 前缀（deductStock），漏了它会永久残留（2026-11-03）
    prefixes.push('stock-empty-' + v + '-')
  })
  // 家庭级药可能分配给多位家人：每位名下的派生通知都要清（2026-11-03）
  if (med && med.elderId) elderIds.push(med.elderId)
  const uniqElders = elderIds.filter(function (v, i) { return elderIds.indexOf(v) === i })
  for (let i = 0; i < uniqElders.length; i += 1) {
    await cleanupDerivedNotices(uniqElders[i], prefixes)
  }
  return { success: true }
}

// ===== 库存 inventory =====

// POST /api/inventory —— 写（同一药品只有一条库存，重复提交按更新处理）
async function inventoryCreate(data) {
  data = data || {}
  const med = await findMedicine(data.medicineId)
  if (!med) throw new Error('未找到该药品，无法录入库存')
  await assertMedicineWrite(data, med.id)
  const fam = await ownedFamilies(data)
  // 库存是家庭级的（2026-11-03）：一盒药谁吃都从这盒扣，不再按档案分裂成多份
  const ownerId = (await medicineOwnerId(med)) || (await familyOwnerOf(data, fam))
  let stock = ''
  if (data.stock !== undefined && data.stock !== null && data.stock !== '') {
    const n = toHalfStep(data.stock)
    if (n === null) throw new Error('库存请填 0 以上的数字，最小步进 0.5')
    stock = n
  }
  const expire = parseExpire(data.expiredAt)
  if (!expire.ok) throw new Error('有效期请按 2026-09 或 2026-09-30 填写')
  let threshold = ''
  if (data.lowThreshold !== undefined && data.lowThreshold !== null && data.lowThreshold !== '') {
    const t = toHalfStep(data.lowThreshold)
    if (t === null) throw new Error('提醒阈值请填 0 以上的数字')
    threshold = t
  } else {
    // 阈值按"实际在吃的人数"算：共享药两人吃，日耗是单人两倍，3 天量也该翻倍
    threshold = defaultLowThreshold(med, await activeEaterCount(med.id))
  }
  // 唯一性：同一家庭同一种药只有一条库存（老数据可能按 elderId 分开，这里一并收拢）
  // 不用 where({medicineId})（2026-11-04 修）：云托管与 mem-db 的 where 都是严格比较，
  // 历史数据里 medicineId 存成数字时查不到 → 又新建一条，而读接口按 String 口径只显示一条，
  // 两边数字再次对不上。这里全量读一次再按 String 过滤，与 uniqueInventories 同口径。
  const allInvRes = await db.collection('inventories').where({}).get()
  const dupRows = ((allInvRes && allInvRes.data) || []).filter(function (x) {
    return String(x.medicineId || '') === String(med.id) && inMyFamily(x, fam)
  })
  // 保留哪一条必须与**读接口/扣减**同一个口径（2026-11-04 修）：
  // 旧写法取 dupRows[0]（注释还写"最新那条"），而列表页显示的是 pickInventoryFor 挑出来的那条 ——
  // 两条不是同一条时，用户改的会是看不见的那条，眼前这条被删掉。
  const existing = pickInventoryFor(dupRows) || null
  // 历史脏数据（改家庭级之前按档案分裂的多条）：保留一条，其余合并掉，
  // 否则扣减只落其中一条、另一个页面显示另一条，数字永远对不上（2026-11-03）。
  // 被合并掉的旧行派生过的「库存不足/已过期」通知一起清（2026-11-04，与 update 同口径）
  const droppedPrefixes = []
  for (let i = 0; i < dupRows.length; i += 1) {
    if (!existing || dupRows[i].id === existing.id) continue
    droppedPrefixes.push('stock-' + dupRows[i].id + '-')
    droppedPrefixes.push('stock-empty-' + dupRows[i].id + '-')
    await db.collection('inventories').doc(dupRows[i].id).remove().catch(function () {})
  }
  await cleanupNoticesByPrefix(droppedPrefixes)
  if (existing) {
    const changes = []
    const next = { stock: stock, unit: data.unit || existing.unit || med.unit || '片', lowThreshold: threshold, expiredAt: expire.norm }
    const patch = { ownerId: ownerId }
    Object.keys(next).forEach(function (f) {
      if (String(existing[f]) !== String(next[f])) changes.push({ field: f, from: existing[f], to: next[f] })
      patch[f] = next[f]
    })
    patch.updatedAt = Date.now()
    await db.collection('inventories').doc(existing.id).update({ data: patch })
    await pushAudit('inventory', existing.id, data.operatorName, changes)
    // 注意：不要在这里改 id。调用方（页面/通知）手里可能正拿着旧 id，
    // 换 id 会让它们的下一次 update 变成「未找到该库存记录」。
    // 历史随机 id 由 tools/fix-family-box 迁移脚本统一收敛（2026-11-03）。
    const fresh = await findInventory(existing.id)
    return await decorateInventory(fresh)
  }
  // 幂等编号（2026-11-03）：同一家庭同一种药永远落到同一个文档。
  // 之前用随机 id + "先查后写"，弱网重试或两人同时点「+」会生成两条库存，
  // 之后扣减只落其中一条，另一条永远不动。固定 id + set() 让并发收敛到同一条。
  const item = {
    id: inventoryDocId(ownerId, med.id),
    ownerId: ownerId,
    elderId: '',
    medicineId: med.id,
    stock: stock,
    unit: data.unit || med.unit || '片',
    lowThreshold: threshold,
    expiredAt: expire.norm,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  await db.collection('inventories').doc(item.id).set({ data: item })
  await pushAudit('inventory', item.id, data.operatorName, [{ field: 'created', from: '', to: '库存条目' }])
  return await decorateInventory(item)
}

// GET /api/inventory/list —— 读（家庭级：全家的药箱库存，2026-11-03）
async function inventoryList(data) {
  data = data || {}
  await assertLoggedIn(data)
  if (data.elderId) await assertElderRead(data, data.elderId)
  const fam = await ownedFamilies(data)
  const res = await db.collection('inventories').where({}).get()
  const mine = ((res && res.data) || []).filter(function (x) { return inMyFamily(x, fam) })
  // 一药一条（2026-11-04 修）：历史脏数据可能给同一个药留了多条库存，
  // 原样返回会让药品页取一条、库存页铺多条，两页显示两个数字。
  const list = await Promise.all(uniqueInventories(mine).map(decorateInventory))
  return { list: list }
}

// DELETE /api/inventory/:id —— 写（只删这条余量记录，药品本身保留）
// 用户录错药/录错数量后此前没有任何删除入口，只能把数字改成 0，
// 列表里永远留一条"未管理库存"（2026-10-26 补，与 mock 同口径）。
async function inventoryRemove(data, params) {
  data = data || {}
  const id = params.id
  await assertInventoryWrite(data, id)
  const row = await findById('inventories', id)
  if (!row) throw new Error('未找到该库存记录')
  await db.collection('inventories').doc(id).remove()
  // 删库存也要清掉它派生的通知（2026-11-03 修）：家庭级库存没有 elderId，
  // 旧写法 `if (row.elderId)` 恒为假 —— 删了库存，"库存不足/已过期"却永远留在通知页，
  // 点进去还是个空页面。改成按前缀直接删，不再依赖归属字段。
  await cleanupNoticesByPrefix(['stock-' + id + '-', 'stock-empty-' + id + '-'])
  return { success: true, removed: 1 }
}

// GET /api/inventory/low-stock —— 读（装饰后再按 low/expiring/expired 过滤；归属：按 elderId 校）
async function inventoryLowStock(data) {
  data = data || {}
  await assertLoggedIn(data)
  if (data.elderId) await assertElderRead(data, data.elderId)
  // 家庭级（2026-11-03）：低库存/临期按全家药箱算，不再按单个档案
  const fam = await ownedFamilies(data)
  const res = await db.collection('inventories').where({}).get()
  const mine = ((res && res.data) || []).filter(function (x) { return inMyFamily(x, fam) })
  // 与 inventoryList 同一个收敛口径（2026-11-04）：一药一条，否则同一种药会重复告警
  const list = await Promise.all(uniqueInventories(mine).map(decorateInventory))
  return { list: list.filter(function (i) { return i.low || i.expiring || i.expired }) }
}

// PUT /api/inventory/:id —— 写
async function inventoryUpdate(data, params) {
  data = data || {}
  await assertLoggedIn(data)
  const item = await findInventory(params.id)
  if (!item) throw new Error('未找到该库存记录')
  await assertInventoryWrite(data, params.id)

  const patch = {}
  const changes = []

  if (data.stock !== undefined) {
    if (data.stock === '' || data.stock === null) {
      changes.push({ field: 'stock', from: item.stock, to: '' })
      patch.stock = ''
    } else {
      const n = toHalfStep(data.stock)
      if (n === null) throw new Error('库存请填 0 以上的数字，最小步进 0.5')
      changes.push({ field: 'stock', from: item.stock, to: n })
      patch.stock = n
    }
  }
  if (data.lowThreshold !== undefined) {
    // 留空 = 按 3 天量自动算（2026-11-03 修）：页面标签就是这么写的，创建分支也是这个口径。
    // 旧写法直接 toHalfStep('')，而 Number('') === 0 → 阈值被写成 0，
    // 只有剩 0 片才告警，等于"清空阈值"把低库存提醒关掉了。
    let t
    if (data.lowThreshold === '' || data.lowThreshold === null) {
      // 与创建分支同口径：按"实际在吃的人数"算，否则两人共吃的药一清空阈值就回落成单人量
      t = defaultLowThreshold(await findMedicine(item.medicineId), await activeEaterCount(item.medicineId))
    } else {
      t = toHalfStep(data.lowThreshold)
      if (t === null) throw new Error('提醒阈值请填 0 以上的数字')
    }
    changes.push({ field: 'lowThreshold', from: item.lowThreshold, to: t })
    patch.lowThreshold = t
  }
  if (data.expiredAt !== undefined) {
    const expire = parseExpire(data.expiredAt)
    if (!expire.ok) throw new Error('有效期请按 2026-09 或 2026-09-30 填写')
    changes.push({ field: 'expiredAt', from: item.expiredAt, to: expire.norm })
    patch.expiredAt = expire.norm
  }
  if (data.unit !== undefined) patch.unit = data.unit

  patch.updatedAt = Date.now()

  await db.collection('inventories').doc(params.id).update({ data: patch })
  await pushAudit('inventory', params.id, data.operatorName, changes)

  // 顺手收拢历史重复行（2026-11-04，与 mock 同口径）：改家庭级之前按档案分裂的库存
  // 会让同一个药留下好几条。读接口已收敛成一条，但用户点「+ / -」走的是这条 update ——
  // 只收敛读不收敛写，重复行就一直躺在库里。
  // 只在**这一条就是页面上显示的那条**（pickInventoryFor 选中的）时才删别的，
  // 否则拿旧 id 直接改会把正主删掉。
  if (item.medicineId) {
    try {
      const all = await db.collection('inventories').where({}).get()
      const siblings = ((all && all.data) || []).filter(function (x) {
        return String(x.medicineId || '') === String(item.medicineId)
      })
      const keep = pickInventoryFor(siblings)
      if (keep && String(keep._id || keep.id) === String(item._id || params.id)) {
        // 合并前记下被删掉的 id：它们派生过的「库存不足/已过期」通知要一起清，
        // 否则通知页留着指向"已经不存在的库存"的告警，而且删药时的级联清理
        // 只认当时还存在的 id，这些通知就永久清不掉了（2026-11-04，与 mock 同口径）。
        const prefixes = []
        for (const s of siblings) {
          const sid = s._id || s.id
          if (String(sid) === String(item._id || params.id)) continue
          prefixes.push('stock-' + sid + '-')
          prefixes.push('stock-empty-' + sid + '-')
          await db.collection('inventories').doc(sid).remove().catch(function () {})
        }
        await cleanupNoticesByPrefix(prefixes)
      }
    } catch (e) { /* 合并失败不影响这次更新本身 */ }
  }

  const fresh = await findInventory(params.id)
  return await decorateInventory(fresh)
}

// ===== 复诊 visit =====

// GET /api/visit/list —— 读（where 等值 + 内存 sort；归属：按 elderId 校）
async function visitList(data) {
  data = data || {}
  await assertElderRead(data, data.elderId)
  const res = await db.collection('visits').where({ elderId: data.elderId }).get()
  const list = ((res && res.data) || []).slice().sort(function (a, b) {
    return a.visitAt < b.visitAt ? -1 : 1
  })
  return { list: list }
}

// POST /api/visit —— 写
async function visitCreate(data) {
  data = data || {}
  if (!(await findElder(data.elderId))) throw new Error('未找到该老人档案')
  await assertElderWrite(data, data.elderId)
  const at = parseVisitAt(data.visitAt)
  if (!at.ok) throw new Error('请填写复诊日期，格式 2026-09-30')
  const now = Date.now()
  const visit = {
    id: genId('visit'),
    elderId: data.elderId,
    title: String(data.title || '').trim() || '去医院',
    visitType: data.visitType || 'outpatient',
    hospital: data.hospital || '',
    visitAt: at.norm,
    note: data.note || '',
    reminded: false,
    done: false,
    doneAt: 0,
    createdAt: now,
    updatedAt: now
  }
  await db.collection('visits').add({ data: visit })
  await pushAudit('visit', visit.id, data.operatorName, [{ field: 'created', from: '', to: visit.title + ' ' + visit.visitAt }])
  return visit
}

// PUT /api/visit/:id —— 写（部分字段）
async function visitUpdate(data, params) {
  data = data || {}
  await assertLoggedIn(data)
  const visit = await findVisit(params.id)
  if (!visit) throw new Error('未找到该复诊记录')
  await assertVisitWrite(data, params.id)
  const patch = {}
  const changes = []
  const fields = ['title', 'visitType', 'hospital', 'note']
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(visit[f]) !== String(data[f])) changes.push({ field: f, from: visit[f], to: data[f] })
    patch[f] = data[f]
  })
  if (data.visitAt !== undefined) {
    const at = parseVisitAt(data.visitAt)
    if (!at.ok) throw new Error('请填写复诊日期，格式 2026-09-30')
    if (visit.visitAt !== at.norm) {
      changes.push({ field: 'visitAt', from: visit.visitAt, to: at.norm })
      patch.visitAt = at.norm
      patch.reminded = false
    }
  }
  if (data.done !== undefined) {
    const done = !!data.done
    if (!!visit.done !== done) {
      changes.push({ field: 'done', from: !!visit.done, to: done })
      patch.done = done
      patch.doneAt = done ? Date.now() : 0
    }
  }
  patch.updatedAt = Date.now()
  await db.collection('visits').doc(params.id).update({ data: patch })
  await pushAudit('visit', params.id, data.operatorName, changes)
  const fresh = await findVisit(params.id)
  return fresh
}

// DELETE /api/visit/:id —— 写（复诊建错日期时只能改不能删，用户会把错记录永久留着）
// 顺手删掉由它派生的站内通知，否则通知点进去是一条不存在的复诊（2026-10-26 补）
async function visitRemove(data, params) {
  data = data || {}
  const id = params.id
  await assertVisitWrite(data, id)
  const row = await findById('visits', id)
  if (!row) throw new Error('未找到该复诊记录')
  await db.collection('visits').doc(id).remove()
  await db.collection('notifies').doc('visit-soon-' + id).remove().catch(function () {})
  await db.collection('notifies').doc('visit-past-' + id).remove().catch(function () {})
  return { success: true, removed: 1 }
}

// ===== 用药计划 plan =====

// 状态归一（与 mock 的 outwardStatus 同源，未导出）：存储与入参统一为
// taken | snooze | skipped，跳过动作统一记作 skipped，snooze 对外展示 snoozed。
function outwardStatus(action) {
  if (action === 'taken') return 'taken'
  if (action === 'snooze') return 'snoozed'
  return 'skipped'
}

// GET /api/plan/today —— 读（计划 + 药品 + 服药记录三表 join；归属：按 elderId 校）
// 三次批量取回（plans / medicines / records），在内存建索引，循环内零 await。
async function planToday(data) {
  data = data || {}
  await assertElderRead(data, data.elderId)
  const elderId = data.elderId
  const date = queryDate(data.date)
  const [plans, meds, records] = await Promise.all([
    listAll('plans'),
    mapById('medicines'),
    listAll('records')
  ])
  const list = []
  const orphanPlanIds = []
  plans.forEach(function (plan) {
    if (plan.elderId !== elderId || !plan.enabled) return
    if (plan.startDate && plan.startDate > date) return
    if (plan.endDate && plan.endDate < date) return
    const med = meds[plan.medicineId]
    // 药品已被删、计划还留着（脏数据）：这条药连名字都没有，
    // 老人只会看到「未知药品」还带着一个「已经吃」按钮 —— 于是给一个不存在的药记账。
    // 这里直接跳过，并顺手把计划停用（自愈），不再产生「未知药品」的漏服提醒（2026-11-03）。
    if (!med) {
      if (orphanPlanIds.indexOf(plan.id) === -1) orphanPlanIds.push(plan.id)
      return
    }
    ;(plan.times || []).forEach(function (time) {
      const scheduledAt = date + ' ' + time
      const rec = pickRecord(records, plan.id, date, time)
      let status = 'pending'
      let recordId = null
      let confirmedAt = 0
      let revised = false
      let nextRemindAt = ''
      // 「待会吃」到点标记（2026-10-26）：snooze 到 T+15 之后状态会回落成 pending，
      // 前端无法区分"本来就没吃"和"刚才说要待会吃"。这里单独给一个标记，
      // 老人端据此弹一次大字提醒（页面文案承诺的就是"15 分钟后再提醒一次"）。
      let snoozeDue = false
      if (rec) {
        // 状态口径与契约表一致：snooze 对外展示 snoozed，跳过统一为 skipped。
        // 「稍后」只是未确认的暂存态：T+15 到点要能再次提醒（回落到 pending 让三动作可点），
        // T+30 仍未确认则按漏服处理——与基线 §4「稍后 T+15 / 漏服 T+30」对齐。
        const st = toDate(scheduledAt)
        const elapsedMin = st ? (nowMs() - st.getTime()) / 60000 : 0
        if (rec.action === 'snooze' && st && elapsedMin >= MISSED_MIN) status = 'missed'
        else if (rec.action === 'snooze' && st && elapsedMin >= SNOOZE_MIN) {
          status = 'pending'
          snoozeDue = true
        } else status = outwardStatus(rec.action)
        recordId = rec.id
        // 确认时间 = 老人点下三动作的时刻，列表里直接展示，作为「确实点过」的凭证
        confirmedAt = rec.takenAt || rec.createdAt || 0
        revised = !!rec.revisedAt
        // 「稍后」的到期时间（T+15）：老人端照它显示「几点再提醒」
        nextRemindAt = rec.nextRemindAt || ''
      } else {
        const st = toDate(scheduledAt)
        if (st && nowMs() - st.getTime() > MISSED_MIN * 60 * 1000) status = 'missed'
      }
      list.push({
        snoozeDue: snoozeDue,
        planId: plan.id,
        medicineId: plan.medicineId,
        medicineName: med ? med.name : '未知药品',
        dose: med ? med.dose : '',
        unit: med ? med.unit : '',
        time: time,
        status: status,
        recordId: recordId,
        confirmedAt: confirmedAt,
        revised: revised,
        nextRemindAt: nextRemindAt
      })
    })
  })
  // 自愈：把"药品已不存在"的计划停用（只停用不删，保留历史记录）。
  // 失败不影响这次读接口返回。
  for (let i = 0; i < orphanPlanIds.length; i += 1) {
    await db.collection('plans').doc(orphanPlanIds[i]).update({
      data: { enabled: false, status: 'stopped', note: '药品已删除，计划自动停用', updatedAt: Date.now() }
    }).catch(function () {})
  }
  list.sort(function (a, b) {
    return a.time < b.time ? -1 : 1
  })
  // 家人手动提醒（remind_me）：把**当天未读**的最新一条带上。
  // 这是「提醒」按钮唯一真实可达的通道 —— 老人端今日页会把它显示成横幅，
  // 15 秒轮询内就能看到（此前只写进 notifies，老人端根本不读，页面却说"已经提醒老人了"）。
  let reminder = null
  try {
    const nres = await db.collection('notifies').where({ elderId: elderId, type: 'remind_me', read: false }).get()
    const rows = (nres && nres.data) || []
    const todayRows = rows.filter(function (r) { return dateStr(new Date(Number(r.createdAt) || 0)) === date })
    const latest = todayRows.sort(function (a, b) { return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) })[0]
    if (latest) reminder = { id: latest.id, content: latest.content || '家人提醒您按时吃药', at: Number(latest.createdAt) || 0 }
  } catch (err) {
    // 读不到就当没有提醒：今日清单本身不能因此失败
  }
  return { date: date, list: list, reminder: reminder }
}

// GET /api/plan/list —— 读（where + 归档版本计数，一次查全量 planVersions 避免 N+1；归属：按 elderId 校）
async function planList(data) {
  data = data || {}
  await assertElderRead(data, data.elderId)
  const res = await db.collection('plans').where({ elderId: data.elderId }).get()
  // planVersions 同理容错：没有归档版本是正常状态，不能让整个计划列表失败（见 isMissingCollection）
  const pvRes = await db.collection('planVersions').list().catch(function (err) {
    if (isMissingCollection(err)) return { data: [] }
    throw err
  })
  const pvList = (pvRes && pvRes.data) || []
  const list = ((res && res.data) || []).map(function (p) {
    const cnt = pvList.filter(function (v) { return v.planId === p.id }).length
    return Object.assign({}, p, { archivedVersions: cnt })
  })
  return { list: list }
}

// POST /api/plan —— 写（一条药只一条计划：已存在按「改时间点」处理）
async function planCreate(data) {
  data = data || {}
  const med = await findMedicine(data.medicineId)
  if (!med) throw new Error('未找到该药品，请先录入药品')
  await assertMedicineWrite(data, data.medicineId)
  // 家庭药箱里同一味药可以给多位家人吃（各自一条计划，2026-11-03）：
  // 计划必须按 (elderId, medicineId) 定位，不能再只按 medicineId 复用别人的计划。
  const elderId = data.elderId || med.elderId || ''
  if (!elderId) throw new Error('请先选择这味药给谁吃')
  if (!(await findById('elders', elderId))) throw new Error('未找到该老人档案')
  await assertElderWrite(data, elderId)
  const existRows = await planRowsOfMedicine(med.id)
  const exist = existRows.filter(function (p) { return String(p.elderId || '') === String(elderId || '') })[0] || null
  if (exist) {
    const times = Array.isArray(data.times) && data.times.length ? normalizeTimes(data.times) : (exist.times || [])
    const before = (exist.times || []).join('/')
    const after = times.join('/')
    const patch = { updatedAt: Date.now() }
    if (before !== after) {
      await db.collection('planVersions').add({
        data: { id: genId('planver'), planId: exist.id, version: exist.version || 1, times: (exist.times || []).slice(), archivedAt: Date.now() }
      })
      patch.times = times
      patch.version = (exist.version || 1) + 1
    }
    if (data.enabled !== undefined) {
      patch.enabled = !!data.enabled
      patch.status = data.enabled ? 'active' : 'stopped'
    }
    if (data.note !== undefined) patch.note = data.note
    await db.collection('plans').doc(exist.id).update({ data: patch })
    await pushAudit('plan', exist.id, data.operatorName, before === after ? [] : [{ field: 'times', from: before, to: after }])
    const fresh = await findPlan(exist.id)
    return fresh
  }
  const now = Date.now()
  const plan = {
    id: genId('plan'),
    elderId: elderId,
    medicineId: med.id,
    times: Array.isArray(data.times) && data.times.length ? data.times.slice() : ['08:00'],
    startDate: data.startDate || u.dateStr(new Date()),
    endDate: data.endDate || '',
    enabled: data.enabled !== false,
    status: data.enabled === false ? 'stopped' : 'active',
    version: 1,
    note: data.note || '',
    createdAt: now,
    updatedAt: now
  }
  await db.collection('plans').add({ data: plan })
  return plan
}

// PUT /api/plan/:id —— 写（部分字段）
async function planUpdate(data, params) {
  data = data || {}
  await assertLoggedIn(data)
  const plan = await findPlan(params.id)
  if (!plan) throw new Error('未找到该用药计划')
  await assertPlanWrite(data, params.id)
  const patch = {}
  const changes = []
  const fields = ['startDate', 'endDate', 'note']
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(plan[f]) !== String(data[f])) changes.push({ field: f, from: plan[f], to: data[f] })
    patch[f] = data[f]
  })
  if (Array.isArray(data.times)) {
    const times = normalizeTimes(data.times)
    if (!times.length) throw new Error('请至少保留一个服用时间')
    const before = (plan.times || []).join('/')
    const after = times.join('/')
    if (before !== after) {
      await db.collection('planVersions').add({
        data: { id: genId('planver'), planId: plan.id, version: plan.version || 1, times: (plan.times || []).slice(), archivedAt: Date.now() }
      })
      changes.push({ field: 'times', from: before, to: after })
      patch.times = times
      patch.version = (plan.version || 1) + 1
    }
  }
  if (data.enabled !== undefined) {
    const enabled = !!data.enabled
    if (!!plan.enabled !== enabled) {
      changes.push({ field: 'status', from: enabled ? 'stopped' : 'active', to: enabled ? 'active' : 'stopped' })
      patch.enabled = enabled
      patch.status = enabled ? 'active' : 'stopped'
      // 用户自己按的暂停/恢复要留痕：后续"改药时间"不能把它悄悄翻回来
      patch.pausedBy = enabled ? '' : 'user'
    }
  }
  patch.updatedAt = Date.now()
  await db.collection('plans').doc(params.id).update({ data: patch })
  await pushAudit('plan', params.id, data.operatorName, changes)
  // 时间点改了，药品上的 times 也要跟着改（2026-11-03 修）。
  // 药品与计划各存一份 times，而 medicineUpdate 会拿**药品的** times 去 syncPlanForMedicine；
  // 只改计划不回写药品的话，家属下次在「药品」里补个剂量并保存，
  // 时间就被悄悄改回旧值 —— 老人按旧时间被提醒，这是很难查的数据漂移。
  if (patch.times && Array.isArray(patch.times)) {
    const med = await findMedicine(plan.medicineId)
    if (med && (med.times || []).join('/') !== patch.times.join('/')) {
      await db.collection('medicines').doc(med.id).update({
        data: { times: patch.times.slice(), updatedAt: Date.now() }
      }).catch(function () {})
    }
  }
  const fresh = await findPlan(params.id)
  return fresh
}

// ===== 服药记录 record =====

// ===== 服药记录 record =====

// 「已吃」的副作用（额度回补 + 库存扣减）抽成一对可撤销函数：
// 老人点错、事后更正时要能先撤销再重放，否则额度与库存会被算两次。
// 云端没有「内存对象原地改」，所以两个函数都返回需要写回的 patch，由调用方
// db.collection('records').doc(id).update() 落库（口径与 mock 逐条一致）。
async function applyTakenEffects(rec, uid) {
  const patch = {}
  if (!rec.quotaRefunded) {
    patch.quotaRefunded = true
    // 用 CAS 增减：两台设备同秒确认时，读改写会互相覆盖（回补丢失/多补）
    await adjustQuota(uid, QUOTA_TAKEN_BACK)
  }
  const stock = await deductStock(rec)
  if (stock && stock.patch) Object.assign(patch, stock.patch)
  return patch
}

async function revertTakenEffects(rec, uid) {
  const patch = {}
  if (rec.quotaRefunded) {
    patch.quotaRefunded = false
    await adjustQuota(uid, -QUOTA_TAKEN_BACK, { min: 0 })
  }
  if (rec.stockDeducted) {
    patch.stockDeducted = false
    const med = await findMedicine(rec.medicineId)
    // 家庭级库存（2026-11-03）：按药品找那一条，优先与记录同 elderId 的老数据
    // 取行用 String 口径（2026-11-04）：数字型 medicineId 用 where 查不到 → 撤销加不回去。
    const inv = pickInventoryFor(await inventoryRowsOfMedicine(rec.medicineId), rec.elderId)
    if (inv && inv.stock !== '' && inv.stock !== null && inv.stock !== undefined) {
      await db.collection('inventories').doc(inv.id).update({
        data: { stock: Number(inv.stock) + perDoseQty(med), updatedAt: Date.now() }
      })
    }
  }
  return patch
}

// 仅「已吃」扣减库存（F-E01）：扣 per_dose_qty，下限 0，同一记录只扣一次；
// 触底时给子女端一条「建议盘点一次」的提示（不在老人端出现）。
// 返回 { after, patch }：patch 是要写回 record 的字段（stockDeducted）。
async function deductStock(rec) {
  if (!rec || rec.stockDeducted) return null
  const patch = { stockDeducted: true }
  const med = await findMedicine(rec.medicineId)
  // 库存是家庭级的（2026-11-03）：按药品找那一条，不再要求 elderId 相同。
  // 老数据里同一药可能有按档案分开的多条，优先取与记录同一 elderId 的那条。
  const inv = pickInventoryFor(await inventoryRowsOfMedicine(rec.medicineId), rec.elderId)
  if (!inv) return { after: null, patch: patch }
  if (inv.stock === '' || inv.stock === null || inv.stock === undefined) return { after: null, patch: patch }
  const after = Math.max(0, Number(inv.stock) - perDoseQty(med))
  await db.collection('inventories').doc(inv.id).update({ data: { stock: after, updatedAt: Date.now() } })
  if (after === 0) {
    const id = 'stock-empty-' + inv.id + '-' + dateStr(new Date())
    const exists = await db.collection('notifies').doc(id).get()
    if (!exists || !exists.data) {
      await db.collection('notifies').add({
        data: {
          id: id,
          elderId: rec.elderId,
          type: 'low_stock',
          title: '库存已扣到 0',
          content: (med ? med.name : '药品') + ' 的库存已扣减到 0：记录和实际可能不一致，建议盘点一次',
          createdAt: Date.now(),
          read: false
        }
      })
    }
  }
  return { after: after, patch: patch }
}

// POST /api/record/confirm 三动作确认（已吃/稍后/跳过）
// 入参: { planId, scheduledAt, action: 'taken'|'snooze'|'skipped'|'undo', idempotencyKey }
// 返回: { recordId, status, quotaBack, nextRemindAt }
// 幂等：同键（默认 elderId:planId:yyyyMMdd:时段）重复提交不重复记账
async function recordConfirm(data) {
  data = data || {}
  await assertLoggedIn(data)
  const plan = await findPlan(data.planId)
  if (!plan) throw new Error('未找到该用药计划')
  await assertPlanWrite(data, data.planId)
  // 额度按家庭分片：这一顿的额度回补/撤销记在**档案归属**那个家庭名下
  const quotaUid = await ownerUidOfElder(plan.elderId)
  const action = data.action
  // 撤销：把这一顿恢复成「待吃」——删掉记录并撤销它的副作用（额度回补 / 库存扣减）。
  // 老人点错方向（本来想「跳过」结果点成「已吃」）时需要一个回到起点的出口。
  // 必须放在动作白名单之前判定，否则 'undo' 会被当成非法动作挡掉。
  if (action === 'undo') {
    const key0 = String(data.idempotencyKey || '')
    const old = key0 ? await findRecordByKey(key0) : null
    // 找不到记录就**如实报错**（2026-11-03）：旧写法返回 undone:true 但什么都没做，
    // 调用方会以为撤销成功，界面提示"已撤销"而计划仍显示已吃。
    if (!old) throw new Error('没有找到要撤销的记录（可能已经撤销过了）')
    // 副作用撤销（额度回补 / 库存回加）先落库，随后整条记录删除——记录本身不需再 update
    await revertTakenEffects(old, quotaUid)
    await db.collection('records').doc(old.id).remove()
    return { recordId: '', status: 'pending', quotaBack: 0, nextRemindAt: null, undone: true }
  }
  if (action !== 'taken' && action !== 'snooze' && action !== 'skipped') {
    throw new Error('无效操作')
  }
  // scheduledAt 必须走唯一解析口径（切分 + 值域校验 + HH:mm 归一化）：
  // 非法输入抛可读错误，绝不写出一条永远匹配不上的记录。
  const when = mockPure.parseScheduledAt(data.scheduledAt)
  const date = when.date
  const slot = when.slot
  // 归属校验：这一顿必须真的属于这个计划。可达路径 = 家人在子女端把时间点改了、
  // 老人端还拿着旧时段就点了「已经吃」——不落库、不扣库存、不回补额度。
  const planSlots = (plan.times || []).map(normalizeSlot).filter(function (t) { return !!t })
  if (planSlots.indexOf(slot) === -1) {
    throw new Error('这个时间点不在用药计划里（' + slot + '）：请退出重进页面后再点一次')
  }
  const scheduledAt = date + ' ' + slot
  const key = String(data.idempotencyKey || [plan.elderId, plan.id, date, slot].join(':'))
  const dup = await findRecordByKey(key)
  if (dup) {
    // 同一条记录、同一个幂等键下的动作变化一律走「更正」：
    //   · 「稍后」是未确认的暂存态，老人最终点了已吃/跳过时要落地（否则这顿药永远记不上）；
    //   · 老人点错（已吃点成跳过、漏服其实吃了）也要能改回来。
    // 更正 = 先撤销旧动作的副作用，再应用新动作的副作用；动作相同则纯幂等返回，不重复记账。
    if (dup.action !== action) {
      const wasRefunded = !!dup.quotaRefunded
      const patch = await revertTakenEffects(dup, quotaUid)
      patch.action = action
      patch.takenAt = Date.now()
      patch.revisedAt = Date.now()
      // staged = 撤销后的记录视图，applyTakenEffects 依据它判断「是否已回补过额度」
      const staged = Object.assign({}, dup, patch)
      let reviseBack = 0
      if (action === 'taken') {
        const applied = await applyTakenEffects(staged, quotaUid)
        Object.assign(patch, applied)
        // ⚠ 必须把 applied 写回 staged 再读：mock 那边 applyTakenEffects 是**原地**改
        // dup.quotaRefunded，reviseBack 读到的是「改后为 true」的值；云端 applyTakenEffects
        // 只返回 patch 不改传参对象，若漏掉这次 assign，reviseBack 会读到撤销后的 false，
        // 于是「额度真回补了却不报」——该报不报（前端 today.js/plan.js 据此提示额度增加）。
        Object.assign(staged, applied)
        reviseBack = staged.quotaRefunded && !wasRefunded ? QUOTA_TAKEN_BACK : 0
      }
      if (action === 'snooze') {
        const st = toDate(staged.scheduledAt)
        if (st) patch.nextRemindAt = dateTimeStr(addMinutes(st, SNOOZE_MIN))
      }
      await db.collection('records').doc(dup.id).update({ data: patch })
      return {
        recordId: dup.id,
        status: outwardStatus(action),
        quotaBack: reviseBack,
        nextRemindAt: patch.nextRemindAt || null,
        revised: true
      }
    }
    const dupStatus = outwardStatus(dup.action)
    return { recordId: dup.id, status: dupStatus, quotaBack: 0, nextRemindAt: null }
  }
  const now = Date.now()
  const rec = {
    id: genId('record'),
    elderId: plan.elderId,
    planId: plan.id,
    medicineId: plan.medicineId,
    scheduledAt: date + ' ' + slot,
    slot: slot,
    action: action,
    idempotencyKey: key,
    // 已吃只回补一次额度：升级路径靠这个标记避免重复回补
    quotaRefunded: false,
    takenAt: now,
    createdAt: now
  }
  // ---- 并发安全的写入顺序（2026-10-26）----
  // 真实环境里最常见的双写来源：老人点和子女点几乎同时（两台设备、两个微信号）。
  // 云库没有唯一索引，两次请求可能都查不到 dup → 各写一条。
  //
  // 顺序很关键，**不能**先做副作用再插入：
  //   ① 先落一条"空记录"（只有 scheduling 字段，quotaRefunded/stockDeducted 都为 false）；
  //   ② 立刻按幂等键复查，只保留**最早**的那条；来晚的把自己删掉并原样返回赢家状态
  //      （此时它没动过库存/额度，所以不需要"回滚"——而这正是老写法的漏洞：
  //       先扣再回滚，两次请求的读改写互相覆盖，回滚量对不上，最终库存/额度都会错）；
  //   ③ 只有赢家去做副作用，并把标记回写到自己的记录上。
  // 排序必须是全序（createdAt 相同再比 id），否则两边都可能认为"自己来晚了"。
  await db.collection('records').add({ data: rec })
  const peersRes = await db.collection('records').where({ idempotencyKey: key }).get().catch(function () { return null })
  const peers = ((peersRes && peersRes.data) || []).slice().sort(function (a, b) {
    const ta = Number(a.createdAt) || 0
    const tb = Number(b.createdAt) || 0
    if (ta !== tb) return ta - tb
    return String(a.id) < String(b.id) ? -1 : 1
  })
  if (peers.length > 1 && peers[0].id !== rec.id) {
    await db.collection('records').doc(rec.id).remove().catch(function () {})
    const winner = peers[0]
    return {
      recordId: winner.id,
      status: outwardStatus(winner.action),
      quotaBack: 0,
      nextRemindAt: winner.nextRemindAt || null,
      deduped: true
    }
  }

  let quotaBack = 0
  let nextRemindAt = null
  const patch = {}
  if (action === 'taken') {
    quotaBack = QUOTA_TAKEN_BACK
    // F-E01：仅「已吃」扣 1 个 per_dose_qty（稍后/跳过不扣），同一条记录只扣一次
    Object.assign(patch, await applyTakenEffects(rec, quotaUid))
  } else if (action === 'snooze') {
    const st = toDate(scheduledAt)
    if (st) nextRemindAt = dateTimeStr(addMinutes(st, SNOOZE_MIN))
  }
  // 延迟时间要随记录落库：老人端首页刷新后仍要显示「几点再提醒」，
  // 只放在返回值里的话，重进页面就查不到这条「稍后」的到期时间了。
  if (nextRemindAt) patch.nextRemindAt = nextRemindAt
  if (Object.keys(patch).length) {
    await db.collection('records').doc(rec.id).update({ data: patch })
  }
  const status = outwardStatus(action)
  return { recordId: rec.id, status: status, quotaBack: quotaBack, nextRemindAt: nextRemindAt }
}

// GET /api/record/list —— 读（where 等值 + 日期归属过滤 + sort；归属：按 elderId 校）
async function recordList(data) {
  data = data || {}
  await assertElderRead(data, data.elderId)
  const date = queryDateOrEmpty(data.date)
  const res = await db.collection('records').where({ elderId: data.elderId }).get()
  let list = (res && res.data || []).filter(function (r) {
    if (date && recordDayOf(r) !== date) return false
    return true
  })
  list = list.slice().sort(function (a, b) {
    return b.createdAt - a.createdAt
  })
  return { list: list }
}

// ===== 审计 audit =====

// GET /api/audit —— 读（动态 where + sort + limit）
// 归属：留痕里带「改前/改后值」（手机号、医嘱…），泄露面与业务数据同级，必须一并收敛。
//   带 entityId → 先把它解析回归属档案再校归属；解析不到归属 → 返回空（fail-closed）
//   不带       → 结果按「自己名下档案 + 其从属实体」收敛（留空入参不等于能看全库）
async function auditList(data) {
  data = data || {}
  const owned = await ownedElderIds(data)
  let scopeIds = null
  if (owned) {
    if (data.entityId) {
      const owner = await elderIdOfEntity(data.entity, data.entityId)
      if (!owner) return { list: [] }
      await assertElderRead(data, owner)
    } else {
      scopeIds = await ownedEntityIds(owned)
    }
  }
  // 等值条件进 where，其余在内存过滤（audit 字段少，全量 list 成本可控）
  const where = {}
  if (data.entity) where.entity = data.entity
  if (data.entityId) where.entityId = data.entityId
  const res = Object.keys(where).length
    ? await db.collection('audits').where(where).get()
    : { data: await listAll('audits') }
  let list = ((res && res.data) || []).slice().sort(function (a, b) {
    return b.at - a.at
  })
  if (scopeIds) list = list.filter(function (a) { return scopeIds.indexOf(a.entityId) > -1 })
  const limit = Number(data.limit) > 0 ? Number(data.limit) : 50
  return { list: list.slice(0, limit) }
}

// ===== 知情同意 consent =====

// 授权清单文案的**单一来源是代码**（`mock/data.js` 的 `policy` 种子），云库 `policy/_singleton`
// 只是"运行时可覆盖层"。2026-10-12 踩到的坑：这份文案被早期播种进云库后，**改代码完全不生效** ——
// 线上一直显示旧文案（还写着"回答『这个和那个能不能一起吃』这类问题"，而我们明确不做这种判断），
// 用户看到的正是那份旧数据。所以现在：
//   ① 云库那份为空/读不到/没有 scopes → **回落到代码里的文案**。也不再出现"零张授权卡"
//      （那会让撤回面板凭空消失、连同意都没地方点）；
//   ② 要改文案就改 `mock/data.js`，再跑 `node tools/sync-policy.js --push` 推上云库；
//      `node tools/sync-policy.js --check` 查漂移（本次事故就是漂移）。
async function policyOf() {
  let fallback = { version: 'v1.0-demo', scopes: [] }
  try {
    const seed = require('../mock/data')
    if (seed && seed.policy) fallback = seed.policy
  } catch (err) {
    /* 读不到种子就退回空策略（下面还有 scopes 判空保护） */
  }
  let row = null
  try {
    const res = await db.collection('policy').doc('_singleton').get()
    row = (res && res.data) || null
  } catch (err) {
    row = null
  }
  if (row && Array.isArray(row.scopes) && row.scopes.length) return row
  return fallback
}

async function latestByScope(elderIds, userId, ownerIds) {
  let consents = await listAll('consents')
  // 归属收敛（fail-closed，别人的流水一律不认）：
  //   ① 自己名下档案的流水；
  //   ② **自己本人写的「家庭级」流水**（elderId 为空）—— 隐私与授权页的同意/撤回正是这类。
  //      早先一律丢弃（"没有 elderId 就没有归属信息"），结果是用户点「同意这项」后徽标一直停在
  //      "未同意"、撤回也同样不生效（2026-10-12 用户实测反馈）。带上 userId 才认得出是自己写的。
  //   ③ **家庭主人写的「家庭级」流水**对家庭成员同样算数（2026-10-26 补）。
  //      为什么必须有这条：建档第 2 步的「同意并继续」发生在档案创建之前，
  //      所以那条健康信息同意只能是家庭级（elderId 为空）、由子女写下。
  //      而老人本人是**另一个微信号**（userId 不同），按 ② 永远认不回来 →
  //      老人端 AI 问答会被当成"授权已撤回"，一直提示去重新同意（怎么点都没用）。
  //      语义上也成立：健康信息授权是"这份家庭档案"的授权，主人做主同意，成员理应继承。
  if (elderIds) {
    consents = consents.filter(function (c) {
      if (c.elderId && elderIds.indexOf(c.elderId) > -1) return true
      if (!c.elderId && userId && c.userId && c.userId === userId) return true
      if (!c.elderId && c.userId && ownerIds && ownerIds.indexOf(String(c.userId)) > -1) return true
      return false
    })
  }
  const map = {}
  consents.forEach(function (rec) {
    const at = rec.at ? Number(rec.at) : (function () { const d = toDate(rec.agreedAt); return d ? d.getTime() : 0 })()
    ;(rec.scope || []).forEach(function (s) {
      const prev = map[s]
      if (!prev || at >= prev.at) map[s] = { at: at, kind: rec.kind || 'grant', rec: rec }
    })
  })
  return map
}

async function consentState(elderIds, userId, ownerIds) {
  const policy = await policyOf()
  const latest = await latestByScope(elderIds, userId, ownerIds)
  const items = (policy.scopes || []).map(function (item) {
    let grantedAt = 0
    let revokedAt = 0
    let evidence = ''
    let latestAt = -1
    ;(item.covers || []).forEach(function (s) {
      const hit = latest[s]
      if (!hit) return
      if (hit.kind === 'revoke') revokedAt = Math.max(revokedAt, hit.at)
      else grantedAt = Math.max(grantedAt, hit.at)
      if (hit.at > latestAt) {
        latestAt = hit.at
        evidence = hit.rec.evidence || ''
      }
    })
    return {
      key: item.key,
      name: item.name,
      covers: (item.covers || []).slice(),
      purpose: item.purpose,
      decline: item.decline,
      granted: grantedAt > 0 && grantedAt > revokedAt,
      grantedAt: grantedAt ? dateTimeStr(new Date(grantedAt)) : '',
      revokedAt: revokedAt ? dateTimeStr(new Date(revokedAt)) : '',
      evidence: evidence
    }
  })
  return { version: policy.version, items: items }
}

// GET /api/consent/policy —— 读（静态 policy，字段白名单返回）
async function consentPolicy() {
  const policy = await policyOf()
  return {
    version: policy.version,
    title: policy.title,
    effectiveAt: policy.effectiveAt,
    intro: policy.intro,
    scopes: (policy.scopes || []).map(function (item) {
      return {
        key: item.key,
        name: item.name,
        purpose: item.purpose,
        decline: item.decline,
        covers: (item.covers || []).slice()
      }
    }),
    retention: policy.retention,
    cascade: (policy.cascade || []).slice()
  }
}

// GET /api/consent/state —— 读（流水聚合；归属：自己名下档案的流水 + 自己本人写的家庭级流水，见 latestByScope）
async function consentStateApi(data) {
  data = data || {}
  const fam = await ownedFamilies(data)
  return consentState(fam.ids, fam.uid, fam.ownerIds)
}

// GET /api/consent/:elderId —— 读
// 归属：按 elderId 校；**收敛形态下不再返回 elderId 为空的「家庭级」流水** ——
// 那种流水没有任何归属信息，任何登录用户都能顺着别人的 elderId 读到它（跨家庭泄露授权元数据）。
// 本地/测试（鉴权关闭）保持原口径，两层对比才有意义。
async function consentList(data, params) {
  await assertElderRead(data, params.elderId)
  const scoped = authz.enforce()
  const list = (await listAll('consents')).filter(function (c) {
    if (c.elderId === params.elderId) return true
    return !scoped && !c.elderId
  })
  return { list: list }
}

// 授权范围归一（与 mock 的 normalizeScopes 同源，未导出）：字符串包一层，无则空数组
function normalizeScopes(data) {
  if (Array.isArray(data.scope)) return data.scope.slice()
  if (typeof data.scope === 'string' && data.scope) return [data.scope]
  return []
}

// 写一条流水（append-only：授予/撤回各一条，当前状态 = 该 scope 最后一条）
async function pushConsent(kind, data, scopes, evidence) {
  const now = Date.now()
  const rec = {
    id: genId('consent'),
    elderId: data.elderId || '',
    // 记下"是谁同意的"（2026-10-12）：隐私与授权页的同意/撤回是**家庭级**操作、不带 elderId，
    // 而读取侧按 elderId 归属过滤 → 这类流水被整条丢掉，用户点「同意这项」徽标却一直不变。
    // 带上 userId 才能在保持 fail-closed 的前提下认回自己写的行（见 latestByScope）。
    userId: authz.userIdOf(data && data.__token) || '',
    scope: scopes,
    operatorName: data.operatorName || '子女',
    kind: kind,
    version: (await policyOf()).version,
    at: now,
    agreedAt: kind === 'grant' ? dateTimeStr(new Date(now)) : '',
    revokedAt: kind === 'revoke' ? dateTimeStr(new Date(now)) : '',
    evidence: evidence || (kind === 'grant' ? '页面勾选同意' : '页面点击撤回')
  }
  await db.collection('consents').add({ data: rec })
  return rec
}

// POST /api/consent —— 写（记录一次授予）
async function consentAgree(data) {
  data = data || {}
  if (data.elderId && !(await findElder(data.elderId))) throw new Error('未找到该老人档案，无法登记知情同意')
  if (data.elderId) await assertElderWrite(data, data.elderId)
  const scopes = normalizeScopes(data)
  if (!scopes.length) throw new Error('请选择要授权的范围')
  const rec = await pushConsent('grant', data, scopes, data.evidence)
  return {
    consentId: rec.id,
    elderId: rec.elderId,
    scope: rec.scope.slice(),
    operatorName: rec.operatorName,
    kind: rec.kind,
    version: rec.version,
    agreedAt: rec.agreedAt,
    revokedAt: '',
    evidence: rec.evidence
  }
}

// POST /api/consent/revoke —— 写（撤回一条流水 + 按 scope 处置已采集的数据）
// mobile 授权撤回即清除 elders.mobile；purgeHealth 且撤 ai_organize 时清空健康字段。
async function consentRevoke(data) {
  data = data || {}
  await assertLoggedIn(data)
  const scopes = normalizeScopes(data)
  if (!scopes.length) throw new Error('请选择要撤回的授权')
  // 指定了 elderId 就只允许操作自己家的那份（否则等于越权改别人档案）
  if (data.elderId) await assertElderWrite(data, data.elderId)
  const rec = await pushConsent('revoke', data, scopes, data.evidence)
  const dataHandled = []
  const allElders = await listAll('elders')
  // 只处理"自己家"的档案：multi-family 下不能碰别人家的健康信息（2026-11-02 修）
  const mineIds = await ownedElderIds(data)
  const elders = mineIds ? allElders.filter(function (e) { return mineIds.indexOf(e.id) > -1 }) : allElders
  if (scopes.indexOf('mobile') > -1) {
    // 手机号：撤回即清除字段（策划书 11.4 的数据处置约定）
    let cleared = 0
    const hit = elders.filter(function (elder) { return !!elder.mobile })
    cleared = hit.length
    await Promise.all(hit.map(function (elder) {
      return db.collection('elders').doc(elder.id).update({ data: { mobile: '' } })
    }))
    dataHandled.push('已清除档案里的手机号（' + cleared + ' 条）')
  }
  if (data.purgeHealth && scopes.indexOf('ai_organize') > -1) {
    // 健康信息：撤回不立即删除，是否一并清除由页面二次确认后传入
    const patch = {
      allergy: [],
      disease: [],
      adviceTags: [],
      doctorAdvice: '',
      dietTaboo: [],
      dietTabooNote: '',
      note: ''
    }
    await Promise.all(elders.map(function (elder) {
      return db.collection('elders').doc(elder.id).update({ data: patch })
    }))
    dataHandled.push('已清除已填写的健康信息（慢病、过敏、医嘱、忌口、备注）')
  }
  if (scopes.indexOf('notify_subscribe') > -1) {
    // 订阅消息：撤回必须**真的停发**（2026-10-26，与 mock 同一口径）。
    // 定时推送只认 subscriptions 里的一次性配额，不看 consent 流水；
    // 不在这里清零，就会出现"页面显示已撤回，微信提醒照旧发"。
    const uid = authz.userIdOf(data && data.__token) || ''
    if (uid) {
      const subRes = await db.collection('subscriptions').where({ userId: uid }).get().catch(function () { return { data: [] } })
      const rows = (subRes && subRes.data) || []
      let stopped = 0
      for (const row of rows) {
        if (!row || !row.id) continue
        await db.collection('subscriptions').doc(row.id).update({
          data: { remaining: 0, blockedAt: Date.now() }
        }).catch(function () {})
        stopped += 1
      }
      if (stopped) dataHandled.push('已停止微信提醒（' + stopped + ' 个模板）')
    }
  }
  return {
    revokedId: rec.id,
    scope: rec.scope.slice(),
    operatorName: rec.operatorName,
    version: rec.version,
    revokedAt: rec.revokedAt,
    dataHandled: dataHandled
  }
}

// POST /api/consent/erase —— 写（一键删除：**只清自己家** + 保留最小留痕 + 出站内回执）
//
// ⚠️ 多家庭修复（2026-10-12）：此前这一步是「清空全库」—— 只要操作者拥有一份档案，
// 就把 elders/medicines/plans/records/inventories/visits/notifies 整集合删掉。
// 单家庭时看不出问题；多家庭下等于 **A 家点一下「一键删除」，B 家的健康数据全没**（不可恢复）。
// 现在按归属收敛：只删自己名下档案及其从属数据；别人家的一行都不碰。
// 鉴权关闭（本地开发 / 两层口径对比）时保持原来的「全量」语义，行为与 mock 完全一致。
async function consentErase(data) {
  data = data || {}
  const scoped = authz.enforce()
  const uid = authz.userIdOf(data && data.__token)
  // 一键删除是最需要归属校验的一处：只校验 data.elderId 不够（它可以为空 = 家庭级删除），
  // 所以要求操作者至少拥有一份档案 —— 这同时就是「删的是自己家」的依据。
  let mine = null
  if (scoped) {
    // 破坏性操作只认 owner：被邀请的成员能看能改，但不能把整份档案删掉。
    // 之前这里用的是 ownedElderIds（含 members），与 mock 的 owner-only 相反（2026-11-02 修）
    const uidErase = authz.userIdOf(data && data.__token)
    const allRes = await db.collection('elders').where({}).get()
    mine = ((allRes && allRes.data) || [])
      .filter(function (e) { return e.ownerId && String(e.ownerId) === String(uidErase) })
      .map(function (e) { return e.id })
    if (!mine.length) authz.assertOwnership(data.__token, '__no_owned_elder__')
  }
  const mineSet = {}
  if (mine) mine.forEach(function (id) { mineSet[id] = true })
  // 家庭级资源（药箱/库存）没有 elderId，按 ownerId 归属（2026-11-03）；
  // 其余集合仍按 elderId 判，两者取并集，避免"一键删除"漏掉药箱里的敏感数据。
  const isMineRow = function (row) {
    if (!mine) return true
    if (row.elderId && mineSet[row.elderId]) return true
    if (row.ownerId && String(row.ownerId) === String(uid)) return true
    return false
  }

  const now = Date.now()
  const [elders, medicines, plans, records, inventories, visits, notifies, consents, planVersions, settingsRes] = await Promise.all([
    listAll('elders'), listAll('medicines'), listAll('plans'), listAll('records'),
    listAll('inventories'), listAll('visits'), listAll('notifies'), listAll('consents'),
    listAll('planVersions'),
    db.collection('settings').doc('_singleton').get()
  ])
  const settings = (settingsRes && settingsRes.data) || {}

  const myElders = elders.filter(function (e) { return !mine || !!mineSet[e.id] })
  const myMedicines = medicines.filter(isMineRow)
  const myPlans = plans.filter(isMineRow)
  const myRecords = records.filter(isMineRow)
  const myInventories = inventories.filter(isMineRow)
  const myVisits = visits.filter(isMineRow)
  const myNotifies = notifies.filter(isMineRow)
  const myPlanIds = {}
  myPlans.forEach(function (p) { myPlanIds[p.id] = true })
  const myPlanVersions = planVersions.filter(function (v) {
    return !mine || !!myPlanIds[v.planId] || !!mineSet[v.elderId]
  })
  // consents：只处理**自己档案**的流水；elderId 为空的「家庭级」流水无法判定归属 → 一律不碰
  const myConsents = consents.filter(function (c) { return !mine || (c.elderId && !!mineSet[c.elderId]) })
  const settingsKeys = Object.keys(settings).filter(function (k) { return !mine || !!mineSet[k] })

  const photoRowsAll = await listAll('photos').catch(function () { return [] })
  const myPhotos = (photoRowsAll || []).filter(function (p) {
    return !mine || !!(p.elderId && mineSet[p.elderId])
  })
  const counts = {
    elders: myElders.length,
    medicines: myMedicines.length,
    plans: myPlans.length,
    records: myRecords.length,
    inventories: myInventories.length,
    visits: myVisits.length,
    notifies: myNotifies.length,
    photos: myPhotos.length,
    settings: settingsKeys.length
  }
  // 保留：consent 的**撤回**流水 + 最小审计留痕（不含任何健康内容）
  const dropConsents = myConsents.filter(function (c) { return c.kind !== 'revoke' })

  const completedAt = dateTimeStr(new Date(now))
  const receipt = {
    id: genId('receipt'),
    elderId: data.elderId || '',
    operatorName: data.operatorName || '子女',
    requestedAt: now,
    completedAt: completedAt,
    retained: 'consent 撤回记录与最小审计留痕（不含健康内容）',
    content: '删除已完成（' + completedAt + '）：您家老人的档案、慢病与过敏史、病历医嘱、药品、用药计划、服药记录、库存、复诊、AI 整理草稿与通知记录已全部删除。按约定我们保留了一条您已要求删除的记录，用于证明已按您的要求执行。本回执只通过站内消息发送，不发短信。'
  }

  // 未收敛：保持原来的「清空整集合」一次调用；已收敛：逐条删自己名下的
  const removeRows = function (coll, rows) {
    if (!scoped) return clearCollection(coll)
    if (!rows.length) return Promise.resolve()
    return Promise.all(rows.map(function (row) { return db.collection(coll).doc(row.id).remove() }))
  }
  await Promise.all([
    removeRows('elders', myElders),
    removeRows('medicines', myMedicines),
    removeRows('plans', myPlans),
    removeRows('records', myRecords),
    removeRows('inventories', myInventories),
    removeRows('visits', myVisits),
    removeRows('notifies', myNotifies),
    // planVersions 以前**没被清**：删完档案后旧版本归档还留着（含药名/时间点），
    // 与回执里「已全部删除」不符。这里一并清掉自己名下的。
    removeRows('planVersions', myPlanVersions)
  ])
  // settings：收敛时只删自己那几个键（原来直接置 {}，会把别人家的通知设置一起清掉）
  if (scoped) {
    const next = {}
    Object.keys(settings).forEach(function (k) { if (!mineSet[k]) next[k] = settings[k] })
    await db.collection('settings').doc('_singleton').set({ data: next })
  } else {
    await db.collection('settings').doc('_singleton').set({ data: {} })
  }
  // 推送队列同样属于"这家人的数据"：清掉，否则删完之后还会继续推「该吃药了」
  const pushRows = await listAll('pushTasks').catch(function () { return [] })
  await removeRows('pushTasks', (pushRows || []).filter(function (t) {
    if (!mine) return true
    return !!(t.elderId && mineSet[t.elderId])
  }))
  // 图片（2026-10-28 起每张一条 photos 文档）：删数据就得一起删，不能留孤儿图
  await removeRows('photos', myPhotos)
  await Promise.all(dropConsents.map(function (c) { return db.collection('consents').doc(c.id).remove() }))
  await db.collection('erasureReceipts').add({ data: receipt })
  // erasedAt 标记：elderList 读它把空状态文案换成「档案已被家人删除」。
  // 多家庭下不能再用一个全局开关（会让没删过的家庭也看到那句文案）→ 收敛形态按身份记录。
  const metaRes = await db.collection('_meta').doc('_singleton').get()
  const meta = (metaRes && metaRes.data) || {}
  const metaPatch = { erasedAt: now }
  if (scoped) {
    const by = Object.assign({}, meta.erasedBy || {})
    by[uid] = now
    metaPatch.erasedBy = by
  }
  await db.collection('_meta').doc('_singleton').update({ data: metaPatch })
  return { receipt: clone(receipt), counts: counts, erasedAt: completedAt }
}

// ===== 通知额度 / 设置 notify =====

// ===== 通知额度（**按家庭分片**）=====
//
// ⚠️ 多家庭修复（2026-10-12）：额度以前是一个全局单例（`quota._singleton`），
// 所有家庭共用「每日 5 条」—— A 家用完，B 家就发不出提醒（按钮弹「今日额度已用完」）。
// 现在**每个家庭一个文档**：`quota/<ownerId>`。
// 为什么不是「把 map 塞进单例」：那需要读-改-写整个 map，两个家庭并发时会互相覆盖；
// 独立文档没有这个交叉写问题。
// 鉴权关闭（本地开发/两层口径对比）时 uid 为空 → 仍用原来的单例文档，既有行为完全不变。
function quotaDocId(uid) {
  return String(uid || '') || '_singleton'
}

// 老人档案的归属身份（额度分片的键）
async function ownerUidOfElder(elderId) {
  const e = await findById('elders', elderId)
  return (e && e.ownerId) ? String(e.ownerId) : ''
}

// 一次请求该记到哪个家庭的额度上：优先档案归属，其次调用者身份
async function quotaUidFor(data) {
  const elderId = data && data.elderId
  if (elderId) {
    const u = await ownerUidOfElder(elderId)
    if (u) return u
  }
  return authz.userIdOf(data && data.__token) || ''
}

async function ensureQuota(uid) {
  const quota = await readQuota(uid)
  const resetAt = Number(quota.resetAt) || nextMidnight().getTime()
  if (Date.now() >= resetAt) {
    quota.remaining = quota.total
    quota.resetAt = nextMidnight().getTime()
    await saveQuota(uid, quota)
  }
  return quota
}

async function defaultSettings(elderId) {
  const res = await db.collection('settings').doc('_singleton').get()
  const settings = (res && res.data) || {}
  if (!settings[elderId]) {
    // 从配置取上限（以前写死 3，改 config 不生效 —— 2026-11-02）
    settings[elderId] = {
      keyMedInstant: true,
      keyMedDailyLimit: (config.REMINDER && config.REMINDER.KEY_MED_DAILY_LIMIT) || 3
    }
    await db.collection('settings').doc('_singleton').set({ data: settings })
  }
  return settings[elderId]
}

// 额度的读取与写回（apply/revertTakenEffects、notifyRemindMe、deriveMissed 共用）。
// uid = 家庭身份（老人档案的 ownerId）；空 = 本地/测试形态 → 沿用原来的单例文档。
async function readQuota(uid) {
  const res = await db.collection('quota').doc(quotaDocId(uid)).get()
  return (res && res.data) || { remaining: QUOTA_TOTAL, total: QUOTA_TOTAL, resetAt: nextMidnight().getTime() }
}

async function saveQuota(uid, quota) {
  await db.collection('quota').doc(quotaDocId(uid)).set({
    data: { id: quotaDocId(uid), remaining: quota.remaining, total: quota.total, resetAt: quota.resetAt }
  })
}

// 原子地增减额度（乐观锁 / CAS），2026-10-26。
//
// 为什么需要：额度是「读 → 改 → 写」三步。同一个家庭里老人和子女各自点一下，
// 两个请求会读到同一个 remaining，后写的把先写的覆盖掉 ——
// 表现为「扣少了」（多送一次提醒）或「回补丢了」（用户白点一次确认）。
// CloudBase 没有可移植的原子自增封装（客户端/云函数两套 SDK 形状还不一样），
// 所以用条件更新做乐观锁：**带着"我读到的 remaining"当条件**，命中才写；
// 命中不了（说明别人先改了）就重读重试，最多 3 次，最后退回非原子写法（宁可少准一次，
// 也不能让用户的操作直接失败）。
//
// opts.requireAtLeast：余额不足时直接返回 ok:false（用于「消耗额度」这类需要预检的动作）
// opts.min / opts.max：结果下限/上限（默认 0 ~ total）
async function adjustQuota(uid, delta, opts) {
  const options = opts || {}
  const clamp = function (value, total) {
    const low = options.min !== undefined ? options.min : 0
    const high = options.max !== undefined ? options.max : total
    return Math.min(high, Math.max(low, value))
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const quota = await ensureQuota(uid)
    const before = Number(quota.remaining) || 0
    const total = Number(quota.total) || QUOTA_TOTAL
    if (options.requireAtLeast !== undefined && before < options.requireAtLeast) {
      return { ok: false, quota: quota, before: before, after: before }
    }
    const next = clamp(before + delta, total)
    if (next === before) return { ok: true, quota: quota, before: before, after: before }
    const res = await db.collection('quota')
      .where({ id: quotaDocId(uid), remaining: before })
      .update({ remaining: next })
      .catch(function () { return null })
    const updated = res ? Number(res.updated || (res.stats && res.stats.updated) || 0) : 0
    if (updated > 0) {
      return { ok: true, quota: Object.assign({}, quota, { remaining: next }), before: before, after: next }
    }
  }
  // 连续撞车：退回非原子写法（这里只有极端并发才会走到）
  const quota = await ensureQuota(uid)
  const before = Number(quota.remaining) || 0
  const total = Number(quota.total) || QUOTA_TOTAL
  if (options.requireAtLeast !== undefined && before < options.requireAtLeast) {
    return { ok: false, quota: quota, before: before, after: before }
  }
  const next = clamp(before + delta, total)
  quota.remaining = next
  await saveQuota(uid, quota)
  return { ok: true, quota: quota, before: before, after: next, fallback: true }
}

// （原 firstElderId 已并入 firstOwnedElderId：缺省目标必须取自**自己名下**的档案，
//   取全库第一条等于让 A 家的默认设置落到 B 家档案上——跨家庭串味。）

// GET /api/notify/quota —— 读（按家庭：优先档案归属，其次调用者身份）
async function notifyQuota(data) {
  data = data || {}
  const quota = await ensureQuota(await quotaUidFor(data))
  return {
    remaining: quota.remaining,
    total: quota.total,
    resetAt: dateTimeStr(new Date(quota.resetAt)),
    nextAvailableAt: quota.remaining >= REMIND_ME_COST ? null : dateTimeStr(new Date(quota.resetAt))
  }
}

// GET /api/notify/settings —— 读
// 归属：带 elderId 就校；不带则取**自己名下**的第一份档案（以前取全库第一条 = 跨家庭串味）
async function notifySettingsGet(data) {
  data = data || {}
  await assertElderRead(data, data.elderId)
  const elderId = data.elderId || (await firstOwnedElderId(data))
  const s = await defaultSettings(elderId)
  return clone(s)
}

// PUT /api/notify/settings —— 写（部分字段）
async function notifySettingsPut(data) {
  data = data || {}
  const elderId = data.elderId || (await firstOwnedElderId(data))
  await assertElderWrite(data, elderId)
  const settings = await defaultSettings(elderId)
  const patch = {}
  if (data.keyMedInstant !== undefined) patch.keyMedInstant = !!data.keyMedInstant
  if (data.keyMedDailyLimit !== undefined) patch.keyMedDailyLimit = Number(data.keyMedDailyLimit)
  const settingsRes = await db.collection('settings').doc('_singleton').get()
  const all = (settingsRes && settingsRes.data) || {}
  all[elderId] = Object.assign({}, settings, patch)
  await db.collection('settings').doc('_singleton').set({ data: all })
  return clone(all[elderId])
}

// POST /api/notify/read —— 写（批量标记已读）
async function notifyRead(data) {
  data = data || {}
  // 必须登录：以前只按 id 更新，任何有效 token 都能把别人家的红点清掉（2026-11-02 修）
  await assertLoggedIn(data)
  const ids = Array.isArray(data.ids) ? data.ids : []
  if (!ids.length) return { success: true }
  // ids 是 id 数组（where 不支持 in 操作符），先取回集合再在内存筛出命中的批量更新。
  // 通知量级为「今日派生 + 少量历史」，一次全表读取成本可控。
  const rows = await listAll('notifies')
  // 归属校验：只允许标记"自己家"的通知，别人的一条都不动
  const mine = await ownedElderIds(data)
  const hit = rows.filter(function (n) {
    if (ids.indexOf(n.id) === -1) return false
    return !mine || mine.indexOf(n.elderId) > -1
  })
  await Promise.all(hit.map(function (n) {
    return db.collection('notifies').doc(n.id).update({ data: { read: true } })
  }))
  return { success: true }
}

// POST /api/notify/handle —— 写（子女通知有效率的标记动作）
// 标记本身也落库（重进页面仍是标记后的状态），但指标一律从埋点流水复算，不读这里的字段。
async function notifyHandle(data) {
  data = data || {}
  const handled = data.handled === 'useless' ? 'useless' : 'useful'
  await assertLoggedIn(data)
  const target = await findNotify(data.id)
  if (!target) throw new Error('未找到该条通知')
  await assertNotifyWrite(data, data.id)
  await db.collection('notifies').doc(target.id).update({ data: { handled: handled, handledAt: Date.now() } })
  return { success: true, handled: handled, id: target.id }
}

// ---------- 订阅消息：记录用户同意的次数（2026-10-12 新增）----------
//
// 订阅模板 ID 的**现读**（2026-10-12）：原来只认冷启动时由 cloud/secrets.js 装进
// config.SUBSCRIBE 的值 —— 那个缓存是"实例级、只加载一次"，于是**换了模板 ID 必须重部署**
// 才生效（踩过）。这两个接口流量很低，改成每次现读云库 `_secrets`（30 秒进程内缓存），
// 配置改完立即生效，也不会给库带来压力。
let _subCache = { at: 0, due: '', missed: '' }
async function subscribeTemplateIds() {
  const cfg = config.SUBSCRIBE || {}
  const fromCfg = cfg.TEMPLATES || {}
  if (Date.now() - _subCache.at < 30000 && (_subCache.due || _subCache.missed)) return _subCache
  let due = String(fromCfg.dueRemind || '')
  let missed = String(fromCfg.missedDose || '')
  try {
    const res = await db.collection('_secrets').doc('_singleton').get()
    const s = (res && res.data) || {}
    if (s.subscribeDueRemind) due = String(s.subscribeDueRemind)
    if (s.subscribeMissedDose) missed = String(s.subscribeMissedDose)
  } catch (err) {
    /* 读不到就用 config 里的值（本地/测试形态） */
  }
  _subCache = { at: Date.now(), due: due, missed: missed }
  return _subCache
}

//
// 语义：微信**一次性订阅** —— 用户同意一次 = 可发一条。客户端把
// `wx.requestSubscribeMessage` 的回执报上来，这里累加"可发条数"。
//
// 两条设计取舍：
//   ① 只认 config.SUBSCRIBE.TEMPLATES **白名单里的模板 ID**，其它一律忽略 ——
//      否则客户端可以往任意 templateId 刷计数；
//   ② 客户端上报**不是安全边界**（它可被伪造），真正的闸门在微信侧：没有订阅就发不出去，
//      push-sender 收到 43101 一类错误会把计数归零。所以这里"乐观累加"是可接受的。
async function notifySubscribe(data) {
  data = data || {}
  await assertLoggedIn(data)
  const cfg = config.SUBSCRIBE || {}
  const tmplIdsNow = await subscribeTemplateIds()
  const tmplCfg = { dueRemind: tmplIdsNow.due, missedDose: tmplIdsNow.missed }
  const whitelist = Object.keys(tmplCfg).map(function (k) { return String(tmplCfg[k] || '') }).filter(Boolean)
  const max = Number(cfg.MAX_PER_TEMPLATE) || 5
  const uid = authz.userIdOf(data && data.__token) || ''
  const results = data.results || {}
  const accepted = Array.isArray(data.accepted)
    ? data.accepted.map(String)
    : Object.keys(results).filter(function (k) { return String(results[k]) === 'accept' })
  const banned = Object.keys(results).filter(function (k) { return String(results[k]) === 'ban' })

  // 设备身份的账号没有 openid → 订阅消息**发不出去**（推送必须知道 openid）。
  // 客户端这次带了 wx.login 的 code，就顺手把 openid 挂到当前 userId 上：
  // 只补映射、不换身份，所以旧档案/旧数据不受影响（2026-11-02）。
  if (data.code && uid) {
    const cfgS = config.SESSION || {}
    if (cfgS.WX_APPID && cfgS.WX_APPSECRET) {
      try {
        const r = await wxLogin.code2session(String(data.code), cfgS.WX_APPID, cfgS.WX_APPSECRET)
        if (r && r.ok && r.openid) await rememberWxUser(uid, r.openid)
        else console.warn('[subscribe] 补挂 openid 失败：' + ((r && (r.errcode + ' ' + r.errmsg)) || 'no openid'))
      } catch (e) {
        // 补挂失败不能影响"订阅本身"：额度照记，页面照常显示可用/不可用
        console.warn('[subscribe] 补挂 openid 异常：' + String((e && e.message) || e))
      }
    }
  }

  const applied = []
  for (const tmplId of accepted) {
    if (whitelist.indexOf(tmplId) === -1) continue
    const id = uid + ':' + tmplId
    const cur = await db.collection('subscriptions').doc(id).get().catch(function () { return null })
    const row = (cur && cur.data) || {}
    const remaining = Math.min(max, (Number(row.remaining) || 0) + 1)
    await db.collection('subscriptions').doc(id).set({
      data: {
        id: id,
        userId: uid,
        templateId: tmplId,
        remaining: remaining,
        lastAcceptAt: Date.now(),
        lastSendAt: Number(row.lastSendAt) || 0,
        blockedAt: 0
      }
    })
    applied.push({ templateId: tmplId, remaining: remaining })
  }
  for (const tmplId of banned) {
    if (whitelist.indexOf(tmplId) === -1) continue
    const id = uid + ':' + tmplId
    await db.collection('subscriptions').doc(id).set({
      data: { id: id, userId: uid, templateId: tmplId, remaining: 0, lastAcceptAt: 0, lastSendAt: 0, blockedAt: Date.now() }
    })
  }
  return { ok: true, configured: whitelist.length > 0, applied: applied }
}

// GET /api/notify/subscribe —— 订阅状态（页面据此显示「微信提醒可用 / 未配置」）
// hasOpenid 只有真机微信登录后才会是 true；本地/设备身份永远 false（不假装能推）。
async function notifySubscribeState(data) {
  data = data || {}
  await assertLoggedIn(data)
  const cfg = config.SUBSCRIBE || {}
  const tmplIdsNow = await subscribeTemplateIds()
  const tmplCfg = { dueRemind: tmplIdsNow.due, missedDose: tmplIdsNow.missed }
  const uid = authz.userIdOf(data && data.__token) || ''
  const templates = []
  const keys = Object.keys(tmplCfg)
  for (const key of keys) {
    const tmplId = String(tmplCfg[key] || '')
    if (!tmplId) {
      templates.push({ key: key, configured: false, templateId: '', remaining: 0 })
      continue
    }
    const cur = await db.collection('subscriptions').doc(uid + ':' + tmplId).get().catch(function () { return null })
    const row = (cur && cur.data) || {}
    templates.push({
      key: key,
      configured: true,
      // 把模板 ID 返给客户端：它本来就要传给 wx.requestSubscribeMessage，
      // 这样「模板 ID 只填一处（云库）」才成立（见 cloud/secrets.js 的说明）
      templateId: tmplId,
      remaining: Number(row.remaining) || 0,
      // 最近一次授权时间（页面据此显示「已授权 · 最近 X」，用户才能看到"同意后状态变了"）
      lastAcceptAt: Number(row.lastAcceptAt) || 0
    })
  }
  const wxRow = await db.collection('wxUsers').doc(uid).get().catch(function () { return null })
  return {
    configured: templates.some(function (t) { return t.configured }),
    hasOpenid: !!(wxRow && wxRow.data && wxRow.data.openid),
    templates: templates
  }
}

// POST /api/notify/remind-me 「给我发提醒」：消耗额度 2，立即下发站内高亮提醒
async function notifyRemindMe(data) {
  data = data || {}
  if (!(await findElder(data.elderId))) throw new Error('未找到该老人档案')
  await assertElderWrite(data, data.elderId)
  // 额度记在**档案归属**那个家庭名下（多家庭：各花各的，互不抢）
  const quotaUid = await ownerUidOfElder(data.elderId)
  // 扣额度必须是「带条件的扣」（CAS）：两台设备同时点「给我发提醒」时，
  // 读改写会让两次都读到同一个余额 → 只扣一次、却发了两条提醒。
  // requireAtLeast 顺带把"余额不足"的判断也放进了同一次比较里。
  const spend = await adjustQuota(quotaUid, -REMIND_ME_COST, { requireAtLeast: REMIND_ME_COST })
  if (!spend.ok) {
    throw new Error('今日提醒额度已用完，明天自动恢复')
  }
  const quota = spend.quota
  const quotaBefore = spend.before
  quota.remaining = spend.after
  const nextAvailableAt = quota.remaining < REMIND_ME_COST ? dateTimeStr(new Date(quota.resetAt)) : null
  const remindId = genId('notify')
  await db.collection('notifies').doc(remindId).set({
    data: {
      id: remindId,
      elderId: data.elderId,
      type: 'remind_me',
      title: '提醒已送达',
      content: '已向老人再次发送用药提醒，请留意确认情况',
      createdAt: Date.now(),
      read: false
    }
  })
  return {
    quotaBefore: quotaBefore,
    quotaAfter: quota.remaining,
    // delivered 的语义改成"已经通过某条通道送达"，并说清是哪条：
    //   inapp = 站内（老人端今日页的横幅，最迟一次轮询就能看到）
    // 以前恒为 true 但**什么都没发**，页面照着写"已经提醒老人了"（2026-10-26 修）。
    delivered: true,
    channel: 'inapp',
    nextAvailableAt: nextAvailableAt
  }
}

// ===== 通知派生（notifyList 前置）=====
//
// 三个派生函数与 mock 逐条同逻辑：幂等键都是「业务 id + 当天」拼出的固定 id，
// 固定 id 同时充当幂等键——重复打开通知列表不会再生成第二条。
// 派生会写库（额度补偿、visits.reminded），这是 mock 的既有行为，不是迁移引入的副作用。

// 漏服派生：T+30 未确认的时间点 → 生成漏服通知
async function deriveMissed() {
  const now = Date.now()
  const today = dateStr(new Date())
  const [plans, meds, records, notifies, elders] = await Promise.all([
    listAll('plans'), mapById('medicines'), listAll('records'), mapById('notifies'), listAll('elders')
  ])
  // 额度按家庭分片：漏服补偿必须记到**该计划所属家庭**名下（否则 A 家的漏服会给 B 家补额度）
  const ownerOf = {}
  elders.forEach(function (e) { ownerOf[e.id] = e.ownerId ? String(e.ownerId) : '' })
  const quotaCache = {}
  const quotaOf = async function (uid) {
    const key = quotaDocId(uid)
    if (!quotaCache[key]) quotaCache[key] = await ensureQuota(uid)
    return quotaCache[key]
  }
  const dirty = {}
  const created = []
  for (const plan of plans) {
    if (!plan.enabled) continue
    if (plan.startDate && plan.startDate > today) continue
    if (plan.endDate && plan.endDate < today) continue
    const med = meds[plan.medicineId]
    // 药品已被删的计划不再派生「未知药品 未确认」——那种通知点进去也没法处理（2026-11-03）
    if (!med) continue
    const uid = ownerOf[plan.elderId] || ''
    const times = plan.times || []
    // 跨零点（2026-11-03）：23:30 之后那一顿，T+30 落在次日，只扫"今天"永远判不出来，
    // 而且过了那天就再没有机会补。这里把"昨天"也扫一遍，但只补最近 6 小时内到点的
    // （够覆盖跨零点那几顿，又不会把历史欠账一次性翻出来）。
    const yesterday = dateStr(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const days = [yesterday, today]
    for (const day of days) {
    for (const time of times) {
      const scheduled = toDate(day + ' ' + time)
      if (!scheduled) continue
      const ageMin = (now - scheduled.getTime()) / 60000
      if (ageMin <= MISSED_MIN) continue
      // 6 小时窗口只约束"昨天"那一趟（覆盖 23:30 后跨零点的几顿）；
      // 今天的顿次不设上限，否则下午打开就补不出早上的漏服（2026-11-03 修）
      if (day !== today && ageMin > 6 * 60) continue
      // 已确认（已吃/跳过）不再派生；「稍后」属于未确认，T+30 仍要判漏服
      const rec = pickRecord(records, plan.id, day, time)
      if (rec && rec.action !== 'snooze') continue
      const id = 'missed-' + plan.id + '-' + day + '-' + time.replace(':', '')
      if (notifies[id]) continue
      // 以**文档本身**为准再确认一次（2026-11-03）：notifies 全表读有 1000 条上限，
      // 越界后 map 里看不到已有通知 → 每打开一次就重新派生一条，还会重复补额度。
      // 固定 id + doc(id).set() 才是真幂等；顺带把老数据里同 id 的重复行收掉。
      const existed = await db.collection('notifies').doc(id).get().catch(function () { return null })
      if (existed && existed.data) { notifies[id] = true; continue }
      // 漏服补偿 k：补偿必须挂在「这一次成功派生」上，且记到该家庭自己的额度
      const quota = await quotaOf(uid)
      const credited = Math.min(QUOTA_MISSED_BACK, Math.max(0, quota.total - quota.remaining))
      quota.remaining = Math.min(quota.total, quota.remaining + QUOTA_MISSED_BACK)
      dirty[quotaDocId(uid)] = uid
      notifies[id] = true
      created.push({
        id: id,
        elderId: plan.elderId,
        type: 'missed',
        title: '漏服提醒',
        content: (med ? med.name : '药品') + ' ' + time + ' 未确认，请及时联系老人',
        quotaBack: credited,
        createdAt: now,
        read: false
      })
    }
    }
  }
  const dirtyKeys = Object.keys(dirty)
  await Promise.all(dirtyKeys.map(function (k) { return saveQuota(dirty[k], quotaCache[k]) }))
  // 固定 id 落库（set 幂等）：重复执行不会产生同 id 多行，"全部已读"也就能一条条标干净
  for (let i = 0; i < created.length; i += 1) {
    await db.collection('notifies').doc(created[i].id).set({ data: created[i] }).catch(function () {})
  }
  return created.length
}

// 库存 / 临期 / 过期派生（F-E01 告警、F-E02 过期提示）
async function deriveStock() {
  const now = Date.now()
  const today = dateStr(new Date())
  const ALERTS = [
    { key: 'expired', tail: '可能已经过期，请与医生或药师确认还能不能吃，并及时更换' },
    { key: 'expiring', tail: '快到期了，请留意有效期' },
    { key: 'low', tail: '库存不足，建议尽快补药' }
  ]
  const [rows, meds, notifies, plans] = await Promise.all([
    listAll('inventories'), mapById('medicines'), mapById('notifies'), listAll('plans')
  ])
  // 家庭级库存没有 elderId：通知要挂到"正在吃这个药的第一位家人"身上，
  // 否则站内通知没有归属、谁都看不到（2026-11-03）。
  const firstEaterOf = {}
  ;(plans || []).forEach(function (p) {
    if (!p || !p.medicineId || !p.elderId) return
    if (p.enabled === false) return
    const pk = String(p.medicineId)
    if (!firstEaterOf[pk]) firstEaterOf[pk] = p.elderId
  })
  const created = []
  // 一药一条再派生（2026-11-04 修，与 mock 同口径）：改家庭级之前按档案分裂的库存会让
  // 同一个药留下多条，原样遍历会给同一味药各写一条「库存不足」，通知页出现两条一样的告警。
  // 读接口与写接口都已收敛，这里必须跟上，否则用户看到"改完还是两条"。
  // 用 for 循环而不是 forEach：里面要做"点查是否已存在"的 await
  for (const item of uniqueInventories(rows, '')) {
    const medKey = String(item.medicineId || '')
    const row = decorateInventorySync(item, meds[medKey])
    const med = meds[medKey]
    const alertElderId = item.elderId || firstEaterOf[medKey] || ''
    if (!alertElderId) continue // 没分配给任何人：库存告急也不该提醒（没人吃）
    const flags = { expired: row.expired, expiring: row.expiring, low: row.low }
    for (const alert of ALERTS) {
      if (!flags[alert.key]) continue
      const id = 'stock-' + item.id + '-' + today + '-' + alert.key
      if (notifies[id]) continue
      // 同一天、同一条库存、同一种告警只留一条（2026-11-03）：
      // 全表读有 1000 条上限，越界后每次刷新都会再加一条，通知页越堆越多。
      const existed = await db.collection('notifies').doc(id).get().catch(function () { return null })
      if (existed && existed.data) { notifies[id] = true; return }
      let content = (med ? med.name : '药品') + ' ' + alert.tail
      if (alert.key === 'low') {
        content += '（剩 ' + row.stock + ' ' + (row.unit || '片') + '，低于提醒阈值 ' + row.lowThreshold + '）'
      } else {
        content += '（有效期至 ' + (row.expiredAt || '未填写') + '）'
      }
      notifies[id] = true
      created.push({
        id: id,
        elderId: alertElderId,
        type: 'low_stock',
        title: alert.key === 'expired' ? '药品过期提醒' : '库存提醒',
        content: content,
        createdAt: now,
        read: false
      })
    }
  }
  for (let i = 0; i < created.length; i += 1) {
    await db.collection('notifies').doc(created[i].id).set({ data: created[i] }).catch(function () {})
  }
  return created.length
}

// 复诊派生（F-E03）：前 3 天提醒一次；逾期未标记只提示一次「要不要记一下结果」
async function deriveVisits() {
  const now = Date.now()
  const [rows, notifies] = await Promise.all([listAll('visits'), mapById('notifies')])
  const created = []
  const remindedPatch = []
  rows.forEach(function (visit) {
    const at = toDate(visit.visitAt)
    if (!at) return
    const soonId = 'visit-soon-' + visit.id
    const withinDays = (at.getTime() - now) / (24 * 60 * 60 * 1000)
    // 已完成（或用户取消）的复诊不再提醒（2026-10-26，与 mock 同口径）
    // 只提示最近 30 天内到期的复诊（2026-11-03）：历史遗留的 done=false 记录
    // 会一次性生成「上次复诊已过 1024 天」，通知页直接刷屏。
    if (!visit.done && at.getTime() < now && withinDays < -30) return
    if (!visit.done && !visit.reminded && at.getTime() >= now && withinDays <= VISIT_SOON_DAYS) {
      if (!notifies[soonId]) {
        notifies[soonId] = true
        created.push({
          id: soonId,
          elderId: visit.elderId,
          type: 'visit_soon',
          title: '复诊临近',
          content: (visit.title || '复诊') + ' 还有 ' + Math.max(0, Math.ceil(withinDays)) + ' 天' +
            (visit.hospital ? '（' + visit.hospital + '）' : '') + '，记得带上病历和近期记录',
          createdAt: now,
          read: false
        })
      }
      remindedPatch.push(visit.id)
    }
    const pastId = 'visit-past-' + visit.id
    if (!visit.done && at.getTime() < now && !notifies[pastId]) {
      notifies[pastId] = true
      created.push({
        id: pastId,
        elderId: visit.elderId,
        type: 'visit_soon',
        title: '复诊已过',
        content: '上次复诊已过 ' + Math.floor((now - at.getTime()) / (24 * 60 * 60 * 1000)) + ' 天，要不要记一下结果',
        createdAt: now,
        read: false
      })
    }
  })
  // 固定 id + set：重复执行不会产生同 id 多行（2026-11-03，与漏服/库存派生同口径）
  for (let i = 0; i < created.length; i += 1) {
    await db.collection('notifies').doc(created[i].id).set({ data: created[i] }).catch(function () {})
  }
  if (remindedPatch.length) {
    await Promise.all(remindedPatch.map(function (id) {
      return db.collection('visits').doc(id).update({ data: { reminded: true } })
    }))
  }
  return created.length
}

// GET /api/notify/list —— 读（三个前置派生 + 过滤 + sort）
// 归属：带 elderId 就校；**不带也必须收敛**（否则留空入参即可读到所有家庭的通知标题/正文）
async function notifyList(data) {
  data = data || {}
  await assertElderRead(data, data.elderId)
  const owned = data.elderId ? null : await ownedElderIds(data)
  await deriveMissed()
  await deriveStock()
  await deriveVisits()
  const elderId = data.elderId
  const type = data.type
  const rows = await listAll('notifies')
  let list = rows.filter(function (n) {
    if (elderId && n.elderId !== elderId) return false
    if (owned && owned.indexOf(n.elderId) === -1) return false
    if (type && n.type !== type) return false
    return true
  })
  list = list.slice().sort(function (a, b) {
    return b.createdAt - a.createdAt
  })
  return { list: list }
}

// ===== 行为埋点与关键指标（F-F05）=====
//
// 四个指标的定义与计算口径**逐字**取自策划书 14.5（R-12：口径不许改写），
// 单一来源是 config.TRACK.METRICS；报表把分子/分母/算式一起返回，人工可独立复算。

// 服务端二次过滤：页面侧 utils/track.js 已过滤过一遍，这里按同一份注册表再过滤一次。
// 理由：埋点是「出网点」，任何一条漏出去的健康原文都收不回来；双保险的代价极小。
// dropped 只记「哪个字段被拦下」，**不记被拦下的值**（否则日志本身成为泄漏点）。
function trackFilter(events) {
  const T = config.TRACK || {}
  const allowedMap = T.EVENTS || {}
  const sensitive = (T.SENSITIVE_KEYS || []).map(function (k) {
    return String(k).toLowerCase()
  })
  const maxLen = T.MAX_VALUE_LEN || 24
  const list = []
  const dropped = []
  ;(Array.isArray(events) ? events : []).forEach(function (raw) {
    const name = String((raw && raw.event) || '')
    const allowed = allowedMap[name]
    if (!allowed) {
      dropped.push(name || '(空事件名)')
      return
    }
    const clean = {
      event: name,
      at: Number(raw.at) || Date.now(),
      acc: String(raw.acc || 'anonymous').slice(0, 40)
    }
    Object.keys(raw).forEach(function (field) {
      if (field === 'event' || field === 'at' || field === 'acc') return
      const label = name + '.' + field
      if (allowed.indexOf(field) === -1) {
        dropped.push(label)
        return
      }
      const lower = field.toLowerCase()
      const hit = sensitive.some(function (k) {
        return lower.indexOf(k) > -1
      })
      if (hit) {
        dropped.push(label)
        return
      }
      const value = raw[field]
      const type = typeof value
      if (type === 'number' && isFinite(value)) clean[field] = value
      else if (type === 'boolean') clean[field] = value
      else if (type === 'string' && value.length <= maxLen) clean[field] = value
      else dropped.push(label)
    })
    list.push(clean)
  })
  return { list: list, dropped: dropped }
}

// POST /api/track —— 写（append-only 流水 + 超上限截断最早的）
async function trackIngest(data) {
  data = data || {}
  const incoming = Array.isArray(data.events) ? data.events : []
  const result = trackFilter(incoming)
  // append-only：只增不改，四指标一律从这条流水复算；超上限只截掉最早的。
  // 内存桩没有 where().limit()，云数据库同理需要 orderBy，故这里整批取回后
  // 在内存算「要丢哪些」，再逐条 remove——口径与 mock 的 slice(-TRACKS_KEEP) 一致。
  const existing = await listAll('tracks')
  await Promise.all(result.list.map(function (e) { return db.collection('tracks').add({ data: e }) }))
  const overflow = existing.length + result.list.length - TRACKS_KEEP
  if (overflow > 0) {
    const drop = existing.slice(0, overflow)
    await Promise.all(drop.map(removeTrack))
  }
  return { accepted: result.list.length, dropped: result.dropped.length, total: incoming.length }
}

// 截断时删除一条流水。真实云 SDK 的 get() 会带回文档主键 _id，按 doc(_id).remove()
// 精确删除；内存桩 cloud/mem-db.js 读出时统一剥掉了 _id（它的设计取舍），
// 此时退化为「按该条流水的全部字段精确匹配删除」——流水字段少且值类型受限
// （event/acc 短串 + at 数值 + 至多一个白名单字段），等价于按内容定位。
function removeTrack(t) {
  if (t._id) return db.collection('tracks').doc(t._id).remove()
  const cond = {}
  Object.keys(t).forEach(function (k) { cond[k] = t[k] })
  return db.collection('tracks').where(cond).remove()
}

// 统计窗口：缺省 = 含今天在内的最近 7 天（与 14.5 的「连续 7 天」同日历口径）
function metricsWindow(data) {
  data = data || {}
  const to = data.to ? String(data.to) : dateStr(new Date())
  const from = data.from ? String(data.from) : dateStr(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000))
  return { from: from, to: to }
}

function inMetricsWindow(ts, win) {
  const day = dateStr(new Date(Number(ts) || 0))
  return day >= win.from && day <= win.to
}

function uniqueCount(list) {
  const seen = {}
  let count = 0
  list.forEach(function (item) {
    const key = String(item)
    if (seen[key]) return
    seen[key] = true
    count += 1
  })
  return count
}

function rate(numerator, denominator) {
  if (!denominator) return null // 分母为 0 时报 null（不编造 0%，避免「没有数据」被读成「效果为 0」）
  return Math.round((numerator / denominator) * 10000) / 10000
}

// 四个指标 + 键盘输入计数。tracks / notifies 由调用方批量取回传入（避免在
// 计算函数里做 IO）。METRICS 定义逐字取自 config.TRACK.METRICS。
function metricsCompute(win, allTracks, allNotifies) {
  const T = config.TRACK || {}
  const all = (allTracks || []).filter(function (e) {
    return inMetricsWindow(e.at, win)
  })
  const of = function (name) {
    return all.filter(function (e) {
      return e.event === name
    })
  }
  const accOf = function (list) {
    return list.map(function (e) {
      return e.acc
    })
  }
  const dayOf = function (e) {
    return dateStr(new Date(e.at))
  }

  // 1) 建档完成率 = 完成数 / 进入数（同一微信账号去重）
  const enters = uniqueCount(accOf(of('app_enter')))
  const archives = uniqueCount(accOf(of('archive_complete')))
  // 2) 老人激活率 = 激活家庭数 / 建档家庭数
  const activations = uniqueCount(accOf(of('activate')))
  // 3) 次周确认率 = 有确认动作的天数 / 7
  const confirmDays = uniqueCount(of('dose_confirm').map(dayOf))
  // 4) 子女通知有效率 = 有用条数 / 总条数
  const handled = of('notice_handled')
  const useful = handled.filter(function (e) {
    return e.handled === 'useful'
  }).length
  const useless = handled.filter(function (e) {
    return e.handled === 'useless'
  }).length
  const notices = (allNotifies || []).filter(function (n) {
    return inMetricsWindow(n.createdAt, win)
  }).length

  // 键盘输入：只计数（只采次数，不采内容）
  const kb = of('kb_input')
  const kbPages = {}
  kb.forEach(function (e) {
    const page = String(e.page || 'elder')
    kbPages[page] = (kbPages[page] || 0) + 1
  })

  const numbers = {
    archiveRate: { numerator: archives, denominator: enters, evidence: 'app_enter 去重账号数（分母）/ archive_complete 去重账号数（分子）' },
    activateRate: { numerator: activations, denominator: archives, evidence: 'archive_complete 去重账号数（分母）/ activate 去重账号数（分子）' },
    confirmRate: { numerator: confirmDays, denominator: 7, evidence: 'dose_confirm 覆盖的自然日数（分子）/ 窗口固定 7 天（分母）' },
    noticeUsefulRate: { numerator: useful, denominator: notices, evidence: 'notice_handled 中 handled=useful 条数（分子）/ 窗口内通知总条数（分母）' }
  }
  const aux = {
    archiveRate: { enters: enters, archives: archives },
    activateRate: { archives: archives, activations: activations },
    confirmRate: { days: confirmDays, windowDays: 7 },
    noticeUsefulRate: { marked: handled.length, useful: useful, useless: useless, unmarked: Math.max(0, notices - handled.length) }
  }

  const items = (T.METRICS || []).map(function (def) {
    const n = numbers[def.key] || { numerator: 0, denominator: 0, evidence: '' }
    return {
      key: def.key,
      name: def.name,
      define: def.define,
      formula: def.formula,
      numerator: n.numerator,
      denominator: n.denominator,
      value: rate(n.numerator, n.denominator),
      evidence: n.evidence,
      aux: aux[def.key] || {}
    }
  })

  return { items: items, kbInput: { count: kb.length, byPage: kbPages }, eventCount: all.length }
}

// GET /api/metrics/summary —— 读
async function metricsSummary(data) {
  data = data || {}
  await assertAdmin(data)
  const win = metricsWindow(data)
  const [tracks, notifies] = await Promise.all([listAll('tracks'), listAll('notifies')])
  const computed = metricsCompute(win, tracks, notifies)
  return {
    from: win.from,
    to: win.to,
    generatedAt: dateTimeStr(new Date()),
    windowDays: 7,
    items: computed.items,
    kbInput: computed.kbInput,
    eventCount: computed.eventCount
  }
}

// GET /api/metrics/weekly —— 读（四指标 + 事件明细，供人工复算）
async function metricsWeekly(data) {
  data = data || {}
  await assertAdmin(data)
  const win = metricsWindow(data)
  const [tracks, notifies] = await Promise.all([listAll('tracks'), listAll('notifies')])
  const computed = metricsCompute(win, tracks, notifies)
  const events = tracks.filter(function (e) {
    return inMetricsWindow(e.at, win)
  })
  // 有效率的分母（窗口内通知总条数）单独给出原始计数，复算脚本才能不依赖本文件的计算结果
  const noticeTotal = notifies.filter(function (n) {
    return inMetricsWindow(n.createdAt, win)
  }).length
  return {
    from: win.from,
    to: win.to,
    items: computed.items,
    kbInput: computed.kbInput,
    noticeTotal: noticeTotal,
    events: clone(events)
  }
}

// ===== 登录 auth =====
//
// POST /auth/login —— 签发会话（这条不再回落 mock：身份必须由服务端定）
//
// 身份从哪来，按优先级：
//   ① `code` + 配了 AppID/AppSecret → code2session 换 openid → userId = wx-<sha256 前 24>
//      **唯一跨重装/换设备都稳定的身份**，也是把归属校验做对的前提；
//   ② 没配凭据、或 code 换失败 → 客户端首次启动生成并持久化的 deviceKey → userId = dv-<hash>
//      token 过期后重登不丢档案（重装仍会丢）；
//   ③ 两者都没有 → 匿名随机 id（返回 identity='anonymous'，前端/排查看得出来）。
//
// 无论哪条路径，token 都由服务端**签名**（v1.<userId>.<exp>.<hmac>），
// 客户端拼不出别人的身份，也伪造不了过期时间。
// 记录「最近几次登录用的是什么身份」——**排障用**，单文档，只存 userId 哈希与来源，
// 不含任何健康数据。（用户说"看不到我的档案""推送发不出去"时，第一件事就是确认这个。）
//
// ⚠️ 2026-10-12 改名 `_logins` → `loginLog`：**下划线开头的集合无法由 SDK 创建**
// （`_secrets` 之所以写得进去，是因为它由 tools/push-secrets.js 走 CLI 建过）。
// 于是 `_logins` 的写入**一直静默失败**，把排障线索也一起吞了。
//
// ⚠️ 2026-10-13 改为**保留最近 5 次**（recent 数组）而不是只留最后一次：
// 只留最后一条时，我自己的一次探测就能把它覆盖掉，导致"手机到底用什么身份登录"无从判断
// （实测踩到：只能算出"这条不是我"，却看不出用户手机的情况）。现在每次都追加：
//   identity = openid / device / anonymous；hadCode = 客户端有没有带 code；
//   note = code2session 的失败原因（有的话）。凭这三样就能定位绝大多数身份问题。
async function rememberLogin(userId, identity, note, hadCode) {
  const entry = {
    userId: String(userId || ''),
    identity: String(identity || ''),
    note: String(note || ''),
    hadCode: hadCode ? 'yes' : 'no',
    at: Date.now()
  }
  try {
    const prev = await db.collection('loginLog').doc('_singleton').get().catch(function () { return null })
    const old = (prev && prev.data && Array.isArray(prev.data.recent)) ? prev.data.recent : []
    const recent = old.concat([entry]).slice(-5)
    await db.collection('loginLog').doc('_singleton').set({
      data: {
        id: '_singleton',
        // 兼容旧读法（tools/retarget-owner.js 只显示最后一条）
        lastUserId: entry.userId,
        identity: entry.identity,
        at: entry.at,
        recent: recent
      }
    })
  } catch (err) {
    /* 排障信息写不进去，不能连累登录 */
  }
}

// 明文 openid 的保存（2026-10-12，为订阅消息推送准备）
//
// 为什么必须单独存：对外身份用的是 `wx-<sha256 前 24>`（不可反推，客户端也拼不出别人的身份），
// 但**订阅消息发送要求明文 openid**（`touser`）—— 只有哈希就永远发不出推送。
// 于是：哈希继续当公开身份（ownerId / token 主体），明文只落在这个专用集合里，
// 没有任何读接口把它暴露出去（只有推送侧在云函数内读）。
// 只存 openid（本小程序内的用户标识）+ 时间戳，不掺任何健康信息。
// 写失败不影响登录（最坏结果是这台设备收不到订阅消息）。
async function rememberWxUser(userId, openid) {
  if (!openid) return
  const id = String(userId || '')
  if (!id) return
  try {
    await db.collection('wxUsers').doc(id).set({
      data: { id: id, openid: String(openid), updatedAt: Date.now() }
    })
  } catch (err) {
    /* 推送凭据写不进去，不能连累登录 */
  }
}

// 给 /health 用的写能力自检：真的写一条心跳文档，把"能不能创建并写入集合"变成可观测事实。
// 用普通集合名（非下划线开头）—— 下划线开头的集合 SDK 建不了（见 rememberLogin 的说明）。
async function healthWriteProbe() {
  try {
    await db.collection('healthProbe').doc('_singleton').set({
      data: { id: '_singleton', at: Date.now() }
    })
    return 'ok'
  } catch (err) {
    return 'failed: ' + String((err && err.message) || err).slice(0, 160)
  }
}

async function authLogin(data) {
  data = data || {}
  const cfg = config.SESSION || {}
  const code = String(data.code || '').trim()
  const deviceKey = String(data.deviceKey || '').trim()
  let userId = ''
  let identity = ''
  let note = ''

  if (code && cfg.WX_APPID && cfg.WX_APPSECRET) {
    const r = await wxLogin.code2session(code, cfg.WX_APPID, cfg.WX_APPSECRET)
    if (r.ok) {
      userId = authz.idFromExternal('wx', r.openid)
      identity = 'openid'
      // 明文 openid 另存一份，供订阅消息推送（见 rememberWxUser 注释）
      await rememberWxUser(userId, r.openid)
    } else {
      // 记下微信侧的原因，便于在「AppID 与手机上的构建不匹配」这类问题上少走弯路
      note = 'code2session: ' + (r.errcode || '') + ' ' + (r.errmsg || '')
    }
  }
  if (!userId && deviceKey) {
    userId = authz.idFromExternal('dv', deviceKey)
    identity = 'device'
  }
  if (!userId) {
    userId = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    identity = 'anonymous'
  }

  await rememberLogin(userId, identity, note, !!code)

  return {
    token: authz.issueToken(userId),
    userInfo: { nickName: '体验用户', avatarUrl: '', gender: 0 },
    identity: identity,
    note: note
  }
}

// ---------- 全局功能开关（后台可控） ----------
// 存在 settings 集合的 `_app` 单例里（与按 elderId 存的通知设置同集合、互不干扰）。
// 只放「后台可改的产品开关」，绝不放密钥或任何密钥派生值。
const APP_SETTINGS_DOC = '_app'

async function readAppSettings() {
  const res = await db.collection('settings').doc(APP_SETTINGS_DOC).get()
  const data = (res && res.data) || {}
  return { ttsEnabled: data.ttsEnabled !== false }
}

// GET /api/app/settings（客户端只读）。默认开：没写过库也返回 { ttsEnabled: true }
async function appSettingsGet() {
  return await readAppSettings()
}

// PUT /api/admin/app-settings（仅后台；令牌校验在 cloud/app.js，进不到这里就是没权限）
async function appSettingsUpdate(data) {
  data = data || {}
  const current = await readAppSettings()
  const next = {
    ttsEnabled: data.ttsEnabled === undefined ? current.ttsEnabled : !!data.ttsEnabled
  }
  await db.collection('settings').doc(APP_SETTINGS_DOC).set({ data: next })
  return next
}

module.exports = {
  authLogin: authLogin,
  // 家庭配对（老人端 ↔ 子女端互通）
  pairCreate: pairCreate,
  pairJoin: pairJoin,
  // 用户资料（头像/昵称）
  userProfile: userProfile,
  userProfileUpdate: userProfileUpdate,
  medicineList: medicineList,
  medicineCreate: medicineCreate,
  medicineUpdate: medicineUpdate,
  medicineRemove: medicineRemove,
  inventoryCreate: inventoryCreate,
  inventoryList: inventoryList,
  inventoryLowStock: inventoryLowStock,
  inventoryUpdate: inventoryUpdate,
  inventoryRemove: inventoryRemove,
  visitList: visitList,
  visitCreate: visitCreate,
  visitUpdate: visitUpdate,
  visitRemove: visitRemove,
  elderGet: elderGet,
  elderList: elderList,
  elderCreate: elderCreate,
  elderUpdate: elderUpdate,
  elderRemove: elderRemove,
  planList: planList,
  planToday: planToday,
  planCreate: planCreate,
  planUpdate: planUpdate,
  recordList: recordList,
  recordConfirm: recordConfirm,
  auditList: auditList,
  consentPolicy: consentPolicy,
  consentStateApi: consentStateApi,
  consentList: consentList,
  consentAgree: consentAgree,
  consentRevoke: consentRevoke,
  consentErase: consentErase,
  notifyQuota: notifyQuota,
  notifySubscribe: notifySubscribe,
  notifySubscribeState: notifySubscribeState,
  notifySettingsGet: notifySettingsGet,
  notifySettingsPut: notifySettingsPut,
  notifyRead: notifyRead,
  notifyHandle: notifyHandle,
  notifyRemindMe: notifyRemindMe,
  notifyList: notifyList,
  trackIngest: trackIngest,
  metricsSummary: metricsSummary,
  metricsWeekly: metricsWeekly,
  // 给 AI 用的档案上下文（cloud/app.js 注入给 backend/ai.js 的 ctxProvider）
  elderContextForAI: elderContextForAI,
  // 健康信息授权闸门：云端 AI 路由（organize / ask / photo）在调模型前必须先过这一关，
  // 与 mock 层同名同文案（见 requireHealthConsent 的注释）
  requireHealthConsent: requireHealthConsent,
  requireVoiceConsent: requireVoiceConsent,
  assertPhotoSizes: assertPhotoSizes,
  normalizeContacts: normalizeContacts,
  MAX_ELDER_PHOTO_CHARS: MAX_ELDER_PHOTO_CHARS,
  // 供 app.js 的 AI 路由做登录前置（含 /api/tts：只有登录用户才能消耗合成额度）
  assertLoggedIn: assertLoggedIn,
  // 全局功能开关（后台开关：老人端 AI 回答语音播报）
  appSettingsGet: appSettingsGet,
  appSettingsUpdate: appSettingsUpdate,
  // 供 /health 做写能力自检（见函数注释）
  healthWriteProbe: healthWriteProbe
}
