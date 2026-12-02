// tools/seed-collections.js —— 确保云数据库里"新功能引入的新集合"已存在
//
// 为什么需要（2026-10-14 踩到）：
//   云数据库的集合**不会**随首次写入自动创建。往一个从未存在过的集合 add/update，
//   直接报 ResourceNotFound（DATABASE_COLLECTION_NOT_EXIST）。
//   本地/测试用的是内存桩（cloud/mem-db.js 的 collection() 会 ensure），
//   所以这个坑**单测和门禁全绿也发现不了**，一上真机就炸。
//
//   本次踩的是：家庭配对（_pairings）与用户资料（_profiles）两个新集合。
//   handler 里虽有 ensureCollection()（调 db.createCollection），但那条路在本项目
//   没兜住（SDK 侧行为与预期不符），所以保留这个 CLI 种子脚本作为**确定可用**的兜底。
//
// 用法：
//   node tools/seed-collections.js            # 确保下面清单里的集合都存在
//   node tools/seed-collections.js --check    # 只检查，不写
'use strict'

const cp = require('child_process')
const path = require('path')
const fs = require('fs')
const h = require('./tcb-home')

const ENV = process.env.TCB_ENV || 'your-cloud-env-id'
const BIN = path.join(h.ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')

// 新增集合时**必须**往这里加一行，并在部署清单里跑一次本脚本。
// 已有的业务集合（elders/medicines/...）由 tools/push-to-cloud.js 首次导入时创建，
// 不在此清单内。
const REQUIRED = [
  { name: '_pairings', why: '家庭配对：一次性配对码（子女端生成、老人端输入）' },
  { name: '_profiles', why: '用户资料：头像/昵称按 userId 持久化' }
]

function exec(cmdArr) {
  const op = path.join(h.ROOT, '.tmp-seed-o.txt')
  const ep = path.join(h.ROOT, '.tmp-seed-e.txt')
  const o = fs.openSync(op, 'w')
  const e = fs.openSync(ep, 'w')
  const r = cp.spawnSync(process.execPath, [BIN].concat(cmdArr),
    { stdio: ['ignore', o, e], env: h.tcbEnv() })
  fs.closeSync(o); fs.closeSync(e)
  const out = fs.readFileSync(op, 'utf8')
  const err = fs.readFileSync(ep, 'utf8')
  fs.unlinkSync(op); fs.unlinkSync(ep)
  return { status: r.status, out: out, err: err }
}

function countDocs(coll) {
  const payload = JSON.stringify([{
    TableName: coll, CommandType: 'COMMAND',
    Command: JSON.stringify({ count: coll })
  }])
  const r = exec(['db', 'nosql', 'execute', '-e', ENV, '--command', payload, '--json'])
  // count 失败（集合不存在）时返回 null；成功时解析 $numberInt
  if (/COLLECTION_NOT_EXIST|not exist/i.test(r.out + r.err)) return null
  const m = r.out.match(/"n":\s*\{\s*"\$numberInt":\s*"(\d+)"/)
  return m ? Number(m[1]) : null
}

function seedOne(coll) {
  // 写一条 _id 固定的占位文档（与 push-to-cloud.js 建集合同一机制）
  const payload = JSON.stringify([{
    TableName: coll, CommandType: 'INSERT',
    Command: JSON.stringify({
      insert: coll,
      documents: [{
        _id: '_seed', id: '_seed',
        note: '集合初始化占位（' + coll + ' 功能需要此集合；本行不是业务数据）',
        createdAt: Date.now()
      }]
    })
  }])
  const r = exec(['db', 'nosql', 'execute', '-e', ENV, '--command', payload, '--json'])
  return /"n"/.test(r.out) || /"ok"/.test(r.out)
}

function main() {
  const checkOnly = process.argv.indexOf('--check') > -1
  console.log('环境: ' + ENV + (checkOnly ? '（--check 只检查，不写）' : ''))
  let bad = 0
  REQUIRED.forEach(function (item) {
    const n = countDocs(item.name)
    if (n === null) {
      if (checkOnly) {
        console.log('  ✗ ' + item.name + ' 不存在 —— ' + item.why)
        bad++
        return
      }
      const ok = seedOne(item.name)
      console.log((ok ? '  ✓ ' : '  ✗ ') + item.name + (ok ? ' 已创建并写入占位' : ' 创建失败'))
      if (!ok) bad++
      return
    }
    console.log('  ✓ ' + item.name + ' 已存在（' + n + ' 条）')
  })
  if (bad) {
    console.log('\n有 ' + bad + ' 个集合未就绪。新功能上真机前必须跑通本脚本。')
    process.exitCode = 1
    return
  }
  console.log('\n全部就绪。')
}

main()
