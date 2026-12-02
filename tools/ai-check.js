// tools/ai-check.js —— 真 AI 链路自检：确认后端已启动、Key 可用、AI 真的在回答
// 用法：1) node backend/server.js     2) node tools/ai-check.js
// 说明：只读自检，不改任何数据，也不打印 apiKey。
'use strict'

var http = require('http')
var BASE = process.env.AI_CHECK_BASE || 'http://127.0.0.1:3000'

function req(method, path, body) {
  return new Promise(function (resolve, reject) {
    var payload = body ? Buffer.from(JSON.stringify(body)) : null
    var headers = payload
      ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
      : {}
    var r = http.request({ host: '127.0.0.1', port: BASE.split(':')[2], path: path, method: method, headers: headers }, function (res) {
      var chunks = []
      res.on('data', function (c) { chunks.push(c) })
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8')
        try { resolve({ status: res.statusCode, data: JSON.parse(text) }) }
        catch (e) { resolve({ status: res.statusCode, data: text }) }
      })
    })
    r.on('error', reject)
    if (payload) r.write(payload)
    r.end()
  })
}

// 后端统一包 {code,data,message}，取内层 data
function payload(r) {
  if (r && r.data && typeof r.data === 'object' && r.data.data !== undefined) return r.data.data
  return r ? r.data : null
}

function trunc(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n) + '…' : s
}

;(async function () {
  var failed = 0

  try {
    var health = await req('GET', '/health')
    var h = payload(health) || {}
    console.log('[1/3] 后端在跑：routes=' + h.routes + ' storage=' + h.storage + ' ' + BASE)
  } catch (e) {
    console.log('[1/3] ✗ 连不上 ' + BASE + '（先执行：node backend/server.js）—— ' + e.message)
    process.exit(1)
  }

  var st = await req('GET', '/api/ai/status')
  var groups = payload(st)
  console.log('[2/3] AI 配置状态：' + JSON.stringify(groups))
  if (!groups || !groups.text || !groups.text.ready) {
    console.log('      ✗ text 组未就绪：检查 backend/ai-config.json 的 baseUrl / apiKey')
    failed++
  }

  var ask = await req('POST', '/api/ask/text', { elderId: 'elder-demo-001', question: '我今天要吃什么药？' })
  var d = payload(ask) || {}
  var isAI = d.fromAI === true || d.answerType === 'ai'
  console.log('[3/3] 文字问答（HTTP ' + ask.status + '）：fromAI=' + d.fromAI + ' answerType=' + d.answerType)
  console.log('      回答：' + trunc(d.answer, 200))
  if (!isAI) {
    console.log('      ✗ 返回的是演示数据，不是真 AI（Key 无效 / 余额不足 / 网络不通，看后端日志）')
    failed++
  }

  console.log(failed === 0 ? '\n结果：真 AI 链路已通 ✅' : '\n结果：仍有 ' + failed + ' 项未通过 ❌')
  process.exit(failed === 0 ? 0 : 1)
})()
