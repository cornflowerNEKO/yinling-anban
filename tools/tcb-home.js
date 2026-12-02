// tools/tcb-home.js —— 统一解析 tcb CLI 的凭据目录（登录态）
//
// 为什么必须集中解析（2026-10-12 踩到）：
//   凭据目录**已被移出工作区**（上传安全：微信开发者工具打包不吃 .gitignore，只看
//   packOptions.ignore；工作区里的 `.tcb-home/**/auth.json` 有被传进小程序包的风险）。
//   而 push-secrets / retarget-owner / pull-from-cloud 三个工具原先各自写死了
//   `<工作区>/.tcb-home` —— 凭据一移走就变成「读不到登录态」→ CLI 弹浏览器授权、
//   并把新的 auth.json **重新写回工作区**，把这次搬运直接作废。
//
// 解析顺序：
//   ① 环境变量 TCB_HOME（显式指定优先，方便换机器/换目录）
//   ② 已存在登录态的候选目录：老位置 `<工作区>/.tcb-home` → 新位置
//      `<工作区>/../archive/credentials/.tcb-home`
//   ③ 两处都没有 → 返回**新位置**（让 CLI 在那边创建登录态，而不是又写回工作区）
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const LEGACY = path.join(ROOT, '.tcb-home')
const ARCHIVED = path.resolve(path.join(ROOT, '..', 'archive', 'credentials', '.tcb-home'))

function hasLogin(dir) {
  try {
    return fs.existsSync(path.join(dir, '.config', '.cloudbase', 'auth.json')) ||
      fs.existsSync(path.join(dir, '.cloudbase', 'auth.json'))
  } catch (err) {
    return false
  }
}

function resolveTcbHome() {
  const env = String(process.env.TCB_HOME || '').trim()
  if (env) return path.resolve(env)
  if (hasLogin(ARCHIVED)) return ARCHIVED
  if (hasLogin(LEGACY)) return LEGACY
  return ARCHIVED
}

// 给 tcb CLI 子进程用的环境：USERPROFILE 指向凭据目录（沙箱内无法写 ~/.config，
// CLI 靠 USERPROFILE 定位配置），其余为「免交互 + 关上报」。
function tcbEnv(extra) {
  const home = resolveTcbHome()
  const root = path.parse(home).root // 'C:\'
  return Object.assign({}, process.env, {
    USERPROFILE: home,
    HOMEDRIVE: root.replace(/\\$/, ''),
    HOMEPATH: home.slice(root.length - 1), // '\Users\...\.tcb-home'
    CLOUDBASE_CI: '1',
    CLOUDBASE_CIID: '1',
    TCB_DISABLE_REPORT: '1'
  }, extra || {})
}

module.exports = {
  ROOT: ROOT,
  resolveTcbHome: resolveTcbHome,
  tcbEnv: tcbEnv,
  hasLogin: hasLogin
}
