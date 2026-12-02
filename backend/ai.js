// backend/ai.js —— 后端 AI 调用层（零依赖，Node 原生 https）
//
// 架构：前端 → 后端(server.js) → AI 服务(DeepSeek/OpenAI/通义等)
// API key 存在 backend/ai-config.json（gitignore，不进仓库），不暴露给前端。
//
// 四个 AI 接口在 server.js 的 handle() 里先过 tryAI()：
//   配了 key → 调真实 AI，返回结果
//   没配 key → 返回 null，server.js 继续走 mock handler（演示假数据）

'use strict'

const https = require('https')
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

var CONFIG_FILE = path.join(__dirname, 'ai-config.json')
var _cache = null
var _mtime = 0

// ---------- 配置 ----------

// 环境变量覆盖（云托管部署用）。组名大写作前缀，四类字段：
//   AI_TEXT_KEY / AI_TEXT_BASEURL / AI_TEXT_MODEL
//   AI_VISION_KEY / AI_VISION_BASEURL / AI_VISION_MODEL
//   AI_ASR_KEY / AI_ASR_BASEURL / AI_ASR_MODEL / AI_ASR_PROTOCOL
//   AI_TTS_KEY / AI_TTS_BASEURL / AI_TTS_MODEL / AI_TTS_VOICE / AI_TTS_SPEED
//
// 为什么必须有这条路径：ai-config.json 里是**明文 apiKey**，
// 既不能提交进仓库，也不该打进云托管镜像（镜像分层可被拉取）。
// 云端一律用环境变量注入；文件只作为本地开发的回落。
// 单个环境变量读取（AI_DISABLE 这类开关用）
function envValue(name) {
  var env = (typeof process !== 'undefined' && process.env) ? process.env : {}
  return env[name] || ''
}

function envOf(group) {
  var env = (typeof process !== 'undefined' && process.env) ? process.env : {}
  var up = String(group).toUpperCase()
  var out = {}
  var key = env['AI_' + up + '_KEY']
  var baseUrl = env['AI_' + up + '_BASEURL']
  var model = env['AI_' + up + '_MODEL']
  var protocol = env['AI_' + up + '_PROTOCOL']
  var voice = env['AI_' + up + '_VOICE']
  var speed = env['AI_' + up + '_SPEED']
  if (key) out.apiKey = key
  if (baseUrl) out.baseUrl = baseUrl
  if (model) out.model = model
  if (protocol) out.protocol = protocol
  var secretId = env['AI_' + up + '_SECRETID']
  var secretKey = env['AI_' + up + '_SECRETKEY']
  var region = env['AI_' + up + '_REGION']
  var engine = env['AI_' + up + '_ENGINE']
  if (secretId) out.secretId = secretId
  if (secretKey) out.secretKey = secretKey
  if (region) out.region = region
  if (engine) out.engine = engine
  if (voice) out.voice = voice
  if (speed) out.speed = Number(speed)
  return out
}

// 只读文件（带 mtime 缓存）。文件缺失/损坏都返回空配置，由上层回落演示数据。
function fileConfig() {
  try {
    var stat = fs.statSync(CONFIG_FILE)
    if (stat.mtimeMs !== _mtime || !_cache) {
      var raw = fs.readFileSync(CONFIG_FILE, 'utf8')
      _cache = JSON.parse(raw)
      _mtime = stat.mtimeMs
    }
    return _cache
  } catch (err) {
    return { text: {}, vision: {}, asr: {}, tts: {} }
  }
}

// 生效配置 = 文件配置 ← 环境变量覆盖（环境变量优先）
function loadConfig() {
  var cfg = fileConfig() || {}
  var out = {}
  ;['text', 'vision', 'asr', 'tts'].forEach(function (g) {
    out[g] = Object.assign({}, (cfg && cfg[g]) || {}, envOf(g))
  })
  return out
}

// 某组配置是否就绪。`AI_DISABLE=1` 是**总开关**：一键关掉全部真实模型调用
// （成本失控 / 模型异常 / 要临时退回演示态时用），不需要删 key。
function ready(group) {
  if (String(envValue('AI_DISABLE')) === '1') return false
  var cfg = loadConfig()
  var g = cfg && cfg[group]
  if (!g) return false
  // 腾讯云走自己的鉴权（SecretId/SecretKey 签名），不用 baseUrl + apiKey
  if (group === 'asr' && String(g.protocol) === 'tencent') {
    return !!(g.secretId && g.secretKey)
  }
  return !!(g.apiKey && g.baseUrl)
}

// 给前端 GET /api/ai/status 用的状态查询
function status() {
  var cfg = loadConfig()
  var disabled = String(envValue('AI_DISABLE')) === '1'
  return {
    disabled: disabled,
    text: { ready: ready('text'), baseUrl: (cfg.text && cfg.text.baseUrl) || '', model: (cfg.text && cfg.text.model) || '' },
    vision: { ready: ready('vision'), baseUrl: (cfg.vision && cfg.vision.baseUrl) || '', model: (cfg.vision && cfg.vision.model) || '' },
    asr: { ready: ready('asr'), baseUrl: (cfg.asr && cfg.asr.baseUrl) || '' },
    // 语音合成：只报"是否就绪"与模型/音色，不回任何 key 内容
    tts: {
      ready: ready('tts'),
      baseUrl: (cfg.tts && cfg.tts.baseUrl) || '',
      model: (cfg.tts && cfg.tts.model) || '',
      voice: (cfg.tts && cfg.tts.voice) || ''
    }
  }
}

// ---------- HTTP 请求工具 ----------

function request(method, urlStr, headers, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var parsed = new URL(urlStr)
    var lib = parsed.protocol === 'https:' ? https : http
    var bodyText = body ? JSON.stringify(body) : ''
    var opts = {
      method: method,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + (parsed.search || ''),
      headers: Object.assign(
        { 'content-type': 'application/json' },
        headers || {},
        bodyText ? { 'content-length': Buffer.byteLength(bodyText) } : {}
      )
    }
    var req = lib.request(opts, function (res) {
      var chunks = []
      res.on('data', function (c) { chunks.push(c) })
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8')
        var json
        try { json = JSON.parse(text) } catch (e) { json = null }
        resolve({ statusCode: res.statusCode, data: json, raw: text })
      })
    })
    req.on('error', function (err) { reject(err) })
    if (timeoutMs) req.setTimeout(timeoutMs, function () { req.destroy(new Error('AI 请求超时')) })
    if (bodyText) req.write(bodyText)
    req.end()
  })
}

// ---------- multipart/form-data 请求（语音转写用）----------
// 为什么单独写一个：语音转写接口各家有两种不兼容的协议——
//   · OpenAI / 硅基流动：multipart/form-data，音频作为文件字段 file 上传
//   · 部分实现：application/json，音频作为 base64 字段
// 前端只管把 base64 传上来，**用哪种协议由后端按配置决定**（asr.protocol）。
// 自己拼 multipart 边界：不引入 form-data 之类的依赖，保持零依赖。
function requestMultipart(urlStr, headers, fields, fileField, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var boundary = '----YinlingAnban' + Date.now().toString(16) + Math.random().toString(16).slice(2)
    var parts = []

    //普通字段
    Object.keys(fields || {}).forEach(function (key) {
      var value = fields[key]
      if (value === undefined || value === null || value === '') return
      parts.push(Buffer.from(
        '--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="' + key + '"\r\n\r\n' +
        String(value) + '\r\n', 'utf8'))
    })

    // 文件字段：字段名 + 文件名 + MIME + 原始字节
    if (fileField && fileField.buffer) {
      parts.push(Buffer.from(
        '--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="' + (fileField.name || 'file') + '"; filename="' +
        (fileField.filename || 'audio.mp3') + '"\r\n' +
        'Content-Type: ' + (fileField.contentType || 'audio/mpeg') + '\r\n\r\n', 'utf8'))
      parts.push(fileField.buffer)
      parts.push(Buffer.from('\r\n', 'utf8'))
    }

    parts.push(Buffer.from('--' + boundary + '--\r\n', 'utf8'))
    var body = Buffer.concat(parts)

    var parsed = new URL(urlStr)
    var lib = parsed.protocol === 'https:' ? https : http
    var opts = {
      method: 'POST',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + (parsed.search || ''),
      headers: Object.assign({}, headers || {}, {
        'content-type': 'multipart/form-data; boundary=' + boundary,
        'content-length': body.length
      })
    }
    var req = lib.request(opts, function (res) {
      var chunks = []
      res.on('data', function (c) { chunks.push(c) })
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8')
        var json
        try { json = JSON.parse(text) } catch (e) { json = null }
        resolve({ statusCode: res.statusCode, data: json, raw: text })
      })
    })
    req.on('error', function (err) { reject(err) })
    if (timeoutMs) req.setTimeout(timeoutMs, function () { req.destroy(new Error('语音识别请求超时')) })
    req.write(body)
    req.end()
  })
}

// ---------- 二进制响应请求（语音合成用）----------
// TTS 端点返回的是 **audio/mpeg 二进制流**，不是 JSON：走 request() 会被当成解析失败，
// 拿到 null。单独一条只收 Buffer，出错时把响应体前 200 字带回去便于定位。
function requestBinary(urlStr, headers, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var parsed = new URL(urlStr)
    var lib = parsed.protocol === 'https:' ? https : http
    var bodyText = JSON.stringify(body || {})
    var opts = {
      method: 'POST',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + (parsed.search || ''),
      headers: Object.assign({ 'content-type': 'application/json' }, headers || {}, {
        'content-length': Buffer.byteLength(bodyText)
      })
    }
    var req = lib.request(opts, function (res) {
      var chunks = []
      res.on('data', function (c) { chunks.push(c) })
      res.on('end', function () {
        var buffer = Buffer.concat(chunks)
        var isJson = /^application\/json/i.test(String(res.headers['content-type'] || ''))
        resolve({ statusCode: res.statusCode, buffer: buffer, raw: isJson ? buffer.toString('utf8') : '' })
      })
    })
    req.on('error', function (err) { reject(err) })
    if (timeoutMs) req.setTimeout(timeoutMs, function () { req.destroy(new Error('语音合成请求超时')) })
    req.write(bodyText)
    req.end()
  })
}

// ---------- 文本对话 ----------
// messages: [{ role, content }]
function chat(messages, options) {
  options = options || {}
  var cfg = loadConfig().text
  if (!cfg.apiKey || !cfg.baseUrl) {
    // 内部兜底：正常情况下 tryAI 会先回落 mock，这条只在直接调用时出现
    return Promise.reject(new Error('AI 暂时用不了，请稍后再试'))
  }
  var url = String(cfg.baseUrl).replace(/\/+$/, '') + '/v1/chat/completions'
  return request('POST', url,
    { 'Authorization': 'Bearer ' + cfg.apiKey },
    {
      model: cfg.model || 'deepseek-flash',
      messages: messages,
      // 同 chatVision：thinking 默认开启会先吐一段推理，用药问答不需要，直接关掉
      thinking: { type: 'disabled' },
      temperature: options.temperature != null ? options.temperature : 0.3,
      max_tokens: options.maxTokens || 1024,
      stream: false
    },
    options.timeout || 30000
  ).then(function (res) {
    if (res.statusCode >= 200 && res.statusCode < 300 && res.data && res.data.choices) {
      var msg = res.data.choices[0] && res.data.choices[0].message
      return msg ? msg.content : ''
    }
    var errMsg = (res.data && res.data.error && res.data.error.message) || ('AI 服务返回 ' + res.statusCode)
    throw new Error(errMsg)
  })
}

// ---------- 多模态看图 ----------
// 图片只放在**user 消息**里：DeepSeek 官方限制，图片放 system / assistant 消息会返回 400。
// 传 base64 data URL（最简单，本地文件走这条）。
function chatVision(imageBase64, prompt, options) {
  options = options || {}
  var cfg = loadConfig().vision
  if (!cfg.apiKey || !cfg.baseUrl) {
    return Promise.reject(new Error('未配置视觉 LLM，拍照识药仍走演示数据'))
  }
  var url = String(cfg.baseUrl).replace(/\/+$/, '') + '/v1/chat/completions'
  // 服务端按**文件实际内容**判定格式（JPEG/PNG/GIF/WebP），不认声明的 MIME，
  // 所以这里按魔数探测出真实类型，别一律写 jpeg——写错会让它拿错解码器。
  var mime = sniffImageMime(imageBase64) || 'image/jpeg'
  var dataUrl = 'data:' + mime + ';base64,' + imageBase64
  return request('POST', url,
    { 'Authorization': 'Bearer ' + cfg.apiKey },
    {
      model: cfg.model || 'deepseek-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt || '请识别这张图片上的药品名称和规格' },
          {
            type: 'image_url',
            image_url: {
              url: dataUrl,
              // 药盒上的小字（药名、规格、剂量）必须看清，所以用 original 不降采样。
              // 官方会自动把图缩放到约 1300×1300（单图上限 1024 tokens），
              // 这里显式声明意图，免得以后被默认值改成 low 而认错剂量。
              detail: 'original'
            }
          }
        ]
      }],
      // DeepSeek 的 thinking 模式默认开启，会先输出推理再给答案；
      // 识药要的是干脆的 JSON，关掉能省一半 token 也少一段要剥掉的思考文本。
      thinking: { type: 'disabled' },
      // temperature 依赖具体模型/后端支持，未必所有 OpenAI 兼容实现都认；
      // 传undefined 让它不出现，认不出的实现就不会报 400。
      temperature: options.temperature,
      max_tokens: 512,
      stream: false
    },
    options.timeout || 45000
  ).then(function (res) {
    if (res.statusCode >= 200 && res.statusCode < 300 && res.data && res.data.choices) {
      var msg = res.data.choices[0] && res.data.choices[0].message
      return msg ? msg.content : ''
    }
    var errMsg = (res.data && res.data.error && res.data.error.message) || ('视觉服务返回 ' + res.statusCode)
    throw new Error(errMsg)
  })
}

// 按文件头魔数判断图片格式（DeepSeek 按实际内容判定格式，不认 MIME 声明）。
// 只认官方支持的四种：JPEG / PNG / GIF / WebP；认不出返回 null，由调用方兜底 jpeg。
function sniffImageMime(base64) {
  var b = String(base64 || '')
  if (b.indexOf('/9j/') === 0) return 'image/jpeg'          // JPEG: FF D8 FF
  if (b.indexOf('iVBORw0KGgo') === 0) return 'image/png'     // PNG: 89 50 4E 47
  if (b.indexOf('R0lGOD') === 0 || b.indexOf('R0lGODdh') === 0) return 'image/gif' // GIF: GIF87a/GIF89a
  if (b.indexOf('UklGR') === 0) return 'image/webp'          // WebP: RIFF....WEBP
  return null
}

// ---------- 语音转写 ----------
// 兼容 OpenAI /v1/audio/transcriptions（Whisper 系：OpenAI / 硅基流动 / Groq / 本地 faster-whisper）。
// 传base64 音频（小程序读出来的 mp3），换回一句文字，再交给文本 LLM 作答。
//
// **协议差异**：这条接口各家分两种互不兼容的写法，填错protocol 就跑不通：
//   · multipart（OpenAI / 硅基流动 / Groq 官方）：音频作为文件字段 file 上传 ← 默认走这个
//   · json（部分自建/代理实现）：音频作为 base64 字段 audio
// 所以协议由配置项 asr.protocol 决定，不去猜——猜错的表现是 415/400，很难定位。
function transcribe(audioBase64, options) {
  options = options || {}
  var cfg = loadConfig().asr

  // 腾讯云「一句话识别」：走 SecretId/SecretKey 签名，**不需要** apiKey/baseUrl。
  // 这个分支必须在下面那段校验之前（2026-11-02 修：原先先校验 apiKey，
  // 导致配了 protocol=tencent 也永远走不到，一直报"未配置语音识别"）。
  if (String(cfg.protocol) === 'tencent') {
    if (!cfg.secretId || !cfg.secretKey) {
      return Promise.reject(new Error('未配置语音识别（asr），语音提问暂时走演示转写'))
    }
    return transcribeTencent(audioBase64, cfg, options)
  }

  if (!cfg.apiKey || !cfg.baseUrl) {
    return Promise.reject(new Error('未配置语音识别（asr），语音提问暂时走演示转写'))
  }
  // baseUrl 允许用户直接写到 /audio/transcriptions（部分文档这么给），
  // 这里做一次归一：结尾已经带 transcriptions 就不再拼。
  var root = String(cfg.baseUrl).replace(/\/+$/, '')
  var url = /\/audio\/transcriptions$/.test(root) ? root : root + '/v1/audio/transcriptions'
  var headers = { 'Authorization': 'Bearer ' + cfg.apiKey }

  // 方言/口音提示：普通话给 zh；方言留空让模型自己判断（硬填错语言反而更差）
  var language = options.dialect === 'dialect' ? '' : 'zh'
  var prompt = options.dialect === 'dialect'
    ? '老人用方言说话，请尽量按原话转写。'
    : '请转写这段老人说中文的话。'

  var pending
  if (cfg.protocol === 'json') {
    pending = request('POST', url, headers, {
      model: cfg.model || 'whisper-1',
      audio: audioBase64,
      language: language || undefined,
      prompt: prompt,
      response_format: 'json'
    }, options.timeout || 60000)
  } else {
    pending = requestMultipart(url, headers, {
      model: cfg.model || 'whisper-1',
      language: language || undefined,
      prompt: prompt,
      response_format: 'json'
    }, {
      name: 'file',
      filename: 'audio.mp3',
      contentType: 'audio/mpeg',
      buffer: Buffer.from(audioBase64, 'base64')
    }, options.timeout || 60000)
  }

  return pending.then(function (res) {
    if (res.statusCode >= 200 && res.statusCode < 300 && res.data) {
      // Whisper 系返回 { text: "..." }；部分实现返回 { results: [{text}] } 或纯字符串
      if (typeof res.data.text === 'string' && res.data.text.trim()) return res.data.text.trim()
      if (Array.isArray(res.data.results) && res.data.results[0] && res.data.results[0].text) {
        return String(res.data.results[0].text).trim()
      }
      if (typeof res.data === 'string' && res.data.trim()) return res.data.trim()
      return ''
    }
    // 把服务商的状态码翻译成人话（2026-10-28 实测：硅基流动余额不足时回 402/30001，
    // 直接把 "语音识别服务返回 402" 摆给老人是没用的，得告诉他下一步怎么办）
    // 服务商账单/密钥类错误：**对外只说人话，细节只进日志**（2026-10-28 用户要求：
    // 余额不足这类开发/账单信息不能出现在用户眼前）。
    if (res.statusCode === 402 || (res.data && res.data.code === 30001) ||
        res.statusCode === 401 || res.statusCode === 403) {
      try {
        console.warn('[ai] ASR 不可用', res.statusCode, (res.data && (res.data.message || res.data.code)) || '')
      } catch (e) { /* 日志失败不影响主流程 */ }
      var asrErr = new Error('语音暂时用不了，请先用下面的问题或打字问')
      asrErr.code = 'ASR_UNAVAILABLE'
      throw asrErr
    }
    var errMsg = (res.data && res.data.error && res.data.error.message) ||
      (res.data && res.data.message) ||
      ('语音识别服务返回 ' + res.statusCode)
    throw new Error(errMsg)
  })
}

// ---------- 腾讯云「一句话识别」（2026-10-28 接入）----------
// 为什么加这一家：每月 5000 次免费、60 秒内同步返回、支持方言引擎（16k_zh / 16k_zh_dialect…），
// 对"老人说一句 3–10 秒"的场景最划算；而且国内合规、不需要代理。
// 走 TC3-HMAC-SHA256 签名（零依赖手写，不引 SDK）。
// 配置（backend/ai-config.json）：
//   "asr": { "protocol": "tencent", "secretId": "…", "secretKey": "…",
//            "region": "ap-guangzhou", "engine": "16k_zh" }
function sha256hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex')
}
function hmac(key, str) {
  return crypto.createHmac('sha256', key).update(str, 'utf8').digest()
}

// 纯函数：给定参数产出 TC3 签名与请求头（单独导出便于测试）
function tencentSign(opts) {
  var secretId = opts.secretId
  var secretKey = opts.secretKey
  var host = opts.host
  var service = opts.service
  var action = opts.action
  var payload = opts.payload
  var timestamp = opts.timestamp
  var date = new Date(timestamp * 1000).toISOString().slice(0, 10)

  var contentType = 'application/json; charset=utf-8'
  var canonicalHeaders = 'content-type:' + contentType + '\n' +
    'host:' + host + '\n' +
    'x-tc-action:' + String(action).toLowerCase() + '\n'
  var signedHeaders = 'content-type;host;x-tc-action'
  var canonicalRequest = 'POST\n/\n\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + sha256hex(payload)
  var scope = date + '/' + service + '/tc3_request'
  var stringToSign = 'TC3-HMAC-SHA256\n' + timestamp + '\n' + scope + '\n' + sha256hex(canonicalRequest)

  var kDate = hmac('TC3' + secretKey, date)
  var kService = hmac(kDate, service)
  var kSigning = hmac(kService, 'tc3_request')
  var signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  return {
    authorization: 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    headers: {
      'Authorization': 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + scope +
        ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
      'Content-Type': contentType,
      'Host': host,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': opts.version,
      'X-TC-Region': opts.region
    },
    canonicalRequest: canonicalRequest,
    stringToSign: stringToSign
  }
}

// 发一个 JSON 请求（body 必须是**与签名完全一致的那个字符串**，不能被重新序列化）
function postJsonRaw(urlStr, headers, bodyString, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u = new URL(urlStr)
    var req = https.request({
      method: 'POST',
      hostname: u.hostname,
      path: u.pathname + (u.search || ''),
      headers: Object.assign({}, headers, { 'Content-Length': Buffer.byteLength(bodyString) })
    }, function (res) {
      var buf = ''
      res.on('data', function (c) { buf += c })
      res.on('end', function () {
        var data = null
        try { data = JSON.parse(buf) } catch (e) { data = { raw: buf } }
        resolve({ statusCode: res.statusCode, data: data })
      })
    })
    req.on('error', reject)
    if (timeoutMs) req.setTimeout(timeoutMs, function () { req.destroy(new Error('语音识别请求超时')) })
    req.write(bodyString)
    req.end()
  })
}

function transcribeTencent(audioBase64, cfg, options) {
  options = options || {}
  var engine = cfg.engine || '16k_zh'
  var region = cfg.region || 'ap-guangzhou'
  var host = 'asr.tencentcloudapi.com'
  var payload = JSON.stringify({
    EngSerViceType: engine,
    SourceType: 1,                       // 1 = 音频数据直传（base64）
    VoiceFormat: 'mp3',
    Data: audioBase64,
    DataLen: Buffer.byteLength(audioBase64, 'base64'),
    ProjectId: 0,
    SubServiceType: 2                    // 2 = 一句话识别
  })
  var sign = tencentSign({
    secretId: cfg.secretId,
    secretKey: cfg.secretKey,
    host: host,
    service: 'asr',
    action: 'SentenceRecognition',
    version: '2019-06-14',
    region: region,
    payload: payload,
    timestamp: Math.floor(Date.now() / 1000)
  })

  return postJsonRaw('https://' + host, sign.headers, payload, options.timeout || 30000).then(function (res) {
    var body = res.data || {}
    var r = body.Response || {}
    if (r.Error) {
      // 对外只说人话，细节只进日志（与 OpenAI 兼容路径同一原则）
      try { console.warn('[ai] 腾讯云 ASR 失败', r.Error.Code, r.Error.Message) } catch (e) { /* ignore */ }
      var err = new Error('语音暂时用不了，请先用下面的问题或打字问')
      err.code = 'ASR_UNAVAILABLE'
      throw err
    }
    var text = typeof r.Result === 'string' ? r.Result.trim() : ''
    return text
  })
}

// ---------- 从 AI 返回文本中提取 JSON ----------
function extractJSON(text) {
  if (!text) return null
  try { return JSON.parse(text) } catch (e) {}
  var match = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (match) { try { return JSON.parse(match[1].trim()) } catch (e) {} }
  var start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start >= 0 && end > start) { try { return JSON.parse(text.substring(start, end + 1)) } catch (e) {} }
  return null
}

// ---------- 档案上下文（从 mock db 取老人用药/医嘱/忌口） ----------
function buildElderContextForAI(elderId, mock) {
  if (!elderId) return null
  try {
    var elderHandler = mock.match('GET', 'api/elder/' + elderId)
    var medHandler = mock.match('GET', 'api/medicine/list')
    if (!elderHandler || !medHandler) return null
    var elder = elderHandler({ id: elderId })
    var meds = medHandler({ elderId: elderId })
    return {
      name: elder.name || '',
      disease: elder.disease || [],
      allergy: elder.allergy || [],
      dietTaboo: elder.dietTaboo || [],
      adviceTags: elder.adviceTags || [],
      doctorAdvice: elder.doctorAdvice || '',
      medicines: (meds.list || []).map(function (m) {
        return { name: m.name, dose: m.dose, unit: m.unit, times: m.times }
      })
    }
  } catch (e) {
    return null
  }
}

// ---------- 上云配套：档案上下文取数入口 + 医疗决策拒答闸门（2026-10-12）----------
//
// 为什么要这一层：本文件原先只认 `mock`（同步内存库）。搬到云函数后 mock 在云端是**空库**，
// 于是「线上问答永远回档案里还没有录入药品」——不是模型不行，是**根本没把真实档案喂给它**。
// 现在由调用方注入 ctxProvider（cloud/app.js 传 handlers.elderContextForAI），
// 本文件因此不需要认识云 SDK，本地后端仍走 mock 的同步取数。
async function elderContextForAI(elderId, mock, ctxProvider) {
  if (typeof ctxProvider === 'function') {
    try {
      return await ctxProvider(elderId)
    } catch (e) {
      // 越权 / 未找到一律 null：拿不到上下文时宁可说"没有档案"，
      // 绝不能因为异常就把别人的档案喂给模型。
      return null
    }
  }
  return buildElderContextForAI(elderId, mock)
}

// 医疗决策拒答闸门：与 mock 的问答路径**共用** OUT_OF_SCOPE_RULES 与同一段文案。
// 命中即不调用模型（既省一次调用，也保证 mock 路径与 AI 路径口径一致）。
// ⚠️ 免责声明必须在这里补上：mock 的 askText 是"拿到答案后再补"，而本函数是**提前返回**，
// 漏了就会出现"AI 路径的拒答没有免责声明"这种只在一条路径上出现的合规缺口（S20 抓到过）。
function guardRefusal(question, mock) {
  if (!question || !mock || typeof mock.outOfScopeAnswer !== 'function') return null
  var res = mock.outOfScopeAnswer(question)
  if (!res) return null
  if (!res.disclaimer) {
    res.disclaimer = '回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  }
  return res
}

function buildAskSystemPrompt(ctx) {
  var parts = [
    '你是「银龄安伴」小程序的用药问答助手，服务于老年用户。请用简洁、通俗的语言回答问题。',
    '回答要简短（不超过 100 字），语气温和，避免医学术语。',
    '',
    '重要规则：',
    '1. 你的回答不构成医疗建议，仅基于档案信息作答',
    '2. 涉及「能不能吃某食物」的问题，如果档案里有忌口记录就引用，否则建议「先问过医生」',
    '3. 涉及症状/不适的问题，建议联系家人或就医，不做诊断',
    '4. 紧急情况请提醒拨打 120',
    ''
  ]
  if (ctx) {
    parts.push('当前老人档案：')
    parts.push('- 称呼：' + (ctx.name || '未知'))
    if (ctx.disease && ctx.disease.length) parts.push('- 慢病：' + ctx.disease.join('、'))
    if (ctx.allergy && ctx.allergy.length) parts.push('- 过敏：' + ctx.allergy.join('、'))
    if (ctx.dietTaboo && ctx.dietTaboo.length) parts.push('- 忌口：' + ctx.dietTaboo.join('、'))
    if (ctx.adviceTags && ctx.adviceTags.length) parts.push('- 医嘱：' + ctx.adviceTags.join('；'))
    if (ctx.doctorAdvice) parts.push('- 医生嘱咐：' + ctx.doctorAdvice)
    if (ctx.medicines && ctx.medicines.length) {
      parts.push('- 用药清单：')
      ctx.medicines.forEach(function (m) {
        parts.push('  · ' + m.name + ' ' + m.dose + m.unit + ' ' + (m.times || []).join('/'))
      })
    }
  } else {
    parts.push('（未找到老人档案，请给出通用建议并提醒补充档案）')
  }
  return parts.join('\n')
}

// ---------- 路由分发：四个 AI 接口的真实实现 ----------
// 返回 null = 没配 key 或不是 AI 路由，让 server.js 继续走 mock
// ---------- 语音合成（TTS）----------
// 把 AI 回答念给老人听。走 OpenAI 兼容的 POST {baseUrl}/v1/audio/speech
// （硅基流动 CosyVoice2 实测可用；DeepSeek 没有语音能力，需单独配一组）。
// 三个细节：
//   · 文字截到 MAX_TTS_CHARS：老人端回答本来就短，超长先截断，避免一次合成长音频；
//   · speed 默认 0.9（放慢一点老人听得清），可用 ai-config 的 tts.speed 覆盖；
//   · voice 要写成「模型:音色」（硅基流动的要求）。只写音色名时这里自动拼模型名。
var MAX_TTS_CHARS = 300

async function tts(data) {
  var cfg = loadConfig().tts || {}
  var input = String((data && data.text) || '').replace(/\s+/g, ' ').trim()
  if (!input) throw new Error('没有要朗读的文字')
  if (input.length > MAX_TTS_CHARS) input = input.slice(0, MAX_TTS_CHARS)
  var model = cfg.model || 'FunAudioLLM/CosyVoice2-0.5B'
  var voice = cfg.voice || 'claire'
  if (String(voice).indexOf(':') === -1) voice = model + ':' + voice
  var speed = Number(cfg.speed)
  if (!(speed > 0)) speed = 0.9
  var base = String(cfg.baseUrl || '').replace(/\/+$/, '')
  var res = await requestBinary(base + '/v1/audio/speech',
    { Authorization: 'Bearer ' + cfg.apiKey },
    { model: model, input: input, voice: voice, response_format: 'mp3', speed: speed },
    30000)
  if (res.statusCode !== 200 || !res.buffer || !res.buffer.length) {
    var detail = res.raw ? String(res.raw).slice(0, 200) : ('HTTP ' + res.statusCode)
    // detail 是服务商原文（含技术细节），只进日志；用户只需要知道"现在听不到、看文字"
    try { console.warn('[ai] TTS 失败', detail) } catch (e) { /* ignore */ }
    var ttsErr = new Error('这台手机暂时念不出来，下面的文字就是回答')
    ttsErr.code = 'TTS_UNAVAILABLE'
    throw ttsErr
  }
  return { audio: res.buffer.toString('base64'), format: 'mp3', chars: input.length }
}

async function tryAI(method, pathname, data, mock, ctxProvider) {
  var key = method + ' ' + pathname

  // 合规闸门（**必须在 ready() 之前**）：医疗决策类问题一律不送模型，直接转介。
  // 放在 ready 之前是有意的——没配 key 时由 mock 路径拒答，配了 key 时由这里拒答，
  // 两条路径的判据与文案同源（mock.outOfScopeAnswer），不存在"配了 key 就绕过"的缺口。
  if (key === 'POST /api/ask/text' || key === 'POST /api/ask/voice') {
    var blocked = guardRefusal(data && data.question, mock)
    if (blocked) return blocked
  }

  // POST /api/ai/organize —— AI 整理档案
  if (key === 'POST /api/ai/organize' && ready('text')) {
    return await aiOrganize(data)
  }

  // POST /api/ask/text —— 文字问答
  if (key === 'POST /api/ask/text' && ready('text')) {
    return await askText(data, mock, ctxProvider)
  }

  // POST /api/ask/voice —— 语音问答（ASR 转写 + text 作答）
  // 前端 ask.js 会把录音临时文件读成 base64 一起发上来，所以这里拿得到音频本身。
  // 早前这里恒返回 null（注释说「后端拿不到音频文件」），前端就一直在跑演示转写；
  // 音频通道打通后改为真转写 + 真作答。
  if (key === 'POST /api/ask/voice') {
    // 三种情形分别处理，不能一律 return null：
    //   · 没音频      → 交给 mock handler走演示转写（前端读音频失败时的兜底）
    //   · 有音频无 ASR → 同上，但要让用户知道没在真识别，别让页面假装听懂了
    //   · 有 ASR     → 真转写 + LLM 作答
    if (ready('asr') && ready('text') && data && data.audioBase64) {
      return await askVoice(data, mock, ctxProvider)
    }
    if (data && data.audioBase64 && ready('text') && !ready('asr')) {
      // 有音频、有文本模型、但没配语音识别：诚实说清楚是演示转写
      return await askVoiceFallback(data, mock)
    }
    return null
  }

  // POST /api/ask/image —— 看图问答（先复述看到的东西，再回答）
  if (key === 'POST /api/ask/image' && ready('vision')) {
    return await askImage(data, mock, ctxProvider)
  }

  // POST /api/photo/recognize —— 拍照识药
  if (key === 'POST /api/photo/recognize' && ready('vision')) {
    return await photoRecognize(data)
  }

  // 没配 vision，但前端已经把图片转成 base64 传上来了：
  // 走 mock 的固定候选会让页面显示成「认出来了」，那是假的。明确回报没配视觉模型。
  if (key === 'POST /api/photo/recognize' && data && data.imageBase64 && !ready('vision')) {
    // 对外不提"配置/模型"这类开发词，只告诉用户下一步能做什么
    var visionErr = new Error('拍照识药暂时用不了，请家人在「药品」页手动添加这张药')
    visionErr.code = 'VISION_UNAVAILABLE'
    throw visionErr
  }

  // POST /api/tts —— 语音合成（把 AI 回答念给老人听）
  if (key === 'POST /api/tts' && ready('tts')) {
    return await tts(data)
  }

  return null
}

// ---------- 语音问答：真 ASR + 真LLM ----------
async function askVoice(data, mock, ctxProvider) {
  var audioBase64 = String(data.audioBase64 || '')
  // 只接受 mp3/m4a/wav/ogg/webm 这类真音频；空串与明显非音频的值直接挡掉，
  // 否则会拿着一个错误信息体去请求 ASR，白等一个 30 秒超时。
  if (!audioBase64 || audioBase64.length < 64) {
    throw new Error('没收到录音，请再按住话筒说一遍')
  }

  var transcript = await transcribe(audioBase64, { dialect: data.dialect })
  if (!transcript) {
    throw new Error('没听清您说什么，请再按住话筒说一遍')
  }

  var question = String((data && data.question) || '').trim() || transcript
  var elderId = data && data.elderId

  // 语音问天气：转写之后才能判断是不是天气。没带位置就如实说"没开定位"，
  // 与文字路径同口径（2026-10-29 补：之前语音问天气会绕开这条规则）。
  if (asksWeatherText(question) && !(data && data.location)) {
    return {
      answer: '我没有您的位置（定位没有开），所以不知道您那边现在的天气。可以在手机设置里允许定位后再问我一次，或者直接告诉我您在哪个城市。',
      answerType: 'ai',
      fromAI: true,
      source: 'ai',
      transcript: transcript,
      reference: '位置未开启',
      disclaimer: 'AI 回答仅供参考；天气信息以官方预报为准。'
    }
  }

  var ctx = await elderContextForAI(elderId, mock, ctxProvider)
  var systemPrompt = buildAskSystemPrompt(ctx)
  if (asksWeatherText(question) && data && data.location) {
    systemPrompt += '\n\n【位置】用户当前坐标：' + data.location.lat + ',' + data.location.lng +
      '。如果问的是天气，请基于这个位置回答；**如果你无法获取实时天气数据，就直接说"我拿不到实时天气"，绝对不要编造温度或降雨**。'
  }

  var answer = await chat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: question }
  ], { temperature: 0.3, maxTokens: 512 })

  return {
    transcript: transcript,
    answer: answer,
    answerType: 'ai',
    fromAI: true,
    source: 'ai',
    reference: 'AI 生成',
    disclaimer: 'AI 回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  }
}

// ---------- 语音问答：没配 ASR 时的诚实兜底 ----------
// 走 mock 的档案驱动答案（对用药问题仍然有用），但明确标注 source='demo-transcript'、
// transcript 用演示文案——页面据此告诉用户「这次没真听您说话」。
async function askVoiceFallback(data, mock) {
  var handler = mock.match('POST', 'api/ask/voice')
  var res = handler ? await handler({ elderId: data.elderId, duration: data.duration }) : {}
  res.source = 'demo-transcript'
  res.fromAI = false
  res.notice = '还没配置语音识别模型，这一句用的是演示转写，不是真听您说话。'
  return res
}

// ---------- 文字问答 ----------
// 天气类问题（2026-10-29）：有位置才可能报天气；没位置**必须明说拿不到**，不许编。
var WEATHER_RE = /天气|气温|下雨|下雪|冷不冷|热不热|刮风|风大|雾霾|空气|湿度|几度/
function asksWeatherText(q) {
  return WEATHER_RE.test(String(q || ''))
}

async function askText(data, mock, ctxProvider) {
  var elderId = data && data.elderId
  var question = String((data && data.question) || '').trim()
  if (!question) throw new Error('请输入问题')

  // 天气但拿不到位置：直接给固定回答，**不调模型**（省钱，也不会让模型瞎猜）
  if (asksWeatherText(question) && !(data && data.location)) {
    return {
      answer: '我没有您的位置（定位没有开），所以不知道您那边现在的天气。可以在手机设置里允许定位后再问我一次，或者直接告诉我您在哪个城市。',
      answerType: 'ai',
      fromAI: true,
      source: 'ai',
      reference: '位置未开启',
      disclaimer: 'AI 回答仅供参考；天气信息以官方预报为准。'
    }
  }

  var ctx = await elderContextForAI(elderId, mock, ctxProvider)
  var systemPrompt = buildAskSystemPrompt(ctx)
  // 有位置：把坐标交给模型，并明确"拿不到实时数据就说拿不到"
  if (asksWeatherText(question) && data && data.location) {
    systemPrompt += '\n\n【位置】用户当前坐标：' + data.location.lat + ',' + data.location.lng +
      '。如果问的是天气，请基于这个位置回答；**如果你无法获取实时天气数据，就直接说"我拿不到实时天气"，绝对不要编造温度或降雨**。'
  }

  var answer = await chat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: question }
  ], { temperature: 0.3, maxTokens: 512 })

  return {
    answer: answer,
    answerType: 'ai',
    fromAI: true,
    source: 'ai',
    reference: 'AI 生成',
    disclaimer: 'AI 回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  }
}

// ---------- 看图问答（2026-10-29）----------
// 用户诉求：识别页不该只能认药，还要能"这是什么"；并且**回答要先复述它看到的东西**，
// 否则用户不知道 AI 在说哪张图/哪个药（问"这是什么"时尤其明显）。
async function askImage(data, mock, ctxProvider) {
  var raw = String((data && data.imageBase64) || '')
  var base64 = raw.replace(/^data:image\/\w+;base64,/, '')
  if (!base64 || base64.length < 64) {
    throw new Error('没收到照片，请重新拍一张再问')
  }
  var question = String((data && data.question) || '').trim() || '这是什么？'
  var subject = String((data && data.subject) || '').trim()
  var ctx = await elderContextForAI(data && data.elderId, mock, ctxProvider)

  var rules = [
    '你是给老人看东西的助手。用户拍了一张照片，并问了一个问题。',
    '回答要求：',
    '1) 第一句先用一句话说明**你看到的是一张什么照片**（如"我看到的是一个白色药盒"），让用户确认你理解的对象；',
    '2) 再回答问题，短句、口语，少用术语；',
    '3) 如果是药品或包装，可以读出上面的名称与规格；看不清就直说看不清，不要猜；',
    '4) 不做诊断、不判断能不能吃、不建议增减剂量；遇到这类问题，请他问医生或家人。'
  ]
  if (subject) rules.push('用户指的对象可能是：' + subject + '（可参考，但以你看到的为准）。')
  if (ctx) rules.push('老人档案（仅作参考，不要主动念出来）：' + JSON.stringify(ctx).slice(0, 800))

  var answer = await chatVision(base64, rules.join('\n') + '\n\n用户的问题：' + question, {
    temperature: 0.2,
    maxTokens: 600
  })
  return {
    answer: answer,
    answerType: 'ai',
    fromAI: true,
    source: 'ai',
    subject: subject,
    reference: 'AI 看图回答',
    disclaimer: 'AI 回答仅供参考，不构成医疗建议；紧急情况请拨打 120 或联系家人。'
  }
}

// ---------- AI 整理档案 ----------
async function aiOrganize(data) {
  var rawText = String((data && data.rawText) || '').trim()
  if (!rawText) throw new Error('请输入用药描述')

  var systemPrompt = [
    '你是一个用药档案整理助手。用户会给你一段关于老人用药的描述，',
    '请你从中提取出所有药品信息，返回 JSON 格式。每条药品包含：',
    'name（药名）、spec（规格，如 5mg×28片）、dose（每次剂量，如 1片）、unit（单位，如 片/粒/次）、',
    'times（服用时间点数组，格式 HH:MM，如 ["08:00","20:00"]）、advice（服用建议）、isKeyMed（是否关键药，boolean）。',
    '', '只返回 JSON，不要加任何解释文字',
    '如果无法识别出药品，返回空数组 []',
    '剂量和单位要分开（"1片" → dose:"1", unit:"片"）',
    '返回格式：{"medicines":[{"name":"","spec":"","dose":"","unit":"","times":[],"advice":"","isKeyMed":false}]}'
  ].join('\n')

  var text = await chat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: rawText }
  ], { temperature: 0.1, maxTokens: 1024 })

  var json = extractJSON(text)
  if (!json || !json.medicines) {
    return {
      medicines: [],
      warnings: ['AI 未能从描述中识别出药品信息，请手动添加'],
      suggestions: ['可以尝试更详细的描述，或直接手动添加药品'],
      source: 'ai'
    }
  }
  return {
    medicines: json.medicines.map(function (m) {
      return {
        name: m.name || '', spec: m.spec || '', dose: m.dose || '',
        unit: m.unit || '片',
        times: Array.isArray(m.times) ? m.times : ['08:00'],
        advice: m.advice || '', isKeyMed: !!m.isKeyMed
      }
    }),
    warnings: ['AI 识别结果，请与线下处方 / 药盒核对名称与剂量'],
    suggestions: [],
    source: 'ai'
  }
}

// ---------- 拍照识药 ----------
async function photoRecognize(data) {
  var imageBase64 = data && data.imageBase64
  var filePath = data && data.filePath

  // 入参类型校验（t1 F8 的后端半边 / t5 F-R4）：
  // 前端一度把 filePath 包成 {filePath:{filePath}}，传到这里就是个对象，
  // fs.readFileSync 会抛TypeError（The "path" argument must be of type string），
  // 那是引擎错误不是人话，用户只会看到「读取图片失败：...」这种看不懂的尾巴。
  // 这里显式判类型并给出可读错误，不让 fs 兜底。
  // 说明：这条分支只在 ENV='local'（真后端 + 真视觉模型）链路上生效，
  // 四道门禁强制 config.mock=true 覆盖不到，所以验收证据是这里的校验分支
  // + tools/verify-t5.js 里直接调用本函数的断言（不是门禁变绿）。
  if (typeof filePath !== 'string' && !imageBase64) {
    throw new Error('图片路径不合法：请重新拍照或从相册选一张')
  }
  if (typeof filePath === 'string' && !filePath.trim() && !imageBase64) {
    throw new Error('图片路径不合法：请重新拍照或从相册选一张')
  }

  var base64 = ''
  if (imageBase64) {
    // 首选：前端传来的图片本体（走这条路的都是真视觉模型）
    if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
      throw new Error('图片数据不完整，请重新拍照或从相册选一张')
    }
    // 去掉可能带的 data: 前缀（有的实现会带，有的不会）
    base64 = imageBase64.replace(/^data:image\/\w+;base64,/, '')
    if (base64.length < 64) {
      throw new Error('图片数据不完整，请重新拍照或从相册选一张')
    }
  } else {
    // 兜底：老链路（只传 filePath）。小程序沙盒里的临时文件后端读不到，
    // 这里只会成功于「文件恰好在本机磁盘可读」的情况（例如本地手工联调）。
    try {
      base64 = fs.readFileSync(filePath).toString('base64')
    } catch (e) {
      throw new Error('读取图片失败：' + e.message + '（请让前端改传imageBase64）')
    }
  }

  // mode：medicine=识药盒（默认，老人端/子女端录药共用）；profile=识别历/诊断书/说明书，
  // 提取疾病、医嘱、过敏等信息供档案表单自动填写。两类提示词与返回结构不同。
  var mode = (data && data.mode) === 'profile' ? 'profile' : 'medicine'
  var prompt
  if (mode === 'profile') {
    prompt = [
      '请识别这张照片。照片可能是病历本、诊断证明、出院小结或药品说明书。请提取其中的健康档案信息，返回 JSON：',
      '{"profile":{"disease":["疾病诊断，用图中原文"],"doctorAdvice":"医嘱/用药说明/注意事项的原文摘录","allergy":["过敏相关信息"]}}',
      '规则：',
      '1. 只提取图中确实印着的文字，不要编造、不要用医学常识补全',
      '2. 某类信息图中没有，就返回空数组或空字符串，不要猜',
      '3. 疾病名保留原文写法（如"高血压2级"），不要翻译成标准术语',
      '4. 医嘱只摘与用药/饮食/复查相关的关键句，不要全文照抄',
      '5. 如果照片看不清、或与健康档案无关，返回 {"profile":null}',
      '只返回 JSON，不要加任何解释文字'
    ].join('\n')
    var ptext = await chatVision(base64, prompt, { temperature: 0.1, maxTokens: 768 })
    var pjson = extractJSON(ptext)
    if (!pjson || !pjson.profile) return { source: 'ai', profile: null }
    var pf = pjson.profile
    return {
      source: 'ai',
      profile: {
        disease: Array.isArray(pf.disease) ? pf.disease.map(function (x) { return String(x) }) : [],
        doctorAdvice: String(pf.doctorAdvice || ''),
        allergy: Array.isArray(pf.allergy) ? pf.allergy.map(function (x) { return String(x) }) : []
      }
    }
  }

  prompt = [
    '请识别这张药品照片。药盒/药瓶上通常有药名、规格、厂家。请返回 JSON：',
    '{"items":[{"name":"药品通用名","spec":"规格原文，如 5mg×28片","confidence":0.0}]}',
    '规则：',
    '1. confidence 取0–1 的小数，表示你对这条识别结果的把握；看不清就给低分，不要瞎猜',
    '2. 看不清或不是药盒时，返回 {"items":[]}',
    '3. 同一盒上的不同规格算多条；只返回图中确实印着的文字，不要补全、不要改写',
    '只返回 JSON，不要加任何解释文字'
  ].join('\n')

  var text = await chatVision(base64, prompt, { temperature: 0.1, maxTokens: 512 })
  var json = extractJSON(text)
  if (!json || !json.items) return { source: 'ai', items: [] }
  return {
    source: 'ai',
    items: json.items.map(function (item) {
      return {
        name: item.name || '', spec: item.spec || '',
        confidence: item.confidence || 0.5,
        matched: (item.confidence || 0.5) >= 0.7
      }
    })
  }
}

module.exports = {
  loadConfig: loadConfig,
  ready: ready,
  status: status,
  tryAI: tryAI,
  // 上云配套（2026-10-12）：拒答闸门与档案取数入口单独导出，便于断言
  // 「配了 key 也不绕过拒答」「越权拿不到上下文」（不联网即可验证）。
  guardRefusal: guardRefusal,
  elderContextForAI: elderContextForAI,
  buildAskSystemPrompt: buildAskSystemPrompt,
  // 单独导出语音转写与拍照识药的实现，便于在不配 ASR / 视觉 key
  // （ready('asr') / ready('vision') 为假）的情况下直接复核它们的入参校验分支：
  // tools/verify-t5.js 的 F-R4 断言与 asr 分支自检就是这么验的。
  transcribe: transcribe,
  tencentSign: tencentSign,
  askImage: askImage,
  photoRecognize: photoRecognize,
  // 语音合成单独导出：便于不经过 HTTP 直接复核参数与二进制响应处理
  tts: tts
}
