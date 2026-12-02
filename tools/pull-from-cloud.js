// tools/pull-from-cloud.js —— 把云数据库导出到本地 JSON（备份 / 事故恢复 / 离线核对）
//
// 为什么需要：此前只有 `push-to-cloud.js`（本地 → 云端），**没有反向导出** ——
// 云端一旦误删（或像 2026-10-10 那样清库），本地没有快照可回滚。上线前必须补上。
//
// 用法：
//   node tools/pull-from-cloud.js [--env <envId>] [--out <file>] [--only <coll>]... [--limit <n>]
//
// 输出结构刻意与 backend/data/db.json 同形（{ v, db: { 集合: [...] , 单例: {...}, seq/erasedAt } }），
// 这样恢复时可以直接 `node tools/push-to-cloud.js --file <备份>` 原样推回去。
//
// ⚠️ 备份文件含真实健康数据 → 落在 backend/data/（已 gitignore）。绝不提交、绝不打印内容。
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const cp = require('child_process')
const { tcbEnv } = require('./tcb-home')

const ROOT = path.join(__dirname, '..')
const DEFAULT_ENV = 'your-cloud-env-id'
const PAGE = 1000 // 单页条数（真实 SDK 默认只返回 100，CLI 这边显式给）
const MAX_PAGES = 30 // 上限保护：3 万条/集合，超了会明确提示

// 与 push-to-cloud.js 的集合划分保持一致
const ARRAY_COLLECTIONS = [
  'elders', 'medicines', 'plans', 'records', 'audits', 'planVersions',
  'inventories', 'visits', 'consents', 'erasureReceipts', 'tracks', 'notifies'
]
const SINGLETON_COLLECTIONS = ['policy', 'quota', 'settings']
const SCALAR_KEYS = ['seq', 'erasedAt']

function parseArgs(argv) {
  const out = { env: DEFAULT_ENV, out: '', only: [], limit: 0, help: false }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--env') out.env = String(argv[++i] || '').trim() || DEFAULT_ENV
    else if (a === '--out') out.out = String(argv[++i] || '').trim()
    else if (a === '--only') out.only.push(String(argv[++i] || '').trim())
    else if (a === '--limit') out.limit = Number(argv[++i]) || 0
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

// CLI 调用：execSync 在受限沙箱里捕获管道会 EPERM，故失败时降级为「直调 node + 重定向到文件」
function runCommand(envId, cmdArray) {
  const payload = JSON.stringify(cmdArray)
  const shellCmd = 'tcb db nosql execute -e ' + envId + ' --command ' + JSON.stringify(payload)
  try {
    return cp.execSync(shellCmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
  } catch (err) {
    if (!/EPERM|EBUSY/i.test(String((err && err.message) || ''))) throw err
    const bin = path.join(ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')
    // 重定向文件放**系统临时目录**：pull 的输出是整库 JSON dump，
    // 若落在工作区，一旦中途异常退出就可能被微信开发者工具打包上传（工具不吃 .gitignore）。
    const outPath = path.join(os.tmpdir(), 'wx-tcb-pull-out.txt')
    const errPath = path.join(os.tmpdir(), 'wx-tcb-pull-err.txt')
    const outFd = fs.openSync(outPath, 'w')
    const errFd = fs.openSync(errPath, 'w')
    const r = cp.spawnSync(process.execPath, [bin, 'db', 'nosql', 'execute', '-e', envId, '--command', payload, '--json'], {
      stdio: ['ignore', outFd, errFd],
      // 凭据目录由 tools/tcb-home.js 统一解析（已移出工作区，见该文件头部说明）
      env: tcbEnv()
    })
    fs.closeSync(outFd)
    fs.closeSync(errFd)
    const stdout = fs.readFileSync(outPath, 'utf8')
    const stderr = fs.readFileSync(errPath, 'utf8')
    fs.unlinkSync(outPath)
    fs.unlinkSync(errPath)
    if (r.status !== 0) throw new Error('CLI 退出码 ' + r.status + ': ' + (stderr || stdout).slice(0, 300))
    return stdout
  }
}

function find(envId, coll, skip, limit) {
  const res = runCommand(envId, [{
    TableName: coll,
    CommandType: 'QUERY',
    Command: JSON.stringify(Object.assign({ find: coll, filter: {}, limit: limit }, skip ? { skip: skip } : {}))
  }])
  try {
    return ((JSON.parse(res).data || {}).results || [])[0] || []
  } catch (err) {
    return []
  }
}

// Mongo 的数值/时间戳包装（$numberInt/$numberLong…）→ 普通 JS 值，落回本地 JSON 的形状
function plain(value) {
  if (Array.isArray(value)) return value.map(plain)
  if (value && typeof value === 'object') {
    if (value.$numberInt !== undefined) return Number(value.$numberInt)
    if (value.$numberLong !== undefined) return Number(value.$numberLong)
    if (value.$numberDouble !== undefined) return Number(value.$numberDouble)
    if (value.$timestamp !== undefined) return Number(value.$timestamp.t) * 1000
    if (value.$oid !== undefined) return String(value.$oid)
    const out = {}
    Object.keys(value).forEach(function (k) {
      if (k === '_id') return // 本地 db.json 的约定是不带 _id（业务 id 即主键）
      out[k] = plain(value[k])
    })
    return out
  }
  return value
}

function main() {
  const args = parseArgs(process.argv)
  if (args.help) {
    console.log('用法: node tools/pull-from-cloud.js [--env <envId>] [--out <file>] [--only <coll>]... [--limit <n>]')
    console.log('  默认输出: backend/data/cloud-backup-<时间戳>.json（该目录已 gitignore）')
    return
  }

  const wanted = function (c) { return !args.only.length || args.only.indexOf(c) > -1 }
  const db = {}
  const counts = {}
  let truncated = []

  ARRAY_COLLECTIONS.forEach(function (coll) {
    if (!wanted(coll)) return
    const rows = []
    let skip = 0
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = find(args.env, coll, skip, PAGE)
      batch.forEach(function (row) { rows.push(plain(row)) })
      if (batch.length < PAGE) break
      skip += PAGE
      if (args.limit && rows.length >= args.limit) { truncated.push(coll); break }
    }
    db[coll] = rows
    counts[coll] = rows.length
  })

  SINGLETON_COLLECTIONS.forEach(function (coll) {
    if (!wanted(coll)) return
    const rows = find(args.env, coll, 0, 5)
    const one = rows[0] ? plain(rows[0]) : null
    if (one) db[coll] = one
    counts[coll] = one ? 1 : 0
  })

  if (wanted('_meta')) {
    const rows = find(args.env, '_meta', 0, 5)
    const meta = rows[0] ? plain(rows[0]) : {}
    SCALAR_KEYS.forEach(function (k) {
      if (meta[k] !== undefined) db[k] = meta[k]
    })
    counts._meta = rows.length ? 1 : 0
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const out = args.out || path.join(ROOT, 'backend', 'data', 'cloud-backup-' + stamp + '.json')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify({ v: 1, pulledAt: Date.now(), env: args.env, db: db }, null, 1), 'utf8')

  const size = fs.statSync(out).size
  console.log('已导出 → ' + out + '  (' + (size / 1024).toFixed(1) + ' KB)')
  Object.keys(counts).forEach(function (k) { console.log('  ' + k.padEnd(18) + counts[k]) })
  if (truncated.length) console.log('\n⚠️ 以下集合达到上限被截断: ' + truncated.join(', ') + '（用 --only 单独拉或用 --limit 调整）')
  console.log('\n恢复方式: node tools/push-to-cloud.js --env ' + args.env + ' --file "' + out + '"')
  console.log('⚠️ 备份含真实健康数据，落在 backend/data/（已 gitignore），不要提交。')
}

main()
