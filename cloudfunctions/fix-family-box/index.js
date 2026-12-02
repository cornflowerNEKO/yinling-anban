// cloudfunctions/fix-family-box —— 一次性数据整理（2026-11-03）
//
// 只做三件事，全部可重复执行（幂等）：
//   ① 修归属：药没有 ownerId 的，用 elderId / 计划所属档案反推补上；
//   ② 清无主：既没有 ownerId、也没有 elderId、且没有任何计划的药 —— 谁都看不见也删不掉，
//      连它的库存与派生通知一起删掉；
//   ③ 收敛库存：同一家庭同一种药只留一条，并改用幂等 id（inv-<hash>），
//      删掉的多余条目所派生的「库存不足/已过期」通知一并清理。
//
// 安全：没有 HTTP 触发入口，只能通过云 API 调用；且必须显式传 confirm。
// 默认 **dry-run**（只统计不写库），传 apply:true 才真正执行。
'use strict'

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const CONFIRM = 'FIX_BOX_2026_11_03'
const PAGE = 100

async function listAll(name) {
  const out = []
  for (let i = 0; i < 50; i += 1) {
    const res = await db.collection(name).skip(out.length).limit(PAGE).get().catch(function (err) {
      if (String(err && err.message).indexOf('collection') > -1) return { data: [] }
      throw err
    })
    const rows = (res && res.data) || []
    out.push.apply(out, rows)
    if (rows.length < PAGE) break
  }
  return out
}

function inventoryDocId(ownerId, medicineId) {
  const raw = String(ownerId || '') + '|' + String(medicineId || '')
  let h = 5381
  for (let i = 0; i < raw.length; i += 1) h = ((h * 33) ^ raw.charCodeAt(i)) >>> 0
  return 'inv-' + h.toString(36)
}

function docIdOf(row) {
  return String((row && (row._id || row.id)) || '')
}

exports.main = async function (event) {
  event = event || {}
  if (event.confirm !== CONFIRM) {
    return { ok: false, error: 'need confirm: ' + CONFIRM }
  }
  const dryRun = event.apply !== true

  // 只读巡检：把"谁家的药、归属是否对得上"摊开，用于排查"加了药却看不到"（2026-11-03）
  if (event.inspect === true) {
    const [es, ms, ps] = await Promise.all([listAll('elders'), listAll('medicines'), listAll('plans')])
    return {
      ok: true,
      inspect: {
        elders: es.map(function (e) {
          return { id: e.id, name: e.name || '', ownerId: String(e.ownerId || ''), members: (e.members || []).map(String) }
        }),
        medicines: ms.map(function (m) {
          const n = ps.filter(function (p) { return p && p.medicineId === m.id }).length
          return {
            id: m.id, name: m.name || '', ownerId: String(m.ownerId || ''),
            elderId: String(m.elderId || ''), elderIds: (m.elderIds || []).map(String),
            plans: n, createdAt: m.createdAt || 0
          }
        }),
        counts: { elders: es.length, medicines: ms.length, plans: ps.length }
      }
    }
  }

  const [elders, medicines, plans, inventories, notifies] = await Promise.all([
    listAll('elders'), listAll('medicines'), listAll('plans'), listAll('inventories'), listAll('notifies')
  ])

  const ownerOfElder = {}
  elders.forEach(function (e) { if (e && e.id) ownerOfElder[e.id] = String(e.ownerId || '') })
  const plansOfMed = {}
  plans.forEach(function (p) {
    if (!p || !p.medicineId) return
    ;(plansOfMed[p.medicineId] = plansOfMed[p.medicineId] || []).push(p)
  })

  const report = {
    dryRun: dryRun,
    repairedMedicines: [],
    deletedMedicines: [],
    mergedInventories: [],
    deletedInventories: [],
    cleanedNotices: 0
  }

  // ---------- ① 修归属 / 找出真无主 ----------
  const ownerOfMed = {}
  for (const med of medicines) {
    const mid = String(med.id || '')
    if (!mid) continue
    let owner = String(med.ownerId || '')
    if (!owner && med.elderId) owner = ownerOfElder[med.elderId] || ''
    if (!owner) {
      const ps = plansOfMed[mid] || []
      for (const p of ps) {
        owner = ownerOfElder[p.elderId] || ''
        if (owner) break
      }
    }
    if (owner) {
      ownerOfMed[mid] = owner
      if (!med.ownerId) {
        report.repairedMedicines.push({ id: mid, name: med.name || '', ownerId: owner })
        if (!dryRun) {
          // 老文档的 _id 不等于业务 id：必须按 _id 更新，否则更新一个不存在的文档（静默无效）
          await db.collection('medicines').doc(docIdOf(med)).update({ data: { ownerId: owner } }).catch(function () {})
        }
      }
      continue
    }
    // 真无主：没有任何线索能归到某个家庭
    const hasPlans = (plansOfMed[mid] || []).length > 0
    if (!hasPlans) {
      report.deletedMedicines.push({ id: mid, name: med.name || '' })
      if (!dryRun) {
        await db.collection('medicines').doc(docIdOf(med)).remove().catch(function () {})
      }
    }
  }

  // ---------- ② 库存去重 + 幂等 id ----------
  const groups = {}
  const deletedIds = []
  for (const inv of inventories) {
    const mid = String(inv.medicineId || '')
    const med = medicines.filter(function (m) { return String(m.id) === mid })[0] || null
    let owner = String(inv.ownerId || '')
    if (!owner && med) owner = ownerOfMed[mid] || String(med.ownerId || '') || ownerOfElder[med.elderId] || ''
    if (!owner) {
      // 归属都推不出来的库存：跟着无主药一起清掉
      deletedIds.push(docIdOf(inv))
      report.deletedInventories.push({ id: docIdOf(inv), medicineId: mid, reason: 'no-owner' })
      if (!dryRun) await db.collection('inventories').doc(docIdOf(inv)).remove().catch(function () {})
      continue
    }
    const key = owner + '|' + mid
    ;(groups[key] = groups[key] || []).push(inv)
  }

  for (const key of Object.keys(groups)) {
    const rows = groups[key].slice().sort(function (a, b) {
      return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)
    })
    const keep = rows[0]
    const owner = key.split('|')[0]
    const mid = key.split('|')[1]
    const wantId = inventoryDocId(owner, mid)
    if (String(keep.id || '') !== wantId || rows.length > 1) {
      report.mergedInventories.push({
        medicineId: mid, ownerId: owner, from: rows.map(function (r) { return docIdOf(r) }), to: wantId
      })
    }
    if (!dryRun) {
      const data = Object.assign({}, keep, { id: wantId, ownerId: owner, medicineId: mid })
      delete data._id
      await db.collection('inventories').doc(wantId).set({ data: data }).catch(function () {})
    }
    for (let i = 1; i < rows.length; i += 1) {
      const oldId = docIdOf(rows[i])
      deletedIds.push(oldId)
      report.deletedInventories.push({ id: oldId, medicineId: mid, reason: 'duplicate' })
      if (!dryRun) await db.collection('inventories').doc(oldId).remove().catch(function () {})
    }
    // 原记录 id 不是幂等 id 时，旧文档也要删掉（避免留一条"看不见但存在"的库存）
    if (String(keep.id || '') !== wantId) {
      const oldId = docIdOf(keep)
      deletedIds.push(oldId)
      if (!dryRun) await db.collection('inventories').doc(oldId).remove().catch(function () {})
    }
  }

  // ---------- ③ 清掉指向已删库存的派生通知 ----------
  const prefixes = []
  deletedIds.forEach(function (id) {
    if (!id) return
    prefixes.push('stock-' + id + '-')
    prefixes.push('stock-empty-' + id + '-')
  })
  if (prefixes.length) {
    const dead = notifies.filter(function (n) {
      const nid = String(n.id || '')
      return prefixes.some(function (p) { return nid.indexOf(p) === 0 })
    })
    report.cleanedNotices = dead.length
    if (!dryRun) {
      for (const n of dead) {
        await db.collection('notifies').doc(docIdOf(n)).remove().catch(function () {})
      }
    }
  }

  report.counts = {
    repairedMedicines: report.repairedMedicines.length,
    deletedMedicines: report.deletedMedicines.length,
    mergedInventories: report.mergedInventories.length,
    deletedInventories: report.deletedInventories.length,
    cleanedNotices: report.cleanedNotices
  }
  return { ok: true, report: report }
}
