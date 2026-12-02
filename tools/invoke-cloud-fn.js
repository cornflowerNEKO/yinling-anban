// tools/invoke-cloud-fn.js —— 手动调用线上云函数并回显结果（部署后验证用）
//
// 为什么需要单独一个工具：
//   ① 直接敲 `tcb fn invoke --params '{"Type":"Timer"}'` 在 Windows 上会被 cmd 启动器
//      吃掉引号（kb-17），到 CLI 那边就成了 `{Type:Timer}` 这种非法 JSON；
//   ② 沙箱里 `spawnSync` 用默认管道 stdio 会 EPERM（受限模式不能开命名管道），
//      所以必须把 stdout/stderr **重定向到文件**再读。
//   这两点在本项目里反复踩，收敛成一个工具比每次手搓可靠。
//
// 用法：
//   node tools/invoke-cloud-fn.js <functionName> [--params <json>] [--env <envId>]
//   node tools/invoke-cloud-fn.js quota-reset --params "{\"Type\":\"Timer\"}"
//   node tools/invoke-cloud-fn.js quota-reset --params-base64 eyJUeXBlIjoiVGltZXIifQ==
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')
const { resolveTcbHome } = require('./tcb-home')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')
const DEFAULT_ENV = 'your-cloud-env-id'

function parseArgs(argv) {
  const out = { fn: '', params: '', env: DEFAULT_ENV }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--params') out.params = String(argv[++i] || '')
    else if (a === '--params-base64') out.params = Buffer.from(String(argv[++i] || ''), 'base64').toString('utf8')
    else if (a === '--env') out.env = String(argv[++i] || '') || DEFAULT_ENV
    else if (!out.fn) out.fn = String(a)
  }
  return out
}

function main() {
  const args = parseArgs(process.argv)
  if (!args.fn) {
    console.log('用法: node tools/invoke-cloud-fn.js <functionName> [--params <json> | --params-base64 <b64>] [--env <envId>]')
    return
  }
  const home = resolveTcbHome()
  const outFile = path.join(os.tmpdir(), 'wx-invoke-out.txt')
  const errFile = path.join(os.tmpdir(), 'wx-invoke-err.txt')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')

  const cliArgs = [BIN, 'fn', 'invoke', args.fn, '-e', args.env]
  if (args.params) cliArgs.push('--params', args.params)

  const r = cp.spawnSync(process.execPath, cliArgs, {
    stdio: ['ignore', outFd, errFd],
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      USERPROFILE: home,
      HOMEDRIVE: path.parse(home).root.replace(/\\$/, ''),
      HOMEPATH: home.slice(path.parse(home).root.length - 1),
      CLOUDBASE_CI: '1',
      CLOUDBASE_CIID: '1',
      TCB_DISABLE_REPORT: '1'
    })
  })
  fs.closeSync(outFd)
  fs.closeSync(errFd)

  const strip = function (s) { return String(s || '').replace(/\x1b\[[0-9;]*m/g, '') }
  const out = strip(fs.readFileSync(outFile, 'utf8'))
  const err = strip(fs.readFileSync(errFile, 'utf8'))
  try { fs.unlinkSync(outFile); fs.unlinkSync(errFile) } catch (e) { /* 忽略 */ }

  console.log('调用: ' + args.fn + (args.params ? '  params=' + args.params : '  (无参)'))
  console.log('exit=' + r.status + (r.error ? '  error=' + r.error.message : ''))
  const lines = (out + '\n' + err).split(/\r?\n/).filter(function (l) { return l.trim() })
  const keep = lines.filter(function (l) {
    return /Return result|Invocation log|RetMsg|Error|error|succeeded|failed|Runtime|Request Id/.test(l)
  })
  ;(keep.length ? keep : lines.slice(0, 12)).slice(0, 12).forEach(function (l) { console.log('  ' + l.trim()) })
}

main()
