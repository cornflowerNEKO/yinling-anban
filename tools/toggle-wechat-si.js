// tools/toggle-wechat-si.js —— 开关「微信同声传译」插件（免费语音识别）
//
// 为什么要脚本而不是直接改 app.json：
//   插件声明一旦写进 app.json，而小程序后台**还没添加该插件**，上传会直接失败
//   （报“插件未授权使用”）。所以顺序必须是：后台先添加 → 再开声明。
//   这个脚本让"开/关"都是一条命令，避免手改 JSON 出错。
//
// 用法：
//   node tools/toggle-wechat-si.js status   # 看当前是否已开启
//   node tools/toggle-wechat-si.js add      # 开启（后台已添加插件后再执行）
//   node tools/toggle-wechat-si.js remove   # 关闭（回落到服务端 ASR）
'use strict'

const fs = require('fs')
const path = require('path')

const FILE = path.join(__dirname, '..', 'app.json')
const PROVIDER = 'wx0000000000000000' // 微信同声传译（官方）
const VERSION = '0.3.5'

function read() {
  return JSON.parse(fs.readFileSync(FILE, 'utf8'))
}
function write(obj) {
  fs.writeFileSync(FILE, JSON.stringify(obj, null, 2) + '\n')
}

function main() {
  const cmd = String(process.argv[2] || 'status').toLowerCase()
  const app = read()
  const cur = app.plugins && app.plugins.WechatSI

  if (cmd === 'status') {
    console.log(cur ? ('已开启：' + JSON.stringify(cur)) : '未开启（语音走服务端 ASR，会产生费用）')
    return
  }

  if (cmd === 'add') {
    app.plugins = app.plugins || {}
    app.plugins.WechatSI = { version: VERSION, provider: PROVIDER }
    write(app)
    console.log('已写入 app.json：plugins.WechatSI = ' + VERSION + ' / ' + PROVIDER)
    console.log('提醒：上传前请确认小程序后台「设置 → 第三方设置 → 插件管理」里已添加「微信同声传译」，否则上传会报插件未授权。')
    return
  }

  if (cmd === 'remove') {
    if (app.plugins) {
      delete app.plugins.WechatSI
      if (!Object.keys(app.plugins).length) delete app.plugins
    }
    write(app)
    console.log('已从 app.json 移除 WechatSI 声明（语音回落到服务端 ASR）。')
    return
  }

  console.log('用法：node tools/toggle-wechat-si.js status|add|remove')
}

main()
