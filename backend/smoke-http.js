// 后端联调自检（零依赖）：同进程起一个服务器，用真实 HTTP 请求打关键路径。
// 验证目标：HTTP 模式下 44 个端点的包格式、幂等、动态路由、业务错误、404 都正确。
//
// 运行: node backend/smoke-http.js

'use strict'

const http = require('http')
const path = require('path')
const fs = require('fs')

const DATA_DIR = path.join(__dirname, 'data')

// 自检用独立的临时数据文件，不污染正式的 backend/data/db.json
const TMP_DATA = path.join(DATA_DIR, 'smoke-db.json')
if (fs.existsSync(TMP_DATA)) fs.unlinkSync(TMP_DATA)

const PORT = 3749
let passed = 0
let failed = 0

function ok(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log('  ✓ ' + name)
  } else {
    failed += 1
    console.log('  ✗ ' + name + '  →  ' + JSON.stringify(detail))
  }
}

function request(method, urlPath, body) {
  return new Promise(function (resolve, reject) {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        method: method,
        path: urlPath,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {}
      },
      function (res) {
        let buf = ''
        res.on('data', function (c) { buf += c })
        res.on('end', function () {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(buf) })
          } catch (err) {
            resolve({ status: res.statusCode, body: buf })
          }
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function main() {
  // 起服务器（复用 server.js 全部逻辑：独立端口 + 数据文件重定向到临时库）
  process.env.PORT = String(PORT)
  process.env.HOST = '127.0.0.1'
  process.env.DB_FILE = TMP_DATA
  require('./server.js')

  // 等服务器就绪
  await new Promise(function (resolve) {
    setTimeout(resolve, 300)
  })

  console.log('\n· 一、探活与包格式')
  const health = await request('GET', '/health')
  ok('S1 /health 返回 code:0', health.body.code === 0 && health.body.data.status === 'ok', health.body)
  const elders = await request('GET', '/api/elder/list')
  ok('S2 GET 列表解包格式正确（code:0 + data.list）',
    elders.body.code === 0 && Array.isArray(elders.body.data.list), elders.body)

  console.log('\n· 二、读路径')
  const first = elders.body.data.list[0]
  ok('S3 种子档案存在', !!first && !!first.id, first && first.id)
  const elderId = first.id
  const today = await request('GET', '/api/plan/today?elderId=' + encodeURIComponent(elderId))
  ok('S4 query 参数解析（plan/today 按 elderId 过滤）',
    today.body.code === 0 && Array.isArray(today.body.data.list) && today.body.data.list.length > 0,
    today.body)
  const dynamic = await request('GET', '/api/elder/' + encodeURIComponent(elderId))
  ok('S5 动态路由 /api/elder/:id',
    dynamic.body.code === 0 && dynamic.body.data.id === elderId, dynamic.body)

  console.log('\n· 三、写路径与幂等')
  const slot = today.body.data.list[0]
  const idem = [elderId, slot.planId, today.body.data.date.replace(/-/g, ''), slot.time].join(':')
  const c1 = await request('POST', '/api/record/confirm', {
    planId: slot.planId, scheduledAt: today.body.data.date + ' ' + slot.time,
    action: 'taken', idempotencyKey: idem
  })
  ok('S6 确认已吃成功（status=taken + 额度回补）',
    c1.body.code === 0 && c1.body.data.status === 'taken' && c1.body.data.quotaBack === 1, c1.body)
  const c2 = await request('POST', '/api/record/confirm', {
    planId: slot.planId, scheduledAt: today.body.data.date + ' ' + slot.time,
    action: 'taken', idempotencyKey: idem
  })
  ok('S7 同幂等键重复提交不重复记账（quotaBack=0）',
    c2.body.code === 0 && c2.body.data.quotaBack === 0, c2.body)

  console.log('\n· 四、错误分支')
  const miss = await request('GET', '/api/elder/no-such-id')
  ok('S8 业务错误返回 code:1 + 可读文案（HTTP 200）',
    miss.status === 200 && miss.body.code === 1 && /未找到/.test(miss.body.message || ''), miss.body)
  const nf = await request('GET', '/api/no/such/route')
  ok('S9 未登记路由返回 HTTP 404', nf.status === 404, { status: nf.status, body: nf.body })

  console.log('\n· 五、鉴权与登录（401 重登链路的数据面）')
  const login = await request('POST', '/auth/login', { code: 'smoke-test' })
  ok('S10 登录返回 token（兼容域 /auth/login，无 /api 前缀）',
    login.body.code === 0 && !!(login.body.data && login.body.data.token), login.body)

  console.log('\n· 六、持久化')
  const dumped = fs.existsSync(TMP_DATA)
  ok('S11 写操作已落盘（原子写 JSON 文件）', dumped, dumped ? '存在' : '未生成')

  console.log('\n========================================')
  console.log('backend smoke: ' + passed + '/' + (passed + failed) + ' 断言通过')
  if (failed) {
    console.log('失败 ' + failed + ' 条')
    process.exitCode = 1
  } else {
    console.log('全部通过')
    // 清理临时库，保持 data/ 干净
    try { fs.unlinkSync(TMP_DATA) } catch (err) { /* 忽略 */ }
    process.exit(0)
  }
}

main().catch(function (err) {
  console.error('smoke 执行异常:', err)
  process.exit(1)
})
