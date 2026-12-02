// ============================================================
// mock/data.js —— 银龄安伴种子数据（唯一数据源）
// 纪律：以下全部为模拟数据，人名 / 剂量 / 服用时间均为编排出来的场景，不含任何真实个人。
// 药名使用**公开通用名**（非品牌），只为让演示场景读起来像真实使用；剂量与服用时间
// 是本场景的排布，**不构成任何用药建议**（页面与回答侧均常驻免责话术）。
// 严禁把真实患者、真实处方或未核验的机构信息写进来。
// 时间字段用相对时间生成，保证任意日期打开都是「今天有内容可看」。
// 字段口径见 docs/工程/工程基线.md §2（API 契约）与 §4（数据模型）。
// ============================================================
'use strict'

// 日期工具统一取自 mock/utils.js（与 mock/index.js 共用一份实现，避免口径漂移）
const u = require('./utils')

const daysFromNow = u.daysFromNow
const fmtDate = u.fmtDate
const fmtDateTime = u.fmtDateTime

const ELDER_ID = 'elder-demo-001'

module.exports = {
  // 自增序号：新建记录的 id 从 1000 起，避免与演示 id（-001 系列）冲突
  seq: 0,

  // 一位老人（模拟场景）
  elders: [
    {
      id: ELDER_ID,
      name: '爸爸',
      gender: 'male',
      birthYear: 1948,
      city: '上海市',
      relation: '女儿',
      mobile: '13800000002',
      // 数据纪律：标签/字段值保持干净文案，不做「（示例）」逐条后缀，避免后缀污染 UI 与关键词匹配。
      allergy: ['磺胺类'],
      disease: ['高血压', '冠心病'],
      note: '记性差，容易忘吃药；血压计放在客厅电视柜上',
      // 医嘱：adviceTags 为结构化要点，doctorAdvice 为家属补录的医生原话。
      // ⚠️ 措辞刻意中性（2026-10-12）：这段演示数据**审核员会看到**，
      // 写「勿自行停药」这类祈使句会被读成「小程序在给用药建议」。
      // 一律写成"转述医生的嘱咐"，主语是医生、不是本工具。
      adviceTags: ['医生嘱托：按时服药', '医生嘱托：定期测血压'],
      doctorAdvice: '医生让每天早上起床后测一次血压并记下来',
      // 忌口：dietTaboo 为结构化标签，dietTabooNote 为自定义补充
      dietTaboo: ['低盐', '忌西柚/柚子', '忌酒精'],
      dietTabooNote: '腌制品尽量不吃，吃药前后两小时别喝浓茶',
      createdAt: Date.now() - 30 * 24 * 60 * 60 * 1000,
      updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1000
    }
  ],

  // 3 种药：1 种关键药（isKeyMed = true）
  medicines: [
    {
      id: 'med-001',
      elderId: ELDER_ID,
      name: '苯磺酸氨氯地平片',
      spec: '5mg×28片',
      dose: '1片',
      unit: '片',
      times: ['08:00', '20:00'],
      isKeyMed: true,
      reminderText: '早上起床后服用，不要自己停药',
      source: 'manual',
      createdAt: Date.now() - 30 * 24 * 60 * 60 * 1000
    },
    {
      id: 'med-002',
      elderId: ELDER_ID,
      name: '麝香保心丸',
      spec: '22.5mg×42粒',
      dose: '2粒',
      unit: '粒',
      times: ['12:00'],
      isKeyMed: false,
      reminderText: '午饭后再吃，胃不舒服就先问医生',
      source: 'ai',
      createdAt: Date.now() - 29 * 24 * 60 * 60 * 1000
    },
    {
      id: 'med-003',
      elderId: ELDER_ID,
      name: '碳酸钙D3片',
      spec: '600mg×60片',
      dose: '1片',
      unit: '片',
      times: ['20:00'],
      isKeyMed: false,
      reminderText: '睡前嚼碎了吃，别和降压药一起吃',
      source: 'photo',
      createdAt: Date.now() - 28 * 24 * 60 * 60 * 1000
    }
  ],

  // 用药计划：覆盖 08:00 / 12:00 / 20:00 三个时间点
  plans: [
    { id: 'plan-001', elderId: ELDER_ID, medicineId: 'med-001', times: ['08:00', '20:00'], startDate: fmtDate(daysFromNow(-10)), endDate: '', enabled: true, status: 'active', version: 1, note: '长期服用' },
    { id: 'plan-002', elderId: ELDER_ID, medicineId: 'med-002', times: ['12:00'], startDate: fmtDate(daysFromNow(-10)), endDate: '', enabled: true, status: 'active', version: 1, note: '午餐后服用' },
    { id: 'plan-003', elderId: ELDER_ID, medicineId: 'med-003', times: ['20:00'], startDate: fmtDate(daysFromNow(-10)), endDate: '', enabled: true, status: 'active', version: 1, note: '睡前服用' }
  ],

  // 服药记录：默认无今日记录，今日状态由页面操作驱动
  records: [],

  // 修改留痕（F-A03：updated_at + 操作人 + 修改前后值，服务端可查）与计划旧版本归档（F-C01）
  audits: [],
  planVersions: [],

  // 库存与有效期：一组正常（inv-001）、一组「低库存 + 已过期」（inv-002）、一组临期（inv-003）。
  // inv-002 刻意做成已过期：档案页要能直接看到置灰卡片与 T9 固定话术（F-E02），
  // 不用临时改有效期也能看到这个状态。
  inventories: [
    { id: 'inv-001', elderId: ELDER_ID, medicineId: 'med-001', stock: 12, unit: '片', lowThreshold: 5, expiredAt: fmtDate(daysFromNow(120)) },
    { id: 'inv-002', elderId: ELDER_ID, medicineId: 'med-002', stock: 6, unit: '粒', lowThreshold: 10, expiredAt: fmtDate(daysFromNow(-3)) },
    { id: 'inv-003', elderId: ELDER_ID, medicineId: 'med-003', stock: 30, unit: '片', lowThreshold: 10, expiredAt: fmtDate(daysFromNow(18)) }
  ],

  // 复诊计划一组
  visits: [
    { id: 'visit-001', elderId: ELDER_ID, title: '心内科复诊', visitType: 'outpatient', hospital: '市第一人民医院', visitAt: fmtDateTime(daysFromNow(5)), note: '带上病历本和最近一个月的血压记录', reminded: false }
  ],

  // 知情同意流水（append-only）：每次授予/撤回各一条，最新一条决定当前状态。
  // 这份档案在建档时已同意健康信息，因此默认状态下 AI 整理/问答可用；
  // 从「我的 → 隐私与授权」撤回后即停用（F-F02）。
  consents: [
    {
      id: 'consent-seed-001',
      elderId: ELDER_ID,
      scope: ['ai_organize', 'photo_recognize', 'voice_ask'],
      operatorName: '女儿',
      kind: 'grant',
      version: 'v1.0',
      at: Date.now() - 9 * 24 * 60 * 60 * 1000,
      agreedAt: fmtDateTime(daysFromNow(-9)),
      evidence: '建档时完成健康信息单独同意'
    }
  ],

  // 隐私政策与五项授权（F-F02）：文案的单一来源在「服务端」，页面通过
  // GET /api/consent/policy 读取渲染，不在 wxml 里各抄一份。
  // covers = 该授权块对应的 consent scope；granted 由 consent 流水中各 scope 的最新一条推导。
  policy: {
    version: 'v1.0',
    title: '隐私与授权说明',
    effectiveAt: fmtDate(daysFromNow(-9)),
    intro: '下面五项授权各自独立，全部默认不勾选；拒绝任何一项都不影响基础功能，只会关掉对应的那部分能力，随时可以回来改。',
    scopes: [
      {
        key: 'health',
        name: '健康信息（慢病、过敏、医嘱、用药）',
        covers: ['ai_organize', 'photo_recognize', 'voice_ask'],
        purpose: '您家人填写的慢病、过敏和用药信息，用来排吃药提醒、复述家里人录入的用药安排。整理用药时只在家属录入的档案里找依据；会发送给 AI 模型服务商（深度求索 DeepSeek）用于整理与回答，不会提供给其他任何第三方；也不会替您判断能不能一起吃、要不要调整。这属于敏感个人信息，需要您单独同意，不做诊断。',
        decline: '暂不同意：提醒、记录、拍照存药箱等基础功能照常可用；AI 整理与档案问答会停用，可改为「手动添加药品」。随时可在本页重新同意。'
      },
      {
        key: 'mic',
        name: '麦克风（语音提问）',
        covers: ['voice_input'],
        purpose: '老人按住话筒说话时用来录音并转成文字。录音会发送给 AI 模型服务商（硅基流动 SiliconFlow）转写，转写文本只用于本次提问（并随问题发送给深度求索 DeepSeek 生成回答），不做声纹识别、不用于训练。',
        decline: '暂不同意：语音入口降级为「点现成的问题」，问答仍然可用。'
      },
      {
        key: 'mobile',
        name: '手机号（短信兜底通道）',
        covers: ['mobile'],
        purpose: '只在子女端的通知设置里留一个手机号，用于关键药漏服时的短信兜底提醒。',
        decline: '暂不同意：短信兜底不启用，档案里的手机号会被清除，只保留小程序内提醒。'
      },
      {
        key: 'subscribe',
        name: '订阅消息（微信通知）',
        covers: ['notify_subscribe'],
        purpose: '通过微信订阅消息把到点提醒发到这个微信账号上。',
        decline: '暂不同意：只保留小程序内通道，不打开小程序就收不到提醒。'
      },
      {
        key: 'sms',
        name: '短信通道',
        covers: ['notify_sms'],
        purpose: '微信消息没送达时，用短信兜底一次关键药漏服提醒。',
        decline: '暂不同意：关键药漏服不再发短信，改为小程序内高亮提醒。'
      }
    ],
    retention: '删除后我们会保留一条您已要求删除的记录（不含健康内容），用于证明已按您的要求执行。',
    cascade: ['老人档案', '慢病与过敏史', '病历医嘱', '药品', '用药计划', '服药记录', '库存流水', '复诊记录', 'AI 整理草稿', '通知记录', '附件']
  },
  erasureReceipts: [],
  erasedAt: 0,

  // 行为埋点流水（F-F05）：append-only，只被 /api/track 追加，四指标一律从它复算。
  // 只含行为事件与短标量字段（事件名 / 时间 / 匿名账号键 / 枚举值），不含健康内容；
  // 过滤规则见 config.TRACK，服务端与页面侧各过滤一次。
  tracks: [],

  // 通知：预置一条漏服（无论当前时刻都可看到该入口）与一条复诊临近
  notifies: [
    { id: 'notify-seed-001', elderId: ELDER_ID, type: 'missed', title: '昨日漏服提醒', content: '苯磺酸氨氯地平片 昨晚 20:00 未确认，建议联系老人', createdAt: Date.now() - 20 * 60 * 60 * 1000, read: false },
    { id: 'notify-seed-002', elderId: ELDER_ID, type: 'visit_soon', title: '复诊临近', content: '心内科复诊还有 5 天', createdAt: Date.now() - 26 * 60 * 60 * 1000, read: true }
  ],

  // 通知额度：今日剩余 3 / 总量 5，「给我发提醒」每次消耗 2，次日 0 点重置
  quota: {
    remaining: 3,
    total: 5,
    resetAt: u.nextMidnight().getTime()
  },

  // 通知设置（按 elderId 索引）
  settings: {
    'elder-demo-001': { keyMedInstant: true, keyMedDailyLimit: 3 }
  },

  // 全局功能开关（后台管理端可改，客户端只读）：
  //   ttsEnabled —— 老人端 AI 回答是否语音播报（关掉后页面只留文字，不再出现「听一遍」）
  appSettings: {
    ttsEnabled: true
  }
}
