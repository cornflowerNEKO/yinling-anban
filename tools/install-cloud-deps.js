'use strict'

/**
 * 云函数依赖一键安装脚本
 *
 * 背景：微信云函数按「目录」独立打包，依赖必须装在每个函数自己的目录里，
 * 不能提升到仓库根目录（否则上传时函数目录内没有 node_modules）。
 * 本项目 cloudfunctions/ 下有 5 个函数，协作时新人 clone 后要进 5 个目录各装一次，
 * 本脚本把它收敛成一条命令，并顺带生成 package-lock.json 固定版本。
 *
 * 用法（在仓库根目录执行）：
 *   npm run cloud:install   安装全部云函数依赖
 *   npm run cloud:lock      只生成/更新 lock 文件，不下载包（CI 或提交前用）
 *   npm run cloud:clean     删除各函数的 node_modules
 *
 * 直接调用：
 *   node tools/install-cloud-deps.js [--package-lock-only] [--clean]
 *
 * 说明：如果只用「上传并部署：云端安装依赖」，本地其实可以不装 —— 依赖会在云端
 * 安装。本脚本主要服务于「本地调试云函数」和「生成 lock 文件锁定版本」两个场景。
 *
 * 行为：
 *   · 依赖树完整 → 原地 `npm install` 增量校验（通常几秒就 up to date）
 *   · 未装、或装了但不完整 → 先在工作区外的临时目录装好（有 lock 用 `npm ci`，
 *     团队结果一致），再用 rename 把 node_modules 移进来，绕开工作区目录的慢 I/O
 *   · --clean → 同样先 rename 到临时目录再删，避免数千文件的慢删除
 * 统一加 `--prefer-offline`（优先本地缓存）和 `--fetch-timeout=60000`（避免长时间静默）。
 */

const fs = require('fs')
const path = require('path')
const os = require('os')
const { spawn } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const CLOUD_DIR = path.join(ROOT, 'cloudfunctions')

const CLEAN = process.argv.indexOf('--clean') > -1
const LOCK_ONLY = process.argv.indexOf('--package-lock-only') > -1

/**
 * 定位 npm-cli.js。
 * 直接用命令行 `npm` 在部分环境（Git Bash 缺 bash、PATH 未配置）会失败，
 * 因此优先用 node 直接执行 npm 的入口脚本，最稳。
 */
function resolveNpmCli() {
  const exeDir = path.dirname(process.execPath)
  const candidates = [
    path.join(exeDir, 'node_modules/npm/bin/npm-cli.js'),
    path.join(exeDir, '../node_modules/npm/bin/npm-cli.js'),
    path.join(exeDir, '../../node_modules/npm/bin/npm-cli.js'),
    'C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js'
  ]
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i] && fs.existsSync(candidates[i])) return candidates[i]
  }
  return null
}

function runNpm(args, cwd) {
  return new Promise(function (resolve, reject) {
    const npmCli = resolveNpmCli()
    let child
    if (npmCli) {
      child = spawn(process.execPath, [npmCli].concat(args), { cwd: cwd, stdio: 'inherit' })
    } else {
      // 兜底：走系统 PATH 里的 npm
      child = spawn('npm', args, { cwd: cwd, stdio: 'inherit', shell: true })
    }
    child.on('error', reject)
    child.on('close', function (code) {
      if (code === 0) resolve()
      else reject(new Error('npm 退出码 ' + code))
    })
  })
}

function removeDir(dir) {
  if (!fs.existsSync(dir)) return
  // Node 14.14+ 有 fs.rmSync；更早版本退化为 rmdirSync 递归
  if (typeof fs.rmSync === 'function') {
    fs.rmSync(dir, { recursive: true, force: true })
  } else {
    fs.rmdirSync(dir, { recursive: true })
  }
}

/**
 * 快速删除目录：先 rename 到系统临时目录，再删。
 *
 * 为什么不能直接删：如果本仓库位于 IDE / 编辑器的「工作区目录」下，该目录通常被
 * 递归监听。在里面批量创建或删除数千个文件会产生海量文件事件，把 I/O 拖慢几十倍
 * （实测同样 150 个文件：系统临时目录写 0.2s / 删 0.1s，工作区内写 7.1s / 删 9.0s）。
 * node_modules 有 6500+ 文件，直接 rmSync 超过 7 分钟都没删完。
 * 而同盘 rename 只改目录项、几乎瞬时，删除动作移到临时目录后 0.1s 就结束。
 */
function removeDirFast(dir) {
  if (!fs.existsSync(dir)) return
  const trash = path.join(os.tmpdir(), 'wx-cf-trash-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8))
  try {
    fs.renameSync(dir, trash)
  } catch (err) {
    // 跨磁盘卷时 rename 会失败，退回原地删除
    removeDir(dir)
    return
  }
  try { removeDir(trash) } catch (err) { /* 临时目录清理失败不影响主流程 */ }
}

/**
 * 在工作区外的临时目录安装依赖，再用 rename 把 node_modules 移进函数目录。
 *
 * 动机同上：npm 安装要写 6500+ 个文件，在工作区内原地装会慢到像卡死
 * （实测 16 分钟未完成）。改到临时目录装 + rename 移入后，两个函数合计 37 秒。
 */
async function installOutside(cwd, name, hasLock) {
  const staging = path.join(os.tmpdir(), 'wx-cf-deps-' + name + '-' + process.pid)
  const baseArgs = [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund', '--prefer-offline', '--fetch-timeout=60000']
  try {
    removeDirFast(staging)
    fs.mkdirSync(staging, { recursive: true })
    fs.copyFileSync(path.join(cwd, 'package.json'), path.join(staging, 'package.json'))
    if (hasLock) fs.copyFileSync(path.join(cwd, 'package-lock.json'), path.join(staging, 'package-lock.json'))

    await runNpm(baseArgs, staging)

    const src = path.join(staging, 'node_modules')
    if (!fs.existsSync(src)) return { ok: false, reason: '安装完成但未生成 node_modules' }

    const dst = path.join(cwd, 'node_modules')
    removeDirFast(dst)
    // 同卷 rename 是元数据操作；跨卷会抛 EXDEV，由下面 catch 兜底
    fs.renameSync(src, dst)
    return { ok: true }
  } catch (err) {
    // 兜底：原地安装（慢但一定能成）
    try {
      removeDirFast(path.join(cwd, 'node_modules'))
      await runNpm(baseArgs, cwd)
      return { ok: true }
    } catch (err2) {
      return { ok: false, reason: err2.message }
    }
  } finally {
    try { removeDirFast(staging) } catch (e) { /* 忽略 */ }
  }
}

async function main() {
  if (!fs.existsSync(CLOUD_DIR)) {
    console.log('未找到 cloudfunctions/ 目录，跳过')
    return
  }

  const dirs = fs.readdirSync(CLOUD_DIR).filter(function (name) {
    return fs.existsSync(path.join(CLOUD_DIR, name, 'package.json'))
  })

  if (!dirs.length) {
    console.log('cloudfunctions/ 下没有带 package.json 的函数，跳过')
    return
  }

  console.log('发现 ' + dirs.length + ' 个云函数：' + dirs.join(', '))
  console.log('模式：' + (CLEAN ? '清理' : LOCK_ONLY ? '仅生成 lock' : '安装依赖') + '\n')

  let failed = 0

  for (let i = 0; i < dirs.length; i++) {
    const name = dirs[i]
    const cwd = path.join(CLOUD_DIR, name)

    const tag = '[' + (i + 1) + '/' + dirs.length + '] ' + name
    const modulesDir = path.join(cwd, 'node_modules')

    if (CLEAN) {
      const t0 = Date.now()
      removeDirFast(modulesDir)
      console.log('[clean] ' + name + '  用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's')
      continue
    }

    const hasLock = fs.existsSync(path.join(cwd, 'package-lock.json'))
    const hasModules = fs.existsSync(modulesDir)
    // 依赖树是否「看起来完整」：主依赖在 + npm 自己写的 .package-lock.json 在。
    // 被中断过的安装会留下不完整副本，此时原地增量安装反而要干大量补偿工作，
    // 实测能卡 7 分钟以上；这种情况直接走「删掉重装」更省时间也更确定。
    const complete = hasModules &&
      fs.existsSync(path.join(modulesDir, 'wx-server-sdk')) &&
      fs.existsSync(path.join(modulesDir, '.package-lock.json'))

    // 情况一：依赖树完整（或只要生成 lock）→ 原地增量操作，通常几秒就 up to date。
    if (complete || LOCK_ONLY) {
      const args = ['install', '--no-audit', '--no-fund', '--prefer-offline', '--fetch-timeout=60000']
      if (LOCK_ONLY) args.push('--package-lock-only')
      console.log('=== ' + tag + '（原地 ' + args[0] + '）===')
      const t0 = Date.now()
      try {
        await runNpm(args, cwd)
        console.log('    用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's')
      } catch (err) {
        failed++
        console.error('[失败] ' + name + '：' + err.message)
      }
      continue
    }

    // 情况二：没装过 / 装了但不完整 → 到工作区外装好再 rename 移入
    console.log('=== ' + tag + '（工作区外安装后移入' + (hasModules && !complete ? '，旧依赖不完整' : '') + '）===')
    const t0 = Date.now()
    const staged = await installOutside(cwd, name, hasLock)
    if (staged.ok) {
      console.log('    用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's')
    } else {
      failed++
      console.error('[失败] ' + name + '：' + staged.reason)
      console.error('       多为网络慢或超时，直接重跑本命令即可（已下载的走缓存，不会白等）')
    }
  }

  if (CLEAN) {
    console.log('\n已清理 ' + dirs.length + ' 个函数的 node_modules')
    return
  }

  console.log('\n' + (failed ? failed + ' 个失败，其余已完成' : '全部完成'))
  console.log(LOCK_ONLY
    ? 'lock 文件已生成，请连同代码一起提交，保证团队依赖版本一致'
    : '提示：部署推荐用「上传并部署：云端安装依赖」，本地 node_modules 仅用于本地调试')

  process.exit(failed ? 1 : 0)
}

main()
