// tools/migrate-owner.js —— 给存量老人档案补「数据归属」(ownerId)
//
// 为什么需要这个脚本：
//   鉴权是 fail-closed 的——没有 ownerId 的档案，云端一律拒绝访问
//   （见 authz/index.js 的 'no-owner' 分支）。而现有的演示数据
//   （elder-demo-001 等）在加鉴权之前就存在，都没有这个字段。
//   不迁移就上线，表现是「登录成功但什么都看不到」，极易误判成部署失败。
//
// 用法：
//   node tools/migrate-owner.js --owner <userId> [选项]
//
// 选项：
//   --owner <id>   必需。把存量档案挂到这个用户名下。
//                  userId 从登录返回的 token 里取：token 形如 mock-token.<userId>，
//                  点号后面那段就是。云托管上线后换成真实 openid。
//   --file <path>  数据文件，默认 backend/data/db.json
//   --force        已有 ownerId 的档案也覆盖（默认跳过，避免误改别人的数据）
//   --dry          只报告将要改什么，不写盘
//
// 安全设计：
//   · 只动 elders[].ownerId 一个字段，其它字段一律不碰
//   · 写盘前自动备份成 db.json.bak-<时间戳>（本地数据文件不方便用 git 回滚）
//   · 不用 --force 时，已有归属的档案一律跳过——迁移脚本不该「顺手」改掉正确数据
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')

function parseArgs(argv) {
  const out = { file: path.join(ROOT, 'backend', 'data', 'db.json'), force: false, dry: false, owner: '' }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--owner') out.owner = String(argv[++i] || '').trim()
    else if (a === '--file') out.file = String(argv[++i] || '').trim()
    else if (a === '--force') out.force = true
    else if (a === '--dry') out.dry = true
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

function usage() {
  console.log([
    '',
    '用法: node tools/migrate-owner.js --owner <userId> [--file <path>] [--force] [--dry]',
    '',
    '  --owner <id>   必需。存量档案要挂到的用户（从登录 token 里取：mock-token.<userId>）',
    '  --file <path>  数据文件，默认 backend/data/db.json',
    '  --force        覆盖已有 ownerId（默认跳过）',
    '  --dry          只报告，不写盘',
    ''
  ].join('\n'))
}

function main() {
  const args = parseArgs(process.argv)
  if (args.help) return usage()
  if (!args.owner) {
    console.error('缺少 --owner <userId>。如果不确定自己的 userId，先登录一次，token 形如 mock-token.<userId>。')
    usage()
    process.exitCode = 1
    return
  }

  if (!fs.existsSync(args.file)) {
    console.error('数据文件不存在: ' + args.file)
    console.error('（还没跑过后端？先 npm run server 生成一次，或确认路径。）')
    process.exitCode = 1
    return
  }

  let raw
  try {
    raw = fs.readFileSync(args.file, 'utf8')
  } catch (err) {
    console.error('读不了数据文件: ' + err.message)
    process.exitCode = 1
    return
  }

  let payload
  try {
    payload = JSON.parse(raw)
  } catch (err) {
    console.error('数据文件不是合法 JSON，已中止（不会写盘）: ' + err.message)
    process.exitCode = 1
    return
  }

  const db = payload && payload.db
  if (!db || !Array.isArray(db.elders)) {
    console.error('数据文件结构不是预期的 { v, db: { elders: [...] } }，已中止。')
    process.exitCode = 1
    return
  }

  const total = db.elders.length
  const toFix = []
  const skipped = []
  db.elders.forEach(function (e) {
    if (!e || typeof e !== 'object') return
    if (e.ownerId && !args.force) { skipped.push(e); return }
    if (e.ownerId === args.owner && !args.force) { skipped.push(e); return }
    toFix.push(e)
  })

  console.log('数据文件 : ' + args.file)
  console.log('目标 owner: ' + args.owner)
  console.log('档案总数 : ' + total)
  console.log('将补归属 : ' + toFix.length)
  console.log('跳过(已有归属): ' + skipped.length)
  toFix.forEach(function (e) {
    console.log('  · ' + e.id + '  ' + (e.name || '(无名)') + (e.ownerId ? '  [原 owner=' + e.ownerId + ' → 覆盖]' : ''))
  })

  if (!toFix.length) {
    console.log('\n没有需要改的档案，退出。')
    return
  }
  if (args.dry) {
    console.log('\n--dry：只报告不写盘，未做任何修改。')
    return
  }

  // 先备份再写：本地数据文件不像源码那样能靠 git 回滚
  const backup = args.file + '.bak-' + Date.now()
  try {
    fs.copyFileSync(args.file, backup)
    console.log('\n已备份 → ' + backup)
  } catch (err) {
    console.error('备份失败，为安全起见中止写盘: ' + err.message)
    process.exitCode = 1
    return
  }

  toFix.forEach(function (e) { e.ownerId = args.owner })

  try {
    fs.writeFileSync(args.file, JSON.stringify(payload), 'utf8')
  } catch (err) {
    console.error('写盘失败: ' + err.message + '（备份仍在 ' + backup + '）')
    process.exitCode = 1
    return
  }

  console.log('已写入 ' + toFix.length + ' 条档案的 ownerId。')
  console.log('回滚：把 ' + backup + ' 覆盖回 ' + args.file)
}

main()
