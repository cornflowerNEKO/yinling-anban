// authz/index.js —— 数据归属鉴权（mock 与 cloud 共用同一份实现）
//
// 要解决的问题：写接口此前纯按路径里的 id 定位、不校验这份数据属于谁。
// 本地开发看不出问题（单用户、mock 模式不走 HTTP），但上云接入真实登录态后，
// 等于「任何人构造请求就能读写任意家庭的用药/库存/健康数据」。
//
// 设计取舍：
//   1) **无状态 token**：token 形如 `<prefix>.<userId>`，服务端不存映射表，
//      解析即得 userId。避免「多实例部署时映射表不一致」这个新问题。
//   2) **按环境启用**：`config.AUTHZ.ENFORCE` 在 dev/local 为 false（本地单用户、
//      不打断开发），test/prod 为 true（云托管强制）。按环境自动判定，
//      避免「上线时忘了改开关」这类事故。
//   3) **fail-closed**：没带 token、或数据没有 owner（存量数据未迁移）一律拒绝，
//      不做「先放行再说」——鉴权一旦默认放行，漏一处就是洞。
'use strict'

const config = require('../config/index')

// 兼容两处 tokenKey：小程序端存的是 'token'，这里只关心取值来源
const TOKEN_KEY = config.tokenKey || 'token'

function enforce() {
  return !!(config.AUTHZ && config.AUTHZ.ENFORCE)
}

// 从 token 解析 userId。token 形如 'mock-token-<userId>' 或真实会话串。
// 取最后一段非空片段作为 userId——真实环境换成 openid 时只需改这里的解析。
//
// ⚠️ 已废弃（仅作旧格式兼容的解析用）：身份由客户端拼装 = 任何人都能自称别人。
// 现在统一走 verifyToken（服务端签名 + 过期），本函数只在「旧格式兼容」分支里被调用。
function legacyUserIdOf(token) {
  const t = String(token || '').trim()
  if (!t) return ''
  const parts = t.split(/[.:|]/).filter(Boolean)
  return parts.length ? String(parts[parts.length - 1]) : ''
}

// ==========================================================================
// 会话 token：服务端签名 + 过期
//
// 旧形态 `mock-token.<userId>` 有两个致命问题：
//   ① **可伪造**：身份完全由客户端拼装，`Authorization: Bearer x.<别人的 userId>` 就等于别人；
//   ② **不过期**：泄漏一次即永久有效。
// 现在改为服务端签发：
//     v1.<userId>.<exp 秒>.<HMAC-SHA256(secret, userId + '.' + exp)>
//   · 伪造：没有 secret 签不出合法 sig，改一个字符即验签失败；
//   · 过期：exp 到点即拒（客户端收到 401 会自动重登并重试，见 utils/request.js）；
//   · 兼容：未配置 secret 的形态（本地开发、测试、客户端 mock）继续接受旧明文 token，
//           一旦配了 secret（= 线上形态）就**只认签名 token**——否则伪造面依然敞着。
//
// ⚠️ crypto 必须**惰性** require：小程序端在 dev 形态会加载 mock → authz，而小程序没有
//    node 的 crypto 模块，顶层 require 会让小程序直接崩。取不到 crypto 时降级为旧形态
//    （仅本地/客户端 mock 形态，那两个形态本就没有鉴权面）。
// ==========================================================================
let cryptoMod
let cryptoProbed = false
function cryptoOf() {
  if (!cryptoProbed) {
    cryptoProbed = true
    try {
      cryptoMod = require('crypto')
    } catch (err) {
      cryptoMod = null
    }
  }
  return cryptoMod
}

function sessionCfg() {
  return config.SESSION || {}
}

function secret() {
  return String(sessionCfg().SECRET || '')
}

function ttlSec() {
  const t = Number(sessionCfg().TTL_SEC)
  return isFinite(t) && t > 0 ? t : 7 * 24 * 3600
}

// 是否接受旧明文 token。显式开关优先；不设则按「是否配了 secret」自动判定：
// 配了 secret（线上）→ 拒；没配（本地/测试/客户端 mock）→ 收，免得一刀切把开发形态打死。
function allowLegacy() {
  const s = sessionCfg()
  if (s.ALLOW_LEGACY_TOKENS === true) return true
  if (s.ALLOW_LEGACY_TOKENS === false) return false
  return !secret()
}

function signPayload(userId, exp) {
  const c = cryptoOf()
  if (!c) return ''
  return c.createHmac('sha256', secret()).update(String(userId) + '.' + String(exp)).digest('hex')
}

// 签发会话 token。nowMs 可注入，便于测试过期分支。
function issueToken(userId, nowMs) {
  const uid = String(userId || '').trim()
  if (!uid) throw new Error('issueToken 需要 userId')
  const c = cryptoOf()
  if (!c) return 'mock-token.' + uid // 小程序端无 crypto：退回旧形态（仅本地 mock 形态）
  const exp = Math.floor((Number(nowMs) || Date.now()) / 1000) + ttlSec()
  return 'v1.' + uid + '.' + exp + '.' + signPayload(uid, exp)
}

// 验签 + 过期校验。返回 { ok, userId } 或 { ok:false, reason }
function verifyToken(token) {
  const t = String(token || '').trim()
  if (!t) return { ok: false, reason: 'no-token' }

  if (t.indexOf('v1.') === 0) {
    const parts = t.split('.')
    if (parts.length !== 4) return { ok: false, reason: 'bad-token' }
    const userId = parts[1]
    const expRaw = parts[2]
    const sig = parts[3]
    const exp = Number(expRaw)
    if (!userId || !expRaw || !sig || !isFinite(exp)) return { ok: false, reason: 'bad-token' }
    if (!signPayload(userId, expRaw) || signPayload(userId, expRaw) !== sig) return { ok: false, reason: 'bad-sign' }
    if (exp * 1000 <= Date.now()) return { ok: false, reason: 'expired' }
    return { ok: true, userId: userId }
  }

  if (!allowLegacy()) return { ok: false, reason: 'bad-token' }
  const uid = legacyUserIdOf(t)
  return uid ? { ok: true, userId: uid, legacy: true } : { ok: false, reason: 'no-token' }
}

// 把外部标识（openid / 设备密钥）收敛成内部 userId：**不可逆、定长**，
// 避免把 openid 明文写进每一份业务数据。这里刻意不用 secret 参与哈希：
// 否则一旦轮换会话密钥，全部 userId 都会变，用户的档案就"认不回来"了。
function idFromExternal(kind, value) {
  const src = String(value || '').trim()
  if (!src) return ''
  const c = cryptoOf()
  if (!c) return String(kind) + '-' + src // 无 crypto（客户端 mock 形态）——仅本地
  return String(kind) + '-' + c.createHash('sha256').update(String(kind) + '|' + src).digest('hex').slice(0, 24)
}

// ===== 以下为对外接口 =====

// 兼容旧调用点：只关心「拿到 userId」的地方继续用它（内部走验签）。
// 验签失败/过期/伪造一律返回 ''，调用方按「未登录」处理（要不要回 401 由上层决定）。
function userIdOf(token) {
  const r = verifyToken(token)
  return r.ok ? String(r.userId) : ''
}

// 校验「当前请求者是否拥有这份数据」。
// 返回 { ok: true } 或 { ok: false, reason }，由调用方决定抛什么文案——
// 这样 mock 与 cloud 的错误文案可以在各自文件里保持与既有口径一致。
function checkOwnership(token, ownerId) {
  // 本地开发/演示：单用户、无越权面，直接放行
  if (!enforce()) return { ok: true }

  const uid = userIdOf(token)
  if (!uid) return { ok: false, reason: 'no-token' }

  // fail-closed：没有 owner 的数据（存量演示数据未迁移）一律拒绝。
  // 这里宁可挡住，也不「猜」一个归属——猜错等于把别人的数据敞开。
  if (!ownerId) return { ok: false, reason: 'no-owner' }

  if (String(uid) !== String(ownerId)) return { ok: false, reason: 'not-owner' }
  return { ok: true }
}

// 家庭访问校验：**档案归属人本人，或其家庭成员（members）之一**均放行。
//
// 为什么需要这个而不是继续用 checkOwnership：
// 老人端与子女端是**两个不同的微信号**（两个不同 openid → 两个不同 userId）。
// 若只认 ownerId，老人在自己手机上永远看不到家人替他建的档案——而"老人看今日用药"
// 正是这个产品的核心场景。配对成功后，被邀请方的 userId 会进入 elder.members。
//
// 与 checkOwnership 的关系：写"删档案/删数据"这类破坏性操作仍应只允许 owner
// （见 cloud 层 assertElderWrite 的选择性使用）；日常读写用本函数。
function checkFamilyAccess(token, elder) {
  // 本地开发/演示：单用户、无越权面，直接放行
  if (!enforce()) return { ok: true }

  const uid = userIdOf(token)
  if (!uid) return { ok: false, reason: 'no-token' }

  // 记录不存在：放行，交给上层按既有口径处理（列表→空、详情→未找到）
  if (!elder) return { ok: true }

  // fail-closed：没有 owner 也没有 members 的存量数据一律拒绝
  const members = Array.isArray(elder.members) ? elder.members : []
  if (!elder.ownerId && !members.length) return { ok: false, reason: 'no-owner' }

  if (elder.ownerId && String(uid) === String(elder.ownerId)) return { ok: true }
  if (members.map(String).indexOf(String(uid)) > -1) return { ok: true }
  return { ok: false, reason: 'not-owner' }
}

// reason -> 可直接展示给用户的中文案。集中在这里，避免 mock/cloud 各写一份不一致的。
const REASON_TEXT = {
  'no-token': '请先登录后再操作',
  'bad-token': '登录状态无效，请重新登录',
  'bad-sign': '登录状态无效，请重新登录',
  'expired': '登录已过期，请重新登录',
  'no-owner': '这份数据还没有归属信息，请联系家人重新建档后再试',
  'not-owner': '你只能操作自己家人的档案'
}

function textOf(reason) {
  return REASON_TEXT[reason] || '没有权限做这个操作'
}

// 便捷方法：把 checkOwnership 的失败直接抛成 Error（与既有 handler 的 throw new Error 文案风格一致）
function assertOwnership(token, ownerId) {
  const r = checkOwnership(token, ownerId)
  if (!r.ok) {
    const err = new Error(textOf(r.reason))
    err.code = 403
    throw err
  }
}

// 请求是否属于公开路径（免鉴权）：登录本身、健康检查、可视化面板、静态隐私政策
function isPublicPath(pathname) {
  const list = (config.AUTHZ && config.AUTHZ.PUBLIC_PATHS) || []
  return list.indexOf(String(pathname || '')) > -1
}

module.exports = {
  TOKEN_KEY: TOKEN_KEY,
  enforce: enforce,
  // 兼容旧调用点：只关心「拿到 userId」的地方继续用它（内部走验签）。
  // 验签失败/过期/伪造一律返回 ''，调用方按「未登录」处理（要不要回 401 由上层决定）。
  userIdOf: userIdOf,
  issueToken: issueToken,
  verifyToken: verifyToken,
  idFromExternal: idFromExternal,
  legacyUserIdOf: legacyUserIdOf,
  allowLegacy: allowLegacy,
  checkOwnership: checkOwnership,
  checkFamilyAccess: checkFamilyAccess,
  assertFamilyAccess: function (token, elder) {
    const r = checkFamilyAccess(token, elder)
    if (!r.ok) {
      const err = new Error(textOf(r.reason))
      err.code = 403
      throw err
    }
  },
  assertOwnership: assertOwnership,
  textOf: textOf,
  isPublicPath: isPublicPath
}
