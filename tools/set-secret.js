// tools/set-secret.js —— 在本机写入 .secrets.json 的某一项，**不回显、不进聊天**
//
// 为什么需要：微信 AppSecret 这类凭据一旦贴到聊天/工单里就算泄露，只能重置。
// 这个脚本让你在自己的终端里输入（或从剪贴板粘），值只写到本机文件：
//   node tools/set-secret.js wxAppSecret
//   node tools/set-secret.js wxAppSecret --stdin   # 从管道读一行（配合 pbpaste 等）
//
// 行为：
//   · 交互模式用隐藏输入（终端不回显字符）；
//   · 只打印"已写入，长度 N"，绝不打印内容；
//   · 其它字段原样保留（不会覆盖 AI key / 模板 ID / 会话密钥）。
'use strict'

const fs = require('fs')
const path = require('path')
const readline = require('readline')

const FILE = path.join(__dirname, '..', '.secrets.json')
const key = String(process.argv[2] || '').trim()
const fromStdin = process.argv.indexOf('--stdin') > -1
const ALLOWED = ['wxAppId', 'wxAppSecret', 'sessionSecret']

if (!ALLOWED.includes(key)) {
  console.log('用法：node tools/set-secret.js <' + ALLOWED.join('|') + '> [--stdin]')
  process.exit(1)
}

function save(value) {
  const v = String(value || '').trim()
  if (!v) {
    console.log('没有输入内容，未修改。')
    process.exit(1)
  }
  let data = {}
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch (e) { data = {} }
  data[key] = v
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2) + '\n')
  console.log('已写入 ' + key + '（长度 ' + v.length + '），其它字段保持不变。')
  console.log('下一步（由我执行）：node tools/push-secrets.js --from-ai-config')
}

if (fromStdin || !process.stdin.isTTY) {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => { buf += c })
  process.stdin.on('end', () => save(buf.split('\n')[0]))
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  // 隐藏输入：把输出流临时替换成“只换行不回显”
  const muted = { write: function () {} }
  rl.question('请输入 ' + key + '（输入时不显示）：', function (answer) {
    rl.close()
    save(answer)
  })
  rl._writeToOutput = function () { muted.write() }
}
