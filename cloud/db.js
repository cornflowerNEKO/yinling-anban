// cloud/db.js —— 数据层入口（本地内存桩 / 云端 @cloudbase/node-sdk 二选一）
//
// 迁移后的 handler 一律从这里拿 db 对象，不直接 require 真实 SDK 或内存桩：
//   · 本地（未设 TCB_ENV）→ 内存桩 cloud/mem-db.js，无需云环境即可跑通 POC
//   · 云端（云托管注入了 TCB_ENV）→ @cloudbase/node-sdk 连真实云数据库
//
// 这样 handler 只面对同一种 API 形状（db.collection().where().get() 等），
// 上线时零改动，只是初始化路径不同。
'use strict'

// 云托管/云函数运行时会注入环境标识，但**不同部署形态的变量名不一样**，
// 所以按优先级挨个探测，而不是只认 TCB_ENV 一个：
//   · TCB_ENV / CLOUDBASE_ENV_ID：控制台配了环境变量时最直接
//   · SCF_NAMESPACE：云函数运行时的命名空间（云函数形态下就是环境 ID）
//   · TENCENTCLOUD_RUNENV：云托管容器自带的运行环境标识（未配变量时兜底）
//   · CLOUD_DB=1：本地手工开，用于「本地连真实云库」联调
function detectEnvId() {
  if (typeof process === 'undefined' || !process.env) return ''
  return process.env.TCB_ENV
    || process.env.CLOUDBASE_ENV_ID
    || process.env.SCF_NAMESPACE
    || process.env.TCB_CONTEXT_ENV
    || ''
}

const ENV_ID = detectEnvId()
const isCloud = !!ENV_ID
  || !!(typeof process !== 'undefined' && process.env && process.env.TENCENTCLOUD_RUNENV)
  || !!(typeof process !== 'undefined' && process.env && process.env.CLOUD_DB === '1')

let db

if (isCloud) {
  // 云端：真实云数据库。@cloudbase/node-sdk 由云托管在云端安装（见 cloud/package.json）。
  const cloudbase = require('@cloudbase/node-sdk')
  const app = cloudbase.init({
    // 环境 ID 拿不到时不传，交给 SDK 在当前容器环境里自动推断
    env: ENV_ID || undefined
  })
  const raw = app.database()

  // ==========================================================================
  // ⚠️ 内存桩 ≠ 真实 SDK：这里把契约差异集中适配掉
  //
  // 背景（2026-10-10 线上实测，逐条复现）：handler 是按**内存桩的契约**写的，
  // 而桩是本地测试的唯一数据源 → 219 条断言全绿，线上却全盘失效：
  //
  //   1) 全量读：桩有 `collection().list()`，真实 SDK 没有
  //      → 线上报 `db.collection(...).list is not a function`
  //   2) 写入签名：桩收 `{data:x}`（客户端风格）也收 `x`；
  //      真实 SDK 只收**文档本身**（types/db.d.ts: add(data) / update(data) / set(data)）
  //      → 传 `{data:x}` 会把整个对象原样塞进 `data` 字段，文档形状全错
  //   3) 文档主键：桩用业务 id 当 `_id`；真实 SDK 的 `add()` **不接受**调用方指定 `_id`
  //      （报 `不能更新_id的值`），一律生成随机 `_id`
  //      → 于是 `doc(业务id)` 读/改/删全部打空（**静默失败，不报错**）
  //   4) `doc().get()`：桩返回**对象**；真实 SDK 返回**数组**（IGetRes.data: any[]）
  //
  // 修法：不改 30+ 处 handler 调用点，在数据层做单向适配，让真实 SDK 表现出「桩的契约」。
  // 差异只可能出现在这一层，收敛在此文件。
  //
  // ⚠️ 遗留债务：
  //   · 更彻底的做法是让**桩 faithful 地模仿真实 SDK**（含随机 _id、数组返回），
  //     并改写全部调用点 —— 那样本地测试才能真正覆盖线上契约。本次为尽快恢复可用，
  //     先取适配层方案。
  //   · 第 3 条的代价：`doc(业务id)` 需先解析真实 `_id`，新建文档要多一次查询
  //     （导入的老数据与单例文档 `_id === 业务id`，命中第一条路径，不额外开销）。
  // ==========================================================================

  // 识别「客户端风格的 {data: x} 包装」：只有 data 一个键，且值是对象。
  // 本项目的业务文档都不含单键 `data` 字段，故不会误判。
  function isWrapped(arg) {
    return !!arg && typeof arg === 'object' && !Array.isArray(arg) &&
      Object.keys(arg).length === 1 &&
      Object.prototype.hasOwnProperty.call(arg, 'data') &&
      arg.data !== null && typeof arg.data === 'object' && !Array.isArray(arg.data)
  }
  function unwrap(arg) {
    return isWrapped(arg) ? arg.data : arg
  }

  const LIST_LIMIT = 1000

  function rowsOf(res) {
    const rows = res && res.data
    if (Array.isArray(rows)) return rows
    return rows ? [rows] : []
  }

  // 桩会剥掉 `_id` 再交给 handler（cloud/mem-db.js 的 stripId），真实 SDK 不会。
  // 必须对齐：handler 有「读出来整体改完再写回」的写法，若读时带上 `_id`，
  // 写回就会把 `_id` 一起更新 → SDK 直接拒绝：`不能更新_id的值`（实测）。
  function stripId(doc) {
    if (!doc || typeof doc !== 'object') return doc
    const out = Object.assign({}, doc)
    delete out._id
    return out
  }
  function stripIds(rows) {
    return (Array.isArray(rows) ? rows : []).map(stripId)
  }
  function withoutId(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data
    if (data._id === undefined) return data
    const out = Object.assign({}, data)
    delete out._id
    return out
  }

  // 真实 SDK 拒绝「空文档」写入：`update document must have at least one element`（实测）。
  // 桩不报错。触发场景是真实存在的——例如删除最后一位老人后 settings 只剩空对象，
  // handler 会老实地 set({})。这里对齐桩的语义：update 不动，set 视为「清空该文档」。
  function isEmptyDoc(data) {
    return !!data && typeof data === 'object' && !Array.isArray(data) &&
      Object.keys(data).length === 0
  }

  // ==========================================================================
  // 「集合不存在」的自愈（2026-10-12 线上实测新增）
  //
  // 现象：本环境会把**被清空过的集合**回收掉 —— CLI 的 count 仍显示「存在，0 条」，
  // 但服务端 SDK 的读/写会直接报 `[ResourceNotFound] Db or Table not exist: <集合名>`。
  // 实测踩到两次：
  //   · `planVersions` 0 条时 → GET /api/plan/list 全线失败（已在 handlers 里容错）
  //   · `erasureReceipts` 0 条时 → 一键删除写完回执前报错（数据已删、却给用户报错）
  //
  // 对策：写入/定点操作撞上它时，先 `createCollection` 再重试一次；读取撞上它按「空」处理。
  // 只在真报「不存在」时自愈，其它错误照旧抛出（不掩盖真实故障）。
  // ==========================================================================
  function isMissingCollectionErr(err) {
    const msg = String((err && (err.message || err.code)) || '') + ' ' + String((err && err.code) || '')
    return /not exist|不存在|ResourceNotFound|COLLECTION_NOT_EXIST/i.test(msg)
  }

  function ensureCollection(name) {
    if (!raw || typeof raw.createCollection !== 'function') return Promise.resolve()
    // 已存在等情况统一忽略：本次的目标只是「让下一次重试能成功」
    return Promise.resolve(raw.createCollection(name)).catch(function () {})
  }

  function withCollectionHealing(name, run) {
    return Promise.resolve().then(run).catch(function (err) {
      if (!isMissingCollectionErr(err)) throw err
      return ensureCollection(name).then(run)
    })
  }

  // 业务 id → 真实 `_id`
  //   ① 先按 `_id` 直查：导入的老数据、以及单例文档（policy/quota/settings/_meta）都是
  //      `_id === 业务id`，这一步就命中，零额外开销。
  //   ② 未命中说明是运行时新建的（`_id` 由库生成），改按业务 `id` 字段回落查一次。
  // 集合不存在按「没命中」处理（否则定点读/写/删全会失败，见上面的自愈说明）。
  function resolveId(collName, id) {
    return rawCollection(collName).doc(id).get().catch(function (err) {
      if (isMissingCollectionErr(err)) return { data: [] }
      throw err
    }).then(function (res) {
      if (rowsOf(res).length) return id
      // ③ 业务 id 的数字/字符串两种写法都要试（2026-11-04）：真实云库的 where 是严格比较，
      //    历史数据里 medicineId 存成数字、药品 id 是字符串时，只查一种写法就"查无此药"，
      //    界面会把这味药说成「药品已删除」。不扫描全表，只多查一次反向写法。
      const alt = typeof id === 'number' ? String(id) : (typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : null)
      const tryWhere = function (v) {
        return rawCollection(collName).where({ id: v }).limit(1).get().catch(function (err) {
          if (isMissingCollectionErr(err)) return { data: [] }
          throw err
        })
      }
      return tryWhere(id).then(function (res2) {
        if (rowsOf(res2).length) return rowsOf(res2)[0]._id
        if (alt === null) return null
        return tryWhere(alt).then(function (res3) {
          const rows = rowsOf(res3)
          return rows.length ? rows[0]._id : null
        })
      })
    })
  }

  // 查询对象：让 get() 返回剥掉 _id 的文档，并让链式方法继续返回「已适配」的查询对象
  function adaptQuery(q) {
    const rawGet = q.get.bind(q)
    q.get = function () {
      return rawGet().then(function (res) {
        return Object.assign({}, res || {}, { data: stripIds(rowsOf(res)) })
      })
    }
    ;['limit', 'skip', 'orderBy', 'field'].forEach(function (m) {
      if (typeof q[m] !== 'function') return
      const raw = q[m].bind(q)
      q[m] = function () { return adaptQuery(raw.apply(null, arguments)) }
    })
    return q
  }

  db = raw
  const rawCollection = raw.collection.bind(raw)

  // 文档引用：把「业务 id」翻译成真实 `_id`，并纠正 get() 返回形状、解包与净化写入入参
  function adaptDocRef(collName, id) {
    return {
      get: function () {
        return resolveId(collName, id).then(function (realId) {
          if (!realId) return { data: null }
          return rawCollection(collName).doc(realId).get().then(function (res) {
            const rows = rowsOf(res)
            return Object.assign({}, res || {}, { data: rows.length ? stripId(rows[0]) : null })
          })
        })
      },
      update: function (arg) {
        const data = withoutId(unwrap(arg))
        // 空补丁：与桩一致地「什么都不改」，且不触发 SDK 的空文档报错
        if (isEmptyDoc(data)) return Promise.resolve({ updated: 0 })
        return withCollectionHealing(collName, function () {
          return resolveId(collName, id).then(function (realId) {
            // 与桩一致：目标不存在时静默不改（桩返回 updated:0）
            if (!realId) return { updated: 0 }
            return rawCollection(collName).doc(realId).update(data)
          })
        })
      },
      set: function (arg) {
        const data = withoutId(unwrap(arg))
        return withCollectionHealing(collName, function () {
          return resolveId(collName, id).then(function (realId) {
            // 空文档：SDK 无法存空文档，退化为「删除该文档」——
            // 对调用方语义等价（读回来都是空），且不抛错。
            if (isEmptyDoc(data)) {
              if (!realId) return { updated: 0 }
              return rawCollection(collName).doc(realId).remove()
            }
            if (realId) return rawCollection(collName).doc(realId).set(data)
            // 不存在则创建。SDK 不接受指定 `_id`，故补一个 `id` 字段，
            // 保证日后仍能按业务 id 找回这条文档（resolveId 的第 ② 条路径）。
            return rawCollection(collName).add(Object.assign({ id: id }, data))
          })
        })
      },
      remove: function () {
        return withCollectionHealing(collName, function () {
          return resolveId(collName, id).then(function (realId) {
            if (!realId) return { deleted: 0 }
            return rawCollection(collName).doc(realId).remove()
          })
        })
      }
    }
  }

  db.collection = function (name) {
    const coll = rawCollection(name)

    const rawWhere = coll.where.bind(coll)
    coll.where = function (cond) { return adaptQuery(rawWhere(cond)) }

    coll.doc = function (id) { return adaptDocRef(name, id) }

    const rawAdd = coll.add.bind(coll)
    coll.add = function (arg) {
      // 只解包并去掉 `_id`；`_id` 交给数据库生成（SDK 不允许调用方指定）
      return withCollectionHealing(name, function () {
        return rawAdd(withoutId(unwrap(arg)))
      })
    }

    coll.list = function () {
      // 显式抬到上限：真实 SDK 默认只返回 100 条，tracks/audits 会超过而不报错地丢数据
      const q = rawCollection(name).limit(LIST_LIMIT)
      return q.get().then(function (res) {
        return Object.assign({}, res || {}, { data: stripIds(rowsOf(res)) })
      })
    }
    return coll
  }
} else {
  db = require('./mem-db')
}

module.exports = db
