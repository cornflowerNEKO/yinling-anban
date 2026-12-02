// cloud/secrets.js —— 运行时密钥装载（会话签名密钥 + 微信 code2session 凭据）
//
// 为什么不用环境变量：本项目的云函数环境变量**只能从入库的 cloudbaserc.json 注入**
// （`tcb fn env` 只有 pull，没有 set），把 AppSecret 写进去等于把密钥提交进 git。
// 所以运行时从云库 `_secrets` 单例读（写入见 tools/push-secrets.js），
// 信任边界与 env 相同。日后若改走 env，只要设 SESSION_SECRET / WX_APPID / WX_APPSECRET，
// 下面的优先级已经把它们放在云库之前——代码不用动。
//
// 幂等 + 缓存：冷启动读一次；每个请求都调 ensureSecrets() 也只是一次布尔判断。
'use strict'

const config = require('../config/index')

let loaded = false
let loading = null

function envOf(name) {
  return (typeof process !== 'undefined' && process.env && process.env[name]) || ''
}

// 云库 _secrets 字段 → 环境变量名（AI 三组：文本问答 / 拍照识药 / 语音转写）
const AI_ENV_MAP = [
  ['aiTextKey', 'AI_TEXT_KEY'],
  ['aiTextBaseUrl', 'AI_TEXT_BASEURL'],
  ['aiTextModel', 'AI_TEXT_MODEL'],
  ['aiVisionKey', 'AI_VISION_KEY'],
  ['aiVisionBaseUrl', 'AI_VISION_BASEURL'],
  ['aiVisionModel', 'AI_VISION_MODEL'],
  ['aiAsrKey', 'AI_ASR_KEY'],
  ['aiAsrBaseUrl', 'AI_ASR_BASEURL'],
  ['aiAsrModel', 'AI_ASR_MODEL'],
  ['aiAsrProtocol', 'AI_ASR_PROTOCOL'],
  // 腾讯云一句话识别（protocol=tencent）：SecretId/SecretKey 走签名，不走 baseUrl+key
  ['aiAsrSecretId', 'AI_ASR_SECRETID'],
  ['aiAsrSecretKey', 'AI_ASR_SECRETKEY'],
  ['aiAsrRegion', 'AI_ASR_REGION'],
  ['aiAsrEngine', 'AI_ASR_ENGINE']
]

async function load() {
  const cfg = config.SESSION || (config.SESSION = {})
  if (envOf('SESSION_SECRET')) cfg.SECRET = envOf('SESSION_SECRET')
  if (envOf('WX_APPID')) cfg.WX_APPID = envOf('WX_APPID')
  if (envOf('WX_APPSECRET')) cfg.WX_APPSECRET = envOf('WX_APPSECRET')
  if (envOf('ADMIN_USER_IDS')) {
    cfg.ADMIN_USER_IDS = String(envOf('ADMIN_USER_IDS')).split(',').map(function (s) { return s.trim() }).filter(Boolean)
  }

  // 云库兜底（管理员名单也可能只配在云库）。
  // 注意：这里**不能**再「两个凭据齐了就提前 return」—— 那会让 adminUserIds 永远读不到。
  try {
    const db = require('./db')
    const res = await db.collection('_secrets').doc('_singleton').get()
    const s = (res && res.data) || {}
    if (!cfg.SECRET && s.sessionSecret) cfg.SECRET = String(s.sessionSecret)
    if (!cfg.WX_APPID && s.wxAppId) cfg.WX_APPID = String(s.wxAppId)
    if (!cfg.WX_APPSECRET && s.wxAppSecret) cfg.WX_APPSECRET = String(s.wxAppSecret)
    if ((!cfg.ADMIN_USER_IDS || !cfg.ADMIN_USER_IDS.length) && Array.isArray(s.adminUserIds) && s.adminUserIds.length) {
      cfg.ADMIN_USER_IDS = s.adminUserIds.map(String)
    }
    // 订阅消息模板 ID（2026-10-12）：**单一真相源放云库**。
    // 为什么不让客户端从 config/index.js 读固定值：模板 ID 要在两处填（客户端 + 定时函数）
    // 就有漂移风险；现在 api 从 _secrets 读进 config.SUBSCRIBE.TEMPLATES，
    // 再通过 GET /api/notify/subscribe 把 ID 返给客户端 —— 填一次、三处一致。
    // 定时函数（push-sender）自己在同环境里读 _secrets，不依赖这里。
    const sub = config.SUBSCRIBE || (config.SUBSCRIBE = {})
    const tpl = sub.TEMPLATES || (sub.TEMPLATES = {})
    if (s.subscribeDueRemind && !tpl.dueRemind) tpl.dueRemind = String(s.subscribeDueRemind)
    if (s.subscribeMissedDose && !tpl.missedDose) tpl.missedDose = String(s.subscribeMissedDose)
    // AI 模型 key（2026-10-12）：backend/ai.js 只认 AI_* 环境变量，而云函数的环境变量
    // 只能从入库的 cloudbaserc.json 或控制台来 —— 两者都不适合放密钥。这里把云库
    // `_secrets` 里的 ai* 字段**映射成环境变量**，于是：
    //   · 密钥不进 git、也不用去控制台手配；`node tools/push-secrets.js` 一条命令搞定；
    //   · 已存在的真实环境变量优先（控制台配过的不会被覆盖）。
    AI_ENV_MAP.forEach(function (pair) {
      const v = s[pair[0]]
      if (v && !process.env[pair[1]]) process.env[pair[1]] = String(v)
    })
  } catch (err) {
    // 读不到就按「未配置」处理：本地/测试形态照旧（旧 token 兼容），
    // 线上则表现为「签名 token 验不过 → 401 → 客户端重登」。
    // 这里绝不抛：不能让「密钥没读到」升级成整个服务 500。
  }
}

async function ensureSecrets() {
  if (loaded) return
  if (!loading) {
    loading = load().then(function () { loaded = true }, function () { loaded = true })
  }
  await loading
}

module.exports = { ensureSecrets: ensureSecrets }
