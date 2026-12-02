// cloudfunctions/api —— 云端 API 的统一入口（云函数形态）
//
// 为什么用云函数而不是云托管：本环境的「云托管资源未开通」（个人版不含），
// 但云函数 + HTTP 访问服务可用。于是把后端包成一个云函数，
// 由平台把 HTTP 请求转成 event 交给这里，再分发给 cloud/app.js 的同一套路由。
//
// 与本地/云托管形态的关系：
//   · 分发逻辑完全复用 cloud/app.js（dispatchRequest）
//   · 本文件只做「HTTP event ↔ 标准请求」的适配，不含任何业务逻辑
//
// ⚠️ 依赖代码（lib/ 目录）由 tools/build-cloud-function.js 从源码同步而来，
//    不要手工改 lib/ 里的文件——改完会在下次构建时被覆盖。
'use strict'

const { dispatchRequest } = require('./lib/cloud/app')

// 把 HTTP 访问服务的 event 解析成统一请求结构
function buildRequest(event) {
  const e = event || {}
  const headers = e.headers || {}

  // query：HTTP 访问服务一般给 queryStringParameters，但不同触发方式字段名有差异，
  // 兜底再从 path 里手动切一份，保证 GET 的过滤参数不会丢（丢了会返回全量数据）。
  let query = e.queryStringParameters || e.queryString || {}
  if ((!query || !Object.keys(query).length) && typeof e.path === 'string' && e.path.indexOf('?') > -1) {
    const qs = e.path.split('?')[1] || ''
    const out = {}
    qs.split('&').forEach(function (kv) {
      if (!kv) return
      const i = kv.indexOf('=')
      const k = i > -1 ? kv.slice(0, i) : kv
      const v = i > -1 ? kv.slice(i + 1) : ''
      try { out[decodeURIComponent(k)] = decodeURIComponent(v) } catch (err) { out[k] = v }
    })
    query = out
  }

  // body：HTTP 访问服务给的是字符串，需要自己 parse
  let body = {}
  if (typeof e.body === 'string' && e.body) {
    try {
      body = JSON.parse(e.body)
    } catch (err) {
      // 也支持 base64 编码的 body（isBase64Encoded 时）
      try {
        body = JSON.parse(Buffer.from(e.body, 'base64').toString('utf8'))
      } catch (err2) {
        body = {}
      }
    }
  } else if (e.body && typeof e.body === 'object') {
    body = e.body
  }

  // pathname：去掉 query 部分；云函数 event 的 path 可能是 '/api/...' 或完整 URL
  let pathname = e.path || e.pathParameters && e.pathParameters.proxy || '/'
  if (typeof pathname === 'string' && pathname.indexOf('?') > -1) pathname = pathname.split('?')[0]
  if (typeof pathname === 'string' && /^https?:\/\//.test(pathname)) {
    try { pathname = new URL(pathname).pathname } catch (err) { /* 保留原值 */ }
  }

  return {
    method: e.httpMethod || e.method || 'GET',
    pathname: pathname || '/',
    query: query,
    headers: headers,
    body: body
  }
}

exports.main = async function (event, context) {
  const started = Date.now()
  let result
  try {
    result = await dispatchRequest(buildRequest(event))
  } catch (err) {
    result = {
      statusCode: 500,
      payload: { code: 500, data: null, message: '服务器内部错误: ' + ((err && err.message) || err) }
    }
  }
  console.log('[api]', (event && (event.httpMethod || event.method)) || '?',
    (event && event.path) || '?', result.statusCode, (Date.now() - started) + 'ms')

  return {
    statusCode: result.statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS'
    },
    body: JSON.stringify(result.payload)
  }
}
