// tools/retarget-owner.js —— 把云端存量档案的归属改挂到另一个身份
//
// 什么时候需要它：
//   · 登录身份换过（例如从「每次登录随机生成」换成 openid / 设备身份）之后，
//     老档案的 ownerId 不再等于任何在线身份 → 主人「看不到自己建的档案」；
//   · 把演示档案认领给某个真实用户（§5 步骤 5 的云端等价做法）。
//
// 用法：
//   node tools/retarget-owner.js --env <envId> --list
//   node tools/retarget-owner.js --env <envId> --to <userId> [--from <oldOwnerId>] [--id <elderId>] [--dry] [--yes]
//
// 安全设计：
//   · 默认**只打印计划**，必须显式加 --yes 才写库；
//   · 支持 --from / --id 收窄范围，避免误伤其它档案；
//   · 改的只是 elders.ownerId 一个字段，不动任何业务数据。
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const cp = require('child_process')
const { tcbEnv } = require('./tcb-home')

const ROOT = path.join(__dirname, '..')
const DEFAULT_ENV = 'your-cloud-env-id'

function parseArgs(argv) {
  const out = { env: DEFAULT_ENV, to: '', from: '', id: '', dry: false, yes: false, list: false, help: false }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--env') out.env = String(argv[++i] || '').trim() || DEFAULT_ENV
    else if (a === '--to') out.to = String(argv[++i] || '').trim()
    else if (a === '--from') out.from = String(argv[++i] || '').trim()
    else if (a === '--id') out.id = String(argv[++i] || '').trim()
    else if (a === '--dry') out.dry = true
    else if (a === '--yes') out.yes = true
    else if (a === '--list') out.list = true
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

// CLI 调用：execSync 在受限沙箱里捕获管道会 EPERM，故失败时降级为「直调 node + 重定向到文件」
function runCommand(envId, cmdArray) {
  const payload = JSON.stringify(cmdArray)
  const shellCmd = 'tcb db nosql execute -e ' + envId + ' --command ' + JSON.stringify(payload)
  try {
    return cp.execSync(shellCmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
  } catch (err) {
    if (!/EPERM|EBUSY/i.test(String((err && err.message) || ''))) throw err
    const bin = path.join(ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')
    // 重定向文件放**系统临时目录**（工作区里的临时产物有被上传的风险）
    const outPath = path.join(os.tmpdir(), 'wx-tcb-retarget-out.txt')
    const errPath = path.join(os.tmpdir(), 'wx-tcb-retarget-err.txt')
    const outFd = fs.openSync(outPath, 'w')
    const errFd = fs.openSync(errPath, 'w')
    const r = cp.spawnSync(process.execPath, [bin, 'db', 'nosql', 'execute', '-e', envId, '--command', payload, '--json'], {
      stdio: ['ignore', outFd, errFd],
      // 凭据目录由 tools/tcb-home.js 统一解析（已移出工作区，见该文件头部说明）：
      // 若在此写死 <工作区>/.tcb-home，CLI 读不到登录态时会**把新的 auth.json 写回工作区**。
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

function find(envId, coll, filter, limit) {
  const res = runCommand(envId, [{
    TableName: coll,
    CommandType: 'QUERY',
    Command: JSON.stringify({ find: coll, filter: filter || {}, limit: limit || 50 })
  }])
  try {
    return ((JSON.parse(res).data || {}).results || [])[0] || []
  } catch (err) {
    return []
  }
}

function update(envId, coll, q, set) {
  return runCommand(envId, [{
    TableName: coll,
    CommandType: 'UPDATE',
    Command: JSON.stringify({ update: coll, updates: [{ q: q, u: { $set: set } }] })
  }])
}

function num(v) {
  if (v && typeof v === 'object' && v.$numberLong) return Number(v.$numberLong)
  if (v && typeof v === 'object' && v.$numberInt) return Number(v.$numberInt)
  if (v && typeof v === 'object' && v.$numberDouble) return Number(v.$numberDouble)
  return Number(v) || 0
}

function ts(v) {
  const n = num(v)
  return n ? new Date(n).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : ''
}

function main() {
  const args = parseArgs(process.argv)
  if (args.help) {
    console.log('用法:')
    console.log('  node tools/retarget-owner.js --env <envId> --list')
    console.log('  node tools/retarget-owner.js --env <envId> --to <userId> [--from <oldOwnerId>] [--id <elderId>] [--dry] [--yes]')
    return
  }

  console.log('环境: ' + args.env)
  const elders = find(args.env, 'elders', {}, 50)
  console.log('\n当前档案（id / ownerId / 创建时间）:')
  if (!elders.length) console.log('  (无)')
  elders.forEach(function (e) {
    console.log('  ' + e.id + '  ownerId=' + (e.ownerId || '(无)') + '  ' + ts(e.createdAt))
  })

  // 登录身份记录：2026-10-12 起写在 `loginLog`（旧的 `_logins` 因下划线开头、SDK 建不了集合，
  // 写入一直静默失败）。这里两个都读，兼容旧环境里可能已存在的那份。
  let logins = find(args.env, 'loginLog', {}, 5)
  if (!logins.length) logins = find(args.env, '_logins', {}, 5)
  if (logins.length) {
    console.log('\n最近一次登录身份（排障用）:')
    logins.forEach(function (l) {
      console.log('  lastUserId=' + (l.lastUserId || '(空)') + '  identity=' + (l.identity || '') + '  at=' + ts(l.at))
    })
  } else {
    console.log('\n（还没有登录身份记录：loginLog 为空）')
  }

  if (args.list || !args.to) {
    console.log('\n未指定 --to，只报告不修改。')
    return
  }

  const targets = elders.filter(function (e) {
    if (args.id && e.id !== args.id) return false
    if (args.from && String(e.ownerId || '') !== args.from) return false
    return true
  })
  console.log('\n将把以下 ' + targets.length + ' 份档案的 ownerId 改为 ' + args.to + ':')
  targets.forEach(function (e) {
    console.log('  ' + e.id + '  ' + (e.ownerId || '(无)') + ' → ' + args.to)
  })
  if (!targets.length) {
    console.log('没有命中任何档案，退出。')
    return
  }
  if (args.dry || !args.yes) {
    console.log('\n' + (args.dry ? '--dry' : '未加 --yes') + '：只报告不写库。确认无误后重跑并加 --yes。')
    return
  }

  targets.forEach(function (e) {
    update(args.env, 'elders', { id: e.id }, { ownerId: args.to })
  })
  console.log('\n完成：已改挂 ' + targets.length + ' 份档案。')
  console.log('提示：改的是 elders.ownerId 一个字段，业务数据未动；下一节再跑 --list 复核。')
}

main()
