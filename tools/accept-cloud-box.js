// tools/accept-cloud-box.js —— 家庭级药箱的**云端**验收（手动跑，不进 CI）
//
// 为什么单独留一个：本地测试跑的是假库，验不到「真云函数的 where/权限/级联删除」。
// 部署完 api 之后跑一次，确认线上行为与本地一致。
//
//   node tools/accept-cloud-box.js
//
// 会用一个临时设备身份建档案/建药/建库存，跑完自动「一键删除」清干净。
// 真实云端验收：家庭级药箱（2026-11-03）。跑完会把临时档案与药品删干净。
const { execSync } = require('child_process')

function call(path, method, body, token) {
  let realPath = path
  let realBody = body || {}
  // GET 的入参走查询串（云函数 HTTP 触发器的 body 对 GET 不生效）
  if (method === 'GET' && body && Object.keys(body).length) {
    const qs = Object.keys(body).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(String(body[k]))
    }).join('&')
    realPath = path + (path.indexOf('?') > -1 ? '&' : '?') + qs
    realBody = {}
  }
  const p = { httpMethod: method, path: realPath, body: realBody }
  if (token) p.headers = { Authorization: 'Bearer ' + token }
  const out = execSync('tcb fn invoke api --params ' + JSON.stringify(JSON.stringify(p)), {
    encoding: 'utf8', maxBuffer: 20 * 1024 * 1024
  })
  const seg = out.split('Return result：')[1]
  if (!seg) throw new Error('no result: ' + out.slice(-500))
  const env = JSON.parse(seg.split('\n')[0])
  let payload = env.body
  try { payload = JSON.parse(payload) } catch (e) {}
  return { status: env.statusCode, payload: payload }
}

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name) } else { fail += 1; console.log('  ✗ ' + name + '  ' + JSON.stringify(extra === undefined ? '' : extra)) }
}

const stamp = Date.now()
const login = call('/auth/login', 'POST', { deviceKey: 'acc-box-' + stamp })
const token = login.payload.data.token

const e1 = call('/api/elder', 'POST', { name: '验收甲', relation: '父亲', city: '北京市', birthYear: '1944' }, token).payload.data.elder
const e2 = call('/api/elder', 'POST', { name: '验收乙', relation: '母亲', city: '北京市', birthYear: '1946' }, token).payload.data.elder

// ① 不选人：只进药箱，不建计划
const m1 = call('/api/medicine', 'POST', { name: '验收药-未分配', times: ['08:00'], unit: '片', dose: '1片' }, token)
ok('① 不选家人也能建药', m1.status === 200 && !!m1.payload.data.id, m1.payload)
const m1id = m1.payload.data.id
let list = call('/api/medicine/list', 'GET', {}, token).payload.data.list
let row1 = list.filter(function (m) { return m.id === m1id })[0]
ok('① 未分配的药 eaters 为空', !!row1 && row1.eaters.length === 0, row1 && row1.eaters)

// ② 多选分配
const m2 = call('/api/medicine', 'POST', { name: '验收药-共享', times: ['09:00'], unit: '片', dose: '1片', elderIds: [e1.id, e2.id] }, token)
const m2id = m2.payload.data.id
list = call('/api/medicine/list', 'GET', {}, token).payload.data.list
const row2 = list.filter(function (m) { return m.id === m2id })[0]
ok('② 多选分配 → eaters 两位', !!row2 && row2.eaters.length === 2, row2 && row2.eaters.map(function (e) { return e.elderName }))
ok('② 两位家人各有一条计划',
  call('/api/plan/list', 'GET', { elderId: e1.id }, token).payload.data.list.length >= 1 &&
  call('/api/plan/list', 'GET', { elderId: e2.id }, token).payload.data.list.length >= 1)

// ③ 库存家庭级唯一
const inv1 = call('/api/inventory', 'POST', { medicineId: m2id, stock: 10, lowThreshold: '' }, token)
const inv2 = call('/api/inventory', 'POST', { medicineId: m2id, stock: 8 }, token)
ok('③ 同一药第二次录入是更新同一条', inv1.payload.data.id === inv2.payload.data.id, [inv1.payload.data.id, inv2.payload.data.id])
ok('③ 留空阈值 = 按 3 天量（>0）', Number(inv2.payload.data.lowThreshold) > 0, inv2.payload.data.lowThreshold)

// ④ 改时间同步所有计划
call('/api/medicine/' + m2id, 'PUT', { times: ['10:30'] }, token)
const p1 = call('/api/plan/list', 'GET', { elderId: e1.id }, token).payload.data.list.filter(function (p) { return p.medicineId === m2id })[0]
const p2 = call('/api/plan/list', 'GET', { elderId: e2.id }, token).payload.data.list.filter(function (p) { return p.medicineId === m2id })[0]
ok('④ 改药的时间，两条计划都跟着改', !!p1 && !!p2 && p1.times.join('/') === '10:30' && p2.times.join('/') === '10:30', [p1 && p1.times, p2 && p2.times])

// ⑤ 删一位家人：共享药保留，只属于他的药清掉
const m3 = call('/api/medicine', 'POST', { name: '验收药-只给甲', times: ['07:00'], elderIds: [e1.id] }, token).payload.data.id
call('/api/elder/' + e1.id, 'DELETE', {}, token)
list = call('/api/medicine/list', 'GET', {}, token).payload.data.list
ok('⑤ 只给甲的药用完就清掉', !list.some(function (m) { return m.id === m3 }), list.map(function (m) { return m.name }))
ok('⑤ 甲乙共享的药保留', list.some(function (m) { return m.id === m2id }))
const row2b = list.filter(function (m) { return m.id === m2id })[0]
ok('⑤ 共享药现在只剩乙在吃', !!row2b && row2b.eaters.length === 1 && row2b.eaters[0].elderName === '验收乙', row2b && row2b.eaters)

// ⑦ 入参校验：不再静默改值/丢弃
const badTimes = call('/api/medicine', 'POST', { name: '验收-坏时间', times: '21:00' }, token)
ok('⑦ 时间传字符串 → 明确报错（不偷偷改成 08:00）',
  badTimes.payload && badTimes.payload.code !== 0 && /服用时间格式不正确/.test(badTimes.payload.message || ''),
  badTimes.payload && badTimes.payload.message)

// ⑧ 用户暂停的计划，改药时间不复活
const e8 = call('/api/elder', 'POST', { name: '验收丙', relation: '母亲', city: '北京市', birthYear: '1946' }, token).payload.data.elder
const m8 = call('/api/medicine', 'POST', { name: '验收-暂停药', times: ['08:00'], elderIds: [e8.id] }, token).payload.data
const plan8 = call('/api/plan/list', 'GET', { elderId: e8.id }, token).payload.data.list.filter(function (x) { return x.medicineId === m8.id })[0]
call('/api/plan/' + plan8.id, 'PUT', { enabled: false }, token)
call('/api/medicine/' + m8.id, 'PUT', { times: ['09:30'] }, token)
const plan8b = call('/api/plan/list', 'GET', { elderId: e8.id }, token).payload.data.list.filter(function (x) { return x.id === plan8.id })[0]
ok('⑧ 用户暂停的计划：改药时间后仍停用', plan8b && plan8b.enabled === false, plan8b && plan8b.enabled)

// ⑨ 删药只能家庭主人（成员会被拒）——本脚本只有一个身份，这里验"别家不能改"
const other = call('/auth/login', 'POST', { deviceKey: 'acc-box-other-' + stamp }).payload.data.token
const cross = call('/api/medicine/' + m2id, 'PUT', { times: ['11:11'] }, other)
ok('⑨ 别家改不了我的药（拒绝且提示是人话）',
  cross.payload && cross.payload.code !== 0 && /只能操作自己家人/.test(cross.payload.message || ''),
  cross.payload && cross.payload.message)

// 清理
call('/api/consent/erase', 'POST', {}, token)
const left = call('/api/medicine/list', 'GET', {}, token).payload.data.list
ok('⑥ 一键删除后药箱清空', left.length === 0, left.length)

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
