// ============================================================
// api/index.js —— 银龄安伴 API 契约（唯一来源）
// 契约表见 docs/工程/工程基线.md，两者必须保持一致。
// 业务接口统一 /api/* 前缀，mock 层按 METHOD + ' /' + path 拦截（mock/index.js）。
// auth / user 为既有框架页兼容接口，保留不动。
// 每个端点上方注释 = 入参 / 返回字段，与基线文档 §2 一一对应。
// ============================================================
const request = require('../utils/request')

// AI 类接口的客户端超时（2026-10-26）。
// 默认 requestTimeout 是 15s，而云函数/本地后端的 AI 路由给的是 30s（cloudbaserc.json）。
// 于是长回答（大模型生成较慢）会出现：**服务端还在算，客户端已经超时** ——
// 用户看到「请求超时，请稍后重试」，重试一次又多花一次模型调用；更糟的是这次其实成功了，
// 只是答案没回来。这里给 AI 端点单独放宽到 28s（比服务端 30s 早 2s 收尾，避免反过来撞服务端超时）。
const AI_TIMEOUT = 28000
const TTS_TIMEOUT = 20000

const api = {
  // ---------- 既有框架兼容接口（pages/mine 等依赖，勿删） ----------
  auth: {
    login(code) {
      return request.post('/auth/login', { code: code }, { auth: false })
    },
    logout() {
      return request.post('/auth/logout')
    }
  },

  user: {
    profile() {
      return request.get('/user/profile')
    },
    update(data) {
      return request.post('/user/profile', data)
    }
  },

  // ---------- 老人档案 elder ----------
  // 健康信息分两组，均供 AI 问答（POST /api/ask/text）读取作答依据：
  //   医嘱 adviceTags[] + doctorAdvice   —— 结构化标签 + 家属补录的医生原话
  //   忌口 dietTaboo[]  + dietTabooNote  —— 结构化标签 + 自定义补充
  // 注意：mock 侧 elderCreate / elderUpdate 为字段白名单，新增档案字段时
  // 必须同步 mock/index.js 的两处清单，否则会被静默丢弃（提交成功但库里没有）。
  elder: {
    // POST /api/elder 子女代建档案（提交即建档，含知情同意一并记录）
    // 入参: { name, gender, birthYear, city, relation, mobile, allergy[], disease[], note,
    //         adviceTags[], doctorAdvice, dietTaboo[], dietTabooNote }
    // 返回: { elder: { id, name, gender, birthYear, city, relation, mobile, allergy[], disease[],
    //                  note, adviceTags[], doctorAdvice, dietTaboo[], dietTabooNote,
    //                  createdAt, updatedAt }, consentId }
    create(data) {
      return request.post('/api/elder', data)
    },
    // GET /api/elder/:id 档案详情
    // 返回: elder 对象（字段同上）
    get(id) {
      return request.get('/api/elder/' + id)
    },
    // GET /api/elder/list 档案列表
    // 返回: { list: [elder], total }
    list() {
      return request.get('/api/elder/list')
    },
    // PUT /api/elder/:id 更新档案
    // 入参: 部分字段（同 create）；返回: elder 对象
    update(id, data) {
      return request.put('/api/elder/' + id, data)
    },
    // DELETE /api/elder/:id 删除档案（级联删药品/计划/记录/库存/复诊/通知）
    // 返回: { success: true, removed: { elder, medicines, plans, records, inventories, visits, notifies } }
    remove(id, data) {
      return request.del('/api/elder/' + id, data)
    }
  },

  // ---------- 知情同意 / 隐私授权 consent（F-F02、F-F08） ----------
  // 模型：授予与撤回都是 append-only 流水，页面按「授权块」聚合展示；
  // 健康信息未授权时，AI 整理 / 档案问答 / 拍照识药由服务端拒绝（40301），页面必须给降级路径。
  consent: {
    // POST /api/consent 记录一次授予（elderId 可空 = 建档前的家庭级同意）
    // 入参: { elderId?, scope[], operatorName?, evidence? }
    // 返回: { consentId, elderId, scope, operatorName, kind, version, agreedAt, revokedAt, evidence }
    agree(data) {
      return request.post('/api/consent', data)
    },
    // POST /api/consent/revoke 撤回授权（写 revoke 流水，不做物理删除）
    // 入参: { elderId?, scope[], operatorName?, evidence?, purgeHealth? }
    // 返回: { revokedId, scope, operatorName, version, revokedAt, dataHandled[] }
    //   dataHandled = 本次撤回连带做的数据处置（手机号字段清除、健康信息一并清除）
    revoke(data) {
      return request.post('/api/consent/revoke', data)
    },
    // POST /api/consent/erase 一键删除我的全部数据（F-F08）
    // 入参: { elderId?, operatorName? }
    // 返回: { receipt: { id, completedAt, content, retained }, counts, erasedAt }
    erase(data) {
      return request.post('/api/consent/erase', data)
    },
    // GET /api/consent/policy 隐私政策与五项授权文案（文案单一来源，不在 wxml 里硬编码）
    // 返回: { version, title, effectiveAt, intro, scopes: [{ key, name, purpose, decline, covers[] }], retention, cascade[] }
    policy() {
      return request.get('/api/consent/policy')
    },
    // GET /api/consent/state 当前授权状态（按授权块聚合）
    // 返回: { version, items: [{ key, name, covers[], purpose, decline, granted, grantedAt, revokedAt, evidence }] }
    state() {
      return request.get('/api/consent/state')
    },
    // GET /api/consent/:elderId 该老人全部同意流水（含家庭级记录）
    // 返回: { list: [consent] }
    list(elderId) {
      return request.get('/api/consent/' + elderId)
    }
  },

  // ---------- 所在地区 region（先把接口留好：将来地区数据走云端） ----------
  region: {
    // GET /api/region/list 入参: { parentId? }（空 = 省级列表；'四川省达州市' = 该级的下级列表）
    // 返回: { list: [{ name, hasChildren }], source: 'local'|'cloud' }
    // 现在 mock 返回内置子集；接云端后由后端按行政区划库返回，页面无需改动。
    list(params) {
      return request.get('/api/region/list', params)
    }
  },

  // ---------- 审计留痕 audit（F-A03：修改前后值可查） ----------
  audit: {
    // GET /api/audit 入参: { entity?, entityId?, limit? }
    // 返回: { list: [{ id, entity, entityId, operatorName, at, changes: [{ field, from, to }] }] }
    list(params) {
      return request.get('/api/audit', params)
    }
  },

  // ---------- AI ----------
  ai: {
    // POST /api/ai/organize → 后端配了 key 走真实 LLM，没配走 mock
    organize(data) {
      return request.post('/api/ai/organize', data, { timeout: AI_TIMEOUT })
    },
    // GET /api/ai/status → 查询后端 AI 配置状态（不暴露 key）
    status() {
      return request.get('/api/ai/status')
    }
  },

  // ---------- 全局功能开关 / 语音播报 ----------
  app: {
    // GET /api/app/settings → { ttsEnabled, ttsReady }
    //   ttsEnabled：后台开关（老人端要不要语音播报）
    //   ttsReady：服务端有没有配好语音合成（没配时页面退回文字稿，不假装播报）
    settings() {
      return request.get('/api/app/settings')
    }
  },

  tts: {
    // POST /api/tts → { audio: '<base64 mp3>', format:'mp3', chars }
    // 语音合成在后端做（key 不出服务端），客户端只拿音频去播。
    speak(text) {
      return request.post('/api/tts', { text: String(text || '') }, { timeout: TTS_TIMEOUT })
    }
  },

  // ---------- 药品 medicine ----------
  medicine: {
    // GET /api/medicine/list 药品列表（家庭级药箱，2026-11-03）
    // 入参: 无（兼容老调用：传 elderId 也可，但返回的是**全家**的药）
    // 返回: { list: [{ id, name, spec, dose, unit, times, isKeyMed, reminderText, source, photo,
    //                  ownerId, elderId(老数据), eaters: [{ elderId, elderName, planId, times, enabled }] }] }
    //   eaters 为空 = 这药还没分配给任何家人（不会产生提醒）
    list() {
      return request.get('/api/medicine/list')
    },
    // POST /api/medicine 新增药品（拍照识药人工确认后入库也用此端点）
    // 入参: { name, spec, dose, unit, times[], isKeyMed, source, reminderText,
    //         elderIds?: string[]（"给谁吃"，可多选；不传 = 只放进药箱、不建计划）,
    //         elderId?（老客户端兼容，等价于 elderIds:[elderId]） }
    // 返回: medicine 对象（含 id, createdAt, ownerId, syncedPlan）
    create(data) {
      return request.post('/api/medicine', data)
    },
    // PUT /api/medicine/:id 更新药品
    // 入参: 部分字段；返回: medicine 对象
    update(id, data) {
      return request.put('/api/medicine/' + id, data)
    },
    // DELETE /api/medicine/:id 删除药品
    // 返回: { success: true }
    remove(id) {
      return request.del('/api/medicine/' + id)
    }
  },

  // ---------- 用药计划 plan ----------
  plan: {
    // GET /api/plan/today 今日用药时间点（与记录合并，供老人端卡片）
    // 入参: { elderId, date? }（date 形如 2025-09-20，缺省取今天）
    // 返回: { date, list: [{ planId, medicineId, medicineName, dose, unit, time, status: 'pending'|'taken'|'snoozed'|'skipped'|'missed', recordId }] }
    today(elderId, date) {
      // date 可选（t21 根因 A）：**缺省时不能把 date: undefined 塞进请求参数**。
      // wx.request 会把 GET 的 undefined 序列化成字面量 `date=undefined`，而服务端
      // `data.date || today` 判定里 'undefined' 是真值 → 回传 data.date='undefined'，
      // 页面 data.date 被污染 → submitGuard 拦下所有确认（用户报「页面还没加载好」）。
      const params = { elderId: elderId }
      if (date) params.date = date
      return request.get('/api/plan/today', params)
    },
    // GET /api/plan/list 全部用药计划
    // 入参: { elderId }；返回: { list: [plan] }
    list(elderId) {
      return request.get('/api/plan/list', { elderId: elderId })
    },
    // POST /api/plan 创建用药计划
    // 入参: { elderId, medicineId, times[], startDate, endDate, enabled, note }；返回: plan 对象
    create(data) {
      return request.post('/api/plan', data)
    },
    // PUT /api/plan/:id 更新计划
    // 入参: 部分字段；返回: plan 对象
    update(id, data) {
      return request.put('/api/plan/' + id, data)
    }
  },

  // ---------- 服药记录 record ----------
  record: {
    // POST /api/record/confirm 三动作确认（已吃/稍后/跳过）
    // 入参: { planId, scheduledAt, action: 'taken'|'snooze'|'skipped', idempotencyKey }
    // 返回: { recordId, status, quotaBack, nextRemindAt }（snooze 时 nextRemindAt = T+15 分钟；taken 时 quotaBack 为额度回补数）
    confirm(data) {
      return request.post('/api/record/confirm', data)
    },
    // GET /api/record/list 服药记录列表
    // 入参: { elderId, date? }；返回: { list: [record] }
    list(elderId, date) {
      // 同 plan.today：可选日期缺省时不写进参数（t21 根因 A，避免 date=undefined）
      const params = { elderId: elderId }
      if (date) params.date = date
      return request.get('/api/record/list', params)
    }
  },

  // ---------- 通知 notify ----------
  notify: {
    // GET /api/notify/list 通知列表（漏服/低库存/复诊临近/给我发提醒结果）
    // 入参: { elderId?, type? }；返回: { list: [{ id, elderId, type, title, content, createdAt, read }] }
    list(params) {
      return request.get('/api/notify/list', params)
    },
    // POST /api/notify/read 标记已读
    // 入参: { ids: [] }；返回: { success: true }
    read(ids) {
      return request.post('/api/notify/read', { ids: ids })
    },
    // POST /api/notify/handle 标记「这条通知有没有用」（F-F05 子女通知有效率的标记动作）
    // 入参: { id, handled: 'useful'|'useless' }；返回: { success: true, handled }
    handle(data) {
      return request.post('/api/notify/handle', data)
    },
    // POST /api/notify/remind-me 「给我发提醒」：老人端一键催提醒，消耗额度 2，立即下发站内高亮提醒
    // 入参: { elderId, planId?, medicineId? }
    // 返回: { quotaBefore, quotaAfter, delivered: true, nextAvailableAt }
    remindMe(data) {
      return request.post('/api/notify/remind-me', data)
    },
    // GET /api/notify/quota 今日剩余通知额度（老人端不展示「额度」字样，仅子女端展示）
    // 返回: { remaining, total, resetAt, nextAvailableAt }
    quota() {
      return request.get('/api/notify/quota')
    },
    // GET /api/notify/settings 通知设置
    // 入参: { elderId }；返回: { keyMedInstant, keyMedDailyLimit }
    settings(elderId) {
      return request.get('/api/notify/settings', { elderId: elderId })
    },
    // PUT /api/notify/settings 更新通知设置
    // 入参: { elderId, keyMedInstant?, keyMedDailyLimit? }；返回: settings（同 GET）
    updateSettings(data) {
      return request.put('/api/notify/settings', data)
    },
    // POST /api/notify/subscribe 上报「用户同意订阅」的结果（订阅消息推送用）
    // 入参: { results: { [tmplId]: 'accept'|'reject'|'ban' } } 或 { accepted: [tmplId] }
    // 返回: { ok, configured, applied: [{ templateId, remaining }] }
    // 第二个参数 code（可选）：wx.login 拿到的一次性 code。
    // 设备身份的账号没有 openid，推送发不出去 —— 服务端用它把 openid 补挂到当前账号上
    // （只补映射，不换身份，所以旧数据不会丢）。
    subscribe(results, code) {
      const body = { results: results }
      if (code) body.code = String(code)
      return request.post('/api/notify/subscribe', body)
    },
    // GET /api/notify/subscribe 订阅状态（页面显示「微信提醒可用 / 未配置」）
    // 返回: { configured, hasOpenid, templates: [{ key, configured, remaining }] }
    subscribeState() {
      return request.get('/api/notify/subscribe')
    }
  },

  // ---------- 库存 inventory ----------
  inventory: {
    // POST /api/inventory 录入 / 补齐库存（同一药品只有一条库存，重复提交按更新处理）
    // 入参: { medicineId, stock?, unit?, lowThreshold?, expiredAt?, operatorName? }（不再需要 elderId）
    //   stock 留空 = 未管理库存（不参与扣减与余量告警）；expiredAt 支持 2026-09（按该月最后一天算）
    //   lowThreshold 缺省 = 3 天量（由该药的每次剂量 × 每日次数推算）
    // 返回: item 对象（含 managed/low/expiring/expired）
    create(data) {
      return request.post('/api/inventory', data)
    },
    // GET /api/inventory/list 库存与有效期（家庭级，2026-11-03：全家的药箱库存）
    // 入参: 无（兼容老调用：传 elderId 也可，但返回全家库存）
    // 返回: { list: [{ id, medicineId, medicineName, stock, unit, lowThreshold,
    //                  expiredAt, managed, low, expiring, expired }] }
    list() {
      return request.get('/api/inventory/list')
    },
    // DELETE /api/inventory/:id 删除这条余量记录（药品本身保留）
    // 返回: { success: true, removed: 1 }
    remove(id, data) {
      return request.del('/api/inventory/' + id, data)
    },
    // PUT /api/inventory/:id 更新库存
    // 入参: { stock?, lowThreshold?, expiredAt? }；返回: item 对象
    update(id, data) {
      return request.put('/api/inventory/' + id, data)
    },
    // GET /api/inventory/low-stock 低库存/临期清单（漏服之外的库存通知数据源）
    // 入参: 无（家庭级）；返回: { list: [item] }
    lowStock() {
      return request.get('/api/inventory/low-stock')
    }
  },

  // ---------- 复诊 visit ----------
  visit: {
    // GET /api/visit/list 复诊/就医计划
    // 入参: { elderId }；返回: { list: [{ id, elderId, title, visitType, hospital, visitAt, note, reminded }] }
    list(elderId) {
      return request.get('/api/visit/list', { elderId: elderId })
    },
    // POST /api/visit 新增复诊
    // 入参: { elderId, title, visitType, hospital, visitAt, note }；返回: visit 对象
    create(data) {
      return request.post('/api/visit', data)
    },
    // DELETE /api/visit/:id 删除复诊
    // 返回: { success: true, removed: 1 }
    remove(id, data) {
      return request.del('/api/visit/' + id, data)
    },
    // PUT /api/visit/:id 更新复诊
    // 入参: 部分字段；返回: visit 对象
    update(id, data) {
      return request.put('/api/visit/' + id, data)
    }
  },

  // ---------- 拍照识药 photo ----------
  // POST /api/photo/recognize → 后端配了视觉 key 走真实多模态，没配走 mock
  photo: {
    // 入参: { filePath, imageBase64?, mode? }
    //   filePath 仅用于错误定位与旧链路兼容；**真视觉模型读的是 imageBase64**
    //   （小程序沙盒里的临时文件后端根本读不到，早前的 fs.readFileSync 必然失败）。
    //   imageBase64 由前端 compressImage 压后的 jpg base64；留空则后端回落演示数据。
    //   mode: 'medicine'（默认，识药盒）| 'profile'（识别历/说明书，提取疾病/医嘱/过敏）
    // 返回（medicine）: { source:'ai'|'mock', notice?, items:[{ name, spec, confidence, matched }] }
    // 返回（profile）: { source:'ai'|'mock', notice?, profile:{ disease[], doctorAdvice, allergy[] } | null }
    recognize(filePath, imageBase64, mode) {
      return request.post('/api/photo/recognize', {
        filePath: filePath,
        imageBase64: imageBase64 || '',
        mode: mode || 'medicine'
      }, { timeout: AI_TIMEOUT })
    }
  },

  // ---------- 家庭配对 pair（老人端 ↔ 子女端互通）----------
  // POST /api/pair/create → { code, elderName, expiresIn, tip }
  //   子女端生成 6 位一次性配对码（10 分钟有效），仅建档本人可生成
  // POST /api/pair/join   → { elder, joined }
  //   老人端输入配对码加入家庭；加入后该档案对其可读可写（日常操作）
  pair: {
    create(elderId) {
      return request.post('/api/pair/create', { elderId: elderId })
    },
    join(code) {
      return request.post('/api/pair/join', { code: code })
    }
  },

  // ---------- 语音问答 ask ----------
  // POST /api/ask/text · POST /api/ask/voice → 后端配了 key 走真实 AI，没配走 mock
  ask: {
    // 入参: { elderId, question }
    text(data) {
      return request.post('/api/ask/text', data, { timeout: AI_TIMEOUT })
    },
    // 入参: { elderId, duration, audioBase64?, dialect? }
    //   audioBase64 = 录音临时文件读成的 base64（mp3）。后端配了 ASR 就用它真转写；
    //   留空则由后端回落演示转写（响应 source 字段会标明走的是哪条路）。
    //   dialect = 'mandarin' | 'dialect'（识别页的选择，影响 ASR 提示与回答口径）。
    // 返回: { transcript, answer, answerType, fromAI?, source, reference, disclaimer }
    voice(data) {
      return request.post('/api/ask/voice', data, { timeout: AI_TIMEOUT })
    },
    // 看图问答（2026-10-29）：{ elderId, question, imageBase64, subject? }
    // 回答的第一句会先复述"看到的是什么"，避免用户不知道 AI 在说哪张图。
    image(data) {
      return request.post('/api/ask/image', data, { timeout: AI_TIMEOUT })
    }
  },

  // ---------- 行为埋点与关键指标 metrics（F-F05） ----------
  // 口径：只采行为事件（点击、流程完成、通知处置），不上报健康内容。
  // 三道闸门（事件白名单 → 字段白名单 → 敏感键 + 长文本）在 utils/track.js 与
  // mock 侧各执行一次；注册表单一来源是 config.TRACK。
  // 四个指标的「定义 / 计算口径」逐字对齐策划书 14.5，报表里一并返回，便于人工复算。
  track: {
    // POST /api/track 批量上报行为事件（服务端会按同一份注册表再过滤一次）
    // 入参: { events: [{ event, at, acc, ...该事件登记的字段 }] }
    // 返回: { accepted, dropped, total }
    ingest(data) {
      return request.post('/api/track', data)
    }
  },

  metrics: {
    // GET /api/metrics/summary 四个关键指标（含分子 / 分母 / 算式，可人工复算）
    // 入参: { from?, to? }（缺省 = 含今天在内的最近 7 天）
    // 返回: { from, to, generatedAt, windowDays, items: [{ key, name, define, formula,
    //         numerator, denominator, value, evidence, aux? }], kbInput: { count, byPage } }
    summary(params) {
      return request.get('/api/metrics/summary', params)
    },
    // GET /api/metrics/weekly 按周导出事件明细 + 四指标（服务端可按周导出给人工复算）
    // 入参: { from?, to? }；返回: { from, to, items, kbInput, events: [...] }
    weekly(params) {
      return request.get('/api/metrics/weekly', params)
    }
  }
}

module.exports = api

