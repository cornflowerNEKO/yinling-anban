// tools/e2e-pair.js —— 线上端到端验证：家庭配对 + 用户资料持久化
//
// 为什么需要这个脚本：沙箱内**出站 HTTPS 不可用**（curl 连不出去），
// 但 `tcb fn invoke` 能直接触发云函数 —— 于是可以在本地对线上做完整链路验证。
//
// 覆盖的链路（全部走真实云数据库）：
//   ① 两个身份登录（模拟"老人一个微信、子女一个微信"）
//   ② 子女端建档 → 生成配对码
//   ③ 老人端输入前看不到（隔离正确）
//   ④ 老人端输入配对码加入
//   ⑤ 老人端能看到档案、能读药品（家庭访问生效）
//   ⑥ 老人端不能删档案（破坏性操作仅 owner）
//   ⑦ 用户资料（昵称）写入后能读回（持久化生效）
//   ⑧ 清理现场
//
// 用法：node tools/e2e-pair.js
'use strict'

const cp = require('child_process')
const path = require('path')
const fs = require('fs')
const h = require('./tcb-home')

const ENV = 'your-cloud-env-id'
const BIN = path.join(h.ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')

function call(method, p, token, body) {
  const op = path.join(h.ROOT, '.tmp-e2e-o.txt')
  const ep = path.join(h.ROOT, '.tmp-e2e-e.txt')
  const o = fs.openSync(op, 'w')
  const e = fs.openSync(ep, 'w')
  const ev = {
    httpMethod: method, path: p,
    headers: token ? { authorization: 'Bearer ' + token } : {},
    body: body ? JSON.stringify(body) : '{}'
  }
  cp.spawnSync(process.execPath, [BIN, 'fn', 'invoke', 'api', '-e', ENV, '-d', JSON.stringify(ev)],
    { stdio: ['ignore', o, e], env: h.tcbEnv() })
  fs.closeSync(o); fs.closeSync(e)
  const out = fs.readFileSync(op, 'utf8')
  fs.unlinkSync(op); fs.unlinkSync(ep)
  const m = out.match(/Return result：([^\n]*)/)
  if (!m) return null
  try { return JSON.parse(JSON.parse(m[1]).body) } catch (err) { return null }
}

const results = []
function check(name, ok, detail) {
  results.push(ok)
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail !== undefined && detail !== '' && !ok ? '  → ' + detail : ''))
}

async function main() {
  console.log('环境: ' + ENV)
  console.log('（沙箱内出站不可用，这里用 tcb fn invoke 直调线上云函数）\n')

  const DK_A = 'e2e-a-' + Date.now()
  const DK_B = 'e2e-b-' + Date.now()

  const la = await call('POST', '/auth/login', null, { deviceKey: DK_A })
  const lb = await call('POST', '/auth/login', null, { deviceKey: DK_B })
  const TA = la && la.data && la.data.token
  const TB = lb && lb.data && lb.data.token
  check('① 两端各自登录（两个身份）', !!TA && !!TB)

  const ec = await call('POST', '/api/elder', TA,
    { name: '端到端验证老人', relation: '父亲', birthYear: '1946', city: '北京市' })
  const eid = ec && ec.data && ec.data.elder && ec.data.elder.id
  check('② 子女端建档', !!eid, ec && ec.message)

  const pc = await call('POST', '/api/pair/create', TA, { elderId: eid })
  const code = pc && pc.data && pc.data.code
  check('③ 生成 6 位配对码', /^\d{6}$/.test(String(code)), pc && pc.message)

  const before = await call('GET', '/api/elder/list', TB, {})
  const seenBefore = ((before && before.data && before.data.list) || []).filter(function (x) { return x.id === eid }).length
  check('④ 配对前老人端看不到（隔离正确）', seenBefore === 0, seenBefore)

  const pj = await call('POST', '/api/pair/join', TB, { code: code })
  check('⑤ 输入配对码加入家庭', !!(pj && pj.data && pj.data.joined), pj && pj.message)

  const after = await call('GET', '/api/elder/list', TB, {})
  const seenAfter = ((after && after.data && after.data.list) || []).filter(function (x) { return x.id === eid }).length
  check('⑥ 配对后老人端能看到档案', seenAfter === 1, seenAfter)

  const ml = await call('GET', '/api/medicine/list?elderId=' + eid, TB, {})
  check('⑦ 老人端能读该档案的药品接口', !!(ml && ml.code === 0), ml && ml.message)

  const dr = await call('DELETE', '/api/elder/' + eid, TB, {})
  check('⑧ 老人端不能删档案（仅建档人）', !!(dr && dr.code !== 0), dr && dr.message)

  const nick = '端到端昵称' + Date.now()
  await call('POST', '/user/profile', TB, { nickName: nick })
  const pg = await call('GET', '/user/profile', TB, {})
  check('⑨ 用户资料持久化（改名后能读回）', !!(pg && pg.data && pg.data.nickName === nick),
    pg && JSON.stringify(pg.data))

  const rm = await call('DELETE', '/api/elder/' + eid, TA, {})
  check('⑩ 子女端清理档案', !!(rm && rm.code === 0), rm && rm.message)

  const pass = results.filter(Boolean).length
  console.log('\n结果：' + pass + ' / ' + results.length + (pass === results.length ? '  全部通过' : '  有失败项'))
  process.exit(pass === results.length ? 0 : 1)
}

main().catch(function (e) {
  console.error('验证脚本异常:', e && e.message)
  process.exit(1)
})
