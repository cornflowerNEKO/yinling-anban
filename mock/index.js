// ============================================================
// mock/index.js —— 银龄安伴 mock 数据层（唯一实现）
// 拦截 api/index.js 全部端点：auth/user/demo 兼容域 + elder/consent/ai/
// medicine/plan/record/notify/inventory/visit/photo/ask 业务域。
//
// 口径（captain 勘误后与 utils/request.js 的 mock 分支一致，勿改）：
//   1) handler 直接返回「数据负载」，不做 { code, data, message } 包裹；
//      request.js mock 分支会把 handler 返回值原样 resolve 给页面。
//   2) 错误场景 throw new Error('文案')；delay() 捕获后 reject，
//      页面拿到 err（err.message 即文案）。
//   3) 路由匹配：先精确表（METHOD + ' /' + path），再动态表（/api/elder/:id
//      等 :param 提取）；GET 的 query 参数由 request.js 以 data 传入 handler。
//   4) 演示数据集中在 mock/data.js（全部为虚构演示数据，严禁真实数据）；
//      内存态 + wx 缓存（键 mock_db_v1，版本 1）双份，仅提升演示连续性。
// 覆盖自检：listRoutes() 返回全部 METHOD path（动态路由为 :param 模板）。
// ============================================================
'use strict'

const seed = require('./data')
const config = require('../config/index')
const authz = require('../authz/index')
const regionData = require('../config/regions')
const u = require('./utils')
const knowledge = require('./knowledge')

const DELAY = 120
const STORAGE_KEY = 'mock_db_v1'
// v4：新增 audits（修改前后值留痕）与 planVersions（计划旧版本归档），inventory 增加 managed/updatedAt，
// plan 增加 version/status，visit 增加 done/doneAt。
// v5：新增 tracks（行为埋点流水，F-F05，append-only）。
// 缓存结构一旦变化必须升版本——否则开发者本机残留的旧缓存会缺字段，
// 表现为建档/通知设置报错或字段静默丢失，且极难定位（清缓存才好）。
const STORAGE_VERSION = 5
const SAVE_DELAY = 200
// 埋点流水保留上限：流水本身 append-only 没问题，但 mock 落盘是「全库 JSON.stringify」，
// 流水无上限会让每次写操作的单次序列化成本随使用时长线性上涨。四指标一律按
// 「含今天在内的最近 7 天」窗口复算（见 metricsWindow），1000 条远超一周演示量，
// 截断只丢最早的历史，不影响任何口径。
const TRACKS_KEEP = config.TRACK.TRACKS_KEEP

// 口径常量统一取自 config.REMINDER（单一真相源）。
// 此前这里另有一份独立常量表，改口径时极易只改一边导致演示与云端不一致。
// 下表为完整口径快照：SNOOZE/MISSED/额度三项由本文件消费，EXPIRE_SOON/VISIT_SOON
// 由 cloudfunctions/inventory-visit 消费，此处保留以便对照。
const SNOOZE_MIN = config.REMINDER.SNOOZE_MINUTES // 稍后：未确认再提醒 T+15 分钟
const MISSED_MIN = config.REMINDER.MISSED_JUDGE_MINUTES // 漏服判定：T+30 分钟未确认
const REMIND_ME_COST = config.REMINDER.QUOTA_REMIND_ME_COST // 「给我发提醒」每次消耗额度
const QUOTA_TAKEN_BACK = config.REMINDER.QUOTA_CONFIRM_REFUND // 确认已吃回补额度
const QUOTA_MISSED_BACK = config.REMINDER.QUOTA_MISSED_COMPENSATE // 漏服补偿 k
const EXPIRE_SOON_DAYS = config.REMINDER.EXPIRE_SOON_DAYS // 临期阈值：30 天内
const VISIT_SOON_DAYS = config.REMINDER.VISIT_SOON_DAYS // 复诊临近：3 天内

// 日期工具取自 mock/utils.js，与 mock/data.js 共用一份实现（仍是 mock 内自包含）
const toDate = u.toDate
const dateStr = u.dateStr
const dateTimeStr = u.dateTimeStr
const addMinutes = u.addMinutes
const nextMidnight = u.nextMidnight
const clone = u.clone

// ---------- 状态：加载 / 持久化 ----------
let saveTimer = null

// 落盘序列化缓存：tracks 是 append-only 流水，其余集合是业务数据。
// 全库 JSON.stringify 的成本主要压在 tracks（上限 1000 条）上，而写操作绝大多数
// 与 tracks 无关（建档、确认、通知……）。这里把 tracks 单独序列化一次并缓存，
// 只有 tracks 变化时才重算；其余业务数据每次照常序列化（它们本来就小且真变了）。
// 结果 JSON 结构不变（仍是 { v, db: {...} }），只是拼接方式从「一次性整库」
// 变成「小对象 + 已缓存的大数组」两段拼接，省掉重复序列化上千条流水。
let tracksJsonCache = null
let tracksJsonCount = -1

function serializeTracks() {
  const list = db.tracks || []
  // 条数未变即认为内容也未变：tracks 只在 trackIngest 里整体 append/截断，
  // 不做原地修改；条数相同 = 没有新增或截断，可安全复用。
  if (tracksJsonCache !== null && tracksJsonCount === list.length) return tracksJsonCache
  tracksJsonCache = JSON.stringify(list)
  tracksJsonCount = list.length
  return tracksJsonCache
}

function loadState() {
  if (typeof wx === 'undefined') return null
  try {
    const raw = wx.getStorageSync(STORAGE_KEY)
    const saved = raw ? JSON.parse(raw) : null
    if (saved && saved.v === STORAGE_VERSION && saved.db && Array.isArray(saved.db.elders)) {
      return saved.db
    }
  } catch (err) {
    // 缓存损坏则丢弃，重新种子
  }
  return null
}

function flushState() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (typeof wx === 'undefined') return
  try {
    // 先在内存里拼好：小对象一次 stringify，tracks 走缓存，避免整库重复序列化。
    // 用一个哨兵字符串占住 tracks 的位置，替换成已缓存的 tracks 序列化结果。
    // 注意：必须**保持 tracks 在 db 中的原始键序**，否则拼出的 JSON 与整库
    // JSON.stringify 不是逐字节一致（对象键序会影响输出，也影响缓存对比）。
    const tracks = db.tracks
    let text
    if (Array.isArray(tracks) && db.erasedAt === undefined) {
      const sentinel = '__WB_TRACKS_SENTINEL__'
      const shaped = {}
      Object.keys(db).forEach(function (key) {
        shaped[key] = key === 'tracks' ? sentinel : db[key]
      })
      const withSentinel = JSON.stringify({ v: STORAGE_VERSION, db: shaped })
      const quoted = '"' + sentinel + '"'
      // 哨兵必须只出现一次（即只占 tracks 那个位置）；否则说明数据里真的撞了这个串，
      // 此时退回整库序列化，宁可慢一点也不能拼出坏 JSON。
      if (withSentinel.indexOf(quoted) === withSentinel.lastIndexOf(quoted)) {
        text = withSentinel.replace(quoted, serializeTracks())
      } else {
        text = JSON.stringify({ v: STORAGE_VERSION, db: db })
      }
    } else {
      text = JSON.stringify({ v: STORAGE_VERSION, db: db })
    }
    wx.setStorageSync(STORAGE_KEY, text)
  } catch (err) {
    // 缓存失败不影响演示
  }
}

// 每次写操作都全量 JSON.stringify(db) 并同步落盘代价不小，而建档会连开药品 +
// 计划，写操作成串出现。这里合并 SAVE_DELAY 窗口内的连续写入，末尾统一落一次盘。
function saveState() {
  if (typeof wx === 'undefined') return
  // 已执行「删除我的全部数据」：删除结果不落盘（正式版由云端 24 小时内完成删除），
  // 重启小程序会重新载入虚构演示数据，演示环境不会被永久删空。
  if (db.erasedAt) return
  if (saveTimer) return
  saveTimer = setTimeout(flushState, SAVE_DELAY)
}

// 兜底：即便版本号命中，也补齐缺失的顶层集合，避免旧缓存直接抛 TypeError
function ensureShape(state) {
  const base = clone(seed)
  Object.keys(base).forEach(function (key) {
    if (state[key] === undefined || state[key] === null) state[key] = base[key]
  })
  if (typeof state.seq !== 'number') state.seq = 0
  return state
}

const db = ensureShape(loadState() || clone(seed))

// 额度：**按家庭分片**（与 cloud/handlers.js 同口径）。
// 鉴权关闭（本地/演示/两层口径对比）时 uid 为空 → 仍用原来的 db.quota，既有行为完全不变；
// 有家庭身份时每户一个槽位（以前是全局单例：A 家用完 B 家就发不出提醒）。
function quotaSlot(uid) {
  const key = String(uid || '')
  if (!key) return db.quota
  db.quotaByUser = db.quotaByUser || {}
  if (!db.quotaByUser[key]) {
    const total = config.REMINDER.QUOTA_TOTAL
    db.quotaByUser[key] = { remaining: total, total: total, resetAt: nextMidnight().getTime() }
  }
  return db.quotaByUser[key]
}

// 老人档案的归属身份（额度分片的键）
function ownerUidOfElder(elderId) {
  const e = findElder(elderId)
  return (e && e.ownerId) ? String(e.ownerId) : ''
}

// 一次请求该记到哪个家庭的额度上：优先档案归属，其次调用者身份
function quotaUidFor(data) {
  const elderId = data && data.elderId
  if (elderId) {
    const u = ownerUidOfElder(elderId)
    if (u) return u
  }
  return authz.userIdOf(data && data.__token) || ''
}

function ensureQuota(uid) {
  const quota = quotaSlot(uid)
  const resetAt = Number(quota.resetAt) || nextMidnight().getTime()
  if (Date.now() >= resetAt) {
    quota.remaining = quota.total
    quota.resetAt = nextMidnight().getTime()
  }
  return quota
}

function genId(prefix) {
  db.seq += 1
  return prefix + '-' + (1000 + db.seq)
}

// ---------- 查询辅助 ----------
// 按 id 查集合：六个查询原本结构完全一致、只差集合名，收敛为一个工厂。
// 注意每次都从 db[name] 现取——集合可能被整体重新赋值（如 medicineRemove），
// 若在闭包里捕获旧的数组引用就会查到已失效的数据。
// 按 id 比时必须转字符串（2026-11-04 修）：库里的业务 id 有字符串也有数字，
// 读接口归并（uniqueInventories）与扣减/回补、级联删除各写一套过滤，只要有一处用 === 就会分叉：
// 库存 medicineId 存成数字 1001、药品 id 是 '1001' 时，列表页按 String 归并能配上，
// 而扣减/回补/删药级联全查不到 → 老人点了「已吃」库存不动、删了药还留一条孤儿库存。
// 比较时必须两边都 String()，且**不能**用 x.id === id 之外的隐式转换（== 会被 lint 拦）。
function makeFinder(name) {
  return function (id) {
    if (id === undefined || id === null || id === '') return null
    const list = db[name] || []
    const key = String(id)
    for (let i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].id) === key) return list[i]
    }
    return null
  }
}

const findElder = makeFinder('elders')
const findMedicine = makeFinder('medicines')
const findPlan = makeFinder('plans')
const findInventory = makeFinder('inventories')
const findVisit = makeFinder('visits')
const findNotify = makeFinder('notifies')

// ---------- 数据归属校验（写接口专用）----------
// 每个写接口在动手前先问三件事，顺序不能乱：
//   ① 是否已登录（与这条数据存不存在**无关**）
//   ② 这条数据在库里吗（不在就放过，由各接口原有的 not-found 文案负责）
//   ③ 数据归属与操作者是否同一人
//
// 为什么 ① 必须排在 ② 之前：若先查记录再校验 token，未登录的人探到一个
// 不存在的 id 会收到「未找到该库存记录」、探到真实存在的 id 才会收到鉴权错误——
// 这等于用报错把「哪些 id 真实存在」泄露出去。登录校验前置就没有这个side channel。
//
// 另外两个刻意设计：
//   - 本地（dev/local）authz.enforce() 为 false，整体短路，开发体验零变化。
//   - 有 owner 但对不上才拒绝（fail-closed）：宁可挡住，不猜归属。
function assertLoggedIn(data) {
  if (!authz.enforce()) return
  if (authz.userIdOf(data && data.__token)) return
  const err = new Error(authz.textOf('no-token'))
  err.code = 403
  throw err
}

function assertElderWrite(data, elderId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  if (!elderId) return
  const elder = findElder(elderId)
  if (!elder) return
  // 日常写：owner 与被邀请的家庭成员都能写（协作录药）
  authz.assertFamilyAccess(data && data.__token, elder)
}

// 破坏性写（删档案/一键清空）：仅建档本人
function assertElderOwnerOnly(data, elderId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  if (!elderId) return
  const elder = findElder(elderId)
  if (!elder) return
  authz.assertOwnership(data && data.__token, elder.ownerId)
}

// 按业务 id 反查归属再校验（写接口多数是「拿 medicineId/planId 进来」而非直接拿 elderId）
// 家庭级校验（2026-11-03，与 cloud 的 assertMedicineWrite 同口径）：
// 药属于「家」而不属于某位家人，可能连 elderId 都没有，不能再拿 med.elderId 当唯一依据。
function assertMedicineWrite(data, medicineId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const med = findMedicine(medicineId)
  if (!med) return
  const fam = ownedFamilies(data || {})
  const owner = medicineOwnerId(med)
  const owners = (fam.ownerIds || []).map(String)
  const ok = (owner && owners.indexOf(owner) > -1) || inMyFamily(med, fam)
  if (!ok) {
    const err = new Error('只能操作自己家人的数据')
    err.code = 403
    throw err
  }
}

function assertPlanWrite(data, planId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const plan = findPlan(planId)
  if (plan) assertElderWrite(data, plan.elderId)
}

// 家庭级校验（2026-11-03）：库存跟着药走，可能没有 elderId
function assertInventoryWrite(data, invId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const inv = findInventory(invId)
  if (!inv) return
  const fam = ownedFamilies(data || {})
  const med = inv.medicineId ? findMedicine(inv.medicineId) : null
  const owner = inv.ownerId ? String(inv.ownerId) : medicineOwnerId(med)
  const owners = (fam.ownerIds || []).map(String)
  const ok = (owner && owners.indexOf(owner) > -1) || inMyFamily(inv, fam)
  if (!ok) {
    const err = new Error('只能操作自己家人的数据')
    err.code = 403
    throw err
  }
}

function assertVisitWrite(data, visitId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const visit = findVisit(visitId)
  if (visit) assertElderWrite(data, visit.elderId)
}

function assertNotifyWrite(data, notifyId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const n = findNotify(notifyId)
  if (n) assertElderWrite(data, n.elderId)
}

// ---------- 读接口的归属校验（与写校验同规则、同顺序）----------
// 为什么读也要校验：**写被拦住、读没拦住等于白拦** —— 知道 elderId 就能读到别家的用药、
// 服药记录、库存、复诊与健康字段，而这些恰恰是「上云」要保护的东西。
// 记录不存在时放行：交给 handler 按原口径处理（列表 → 空列表、详情 → 未找到），
// 与写校验的既有取舍保持一致，也不让「档案刚被删」变成前端的一次报错。
function assertElderRead(data, elderId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  if (!elderId) return
  const elder = findElder(elderId)
  if (!elder) return
  // 家庭访问：owner 或其成员都放行（老人端/子女端是两个微信号，必须互通）
  authz.assertFamilyAccess(data && data.__token, elder)
}

// 当前登录者名下的档案 id 集合。返回 null = 不做过滤（鉴权关闭的本地开发形态）。
// 给「入参里可以没有 elderId」的读接口用（不限老人的通知列表、审计留痕）：
// 只做「有 elderId 才查归属」是不够的 —— 留空入参即可绕过，必须按名下档案收敛结果。
// 口径 = **能访问**的档案：owner 的 + 被邀请进 members 的（家庭共享）。
function ownedElderIds(data) {
  if (!authz.enforce()) return null
  const uid = authz.userIdOf(data && data.__token)
  return db.elders
    .filter(function (e) {
      if (e.ownerId && String(e.ownerId) === String(uid)) return true
      return Array.isArray(e.members) && e.members.map(String).indexOf(String(uid)) > -1
    })
    .map(function (e) { return e.id })
}

// 「不限老人」的入参（如通知设置）取当前登录者**名下**的第一份档案。
// 以前直接取 db.elders[0]，等于把别人家的档案当成自己的默认档（跨家庭串味）。
function firstOwnedElderId(data) {
  if (!authz.enforce()) return db.elders.length ? db.elders[0].id : ''
  const hit = ownedElderIds(data)
  return hit && hit.length ? hit[0] : ''
}

// 从「实体」反查它归属的老人（审计留痕按 entity/entityId 查询时用）。
// 认不出来的一律返回 '' —— 调用方按 fail-closed 处理，绝不猜归属。
function elderIdOfEntity(entity, entityId) {
  if (!entityId) return ''
  // 档案已不存在（含「已被删除」）→ 返回 ''，调用方按 fail-closed 返回空，
  // 免得「知道一个已删档案的 id」就能读到它留下的改前/改后值
  if (entity === 'elder') return findElder(entityId) ? String(entityId) : ''
  const finders = {
    medicine: findMedicine, plan: findPlan, inventory: findInventory,
    visit: findVisit, notify: findNotify
  }
  if (entity === 'record') {
    const rec = (db.records || []).filter(function (r) { return r.id === entityId })[0]
    return (rec && rec.elderId) || ''
  }
  const f = finders[entity]
  if (!f) return ''
  const row = f(entityId)
  return (row && row.elderId) || ''
}

// 名下档案 + 其全部从属实体的 id 集合（审计留痕在「不带 entityId」时按它收敛）。
function ownedEntityIds(elderIds) {
  const set = elderIds.slice()
  const colls = [db.medicines, db.plans, db.records, db.inventories, db.visits, db.notifies]
  colls.forEach(function (list) {
    (list || []).forEach(function (row) {
      if (row.elderId && elderIds.indexOf(row.elderId) > -1) set.push(row.id)
    })
  })
  return set
}

// 运营报表（/api/metrics/*）的准入：平台级数据（跨家庭聚合），不属于任何单个家庭。
// 多家庭上线前必须收口；名单来自 _secrets.adminUserIds / env ADMIN_USER_IDS，
// **没配 = 谁都读不到**（fail-closed）。鉴权关闭的本地/测试形态放行（口径对比要用）。
function assertAdmin(data) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const admins = (config.SESSION && config.SESSION.ADMIN_USER_IDS) || []
  const uid = authz.userIdOf(data && data.__token)
  if (!uid || admins.indexOf(uid) < 0) {
    const err = new Error('该报表只对管理员开放')
    err.code = 403
    throw err
  }
}

function findRecordByKey(key) {
  for (let i = 0; i < db.records.length; i++) {
    if (db.records[i].idempotencyKey === key) return db.records[i]
  }
  return null
}

/* ============================================================
 * scheduledAt / slot 的解析与归一化（唯一口径，见 docs/工程/工程基线.md §4）
 *
 * 为什么要有这一段：曾经在 recordConfirm 里手写固定偏移
 *   date = scheduledAt.slice(0, 10)   slot = scheduledAt.slice(11, 16)
 * 而客户端在 date 缺失时会拼出 "undefined 08:00"（前缀只有 9 个字符），
 * 固定偏移于是整体错一位，08:00 被切成 "8:00"；匹配又是严格相等（r.slot === slot），
 * 这条记录就永远匹配不上 —— 可接口仍然返回 status=taken，页面于是显示「已记下了！」：
 * 用户看到的是「提示成功、但那一顿还是待吃/漏服」的假成功。
 *
 * 现在统一走这里，并且**值域与归属都当硬校验**（round 2）：
 *   ① 切分必须正好两段（尾随垃圾不许静默忽略）；
 *   ② 日期必须是真实存在的日历日（Date 反解校验，'2026-02-31' 拒）；
 *   ③ 时段形状 `^\d{1,2}:\d{2}$` + 值域 `^([01]\d|2[0-3]):([0-5]\d)$`（'25:00'/'08:60'/'99:99' 拒）；
 *   ④ 归一化只补前导零、不改值域（合法性一律由 validTimeSlot 判，见下）；
 *   ⑤ 写库的 slot 必须属于该计划的 times（不属于 → 拒绝，绝不落库、不扣库存、不回补额度）；
 *   ⑥ 非法输入抛可读错误（server 侧裹成 code:1 文案），绝不写出一条永远匹配不上的记录。
 *
 * 值域口径复用计划写入侧那一个 `validTimeSlot`（见文件下方「计划 times 归一化」段）：
 * 时间点合法性的唯一实现只有一份，避免两处正则日后各自漂移。
 * ============================================================ */
const SCHEDULED_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const SCHEDULED_SLOT_RE = /^\d{1,2}:\d{2}$/

// 把时段"补前导零"成 HH:mm：'8:00' → '08:00'，'7:05' → '07:05'。
// 注意两点（F-T10-4 的口径澄清）：
//   · 只补前导零，不做值域改写——越界值（'25:00'/'08:60'）与形状坏的值（'7:5'/'8:0'）
//     **原样返回**，绝不"顺手改写成合法值"（那会把一条写坏的记录悄悄变成另一顿药）；
//     也就是说 normalizeSlot 的结果**不保证合法**，是否合法一律用 validTimeSlot 判
//     （parseScheduledAt 把关写库侧，recordMatches 把关匹配侧）。
//   · 历史注释曾写 "'7:5' → '07:05'"，与实现不符：'7:5' 的分钟不是两位，形状就不合法，原样返回。
function normalizeSlot(input) {
  const text = String(input === undefined || input === null ? '' : input).trim()
  if (!SCHEDULED_SLOT_RE.test(text)) return text
  const parts = text.split(':')
  const hour = Number(parts[0])
  const minute = Number(parts[1])
  if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) return text
  return u.pad(hour) + ':' + u.pad(minute)
}

// 日期必须是真实存在的日历日：'2026-02-31' / '2026-13-01' / '2025-02-29' 都不合法。
// 用 Date 反解（本地时间构造）比对年月日，避免「2 月 31 日被进位成 3 月 3 日」蒙混过关。
function validCalendarDate(input) {
  const m = String(input === undefined || input === null ? '' : input).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const round = new Date(year, month - 1, day)
  return round.getFullYear() === year && round.getMonth() === month - 1 && round.getDate() === day
}

// 查询参数里的「哪一天」（t21 根因 B）：
// 缺失 / 空串 / 字面量 'undefined' / 'null' / 非真实日历日 → 一律按**今天**。
// 以前 planToday 写的是 `data.date || dateStr(new Date())`：字面量 'undefined' 是真值，
// 于是服务端把 'undefined' 当成一天去查（所有顿次都查不到记录 → 全显示「待吃」），
// 还把 data.date='undefined' 原样回显给页面，最终让老人端 confirm 被 submitGuard 拦下。
function queryDate(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim()
  if (!raw || raw === 'undefined' || raw === 'null') return dateStr(new Date())
  return validCalendarDate(raw) ? raw : dateStr(new Date())
}

// 同上，但「没给日期」与「给了个不能用的日期」都返回 ''（= 不过滤）。
// 用于 record/list 这类「按天过滤是可选功能」的查询：非法日期不该被当成过滤条件
// （以前 'undefined' 会把该老人的记录全部过滤掉，列表直接变空）。
function queryDateOrEmpty(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim()
  if (!raw || raw === 'undefined' || raw === 'null') return ''
  return validCalendarDate(raw) ? raw : ''
}

// 从一条记录里取「可用的日期」：历史坏记录（scheduledAt="undefined  8:00"）取不到日期，
// 返回 '' —— 归属判断交给 recordStampDate（见下），这是历史坏记录能自愈的关键。
function recordDateOf(record) {
  const text = String((record && record.scheduledAt) || '').trim()
  const first = text.split(/\s+/)[0] || ''
  return SCHEDULED_DATE_RE.test(first) ? first : ''
}

// 无日期坏记录的「归属日」：用记录自己的时间戳反推（takenAt → confirmedAt → createdAt 取第一个可用值）。
// round 2 R5 修的跨天副作用：以前这种记录对**任何一天**都算数，于是前一天的坏记录会把今天
// 也标成「已吃」、还会把今天的漏服派生（deriveMissed）永久挡掉。
// 现在只有时间戳落在查询的那一天才认账；**时间戳全部不可用（缺失/0/非法）时一律不认账**
// —— 来历不明的记录不能冒充任何一天的服药证据（captain 裁定，见基线 §4）。
function recordStampDate(record) {
  const stamps = [record && record.takenAt, record && record.confirmedAt, record && record.createdAt]
  for (let i = 0; i < stamps.length; i += 1) {
    const ms = Number(stamps[i])
    if (Number.isFinite(ms) && ms > 0) return dateStr(new Date(ms))
  }
  return ''
}

// 这条记录归属于哪一天 = 能解析的日期，否则用它自己的时间戳反推（'' = 时间戳不可用 → 不归任何一天）
function recordDayOf(record) {
  return recordDateOf(record) || recordStampDate(record)
}

// 严格解析（写库用）：非法输入抛可读错误，绝不落库
function parseScheduledAt(input) {
  const text = String(input === undefined || input === null ? '' : input).trim()
  if (!text) throw new Error('缺少用药时间：请退出重进页面后再点一次')
  const parts = text.split(/\s+/)
  // 多于两段 = 尾随垃圾（'2026-10-08 08:00 x'）：以前被静默忽略、还按合法值落库 → 必须拒。
  // 只有一段（'2026-10-08'）= 缺时段，走下面的时段校验，报文是「用药时间点不合法」。
  if (parts.length > 2) {
    throw new Error('用药时间格式不对（' + text + '）：请退出重进页面后再点一次')
  }
  const date = String(parts[0] || '')
  const slotRaw = String(parts[1] || '')
  if (!SCHEDULED_DATE_RE.test(date) || !validCalendarDate(date)) {
    throw new Error('用药日期不合法（' + text + '）：请退出重进页面后再点一次')
  }
  // 时段：形状（normalizeSlot 只补前导零）与值域（validTimeSlot 硬校验）两道都要过
  const slot = normalizeSlot(slotRaw)
  if (!validTimeSlot(slot)) {
    throw new Error('用药时间点不合法（' + text + '）：请退出重进页面后再点一次')
  }
  return { date: date, slot: slot }
}

// 纯函数：这条记录算不算「某天的某一顿」（便于回归断言，t9 B / round 2 R5）。
// 规则（四步，见基线 §4）：
//   ① 目标时段必须合法（validTimeSlot）——'25:00' 这类越界时段不参与匹配；
//   ② slot 归一化（补前导零）后比较：'8:00' 与 '08:00' 是同一顿（历史坏记录靠这条自愈）；
//   ③ 日期能解析出来 → 必须同一天；
//   ④ 解析不出来 → 用它自己的时间戳归日，只有落在查询那天才认账；时间戳不可用 → **不认账**
//      （绝不允许「来历不明的记录冒充某一天的服药证据」）。
function recordMatches(record, date, slot) {
  if (!record) return false
  const want = normalizeSlot(slot)
  if (!validTimeSlot(want)) return false
  const got = normalizeSlot(record.slot)
  if (!validTimeSlot(got) || got !== want) return false
  const parsed = recordDateOf(record)
  if (parsed) return parsed === date
  const stamped = recordStampDate(record)
  return !!stamped && stamped === date
}

function findRecord(planId, date, slot) {
  let hit = null
  for (let i = 0; i < db.records.length; i += 1) {
    const r = db.records[i]
    if (!r || r.planId !== planId) continue
    if (!recordMatches(r, date, slot)) continue
    if (!hit || (r.createdAt || 0) >= (hit.createdAt || 0)) hit = r
  }
  return hit
}

// ---------- 兼容域：auth / user（既有框架页依赖，保留不动） ----------
// 登录：签发带身份的 token（无状态，形如 mock-token.<userId>）。
// 之前返回的是 'mock-token-<时间戳>'，拿不到用户身份，导致写接口无法校验数据归属
// （任何人只要知道 inventoryId 就能改别人家的库存）。
// 真机上云后把 userId 换成 code2session 拿到的 openid 即可，鉴权框架不用动。
// 登录：签发带身份的 token（服务端签名形态，见 authz.issueToken）。
// 身份规则与云端 authLogin 对齐：
//   · 带 deviceKey（客户端首次启动生成并持久化）→ 设备身份，token 过期后重登仍是同一个人；
//   · 不带 → 匿名随机 id（本地 mock 形态的默认）。
// 本地**不**调 code2session：mock 形态刻意离线，测试不能依赖外网。
function authLogin(data) {
  data = data || {}
  const deviceKey = String(data.deviceKey || '').trim()
  const userId = deviceKey
    ? authz.idFromExternal('dv', deviceKey)
    : 'u' + String(Math.random()).slice(2, 10) + String(Date.now()).slice(-4)
  return {
    token: authz.issueToken(userId),
    userInfo: {
      nickName: '体验用户',
      avatarUrl: '',
      gender: 0
    },
    identity: deviceKey ? 'device' : 'anonymous'
  }
}

function authLogout() {
  return { success: true }
}

// 用户资料按 userId 持久化（早前是**假的**：只 return 一个合并对象、哪儿都不存，
// 于是「更新头像昵称」永远是演示数据，改完刷新就没了）。
// 存 db.profiles（mock 内存）/ _profiles 集合（云端，_id = userId）。
function userProfile(data) {
  data = data || {}
  const uid = authz.userIdOf(data.__token) || ''
  const rec = uid && db.profiles ? db.profiles[uid] : null
  return {
    nickName: (rec && rec.nickName) || '微信用户',
    avatarUrl: (rec && rec.avatarUrl) || '',
    mobile: (rec && rec.mobile) || '',
    level: (rec && rec.level) || 'VIP 1',
    registeredAt: (rec && rec.registeredAt) || Date.now(),
    hasCustom: !!rec
  }
}

function userProfileUpdate(data) {
  data = data || {}
  const uid = authz.userIdOf(data.__token) || ''
  if (!uid) throw new Error('请先登录后再修改资料')
  const nickName = String(data.nickName || '').trim()
  if (nickName.length > 20) throw new Error('昵称最多 20 个字')
  db.profiles = db.profiles || {}
  const prev = db.profiles[uid] || {}
  db.profiles[uid] = {
    nickName: nickName || prev.nickName || '微信用户',
    avatarUrl: data.avatarUrl !== undefined ? String(data.avatarUrl || '') : (prev.avatarUrl || ''),
    mobile: data.mobile !== undefined ? String(data.mobile || '') : (prev.mobile || ''),
    level: prev.level || 'VIP 1',
    registeredAt: prev.registeredAt || Date.now(),
    updatedAt: Date.now()
  }
  return db.profiles[uid]
}

// ---------- 家庭配对（老人端 ↔ 子女端互通）----------
// 问题：老人端与子女端是**两个微信号**（两个 openid → 两个 userId）。若不配对，
// 老人登录自己的微信后看不到家人在子女端建的档案——而「老人看今日用药」正是核心场景。
//
// 机制：子女端生成 6 位一次性配对码（10 分钟有效）→ 老人端输入 → 老人的 userId
// 记入该档案的 members。此后该档案对双方都可读可写（日常操作）。
// 破坏性操作（删档案/一键清空）仍只认 owner，见 assertElderOwnerOnly。
const PAIR_TTL_MS = 10 * 60 * 1000

function pairCreate(data) {
  data = data || {}
  if (!data.elderId) throw new Error('缺少档案信息')
  const elder = findElder(data.elderId)
  if (!elder) throw new Error('未找到该老人档案')
  // 只有建档本人能邀请：否则任何拿到 elderId 的人都能把自己塞进别人家里
  assertElderOwnerOnly(data, data.elderId)
  db.pairings = db.pairings || []
  const nowMs = Date.now()
  // 重新生成即作废旧码（2026-10-26）：否则用户以为"再生成一个更安全"，
  // 其实之前泄露出去的那个还能用到过期。
  db.pairings = db.pairings.filter(function (p) {
    return p.elderId !== elder.id || Number(p.expiresAt) <= nowMs
  })
  // 6 位码只有 90 万个可能，必须查重：撞码会让家人被加进**别人家**
  let code = ''
  for (let i = 0; i < 20; i += 1) {
    const candidate = String(Math.floor(100000 + Math.random() * 900000))
    const taken = db.pairings.some(function (p) {
      return p.code === candidate && Number(p.expiresAt) > nowMs
    })
    if (!taken) { code = candidate; break }
  }
  if (!code) throw new Error('暂时生成不出号码，请稍后再试')
  db.pairings.push({
    code: code,
    elderId: elder.id,
    ownerId: elder.ownerId,
    createdAt: nowMs,
    expiresAt: nowMs + PAIR_TTL_MS
  })
  return {
    code: code,
    elderName: elder.name,
    expiresIn: PAIR_TTL_MS / 1000,
    tip: '把这个号码告诉家人，在「我的 → 加入家庭」里输入'
  }
}

function pairJoin(data) {
  data = data || {}
  const code = String(data.code || '').trim()
  if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位数字配对码')
  // 登录校验放在最前（2026-11-03 与 cloud 同序）：未登录时直接说"请先登录"，
  // 不拿数据库查询结果说话 —— 否则未登录者也能用报错差异探测某个码是否存在。
  const uid = authz.userIdOf(data && data.__token)
  if (!uid) throw new Error('请先登录后再输入配对码')
  db.pairings = db.pairings || []
  const now = Date.now()
  // 同码可能有多条历史记录（过期未清理 / 早期数据）：优先用**未过期的最新一条**，
  // 否则会拿一条老记录误报"已过期"，而其实新码是好的（2026-10-26）
  const sameCode = []
  db.pairings.forEach(function (p) { if (p.code === code) sameCode.push(p) })
  if (!sameCode.length) throw new Error('配对码不对，请让家人重新生成一个')
  const alive = sameCode.filter(function (p) { return Number(p.expiresAt) >= now })
  const rec = (alive.length ? alive : sameCode).sort(function (a, b) {
    return Number(b.createdAt) - Number(a.createdAt)
  })[0]
  const idx = db.pairings.indexOf(rec)
  // 配对码一次性：先消耗再校验（与 cloud 同序）—— 过期/档案已删的尝试同样把码烧掉，
  // 防止同一个码被反复试探（云端注释：先删再用）。
  db.pairings.splice(idx, 1)
  if (Number(rec.expiresAt) < now) {
    throw new Error('配对码已过期（10 分钟内有效），请让家人重新生成')
  }
  const elder = findElder(rec.elderId)
  if (!elder) {
    throw new Error('这份档案已经不在了，请让家人重新建档')
  }
  if (String(uid) === String(elder.ownerId)) {
    return { elder: clone(elder), joined: false, alreadyOwner: true }
  }
  elder.members = Array.isArray(elder.members) ? elder.members.slice() : []
  if (elder.members.indexOf(uid) < 0) elder.members.push(uid)
  elder.updatedAt = now
  elder.updatedBy = data.operatorName || '家人'
  return { elder: clone(elder), joined: true }
}

// ---------- 业务域：elder 老人档案 ----------
// POST /api/elder 子女代建档案（提交即建档，一并记录知情同意）
// 入参: { name, gender, birthYear, city, relation, mobile, allergy[], disease[], note,
//         doctorAdvice, adviceTags[], dietTaboo[], dietTabooNote }
// 返回: { elder, consentId }
//
// 注意：这里必须逐字段显式登记。新增档案字段若忘了加进本清单，结果是
// 「前端填了 → 提交成功 → 库里没有 → 档案页显示未填写」，全程无报错，极难排查。
// 改字段时请同步下方 elderUpdate 的 fields 白名单。

// 图片大小兜底（2026-10-26）：客户端虽有自动降质（utils/photoSize.js），
// 服务端仍要拦一道 —— elders 是**单条文档**，云数据库单文档上限 1MB，
// 四张大图直接把建档打挂，而客户端只会看到一句"网络异常"（根因被吞掉）。
// 阈值放宽到 300KB 字符（客户端目标 150KB），只拦真正异常的。
// 服务端兜底上限（客户端目标 600KB）：放宽是因为图片已改存独立文档，
// 不再受 elders 单文档 1MB 限制；800KB 字符 ≈ 600KB 图片，已足够清晰。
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

function elderCreate(data) {
  data = data || {}
  assertPhotoSizes(data)
  if (!data.name) throw new Error('请先填写老人称谓')
  const now = Date.now()
  const elder = {
    id: genId('elder'),
    // 数据归属：建档人即 owner。后续所有写接口都用 authz.assertOwnership 校验
    // 「操作者 == owner」，没有 owner 的存量数据在云端会被 fail-closed 拒绝。
    ownerId: authz.userIdOf(data.__token),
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
    // 凭证图（base64，可为空）：医嘱/病史各一张。为什么要图——
    // 文字是家属转述的，图是医生写的原文，家属复诊时拿得出来，可信度完全不同。
    // 与 photo 同样**不进审计日志**（只记「图片已更换」）。
    evidencePhotos: data.evidencePhotos || { advice: '', disease: '', allergy: '' },
    // 紧急联系人（老人端"打给家人"用；mobile 是老人本人的号，不能混用）
    contacts: normalizeContacts(data.contacts),
    createdAt: now,
    updatedAt: now
  }
  // 图片搬去 photos 集合，elders 只留引用（见 savePhoto 上的说明）
  const refs0 = splitElderPhotos(elder.id, elder.photo, elder.evidencePhotos)
  elder.photoRef = refs0.photoRef
  elder.evidenceRefs = refs0.evidenceRefs
  elder.photo = ''
  elder.evidencePhotos = { advice: '', disease: '', allergy: '' }
  db.elders.push(elder)
  // 与 cloud 同口径（2026-11-03）：「暂不填」会显式传 `scope: []` = 不登记同意行；
  // 只有完全没传 scope（老版本/其他调用方）才用默认三条兜底。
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
      version: policyVersion(),
      at: now,
      agreedAt: dateTimeStr(new Date(now)),
      evidence: '建档提交时一并登记健康信息单独同意'
    }
    db.consents.push(consent)
    consentId = consent.id
  }
  db.settings[elder.id] = {
    keyMedInstant: true,
    keyMedDailyLimit: (config.REMINDER && config.REMINDER.KEY_MED_DAILY_LIMIT) || 3
  }
  saveState()
  return { elder: clone(hydrateElderPhotos(elder)), consentId: consentId }
}

// GET /api/elder/:id 档案详情 → elder 对象（归属：只读得了自家档案）
function elderGet(data, params) {
  assertElderRead(data, params.id)
  const elder = findElder(params.id)
  if (!elder) throw new Error('未找到该老人档案')
  return clone(hydrateElderPhotos(elder))
}

// GET /api/elder/list → { list, total }
// 归属过滤：此前直接回全库档案，多个家庭共用同一环境时「A 登录就能看到 B 家老人」。
// 写接口早有 assertElderWrite、单个档案读也要 token，唯独这个列表接口漏了。
// 规则与写接口同源，且顺序一致：先查是否登录（未登录 403，不是「回空列表」——
// 空列表意味着仍先读了全库再过滤）→ 再只回自己名下的档案。
// 无 ownerId 的存量数据 fail-closed 不返回：宁可让主人走「认领」，也不猜归属。
function elderList(data) {
  assertLoggedIn(data)
  let list = db.elders.slice()
  if (authz.enforce()) {
    // 家庭共享：owner 的 + 被邀请进 members 的都要列（老人端要看到子女端建的档）
    const ids = ownedElderIds(data) || []
    list = list.filter(function (e) { return ids.indexOf(e.id) > -1 })
  }
  list.sort(function (a, b) {
    return b.createdAt - a.createdAt
  })
  // erased：本次会话内刚执行过一键删除，页面据此把空状态文案换成「档案已被家人删除」。
  // 归属收敛形态按身份记录（erasedBy），免得别人家删过也影响自己；本地/测试形态仍看全局 erasedAt。
  const erased = authz.enforce()
    ? !!(db.erasedBy && db.erasedBy[authz.userIdOf(data && data.__token)])
    : !!db.erasedAt
  // 列表瘦身（2026-10-26，与云端同口径）：列表只用来渲染卡片 / 挑当前家人，
  // 但文档里塞着 4 张 base64（档案照 + 医嘱/病史/过敏凭证）。
  // 单张上限 1.5MB 字符，4 张就是 6MB，而首页每 15 秒轮询一次 ——
  // 真机上这是实打实的流量与卡顿。详情页走 api.elder.get（本来就带全量）。
  return { list: clone(list).map(slimElderForList), total: list.length, erased: erased }
}

// 列表用的瘦身：剥掉大字段（图片 base64），其余字段一个不动。
// 只有 elderList 用；elderGet 仍然返回完整对象。
// ===== 图片独立集合（2026-10-28）=====
// 为什么必须这么做：elders 是**单条文档**（云库单文档上限 1MB），
// 档案照 + 3 张凭证图一起写进去必然超限；以前靠"压到 150KB"换来能上传，
// 代价是单据看不清 —— 而用户明确要求「一定要保证可读性」。
// 现在每张图单独一条 photos 文档，elders 只存引用：
//   · 单文档限制不再适用，单图上限可以放宽到 600KB（可读）；
//   · 云函数事件体 4×600KB=2.4MB < 5MB，仍能上传。
// 兼容旧数据：老记录里 photo 直接是 base64，读取时原样返回（没有 ref 就不查表）。
function savePhoto(elderId, base64) {
  if (!base64) return ''
  db.photos = db.photos || []
  const id = genId('ph')
  db.photos.push({ id: id, elderId: elderId, data: String(base64), createdAt: Date.now() })
  return id
}

function loadPhoto(refId) {
  if (!refId) return ''
  const row = (db.photos || []).filter(function (p) { return p.id === refId })[0]
  return row ? row.data : ''
}

// 写入前：把 base64 换成引用（elders 文档里不再留图）
function splitElderPhotos(elderId, photo, evidencePhotos) {
  const ev = evidencePhotos || {}
  return {
    photoRef: savePhoto(elderId, photo),
    evidenceRefs: {
      advice: savePhoto(elderId, ev.advice),
      disease: savePhoto(elderId, ev.disease),
      allergy: savePhoto(elderId, ev.allergy)
    }
  }
}

// 读取时：引用换回 base64
function hydrateElderPhotos(elder) {
  if (!elder) return elder
  const out = Object.assign({}, elder)
  if (out.photoRef) out.photo = loadPhoto(out.photoRef)
  if (out.evidenceRefs) {
    out.evidencePhotos = {
      advice: loadPhoto(out.evidenceRefs.advice),
      disease: loadPhoto(out.evidenceRefs.disease),
      allergy: loadPhoto(out.evidenceRefs.allergy)
    }
  }
  delete out.photoRef
  delete out.evidenceRefs
  return out
}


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

function slimElderForList(elder) {
  if (!elder) return elder
  const out = Object.assign({}, elder)
  delete out.photo
  delete out.evidencePhotos
  delete out.photoRef
  delete out.evidenceRefs
  return out
}

// DELETE /api/elder/:id 删除档案 → { success, removed }
// 级联删除该老人的全部从属数据（用户反馈 1：无法删除家人档案）。
// 保留 consent 流水与审计留痕（用于自证「按用户要求删过」），不保留任何健康内容。
function elderRemove(data, params) {
  const id = params.id
  assertLoggedIn(data)
  const elder = findElder(id)
  if (!elder) throw new Error('未找到该老人档案')
  // 删档案是破坏性操作：仅建档本人可做（2026-11-03 与 cloud 对齐）。
  // 旧写法 assertElderWrite 连家庭成员也放行 —— 成员在协作录药时误触删除，
  // 整个档案连带药品/计划/记录一起没了，这是与云端不一致的越权面。
  assertElderOwnerOnly(data, elder.id)
  const removed = {
    elder: 1,
    medicines: 0,
    plans: 0,
    records: 0,
    inventories: 0,
    visits: 0,
    notifies: 0
  }
  // 药箱是家庭级的（2026-11-03，与 cloud 同口径）：先记下他要吃的药，
  // 等计划删完后，把"已经没人吃"的药连同库存一起清掉；共享药（别人还在吃）保留。
  const mineMedIds = (db.plans || [])
    .filter(function (p) { return p.elderId === id })
    .map(function (p) { return String(p.medicineId || '') })
    .filter(Boolean)
  db.plans = (db.plans || []).filter(function (p) {
    if (p.elderId !== id) return true
    removed.plans += 1
    return false
  })
  db.records = (db.records || []).filter(function (r) {
    if (r.elderId !== id) return true
    removed.records += 1
    return false
  })
  // 收尾：没有任何家人再吃的药 → 连药带库存一起删（老数据 elderId === id 也算它的）
  const orphanMeds = []
  mineMedIds.forEach(function (mid) {
    if (orphanMeds.indexOf(mid) > -1) return
    const left = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === String(mid) })
    if (!left.length) orphanMeds.push(mid)
  })
  ;(db.medicines || []).forEach(function (m) {
    if (!m || !m.id || m.elderId !== id || orphanMeds.indexOf(m.id) > -1) return
    // 老字段会残留：药最初只给甲，后来又把乙勾上，elderId 仍是甲。
    // 这时删甲不能删药 —— 先确认真的没人吃了（2026-11-03 修数据丢失）。
    const left = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === String(m.id) })
    if (!left.length) orphanMeds.push(m.id)
  })
  // 从所有药的分配名单里摘掉他；摘完没人吃又没计划的，连药带库存一起清
  ;(db.medicines || []).forEach(function (m) {
    if (!m || !Array.isArray(m.elderIds) || m.elderIds.map(String).indexOf(String(id)) === -1) return
    const next = m.elderIds.map(String).filter(function (x) { return x !== String(id) })
    m.elderIds = next
    if (String(m.elderId || '') === String(id)) m.elderId = next.length === 1 ? next[0] : ''
    if (!next.length) {
      const left = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === String(m.id) })
      if (!left.length && orphanMeds.indexOf(m.id) === -1) orphanMeds.push(m.id)
    }
  })
  db.medicines = (db.medicines || []).filter(function (m) {
    if (orphanMeds.indexOf(m.id) === -1) return true
    removed.medicines += 1
    return false
  })
  db.inventories = (db.inventories || []).filter(function (i) {
    // String 口径（2026-11-04）：数字型 medicineId 的旧库存也要跟着药一起清，
    // 否则删完档案还剩一条"药品已删除"的余量，用户既看不懂也删不掉。
    if (orphanMeds.map(String).indexOf(String(i.medicineId || '')) === -1) return true
    removed.inventories += 1
    return false
  })
  db.visits = (db.visits || []).filter(function (v) {
    if (v.elderId !== id) return true
    removed.visits += 1
    return false
  })
  db.notifies = (db.notifies || []).filter(function (n) {
    if (n.elderId !== id) return true
    removed.notifies += 1
    return false
  })
  // 推送队列一并清（2026-10-26，与云端同口径）：否则删档后仍会收到到点提醒。
  // 本地形态不产推送任务，所以计数恒为 0 —— 但字段要与云端一致（两层口径比对会逐字段核）。
  removed.pushTasks = 0
  db.pushTasks = (db.pushTasks || []).filter(function (t) {
    if (t.elderId !== id) return true
    removed.pushTasks += 1
    return false
  })
  // 图片也属于这份档案的数据（2026-10-28 起每张图一条 photos 文档）。
  // 键顺序与云端保持一致：两层对拍是逐字段按序比的。
  removed.photos = 0
  db.photos = (db.photos || []).filter(function (p) {
    if (p.elderId !== id) return true
    removed.photos += 1
    return false
  })
  db.elders = db.elders.filter(function (e) {
    return e.id !== id
  })
  if (db.settings) delete db.settings[id]
  pushAudit('elder', id, data && data.operatorName, [{ field: 'deleted', from: elder.name || id, to: '（档案已删除）' }])
  saveState()
  return { success: true, removed: removed }
}

// PUT /api/elder/:id 更新档案 → elder 对象
function elderUpdate(data, params) {
  assertPhotoSizes(data || {})
  data = data || {}
  assertLoggedIn(data)
  const elder = findElder(params.id)
  if (!elder) throw new Error('未找到该老人档案')
  assertElderWrite(data, elder.id)
  // 白名单：不在表内的字段会被静默丢弃（与 elderCreate 的字段清单保持一致）
  if (data.city !== undefined && !String(data.city).trim()) throw new Error('请填写所在城市')
  if (data.relation !== undefined && !String(data.relation).trim()) throw new Error('请选择与老人的关系（称谓）')
  if (data.birthYear !== undefined && !String(data.birthYear).trim()) throw new Error('请选择出生年份')
  const changes = []
  const fields = [
    'name', 'gender', 'birthYear', 'city', 'relation', 'mobile',
    'note', 'doctorAdvice', 'dietTabooNote'
  ]
  // photo 单独处理：base64 可能上百 KB，绝不能整段进 changes（审计里会存）；
  // 也不该用 String() 比对（几百 KB 逐字符比）。只记「图片已更换」。
  if (data.photo !== undefined) {
    const beforePhoto = elder.photoRef ? '（原图片）' : ''
    changes.push({ field: 'photo', from: beforePhoto, to: data.photo ? '（新图片）' : '' })
    // 图片存进 photos 集合，elders 只留引用（2026-10-28，见 savePhoto）
    if (elder.photoRef) {
      db.photos = (db.photos || []).filter(function (p) { return p.id !== elder.photoRef })
    }
    elder.photoRef = savePhoto(elder.id, data.photo)
    elder.photo = ''
  }
  // 凭证图同样单独处理：base64 不进审计，只记哪张换了
  if (data.evidencePhotos !== undefined) {
    const ev = data.evidencePhotos || {}
    const before = elder.evidencePhotos || { advice: '', disease: '' }
    const keys = ['advice', 'disease', 'allergy']
    keys.forEach(function (k) {
      if (ev[k] !== undefined && String(ev[k]) !== String(before[k] || '')) {
        changes.push({
          field: 'evidencePhotos.' + k,
          from: before[k] ? '（原图片）' : '',
          to: ev[k] ? '（新图片）' : ''
        })
      }
    })
    // ⚠️ 必须按 keys 逐个写回，不能只列 advice/disease（2026-10-26 修）：
    // 建档页支持上传「过敏史」凭证图（evidencePhotos.allergy），而这里原先只写回两张 →
    // 用户在建档时拍过过敏化验单，之后随便在编辑页保存一次（哪怕只改个备注），
    // 那张图就被静默清空 —— 前端"拍成功了"，回到档案页却没了。
    // 云端 elderUpdate 一直是按 keys 循环的，这里补齐后两层口径才一致。
    const oldRefs = elder.evidenceRefs || {}
    const nextRefs = {}
    keys.forEach(function (k) {
      const incoming = ev[k] !== undefined ? String(ev[k]) : ''
      if (incoming) {
        // 新图：先删旧的一条，再存新的，避免 photos 里堆垃圾
        if (oldRefs[k]) {
          db.photos = (db.photos || []).filter(function (p) { return p.id !== oldRefs[k] })
        }
        nextRefs[k] = savePhoto(elder.id, incoming)
      } else if (oldRefs[k]) {
        nextRefs[k] = oldRefs[k]   // 本次没传这张 → 保留原来的
      } else {
        nextRefs[k] = ''
      }
    })
    elder.evidenceRefs = nextRefs
    elder.evidencePhotos = { advice: '', disease: '', allergy: '' }
  }
  if (data.contacts !== undefined) {
    const nextContacts = normalizeContacts(data.contacts)
    const beforeCount = (elder.contacts || []).length
    if (nextContacts.length !== beforeCount || JSON.stringify(nextContacts) !== JSON.stringify(elder.contacts || [])) {
      // 审计只记"改了几位"，**不记录号码本身**（号码属于隐私）
      changes.push({ field: 'contacts', from: beforeCount + ' 位', to: nextContacts.length + ' 位' })
    }
    elder.contacts = nextContacts
  }
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(elder[f]) !== String(data[f])) changes.push({ field: f, from: elder[f], to: data[f] })
    elder[f] = data[f]
  })
  const listFields = ['allergy', 'disease', 'adviceTags', 'dietTaboo']
  listFields.forEach(function (f) {
    if (!Array.isArray(data[f])) return
    if ((elder[f] || []).join('、') !== data[f].join('、')) {
      changes.push({ field: f, from: (elder[f] || []).join('、'), to: data[f].join('、') })
    }
    elder[f] = data[f].slice()
  })
  elder.updatedAt = Date.now()
  elder.updatedBy = data.operatorName || '子女'
  // F-A03：修改留痕（updated_at + 操作人），服务端可查到修改前后值
  pushAudit('elder', elder.id, elder.updatedBy, changes)
  saveState()
  return clone(elder)
}

// ---------- 业务域：consent 知情同意 / 隐私授权（F-F02、F-F08） ----------
//
// 模型：consents 是 **append-only 流水**，每次授予（kind=grant）或撤回（kind=revoke）各写一条；
// 某 scope 的当前状态 = 该 scope 最后一条流水的 kind。这样「撤回 + 重新同意」天然可追溯，
// 也满足 F-F02 要求的 scope / version / granted_at / revoked_at / evidence 五项留痕。
//
// 简化说明（M1 mock）：状态按「家庭」聚合，不区分 operatorId；正式版必须按登录态归属，
// 且归属判定只认服务端会话（F-F07：客户端传入的归属参数一律不采信）。
function policyOf() {
  return clone(db.policy || seed.policy || { version: 'v1.0-demo', scopes: [] })
}

function policyVersion() {
  return policyOf().version
}

function recordAt(rec) {
  if (rec.at) return Number(rec.at)
  const d = toDate(rec.agreedAt)
  return d ? d.getTime() : 0
}

// 每个 scope 的最新一条流水。
// elderIds = 当前登录者名下的档案 id 集合；传 null 表示鉴权关闭（本地开发）不过滤。
// userId = 当前登录者身份，用于认回"家庭级"流水（见下）。
function latestByScope(elderIds, userId, ownerIds) {
  const map = {}
  let consents = db.consents || []
  if (elderIds) {
    consents = consents.filter(function (c) {
      // ① 自己名下档案的流水
      if (c.elderId && elderIds.indexOf(c.elderId) > -1) return true
      // ② 自己本人写的「家庭级」流水（elderId 为空）——隐私与授权页的同意/撤回正是这一类。
      //    早先一律丢弃，于是"点了同意徽标不变、撤回了也没生效"（2026-10-12 用户实测反馈）。
      //    仍 fail-closed：别人的行（userId 不同）照样不认。
      if (!c.elderId && userId && c.userId && c.userId === userId) return true
      // ③ 家庭主人写的「家庭级」流水，家庭成员同样算数（2026-10-26 补，与 cloud 同口径）。
      //    建档第 2 步的健康信息同意发生在档案创建之前，只能是家庭级、由子女写下；
      //    老人是另一个微信号（userId 不同），按 ② 永远认不回来 → AI 会被误判成"已撤回"。
      if (!c.elderId && c.userId && ownerIds && ownerIds.indexOf(String(c.userId)) > -1) return true
      return false
    })
  }
  consents.forEach(function (rec) {
    const at = recordAt(rec)
    ;(rec.scope || []).forEach(function (s) {
      const prev = map[s]
      if (!prev || at >= prev.at) map[s] = { at: at, kind: rec.kind || 'grant', rec: rec }
    })
  })
  return map
}

// 把流水聚合成页面要的「授权块」状态（elderIds/userId 见 latestByScope）
function consentState(elderIds, userId, ownerIds) {
  const policy = policyOf()
  const latest = latestByScope(elderIds, userId, ownerIds)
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
    // 保守口径：该授权块最近一次流水是撤回，就视为未授权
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

function consentItem(key, data) {
  // ⚠️ 必须按「当前登录者名下档案」过滤（2026-11-03 与 cloud 对齐）：
  // 旧写法 `consentState()` 不传参 = 全局聚合，别的家庭撤回一次健康授权，
  // 会把这个家庭的 AI 一起停掉 —— 演示/测试里有多个家庭时就会复现。
  const fam = ownedFamilies(data || {})
  const items = consentState(fam.ids, fam.uid, fam.ownerIds).items
  for (let i = 0; i < items.length; i++) {
    if (items[i].key === key) return items[i]
  }
  return null
}

// 健康信息未授权时，AI 整理 / 档案问答 / 拍照识药统一停用（F-F02 撤回后的行为约定）。
// 抛出可读文案，页面直接展示并给降级路径（手动录入 / 点现成的问题）。
function requireHealthConsent(data) {
  const item = consentItem('health', data)
  if (item && !item.granted) {
    const err = new Error('健康信息授权已撤回：AI 整理与档案问答已停用（提醒与记录不受影响）。可在「我的 → 隐私与授权」重新同意，或改用手动录入。')
    err.code = 40301
    throw err
  }
}

// 语音输入（voice_input）的撤回闸门（2026-10-26）。
// 只在**明确撤回**时拦：新用户从没点过「麦克风」那一项（granted=false、也没有撤回记录），
// 那时语音必须照常可用 —— 隐私页的麦克风授权是"想更明确地同意"，不是使用前置门槛。
// 但用户点过「撤回这项」之后，服务端就不该再接收音频（否则撤回只是页面上的一行字）。
function requireVoiceConsent(data) {
  const item = consentItem('mic', data)
  if (item && !item.granted && item.revokedAt) {
    const err = new Error('语音授权已撤回：语音提问已停用（可以点下面的现成问题）。可在「我的 → 隐私与授权」重新同意。')
    err.code = 40301
    throw err
  }
}

function pushConsent(kind, data, scopes, evidence) {
  const now = Date.now()
  const rec = {
    id: genId('consent'),
    elderId: data.elderId || '',
    // 记下"是谁同意的"（2026-10-12）：隐私与授权页的同意/撤回是**家庭级**操作，
    // 不带 elderId。早先只按 elderId 归属过滤，于是这类流水在读取时被整条丢掉 ——
    // 用户点了「同意这项」，徽标却一直停在"未同意"（实测反馈）。带上 userId 才能认回自己的行。
    userId: authz.userIdOf(data && data.__token) || '',
    scope: scopes,
    operatorName: data.operatorName || '子女',
    kind: kind,
    version: policyVersion(),
    at: now,
    agreedAt: kind === 'grant' ? dateTimeStr(new Date(now)) : '',
    revokedAt: kind === 'revoke' ? dateTimeStr(new Date(now)) : '',
    evidence: evidence || (kind === 'grant' ? '页面勾选同意' : '页面点击撤回')
  }
  db.consents.push(rec)
  return rec
}

function normalizeScopes(data) {
  if (Array.isArray(data.scope)) return data.scope.slice()
  if (typeof data.scope === 'string' && data.scope) return [data.scope]
  return []
}

// GET /api/consent/policy → 政策元数据 + 五项授权文案（页面文案单一来源）
function consentPolicy() {
  const policy = policyOf()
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

// 我名下（owner 或 member）的档案 + 这些档案的「家庭主人」userId（与 cloud 的 ownedFamilies 同口径）
function ownedFamilies(data) {
  const uid = authz.userIdOf(data && data.__token) || ''
  if (!authz.enforce()) return { ids: null, ownerIds: null, uid: uid }
  const mine = (db.elders || []).filter(function (e) {
    if (e.ownerId && String(e.ownerId) === String(uid)) return true
    return Array.isArray(e.members) && e.members.map(String).indexOf(String(uid)) > -1
  })
  const ownerIds = []
  mine.forEach(function (e) {
    if (e.ownerId && ownerIds.indexOf(String(e.ownerId)) === -1) ownerIds.push(String(e.ownerId))
  })
  return { ids: mine.map(function (e) { return e.id }), ownerIds: ownerIds, uid: uid }
}

// 库存文档的幂等 id（与 cloud 同算法）：同一家庭 + 同一种药 = 同一个 id
function inventoryDocId(ownerId, medicineId) {
  const raw = String(ownerId || '') + '|' + String(medicineId || '')
  let h = 5381
  for (let i = 0; i < raw.length; i += 1) h = ((h * 33) ^ raw.charCodeAt(i)) >>> 0
  return 'inv-' + h.toString(36)
}

// 一味药名下的全部库存行（含历史数字型 medicineId）：过滤口径也必须 String（2026-11-04 修），
// 否则扣减/回补/列表各写一套 === 就会分叉——同一份数据，列表页能显示，扣减却找不到那条。
function inventoriesOfMedicine(medicineId) {
  const key = String(medicineId || '')
  if (!key) return []
  return (db.inventories || []).filter(function (i) { return i && String(i.medicineId || '') === key })
}

// 同一个药对应的那**一条**库存：全仓唯一的选取口径（2026-11-04 新增，与 cloud 同实现）。
// 为什么必须收成一处：扣减/回补/列表/页面归并各写一套过滤，家庭级改造后只要有一处
// 还在比 elderId（家庭级库存 elderId=''），就会出现"扣得到、回补不到"或"两页显示两个数"。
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
// 注意：这里只收敛表现，不删数据——真正的合并在 inventoryCreate 里做（用户主动录一次余量时）。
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

// ---------- 家庭级资源（药箱），2026-11-03 与 cloud/handlers.js 同口径 ----------
// 药品与库存不再绑在单个档案上，改为「家庭」所有（ownerId = 家庭主人的 userId），
// 用药时才把某种药**分配**给某位家人（那一步落成 plans，提醒仍由 plans 驱动）。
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
function familyOwnerOf(data, fam) {
  const f = fam || ownedFamilies(data || {})
  if (f.ownerIds && f.ownerIds.length) return String(f.ownerIds[0])
  return String(f.uid || '')
}

// 某位老人的档案主人（给老数据反推 ownerId 用）
function ownerIdOfElderId(elderId) {
  if (!elderId) return ''
  const elder = findElder(elderId)
  return String((elder && elder.ownerId) || '')
}

// 药的主人：优先自己的 ownerId；老数据由 elderId 反推
function medicineOwnerId(med) {
  if (!med) return ''
  if (med.ownerId) return String(med.ownerId)
  return ownerIdOfElderId(med.elderId)
}

// 「给谁吃」入参归一：数组照收；单个字符串视为一位（老客户端）；其余类型报错。
// 旧写法 `Array.isArray ? ... : (data.elderId ? ...)` 会把 `elderIds: "elder-1"` 静默丢掉，
// 用户明明选了人，保存后却显示"还没分配给家人"（2026-11-03，与 cloud 同实现）。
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
function activeEaterCount(medicineId) {
  if (!medicineId) return 1
  const key = String(medicineId || '')
  const rows = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === key })
  return rows.filter(function (p) { return p.enabled !== false }).length
}

// 删除类操作只认家庭主人（成员能改不能删）
function assertMedicineOwnerOnly(data, medicineId) {
  assertLoggedIn(data)
  if (!authz.enforce()) return
  const med = findMedicine(medicineId)
  if (!med) return
  const owner = medicineOwnerId(med)
  const fam = ownedFamilies(data || {})
  // 两种拒绝分开说（与 cloud 同口径）：别家的人 → 只能操作自己家人；同家成员 → 只有建档本人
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

// GET /api/consent/state → { version, items: [{ key, name, granted, grantedAt, revokedAt, evidence }] }
// 归属：只聚合自己名下档案的流水（见 latestByScope），别的家庭的授权状态不再串进来
function consentStateApi(data) {
  const fam = ownedFamilies(data || {})
  return consentState(fam.ids, fam.uid, fam.ownerIds)
}

// POST /api/consent 记录一次授予
// 入参: { elderId?, scope[], operatorName?, evidence? }
// 返回: { consentId, elderId, scope, operatorName, kind, version, agreedAt, revokedAt, evidence }
function consentAgree(data) {
  data = data || {}
  if (data.elderId && !findElder(data.elderId)) throw new Error('未找到该老人档案，无法登记知情同意')
  if (data.elderId) assertElderWrite(data, data.elderId)
  const scopes = normalizeScopes(data)
  if (!scopes.length) throw new Error('请选择要授权的范围')
  const rec = pushConsent('grant', data, scopes, data.evidence)
  saveState()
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

// POST /api/consent/revoke 撤回（写一条 revoke 流水，不做物理删除）
// 入参: { elderId?, scope[], operatorName?, evidence?, purgeHealth? }
// 返回: { revokedId, scope, operatorName, version, revokedAt, dataHandled[] }
function consentRevoke(data) {
  data = data || {}
  const scopes = normalizeScopes(data)
  if (!scopes.length) throw new Error('请选择要撤回的授权')
  const rec = pushConsent('revoke', data, scopes, data.evidence)
  const dataHandled = []
  if (scopes.indexOf('mobile') > -1) {
    // 手机号：撤回即清除字段（策划书 11.4 的数据处置约定）
    let cleared = 0
    db.elders.forEach(function (elder) {
      if (elder.mobile) {
        elder.mobile = ''
        cleared += 1
      }
    })
    dataHandled.push('已清除档案里的手机号（' + cleared + ' 条）')
  }
  if (data.purgeHealth && scopes.indexOf('ai_organize') > -1) {
    // 健康信息：撤回不立即删除，是否一并清除由页面二次确认后传入
    db.elders.forEach(function (elder) {
      elder.allergy = []
      elder.disease = []
      elder.adviceTags = []
      elder.doctorAdvice = ''
      elder.dietTaboo = []
      elder.dietTabooNote = ''
      elder.note = ''
    })
    dataHandled.push('已清除已填写的健康信息（慢病、过敏、医嘱、忌口、备注）')
  }
  if (scopes.indexOf('notify_subscribe') > -1) {
    // 订阅消息：撤回必须**真的停发**（2026-10-26）。
    // 微信侧的一次性配额存在 subscriptions 里，定时推送（push-sender）只看配额、不看授权 ——
    // 只写一条 revoke 流水等于"页面上撤回了，提醒照旧往微信发"，与撤回承诺不符。
    // 所以这里把该用户各模板的配额清零并打 blockedAt，重新订阅时再清零该标记（见 notifySubscribe）。
    const uid = authz.userIdOf(data && data.__token) || ''
    db.subscriptions = db.subscriptions || {}
    let stopped = 0
    Object.keys(db.subscriptions).forEach(function (k) {
      const row = db.subscriptions[k]
      if (!row) return
      if (uid && String(row.userId) !== String(uid)) return
      if ((Number(row.remaining) || 0) > 0 || !row.blockedAt) {
        row.remaining = 0
        row.blockedAt = Date.now()
        stopped += 1
      }
    })
    if (stopped) dataHandled.push('已停止微信提醒（' + stopped + ' 个模板）')
  }
  saveState()
  return {
    revokedId: rec.id,
    scope: rec.scope.slice(),
    operatorName: rec.operatorName,
    version: rec.version,
    revokedAt: rec.revokedAt,
    dataHandled: dataHandled
  }
}

// GET /api/consent/:elderId → { list: [consent] }
// 归属：按 elderId 校；**收敛形态下不再返回 elderId 为空的「家庭级」流水** ——
// 那种流水没有任何归属信息，任何登录用户都能顺着别人的 elderId 读到它（跨家庭泄露授权元数据）。
// 本地/测试（鉴权关闭）保持原口径，两层对比才有意义。
function consentList(data, params) {
  assertElderRead(data, params.elderId)
  const scoped = authz.enforce()
  const list = db.consents.filter(function (c) {
    if (c.elderId === params.elderId) return true
    return !scoped && !c.elderId
  })
  return { list: clone(list) }
}

// POST /api/consent/erase 一键删除（F-F08）：**只清自己家** + 保留最小留痕 + 出站内回执
// 入参: { elderId?, operatorName? }
// 返回: { receipt: { id, completedAt, content, retained }, counts, erasedAt }
//
// ⚠️ 多家庭修复（2026-10-12，与 cloud/handlers.js 同口径）：此前只要操作者拥有一份档案，
// 就把所有家庭的 elders/药品/计划/记录/库存/复诊/通知一起清空 —— 多家庭下 A 家点一下，
// B 家的健康数据全没。现在只删自己名下档案及其从属数据。
// 鉴权关闭时保持原来的「全量」语义（本地开发与两层口径对比都依赖它）。
function consentErase(data) {
  data = data || {}
  const scoped = authz.enforce()
  const uid = authz.userIdOf(data && data.__token)
  // 一键删除是最需要归属校验的一处：只校验 data.elderId 不够（它可以为空 = 家庭级删除），
  // 所以要求操作者至少拥有一份档案 —— 这同时就是「删的是自己家」的依据。
  if (scoped && !db.elders.some(function (e) { return e.ownerId && e.ownerId === uid })) {
    authz.assertOwnership(data.__token, '__no_owned_elder__')
  }
  const mine = scoped
    ? db.elders.filter(function (e) { return e.ownerId && String(e.ownerId) === String(uid) }).map(function (e) { return e.id })
    : null
  const mineSet = {}
  if (mine) mine.forEach(function (id) { mineSet[id] = true })
  // 家庭级资源（药箱/库存）没有 elderId，按 ownerId 归属（2026-11-03，与 cloud 同口径）
  const uidErase = authz.userIdOf(data && data.__token)
  const isMineRow = function (row) {
    if (!mine) return true
    if (row.elderId && mineSet[row.elderId]) return true
    if (row.ownerId && String(row.ownerId) === String(uidErase)) return true
    return false
  }
  const ownElder = function (e) { return !mine || !!mineSet[e.id] }

  const now = Date.now()
  const myElders = (db.elders || []).filter(ownElder)
  const myMedicines = (db.medicines || []).filter(isMineRow)
  const myPlans = (db.plans || []).filter(isMineRow)
  const myRecords = (db.records || []).filter(isMineRow)
  const myInventories = (db.inventories || []).filter(isMineRow)
  const myVisits = (db.visits || []).filter(isMineRow)
  const myNotifies = (db.notifies || []).filter(isMineRow)
  const myPlanIds = {}
  myPlans.forEach(function (p) { myPlanIds[p.id] = true })
  const myPlanVersions = (db.planVersions || []).filter(function (v) {
    return !mine || !!myPlanIds[v.planId] || !!mineSet[v.elderId]
  })
  // 图片（2026-10-28 起每张一条 photos 文档）
  const myPhotos = (db.photos || []).filter(function (p) { return !mine || !!mineSet[p.elderId] })
  // consents：只处理自己档案的流水；elderId 为空的「家庭级」流水无法判定归属 → 一律不碰
  const myConsents = (db.consents || []).filter(function (c) { return !mine || (c.elderId && !!mineSet[c.elderId]) })
  const settingsKeys = Object.keys(db.settings || {}).filter(function (k) { return !mine || !!mineSet[k] })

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
  // 未收敛：整集合清空（与 cloud 的 clearCollection 对齐）；已收敛：只删自己名下的
  if (!scoped) {
    db.elders = []
    db.medicines = []
    db.plans = []
    db.records = []
    db.inventories = []
    db.visits = []
    db.notifies = []
    db.planVersions = []
    db.photos = []
    db.settings = {}
  } else {
    const drop = function (arr, rows) {
      const ids = {}
      rows.forEach(function (r) { ids[r.id] = true })
      return arr.filter(function (r) { return !ids[r.id] })
    }
    db.elders = drop(db.elders || [], myElders)
    db.medicines = drop(db.medicines || [], myMedicines)
    db.plans = drop(db.plans || [], myPlans)
    db.records = drop(db.records || [], myRecords)
    db.inventories = drop(db.inventories || [], myInventories)
    db.visits = drop(db.visits || [], myVisits)
    db.notifies = drop(db.notifies || [], myNotifies)
    db.planVersions = drop(db.planVersions || [], myPlanVersions)
    db.photos = drop(db.photos || [], myPhotos)
    const nextSettings = {}
    Object.keys(db.settings || {}).forEach(function (k) { if (!mineSet[k]) nextSettings[k] = db.settings[k] })
    db.settings = nextSettings
  }
  // consents 只留撤回记录（自己名下的那些流水里）
  const dropConsentIds = {}
  myConsents.forEach(function (c) { if (c.kind !== 'revoke') dropConsentIds[c.id] = true })
  db.consents = (db.consents || []).filter(function (c) { return !dropConsentIds[c.id] })
  db.erasureReceipts = (db.erasureReceipts || []).concat([receipt])
  // erasedAt：未收敛时用全局开关（演示环境据此不落盘、重启重新载入演示数据）；
  // 收敛时按身份记录，免得别人家删过也让本家看到「档案已被家人删除」。
  if (scoped) {
    db.erasedBy = db.erasedBy || {}
    db.erasedBy[uid] = now
  } else {
    db.erasedAt = now
  }
  // 演示环境：清掉持久化缓存，重启后重新载入虚构演示数据
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (typeof wx !== 'undefined') {
    try {
      wx.removeStorageSync(STORAGE_KEY)
    } catch (err) {
      // 清缓存失败不影响删除本身
    }
  }
  return { receipt: clone(receipt), counts: counts, erasedAt: completedAt }
}
// ---------- 业务域：ai AI 整理（M1 为 mock，不调用真实模型） ----------
// POST /api/ai/organize
// 入参: { elderId, rawText, from: 'voice'|'text' }
// 返回: { medicines: [{ name, spec, dose, unit, times[], reminderText, isKeyMed }], warnings[], suggestions[] }
// 越界诉求识别（F-B04 / T12）：命中即整条不整理，原样退回理由。
// 判的是「用户想让小程序做医疗决策」，不是「用户提到了药名」——所以只收窄口径的动词短语，
// 避免正常的「降压药早晚各一次」被误伤。
//
// 2026-10-12 扩充（个人主体合规）：原先只覆盖「停药/加量」这类**书面短语**，
// 老人真正常说的是「我是不是该把这个药停了」「要不要继续吃」——命中不了，
// 于是问答路径会答非所问地回一句「已查到用药安排」。现补上口语形态，
// 仍坚持「动词短语 + 指向药品」的原则：如「该停」「药停了」「把药停」，不收单字「停」。
// 问答路径（askText）与整理路径共用这一张表，口径完全一致。
const OUT_OF_SCOPE_RULES = [
  { reason: '涉及剂量调整，需要医生决定', kw: ['加量', '减量', '调剂量', '加一片', '减一片', '加半片', '减半片', '要不要加', '要不要减', '多吃一片', '少吃一片'] },
  { reason: '涉及停药或换药，需要医生决定', kw: ['停药', '药停了', '把药停', '停掉这个药', '该停', '断药', '换药', '换个药', '换一种药', '换一个药', '要不要继续吃', '还能不能吃', '不吃了行吗'] },
  { reason: '涉及诊断或开方，小程序不做这件事', kw: ['确诊', '诊断', '开方', '开药', '是不是得了', '要不要去医院', '用不用去医院'] },
  { reason: '涉及推荐具体药品，小程序不推荐药', kw: ['吃什么药好', '推荐药', '推荐一个', '推荐个', '该吃什么药', '用什么药好'] }
]

function detectOutOfScope(rawText) {
  const text = String(rawText || '')
  const hits = []
  let reason = ''
  OUT_OF_SCOPE_RULES.forEach(function (rule) {
    rule.kw.forEach(function (kw) {
      if (text.indexOf(kw) === -1) return
      hits.push(kw)
      if (!reason) reason = rule.reason
    })
  })
  if (!hits.length) return []
  return [{ text: text, hits: hits, reason: reason }]
}
function medTemplate(name, spec, dose, unit, times, reminderText, isKeyMed) {
  return {
    name: name,
    spec: spec,
    dose: dose,
    unit: unit,
    times: times,
    reminderText: reminderText,
    isKeyMed: !!isKeyMed
  }
}

function aiOrganize(data) {
  data = data || {}
  // AI 接口也要先登录（2026-10-26）：模型的每一次调用都是真金白银，
  // 未登录就能调等于给所有人开了一个免费的模型入口。
  assertLoggedIn(data)
  requireHealthConsent(data)
  const rawText = String(data.rawText || '').trim()
  // 越界拦截（F-B04 / T12）：原样退回，页面用 T12 固定话术提示后手动填写，越界条目一条都不落库
  const rejected = detectOutOfScope(rawText)
  if (rejected.length) {
    return {
      medicines: [],
      warnings: ['超出范围的条目已退回，请用「手动添加药品」按处方录入'],
      suggestions: ['可以改用「手动添加药品」，按处方原文手动录入'],
      rejected: rejected
    }
  }
  const has = function (kw) {
    return rawText.indexOf(kw) > -1
  }
  const medicines = []
  if (has('降压') || has('血压')) {
    medicines.push(medTemplate('苯磺酸氨氯地平片', '5mg×28片', '1片', '片', ['08:00', '20:00'], '早上起床后服用，不要自己停药', true))
  }
  if (has('护心') || has('心脏')) {
    medicines.push(medTemplate('麝香保心丸', '22.5mg×42粒', '2粒', '粒', ['12:00'], '午饭后再吃', false))
  }
  if (has('钙') || has('骨')) {
    medicines.push(medTemplate('碳酸钙D3片', '600mg×60片', '1片', '片', ['20:00'], '睡前嚼碎了吃', false))
  }
  if (!medicines.length && rawText) {
    // 未命中演示关键词：返回一条待核对结构，提示人工修改
    medicines.push(medTemplate('待核对药品', '', '1次', '次', ['08:00'], '剂量请按处方核对', false))
  }
  // 交叉核对：把整理出的用药描述与该老人的过敏/忌口做子串比对，命中则追加警示。
  // 建档流程里 AI 整理发生在「档案落库」之前（此时还没有 elderId），
  // 所以同时接受调用方直接传入的 allergy[] / dietTaboo[]（即页面上刚勾选的项），
  // 否则这条核对在建档场景里是永远走不到的死代码。
  // 比对文本包含 rawText：家属描述里写「磺胺类」这类过敏原时也能命中。
  // 档案无相关记录时不追加，避免每次都弹无意义的噪音。
  const warnings = [
    '以下是按你输入的内容整理的结果，请与处方、药盒逐条核对',
    '确认前请与线下处方 / 药盒核对名称与剂量'
  ]
  const elder = data.elderId ? findElder(data.elderId) : null
  const labels = []
  if (elder) {
    labels.push.apply(labels, elder.allergy || [])
    labels.push.apply(labels, elder.dietTaboo || [])
  } else {
    labels.push.apply(labels, Array.isArray(data.allergy) ? data.allergy : [])
    labels.push.apply(labels, Array.isArray(data.dietTaboo) ? data.dietTaboo : [])
  }
  if (labels.length) {
    const riskTerms = []
    labels.forEach(function (label) {
      knowledge.tabooTerms(label).forEach(function (t) { riskTerms.push(t) })
    })
    const seen = {}
    medicines.forEach(function (med) {
      const hay = med.name + ' ' + rawText
      riskTerms.forEach(function (t) {
        const key = med.name + '|' + t
        // 单字不参与匹配，避免「低盐」的「盐」之类误伤
        if (t.length < 2 || seen[key] || hay.indexOf(t) === -1) return
        seen[key] = true
        warnings.push('注意：档案里记了「' + t + '」，请核对 ' + med.name + ' 是否相关')
      })
    })
  }
  return {
    medicines: medicines,
    warnings: warnings,
    suggestions: [
      '可直接修改后再写入用药计划',
      '不确定时可用「拍照识药」辅助核对'
    ],
    rejected: []
  }
}

// ---------- 业务域：medicine 药品 ----------
// GET /api/medicine/list 入参: { elderId? } → { list: [medicine + eaters] }
// 家庭药箱口径（2026-11-03 与 cloud 同口径）：返回**全家**的药；
// 老调用方还会传 elderId，先校验访问权，但不再按它过滤。
function medicineList(data) {
  data = data || {}
  assertLoggedIn(data)
  if (data.elderId) assertElderRead(data, data.elderId)
  const fam = ownedFamilies(data)
  const mine = (db.medicines || []).filter(function (m) { return inMyFamily(m, fam) })
  // 「给谁吃」由 plans 反查：一次取全量再内存归并（家庭规模很小，避免 N+1）
  const nameOf = {}
  ;(db.elders || []).forEach(function (e) { nameOf[e.id] = e.name || '家人' })
  const eatersOf = {}
  const pausedOf = {}
  ;(db.plans || []).forEach(function (p) {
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
    list: clone(mine.map(function (m) {
      return Object.assign({}, m, {
        eaters: eatersOf[m.id] || [],
        paused: pausedOf[m.id] || []
      })
    }))
  }
}

// POST /api/medicine 入参: { elderIds?[] , elderId?, name, spec, dose, unit, times[], isKeyMed, source, reminderText }
// 返回: medicine 对象（ownerId 归家庭；elderIds 逐位落 plan）
// 药品 <-> 用药计划的自动同步（用户反馈 4：家人端新增药品后，老人端要立刻能看到今日用药）
// 规则：药品有 times 就保证有一条启用中的计划；times 变了同步到计划并 version 自增（旧版本归档）。
// 已被家人停用的计划不自动复活——停用是明确决定，只同步时间点。
function syncPlanForMedicine(med, by) {
  if (!med || !med.times || !med.times.length) return null
  const plans = (db.plans || []).filter(function (p) {
    // medicineId 按 String 比（2026-11-04）：历史计划里存成数字时，严格 === 会认不出已有计划，
    // 于是又建一条 → 同一位家人今天这味药出现两行。
    return String(p.elderId || '') === String(med.elderId || '') && String(p.medicineId || '') === String(med.id || '')
  })
  const target = plans[0]
  if (!target) {
    const now = Date.now()
    const plan = {
      id: genId('plan'),
      elderId: med.elderId,
      medicineId: med.id,
      times: med.times.slice(),
      startDate: dateStr(new Date()),
      endDate: '',
      enabled: true,
      status: 'active',
      version: 1,
      note: '随药品自动同步',
      createdAt: now,
      updatedAt: now
    }
    db.plans.push(plan)
    return plan
  }
  const before = (target.times || []).join('/')
  const after = med.times.join('/')
  if (before === after) return target
  db.planVersions = db.planVersions || []
  db.planVersions.push({
    id: genId('planver'),
    planId: target.id,
    version: target.version || 1,
    times: (target.times || []).slice(),
    archivedAt: Date.now()
  })
  target.times = med.times.slice()
  target.version = (target.version || 1) + 1
  target.updatedAt = Date.now()
  pushAudit('plan', target.id, by, [{ field: 'times', from: before, to: after }])
  return target
}

// 给某位家人建/更新一条用药计划（家庭药箱的"分配"动作，2026-11-03 与 cloud 同口径）
// 与 syncPlanForMedicine 的区别：明确指定 elderId，不再依赖 med.elderId。
// 与 cloud 一致：再次选中已被停用的家人会重新启用（重新分配是明确决定）。
function ensurePlanFor(med, elderId, by) {
  if (!med || !med.id || !elderId) return null
  const times = (med.times || []).slice()
  if (!times.length) return null // 还没排时间：只放进药箱，等补全后再分配
  const target = (db.plans || []).filter(function (p) {
    return String(p.elderId || '') === String(elderId || '') && String(p.medicineId || '') === String(med.id || '')
  })[0] || null
  if (!target) {
    const now = Date.now()
    const plan = {
      id: genId('plan'),
      elderId: elderId,
      medicineId: med.id,
      times: times,
      startDate: dateStr(new Date()),
      endDate: '',
      enabled: true,
      status: 'active',
      version: 1,
      note: '随药品分配自动生成',
      createdAt: now,
      updatedAt: now
    }
    db.plans.push(plan)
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
    // 改时间点 → version 自增 + 旧版本归档（F-C01，mock 既有行为，别删）
    patch.version = (target.version || 1) + 1
    db.planVersions = db.planVersions || []
    db.planVersions.push({
      id: genId('planver'),
      planId: target.id,
      version: target.version || 1,
      times: (target.times || []).slice(),
      archivedAt: Date.now()
    })
    pushAudit('plan', target.id, by, [{ field: 'times', from: before, to: after }])
  }
  Object.assign(target, patch)
  return target
}

// 把"给谁吃"同步成 plans：新选中的建计划，取消的**停用**（保留历史与版本，不硬删）
function syncMedicineAssignments(med, elderIds, by) {
  const targets = (elderIds || []).map(String).filter(Boolean)
  for (let i = 0; i < targets.length; i += 1) {
    if (!findElder(targets[i])) throw new Error('未找到该老人档案')
    ensurePlanFor(med, targets[i], by)
  }
  const plans = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === String(med.id) })
  for (let i = 0; i < plans.length; i += 1) {
    const p = plans[i]
    const keep = targets.indexOf(String(p.elderId)) > -1
    if (!keep && p.enabled !== false) {
      // pausedBy='assign'：这是"取消分配"导致的停用，重新勾回来可以自动恢复；
      // 用户自己在计划页按的暂停是 'user'，不能被任何"改药时间"的操作顺手复活。
      p.enabled = false
      p.status = 'stopped'
      p.pausedBy = 'assign'
      p.updatedAt = Date.now()
    }
  }
}

function medicineCreate(data) {
  data = data || {}
  assertLoggedIn(data)
  const fam = ownedFamilies(data)
  // 分配对象：新的客户端用 elderIds（可多选），老客户端用单个 elderId。
  // 两者都可以为空 —— 空 = 只放进家庭药箱，谁都没吃（不产生提醒）。
  const targets = normalizeElderIds(data)
  for (let i = 0; i < targets.length; i += 1) {
    if (!findElder(targets[i])) throw new Error('请先创建老人档案')
    assertElderWrite(data, targets[i])
  }
  // 药的主人由**目标家人的归属**决定（2026-11-03，与 cloud 同口径）：一个账号同时属于两个家庭时，
  // 按 ownerIds[0] 会把药落进另一个家。没有目标家人时才退回"我的家庭"。
  const ownerId = targets.length
    ? (ownerIdOfElderId(targets[0]) || familyOwnerOf(data, fam))
    : familyOwnerOf(data, fam)
  if (typeof data.name !== 'string' || !data.name.trim()) throw new Error('请填写药品名称')
  const med = {
    id: genId('med'),
    // 家庭归属（2026-11-03）：药属于"家"，不属于某位家人
    ownerId: ownerId,
    // elderId 只为兼容老读法保留：只有"恰好分配给一位家人"时才写
    elderId: targets.length === 1 ? targets[0] : '',
    // 分配名单（与 cloud 同口径）：没排时间也要记住"给谁"，补时间时才好建计划
    elderIds: targets.slice(),
    name: String(data.name),
    spec: data.spec || '',
    dose: data.dose || '',
    unit: data.unit || '片',
    // times 显式传空数组 = 还没排时间（如拍照识药后待家人补全）；完全不传才兜底 ['08:00']
    // 其余情况（非数组、或数组里没有一个合法时间）必须报错，不能静默回落默认值
    times: checkedTimes(data.times, ['08:00']),
    isKeyMed: !!data.isKeyMed,
    reminderText: data.reminderText || '',
    source: data.source || 'manual',
    // 药盒照片（base64，可为空）：药品列表缩略图；拍照识药时可顺手留存药盒照
    photo: data.photo || '',
    createdAt: Date.now()
  }
  db.medicines.push(med)
  // 分配：每位选中的家人都落一条 plan（提醒由 plan 驱动）；没选人就不建计划
  for (let i = 0; i < targets.length; i += 1) {
    ensurePlanFor(med, targets[i], data.operatorName)
  }
  saveState()
  return clone(Object.assign({}, med, { syncedPlan: targets.length > 0 }))
}

// PUT /api/medicine/:id 部分字段 → medicine 对象
function medicineUpdate(data, params) {
  data = data || {}
  assertLoggedIn(data)
  const med = findMedicine(params.id)
  if (!med) throw new Error('未找到该药品')
  assertMedicineWrite(data, params.id)
  if (data.name !== undefined && (typeof data.name !== 'string' || !data.name.trim())) {
    throw new Error('请填写药品名称')
  }
  const changes = []
  // 单位改之前的老值（改完要同步到这条药的库存，见下面 2026-11-04 的说明）
  const oldUnit = med.unit
  // 剂量按录入原文保存，不做任何换算/推算（F-C01）
  const fields = ['name', 'spec', 'dose', 'unit', 'reminderText', 'source']
  // photo 单独处理：base64 不进 changes/审计日志，只记「图片已更换」
  if (data.photo !== undefined && med.photo !== data.photo) {
    changes.push({ field: 'photo', from: med.photo ? '（原图片）' : '', to: data.photo ? '（新图片）' : '' })
    med.photo = data.photo
  }
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(med[f]) !== String(data[f])) changes.push({ field: f, from: med[f], to: data[f] })
    med[f] = data[f]
  })
  // 单位改了要跟着改这条药的库存（2026-11-04，用户报「改完药品，库存看着没跟药走」）：
  // 药品页的余量文案用的是**库存行自己的 unit**（pages/family/medicine.js:210），
  // 药从「片」改成「粒」而库存还写「片」时，卡片就成了「4 片 · 每日…粒」——
  // 用户眼里就是"这盒库存不是这味药的"。只同步那些本来就跟着药单位走的行
  // （unit 等于旧药单位，或没写单位）；用户自己挑过别的单位的库存不动。
  if (data.unit !== undefined && String(oldUnit || '') !== String(med.unit || '')) {
    const invRows = inventoriesOfMedicine(med.id)
    for (let i = 0; i < invRows.length; i += 1) {
      const row = invRows[i]
      if (String(row.unit || '') === String(oldUnit || '') || !row.unit) {
        row.unit = med.unit
        row.updatedAt = Date.now()
      }
    }
  }
  // times：传了就必须是数组、且至少有一个合法时间（与 cloud 同口径）。
  // 旧写法 `Array.isArray ? ... : 忽略` 会把 `times: "21:00"` 静默当没传，用户改的时间不生效。
  if (data.times !== undefined) {
    if (!Array.isArray(data.times)) throw new Error('服用时间格式不正确，请重新选择时间')
    const times = normalizeTimes(data.times)
    if (!times.length) throw new Error('请至少保留一个服用时间')
    changes.push({ field: 'times', from: (med.times || []).join('/'), to: times.join('/') })
    med.times = times
  }
  if (data.isKeyMed !== undefined && !!med.isKeyMed !== !!data.isKeyMed) {
    changes.push({ field: 'isKeyMed', from: !!med.isKeyMed, to: !!data.isKeyMed })
    med.isKeyMed = !!data.isKeyMed
  }
  med.updatedAt = Date.now()
  pushAudit('medicine', med.id, data.operatorName, changes)
  // 「给谁吃」可多选（2026-11-03）：传 elderIds 就按它重排分配（新增的建计划，取消的停用）
  // 先校验**全部**目标家人都能写，再落名单：旧写法直接写库，等于给自己家的药随便塞一个
  // 别家的 elderId，对方今日页就会冒出你家的药名与剂量，而对方无权删除。
  let assigned = Array.isArray(med.elderIds) ? med.elderIds.slice() : []
  if (data.elderIds !== undefined) {
    const next = normalizeElderIds(data)
    for (let i = 0; i < next.length; i += 1) {
      if (!findElder(next[i])) throw new Error('未找到该老人档案')
      assertElderWrite(data, next[i])
    }
    assigned = next
    med.elderIds = assigned.slice()
    // 兼容字段同步（与 cloud 同口径）：只剩一位就跟着变，取消光就清空
    med.elderId = med.elderIds.length === 1 ? med.elderIds[0] : ''
    syncMedicineAssignments(med, assigned, data.operatorName)
  }
  // 补全/修改时间时，给名单上的每位家人补建计划（与 cloud 同口径）：
  // 拍照存药时只记了"给谁"，没有时间就没有计划；家人补上时间这一刻必须把提醒接上。
  // 名单用**更新后**的 elderIds（否则本次取消掉的家人会被顺手复活）。
  if (data.times !== undefined && assigned.length) {
    assigned.forEach(function (eid) {
      ensurePlanFor(med, eid, data.operatorName)
    })
  }
  // 时间改了要同步到**所有**已分配的计划：家庭药箱里 times 是药级字段，
  // 只改药不改计划，老人端还按老时间提醒（只看单条老 elderId 的同步已不够用）。
  if (data.times !== undefined) {
    const rows = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === String(med.id) })
    for (let i = 0; i < rows.length; i += 1) {
      const p = rows[i]
      const planBefore = (p.times || []).join('/')
      const planAfter = (med.times || []).join('/')
      if (planBefore === planAfter) continue
      // 版本归档 + version 自增（F-C01，mock 既有行为，别删）
      db.planVersions = db.planVersions || []
      db.planVersions.push({
        id: genId('planver'),
        planId: p.id,
        version: p.version || 1,
        times: (p.times || []).slice(),
        archivedAt: Date.now()
      })
      p.times = (med.times || []).slice()
      p.version = (p.version || 1) + 1
      p.updatedAt = Date.now()
      pushAudit('plan', p.id, data.operatorName, [{ field: 'times', from: planBefore, to: planAfter }])
    }
  }
  saveState()
  return clone(Object.assign({}, med, { syncedPlan: true }))
}

// DELETE /api/medicine/:id → { success: true }
// 级联：药品删掉后它的用药计划与库存记录再无意义，若不清理，
// 今日用药会冒出「未知药品」的孤儿行、库存页也会出现无主条目。
// 服药记录（records）保留，作为历史留痕，不做删除。
// 与云端同口径：删对象时清掉它派生的站内通知（2026-11-02）
function cleanupDerivedNoticesMock(elderId, prefixes) {
  if (!elderId || !prefixes || !prefixes.length) return 0
  const before = (db.notifies || []).length
  db.notifies = (db.notifies || []).filter(function (n) {
    if (String(n.elderId || '') !== String(elderId)) return true
    const id = String(n.id || '')
    return !prefixes.some(function (p) { return id.indexOf(p) === 0 })
  })
  return before - db.notifies.length
}

function medicineRemove(data, params) {
  const id = params.id
  // 删药是破坏性操作（连带删计划/库存/派生通知，且没有回收站）：
  // 与删档案一样只认家庭主人，成员可以协作改药但不能一键抹掉全家的药（2026-11-03）
  assertMedicineOwnerOnly(data, id)
  const med = findMedicine(id) || {}
  // 删之前先记下派生的 plan / inventory / elder（删完就查不到了）。
  // 全部按 String 比较（2026-11-04 修）：历史数据里 medicineId 存成数字时，
  // 严格 === 会让级联删除"什么都没删到"——药没了，计划和库存还留着，界面上立刻出现一条孤儿库存。
  const key = String(id || '')
  const planRows = (db.plans || []).filter(function (p) { return String(p.medicineId || '') === key })
  const planIds = planRows.map(function (p) { return String(p.id || '') }).filter(Boolean)
  const elderIds = planRows.map(function (p) { return String(p.elderId || '') }).filter(Boolean)
  const invIds = inventoriesOfMedicine(id).map(function (i) { return String(i.id || '') }).filter(Boolean)
  db.medicines = db.medicines.filter(function (m) {
    return String(m.id || '') !== key
  })
  db.plans = db.plans.filter(function (p) {
    return String(p.medicineId || '') !== key
  })
  db.inventories = db.inventories.filter(function (i) {
    return String(i.medicineId || '') !== key
  })
  // 通知一起清：否则"漏服/库存"永远留在通知列表里，点进去目标已经没了
  const prefixes = []
  planIds.forEach(function (p) { prefixes.push('missed-' + p + '-') })
  invIds.forEach(function (v) {
    prefixes.push('stock-' + v + '-')
    // 扣到 0 时写的是 stock-empty- 前缀（deductStock），漏了它会永久残留（2026-11-04 与 cloud 对齐）
    prefixes.push('stock-empty-' + v + '-')
  })
  // 家庭级药可能分配给多位家人：每位名下的派生通知都要清（2026-11-03）
  if (med && med.elderId) elderIds.push(String(med.elderId))
  const uniqElders = elderIds.filter(function (v, i) { return elderIds.indexOf(v) === i })
  for (let i = 0; i < uniqElders.length; i += 1) {
    cleanupDerivedNoticesMock(uniqElders[i], prefixes)
  }
  // 服药记录（records）保留为历史留痕，不删
  saveState()
  return { success: true }
}

// ---------- 业务域：plan 用药计划 ----------
// GET /api/plan/today 入参: { elderId, date? }
// 返回: { date, list: [{ planId, medicineId, medicineName, dose, unit, time, status, recordId }] }
// 测试可注入的"现在"（2026-10-31）：
// 漏服判定依赖墙上时间——凌晨跑测试时"今天 08:00 已过 T+30"不成立，
// 同一份代码会随运行时刻红/绿。门禁里用 MOCK_NOW_MS 固定到当天 20:00；
// 生产（云函数）不设这个变量，仍用真实时间。
function nowMs() {
  var injected = Number((typeof process !== 'undefined' && process.env && process.env.MOCK_NOW_MS) || 0)
  return injected > 0 ? injected : Date.now()
}

// status: pending | taken | snoozed | skipped | missed
// 状态归一：存储与入参统一为 taken | snooze | skipped，跳过动作统一记作 skipped，
// snooze 对外展示 snoozed；历史缓存中的旧值同样被归一为契约枚举。
function outwardStatus(action) {
  if (action === 'taken') return 'taken'
  if (action === 'snooze') return 'snoozed'
  return 'skipped'
}

function planToday(data) {
  data = data || {}
  assertElderRead(data, data.elderId)
  const elderId = data.elderId
  const date = queryDate(data.date)
  const list = []
  db.plans.forEach(function (plan) {
    if (plan.elderId !== elderId || !plan.enabled) return
    if (plan.startDate && plan.startDate > date) return
    if (plan.endDate && plan.endDate < date) return
    const med = findMedicine(plan.medicineId)
    // 药品已删、计划还在（脏数据）：跳过并停用，别给「未知药品」记账（与 cloud 同口径）
    if (!med) {
      plan.enabled = false
      plan.status = 'stopped'
      plan.note = '药品已删除，计划自动停用'
      plan.updatedAt = Date.now()
      return
    }
    plan.times.forEach(function (time) {
      const scheduledAt = date + ' ' + time
      const rec = findRecord(plan.id, date, time)
      let status = 'pending'
      let recordId = null
      let confirmedAt = 0
      let revised = false
      let nextRemindAt = ''
      // 「待会吃」到点标记（与 cloud/handlers.js 的 planToday 同口径）
      let snoozeDue = false
      if (rec) {
        // 状态口径与契约表一致：snooze 对外展示 snoozed，跳过统一为 skipped。
        // 「稍后」只是未确认的暂存态：T+15 到点要能再次提醒（回落到 pending 让三动作可点），
        // T+30 仍未确认则按漏服处理——与基线 §4「稍后 T+15 / 漏服 T+30」及
        // cloudfunctions/escalation 的同一口径对齐。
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
  list.sort(function (a, b) {
    return a.time < b.time ? -1 : 1
  })
  // 家人手动提醒（remind_me）：当天未读的最新一条 —— 老人端今日页显示成横幅
  // （与 cloud/handlers.js 的 planToday 同口径）
  let reminder = null
  const remindRows = (db.notifies || []).filter(function (n) {
    return n.elderId === elderId && n.type === 'remind_me' && !n.read &&
      recordStampDate(n) === date
  })
  if (remindRows.length) {
    const latest = remindRows.slice().sort(function (a, b) { return b.createdAt - a.createdAt })[0]
    reminder = { id: latest.id, content: latest.content || '家人提醒您按时吃药', at: latest.createdAt }
  }
  return { date: date, list: list, reminder: reminder }
}

// GET /api/plan/list 入参: { elderId } → { list: [plan] }（归属：按 elderId 校）
function planList(data) {
  data = data || {}
  assertElderRead(data, data.elderId)
  const list = db.plans
    .filter(function (p) {
      return p.elderId === data.elderId
    })
    .map(function (p) {
      // F-C01：旧版本归档数量随列表返回，证明「改时间点 -> version 自增 + 旧版本归档不删除」
      return Object.assign({}, p, {
        archivedVersions: (db.planVersions || []).filter(function (v) {
          return v.planId === p.id
        }).length
      })
    })
  return { list: clone(list) }
}

// POST /api/plan 入参: { elderId, medicineId, times[], startDate, endDate, enabled, note }
// 返回: plan 对象
function planCreate(data) {
  data = data || {}
  const med = findMedicine(data.medicineId)
  if (!med) throw new Error('未找到该药品，请先录入药品')
  assertMedicineWrite(data, data.medicineId)
  // 家庭药箱里同一味药可以给多位家人吃（各自一条计划，2026-11-03）：
  // 计划必须按 (elderId, medicineId) 定位，不能再只按 medicineId 复用别人的计划。
  const elderId = data.elderId || med.elderId || ''
  if (!elderId) throw new Error('请先选择这味药给谁吃')
  if (!findElder(elderId)) throw new Error('未找到该老人档案')
  assertElderWrite(data, elderId)
  // 一条药品对同一位家人只应有一条计划：已存在就按「改时间点」处理（version 自增 + 旧版本归档），
  // 否则今天这个药会在老人端出现两行（用户反馈 4 的现场就是新增药品后重复建计划）。
  const exist = (db.plans || []).filter(function (p) {
    return String(p.elderId || '') === String(elderId || '') && String(p.medicineId || '') === String(med.id || '')
  })[0]
  if (exist) {
    const times = Array.isArray(data.times) && data.times.length ? normalizeTimes(data.times) : (exist.times || [])
    const before = (exist.times || []).join('/')
    const after = times.join('/')
    if (before !== after) {
      db.planVersions = db.planVersions || []
      db.planVersions.push({
        id: genId('planver'),
        planId: exist.id,
        version: exist.version || 1,
        times: (exist.times || []).slice(),
        archivedAt: Date.now()
      })
      exist.times = times
      exist.version = (exist.version || 1) + 1
    }
    if (data.enabled !== undefined) {
      exist.enabled = !!data.enabled
      exist.status = exist.enabled ? 'active' : 'stopped'
    }
    if (data.note !== undefined) exist.note = data.note
    exist.updatedAt = Date.now()
    pushAudit('plan', exist.id, data.operatorName, before === after ? [] : [{ field: 'times', from: before, to: after }])
    saveState()
    return clone(exist)
  }
  const now = Date.now()
  const plan = {
    id: genId('plan'),
    elderId: elderId,
    medicineId: med.id,
    times: Array.isArray(data.times) && data.times.length ? data.times.slice() : ['08:00'],
    startDate: data.startDate || dateStr(new Date()),
    endDate: data.endDate || '',
    enabled: data.enabled !== false,
    status: data.enabled === false ? 'stopped' : 'active',
    version: 1,
    note: data.note || '',
    createdAt: now,
    updatedAt: now
  }
  db.plans.push(plan)
  saveState()
  return clone(plan)
}

// PUT /api/plan/:id 部分字段 → plan 对象
function planUpdate(data, params) {
  data = data || {}
  assertLoggedIn(data)
  const plan = findPlan(params.id)
  if (!plan) throw new Error('未找到该用药计划')
  assertPlanWrite(data, params.id)
  const changes = []
  const fields = ['startDate', 'endDate', 'note']
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(plan[f]) !== String(data[f])) changes.push({ field: f, from: plan[f], to: data[f] })
    plan[f] = data[f]
  })
  if (Array.isArray(data.times)) {
    const times = normalizeTimes(data.times)
    if (!times.length) throw new Error('请至少保留一个服用时间')
    const before = (plan.times || []).join('/')
    const after = times.join('/')
    if (before !== after) {
      // F-C01：时间点改动后 version 自增，旧版本归档不删除、可查
      db.planVersions = db.planVersions || []
      db.planVersions.push({
        id: genId('planver'),
        planId: plan.id,
        version: plan.version || 1,
        times: (plan.times || []).slice(),
        archivedAt: Date.now()
      })
      changes.push({ field: 'times', from: before, to: after })
      plan.times = times
      plan.version = (plan.version || 1) + 1
    }
  }
  if (data.enabled !== undefined) {
    const enabled = !!data.enabled
    if (!!plan.enabled !== enabled) {
      changes.push({ field: 'status', from: enabled ? 'stopped' : 'active', to: enabled ? 'active' : 'stopped' })
      plan.enabled = enabled
      plan.status = enabled ? 'active' : 'stopped'
      // 用户自己按的暂停/恢复要留痕：后续"改药时间"不能把它悄悄翻回来
      plan.pausedBy = enabled ? '' : 'user'
    }
  }
  plan.updatedAt = Date.now()
  // 与 cloud 同口径（2026-11-03）：计划改了时间，药品上的 times 一起改。
  // 否则 medicineUpdate 用药品旧 times 回灌计划，时间会被悄悄改回去。
  if (Array.isArray(data.times)) {
    const med = findMedicine(plan.medicineId)
    if (med && (med.times || []).join('/') !== (plan.times || []).join('/')) {
      med.times = (plan.times || []).slice()
      med.updatedAt = Date.now()
    }
  }
  pushAudit('plan', plan.id, data.operatorName, changes)
  saveState()
  return clone(plan)
}

// ---------- 业务域：record 服药记录 ----------
// POST /api/record/confirm 三动作确认（已吃/稍后/跳过）
// 入参: { planId, scheduledAt, action: 'taken'|'snooze'|'skipped', idempotencyKey }
// 返回: { recordId, status, quotaBack, nextRemindAt }
// status 口径与 plan/today 一致：taken | snoozed | skipped（存储与入参统一为
// taken | snooze | skipped）
// 幂等：同键（默认 elderId:planId:yyyyMMdd:时段）重复提交不重复记账
function recordConfirm(data) {
  data = data || {}
  assertLoggedIn(data)
  const plan = findPlan(data.planId)
  if (!plan) throw new Error('未找到该用药计划')
  assertPlanWrite(data, data.planId)
  // 额度按家庭分片：这一顿的额度回补/撤销记在**档案归属**那个家庭名下
  const quotaUid = ownerUidOfElder(plan.elderId)
  const action = data.action
  // 撤销：把这一顿恢复成「待吃」——删掉记录并撤销它的副作用（额度回补 / 库存扣减）。
  // 老人点错方向（本来想「跳过」结果点成「已吃」）时需要一个回到起点的出口。
  // 必须放在动作白名单之前判定，否则 'undo' 会被当成非法动作挡掉。
  if (action === 'undo') {
    const key0 = String(data.idempotencyKey || '')
    const old = key0 ? findRecordByKey(key0) : null
    // 找不到记录就**如实报错**（2026-11-03）：旧写法返回 undone:true 但什么都没做，
    // 调用方会以为撤销成功，界面提示"已撤销"而计划仍显示已吃。
    if (!old) throw new Error('没有找到要撤销的记录（可能已经撤销过了）')
    revertTakenEffects(old, quotaUid)
    db.records = db.records.filter(function (r) {
      return r.id !== old.id
    })
    saveState()
    return { recordId: '', status: 'pending', quotaBack: 0, nextRemindAt: null, undone: true }
  }
  if (action !== 'taken' && action !== 'snooze' && action !== 'skipped') {
    throw new Error('无效操作')
  }
  // scheduledAt 必须走唯一解析口径（切分 + 值域校验 + HH:mm 归一化）：
  // 非法输入抛可读错误，绝不写出一条永远匹配不上的记录（t9 A/B、round 2 R1/R3/R4）。
  const when = parseScheduledAt(data.scheduledAt)
  const date = when.date
  const slot = when.slot
  // 归属校验（round 2 R2）：这一顿必须真的属于这个计划。
  // 可达路径=家人在子女端把时间点改了、老人端还拿着旧时段就点了「已经吃」——
  // 以前照样 code:0/taken、落一条 plan/today 永远不会认账的记录，还顺手扣了库存。
  // 现在直接拒（不落库、不扣库存、不回补额度），让老人换一屏再点。
  const planSlots = (plan.times || []).map(normalizeSlot).filter(function (t) { return !!t })
  if (planSlots.indexOf(slot) === -1) {
    throw new Error('这个时间点不在用药计划里（' + slot + '）：请退出重进页面后再点一次')
  }
  const scheduledAt = date + ' ' + slot
  const key = String(data.idempotencyKey || [plan.elderId, plan.id, date, slot].join(':'))
  const dup = findRecordByKey(key)
  if (dup) {
    // 同一条记录、同一个幂等键下的动作变化一律走「更正」：
    //   · 「稍后」是未确认的暂存态，老人最终点了已吃/跳过时要落地（否则这顿药永远记不上）；
    //   · 老人点错（已吃点成跳过、漏服其实吃了）也要能改回来（用户反馈 6）。
    // 更正 = 先撤销旧动作的副作用，再应用新动作的副作用；动作相同则纯幂等返回，不重复记账。
    if (dup.action !== action) {
      const wasRefunded = !!dup.quotaRefunded
      revertTakenEffects(dup, quotaUid)
      dup.action = action
      dup.takenAt = Date.now()
      dup.revisedAt = Date.now()
      let reviseBack = 0
      if (action === 'taken') {
        applyTakenEffects(dup, quotaUid)
        reviseBack = dup.quotaRefunded && !wasRefunded ? QUOTA_TAKEN_BACK : 0
      }
      if (action === 'snooze') {
        const st = toDate(dup.scheduledAt)
        if (st) dup.nextRemindAt = dateTimeStr(addMinutes(st, SNOOZE_MIN))
      }
      saveState()
      return {
        recordId: dup.id,
        status: outwardStatus(action),
        quotaBack: reviseBack,
        nextRemindAt: dup.nextRemindAt || null,
        revised: true
      }
    }
    const dupStatus = outwardStatus(dup.action)
    return { recordId: dup.id, status: dupStatus, quotaBack: 0, nextRemindAt: null }
  }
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
    takenAt: Date.now(),
    createdAt: Date.now()
  }
  db.records.push(rec)
  let quotaBack = 0
  let nextRemindAt = null
  if (action === 'taken') {
    quotaBack = QUOTA_TAKEN_BACK
    // F-E01：仅「已吃」扣 1 个 per_dose_qty（稍后/跳过不扣），同一条记录只扣一次
    applyTakenEffects(rec, quotaUid)
  } else if (action === 'snooze') {
    const st = toDate(scheduledAt)
    if (st) nextRemindAt = dateTimeStr(addMinutes(st, SNOOZE_MIN))
  }
  // 延迟时间要随记录落库：老人端首页刷新后仍要显示「几点再提醒」，
  // 只放在返回值里的话，重进页面就查不到这条「稍后」的到期时间了。
  if (nextRemindAt) rec.nextRemindAt = nextRemindAt
  saveState()
  const status = outwardStatus(action)
  return { recordId: rec.id, status: status, quotaBack: quotaBack, nextRemindAt: nextRemindAt }
}

// GET /api/record/list 入参: { elderId, date? } → { list: [record] }（归属：按 elderId 校）
function recordList(data) {
  data = data || {}
  assertElderRead(data, data.elderId)
  // 非法/缺失日期 = 不过滤（t21 根因 B）：以前 `data.date && ...` 会把字面量 'undefined'
  // 当成过滤条件，于是「按日查记录」返回空列表——同一批坏参数把两处入口一起打穿。
  const date = queryDateOrEmpty(data.date)
  let list = db.records.filter(function (r) {
    if (r.elderId !== data.elderId) return false
    // 日期过滤与 plan/today 同一归属口径（recordDayOf）：无日期坏记录按它自己的
    // 时间戳归日 —— 这样「按日查记录」和「今日清单」看到的是同一天（round 2 R5）
    if (date && recordDayOf(r) !== date) return false
    return true
  })
  list = list.slice().sort(function (a, b) {
    return b.createdAt - a.createdAt
  })
  return { list: clone(list) }
}

// ---------- 业务域：notify 通知 / 额度 / 设置 ----------
// 漏服派生：T+30 未确认的时间点 → 生成漏服通知（幂等：通知 id 固定）
function deriveMissed() {
  const now = Date.now()
  const today = dateStr(new Date())
  db.plans.forEach(function (plan) {
    if (!plan.enabled) return
    if (plan.startDate && plan.startDate > today) return
    if (plan.endDate && plan.endDate < today) return
    const med = findMedicine(plan.medicineId)
    // 药品已删的计划不再派生「未知药品 未确认」（与 cloud 同口径）
    if (!med) return
    const yesterday = dateStr(new Date(Date.now() - 24 * 60 * 60 * 1000))
    ;[yesterday, today].forEach(function (day) {
    plan.times.forEach(function (time) {
      const scheduled = toDate(day + ' ' + time)
      if (!scheduled) return
      const ageMin = (now - scheduled.getTime()) / 60000
      if (ageMin <= MISSED_MIN) return
      // 6 小时窗口只约束"昨天"那趟（覆盖跨零点）；今天不设上限（与 cloud 同口径）
      if (day !== today && ageMin > 6 * 60) return
      // 已确认（已吃/跳过）不再派生；「稍后」属于未确认，T+30 仍要判漏服
      // 认账口径与 plan/today、record/list 完全一致（findRecord → recordMatches →
      // recordDayOf）：无日期坏记录只有它自己的时间戳落在今天才算今天这一顿，
      // 因此**不会**再把今天的漏服派生永久挡掉（round 2 R5 修的跨天副作用）。
      const rec = findRecord(plan.id, day, time)
      if (rec && rec.action !== 'snooze') return
      const id = 'missed-' + plan.id + '-' + day + '-' + time.replace(':', '')
      if (findNotify(id)) return
      // 漏服补偿 k（基线 §4 额度模型）：补偿必须挂在「这一次成功派生」上，
      // 固定的通知 id 同时充当幂等键——重复打开通知列表不会再补第二次。
      // 额度按家庭分片：补偿记到**该计划所属家庭**名下（否则 A 家的漏服会给 B 家补额度）。
      const quota = ensureQuota(ownerUidOfElder(plan.elderId))
      const credited = Math.min(QUOTA_MISSED_BACK, Math.max(0, quota.total - quota.remaining))
      quota.remaining = Math.min(quota.total, quota.remaining + QUOTA_MISSED_BACK)
      db.notifies.push({
        id: id,
        elderId: plan.elderId,
        type: 'missed',
        title: '漏服提醒',
        content: (med ? med.name : '药品') + ' ' + time + ' 未确认，请及时联系老人',
        quotaBack: credited,
        createdAt: now,
        read: false
      })
    })
    })
  })
}

// 库存 / 临期 / 过期派生（F-E01 告警、F-E02 过期提示）：
// 幂等键 = 库存条目 + 当天 + 告警类型；同一天内重复打开通知列表不会重复生成，
// 补药或换新药后当天也不再生成同一条（跨天自然重算）。
function deriveStock() {
  const now = Date.now()
  const today = dateStr(new Date())
  const ALERTS = [
    { key: 'expired', tail: '可能已经过期，请与医生或药师确认还能不能吃，并及时更换' },
    { key: 'expiring', tail: '快到期了，请留意有效期' },
    { key: 'low', tail: '库存不足，建议尽快补药' }
  ]
  // 家庭级库存没有 elderId：通知要挂到"正在吃这个药的第一位家人"身上，
  // 否则站内通知没有归属、谁都看不到（2026-11-03）。
  const firstEaterOf = {}
  ;(db.plans || []).forEach(function (p) {
    if (!p || !p.medicineId || !p.elderId) return
    if (p.enabled === false) return
    // String 口径（2026-11-04）：数字型 medicineId 的时候这里建不出 key，
    // 家庭级库存就找不到"正在吃的人"，库存告警直接整条不生成。
    const pk = String(p.medicineId)
    if (!firstEaterOf[pk]) firstEaterOf[pk] = p.elderId
  })
  // 一药一条再派生（2026-11-04 修）：改家庭级之前按档案分裂的库存会让同一个药留下多条，
  // 原样遍历会给同一味药各写一条「库存不足」，通知页出现两条一模一样的告警。
  // 读接口与写接口都已收敛，这里也必须用同一个口径，否则用户看到的是"改完了还是两条"。
  uniqueInventories(db.inventories, '').forEach(function (item) {
    const row = decorateInventory(item)
    const med = findMedicine(item.medicineId)
    const alertElderId = item.elderId || firstEaterOf[String(item.medicineId || '')] || ''
    if (!alertElderId) return // 没分配给任何人：库存告急也不该提醒（没人吃）
    const flags = { expired: row.expired, expiring: row.expiring, low: row.low }
    ALERTS.forEach(function (alert) {
      if (!flags[alert.key]) return
      const id = 'stock-' + item.id + '-' + today + '-' + alert.key
      if (findNotify(id)) return
      let content = (med ? med.name : '药品') + ' ' + alert.tail
      if (alert.key === 'low') {
        content += '（剩 ' + row.stock + ' ' + (row.unit || '片') + '，低于提醒阈值 ' + row.lowThreshold + '）'
      } else {
        content += '（有效期至 ' + (row.expiredAt || '未填写') + '）'
      }
      db.notifies.push({
        id: id,
        elderId: alertElderId,
        type: 'low_stock',
        title: alert.key === 'expired' ? '药品过期提醒' : '库存提醒',
        content: content,
        createdAt: now,
        read: false
      })
    })
  })
}

// GET /api/notify/list 入参: { elderId?, type? } → { list: [{ id, elderId, type, title, content, quotaBack?, createdAt, read }] }
// 归属：带 elderId 就校；**不带也必须收敛**（否则留空入参即可读到所有家庭的通知标题/正文）
function notifyList(data) {
  data = data || {}
  assertElderRead(data, data.elderId)
  const owned = data.elderId ? null : ownedElderIds(data)
  deriveMissed()
  deriveStock()
  deriveVisits()
  const elderId = data.elderId
  const type = data.type
  let list = db.notifies.filter(function (n) {
    if (elderId && n.elderId !== elderId) return false
    if (owned && owned.indexOf(n.elderId) === -1) return false
    if (type && n.type !== type) return false
    return true
  })
  list = list.slice().sort(function (a, b) {
    return b.createdAt - a.createdAt
  })
  return { list: clone(list) }
}

// POST /api/notify/read 入参: { ids: [] } → { success: true }
function notifyRead(data) {
  data = data || {}
  const ids = Array.isArray(data.ids) ? data.ids : []
  // 逐条校验归属：批量操作里只要有一条不属于当前操作者，就整批拒绝（不做部分成功，
  // 否则前端会以为「都标了」，实际漏了几条还查不出来）
  if (authz.enforce()) {
    ids.forEach(function (nid) { assertNotifyWrite(data, nid) })
  }
  db.notifies.forEach(function (n) {
    if (ids.indexOf(n.id) > -1) n.read = true
  })
  saveState()
  return { success: true }
}

// POST /api/notify/handle 入参: { id, handled: 'useful'|'useless' } → { success, handled }
// F-F05「子女通知有效率」的标记动作：被标记为「有用」的条数 / 通知总条数。
// 标记本身也落库（重进页面仍是标记后的状态），但指标一律从埋点流水复算，不读这里的字段。
function notifyHandle(data) {
  data = data || {}
  const handled = data.handled === 'useless' ? 'useless' : 'useful'
  assertLoggedIn(data)
  const target = findNotify(data.id)
  if (!target) throw new Error('未找到该条通知')
  assertNotifyWrite(data, data.id)
  target.handled = handled
  target.handledAt = Date.now()
  saveState()
  return { success: true, handled: handled, id: target.id }
}

// POST /api/notify/remind-me 「给我发提醒」：消耗额度 2，立即下发站内高亮提醒
// 入参: { elderId, planId?, medicineId? }
// 返回: { quotaBefore, quotaAfter, delivered, nextAvailableAt }
function notifyRemindMe(data) {
  data = data || {}
  if (!findElder(data.elderId)) throw new Error('未找到该老人档案')
  assertElderWrite(data, data.elderId)
  // 额度记在**档案归属**那个家庭名下（多家庭：各花各的，互不抢）
  const quotaUid = ownerUidOfElder(data.elderId)
  const quota = ensureQuota(quotaUid)
  const quotaBefore = quota.remaining
  if (quotaBefore < REMIND_ME_COST) {
    throw new Error('今日提醒额度已用完，明天自动恢复')
  }
  quota.remaining = quotaBefore - REMIND_ME_COST
  const nextAvailableAt = quota.remaining < REMIND_ME_COST ? dateTimeStr(new Date(quota.resetAt)) : null
  db.notifies.unshift({
    id: genId('notify'),
    elderId: data.elderId,
    type: 'remind_me',
    title: '提醒已送达',
    content: '已向老人再次发送用药提醒，请留意确认情况',
    createdAt: Date.now(),
    read: false
  })
  saveState()
  return {
    quotaBefore: quotaBefore,
    quotaAfter: quota.remaining,
    delivered: true,
    // 本地形态没有微信推送：送达通道 = 站内（老人端今日页横幅）。
    // 说清 channel，页面才能说真话（见 cloud/handlers.js 同名注释）。
    channel: 'inapp',
    nextAvailableAt: nextAvailableAt
  }
}

// GET /api/notify/quota → { remaining, total, resetAt, nextAvailableAt }
// 按家庭：优先档案归属，其次调用者身份（与 cloud 同口径）
function notifyQuota(data) {
  data = data || {}
  const quota = ensureQuota(quotaUidFor(data))
  return {
    remaining: quota.remaining,
    total: quota.total,
    resetAt: dateTimeStr(new Date(quota.resetAt)),
    nextAvailableAt: quota.remaining >= REMIND_ME_COST ? null : dateTimeStr(new Date(quota.resetAt))
  }
}

// ---------- 订阅消息：记录用户同意的次数（与 cloud/handlers.js 同口径）----------
// 本地形态没有真微信登录，所以 hasOpenid 恒为 false、也永远发不出推送 —— 这是**如实**的：
// 本地就是不能推。计数逻辑与云端一致，好让两层的接口契约与页面行为可以对照验证。
function notifySubscribe(data) {
  data = data || {}
  assertLoggedIn(data)
  const cfg = config.SUBSCRIBE || {}
  const tmplCfg = cfg.TEMPLATES || {}
  const whitelist = Object.keys(tmplCfg).map(function (k) { return String(tmplCfg[k] || '') }).filter(Boolean)
  const max = Number(cfg.MAX_PER_TEMPLATE) || 5
  const uid = authz.userIdOf(data && data.__token) || ''
  const results = data.results || {}
  const accepted = Array.isArray(data.accepted)
    ? data.accepted.map(String)
    : Object.keys(results).filter(function (k) { return String(results[k]) === 'accept' })
  // 「总是保持以上选择，不再询问」（ban）也要记（2026-11-03 与 cloud 对齐）：
  // 用户在微信弹窗里勾了"拒绝且不再问"，服务端必须把该模板配额清零并打 blockedAt，
  // 否则配额发放侧还记着旧账，本地演示与云端行为不一致。
  const banned = Object.keys(results).filter(function (k) { return String(results[k]) === 'ban' })
  db.subscriptions = db.subscriptions || {}
  const applied = []
  accepted.forEach(function (tmplId) {
    if (whitelist.indexOf(tmplId) === -1) return
    const id = uid + ':' + tmplId
    const row = db.subscriptions[id] || {}
    const remaining = Math.min(max, (Number(row.remaining) || 0) + 1)
    db.subscriptions[id] = {
      id: id, userId: uid, templateId: tmplId, remaining: remaining,
      lastAcceptAt: Date.now(), lastSendAt: Number(row.lastSendAt) || 0, blockedAt: 0
    }
    applied.push({ templateId: tmplId, remaining: remaining })
  })
  banned.forEach(function (tmplId) {
    if (whitelist.indexOf(tmplId) === -1) return
    const id = uid + ':' + tmplId
    db.subscriptions[id] = {
      id: id, userId: uid, templateId: tmplId, remaining: 0,
      lastAcceptAt: 0, lastSendAt: 0, blockedAt: Date.now()
    }
  })
  saveState()
  return { ok: true, configured: whitelist.length > 0, applied: applied }
}

function notifySubscribeState(data) {
  data = data || {}
  assertLoggedIn(data)
  const cfg = config.SUBSCRIBE || {}
  const tmplCfg = cfg.TEMPLATES || {}
  const uid = authz.userIdOf(data && data.__token) || ''
  db.subscriptions = db.subscriptions || {}
  const templates = Object.keys(tmplCfg).map(function (key) {
    const tmplId = String(tmplCfg[key] || '')
    if (!tmplId) return { key: key, configured: false, templateId: '', remaining: 0 }
    const row = db.subscriptions[uid + ':' + tmplId] || {}
    return { key: key, configured: true, templateId: tmplId, remaining: Number(row.remaining) || 0 }
  })
  return {
    configured: templates.some(function (t) { return t.configured }),
    hasOpenid: false, // 本地无微信登录：不能推就是不能推
    templates: templates
  }
}

function defaultSettings(elderId) {
  if (!db.settings[elderId]) {
    db.settings[elderId] = {
      keyMedInstant: true,
      keyMedDailyLimit: (config.REMINDER && config.REMINDER.KEY_MED_DAILY_LIMIT) || 3
    }
  }
  return db.settings[elderId]
}

// GET /api/notify/settings 入参: { elderId } → { keyMedInstant, keyMedDailyLimit }
// 归属：带 elderId 就校；不带则取**自己名下**的第一份档案（以前取全库第一条 = 跨家庭串味）
function notifySettingsGet(data) {
  data = data || {}
  assertElderRead(data, data.elderId)
  const elderId = data.elderId || firstOwnedElderId(data)
  return clone(defaultSettings(elderId))
}

// PUT /api/notify/settings 入参: { elderId, keyMedInstant?, keyMedDailyLimit? } → settings
function notifySettingsPut(data) {
  data = data || {}
  const elderId = data.elderId || firstOwnedElderId(data)
  assertElderWrite(data, elderId)
  const settings = defaultSettings(elderId)
  if (data.keyMedInstant !== undefined) settings.keyMedInstant = !!data.keyMedInstant
  if (data.keyMedDailyLimit !== undefined) settings.keyMedDailyLimit = Number(data.keyMedDailyLimit)
  saveState()
  return clone(settings)
}

// ---------- 全局功能开关（后台管理端）----------
// GET /api/app/settings —— 客户端只读。
// 只回开关本身；「语音合成到底可不可用」由服务端按 AI 配置另算（server.js / cloud/app.js
// 会在响应里补 ttsReady），mock 模式没有真实合成能力，因此客户端拿到的一定不含 ttsReady。
function appSettingsGet() {
  return clone(Object.assign({ ttsEnabled: true }, db.appSettings || {}))
}

// PUT /api/app/settings —— 后台写开关。
// 安全边界在 server.js / cloud/app.js：必须带 ADMIN_TOKEN（本地回环地址可免），
// 这个 handler 本身不对外暴露成公开路由。
function appSettingsPut(data) {
  data = data || {}
  if (!db.appSettings) db.appSettings = { ttsEnabled: true }
  if (data.ttsEnabled !== undefined) db.appSettings.ttsEnabled = !!data.ttsEnabled
  saveState()
  return clone(db.appSettings)
}

// POST /api/tts —— 演示环境没有语音合成。
// 明确报错让页面回落到「文字稿」，而不是返回一段假音频让老人以为真在播报。
function ttsSpeak() {
  throw new Error('这台手机暂时念不出来，下面的文字就是回答')
}

// ---------- 通用：审计留痕 / 数值与日期校验（F-A03 / F-E01 / F-C01） ----------
// F-A03：修改任一字段都要留痕（updated_at + 操作人），且服务端能查到修改前后值。
function pushAudit(entity, entityId, by, changes) {
  const list = (changes || []).filter(function (c) {
    return String(c.from) !== String(c.to)
  })
  if (!list.length) return
  db.audits = db.audits || []
  db.audits.push({
    id: genId('audit'),
    entity: entity,
    entityId: entityId,
    operatorName: by || '子女',
    at: Date.now(),
    changes: list
  })
}

// 非负数值校验：支持 0.5 步进（F-E01「扣减 1 个 per_dose_qty，支持 0.5 步进」）
function toHalfStep(value) {
  const n = Number(value)
  if (!isFinite(n) || n < 0) return null
  if (Math.round(n * 2) !== n * 2) return null
  return n
}

// 有效期：支持 YYYY-MM-DD 与只到月份的 YYYY-MM（按该月最后一天算，F-E01）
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
    return { ok: true, norm: dateStr(last), date: last }
  }
  return { ok: false, norm: '', date: null }
}

// 复诊时间：日期必填、时间可空（F-E03「允许只写去医院」）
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

// 每次剂量：从录入原文里取前导数字（取不到按 1）。剂量原文全程不改写、不做换算（F-C01）
function perDoseQty(med) {
  const m = String((med && med.dose) || '').match(/(\d+(?:\.\d+)?)/)
  const n = m ? Number(m[1]) : 1
  return isFinite(n) && n > 0 ? n : 1
}

// 默认告警阈值 = 3 天量（F-E01：余量告警阈值默认「剩余 ≤ 3 天量」）
// eaterCount = 该药启用中的计划数：家里几个人吃，日耗就是几倍（2026-11-03：共享药阈值不该还按单人算）
function defaultLowThreshold(med, eaterCount) {
  const times = (med && med.times && med.times.length) || 1
  const eaters = Math.max(1, Number(eaterCount) || 1)
  return Math.max(1, Math.ceil(perDoseQty(med) * times * eaters * 3))
}

// 时间点合法性（值域硬校验，全仓唯一实现，计划写入侧 normalizeTimes 与 record 写库/匹配侧共用）：
// '08:00' ✓；'8:00' ✗（未补前导零）、'25:00'/'08:60'/'99:99' ✗，空/非字符串 ✗
function validTimeSlot(t) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(t || ''))
}

function normalizeTimes(times) {
  const uniq = []
  ;(Array.isArray(times) ? times : []).forEach(function (t) {
    const v = String(t || '').trim()
    if (validTimeSlot(v) && uniq.indexOf(v) === -1) uniq.push(v)
  })
  return uniq.sort()
}

// 「已吃」的副作用（额度回补 + 库存扣减）抽成一对可撤销函数：
// 老人点错、事后更正时要能先撤销再重放，否则额度与库存会被算两次。
function applyTakenEffects(rec, uid) {
  if (!rec) return
  if (!rec.quotaRefunded) {
    rec.quotaRefunded = true
    const quota = ensureQuota(uid)
    quota.remaining = Math.min(quota.total, quota.remaining + QUOTA_TAKEN_BACK)
  }
  deductStock(rec)
}

function revertTakenEffects(rec, uid) {
  if (!rec) return
  if (rec.quotaRefunded) {
    rec.quotaRefunded = false
    const quota = ensureQuota(uid)
    quota.remaining = Math.max(0, quota.remaining - QUOTA_TAKEN_BACK)
  }
  if (rec.stockDeducted) {
    rec.stockDeducted = false
    const med = findMedicine(rec.medicineId)
    // 与扣减（deductStock）**同一个选取口径**（2026-11-04 修）：家庭级库存 elderId=''，
    // 旧写法要求 i.elderId === rec.elderId 恒为假 → 扣得到、回补不到，撤销后库存越用越少。
    const inv = pickInventoryFor(inventoriesOfMedicine(rec.medicineId), rec.elderId)
    if (inv && inv.stock !== '' && inv.stock !== null && inv.stock !== undefined) {
      inv.stock = Number(inv.stock) + perDoseQty(med)
      inv.updatedAt = Date.now()
    }
  }
}

// 仅「已吃」扣减库存（F-E01）：扣 per_dose_qty，下限 0，同一记录只扣一次；
// 触底时给子女端一条「建议盘点一次」的提示（不在老人端出现）。
function deductStock(rec) {
  if (!rec || rec.stockDeducted) return null
  rec.stockDeducted = true
  const med = findMedicine(rec.medicineId)
  // 库存是家庭级的（2026-11-03）：按药品找那一条，不再要求 elderId 相同。
  // 老数据里同一药可能有按档案分开的多条，优先取与记录同一 elderId 的那条。
  const inv = pickInventoryFor(inventoriesOfMedicine(rec.medicineId), rec.elderId)
  if (!inv) return null
  if (inv.stock === '' || inv.stock === null || inv.stock === undefined) return null
  const after = Math.max(0, Number(inv.stock) - perDoseQty(med))
  inv.stock = after
  inv.updatedAt = Date.now()
  if (after === 0) {
    const id = 'stock-empty-' + inv.id + '-' + dateStr(new Date())
    if (!findNotify(id)) {
      db.notifies.push({
        id: id,
        elderId: rec.elderId,
        type: 'low_stock',
        title: '库存已扣到 0',
        content: (med ? med.name : '药品') + ' 的库存已扣减到 0：记录和实际可能不一致，建议盘点一次',
        createdAt: Date.now(),
        read: false
      })
    }
  }
  return after
}

// ---------- 给 AI 用的档案上下文（与 cloud/handlers.js 的 elderContextForAI 同形）----------
//
// 为什么本地也要这一层（S4 两层一致性门禁）：
//   ① 两个数据层的归属校验必须**逐一对应**，云侧新增一处读校验而不在 mock 侧对应，
//      门禁会（正确地）报"两层不一致"；
//   ② 本地真后端（backend/server.js）配了 AI key 时也走真模型，同样需要"先校验归属再喂档案"，
//      否则本地形态就成了一条绕过归属的旁路。
// 返回形状与 cloud 侧完全一致（两处必须同形，改一处要改两处）。
function elderContextForAI(data) {
  data = data || {}
  const elderId = data.elderId
  if (!elderId) return null
  assertElderRead(data, elderId)
  const elder = findElder(elderId)
  if (!elder) return null
  const meds = (db.medicines || []).filter(function (m) { return m.elderId === elderId })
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

// ---------- 业务域：inventory 库存与有效期 ----------
function decorateInventory(item) {
  const med = findMedicine(item.medicineId)
  const out = clone(item)
  out.medicineName = med ? med.name : '未知药品'
  // 药品已删、库存还在（只能来自删除链路失败或迁移留下的残缺数据）：
  // 页面上要能认出来并给删除入口，否则这条永远清不掉（2026-11-04）
  out.orphaned = !med
  // 留空合法（F-E01）：没填余量 = 未管理库存，不参与扣减与余量告警（有效期告警仍然生效）
  out.managed = out.stock !== '' && out.stock !== null && out.stock !== undefined && isFinite(Number(out.stock))
  out.low = out.managed && Number(out.stock) <= Number(out.lowThreshold)
  const exp = toDate(out.expiredAt)
  // 过期与临期互斥：已过期的药不该再按「30 天内到期」处理（F-E02 要求置灰并显示 T9）
  out.expired = !!exp && exp.getTime() < Date.now()
  out.expiring = !!exp && !out.expired && exp.getTime() - Date.now() <= EXPIRE_SOON_DAYS * 24 * 60 * 60 * 1000
  return out
}

// POST /api/inventory 录入 / 补齐库存（同一药品只有一条库存，重复提交按更新处理）
// 入参: { medicineId, stock?, unit?, lowThreshold?, expiredAt?, operatorName? }
// 家庭级（2026-11-03，与 cloud 同口径）：一盒药谁吃都从这盒扣，不再按档案分裂成多份。
// 返回: item 对象（含 managed/low/expiring/expired）
function inventoryCreate(data) {
  data = data || {}
  const med = findMedicine(data.medicineId)
  if (!med) throw new Error('未找到该药品，无法录入库存')
  assertMedicineWrite(data, med.id)
  const fam = ownedFamilies(data)
  const ownerId = medicineOwnerId(med) || familyOwnerOf(data, fam)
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
    threshold = defaultLowThreshold(med, activeEaterCount(med.id))
  }
  // 唯一性：同一家庭同一种药只有一条库存（老数据可能按 elderId 分开，这里一并收拢）
  // 用 String() 比较（2026-11-04，与读接口 uniqueInventories 同口径）：历史数据里
  // medicineId 有字符串也有数字，严格 === 会漏掉数字型旧行 → 新建出一条重复库存，
  // 而列表页按 String 口径只显示其中一条，两边的数字又对不上了。
  const dupRows = (db.inventories || []).filter(function (i) {
    return String(i.medicineId || '') === String(med.id) && inMyFamily(i, fam)
  })
  // 保留哪一条必须与**读接口/扣减**同一个口径（2026-11-04 修）：
  // 旧写法取 dupRows[0]，而列表页显示的是 pickInventoryFor 挑出来的那条 ——
  // 两条不是同一条时，用户改的会是看不见的那条，眼前这条被删掉。
  const existing = pickInventoryFor(dupRows) || null
  // 历史脏数据（改家庭级之前按档案分裂的多条）：保留一条，其余合并掉，
  // 否则扣减只落第一条、另一个页面显示另一条，数字永远对不上（2026-11-03）。
  // 被合并掉的旧行派生过的「库存不足/已过期」通知也要一起清（2026-11-04，与 update 同口径）：
  // 只删行不清通知，通知页会留着一条点进去什么也没有的死链，而且删药级联只认现存 id，
  // 这些通知就永久清不掉了。
  const droppedPrefixes = []
  for (let i = 0; i < dupRows.length; i += 1) {
    if (!existing || dupRows[i].id === existing.id) continue
    droppedPrefixes.push('stock-' + dupRows[i].id + '-')
    droppedPrefixes.push('stock-empty-' + dupRows[i].id + '-')
    db.inventories = (db.inventories || []).filter(function (x) { return x.id !== dupRows[i].id })
  }
  if (droppedPrefixes.length && db.notifies && db.notifies.length) {
    db.notifies = db.notifies.filter(function (n) {
      const nid = String(n.id || '')
      return !droppedPrefixes.some(function (p) { return nid.indexOf(p) === 0 })
    })
  }
  if (existing) {
    const changes = []
    const next = { stock: stock, unit: data.unit || existing.unit || med.unit || '片', lowThreshold: threshold, expiredAt: expire.norm }
    existing.ownerId = ownerId
    Object.keys(next).forEach(function (f) {
      if (String(existing[f]) !== String(next[f])) changes.push({ field: f, from: existing[f], to: next[f] })
      existing[f] = next[f]
    })
    existing.updatedAt = Date.now()
    pushAudit('inventory', existing.id, data.operatorName, changes)
    // 不改 id（调用方可能正拿着它），历史 random id 交给迁移脚本
    saveState()
    return decorateInventory(existing)
  }
  const item = {
    id: inventoryDocId(ownerId, med.id),
    ownerId: ownerId,
    // 家庭级库存不绑档案；老读法按 elderId 查的地方仍能命中（空串 = 无归属）
    elderId: '',
    medicineId: med.id,
    stock: stock,
    unit: data.unit || med.unit || '片',
    lowThreshold: threshold,
    expiredAt: expire.norm,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  db.inventories.push(item)
  pushAudit('inventory', item.id, data.operatorName, [{ field: 'created', from: '', to: '库存条目' }])
  saveState()
  return decorateInventory(item)
}

// GET /api/inventory/list 入参: { elderId? } → { list: [item] }（家庭级：全家的库存）
function inventoryList(data) {
  data = data || {}
  assertLoggedIn(data)
  if (data.elderId) assertElderRead(data, data.elderId)
  const fam = ownedFamilies(data)
  // 一药一条（2026-11-04 修）：历史脏数据可能给同一个药留了多条库存，
  // 原样返回会让药品页取一条、库存页铺多条，两页显示两个数字。
  const rows = uniqueInventories((db.inventories || []).filter(function (i) { return inMyFamily(i, fam) }))
  const list = rows.map(decorateInventory)
  return { list: list }
}

// PUT /api/inventory/:id 入参: { stock?, lowThreshold?, expiredAt? } → item 对象
function inventoryUpdate(data, params) {
  data = data || {}
  assertLoggedIn(data)
  const item = findInventory(params.id)
  if (!item) throw new Error('未找到该库存记录')
  assertInventoryWrite(data, params.id)
  const changes = []
  if (data.stock !== undefined) {
    if (data.stock === '' || data.stock === null) {
      changes.push({ field: 'stock', from: item.stock, to: '' })
      item.stock = ''
    } else {
      const n = toHalfStep(data.stock)
      if (n === null) throw new Error('库存请填 0 以上的数字，最小步进 0.5')
      changes.push({ field: 'stock', from: item.stock, to: n })
      item.stock = n
    }
  }
  if (data.lowThreshold !== undefined) {
    // 留空 = 按 3 天量自动算（2026-11-03 与 cloud 同口径）：
    // 旧写法 toHalfStep('') 会得到 0（Number('')===0），把低库存提醒悄悄关掉。
    let t
    if (data.lowThreshold === '' || data.lowThreshold === null) {
      // 与创建分支同口径：按在吃人数算
      t = defaultLowThreshold(findMedicine(item.medicineId), activeEaterCount(item.medicineId))
    } else {
      t = toHalfStep(data.lowThreshold)
      if (t === null) throw new Error('提醒阈值请填 0 以上的数字')
    }
    changes.push({ field: 'lowThreshold', from: item.lowThreshold, to: t })
    item.lowThreshold = t
  }
  if (data.expiredAt !== undefined) {
    const expire = parseExpire(data.expiredAt)
    if (!expire.ok) throw new Error('有效期请按 2026-09 或 2026-09-30 填写')
    changes.push({ field: 'expiredAt', from: item.expiredAt, to: expire.norm })
    item.expiredAt = expire.norm
  }
  if (data.unit !== undefined) item.unit = data.unit
  item.updatedAt = Date.now()
  pushAudit('inventory', item.id, data.operatorName, changes)
  // 顺手收拢历史重复行（2026-11-04，与 inventoryCreate 同口径）：
  // 改家庭级之前按档案分裂的库存会让同一个药留下好几条。读接口已经收敛成一条，
  // 但用户点「+ / -」走的是这条 update 路径 —— 只收敛读、不收敛写的话，
  // 重复行会一直躺在库里，日后再有读路径没走 uniqueInventories 就会冒出第二个数字。
  //
  // 只在**这一条就是页面上显示的那条**时才删别的（2026-11-04 保守化）：
  // 老数据里若把 inv-legacy-xxx 这种旧 id 直接拿来改，而列表显示的是家庭级正主，
  // 无条件删"其他行"会把正主删掉，用户眼前那条连同最新余量一起消失。
  if (item.medicineId) {
    // String() 比较（2026-11-04）：与读接口 uniqueInventories 同口径。
    // 历史数据里 medicineId 可能存成数字，严格 === 会认不出同一味药，
    // 于是"读时合并成一条、写时又漏掉另一条"，两边的数字再次对不上。
    const siblings = (db.inventories || []).filter(function (i) {
      return String(i.medicineId || '') === String(item.medicineId || '')
    })
    if (pickInventoryFor(siblings) === item) {
      // 合并前先记下被删掉的 id：它们派生过的「库存不足/已过期」通知也要一起清，
      // 否则通知页会留着一条指向"已经不存在的库存"的告警，点进去什么也没有，
      // 而且删药时的级联清理只认当时还存在的 id，这些通知就永久清不掉了（2026-11-04）。
      const dropped = siblings.filter(function (x) { return x.id !== item.id })
      // 这一层也要 String() 比较：上面用 String 找出了兄弟行，这里若还按严格不等过滤，
      // 数字型的旧行根本删不掉（读的时候不显示、库里始终留着，下次又冒出来）。
      db.inventories = (db.inventories || []).filter(function (x) {
        return String(x.medicineId || '') !== String(item.medicineId || '') || x.id === item.id
      })
      const prefixes = []
      dropped.forEach(function (d) {
        prefixes.push('stock-' + d.id + '-')
        prefixes.push('stock-empty-' + d.id + '-')
      })
      if (prefixes.length) {
        db.notifies = (db.notifies || []).filter(function (n) {
          const nid = String(n.id || '')
          return !prefixes.some(function (p) { return nid.indexOf(p) === 0 })
        })
      }
    }
  }
  saveState()
  return decorateInventory(item)
}

// GET /api/inventory/low-stock 入参: { elderId } → { list: [item] }（低库存 / 临期；归属：按 elderId 校）
function inventoryLowStock(data) {
  data = data || {}
  assertLoggedIn(data)
  if (data.elderId) assertElderRead(data, data.elderId)
  // 家庭级（2026-11-03，与 cloud 同口径）：低库存/临期按全家药箱算
  const fam = ownedFamilies(data)
  // 与 inventoryList 同一个收敛口径（2026-11-04）：一药一条，否则同一种药会重复告警
  const list = uniqueInventories(db.inventories.filter(function (i) {
    return inMyFamily(i, fam)
  }))
    .map(decorateInventory)
    .filter(function (i) {
      return i.low || i.expiring || i.expired
    })
  return { list: list }
}

// ---------- 业务域：visit 复诊 ----------
// DELETE /api/inventory/:id → { success: true }
// 只删这条余量记录（药品本身还在，随时可以重新录一份）。
// 为什么要给删除：用户录错药/录错数量之后，此前**没有任何删除入口**，
// 只能把数字改成 0 —— 列表里永远留一条"未管理库存"，看着像数据坏了（2026-10-26 补）。
function inventoryRemove(data, params) {
  assertInventoryWrite(data, params.id)
  const row = (db.inventories || []).filter(function (i) { return i.id === params.id })[0] || {}
  const before = (db.inventories || []).length
  db.inventories = (db.inventories || []).filter(function (i) { return i.id !== params.id })
  const removed = before - db.inventories.length
  if (!removed) throw new Error('未找到该库存记录')
  // 家庭级库存没有 elderId（2026-11-03）：改成按前缀清，否则通知永远留在列表里
  db.notifies = (db.notifies || []).filter(function (n) {
    const nid = String(n.id || '')
    return nid.indexOf('stock-' + params.id + '-') !== 0 && nid.indexOf('stock-empty-' + params.id + '-') !== 0
  })
  saveState()
  return { success: true, removed: removed }
}

// GET /api/visit/list 入参: { elderId } → { list: [visit] }（归属：按 elderId 校）
function visitList(data) {
  data = data || {}
  assertElderRead(data, data.elderId)
  const list = db.visits
    .filter(function (v) {
      return v.elderId === data.elderId
    })
    .slice()
    .sort(function (a, b) {
      return a.visitAt < b.visitAt ? -1 : 1
    })
  return { list: clone(list) }
}

// DELETE /api/visit/:id → { success: true }
// 复诊建错日期时只能改、不能删 —— 用户会把一条错记录永久留在列表里（2026-10-26 补）。
// 顺手清掉由它派生的站内通知（visit-soon-/visit-past- 前缀），否则通知点进去是一条不存在的复诊。
function visitRemove(data, params) {
  assertVisitWrite(data, params.id)
  const id = params.id
  const before = (db.visits || []).length
  db.visits = (db.visits || []).filter(function (v) { return v.id !== id })
  if (before === db.visits.length) throw new Error('未找到该复诊记录')
  db.notifies = (db.notifies || []).filter(function (n) {
    return n.id !== 'visit-soon-' + id && n.id !== 'visit-past-' + id
  })
  saveState()
  return { success: true, removed: 1 }
}

// POST /api/visit 入参: { elderId, title, visitType, hospital, visitAt, note } → visit 对象
function visitCreate(data) {
  data = data || {}
  if (!findElder(data.elderId)) throw new Error('未找到该老人档案')
  assertElderWrite(data, data.elderId)
  // F-E03：录入支持部分字段——日期必填，时间/医院/科室/项目可空，允许只写「去医院」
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
  db.visits.push(visit)
  pushAudit('visit', visit.id, data.operatorName, [{ field: 'created', from: '', to: visit.title + ' ' + visit.visitAt }])
  saveState()
  return clone(visit)
}

// PUT /api/visit/:id 部分字段 → visit 对象
function visitUpdate(data, params) {
  data = data || {}
  assertLoggedIn(data)
  const visit = findVisit(params.id)
  if (!visit) throw new Error('未找到该复诊记录')
  assertVisitWrite(data, params.id)
  const changes = []
  const fields = ['title', 'visitType', 'hospital', 'note']
  fields.forEach(function (f) {
    if (data[f] === undefined) return
    if (String(visit[f]) !== String(data[f])) changes.push({ field: f, from: visit[f], to: data[f] })
    visit[f] = data[f]
  })
  if (data.visitAt !== undefined) {
    const at = parseVisitAt(data.visitAt)
    if (!at.ok) throw new Error('请填写复诊日期，格式 2026-09-30')
    if (visit.visitAt !== at.norm) {
      changes.push({ field: 'visitAt', from: visit.visitAt, to: at.norm })
      visit.visitAt = at.norm
      visit.reminded = false
    }
  }
  if (data.done !== undefined) {
    const done = !!data.done
    if (!!visit.done !== done) {
      changes.push({ field: 'done', from: !!visit.done, to: done })
      visit.done = done
      visit.doneAt = done ? Date.now() : 0
    }
  }
  visit.updatedAt = Date.now()
  pushAudit('visit', visit.id, data.operatorName, changes)
  saveState()
  return clone(visit)
}

// 复诊派生（F-E03）：前 3 天提醒一次；逾期未标记只提示一次「要不要记一下结果」
function deriveVisits() {
  const now = Date.now()
  db.visits.forEach(function (visit) {
    const at = toDate(visit.visitAt)
    if (!at) return
    const soonId = 'visit-soon-' + visit.id
    const withinDays = (at.getTime() - now) / (24 * 60 * 60 * 1000)
    // 已完成（或用户取消）的复诊不再提醒（2026-10-26）：
    // edit 页有「已完成」开关，勾上之后还天天弹「复诊临近」等于开关没生效。
    if (!visit.done && !visit.reminded && at.getTime() >= now && withinDays <= VISIT_SOON_DAYS) {
      if (!findNotify(soonId)) {
        db.notifies.push({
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
      visit.reminded = true
    }
    const pastId = 'visit-past-' + visit.id
    if (!visit.done && at.getTime() < now && !findNotify(pastId)) {
      db.notifies.push({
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
}

// ---------- 业务域：photo 拍照识药 ----------
// POST /api/photo/recognize AI 识别药盒
// 入参: { filePath, cloud? } → { source, items: [{ name, spec, confidence, matched, dose?, unit?, times? }] }
//   matched=false 需人工录入；dose/unit/times 是**为云端识别预留**的可选字段：
//   将来云端认出用法用量时，老人端勾选后可直接带着剂量与时间入库（现在 mock 不返回）。
//   接云端时把本函数换成云函数/后端调用即可，页面无需改动。
function photoRecognize(data) {
  // 拍照识药同样属于健康信息处理：未授权时停用，页面降级为「让家里人帮忙录入」
  assertLoggedIn(data)
  requireHealthConsent(data)
  // mode=profile：拍病历/说明书提取档案信息（疾病/医嘱/过敏），供档案表单自动填写
  if ((data && data.mode) === 'profile') {
    return {
      source: 'mock',
      notice: '还没配置视觉模型，下面是演示数据，不是真识别出来的档案信息。请人工核对后再保存。',
      profile: {
        disease: ['高血压2级'],
        doctorAdvice: '每日按时服用降压药，低盐饮食，每月复测血压。',
        allergy: ['青霉素']
      }
    }
  }
  // source='mock' + notice：页面据此标明「这是演示数据，不是真识别」。
  // 早前这里只回source:'mock'，页面不展示，于是演示候选看起来和真识别一模一样——
  // 家人会以为 AI 真的认出了药盒，把演示药名存进了真实药箱。
  return {
    source: 'mock',
    notice: '还没配置视觉模型，下面是演示数据，不是真认出来的药。请让家人在「子女端」手动录入。',
    items: [
      { name: '碳酸钙D3片', spec: '600mg×60片', confidence: 0.87, matched: true },
      { name: '苯磺酸氨氯地平片', spec: '5mg×28片', confidence: 0.62, matched: false }
    ]
  }
}

// ---------- 业务域：ask 语音 / 文字问答 ----------
//
// 【此前的核心 Bug】answerFor(question) 是个纯「关键词 → 固定串」查表函数，
// 从来没读过 data.elderId：任何老人问任何问题，只要命中「怎么吃」就恒返回
// 「苯磺酸氨氯地平片 每次 1 片…」。档案字段（含新加的医嘱/忌口）存了也用不上。
// 现改为先构造档案上下文 ctx，再由 ctx 驱动答案生成。
// 忌口类问题的触发词。刻意不收「吃」这个单字，否则「今天这个药吃几次」
// 会被误判成饮食问题——是否走忌口分支还要结合能否识别出具体食物。
const DIET_RE = /忌口|忌什么|能不能吃|可以吃|能吃|能不能喝|能喝|饮食|吃了行不行|吃这个行吗/

function hasAny(q, words) {
  for (let i = 0; i < words.length; i++) {
    if (q.indexOf(words[i]) > -1) return true
  }
  return false
}

// 档案上下文：只挑 AI 用得上的字段，避免把整个 db 塞进答案逻辑
function buildElderContext(elderId) {
  const elder = elderId ? findElder(elderId) : null
  if (!elder) return null
  const meds = db.medicines.filter(function (m) { return m.elderId === elder.id })
  const terms = []
  ;(elder.dietTaboo || []).forEach(function (label) {
    knowledge.tabooTerms(label).forEach(function (t) { terms.push(t) })
  })
  return {
    elderId: elder.id,
    name: elder.name || '',
    disease: (elder.disease || []).slice(),
    allergy: (elder.allergy || []).slice(),
    doctorAdvice: elder.doctorAdvice || '',
    adviceTags: (elder.adviceTags || []).slice(),
    dietTaboo: (elder.dietTaboo || []).slice(),
    dietTabooNote: elder.dietTabooNote || '',
    tabooTerms: terms,
    medicineNames: meds.map(function (m) { return m.name }),
    meds: meds.map(function (m) {
      return { name: m.name, dose: m.dose || '', unit: m.unit || '', times: (m.times || []).slice(), reminderText: m.reminderText || '' }
    })
  }
}

// 剂量文案：dose 与 unit 有重合时不能硬拼。
// 演示数据里 dose='1片'、unit='片'，直接相加会念出「每次 1片片」，老人听了只会更糊涂。
function joinDose(dose, unit) {
  const d = String(dose || '').trim()
  const u = String(unit || '').trim()
  if (!d) return ''
  if (!u) return d
  return d.indexOf(u) > -1 ? d : d + u
}

// 用法用量：引用该老人自己的药品与时间点，而不是写死的演示药名
function usageAnswer(ctx) {
  if (!ctx || !ctx.meds.length) {
    return {
      answer: '档案里还没有录入药品，先让家里人在「家人档案」里补一下用药。',
      answerType: 'archive',
      reference: '家人录入的档案'
    }
  }
  const lines = ctx.meds.map(function (m) {
    const time = m.times.length ? m.times.join('、') : '未设置时间'
    const dose = joinDose(m.dose, m.unit)
    return m.name + ' 每次 ' + (dose || '按医嘱') + '，' + time
  })
  return {
    answer: '按家里录入的档案：' + lines.join('；') + '。',
    answerType: 'judgment',
    reference: '家人录入的用药档案'
  }
}

// 医嘱类：优先读结构化的 adviceTags，再补原文
function adviceAnswer(ctx) {
  if (!ctx) return null
  const hasTags = ctx.adviceTags.length > 0
  const hasText = !!ctx.doctorAdvice
  if (!hasTags && !hasText) {
    return {
      answer: '档案里还没有录入医嘱。让家里人在「家人档案」里填上医生嘱咐，我这里就能照着回答。',
      answerType: 'archive',
      reference: '家人录入的档案'
    }
  }
  const parts = []
  if (hasTags) parts.push('家里记的医嘱要点：' + ctx.adviceTags.join('；'))
  if (hasText) parts.push('医生原话：' + ctx.doctorAdvice)
  return {
    answer: parts.join('。') + '。',
    answerType: 'archive',
    reference: '家人录入的医嘱'
  }
}

function fallbackAnswer() {
  return {
    answer: '已为您查到档案里的用药安排，也可以点「给我发提醒」再催一次提醒。',
    answerType: 'archive',
    reference: '家人录入的档案'
  }
}

// 症状 / 指标类：绝不越界做医疗判断，一律转介子女
function referChildAnswer() {
  return {
    answer: '身体指标或不适症状的判断建议联系子女或医生，小程序不做医疗判断。',
    answerType: 'refer_child',
    reference: '适老化话术'
  }
}

// async：忌口分支需要 await 知识层（联网检索接入点预留在此）
async function answerFor(question, ctx) {
  const q = String(question || '')

  // 1) 忌口 / 能不能吃 —— 最需要保守处理的一类，放最前面
  const item = knowledge.extractItem(q, ctx)
  if (DIET_RE.test(q) || item) {
    const verdict = await knowledge.judge(q, ctx)
    return {
      answer: knowledge.renderVerdict(verdict, ctx),
      answerType: knowledge.POLICY.FALLBACK_ANSWER_TYPE,
      reference: verdict.source || '用药安全知识库（保守建议）',
      disclaimer: knowledge.POLICY.DISCLAIMER,
      // 供页面/测试追溯裁决依据，不影响话术渲染
      verdict: verdict.verdict,
      verdictKind: verdict.kind
    }
  }

  // 2) 医嘱
  if (hasAny(q, ['医嘱', '医生怎么说', '医生嘱咐', '嘱咐', '大夫说'])) {
    return adviceAnswer(ctx) || fallbackAnswer()
  }

  // 3) 用法用量
  if (hasAny(q, ['怎么吃', '服用', '剂量', '吃几次', '吃多少', '饭前', '饭后', '什么时候吃'])) {
    return usageAnswer(ctx)
  }

  // 4) 症状 / 指标 —— 转介，不判断
  if (hasAny(q, ['血压', '血糖', '指标', '难受', '疼', '头晕', '心慌'])) {
    return referChildAnswer()
  }

  return fallbackAnswer()
}

// 医疗决策类问题（停药 / 剂量调整 / 诊断 / 推荐药品）在**问答**路径也要挡。
//
// 为什么：OUT_OF_SCOPE_RULES 原先只用在「AI 整理」上；老人问「我是不是该把这个药停了」
// 时，问答路径会走到兜底分支，回一句「已为您查到档案里的用药安排，也可以点『给我发提醒』」
// —— 答非所问，且等于对「要不要停药」这个医疗决策**默不作声地转移话题**。
// 现在命中即明确转介（说清"这不是我该决定的、请找医生"），既是合规姿态也是体验。
// 判据沿用同一张规则表（单一真相源），口径与整理路径完全一致。
function outOfScopeAnswer(question) {
  const hits = detectOutOfScope(question)
  if (!hits.length) return null
  const reason = hits[0].reason
  return {
    answer: '这件事我不能替您定：' + reason + '。请把这个问题记下来，等复诊时问医生，或让家里人帮您联系医生。',
    answerType: 'refer_child',
    reference: '小程序不做医疗决策'
  }
}

// POST /api/ask/image 入参: { elderId?, question, imageBase64, subject? }
// 演示环境：不真的看图，只把"看到了什么 + 问题"摆出来，并明确标注不是真识别。
async function askImage(data) {
  data = data || {}
  assertLoggedIn(data)
  requireHealthConsent(data)
  // 没图就没有"看图"可言：明确让他重拍，不要拿演示文案糊过去
  if (!String(data.imageBase64 || '').replace(/^data:image\/\w+;base64,/, '').length) {
    throw new Error('没收到照片，请重新拍一张再问')
  }
  const q = String(data.question || '这是什么？').trim()
  const subject = String(data.subject || '').trim()
  const seen = subject ? ('「' + subject + '」') : '一张照片'
  return {
    answer: '我看到的是' + seen + '。这张照片里还能看出更多细节，但当前是演示环境、没有接入看图能力，所以只能先说到这里。您问的是「' + q + '」，正式环境会按图片内容回答。',
    answerType: 'ai',
    fromAI: true,
    source: 'mock',
    subject: subject,
    reference: '演示看图',
    notice: '现在还没接入看图能力，以上不是真的看了这张照片',
    disclaimer: 'AI 回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  }
}

// POST /api/ask/text 入参: { elderId?, question }
// 返回: { answer, answerType: 'archive'|'judgment'|'refer_child', reference, disclaimer }
async function askText(data) {
  data = data || {}
  assertLoggedIn(data)
  requireHealthConsent(data)
  // 天气但没位置：与云端同口径，明确说"没开定位"，不猜（2026-10-29）
  const q0 = String((data && data.question) || '')
  const weather0 = /天气|气温|下雨|下雪|冷不冷|热不热|刮风|风大|雾霾|空气|湿度|几度/.test(q0)
  if (weather0 && !(data && data.location)) {
    return {
      answer: '我没有您的位置（定位没有开），所以不知道您那边现在的天气。可以在手机设置里允许定位后再问我一次，或者直接告诉我您在哪个城市。',
      answerType: 'ai',
      fromAI: true,
      source: 'mock',
      reference: '位置未开启',
      disclaimer: 'AI 回答仅供参考；天气信息以官方预报为准。'
    }
  }
  const blocked = outOfScopeAnswer(data.question)
  if (blocked) {
    blocked.disclaimer = '回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
    return blocked
  }
  const ctx = buildElderContext(data.elderId)
  const res = await answerFor(data.question, ctx)
  res.disclaimer = res.disclaimer || '回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  return res
}

// POST /api/ask/voice 入参: { elderId?, duration } → { transcript, answer, answerType, reference, disclaimer }
async function askVoice(data) {
  data = data || {}
  assertLoggedIn(data)
  requireHealthConsent(data)
  requireVoiceConsent(data)
  // 与云端同口径：问天气但没位置 → 明确说不知道（语音路径）
  const qv = String(data.question || '')
  if (/天气|气温|下雨|下雪|冷不冷|热不热|刮风|风大|雾霾|空气|湿度|几度/.test(qv) && !data.location) {
    return {
      answer: '我没有您的位置（定位没有开），所以不知道您那边现在的天气。可以在手机设置里允许定位后再问我一次，或者直接告诉我您在哪个城市。',
      answerType: 'ai',
      fromAI: true,
      source: 'mock',
      transcript: qv,
      reference: '位置未开启',
      disclaimer: 'AI 回答仅供参考；天气信息以官方预报为准。'
    }
  }
  const transcript = '帮我看看今天早上八点该吃什么药'
  const ctx = buildElderContext(data.elderId)
  const res = await answerFor(transcript, ctx)
  res.transcript = transcript
  res.disclaimer = res.disclaimer || '回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  return res
}

// GET /api/region/list 入参: { parentId? } → { list: [{ name, hasChildren }], source }
// 地区数据的唯一来源（现在在 config/regions.js，接云端后换成后端/云函数查询，页面不用改）
function regionList(data) {
  const parentId = String((data && data.parentId) || '').trim()
  const names = parentId ? parseParentPath(parentId) : []
  const list = regionData.childrenOf(names)
  return {
    source: 'local',
    list: list.map(function (name) {
      return {
        name: name,
        hasChildren: name !== regionData.OTHER && regionData.childrenOf(names.concat([name])).length > 0
      }
    })
  }
}

// '四川省达州市万源市' -> ['四川省','达州市','万源市']（按已知层级逐级匹配，避免歧义）
function parseParentPath(text) {
  const picked = []
  let rest = String(text || '')
  while (rest) {
    const next = regionData.childrenOf(picked).filter(function (name) {
      return name !== regionData.OTHER && rest.indexOf(name) === 0
    })[0]
    if (!next) break
    picked.push(next)
    rest = rest.slice(next.length)
  }
  return picked
}

// GET /api/audit 入参: { entity?, entityId?, limit? }
// 返回: { list: [{ id, entity, entityId, operatorName, at, changes: [{ field, from, to }] }] }
// 归属：留痕里带「改前/改后值」（手机号、医嘱…），泄露面与业务数据同级，必须一并收敛。
//   带 entityId → 先把它解析回归属档案再校归属；解析不到归属 → 返回空（fail-closed）
//   不带       → 结果按「自己名下档案 + 其从属实体」收敛（留空入参不等于能看全库）
function auditList(data) {
  data = data || {}
  const owned = ownedElderIds(data)
  let scopeIds = null
  if (owned) {
    if (data.entityId) {
      const owner = elderIdOfEntity(data.entity, data.entityId)
      if (!owner) return { list: [] }
      assertElderRead(data, owner)
    } else {
      scopeIds = ownedEntityIds(owned)
    }
  }
  let list = (db.audits || []).slice()
  if (data.entity) {
    list = list.filter(function (a) {
      return a.entity === data.entity
    })
  }
  if (data.entityId) {
    list = list.filter(function (a) {
      return a.entityId === data.entityId
    })
  }
  if (scopeIds) {
    list = list.filter(function (a) {
      return scopeIds.indexOf(a.entityId) > -1
    })
  }
  list.sort(function (a, b) {
    return b.at - a.at
  })
  const limit = Number(data.limit) > 0 ? Number(data.limit) : 50
  return { list: clone(list.slice(0, limit)) }
}

// ---------- 业务域：行为埋点与关键指标（F-F05） ----------
// 四个指标的定义与计算口径**逐字**取自策划书 14.5（功能规划 R-12：口径不许改写），
// 单一来源是 config.TRACK.METRICS；报表把分子/分母/算式一起返回，
// 人工（或 tools/metrics-recompute.js）可据此独立复算并比对。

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

// POST /api/track 入参: { events: [] } → { accepted, dropped, total }
function trackIngest(data) {
  data = data || {}
  const incoming = Array.isArray(data.events) ? data.events : []
  const result = trackFilter(incoming)
  // append-only：只增不改，四指标一律从这条流水复算；超上限只截掉最早的（见 TRACKS_KEEP 注释）
  db.tracks = (db.tracks || []).concat(result.list).slice(-TRACKS_KEEP)
  saveState()
  return { accepted: result.list.length, dropped: result.dropped.length, total: incoming.length }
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

// 四个指标 + 键盘输入计数。metricDefs 来自 config.TRACK.METRICS（逐字口径）。
function metricsCompute(win) {
  const T = config.TRACK || {}
  const all = (db.tracks || []).filter(function (e) {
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
  const notices = (db.notifies || []).filter(function (n) {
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

// GET /api/metrics/summary 入参: { from?, to? } → 四指标 + 键盘输入计数
function metricsSummary(data) {
  data = data || {}
  assertAdmin(data)
  const win = metricsWindow(data)
  const computed = metricsCompute(win)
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

// GET /api/metrics/weekly 入参: { from?, to? } → 四指标 + 事件明细（供人工复算）
function metricsWeekly(data) {
  data = data || {}
  assertAdmin(data)
  const win = metricsWindow(data)
  const computed = metricsCompute(win)
  const events = (db.tracks || []).filter(function (e) {
    return inMetricsWindow(e.at, win)
  })
  // 有效率的分母（窗口内通知总条数）单独给出原始计数，复算脚本才能不依赖本文件的计算结果
  const noticeTotal = (db.notifies || []).filter(function (n) {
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

// ---------- 路由表 ----------
const ROUTES = {
  // 兼容域（既有框架页依赖，保留不动）
  'POST /auth/login': authLogin,
  'POST /auth/logout': authLogout,
  'GET /user/profile': userProfile,
  'POST /user/profile': userProfileUpdate,
  // elder / consent
  'POST /api/elder': elderCreate,
  'GET /api/elder/list': elderList,
  'POST /api/consent': consentAgree,
  'POST /api/consent/revoke': consentRevoke,
  'POST /api/consent/erase': consentErase,
  'POST /api/pair/create': pairCreate,
  'POST /api/pair/join': pairJoin,
  'GET /api/consent/policy': consentPolicy,
  'GET /api/consent/state': consentStateApi,
  // ai
  'POST /api/ai/organize': aiOrganize,
  // medicine
  'GET /api/medicine/list': medicineList,
  'POST /api/medicine': medicineCreate,
  // plan
  'GET /api/plan/today': planToday,
  'GET /api/plan/list': planList,
  'POST /api/plan': planCreate,
  // record
  'POST /api/record/confirm': recordConfirm,
  'GET /api/record/list': recordList,
  // notify
  'GET /api/notify/list': notifyList,
  'POST /api/notify/read': notifyRead,
  'POST /api/notify/handle': notifyHandle,
  'POST /api/notify/remind-me': notifyRemindMe,
  'GET /api/notify/quota': notifyQuota,
  'GET /api/notify/subscribe': notifySubscribeState,
  'POST /api/notify/subscribe': notifySubscribe,
  'GET /api/notify/settings': notifySettingsGet,
  'PUT /api/notify/settings': notifySettingsPut,
  // inventory
  'POST /api/inventory': inventoryCreate,
  'GET /api/inventory/list': inventoryList,
  'GET /api/inventory/low-stock': inventoryLowStock,
  // visit
  'GET /api/visit/list': visitList,
  'POST /api/visit': visitCreate,
  // photo / ask
  // region / audit
  'GET /api/region/list': regionList,
  'GET /api/audit': auditList,
  // 埋点与关键指标（F-F05）
  'POST /api/track': trackIngest,
  'GET /api/metrics/summary': metricsSummary,
  'GET /api/metrics/weekly': metricsWeekly,
  // 全局功能开关 + 语音播报（后台开关控制；tts 在演示环境明确报错，不造假音频）
  'GET /api/app/settings': appSettingsGet,
  'PUT /api/app/settings': appSettingsPut,
  'POST /api/tts': ttsSpeak,
  'POST /api/photo/recognize': photoRecognize,
  'POST /api/ask/text': askText,
  'POST /api/ask/image': askImage,
  'POST /api/ask/voice': askVoice,
  // AI 配置状态查询（mock 模式下永远返回「未配置」——没有后端在跑）
  'GET /api/ai/status': function () {
    return {
      text: { ready: false, baseUrl: '', model: '' },
      vision: { ready: false, baseUrl: '', model: '' },
      asr: { ready: false, baseUrl: '' }
    }
  }
}

const DYNAMIC = [
  { method: 'GET', pattern: /^api\/elder\/([^/]+)$/, names: ['id'], path: '/api/elder/:id', handler: elderGet },
  { method: 'PUT', pattern: /^api\/elder\/([^/]+)$/, names: ['id'], path: '/api/elder/:id', handler: elderUpdate },
  { method: 'DELETE', pattern: /^api\/elder\/([^/]+)$/, names: ['id'], path: '/api/elder/:id', handler: elderRemove },
  { method: 'GET', pattern: /^api\/consent\/([^/]+)$/, names: ['elderId'], path: '/api/consent/:elderId', handler: consentList },
  { method: 'PUT', pattern: /^api\/medicine\/([^/]+)$/, names: ['id'], path: '/api/medicine/:id', handler: medicineUpdate },
  { method: 'DELETE', pattern: /^api\/medicine\/([^/]+)$/, names: ['id'], path: '/api/medicine/:id', handler: medicineRemove },
  { method: 'DELETE', pattern: /^api\/inventory\/([^/]+)$/, names: ['id'], path: '/api/inventory/:id', handler: inventoryRemove },
  { method: 'DELETE', pattern: /^api\/visit\/([^/]+)$/, names: ['id'], path: '/api/visit/:id', handler: visitRemove },
  { method: 'PUT', pattern: /^api\/plan\/([^/]+)$/, names: ['id'], path: '/api/plan/:id', handler: planUpdate },
  { method: 'PUT', pattern: /^api\/inventory\/([^/]+)$/, names: ['id'], path: '/api/inventory/:id', handler: inventoryUpdate },
  { method: 'PUT', pattern: /^api\/visit\/([^/]+)$/, names: ['id'], path: '/api/visit/:id', handler: visitUpdate }
]

function normalize(url) {
  return String(url || '')
    .split('?')[0]
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function match(method, url) {
  const verb = String(method || 'GET').toUpperCase()
  const key = verb + ' /' + normalize(url)
  if (ROUTES[key]) return ROUTES[key]
  const norm = normalize(url)
  for (let i = 0; i < DYNAMIC.length; i++) {
    const route = DYNAMIC[i]
    if (route.method !== verb) continue
    const m = norm.match(route.pattern)
    if (!m) continue
    const params = {}
    route.names.forEach(function (name, idx) {
      let value = m[idx + 1]
      try {
        value = decodeURIComponent(value)
      } catch (err) {
        // 保留原值
      }
      params[name] = value
    })
    return function (data) {
      // data 可能是 undefined（DELETE 一类无body 的调用），补成空对象，
      // 否则鉴权读 data.__token 会抛 TypeError 而不是给出可读文案
      return route.handler(data || {}, params)
    }
  }
  return null
}

function delay(handler, data) {
  return new Promise(function (resolve, reject) {
    setTimeout(function () {
      try {
        resolve(handler(data))
      } catch (err) {
        reject(err)
      }
    }, DELAY)
  })
}

function listRoutes() {
  const list = Object.keys(ROUTES).slice()
  DYNAMIC.forEach(function (r) {
    list.push(r.method + ' ' + r.path)
  })
  return list.sort()
}

module.exports = {
  assertPhotoSizes: assertPhotoSizes,
  MAX_ELDER_PHOTO_CHARS: MAX_ELDER_PHOTO_CHARS,
  // AI 回落用：backend/ai.js 在模型未配置 / 无音频时会把请求交给这些 mock handler，
  // 不能 return null（会让云端 404）。backend/server.js 同样依赖这里的路由表。
  askText: askText,
  askImage: askImage,
  askVoice: askVoice,
  aiOrganize: aiOrganize,
  ttsSpeak: ttsSpeak,
  photoRecognize: photoRecognize,
  DELAY: DELAY,
  SAVE_DELAY: SAVE_DELAY,
  STORAGE_KEY: STORAGE_KEY,
  STORAGE_VERSION: STORAGE_VERSION,
  routes: ROUTES,
  dynamicRoutes: DYNAMIC,
  match: match,
  delay: delay,
  listRoutes: listRoutes,
  flushState: flushState,
  // scheduledAt/slot 的解析口径（t9 A/B，round 2 R1-R5）：单独导出给 tools/ 的回归断言用，
  // 让「归一化」「值域拒绝」「日历日校验」「历史坏记录按时间戳归日自愈」这些规则可以被直接断言，
  // 而不是只能靠 HTTP 端到端跑一遍才能验。
  parseScheduledAt: parseScheduledAt,
  // 医疗决策拒答闸门（2026-10-12）：AI 上云后，`backend/ai.js` 在**调用模型之前**也要过这一关，
  // 否则「我是不是该把这个药停了？」会被直接送进大模型自由作答 —— 既是合规风险，
  // 又会让 mock 路径与 ai 路径给出两套口径。导出这两个纯函数，两条路径共用同一张表、同一段文案。
  detectOutOfScope: detectOutOfScope,
  outOfScopeAnswer: outOfScopeAnswer,
  // 给 AI 用的档案上下文（与 cloud/handlers.js 的 elderContextForAI 同形，见该函数注释）
  elderContextForAI: elderContextForAI,
  normalizeSlot: normalizeSlot,
  validTimeSlot: validTimeSlot,
  validCalendarDate: validCalendarDate,
  recordDateOf: recordDateOf,
  recordStampDate: recordStampDate,
  recordDayOf: recordDayOf,
  recordMatches: recordMatches
}
