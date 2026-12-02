// cloud/router.js —— 云托管服务的路由表（method + path → cloud handler）
//
// 为什么需要单独一份而不是复用 mock 的路由表：
// mock 的路由表存的是**函数引用**，指向 mock/index.js 里的同步实现；
// 上云要调到 cloud/handlers.js 的 async 实现，映射关系必须重挂一遍。
// 接口契约（method + path + 入参形状）两侧完全一致，由 cloud/handlers.test.js 兜底。
//
// 尚未迁移的接口（4 个 AI + 1 个 region + 1 个 ai/status）在这里**回落**到 mock 的
// handler：AI 接口上云要走 backend/ai.js 调真实模型，region 是纯静态配置数据，
// 它们都不涉及数据库，直接用 mock 实现即可（行为等价）。
'use strict'

const handlers = require('./handlers')
const mock = require('../mock/index')

// 精确路由
const ROUTES = {
  // elder
  'POST /api/elder': handlers.elderCreate,
  'GET /api/elder/list': handlers.elderList,
  // consent
  'POST /api/consent': handlers.consentAgree,
  'POST /api/consent/revoke': handlers.consentRevoke,
  'POST /api/consent/erase': handlers.consentErase,
  'GET /user/profile': handlers.userProfile,
  'POST /user/profile': handlers.userProfileUpdate,
  'POST /api/pair/create': handlers.pairCreate,
  'POST /api/pair/join': handlers.pairJoin,
  'GET /api/consent/policy': handlers.consentPolicy,
  'GET /api/consent/state': handlers.consentStateApi,
  // medicine
  'GET /api/medicine/list': handlers.medicineList,
  'POST /api/medicine': handlers.medicineCreate,
  // plan
  'GET /api/plan/today': handlers.planToday,
  'GET /api/plan/list': handlers.planList,
  'POST /api/plan': handlers.planCreate,
  // record
  'POST /api/record/confirm': handlers.recordConfirm,
  'GET /api/record/list': handlers.recordList,
  // notify
  'GET /api/notify/list': handlers.notifyList,
  'POST /api/notify/read': handlers.notifyRead,
  'POST /api/notify/handle': handlers.notifyHandle,
  'POST /api/notify/remind-me': handlers.notifyRemindMe,
  'GET /api/notify/quota': handlers.notifyQuota,
  'GET /api/notify/settings': handlers.notifySettingsGet,
  'PUT /api/notify/settings': handlers.notifySettingsPut,
  // 订阅消息（微信到点推送）：记录用户同意次数 + 查询订阅状态
  'GET /api/notify/subscribe': handlers.notifySubscribeState,
  'POST /api/notify/subscribe': handlers.notifySubscribe,
  // inventory
  'POST /api/inventory': handlers.inventoryCreate,
  'GET /api/inventory/list': handlers.inventoryList,
  'GET /api/inventory/low-stock': handlers.inventoryLowStock,
  // visit
  'GET /api/visit/list': handlers.visitList,
  'POST /api/visit': handlers.visitCreate,
  // audit / track / metrics
  'GET /api/audit': handlers.auditList,
  'POST /api/track': handlers.trackIngest,
  'GET /api/metrics/summary': handlers.metricsSummary,
  'GET /api/metrics/weekly': handlers.metricsWeekly,
  // ---- 回落 mock 的接口（不涉及云数据库）----
  'GET /api/region/list': mock.match('GET', '/api/region/list'),
  'GET /api/ai/status': mock.match('GET', '/api/ai/status'),
  'POST /api/photo/recognize': mock.match('POST', '/api/photo/recognize'),
  'POST /api/ask/text': mock.match('POST', '/api/ask/text'),
  'POST /api/ask/voice': mock.match('POST', '/api/ask/voice'),
  'POST /api/ai/organize': mock.match('POST', '/api/ai/organize'),
  // 登录兼容域：token 无状态、无云库依赖。
  // ⚠️ 登录不再回落 mock：身份必须由服务端定（openid / 设备密钥 / 匿名兜底），
  //    见 cloud/handlers.js 的 authLogin。mock 那份只服务本地 mock 形态。
  'POST /auth/login': handlers.authLogin,
  'POST /auth/logout': mock.match('POST', '/auth/logout'),
  // 注意：/user/profile 的实现在 handlers（写云库 `_profiles`），**不要**在这里回落 mock。
  // 曾经这里重复登记过一次：一旦合并顺序变化，线上就会变成"写内存 mock"——
  // 表现是改完资料冷启动就丢（2026-11-02 排查时确认过，此处只留 handlers 一份）。
}

// 动态路由（路径参数）
const DYNAMIC = [
  { method: 'GET', pattern: /^api\/elder\/([^/]+)$/, names: ['id'], path: '/api/elder/:id', handler: handlers.elderGet },
  { method: 'PUT', pattern: /^api\/elder\/([^/]+)$/, names: ['id'], path: '/api/elder/:id', handler: handlers.elderUpdate },
  { method: 'DELETE', pattern: /^api\/elder\/([^/]+)$/, names: ['id'], path: '/api/elder/:id', handler: handlers.elderRemove },
  { method: 'GET', pattern: /^api\/consent\/([^/]+)$/, names: ['elderId'], path: '/api/consent/:elderId', handler: handlers.consentList },
  { method: 'PUT', pattern: /^api\/medicine\/([^/]+)$/, names: ['id'], path: '/api/medicine/:id', handler: handlers.medicineUpdate },
  { method: 'DELETE', pattern: /^api\/medicine\/([^/]+)$/, names: ['id'], path: '/api/medicine/:id', handler: handlers.medicineRemove },
  { method: 'PUT', pattern: /^api\/plan\/([^/]+)$/, names: ['id'], path: '/api/plan/:id', handler: handlers.planUpdate },
  { method: 'PUT', pattern: /^api\/inventory\/([^/]+)$/, names: ['id'], path: '/api/inventory/:id', handler: handlers.inventoryUpdate },
  { method: 'DELETE', pattern: /^api\/inventory\/([^/]+)$/, names: ['id'], path: '/api/inventory/:id', handler: handlers.inventoryRemove },
  { method: 'PUT', pattern: /^api\/visit\/([^/]+)$/, names: ['id'], path: '/api/visit/:id', handler: handlers.visitUpdate },
  { method: 'DELETE', pattern: /^api\/visit\/([^/]+)$/, names: ['id'], path: '/api/visit/:id', handler: handlers.visitRemove }
]

function normalize(url) {
  return String(url || '')
    .split('?')[0]
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

// 与 mock.match 同形状：返回 (data) => result | Promise，找不到返回 null
function match(method, url) {
  const verb = String(method || 'GET').toUpperCase()
  const key = verb + ' /' + normalize(url)
  if (ROUTES[key]) return ROUTES[key]

  const norm = normalize(url)
  for (let i = 0; i < DYNAMIC.length; i++) {
    const route = DYNAMIC[i]
    if (route.method !== verb) continue
    const m = norm.match(route.pattern)
    if (!m) continue
    const params = {}
    route.names.forEach(function (name, idx) {
      let value = m[idx + 1]
      try { value = decodeURIComponent(value) } catch (err) { /* 保留原值 */ }
      params[name] = value
    })
    return function (data) {
      return route.handler(data || {}, params)
    }
  }
  return null
}

// 供自检：路由清单（与 mock.listRoutes() 对比可发现「迁移漏了哪个接口」）
function listRoutes() {
  const list = Object.keys(ROUTES)
  DYNAMIC.forEach(function (r) { list.push(r.method + ' ' + r.path) })
  return list.sort()
}

module.exports = {
  ROUTES: ROUTES,
  DYNAMIC: DYNAMIC,
  match: match,
  listRoutes: listRoutes,
  normalize: normalize
}
