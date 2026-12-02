// tools/subscribe-setup.js —— 订阅消息模板「一站式」检查与写入（2026-11-02）
//
// 为什么需要它：订阅消息要填两个模板 ID，而模板的**关键词必须和代码里的一致**
// （thing5/time10/time6/short_thing7/thing3），选错会在发送时回 47003。
// 这个脚本用你的 AppSecret 换 access_token，把账号里已有模板的「ID + 标题 + 关键词」
// 列出来，自动挑出能用的两条，写进 .secrets.json。
//
// 用法：
//   node tools/subscribe-setup.js          # 只看，不改文件
//   node tools/subscribe-setup.js --apply  # 自动挑好并写入 .secrets.json
//
// 前置：.secrets.json 里 wxAppId / wxAppSecret 已填（AppSecret 只在你本机，不会打印）。
'use strict'

const fs = require('fs')
const path = require('path')
const https = require('https')

const ROOT = path.join(__dirname, '..')
const FILE = path.join(ROOT, '.secrets.json')
const NEED = ['thing5', 'time10', 'time6', 'short_thing7', 'thing3'] // 代码里 reminder-scanner 用的字段

function getJson(url) {
  return new Promise(function (resolve, reject) {
    https.get(url, { timeout: 15000 }, function (res) {
      let s = ''
      res.on('data', function (c) { s += c })
      res.on('end', function () {
        try { resolve(JSON.parse(s)) } catch (e) { reject(new Error('返回不是 JSON：' + s.slice(0, 120))) }
      })
    }).on('error', reject)
  })
}

function readSecrets() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch (e) { return {} }
}

async function main() {
  const apply = process.argv.indexOf('--apply') > -1
  const s = readSecrets()
  const appid = String(s.wxAppId || '').trim()
  const secret = String(s.wxAppSecret || '').trim()

  if (!appid || !secret) {
    console.log('还没配好：' + (!appid ? '缺 wxAppId；' : '') + (!secret ? '缺 wxAppSecret' : ''))
    console.log('')
    console.log('取 AppSecret：https://mp.weixin.qq.com → 开发 → 开发管理 → 开发设置 → AppSecret（点「重置」才看得到，只显示一次）')
    console.log('填进 ' + FILE + ' 的 wxAppSecret 字段后，再运行本脚本。')
    process.exit(appid && secret ? 0 : 1)
  }

  const tokenRes = await getJson('https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=' +
    encodeURIComponent(appid) + '&secret=' + encodeURIComponent(secret))
  if (!tokenRes.access_token) {
    console.log('换 access_token 失败：' + (tokenRes.errmsg || JSON.stringify(tokenRes)))
    console.log('常见原因：AppSecret 不对 / 该 AppID 没开「订阅消息」能力')
    process.exit(1)
  }

  const list = await getJson('https://api.weixin.qq.com/wxaapi/newtmpl/gettemplate?access_token=' + tokenRes.access_token)
  const rows = (list && list.data) || []
  if (!rows.length) {
    console.log('账号里还没有订阅消息模板。')
    console.log('去 https://mp.weixin.qq.com → 功能 → 订阅消息 → 我的模板 → 选用模板，搜「用药提醒」并添加两条，然后重跑本脚本。')
    process.exit(1)
  }

  const parsed = rows.map(function (r) {
    const content = String(r.content || '')
    // 模板内容有两种写法：`{thing5}` 和 `{{thing5.DATA}}`（官方示例里常见后者）。
    // 只按前一种匹配会得出"关键词为空"，误判成"模板不能用"（2026-11-02 修）。
    const keys = []
    const re = /\{\{?\s*([a-z_]+?\d+)(?:\.DATA)?\s*\}?\}/g
    let m
    while ((m = re.exec(content))) if (keys.indexOf(m[1]) === -1) keys.push(m[1])
    return { id: r.priTmplId, title: r.title || '', content: content, keys: keys }
  })

  console.log('账号里的模板：')
  parsed.forEach(function (t, i) {
    const missing = NEED.filter(function (k) { return t.keys.indexOf(k) === -1 })
    console.log('  ' + (i + 1) + ') ' + t.id + '  ' + t.title)
    console.log('      关键词：' + (t.keys.join(', ') || '(无)') + (missing.length ? ('  缺：' + missing.join(',')) : '  ✅ 字段齐全'))
  })

  // 优先选五个字段齐全的作为「到点提醒」；漏服可以用同一套字段
  const full = parsed.filter(function (t) { return NEED.every(function (k) { return t.keys.indexOf(k) > -1 }) })
  if (!full.length) {
    console.log('')
    console.log('没有找到字段齐全（' + NEED.join('/') + '）的模板。')
    console.log('请换一个「用药提醒」类模板，或把上面某个模板的关键词发我，我改代码适配。')
    process.exit(1)
  }
  const due = full[0]
  const missed = parsed.filter(function (t) { return t.id !== due.id && t.keys.indexOf('thing5') > -1 })[0] || due

  console.log('')
  console.log('建议：dueRemind=' + due.id + '（' + due.title + '）')
  console.log('      missedDose=' + missed.id + '（' + missed.title + '）')

  if (apply) {
    s.subscribe = s.subscribe || {}
    s.subscribe.templates = s.subscribe.templates || {}
    s.subscribe.templates.dueRemind = due.id
    s.subscribe.templates.missedDose = missed.id
    fs.writeFileSync(FILE, JSON.stringify(s, null, 2) + '\n')
    console.log('')
    console.log('已写入 .secrets.json。下一步：node tools/push-secrets.js && tcb fn deploy api --force')
  } else {
    console.log('')
    console.log('（只看不改；确认后加 --apply 写入）')
  }
}

main().catch(function (e) {
  console.log('出错：' + String((e && e.message) || e))
  process.exit(1)
})
