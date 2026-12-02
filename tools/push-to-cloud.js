// tools/push-to-cloud.js —— 把本地 db.json 推送到云数据库
//
// 为什么需要：本地后端把数据放在 backend/data/db.json（一个 JSON 文件），
// 云端用的是文档数据库。这个脚本把前者按集合拆开、批量灌进后者。
//
// 用法：
//   node tools/push-to-cloud.js --env <envId> [选项]
//
// 选项：
//   --env <id>      必需。云开发环境 ID
//   --file <path>   数据文件，默认 backend/data/db.json
//   --owner <id>    顺便给没有归属的 elders 补 ownerId（等于内置了 migrate-owner 的效果）
//   --only <coll>   只推某个集合（调试用），可重复
//   --dry           只打印将要执行什么，不真正写入
//   --keep          保留目标集合已有数据（默认先清空，避免重复导入产生重复条目）
//
// 数据结构映射（与 cloud/mem-db.js 的约定一致，务必对齐）：
//   · 数组集合（elders/medicines/...）→ 每条一个文档，_id 用业务 id
//   · 单例对象（policy/quota/settings）→ 一个 _id='_singleton' 的文档
//   · 标量（seq/erasedAt）→ 收进 _meta 集合的 _singleton 文档
//
// 安全：默认先清空目标集合再写（幂等，可反复执行）；--keep 可改成追加。
'use strict'

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.join(__dirname, '..')

// 与 mem-db/db.json 顶层键一一对应
const ARRAY_COLLECTIONS = [
  'elders', 'medicines', 'plans', 'records', 'audits', 'planVersions',
  'inventories', 'visits', 'consents', 'erasureReceipts', 'tracks', 'notifies'
]
const SINGLETON_COLLECTIONS = ['policy', 'quota', 'settings']
const SCALAR_KEYS = ['seq', 'erasedAt']

// 单条命令的原始文档字节上限。
// ⚠️ 这个值不能拍脑袋：命令要经过**两层** JSON 转义（内层命令体 + 外层 shell 参数），
// 长度膨胀约 4 倍，而 Windows 命令行硬上限是 32767 字符。
// 4000 原始字节 → 转义后约 16000 字符，留足余量。
// 另外 insertBatch 还有自动降级：真超了会减半重试，不靠这个常量兜底。
const MAX_CMD_BYTES = 4000

function parseArgs(argv) {
  const out = {
    env: '', file: path.join(ROOT, 'backend', 'data', 'db.json'),
    owner: '', only: [], dry: false, keep: false
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--env') out.env = String(argv[++i] || '').trim()
    else if (a === '--file') out.file = String(argv[++i] || '').trim()
    else if (a === '--owner') out.owner = String(argv[++i] || '').trim()
    else if (a === '--only') out.only.push(String(argv[++i] || '').trim())
    else if (a === '--dry') out.dry = true
    else if (a === '--keep') out.keep = true
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

function usage() {
  console.log([
    '',
    '用法: node tools/push-to-cloud.js --env <envId> [--file <path>] [--owner <userId>]',
    '                                     [--only <coll>] [--dry] [--keep]',
    '',
    '  --env <id>     必需。云开发环境 ID（例如 cloud1-xxxxxxxx）',
    '  --file <path>  数据文件，默认 backend/data/db.json',
    '  --owner <id>   顺便给没有归属的 elders 补 ownerId',
    '  --only <coll>  只推某个集合（可重复）',
    '  --dry          只打印计划，不写入',
    '  --keep         保留目标集合已有数据（默认先清空）',
    ''
  ].join('\n'))
}

// 通过 CLI 执行一条文档数据库命令。
// 注意用 JSON.stringify 双层转义：外层是传给 shell 的参数，内层是命令体本身。
function runCommand(envId, cmdArray) {
  const payload = JSON.stringify(cmdArray)
  const shellCmd = 'tcb db nosql execute -e ' + envId + ' --command ' + JSON.stringify(payload)
  return execSync(shellCmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
}

function insertBatch(envId, coll, docs) {
  const payload = JSON.stringify([{
    TableName: coll,
    CommandType: 'INSERT',
    Command: JSON.stringify({ insert: coll, documents: docs })
  }])
  const shellCmd = 'tcb db nosql execute -e ' + envId + ' --command ' + JSON.stringify(payload)
  try {
    return execSync(shellCmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
  } catch (err) {
    // 自动降级：命令太长就减半重试。
    // 为什么不只靠 MAX_CMD_BYTES 这个常量控制——转义后的实际长度受文档内容影响
    // （字段名长短、是否有中文都会变），常量估不准；这里按真实报错自适应，
    // 单条文档本身超长时（halve 到 1 仍失败）就明确报错，不静默丢数据。
    const msg = String((err && (err.stderr || err.message)) || '')
    if (/太长|too long|command line/i.test(msg) && docs.length > 1) {
      const half = Math.ceil(docs.length / 2)
      insertBatch(envId, coll, docs.slice(0, half))
      return insertBatch(envId, coll, docs.slice(half))
    }
    throw new Error('写入 ' + coll + ' 失败（' + docs.length + ' 条）: ' + msg.slice(0, 200))
  }
}

function clearCollection(envId, coll) {
  return runCommand(envId, [{
    TableName: coll,
    CommandType: 'DELETE',
    Command: JSON.stringify({ delete: coll, deletes: [{ q: {}, limit: 0 }] })
  }])
}

function main() {
  const args = parseArgs(process.argv)
  if (args.help) return usage()
  if (!args.env) {
    console.error('缺少 --env <envId>（云开发环境 ID）。')
    usage()
    process.exitCode = 1
    return
  }
  if (!fs.existsSync(args.file)) {
    console.error('数据文件不存在: ' + args.file)
    process.exitCode = 1
    return
  }

  const payload = JSON.parse(fs.readFileSync(args.file, 'utf8'))
  const db = payload && payload.db
  if (!db) {
    console.error('数据文件结构不是 { v, db }，已中止。')
    process.exitCode = 1
    return
  }

  // 可选：导入前补 ownerId（否则云端鉴权会把无归属的档案全部拒掉）
  if (args.owner && Array.isArray(db.elders)) {
    let fixed = 0
    db.elders.forEach(function (e) {
      if (!e.ownerId) { e.ownerId = args.owner; fixed++ }
    })
    console.log('已给 ' + fixed + ' 条档案补 ownerId = ' + args.owner)
  }

  const wanted = function (c) { return !args.only.length || args.only.indexOf(c) > -1 }
  let totalDocs = 0
  let totalBatches = 0

  console.log('\n环境: ' + args.env)
  console.log('数据: ' + args.file)
  console.log(args.dry ? '【DRY 模式】只打印计划，不写入\n' : '')

  // ---- 数组集合 ----
  ARRAY_COLLECTIONS.forEach(function (coll) {
    if (!wanted(coll)) return
    const list = Array.isArray(db[coll]) ? db[coll] : []
    console.log('· ' + coll.padEnd(18) + list.length + ' 条')
    if (!list.length) {
      // 空集合也要清一下，保证「本地空 = 云端空」语义一致
      if (!args.keep && !args.dry) clearCollection(args.env, coll)
      return
    }
    // 每条文档用业务 id 作为 _id（与 mem-db 约定一致）
    const docs = list.map(function (d) {
      const doc = Object.assign({}, d)
      if (doc.id !== undefined && doc._id === undefined) doc._id = String(doc.id)
      return doc
    })
    // 按体积分批：命令太长会被命令行截断
    let batch = []
    let bytes = 0
    const flush = function () {
      if (!batch.length) return
      if (args.dry) { totalBatches++; totalDocs += batch.length; batch = []; bytes = 0; return }
      insertBatch(args.env, coll, batch)
      totalBatches++
      totalDocs += batch.length
      batch = []
      bytes = 0
    }
    if (!args.keep && !args.dry) clearCollection(args.env, coll)
    docs.forEach(function (d) {
      const size = JSON.stringify(d).length
      if (bytes + size > MAX_CMD_BYTES) flush()
      batch.push(d)
      bytes += size
    })
    flush()
  })

  // ---- 单例集合 ----
  SINGLETON_COLLECTIONS.forEach(function (coll) {
    if (!wanted(coll)) return
    const val = db[coll]
    if (!val || typeof val !== 'object') return
    const doc = Object.assign({ _id: '_singleton' }, val)
    console.log('· ' + coll.padEnd(18) + '单例')
    if (!args.dry) {
      if (!args.keep) clearCollection(args.env, coll)
      insertBatch(args.env, coll, [doc])
    }
    totalDocs++
    totalBatches++
  })

  // ---- 标量 → _meta._singleton ----
  const meta = { _id: '_singleton' }
  let hasScalar = false
  SCALAR_KEYS.forEach(function (k) {
    if (db[k] !== undefined) { meta[k] = db[k]; hasScalar = true }
  })
  if (hasScalar && wanted('_meta')) {
    console.log('· ' + '_meta'.padEnd(18) + '标量 ' + SCALAR_KEYS.join('/'))
    if (!args.dry) {
      if (!args.keep) clearCollection(args.env, '_meta')
      insertBatch(args.env, '_meta', [meta])
    }
    totalDocs++
    totalBatches++
  }

  console.log('\n' + (args.dry ? '计划' : '完成') + '：' + totalDocs + ' 个文档 / ' + totalBatches + ' 批')
  if (!args.dry) {
    console.log('提示：如需给存量档案补归属，用 --owner <userId> 重跑本脚本，或单独跑 tools/migrate-owner.js。')
  }
}

main()
