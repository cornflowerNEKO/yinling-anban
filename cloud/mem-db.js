// cloud/mem-db.js —— 云数据库 API 的「内存实现」（本地 POC 测试用）
//
// 为什么需要它：方案 B 把 58 个 handler 从「同步内存数组」改成「async + 云数据库」。
// 本地没有云环境时无法调真实 @cloudbase/node-sdk，于是用一个内存桩实现云数据库 API 的
// 子集（collection().where().get / doc().get / add / update / remove），
// 让迁移后的 async handler 在本地就能跑通、验证逻辑正确，再上线接真实 SDK。
//
// 只实现 POC 需要的子集，逐批迁移时按需补。数据来自 mock/data.js 的种子。
const seed = require('../mock/data')
const u = require('../mock/utils')

const store = Object.create(null)   // collectionName -> { [id]: doc }
const meta = Object.create(null)    // 标量元数据（seq 等）

function clone(x) {
  return JSON.parse(JSON.stringify(x))
}

// 剥离 _id：_id 是云数据库文档的固有字段，业务数据只用 id 字段，
// 不该把 _id 泄露给 handler/前端。内存桩返回前统一剥掉，与真实云保持一致。
function stripId(doc) {
  if (!doc || typeof doc !== 'object') return doc
  const out = clone(doc)
  delete out._id
  return out
}

function ensure(name) {
  if (!store[name]) store[name] = Object.create(null)
  return store[name]
}

// 种子 → 集合：数组集合按业务 id 存；标量/单例对象放到 _meta 集合。
function init() {
  Object.keys(seed).forEach(function (key) {
    const val = seed[key]
    if (Array.isArray(val)) {
      const coll = ensure(key)
      val.forEach(function (doc) {
        if (doc && doc.id) coll[doc.id] = Object.assign({ _id: doc.id }, clone(doc))
      })
    } else if (key === 'seq') {
      meta.seq = Number(val) || 0
    } else if (val && typeof val === 'object') {
      const coll = ensure(key)
      coll['_singleton'] = Object.assign({ _id: '_singleton' }, clone(val))
    } else {
      // 标量字段（erasedAt 等）：存到 _meta 集合的 _singleton 文档
      const m = ensure('_meta')
      m['_singleton'] = m['_singleton'] || { _id: '_singleton' }
      m['_singleton'][key] = val
    }
  })
}

init()

// 模拟 db.collection(name) 的链式 API 子集
function collection(name) {
  const coll = ensure(name)
  return {
    where(cond) {
      const condObj = cond || {}
      return {
        async get() {
          const rows = Object.keys(coll).filter(function (id) {
            const doc = coll[id]
            return Object.keys(condObj).every(function (k) {
              return doc[k] === condObj[k]
            })
          }).map(function (id) { return stripId(coll[id]) })
          return { data: rows }
        },
        async remove() {
          // 仅 POC：按条件删除（后续迁移到需要时再补细粒度）
          const ids = Object.keys(coll).filter(function (id) {
            const doc = coll[id]
            return Object.keys(condObj).every(function (k) { return doc[k] === condObj[k] })
          })
          ids.forEach(function (id) { delete coll[id] })
          return { deleted: ids.length }
        },
        // 按条件更新（2026-10-26 补）：handler 用它做**乐观锁**——
        // 带上"读到的旧值"当条件，命中才写，命中不了说明被别人改过（返回 updated:0）。
        // 语义与 doc().update 一致：既接受 { data: {...} }，也接受直接给字段。
        async update(patch) {
          const data = (patch && patch.data) || patch || {}
          const ids = Object.keys(coll).filter(function (id) {
            const doc = coll[id]
            return Object.keys(condObj).every(function (k) { return doc[k] === condObj[k] })
          })
          ids.forEach(function (id) { Object.assign(coll[id], data) })
          return { updated: ids.length }
        }
      }
    },
    doc(id) {
      return {
        async get() {
          const doc = coll[id]
          return { data: doc ? stripId(doc) : null }
        },
        async update(patch) {
          const data = (patch && patch.data) || patch || {}
          if (coll[id]) Object.assign(coll[id], data)
          return { updated: coll[id] ? 1 : 0 }
        },
        async set(patch) {
          const data = (patch && patch.data) || patch || {}
          coll[id] = Object.assign({ _id: id }, data)
          return { updated: 1 }
        },
        async remove() {
          const had = !!coll[id]
          delete coll[id]
          return { deleted: had ? 1 : 0 }
        }
      }
    },
    async add(payload) {
      const data = (payload && payload.data) || payload || {}
      const id = data.id || data._id || ('gen-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6))
      coll[id] = Object.assign({ _id: id }, clone(data))
      return { _id: id }
    },
    // 一次性读全集合（迁移时先保底，性能问题后续用 where 替代）
    async list() {
      return { data: Object.keys(coll).map(function (id) { return stripId(coll[id]) }) }
    }
  }
}

module.exports = {
  collection: collection,
  // 暴露给 POC 测试：读当前内存库做断言
  _store: store,
  _meta: meta,
  _reset: function () {
    Object.keys(store).forEach(function (k) { delete store[k] })
    init()
  }
}
