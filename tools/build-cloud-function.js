// tools/build-cloud-function.js —— 把源码同步进云函数目录
//
// 为什么需要：微信云函数打包时**只上传函数自己的目录**，它无法 require 到
// 函数目录之外的 cloud/ mock/ config/ authz/（这就是"云函数必须自带依赖"）。
//
// 但把源码复制一份长期放在 cloudfunctions/api/lib/ 下会变成"两份真相"——
// 改了一处忘了另一处就会出现"本地对、线上错"这种最难查的问题。
// 所以这里用构建同步：**源码始终是唯一真相**，lib/ 是构建产物，每次部署前重新生成。
//
// 用法：
//   node tools/build-cloud-function.js          # 同步
//   node tools/build-cloud-function.js --clean  # 清掉 lib/
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const FUNC_DIR = path.join(ROOT, 'cloudfunctions', 'api')
const LIB_DIR = path.join(FUNC_DIR, 'lib')

// 入口文件（其余依赖由它们递归推导）
const ENTRY_FILES = ['cloud/app.js', 'cloud/router.js']

function rimraf(p) {
  if (!fs.existsSync(p)) return
  const st = fs.statSync(p)
  if (st.isDirectory()) {
    fs.readdirSync(p).forEach(function (f) { rimraf(path.join(p, f)) })
    fs.rmdirSync(p)
  } else {
    fs.unlinkSync(p)
  }
}

// 递归收集本地依赖：从入口出发，沿着 require('./xxx') / require('../xxx') 一路找。
// 为什么不维护一份手工清单——第一版就是手写的，结果漏了 config 依赖的 utils/region.js，
// 部署上去直接 MODULE_NOT_FOUND。让机器推导比人肉清单可靠。
function collectDeps() {
  const seen = new Set()
  const files = new Set()

  function resolve(fromFile, spec) {
    const base = path.resolve(path.dirname(fromFile), spec)
    const candidates = [base, base + '.js', base + '.json', path.join(base, 'index.js')]
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
    }
    return null
  }

  function walk(file) {
    if (seen.has(file)) return
    seen.add(file)
    let src
    try { src = fs.readFileSync(file, 'utf8') } catch (err) { return }
    const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g
    let m
    while ((m = re.exec(src))) {
      const hit = resolve(file, m[1])
      if (!hit) continue
      const rel = path.relative(ROOT, hit).replace(/\\/g, '/')
      // 只收仓库内的文件，不碰 node_modules
      if (rel.startsWith('..') || rel.indexOf('node_modules') > -1) continue
      files.add(rel)
      walk(hit)
    }
  }

  ENTRY_FILES.forEach(function (rel) {
    const abs = path.join(ROOT, rel)
    if (fs.existsSync(abs)) { files.add(rel); walk(abs) }
  })
  return Array.from(files).sort()
}

function main() {
  const clean = process.argv.indexOf('--clean') > -1

  if (clean) {
    rimraf(LIB_DIR)
    console.log('已清理 ' + path.relative(ROOT, LIB_DIR))
    return
  }

  // 每次重建：先清空，避免删掉源文件后 lib/ 里残留旧文件
  rimraf(LIB_DIR)
  fs.mkdirSync(LIB_DIR, { recursive: true })

  const deps = collectDeps()
  let copied = 0
  deps.forEach(function (rel) {
    // cloud/package.json 是「云托管镜像」用的，云函数不需要也不该混进来
    if (rel === 'cloud/package.json') return
    const from = path.join(ROOT, rel)
    const to = path.join(LIB_DIR, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    copied++
    console.log('  ' + rel)
  })

  // 校验：入口必须解析得到，否则部署上去就是"函数找不到模块"
  const entry = path.join(LIB_DIR, 'cloud', 'app.js')
  if (!fs.existsSync(entry)) {
    console.error('\n构建异常：缺少 ' + path.relative(ROOT, entry))
    process.exitCode = 1
    return
  }

  console.log('\n完成：同步 ' + copied + ' 个文件到 ' + path.relative(ROOT, LIB_DIR))
  console.log('提示：lib/ 是构建产物，不要直接改；改源码后重新跑本脚本。')
}

main()
