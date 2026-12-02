// tools/push-secrets.js —— 把本地 `.secrets.json` 推进云库 `_secrets` 单例
//
// 为什么要有这个脚本：本项目的云函数环境变量**只能从入库的 cloudbaserc.json 注入**
// （`tcb fn env` 只有 pull），把 AppSecret / 会话签名密钥写进去等于把密钥提交进 git。
// 于是运行时改从云库 `_secrets` 单例读（云函数冷启动装载一次，见 cloud/secrets.js）。
//
// 用法：
//   node tools/push-secrets.js [--env <envId>] [--dry]
//
// 行为：
//   · 逐项合并：**本地为空 = 不动云端那一项**（本地空且云端也空才生成/留空）——
//     避免"本地文件被删后重推"把线上 sessionSecret 轮换掉（现有登录态全失效）、
//     或把云端已配好的 AppSecret 抹掉；
//   · wxAppId / wxAppSecret 为空且云端也没有时，只推会话密钥并提示 code2session 还不可用；
//   · 输出只打印掩码信息（长度/前几位），**绝不回显密钥内容**。
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const cp = require('child_process')
const crypto = require('crypto')
const { tcbEnv } = require('./tcb-home')

const ROOT = path.join(__dirname, '..')
const SECRETS_FILE = path.join(ROOT, '.secrets.json')
const AI_CONFIG_FILE = path.join(ROOT, 'backend', 'ai-config.json')
const DEFAULT_ENV = 'your-cloud-env-id'

// 读本地 AI 配置（backend/ai-config.json，已 gitignore）。读不到返回 null。
function readAiConfigFile() {
  try {
    const j = JSON.parse(fs.readFileSync(AI_CONFIG_FILE, 'utf8'))
    return { text: j.text || {}, vision: j.vision || {}, asr: j.asr || {} }
  } catch (err) {
    return null
  }
}

function parseArgs(argv) {
  const out = { env: DEFAULT_ENV, dry: false, help: false, fromAiConfig: false, force: false }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--env') out.env = String(argv[++i] || '').trim() || DEFAULT_ENV
    else if (a === '--dry') out.dry = true
    else if (a === '--from-ai-config') out.fromAiConfig = true
    else if (a === '--force') out.force = true
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

// 通过 CLI 执行一条文档数据库命令。
// 沙箱/受限环境里 execSync 捕获管道输出会 EPERM（子进程无法创建管道），
// 因此失败时降级为「直调 node.exe + stdio 重定向到文件」——完全绕开管道。
function runCommand(envId, cmdArray) {
  const payload = JSON.stringify(cmdArray)
  const shellCmd = 'tcb db nosql execute -e ' + envId + ' --command ' + JSON.stringify(payload)
  try {
    return cp.execSync(shellCmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
  } catch (err) {
    const msg = String((err && err.message) || '')
    if (!/EPERM|EBUSY/i.test(msg)) throw err
    return runCommandViaFiles(envId, payload)
  }
}

function runCommandViaFiles(envId, payload) {
  const bin = path.join(ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')
  // 重定向文件放**系统临时目录**：这里跑的 CLI 命令会返回含密钥的响应，
  // 若落在工作区，一旦中途异常退出就可能被微信开发者工具打包上传（工具不吃 .gitignore）。
  const outPath = path.join(os.tmpdir(), 'wx-tcb-secrets-out.txt')
  const errPath = path.join(os.tmpdir(), 'wx-tcb-secrets-err.txt')
  const out = fs.openSync(outPath, 'w')
  const err = fs.openSync(errPath, 'w')
  const r = cp.spawnSync(process.execPath, [bin, 'db', 'nosql', 'execute', '-e', envId, '--command', payload, '--json'], {
    stdio: ['ignore', out, err],
    // 凭据目录由 tools/tcb-home.js 统一解析：已移出工作区（上传安全），
    // 这里若再写死 <工作区>/.tcb-home，CLI 会读不到登录态并**把新的 auth.json 写回工作区**。
    env: tcbEnv()
  })
  fs.closeSync(out)
  fs.closeSync(err)
  const stdout = fs.readFileSync(outPath, 'utf8')
  const stderr = fs.readFileSync(errPath, 'utf8')
  fs.unlinkSync(outPath)
  fs.unlinkSync(errPath)
  if (r.status !== 0) throw new Error('CLI 退出码 ' + r.status + ': ' + (stderr || stdout).slice(0, 300))
  return stdout
}

function clearCollection(envId, coll) {
  return runCommand(envId, [{
    TableName: coll,
    CommandType: 'DELETE',
    Command: JSON.stringify({ delete: coll, deletes: [{ q: {}, limit: 0 }] })
  }])
}

function insertDoc(envId, coll, doc) {
  return runCommand(envId, [{
    TableName: coll,
    CommandType: 'INSERT',
    Command: JSON.stringify({ insert: coll, documents: [doc] })
  }])
}

// 读云库现存的 _secrets 单例（不存在/读不到都返回 {}）——
// 用于实现「本地为空 = 沿用云端现值」，避免重推密钥时把线上密钥抹掉或强制轮换。
let cloudReadError = null
function readCloudSecrets(envId) {
  try {
    const res = runCommand(envId, [{
      TableName: '_secrets',
      CommandType: 'QUERY',
      Command: JSON.stringify({ find: '_secrets', filter: {}, limit: 1 })
    }])
    // CLI 有时会把 "CloudBase CLI x.y.z / Try the tcb ai ..." 横幅打在 stdout 前面，
    // 直接 JSON.parse 会失败并把"云端已有值"误判成"云端为空"——真推时就可能轮换密钥。
    // 这里只截取第一个 { 到最后一个 } 之间的内容。
    const text = String(res || '')
    const from = text.indexOf('{')
    const to = text.lastIndexOf('}')
    if (from < 0 || to <= from) throw new Error('CLI 输出不是 JSON：' + text.slice(0, 120))
    const parsed = JSON.parse(text.slice(from, to + 1))
    const rows = ((parsed.data && parsed.data.results) || [])[0] || []
    return rows[0] || {}
  } catch (err) {
    cloudReadError = String((err && err.message) || err).slice(0, 200)
    console.log('· 读云库 _secrets 失败：' + cloudReadError)
    return {}
  }
}

function mask(value, keep) {
  const s = String(value || '')
  if (!s) return '(空)'
  // 密钥类一律只报长度：日志可能被贴到别处，任何字符都不该带出去。
  // keep 只给 AppID 这类**公开**标识用（它本来就写在客户端里）。
  if (!keep) return '(已设置，' + s.length + ' 字符)'
  if (s.length <= keep * 2) return s.slice(0, keep) + '…（' + s.length + ' 字符）'
  return s.slice(0, keep) + '…（' + s.length + ' 字符）'
}

function main() {
  const args = parseArgs(process.argv)
  if (args.help) {
    console.log('用法: node tools/push-secrets.js [--env <envId>] [--dry] [--from-ai-config]')
    console.log('  --from-ai-config  从 backend/ai-config.json 读 AI 三组（文本/视觉/语音）一并推送')
    return
  }
  let payload = {}
  if (!fs.existsSync(SECRETS_FILE)) {
    if (!args.fromAiConfig) {
      console.error('缺少 ' + SECRETS_FILE + '（可从 .secrets.example.json 复制一份再填）。')
      process.exitCode = 1
      return
    }
    console.log('· 未找到 .secrets.json —— 按 --from-ai-config 只推 AI 配置，其余项沿用云库现值')
  } else {
    try {
      payload = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'))
    } catch (err) {
      console.error('.secrets.json 不是合法 JSON：' + err.message)
      process.exitCode = 1
      return
    }
  }

  // 密钥的生成与合并放到下面统一处理（需要先读云库现值，见「本地为空 = 不动云端那一项」）

  // ---- 先读云库现值：**本地为空 = 不动云端那一项** ----
  // 为什么必须这样（2026-10-12 踩到）：本地 .secrets.json 被删/清空后重跑本脚本，
  //   ① sessionSecret 为空 → 原先会生成新密钥并覆盖云端 → 所有人现有登录态立即失效；
  //   ② wxAppSecret 为空 → 原先会把云端已配好的密钥**抹掉** → code2session 直接坏掉。
  // 现在改成逐项合并：本地有值才覆盖，本地为空则沿用云端现值（云端也没有才生成/留空）。
  const cloud = readCloudSecrets(args.env)

  // ⚠️ 硬闸门（2026-11-02 事故）：读不到云端时**绝不能继续写**。
  // 因为写入是"按字段合并"的：cloud 当成 {} 就会把本地没带的字段（比如 AI 密钥）
  // 整条覆盖成空 —— 这不是"没改动"，而是把线上配置抹了。
  // 确实要在读不到云端的情况下强制写，显式加 --force。
  if (cloudReadError && !args.force) {
    console.error('✗ 拒绝写入：读取云端 _secrets 失败（' + cloudReadError + '）')
    console.error('  继续写会把本地没带的字段整条覆盖成空。确认要强制写入请加 --force。')
    process.exitCode = 2
    return
  }
  const pick = function (localVal, cloudVal, label) {
    const l = String(localVal || '').trim()
    if (l) return { value: l, from: 'local', changed: false }
    const c = String(cloudVal || '').trim()
    if (c) {
      console.log('· ' + label + ' 本地为空 → 沿用云库现值（不会失效/不会被抹掉）')
      return { value: c, from: 'cloud', changed: false }
    }
    return { value: '', from: 'none', changed: false }
  }

  const session = pick(payload.sessionSecret, cloud.sessionSecret, 'sessionSecret')
  if (!session.value) {
    session.value = crypto.randomBytes(48).toString('hex')
    session.from = 'generated'
    console.log('· sessionSecret 本地与云端都为空 → 已生成一个 96 字符的随机密钥')
  }
  const appId = pick(payload.wxAppId, cloud.wxAppId, 'wxAppId')
  const appSecret = pick(payload.wxAppSecret, cloud.wxAppSecret, 'wxAppSecret')

  // ---- AI 三组（文本 / 视觉 / 语音）----
  // 来源：.secrets.json 的 `ai` 段，或 --from-ai-config 直接从 backend/ai-config.json 导入。
  // 同样逐项合并：本地为空 = 沿用云库现值（避免"重推密钥把 AI 配置抹了"）。
  // 云库里存成扁平的 aiTextKey/aiTextBaseUrl/... —— 与 cloud/secrets.js 的 AI_ENV_MAP 一一对应。
  const AI_FIELDS = [
    ['text', 'apiKey', 'aiTextKey'],
    ['text', 'baseUrl', 'aiTextBaseUrl'],
    ['text', 'model', 'aiTextModel'],
    ['vision', 'apiKey', 'aiVisionKey'],
    ['vision', 'baseUrl', 'aiVisionBaseUrl'],
    ['vision', 'model', 'aiVisionModel'],
    ['asr', 'apiKey', 'aiAsrKey'],
    ['asr', 'baseUrl', 'aiAsrBaseUrl'],
    ['asr', 'model', 'aiAsrModel'],
    ['asr', 'protocol', 'aiAsrProtocol'],
    // 腾讯云一句话识别（protocol=tencent）：签名用的是 SecretId/SecretKey，不是 apiKey/baseUrl。
    // 漏了这四行时，云端会显示"未配置 ASR"，配了也白配（2026-11-02 修）。
    ['asr', 'secretId', 'aiAsrSecretId'],
    ['asr', 'secretKey', 'aiAsrSecretKey'],
    ['asr', 'region', 'aiAsrRegion'],
    ['asr', 'engine', 'aiAsrEngine']
  ]
  let aiLocal = (payload && payload.ai) || {}
  if (args.fromAiConfig) {
    aiLocal = readAiConfigFile()
    if (!aiLocal) {
      console.error('读不到 backend/ai-config.json，无法 --from-ai-config。')
      process.exitCode = 1
      return
    }
    console.log('· 已从 backend/ai-config.json 读取 AI 三组配置（不打印 key 内容）')
  }
  const aiMerged = {}
  AI_FIELDS.forEach(function (f) {
    const group = f[0]
    const field = f[1]
    const dbKey = f[2]
    const localVal = (aiLocal[group] && aiLocal[group][field]) || ''
    const picked = pick(localVal, cloud[dbKey], dbKey)
    aiMerged[dbKey] = picked.value
  })

  // ---- 订阅消息模板 ID ----
  // 模板 ID **不是密钥**（客户端本来就要把它传给 wx.requestSubscribeMessage），
  // 但放云库可以让「填一次、客户端与定时函数三处一致」（见 cloud/secrets.js 的说明）。
  // 来源：.secrets.json 的 `subscribe.templates.{dueRemind,missedDose}`。
  const subLocal = (payload && payload.subscribe && payload.subscribe.templates) || {}
  const SUB_FIELDS = [
    ['dueRemind', 'subscribeDueRemind'],
    ['missedDose', 'subscribeMissedDose']
  ]
  SUB_FIELDS.forEach(function (f) {
    const picked = pick(subLocal[f[0]], cloud[f[1]], f[1])
    aiMerged[f[1]] = picked.value
  })

  // 生成的新密钥写回本地，保证本地那份始终可用
  let changed = false
  if (session.from === 'generated' || session.from === 'cloud') {
    if (payload.sessionSecret !== session.value) { payload.sessionSecret = session.value; changed = true }
  }
  if (changed && !args.dry) {
    fs.writeFileSync(SECRETS_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    console.log('· 已把生效的 sessionSecret 写回 .secrets.json（本地副本与云端一致）')
  }

  const hasWx = !!(appId.value && appSecret.value)
  console.log('环境: ' + args.env)
  console.log('wxAppId      : ' + mask(appId.value, 6) + '   [' + appId.from + ']   ← 公开标识，可显示前几位')
  console.log('wxAppSecret  : ' + mask(appSecret.value) + '   [' + appSecret.from + ']')
  console.log('sessionSecret: ' + mask(session.value) + '   [' + session.from + ']')
  if (cloud.adminUserIds && cloud.adminUserIds.length) {
    console.log('adminUserIds : ' + cloud.adminUserIds.length + ' 个   [cloud，原样保留]')
  }
  // AI 三组的就绪状态（只报有没有与长度，不回显内容）
  const aiReady = function (g) {
    // 腾讯云 ASR 走签名：有 SecretId+SecretKey 就算就绪（与 backend/ai.js 的 ready() 同口径）
    if (g === 'Asr' && String(aiMerged.aiAsrProtocol) === 'tencent') {
      return !!(aiMerged.aiAsrSecretId && aiMerged.aiAsrSecretKey)
    }
    const k = aiMerged['ai' + g + 'Key']
    const u = aiMerged['ai' + g + 'BaseUrl']
    return !!(k && u)
  }
  console.log('AI text      : ' + (aiReady('Text') ? '就绪 ✓' : '未配置（回落演示数据）') + '   模型 ' + (aiMerged.aiTextModel || '-'))
  console.log('AI vision    : ' + (aiReady('Vision') ? '就绪 ✓' : '未配置（识药回落演示数据并如实标注）') + '   模型 ' + (aiMerged.aiVisionModel || '-'))
  console.log('AI asr       : ' + (aiReady('Asr') ? '就绪 ✓' : '未配置（语音回落演示转写并如实标注）') + '   模型 ' + (aiMerged.aiAsrModel || '-'))
  console.log('订阅消息模板 : ' + (aiMerged.subscribeDueRemind && aiMerged.subscribeMissedDose
    ? '到点 + 漏服 均已配置 ✓'
    : (aiMerged.subscribeDueRemind || aiMerged.subscribeMissedDose ? '只配了一部分（缺的那个不会推）' : '未配置（不推微信消息，站内提醒照常）')))
  if (!hasWx) {
    console.log('\n⚠️ 微信凭据仍为空：code2session 不可用，登录会退回「设备身份」。')
    console.log('   要拿到跨重装都稳定的身份，请把**当前手机上那个小程序构建**所用的 AppID+AppSecret 填进 .secrets.json。')
  }

  const doc = Object.assign({
    _id: '_singleton',
    id: '_singleton',
    sessionSecret: String(session.value || ''),
    wxAppId: String(appId.value || ''),
    wxAppSecret: String(appSecret.value || ''),
    // 管理员名单本脚本不管，但**绝不能因为重推密钥就丢掉**
    adminUserIds: Array.isArray(cloud.adminUserIds) ? cloud.adminUserIds : [],
    updatedAt: Date.now()
  }, aiMerged)

  if (args.dry) {
    console.log('\n【DRY】只打印计划，不写入云库。')
    return
  }
  clearCollection(args.env, '_secrets')
  insertDoc(args.env, '_secrets', doc)
  console.log('\n完成：_secrets 单例已写入云库（云函数冷启动时装载）。')
  console.log('提示：密钥不进 git —— .secrets.json 已被 .gitignore 忽略。')
}

main()
