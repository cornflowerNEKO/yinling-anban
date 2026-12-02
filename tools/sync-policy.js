// tools/sync-policy.js —— 隐私授权清单文案的「代码 ↔ 云库」同步与漂移检测
//
// 为什么需要它（2026-10-12 真实事故）：
//   `GET /api/consent/policy` 的文案在云端是从**云库集合 `policy/_singleton`** 读的，
//   而代码里的单一来源是 `mock/data.js` 的 `policy` 种子。这份文案早期被播种进云库后，
//   改代码**完全不生效** —— 线上一直显示旧文案：它还承诺「回答『这个和那个能不能一起吃』这类问题」，
//   可我们明确不做这种医疗判断（会转介医生/子女）。用户看到的正是那份旧数据，
//   表现为"同意页文案不对/承诺了做不到的事"。所以要有工具能查漂移、能推新。
//
// 用法：
//   node tools/sync-policy.js --check      只比较，漂移则 exit 1（可放进 CI/门禁）
//   node tools/sync-policy.js --push       把代码里的文案写入云库（覆盖运行时可覆盖层）
//   node tools/sync-policy.js --diff       打印逐字段差异（便于确认改了什么）
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')

const ROOT = path.join(__dirname, '..')
const ENV = process.env.TCB_ENV_ID || 'your-cloud-env-id'
const HOME = process.env.TCB_HOME || path.join(os.homedir(), '.tcb-home')

const args = process.argv.slice(2)
const CHECK = args.indexOf('--check') > -1
const PUSH = args.indexOf('--push') > -1
const DIFF = args.indexOf('--diff') > -1

function runCli(cmdArray) {
  const o = path.join(os.tmpdir(), 'sp-o.txt')
  const e = path.join(os.tmpdir(), 'sp-e.txt')
  const of = fs.openSync(o, 'w')
  const ef = fs.openSync(e, 'w')
  const r = cp.spawnSync(process.execPath, [
    path.join(ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb'),
    'db', 'nosql', 'execute', '-e', ENV, '--command', JSON.stringify(cmdArray), '--json'
  ], {
    stdio: ['ignore', of, ef],
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      USERPROFILE: HOME,
      HOMEDRIVE: path.parse(HOME).root.replace(/\\$/, ''),
      HOMEPATH: HOME.slice(path.parse(HOME).root.length - 1),
      CLOUDBASE_CI: '1',
      CLOUDBASE_CIID: '1',
      TCB_DISABLE_REPORT: '1'
    })
  })
  fs.closeSync(of)
  fs.closeSync(ef)
  const raw = fs.readFileSync(o, 'utf8')
  const errtxt = fs.readFileSync(e, 'utf8')
  try { fs.unlinkSync(o); fs.unlinkSync(e) } catch (err) { /* 忽略 */ }
  if (r.status !== 0) throw new Error('CLI 失败：' + String(raw || errtxt).replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200))
  try {
    return (JSON.parse(raw).data.results || [])[0] || []
  } catch (err) {
    return []
  }
}

const codePolicy = require(path.join(ROOT, 'mock', 'data')).policy

function cloudPolicy() {
  const rows = runCli([{ TableName: 'policy', CommandType: 'QUERY', Command: JSON.stringify({ find: 'policy', filter: {}, limit: 3 }) }])
  const row = rows[0]
  if (!row) return null
  return row
}

// 只比"会展示给用户"的字段：key/name/purpose/decline/covers
function comparable(p) {
  const out = { version: p.version || '', scopes: [] }
  ;(p.scopes || []).forEach(function (s) {
    out.scopes.push({
      key: s.key,
      name: s.name,
      purpose: s.purpose,
      decline: s.decline,
      covers: (s.covers || []).slice().sort()
    })
  })
  return out
}

function main() {
  const cloud = cloudPolicy()
  const a = JSON.stringify(comparable(codePolicy), null, 1)
  const b = cloud ? JSON.stringify(comparable(cloud), null, 1) : ''
  const same = a === b

  console.log('  代码（mock/data.js）: version=' + codePolicy.version + '  卡片=' + (codePolicy.scopes || []).length)
  console.log('  云库（policy/_singleton）: ' + (cloud ? ('version=' + (cloud.version || '') + '  卡片=' + ((cloud.scopes || []).length)) : '无记录'))
  console.log('  是否一致: ' + (same ? '一致 ✓' : '★ 有漂移'))

  if (DIFF && !same) {
    console.log('\n=== 逐项差异 ===')
    const cs = comparable(codePolicy).scopes
    const ks = cloud ? comparable(cloud).scopes : []
    cs.forEach(function (s, i) {
      const k = ks[i] || {}
      ;['name', 'purpose', 'decline'].forEach(function (f) {
        if (String(s[f] || '') !== String(k[f] || '')) {
          console.log('  [' + s.key + '] ' + f)
          console.log('     代码: ' + String(s[f] || '').slice(0, 120))
          console.log('     云库: ' + String(k[f] || '').slice(0, 120))
        }
      })
    })
  }

  if (PUSH) {
    // 先 UPDATE（文档通常已存在），没命中再 REPLACE/插入 —— CLI 对已存在文档的
    // REPLACE 行为在不同版本上不一致，这样写两种版本都能落地。
    const set = Object.assign({}, codePolicy)
    delete set._id
    // 按 `_id` 匹配（云库里这份文档只有 `_id`，没有业务 `id` 字段 —— 按 id 查会命中 0 条，
    // 这是 2026-10-12 实测踩到的：UPDATE 返回 n=0，看起来"没报错但没改"）
    const upd = runCli([{
      TableName: 'policy',
      CommandType: 'UPDATE',
      Command: JSON.stringify({ update: 'policy', updates: [{ q: { _id: '_singleton' }, u: { $set: set } }] })
    }])
    const matched = JSON.stringify(upd).indexOf('"n":') > -1 ? JSON.parse(JSON.stringify(upd)) : upd
    console.log('  UPDATE 返回: ' + JSON.stringify(matched).slice(0, 120))
    const after = cloudPolicy()
    const same2 = after && JSON.stringify(comparable(after)) === JSON.stringify(comparable(codePolicy))
    if (!same2) {
      console.log('  UPDATE 没写进去，改用 REPLACE 插入…')
      runCli([{
        TableName: 'policy',
        CommandType: 'REPLACE',
        Command: JSON.stringify({ insert: 'policy', documents: [Object.assign({ _id: '_singleton', id: '_singleton' }, codePolicy)] })
      }])
    }
    const final = cloudPolicy()
    const ok = final && JSON.stringify(comparable(final)) === JSON.stringify(comparable(codePolicy))
    console.log('  同步结果: ' + (ok ? '已一致 ✓' : '★ 仍未一致，请手动核对该集合'))
    if (!ok) process.exitCode = 1
    return
  }

  if (CHECK && !same) {
    console.log('\n处理：文案要改就改 mock/data.js，再跑 node tools/sync-policy.js --push')
    process.exitCode = 1
    return
  }
  if (!CHECK && !PUSH && !DIFF) {
    console.log('\n提示：--check 查漂移 / --push 同步到云库 / --diff 看逐项差异')
  }
}

main()
