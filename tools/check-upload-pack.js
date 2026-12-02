// tools/check-upload-pack.js —— 上传前自检：微信开发者工具到底会把哪些文件打进小程序包
//
// 为什么需要（2026-10-12 实测踩到）：**微信开发者工具打包不吃 .gitignore**，只认
// `project.config.json` → `packOptions.ignore`。按当时的配置模拟打包是 **256 个文件 / 28.75 MB**，
// 里面含 `.tcb-home/**/auth.json`（CLI 登录凭据）、25 MB 的 tcb CLI（node_modules）与 cloud/ 后端源码
// —— 小程序包上限 2 MB，既传不上去，又等于把凭据打包送出去。
//
// 用法：
//   node tools/check-upload-pack.js            # 打印清单 + 风险项（有风险时 exit 1）
//   node tools/check-upload-pack.js --list     # 额外列出每个文件
//
// 口径说明：
//   · ignore 规则按「名字精确匹配」（目录或文件），与开发者工具的 packOptions 语义一致；
//   · `cloudfunctionRoot`（cloudfunctions/）由开发者工具单独处理，不进小程序包，这里同样排除；
//   · `.git` 永不打包。
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const LIST = process.argv.indexOf('--list') > -1

// 这些名字出现在包里就是**事故**：凭据、服务端专用源码（有独立依赖）、密钥、临时产物。
// ⚠️ `authz/` **不在**禁用名单里：客户端的 `mock/index.js` 会 require 它（token 归属校验），
//    必须随包。2026-10-12 就是因为把它写进了 packOptions.ignore，
//    小程序一启动就 `module 'authz/index.js' is not defined`、所有页面全挂。
//    下面的「客户端依赖图检查」专门为这类错误兜底。
const RISKY = /(^|\/)(\.tcb-home|node_modules|cloud|tools|backend|\.secrets\.json|\.secrets\.example\.json|cloudbaserc\.json|package\.json|Dockerfile|\.dockerignore)|auth\.json|^\.?tmp-|secret/i

// 客户端入口：小程序运行时会加载这些位置（以及它们 require 出去的一切）
const CLIENT_ROOTS = ['app.js', 'pages', 'components', 'utils', 'api', 'config', 'mock', 'authz']

// 从客户端入口出发，收集所有会被打包器解析到的本地 require（含多层传递）。
// 关键点：只要客户端**可能** require 到，就必须在包里 —— 漏一个就是线上白屏/页面全挂。
function clientRequireGraph(ignored) {
  const visited = new Set()
  const missing = []
  const resolveLocal = function (fromFile, spec) {
    const base = path.resolve(path.dirname(fromFile), spec)
    const cands = [base, base + '.js', base + '.json', path.join(base, 'index.js')]
    for (let i = 0; i < cands.length; i++) {
      try {
        if (fs.existsSync(cands[i]) && fs.statSync(cands[i]).isFile()) return cands[i]
      } catch (err) { /* 下一个候选 */ }
    }
    return null
  }
  const isIgnored = function (abs) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/')
    const parts = rel.split('/')
    for (let i = 0; i < parts.length; i++) {
      if (ignored.indexOf(parts[i]) > -1) return rel
    }
    return ''
  }
  const walk = function (abs) {
    if (visited.has(abs)) return
    visited.add(abs)
    const bad = isIgnored(abs)
    if (bad) missing.push({ file: bad, from: path.relative(ROOT, abs).replace(/\\/g, '/') })
    let src = ''
    try { src = fs.readFileSync(abs, 'utf8') } catch (err) { return }
    const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g
    let m
    while ((m = re.exec(src))) {
      const hit = resolveLocal(abs, m[1])
      if (hit) walk(hit)
    }
  }
  CLIENT_ROOTS.forEach(function (r) {
    const abs = path.join(ROOT, r)
    if (!fs.existsSync(abs)) return
    if (fs.statSync(abs).isFile()) { walk(abs); return }
    const stack = [abs]
    while (stack.length) {
      const dir = stack.pop()
      fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) stack.push(p)
        else if (/\.js$/.test(e.name)) walk(p)
      })
    }
  })
  return missing
}

function main() {
  const cfgPath = path.join(ROOT, 'project.config.json')
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  const ignored = ((cfg.packOptions && cfg.packOptions.ignore) || []).map(function (i) { return i.value })
  const cloudRoot = String(cfg.cloudfunctionRoot || '').replace(/\/+$/, '')

  const files = []
  const walk = function (dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      const abs = path.join(dir, e.name)
      const rel = path.relative(ROOT, abs).replace(/\\/g, '/')
      if (ignored.indexOf(e.name) > -1) continue
      if (e.name === '.git') continue
      if (cloudRoot && (rel === cloudRoot || rel.indexOf(cloudRoot + '/') === 0)) continue
      if (e.isDirectory()) walk(abs)
      else files.push({ rel: rel, size: fs.statSync(abs).size })
    }
  }
  walk(ROOT)

  files.sort(function (a, b) { return a.rel < b.rel ? -1 : 1 })
  const bytes = files.reduce(function (s, f) { return s + f.size }, 0)
  const byDir = {}
  files.forEach(function (f) {
    const top = f.rel.indexOf('/') === -1 ? '(根文件)' : f.rel.split('/')[0]
    byDir[top] = byDir[top] || { n: 0, bytes: 0 }
    byDir[top].n++
    byDir[top].bytes += f.size
  })

  console.log('=== 打包清单（按 project.config.json 的 packOptions.ignore 模拟）===')
  Object.keys(byDir).sort().forEach(function (d) {
    console.log('  ' + d.padEnd(22) + String(byDir[d].n).padStart(4) + ' 个  ' + (byDir[d].bytes / 1024).toFixed(1) + ' KB')
  })
  console.log('  ' + '合计'.padEnd(20) + String(files.length).padStart(4) + ' 个  ' + (bytes / 1024).toFixed(1) + ' KB')
  console.log('  （小程序主包上限 2 MB；这个量级正常，关键是包里不能有凭据与后端源码）')

  // ★ 客户端依赖图检查（2026-10-12 加，血的教训）：
  // 忽略清单是"别把服务端/凭据传上去"，但**客户端运行时要 require 的必须留下**。
  // 曾经把 `authz` 列进忽略 → `mock/index.js` 的 require 解析不到 → 小程序一启动就
  // `module 'authz/index.js' is not defined`，所有页面全挂（真机上就是白屏）。
  const graphMissing = clientRequireGraph(ignored)

  const risky = files.filter(function (f) { return RISKY.test(f.rel) })
  if (LIST) {
    console.log('\n=== 文件清单 ===')
    files.forEach(function (f) { console.log('  ' + (f.size / 1024).toFixed(1).padStart(8) + ' KB  ' + f.rel) })
  }
  if (graphMissing.length) {
    console.log('\n★ 客户端会 require，但这些文件被 packOptions.ignore 排除了（线上会直接报模块不存在）：')
    graphMissing.slice(0, 20).forEach(function (v) { console.log('   · ' + v.file) })
    console.log('\n处理：把这些路径从 project.config.json → packOptions.ignore 里移除。')
    process.exitCode = 1
    return
  }
  if (risky.length) {
    console.log('\n★ 包里出现了不该上传的文件（' + risky.length + ' 个）：')
    risky.slice(0, 30).forEach(function (f) { console.log('   · ' + f.rel) })
    console.log('\n处理：把对应路径加进 project.config.json → packOptions.ignore，')
    console.log('      或（更稳）把凭据类目录移出工作区。改完重跑本脚本。')
    process.exitCode = 1
    return
  }
  console.log('\n✓ 通过：依赖图完整（客户端 require 的文件都在包里）且没有凭据/后端源码/临时产物')
  console.log('  ' + files.length + ' 个文件 / ' + (bytes / 1024).toFixed(1) + ' KB')
}

main()
