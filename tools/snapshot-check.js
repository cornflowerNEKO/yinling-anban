// tools/snapshot-check.js —— 首页首屏快照的边界回归（独立脚本，不并入 page-smoke）
//
// 为什么要单独一个：快照是"把旧数据先画出来"的机制，一旦边界写错，
// 用户就会看到昨天的用药进度、或者别人家的档案 —— 这类错比"白屏一下"严重得多。
// 这里把四种作废条件逐条钉住：无身份 / 换账号 / 跨天 / 超时，外加"快照不许带凭据"。
//
// 运行：node tools/snapshot-check.js
const path = require('path')
const ROOT = path.join(__dirname, '..')
const store = {}
global.wx = {
  getStorageSync: (k) => (k in store ? store[k] : ''),
  setStorageSync: (k, v) => { store[k] = v },
  removeStorageSync: (k) => { delete store[k] },
  getStorageInfoSync: () => ({ keys: Object.keys(store) }),
  getWindowInfo: () => ({ statusBarHeight: 20 }),
  getDeviceInfo: () => ({}),
  getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32 }),
  request() {}
}
let captured = null
global.Page = (cfg) => { captured = cfg }
global.getApp = () => ({ globalData: {} })

const storage = require(path.join(ROOT, 'utils/storage'))
const util = require(path.join(ROOT, 'utils/util'))

// 造一个页面实例
require(path.join(ROOT, 'pages/index/index.js'))
const page = Object.assign({}, captured)
page.data = JSON.parse(JSON.stringify(captured.data))
page.setData = function (patch) {
  Object.keys(patch).forEach((k) => {
    if (k.indexOf('.') > -1) return
    page.data[k] = patch[k]
  })
}

let pass = 0
let fail = 0
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log('  OK  ' + name) } else { fail += 1; console.log('  BAD ' + name + (extra ? ' → ' + extra : '')) }
}

const today = util.formatTime(new Date(), 'YYYY-MM-DD')
const yesterday = util.formatTime(new Date(Date.now() - 86400000), 'YYYY-MM-DD')

// 1) 没有快照
check('无快照时返回 false', page.restoreSnapshot() === false)

// 2) 未登录（没有 userInfo）→ 不认快照
storage.set('homeSnapshot', { uid: 'u1', day: today, at: Date.now(), data: { elders: [{ id: 'e1' }] } })
check('没有账号身份时不恢复', page.restoreSnapshot() === false)

// 3) 换账号 → 丢弃
storage.set('userInfo', { id: 'u2' })
storage.set('homeSnapshot', { uid: 'u1', day: today, at: Date.now(), data: { elders: [{ id: 'e1' }] } })
check('换账号不恢复', page.restoreSnapshot() === false)
check('换账号时把旧快照删掉', storage.get('homeSnapshot', null) === null)

// 4) 跨天 → 丢弃
storage.set('userInfo', { id: 'u1' })
storage.set('homeSnapshot', { uid: 'u1', day: yesterday, at: Date.now(), data: { elders: [{ id: 'e1' }] } })
check('跨天不恢复（昨天的今日用药不能拿来充今天）', page.restoreSnapshot() === false)

// 5) 过期 → 丢弃
storage.set('homeSnapshot', { uid: 'u1', day: today, at: Date.now() - 7 * 3600 * 1000, data: { elders: [{ id: 'e1' }] } })
check('超过 6 小时不恢复', page.restoreSnapshot() === false)

// 6) 正常恢复 + 问候语重算
storage.set('token', 'test-token-u1')
storage.set('userInfo', { id: 'u1', nickName: '示例用户' })
const uid = page.snapshotUid()
storage.set('homeSnapshot', {
  uid: uid,
  day: today,
  at: Date.now(),
  data: { elders: [{ id: 'e1' }], currentElderName: '妈妈', greeting: '早上好，示例用户', takenCount: 4 }
})
const ok6 = page.restoreSnapshot()
check('同日同账号恢复为 true', ok6 === true)
check('恢复后 elders 上屏', page.data.elders.length === 1)
check('恢复后 loading 关掉（不闪骨架）', page.data.loading === false)
check('问候语按当前钟点重算，不用快照里的旧问候', page.data.greeting !== '早上好，示例用户' || new Date().getHours() < 11, page.data.greeting)

// 7) saveSnapshot 只存白名单字段、不带 token
const page2 = { snapshotUid: page.snapshotUid }
page.saveSnapshot({
  elders: [{ id: 'e1' }],
  today: { date: today },
  ringText: '4/6',
  token: 'SECRET-TOKEN',
  phone: '13800000000'
})
const snap = storage.get('homeSnapshot', null)
check('快照写入成功', !!snap && snap.day === today)
check('快照不含 token', JSON.stringify(snap).indexOf('SECRET-TOKEN') === -1)
check('快照不含手机号', JSON.stringify(snap).indexOf('13800000000') === -1)
check('快照保留了展示字段', snap.data.ringText === '4/6')

// 8) 没有档案时不写快照
storage.remove('homeSnapshot')
page.saveSnapshot({ elders: [], today: { date: today } })
check('空档案不写快照', storage.get('homeSnapshot', null) === null)

console.log('\nsnapshot-check: ' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
