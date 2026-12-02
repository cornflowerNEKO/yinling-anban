// ============================================================
// tools/metrics-recompute.js —— 四指标独立复算（F-F05 第 3 条验收的取证脚本）
//
// F-F05 验收原文：「数据在服务端可按周导出并复算，人工复算结果与报表一致（抽查 1 周数据）」。
// 本脚本就是那个「人工复算」的可执行版本：
//   1) 取服务端的周导出（GET /api/metrics/weekly）——得到事件明细与通知总条数；
//   2) 用**另一套实现**（照着策划书 14.5 的口径文字重写一遍，不复用 mock 里的任何函数）
//      从原始明细重算四个指标；
//   3) 与服务端报表逐项比对分子 / 分母 / 数值，不一致即失败。
//
// 为什么必须另写一套：如果复算调用的是被测代码自己的函数，那只是把同一个 bug 算了两遍。
// 两套实现相互独立，同时算错同一处的概率远低于一套自己算错。
//
// 用法：node tools/metrics-recompute.js   （退出码 0 = 一致）
//      npm run metrics:verify
// ============================================================
'use strict'

const store = {}
const calls = []

global.wx = {
  getStorageSync(key) {
    return key in store ? store[key] : ''
  },
  setStorageSync(key, value) {
    store[key] = value
  },
  removeStorageSync(key) {
    delete store[key]
  },
  getStorageInfoSync() {
    return { keys: Object.keys(store) }
  },
  showLoading() {},
  hideLoading() {},
  showToast(opt) {
    calls.push({ api: 'showToast', title: (opt && opt.title) || '' })
  },
  showModal() {},
  request() {
    throw new Error('metrics-recompute: 用例不应走到真实 wx.request')
  }
}

global.getApp = function () {
  return null
}

const api = require('../api/index')
const config = require('../config/index')
// 工具链固定走 mock 分支：不依赖本地后端是否启动
config.mock = true
// 归属鉴权同样钉成「本地 mock 形态」（关），理由见 tools/smoke-test.js 同位置的长注释：
// 本文件在 require config 前装了 global.wx → ENV 被判成 'prod' → ENFORCE 自动打开，
// 而它直接调 mock handler（不带 token）→ 会被「报表只对管理员开放」的闸门挡住（假失败）。
// 报表闸门本身由 cloud/handlers.test.js 的 S18 覆盖。
config.AUTHZ.ENFORCE = false
const util = require('../utils/util')

let pass = 0
const failures = []

function ok(name, cond, extra) {
  if (cond) {
    pass += 1
    return
  }
  failures.push(name + (extra === undefined ? '' : '  →  ' + JSON.stringify(extra)))
}

// ---------- 独立实现：照策划书 14.5 的口径文字重写 ----------
// 口径原文（config.TRACK.METRICS 里逐字保留，本文件不引用它的计算结果）：
//   建档完成率   = 完成数 / 进入数（同一微信账号去重）
//   老人激活率   = 激活家庭数 / 建档家庭数
//   次周确认率   = 有确认动作的天数 / 7
//   子女通知有效率 = 有用条数 / 总条数

function dayOf(ts) {
  return util.formatTime(Number(ts) || 0, 'YYYY-MM-DD')
}

function unique(list) {
  const seen = {}
  const out = []
  list.forEach(function (item) {
    const key = String(item)
    if (seen[key]) return
    seen[key] = true
    out.push(key)
  })
  return out
}

function recompute(payload) {
  const from = payload.from
  const to = payload.to
  const events = (payload.events || []).filter(function (e) {
    const day = dayOf(e.at)
    return day >= from && day <= to
  })
  const pick = function (name) {
    return events.filter(function (e) {
      return e.event === name
    })
  }
  const accs = function (name) {
    return unique(pick(name).map(function (e) {
      return e.acc
    })).length
  }

  const enters = accs('app_enter')
  const archives = accs('archive_complete')
  const activations = accs('activate')
  const confirmDays = unique(pick('dose_confirm').map(function (e) {
    return dayOf(e.at)
  })).length
  const useful = pick('notice_handled').filter(function (e) {
    return e.handled === 'useful'
  }).length
  const noticeTotal = Number(payload.noticeTotal) || 0

  const ratio = function (numerator, denominator) {
    if (!denominator) return null
    return Math.round((numerator / denominator) * 10000) / 10000
  }

  return {
    archiveRate: { numerator: archives, denominator: enters, value: ratio(archives, enters) },
    activateRate: { numerator: activations, denominator: archives, value: ratio(activations, archives) },
    confirmRate: { numerator: confirmDays, denominator: 7, value: ratio(confirmDays, 7) },
    noticeUsefulRate: { numerator: useful, denominator: noticeTotal, value: ratio(useful, noticeTotal) }
  }
}

async function run() {
  // ---------- 1. 造一批已知事件（覆盖四个指标 + 老人端键盘计数） ----------
  const input = [
    { event: 'app_enter', at: Date.now(), acc: 'acc-a', via: 'launch' },
    { event: 'app_enter', at: Date.now(), acc: 'acc-a', via: 'launch' }, // 同账号去重：分母仍算 1
    { event: 'app_enter', at: Date.now(), acc: 'acc-b', via: 'launch' },
    { event: 'archive_complete', at: Date.now(), acc: 'acc-a', steps: 3 },
    { event: 'activate', at: Date.now(), acc: 'acc-a', via: 'subscribe' },
    { event: 'dose_confirm', at: Date.now(), acc: 'acc-a', action: 'taken' },
    { event: 'dose_confirm', at: Date.now(), acc: 'acc-a', action: 'snooze' }, // 同一天：只算 1 天
    { event: 'kb_input', at: Date.now(), acc: 'acc-a', page: 'family/bind' }
  ]
  const ing = await api.track.ingest({ events: input })
  ok('R1 上报全部接收（去重与过滤都在复算层，不在接收层）', ing.accepted === input.length, ing)

  // ---------- 2. 取周导出 ----------
  const weekly = await api.metrics.weekly()
  ok('R2 周导出带事件明细（供独立复算）', Array.isArray(weekly.events) && weekly.events.length >= input.length, weekly.events && weekly.events.length)
  ok('R3 周导出带通知总条数（有效率分母的原始计数）', typeof weekly.noticeTotal === 'number', weekly.noticeTotal)

  // ---------- 3. 独立复算并逐项比对 ----------
  const mine = recompute(weekly)
  const server = {}
  ;(weekly.items || []).forEach(function (item) {
    server[item.key] = item
  })

  Object.keys(mine).forEach(function (key) {
    const a = mine[key]
    const b = server[key] || {}
    ok('R4 复算一致 · ' + key + ' 分子', a.numerator === b.numerator, { mine: a.numerator, server: b.numerator })
    ok('R4 复算一致 · ' + key + ' 分母', a.denominator === b.denominator, { mine: a.denominator, server: b.denominator })
    ok('R4 复算一致 · ' + key + ' 数值', a.value === b.value, { mine: a.value, server: b.value })
  })

  // ---------- 4. 口径字符串与服务端返回逐字一致（口径不许改写） ----------
  const METRICS = config.TRACK.METRICS
  ok('R5 四个指标口径齐全', METRICS.length === 4, METRICS.length)
  METRICS.forEach(function (def) {
    const item = server[def.key]
    ok('R5 报表回带逐字口径 · ' + def.name,
      !!item && item.define === def.define && item.formula === def.formula && item.name === def.name,
      item && { define: item.define, formula: item.formula })
  })

  // ---------- 5. 键盘输入计数：只计次数、不带内容 ----------
  const kb = weekly.kbInput || {}
  ok('R6 键盘输入按页面计数', kb.count >= 1 && !!kb.byPage && kb.byPage['family/bind'] >= 1, kb)
  const kbEvents = (weekly.events || []).filter(function (e) {
    return e.event === 'kb_input'
  })
  const kbKeys = {}
  kbEvents.forEach(function (e) {
    Object.keys(e).forEach(function (k) {
      kbKeys[k] = true
    })
  })
  ok('R6 键盘事件字段只有 事件/时间/账号/页面（不存在承载输入内容的字段）',
    Object.keys(kbKeys).sort().join(',') === 'acc,at,event,page', Object.keys(kbKeys).sort())

  // ---------- 汇总 ----------
  const total = pass + failures.length
  console.log('metrics: ' + pass + '/' + total + ' 项复算校验通过')
  if (failures.length) {
    console.log('\n失败明细：')
    failures.forEach(function (item) {
      console.log('  ✗ ' + item)
    })
    process.exitCode = 1
    return
  }
  console.log('metrics: 服务端报表与独立复算完全一致')
}

run().catch(function (err) {
  console.log('metrics: 未捕获异常 → ' + (err && err.stack ? err.stack : err))
  process.exitCode = 1
})
