// tools/subscribe-templates.js —— 订阅消息模板：查看 / 创建 / 写入云库（一次性订阅）
//
// 为什么要写成工具：订阅消息模板 ID 是"到点推送"的最后一环，而它在公众平台里
// 要一层层点（选类目 → 选公共模板 → 选关键词 → 填场景说明）。其实这几个动作都有开放接口：
//   GET  /wxaapi/newtmpl/getcategory      账号可选的模板类目
//   GET  /wxaapi/newtmpl/getpubtemplates  某类目下的公共模板
//   POST /wxaapi/newtmpl/addtemplate      建模板（返回 priTmplId）
//   GET  /wxaapi/newtmpl/gettemplate      我已有的模板
// 于是收敛成一条命令，避免"手工抄 20 位 ID 抄错一位"。
//
// 凭据来源：云库 `_secrets` 的 wxAppId / wxAppSecret（CLI 读进内存，**绝不回显**）。
// 用法：
//   node tools/subscribe-templates.js --categories
//   node tools/subscribe-templates.js --public --tid <类目id> [--limit 20]
//   node tools/subscribe-templates.js --mine
//   node tools/subscribe-templates.js --create --tid <类目id> --kids 2,3,4 --scene "用药提醒"
//   node tools/subscribe-templates.js --set --due <模板id> --missed <模板id>
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')
const https = require('https')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')
const ENV_ID = 'your-cloud-env-id'

function tcbHome() {
  try { return require('./tcb-home').resolveTcbHome() } catch (e) { return path.join(ROOT, '.tcb-home') }
}

// 通过 CLI 读一条文档（stdout 重定向到文件：沙箱里管道 stdio 会 EPERM）
function tcbQuery(coll, filter) {
  const home = tcbHome()
  const outFile = path.join(os.tmpdir(), 'wx-sub-out.txt')
  const errFile = path.join(os.tmpdir(), 'wx-sub-err.txt')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  const cmd = [{ TableName: coll, CommandType: 'QUERY', Command: JSON.stringify({ find: coll, filter: filter || {}, limit: 1 }) }]
  cp.spawnSync(process.execPath, [BIN, 'db', 'nosql', 'execute', '-e', ENV_ID, '--command', JSON.stringify(cmd), '--json'], {
    stdio: ['ignore', outFd, errFd],
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      USERPROFILE: home,
      HOMEDRIVE: path.parse(home).root.replace(/\\$/, ''),
      HOMEPATH: home.slice(path.parse(home).root.length - 1),
      CLOUDBASE_CI: '1', CLOUDBASE_CIID: '1', TCB_DISABLE_REPORT: '1'
    })
  })
  fs.closeSync(outFd)
  fs.closeSync(errFd)
  const raw = fs.readFileSync(outFile, 'utf8')
  const err = fs.readFileSync(errFile, 'utf8')
  try { fs.unlinkSync(outFile); fs.unlinkSync(errFile) } catch (e) { /* 忽略 */ }
  try {
    const parsed = JSON.parse(raw)
    const rows = ((parsed.data && parsed.data.results) || [])[0] || []
    return rows[0] || {}
  } catch (e) {
    throw new Error('读云库失败：' + String(raw || err).replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200))
  }
}

function httpJson(method, url, body) {
  return new Promise(function (resolve, reject) {
    const payload = body ? JSON.stringify(body) : ''
    const opts = { method: method, timeout: 20000, headers: {} }
    if (payload) {
      opts.headers['content-type'] = 'application/json'
      opts.headers['content-length'] = Buffer.byteLength(payload)
    }
    const req = https.request(url, opts, function (res) {
      let raw = ''
      res.on('data', function (c) { raw += c })
      res.on('end', function () {
        try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('返回不是 JSON: ' + String(raw).slice(0, 160))) }
      })
    })
    req.on('error', reject)
    req.on('timeout', function () { req.destroy(new Error('请求超时')) })
    if (payload) req.write(payload)
    req.end()
  })
}

function parseArgs(argv) {
  const out = { mode: '', tid: '', kids: '', scene: '', due: '', missed: '', limit: 20 }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--categories') out.mode = 'categories'
    else if (a === '--public') out.mode = 'public'
    else if (a === '--mine') out.mode = 'mine'
    else if (a === '--create') out.mode = 'create'
    else if (a === '--set') out.mode = 'set'
    else if (a === '--tid') out.tid = String(argv[++i] || '')
    else if (a === '--kids') out.kids = String(argv[++i] || '')
    else if (a === '--scene') out.scene = String(argv[++i] || '')
    else if (a === '--due') out.due = String(argv[++i] || '')
    else if (a === '--missed') out.missed = String(argv[++i] || '')
    else if (a === '--limit') out.limit = Number(argv[++i]) || 20
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv)
  if (!args.mode) {
    console.log('用法: node tools/subscribe-templates.js --categories | --public --tid <id> | --mine | --create --tid <id> --kids 2,3,4 --scene "..." | --set --due <id> --missed <id>')
    return
  }

  const sec = tcbQuery('_secrets', {})
  const appid = String(sec.wxAppId || '')
  const secret = String(sec.wxAppSecret || '')
  if (!appid || !secret) {
    console.error('云库 _secrets 里缺 wxAppId / wxAppSecret，无法调用订阅消息接口。')
    process.exitCode = 1
    return
  }

  const tok = await httpJson('GET', 'https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=' +
    encodeURIComponent(appid) + '&secret=' + encodeURIComponent(secret))
  if (!tok || !tok.access_token) {
    console.error('取 access_token 失败：' + JSON.stringify(tok).slice(0, 200))
    process.exitCode = 1
    return
  }
  const T = encodeURIComponent(tok.access_token)

  if (args.mode === 'categories') {
    const r = await httpJson('GET', 'https://api.weixin.qq.com/wxaapi/newtmpl/getcategory?access_token=' + T)
    console.log('账号可选的模板类目：' + JSON.stringify(r))
    if (r && r.data) r.data.forEach(function (c) { console.log('  tid=' + c.id + '  ' + (c.name || '')) })
    return
  }

  if (args.mode === 'public') {
    if (!args.tid) { console.error('缺 --tid（先用 --categories 取）'); process.exitCode = 1; return }
    const r = await httpJson('GET', 'https://api.weixin.qq.com/wxaapi/newtmpl/getpubtemplates?access_token=' + T +
      '&tid=' + encodeURIComponent(args.tid) + '&start=0&limit=' + args.limit)
    if (r && r.data) {
      r.data.forEach(function (t) {
        console.log('  「' + (t.title || '') + '」  tid=' + t.tid + '  kids=' + JSON.stringify(t.kidList || []))
        console.log('      内容：' + String(t.content || '').replace(/\n/g, ' | '))
        console.log('      示例：' + String(t.example || '').replace(/\n/g, ' | '))
      })
      if (!r.data.length) console.log('（该类目下没有公共模板）')
    } else {
      console.log(JSON.stringify(r))
    }
    return
  }

  if (args.mode === 'mine') {
    const r = await httpJson('GET', 'https://api.weixin.qq.com/wxaapi/newtmpl/gettemplate?access_token=' + T)
    console.log('我已有的模板：' + JSON.stringify(r))
    return
  }

  if (args.mode === 'create') {
    if (!args.tid || !args.kids) { console.error('缺 --tid 或 --kids'); process.exitCode = 1; return }
    const kids = args.kids.split(',').map(function (s) { return Number(String(s).trim()) }).filter(function (n) { return !!n })
    const r = await httpJson('POST', 'https://api.weixin.qq.com/wxaapi/newtmpl/addtemplate?access_token=' + T, {
      tid: args.tid,
      kidList: kids,
      sceneDesc: args.scene || '用药提醒'
    })
    console.log('建模板结果：' + JSON.stringify(r))
    if (r && r.priTmplId) console.log('★ 模板 ID：' + r.priTmplId + '（用 --set 写进云库）')
    return
  }

  if (args.mode === 'set') {
    // 写进云库：subscribeDueRemind / subscribeMissedDose（cloud/secrets.js 装载给 api，
    // push-sender 自己读 _secrets —— 填一处、三处一致）
    const cmd = [{
      TableName: '_secrets',
      CommandType: 'UPDATE',
      Command: JSON.stringify({
        update: '_secrets',
        updates: [{
          q: { id: '_singleton' },
          u: {
            $set: Object.assign(
              {},
              args.due ? { subscribeDueRemind: args.due } : {},
              args.missed ? { subscribeMissedDose: args.missed } : {}
            )
          }
        }]
      })
    }]
    const home = tcbHome()
    const outFile = path.join(os.tmpdir(), 'wx-sub-set-out.txt')
    const errFile = path.join(os.tmpdir(), 'wx-sub-set-err.txt')
    const outFd = fs.openSync(outFile, 'w')
    const errFd = fs.openSync(errFile, 'w')
    cp.spawnSync(process.execPath, [BIN, 'db', 'nosql', 'execute', '-e', ENV_ID, '--command', JSON.stringify(cmd), '--json'], {
      stdio: ['ignore', outFd, errFd],
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        USERPROFILE: home,
        HOMEDRIVE: path.parse(home).root.replace(/\\$/, ''),
        HOMEPATH: home.slice(path.parse(home).root.length - 1),
        CLOUDBASE_CI: '1', CLOUDBASE_CIID: '1', TCB_DISABLE_REPORT: '1'
      })
    })
    fs.closeSync(outFd)
    fs.closeSync(errFd)
    const raw = fs.readFileSync(outFile, 'utf8')
    const err = fs.readFileSync(errFile, 'utf8')
    try { fs.unlinkSync(outFile); fs.unlinkSync(errFile) } catch (e) { /* 忽略 */ }
    console.log('写入结果：' + String(raw || err).replace(/\x1b\[[0-9;]*m/g, '').slice(0, 300))
    return
  }
}

main().catch(function (e) { console.error('失败：' + (e && e.message)); process.exitCode = 1 })
