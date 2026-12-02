// 当前跑本地后端 + 真 AI。想切回演示数据：改回 'dev'（页面数据即从 mock 层出，无需起后端）。
// 环境可用环境变量覆盖：云托管部署时设 APP_ENV=prod 即可（不必改代码重新上传），
// 这也让鉴权开关（config.AUTHZ.ENFORCE 按环境判定）在云端自动生效。
// 本地不设时保持 'local'——小程序连本地后端 + 真 AI 的默认形态。
//
// ⚠️ 这个文件**前后端共用**（小程序端 + 云函数/本地后端都 require 它），因此默认值必须分开判：
//   · 小程序端**没有 `process`，但有 `wx`** → 走线上（'prod'）。若不这样，真机/体验版/正式版
//     都会去连「开发机的局域网 IP」，登录必然失败，且现象酷似后端挂了。
//   · 服务端（云函数/本地后端）有 `process` → `APP_ENV` 优先。云端由环境变量注入 'prod'；
//     本地后端不设该变量 → 回落 'local'，**本地行为与鉴权开关保持不变**，门禁不受影响。
const IS_CLIENT = typeof wx !== 'undefined' && typeof wx.request === 'function'
const ENV = (typeof process !== 'undefined' && process.env && process.env.APP_ENV) ||
  (IS_CLIENT ? 'prod' : 'local')

const ENVS = {
  dev: {
    name: '开发环境',
    apiBaseUrl: 'https://api.example.com/dev',
    mock: true,
    debug: true
  },
  // 本地后端联调：先 node backend/server.js 起服务，再把 ENV 改成 'local'。
  // 开发者工具需勾选「不校验合法域名」（本地 http 127.0.0.1 本就在白名单内）。
  //
  // ⚠️ 起服务**必须带 HOST=0.0.0.0**（`npm run server` 已内置；手动 node 起则要自己加）：
  //后端默认只监听 127.0.0.1，而下面 apiBaseUrl 写的是局域网 IP，
  // 于是模拟器/真机连不上，页面表现为「网络不太好」——而后端其实活得好好的，
  // 用 http://127.0.0.1:3000/health 一探即通。踩过一次，别再靠猜。
  //
  // 真机（预览 / 体验版 / 手机独立运行）：手机上的 127.0.0.1 指手机自己，必须走局域网——
  //   1) 电脑用局域网监听启动（PowerShell：`$env:HOST='0.0.0.0'; node backend/server.js`）
  //   2) 用 ipconfig 查电脑 IPv4，把下面 apiBaseUrl 换成 http://<电脑IP>:3000
  //   3) 手机与电脑同一 Wi-Fi；Windows 防火墙放行 node（专用网络）
  // 只跑模拟器时：apiBaseUrl 改回 http://127.0.0.1:3000，HOST 也可不设。
  local: {
    name: '本地联调',
    apiBaseUrl: 'http://192.168.43.136:3000',
    mock: false,
    debug: true
  },
  test: {
    name: '测试环境',
    apiBaseUrl: 'https://api.example.com/test',
    mock: false,
    debug: true
  },
  // 小程序端（IS_CLIENT 为真）：ENV 自动落到 'prod'，**不需要手改这里**。
  // 只有服务端（云函数/本地后端）读得到 process.env.APP_ENV；云端注入 'prod'、
  // 本地不设则回落 'local'。两边各走各的，互不干扰。
  prod: {
    name: '生产环境',
    // 云函数 api + HTTP 访问服务（微信云开发环境 your-cloud-env-id）。
    // 路由：`/` 兜底 + `/api` `/auth` `/user` `/health`，全部路径透传已开启；
    // 未知路径由 cloud/app.js 分发器返回规范 {code:404}，不会出现网关级 INVALID_PATH。
    apiBaseUrl: 'https://your-cloud-env-id.service.tcloudbase.com',
    mock: false,
    debug: false
  }
}

const current = ENVS[ENV] || ENVS.dev

/**
 * 提醒链路常量（口径见 docs/工程/工程基线.md §4）：
 * - 稍后（snooze）= 未确认再提醒 T+15 分钟
 * - 漏服判定 = 未确认超 T+30 分钟判 missed（cloudfunctions 定时任务按此扫描）
 * - 关键药字段 is_key_med（API 契约序列化名为 isKeyMed）
 * - 额度模型：「给我发提醒」消耗 2、确认已吃回补 1、漏服补偿 k（基线建议 k=3）
 * - 关键药即时通知每日上限 3 条
 *
 * 单一真相源：mock/index.js 直接引用本表；cloudfunctions/* 因独立打包无法 require
 * 本文件，各自保留同名常量并在注释中标明「对齐 config.REMINDER」，改值时三处同步。
 */
const REMINDER = {
  SNOOZE_MINUTES: 15, // 稍后：未确认再提醒 T+15 分钟
  MISSED_JUDGE_MINUTES: 30, // 漏服判定：超 T+30 分钟未确认判 missed
  KEY_MED_FIELD: 'isKeyMed', // 关键药字段 is_key_med
  KEY_MED_DAILY_LIMIT: 3, // 关键药即时通知每日 ≤3 条
  QUOTA_REMIND_ME_COST: 2, // 「给我发提醒」消耗额度
  QUOTA_CONFIRM_REFUND: 1, // 确认已吃回补额度
  QUOTA_MISSED_COMPENSATE: 3, // 漏服补偿 k（基线建议 3）
  QUOTA_TOTAL: 5, // 每日额度总量（额度钳制上界）
  EXPIRE_SOON_DAYS: 30, // 临期阈值：30 天内
  VISIT_SOON_DAYS: 3 // 复诊临近：3 天内
}

/**
 * 医嘱快捷短语（子女端建档 chips 预置项）。
 * 标准化短语，正式版应替换为医学审核过的词表。
 */
const ADVICE_TAGS = [
  '按时服药，勿自行停药',
  '饭后服用',
  '空腹服用',
  '定期监测血压',
  '定期监测血糖',
  '定期复查肝肾功能',
  '出现不适及时就医',
  '避免与其他药同服'
]

/**
 * 忌口 / 饮食注意（子女端建档 chips 预置项）。
 * 末项「无特殊忌口」为互斥项：选中时清空其余，反之亦然（与过敏史一致的处理）。
 */
const DIET_TABOO = [
  '低盐',
  '低糖',
  '低脂',
  // 设计稿《子女端演示》:591 的用词是「少油」，此处按设计稿补上（t3 F28）
  '少油',
  '忌辛辣',
  '忌海鲜',
  '忌酒精',
  '忌西柚/柚子',
  '软食易消化',
  '需与服药时间间隔',
  '无特殊忌口'
]

/**
 * 忌口回答的保守策略（口径见 mock/knowledge.js 文件头）。
 *
 * 核心原则：**AI 不发放「可以吃」的许可**。任何一次「能不能吃 X」的问答，
 * 结论只允许落在以下三档，且全部指向「先不要吃 / 先问过再吃」：
 *   - taboo_hit  档案里明确记了忌口或过敏 → 明确建议不吃
 *   - conflict   知识层检索到与慢病/用药冲突 → 建议不吃，并给出冲突来源
 *   - unknown    查不到任何依据            → 仍按「建议不吃」处理，要求先问医生/子女
 *
 * 之所以 unknown 也不放行，是因为「查不到冲突」不等于「安全」：演示知识库
 * 与联网检索都不可能覆盖全部食物与全部用药组合。宁可让用户多问一句医生，
 * 也不能让 AI 说出「这个可以吃」。
 */
const DIET_POLICY = {
  DEFAULT_VERDICT: 'not_eat', // 未知一律按「建议不吃」兜底，不发「可以吃」许可
  VERDICT_TEXT: {
    not_eat: '建议不吃',
    ask_first: '先问过医生或家里人再决定'
  },
  FALLBACK_ANSWER_TYPE: 'judgment', // 忌口类统一走判断式，带「以医生嘱咐为准」免责
  DISCLAIMER: '以上为用药安全知识库给出的保守建议，不构成医疗建议；能否食用请以医生或药师意见为准。'
}


/**
 * 建档 / 编辑共用的表单词典（单一来源）。
 * pages/family/bind 与 pages/family/edit 都从这里取，避免两套表单的选项/文案漂移。
 * FIELD_USAGE 是字段级用途标注（F-A03：每个收集字段旁都要写清楚用来做什么，标不出用途的字段不采集）。
 */
const REGION_SOURCE = require('../utils/region')

const FORM_DICT = {
  // 关系 = **建档人与老人的关系**（不是称呼）；称呼（name）是另一栏，问的是「平时怎么叫这位老人」
  RELATIONS: ['儿子', '女儿', '女婿', '儿媳', '孙子', '孙女', '外孙', '外孙女', '侄子', '侄女', '其他'],
  // 所在城市：下拉选择（避免自由文本出现「上海」「上海市」「SH」三种写法）
  CITIES: [
    '北京市', '上海市', '天津市', '重庆市', '广州市', '深圳市', '杭州市', '南京市', '苏州市', '成都市',
    '武汉市', '西安市', '长沙市', '郑州市', '济南市', '青岛市', '沈阳市', '大连市', '哈尔滨市', '长春市',
    '石家庄市', '太原市', '合肥市', '福州市', '厦门市', '南昌市', '昆明市', '贵阳市', '南宁市', '海口市',
    '兰州市', '西宁市', '银川市', '乌鲁木齐市', '呼和浩特市', '其他'
  ],
  GENDERS: [
    { value: 'male', label: '男' },
    { value: 'female', label: '女' },
    { value: 'unknown', label: '不透露' }
  ],
  DISEASES: ['高血压', '糖尿病', '冠心病', '脑卒中', '慢阻肺', '其他慢性病'],
  ALLERGIES: ['无过敏史', '青霉素类', '磺胺类', '头孢类', '阿司匹林', '其他过敏'],
  NO_ALLERGY: '无过敏史',
  NO_TABOO: '无特殊忌口',
  // 老人端三动作：只保留「已吃 / 稍后」。
  // 「跳过」不再出现在老人端（避免老人随手跳过导致记录失真），但**接口与数据口径保留**
  // `skipped`：后续可由子女端或其它确认方式（云端/设备/家人代确认）写入。
  // 按钮文案逐字对齐设计稿《完整原型》:193-194「✓ 已经吃」「待会吃」（t3 F3）：
  // 单个来源仍是本表，pages/elder/today.wxml 用 wx:for="{{actions}}" 渲染，改文案只改这里。
  ELDER_ACTIONS: [
    { act: 'taken', label: '✓ 已经吃' },
    { act: 'snooze', label: '待会吃' }
  ],
  TIME_SLOTS: [
    { value: '08:00', label: '早 8 点' },
    { value: '12:00', label: '午 12 点' },
    { value: '20:00', label: '晚 8 点' }
  ],
  // 省/市/区县/镇：演示子集 + 每级「其他（手动填写）」（见 utils/region.js 顶部说明）
  REGIONS: REGION_SOURCE.REGIONS,
  REGION_OTHER: REGION_SOURCE.OTHER,
  // 字段用途说明 —— **仅供开发/评审参考，禁止渲染到界面上**
  // F-A03 字段级用途标注（P0 合规）：每个采集字段都要写清"用来做什么"，
  // 标不出用途的字段就不采集。**这份文案会显示给用户**，所以必须写人话：
  // 2026-10-15 之前因为文案是实现者黑话（「判断字号与播报语速」「不做判断」）被整体撤下 UI，
  // 那是搞错了方向 —— 该改的是文案，不是撤掉标注。现在逐条改成家人看得懂的说明。
  FIELD_USAGE: {
    relation: '决定您在这份档案里的身份（只有建档的家人能改档案）',
    name: '提醒时会这样称呼老人',
    birthYear: '用来把字调大、说话放慢（不采集完整生日）',
    gender: '说话时的称谓参考',
    city: '复诊和看病地点的参考',
    mobile: '只在关键药漏服时用来发短信',
    disease: '提问时帮我们找到相关记录',
    allergy: '整理注意事项时引用，不替您做判断',
    adviceTags: '回答「医生怎么说的」时引用',
    doctorAdvice: '回答「医生怎么说的」时引用医生原话',
    dietTaboo: '回答忌口类问题时保守引用',
    dietTabooNote: '回答忌口类问题时保守引用',
    note: '提醒时补充一句家人需要知道的话'
  }
}

// 老人端三动作：只保留「已吃 / 稍后」（详见 FORM_DICT.ELDER_ACTIONS 的说明）
const ELDER_ACTIONS = FORM_DICT.ELDER_ACTIONS

/**
 * 未落定口径（工程基线 §4）—— 跨页共用的**单一来源**（t1 F3/F4）。
 *
 * 待吃 / 已推迟 / 漏服都还没有结论：漏服也算「没记」，只有「已吃 / 跳过」才算这一天有交代。
 * 抽成共享函数前，同一份今日清单在子女端首页按「不是已吃」数、在用药页只数 pending，
 * 于是两页给出相反结论（首页「还有 1 次待确认」 vs 用药页「今天的都确认完了」）。
 *
 * 放在 config/ 的理由与 REMINDER / FORM_DICT 一致：口径只允许有一份，改一处即全体生效；
 * 消费方 = pages/elder/today.js、pages/family/plan.js、pages/index/index.js（三处共用）。
 */
function countOpen(rows) {
  const list = rows || []
  const stats = {
    total: list.length,
    taken: 0,
    skipped: 0,
    open: 0,
    pending: 0,
    snoozed: 0,
    missed: 0
  }
  list.forEach(function (row) {
    const status = (row && row.status) || 'pending'
    if (status === 'taken') {
      stats.taken += 1
    } else if (status === 'skipped') {
      stats.skipped += 1
    } else {
      stats.open += 1
      if (status === 'snoozed') stats.snoozed += 1
      else if (status === 'missed') stats.missed += 1
      else stats.pending += 1
    }
  })
  return stats
}

/**
 * 埋点（F-F05）——只采行为事件，不上报健康内容。
 *
 * 三层闸门（策划书 10.6「埋点只采行为事件，不上报健康内容」+「日志与埋点
 * 严禁记录健康数据明文」）：
 *   1) 事件白名单 EVENTS：未登记的事件名一律丢弃；
 *   2) 字段白名单：每个事件只允许登记过的字段，多传的键一律丢弃；
 *   3) 敏感键黑名单 + 长文本闸门：健康 / 身份类键名硬拦截；自由文本超过
 *      MAX_VALUE_LEN 一律丢弃（防止健康原文顺着某个「合法」字段漏出去）。
 * 第 3 层是给第 2 层兜底的：即便有人误把某个健康字段加进白名单，键名与长度两道
 * 闸门仍会把它拦下——门禁里对这一点有专门的断言（见 tools/smoke-test.js M 段）。
 *
 * 四个指标口径**逐字**取自策划书 14.5。功能规划 R-12 明确：口径不许改写，只能
 * 缩小采集范围；tools/check-structure.py 会把这里的字符串与策划书原文做逐字比对。
 */
const TRACK = {
  ENABLED: true, // 关闭后 track() 直接返回，不写缓冲也不上报
  BATCH_SIZE: 10, // 缓冲到这多件事就自动上报一次
  BUFFER_KEY: 'track_buffer', // 本地缓冲（经 utils/storage 加 wx_ 前缀）
  ACCOUNT_KEY: 'track_account', // 匿名账号键：本地随机生成，不含昵称/头像/openid
  MAX_VALUE_LEN: 24, // 自由文本闸门：超过这个长度的值一律丢弃
  // 埋点流水保留上限：流水 append-only 本身没问题，但落盘/落库是「全量序列化」，
  // 流水无上限会让每次写操作的单次成本随使用时长线性上涨。截断只丢最早的历史。
  // 单一真相源：mock（本地落盘）与 cloud（上云落库）都从这里取，避免两处各写一遍改出漂移。
  TRACKS_KEEP: 1000,
  // 是否额外调用 wx.reportAnalytics：需要先在小程序后台登记事件，
  // 默认关闭；打开与否都不影响本地管道与四指标复算。
  REPORT_TO_WECHAT: false,

  // 事件注册表：事件名 -> 允许上报的字段。新增事件必须在这里登记，
  // 否则 track() 会静默丢弃（宁可丢数据，也不让未审过的字段出网）。
  EVENTS: {
    app_enter: ['via'], // 进入小程序（建档完成率分母）
    archive_complete: ['steps'], // 完成一份档案（建档完成率分子）
    activate: ['via'], // 老人端完成一次授权（老人激活率分子）
    dose_confirm: ['action'], // 老人对某个时间点做出动作（次周确认率）
    notice_handled: ['handled', 'noticeType'], // 子女对通知的处置标记（通知有效率）
    kb_input: ['page'] // 老人端键盘输入**次数**（只计数，不采内容）
  },

  // 敏感键黑名单：大小写不敏感的子串匹配。命中即丢弃该字段。
  SENSITIVE_KEYS: [
    'name', 'elder', 'medicine', 'drug', 'disease', 'allergy', 'taboo',
    'mobile', 'phone', 'tel', 'idcard', 'id_card', 'openid', 'unionid', 'token',
    'content', 'question', 'answer', 'note', 'advice', 'diet', 'raw',
    'transcript', 'symptom', 'diagnos', 'hospital', 'doctor', 'city', 'address',
    'birth', 'gender', 'blood', 'record', 'keyword', 'detail', 'remark', 'text'
  ],

  // 四个关键指标口径（逐字对齐策划书 14.5；定义列与计算口径列都不许改写）
  METRICS: [
    {
      key: 'archiveRate',
      name: '建档完成率',
      define: '进入小程序 → 完成一份档案',
      formula: '完成数 / 进入数（同一微信账号去重）'
    },
    {
      key: 'activateRate',
      name: '老人激活率',
      define: '建档 → 老人端完成一次授权',
      formula: '激活家庭数 / 建档家庭数'
    },
    {
      key: 'confirmRate',
      name: '次周确认率',
      define: '老人连续 7 天中有确认动作的天数占比',
      formula: '有确认动作的天数 / 7'
    },
    {
      key: 'noticeUsefulRate',
      name: '子女通知有效率',
      define: '被标记为"有用"的比例',
      formula: '有用条数 / 总条数'
    }
  ]
}

// ---------- 鉴权 / 数据归属 ----------
// 上云前的最大风险：写接口此前纯按路径里的 id 定位、不校验这份数据属于谁，
// 一旦接入真实登录态，等于「任何人构造请求就能读写任意家庭的用药/库存/健康数据」。
// 本地（dev/local）保持关闭：mock 模式不走 HTTP、单用户、没有越权面，
// 开了只会打断开发体验。test/prod（云托管）自动开启——按环境自动生效，
// 避免「上线时忘了改开关」这种事故。
const AUTHZ = {
  ENFORCE: ENV === 'prod' || ENV === 'test',
  // 免鉴权路径：登录本身、健康检查、可视化面板、静态隐私政策（页面首屏要读）
  // ⚠️ `/dashboard` 只有本地 backend/server.js 有这条路由（运维面板），云函数侧没有；
  //    留在表里对线上是无害空转（无路由 → 直接 404），但别把它当"线上也开放"的依据。
  PUBLIC_PATHS: ['/health', '/dashboard', '/', '/auth/login', '/api/consent/policy']
}

// ---------- 会话（登录身份与 token 签名）----------
// 解决两件事：
//   ① 身份不再由客户端拼装（旧 `mock-token.<userId>` 谁都能自称别人，见 authz/index.js）；
//   ② 登录身份要**稳定**：微信身份走 code2session 拿 openid，重装/换设备都不丢档案。
//
// SECRET / WX_APPID / WX_APPSECRET 三个值**不写在这里、也不写进 cloudbaserc.json**
// （那个文件是入库的，等于把密钥写进 git）。运行时由 cloud/secrets.js 从
// 环境变量或云库 `_secrets` 单例装入（见 tools/push-secrets.js）。
// 空 SECRET = 未配置 → 退回「只认旧明文 token」的兼容形态（本地/测试/客户端 mock）。
const SESSION = {
  // 会话有效期（秒）。与 utils/auth.js 的 TOKEN_TTL（7 天）对齐。
  TTL_SEC: 7 * 24 * 3600,
  SECRET: (typeof process !== 'undefined' && process.env && process.env.SESSION_SECRET) || '',
  WX_APPID: (typeof process !== 'undefined' && process.env && process.env.WX_APPID) || '',
  WX_APPSECRET: (typeof process !== 'undefined' && process.env && process.env.WX_APPSECRET) || '',
  // 运营报表（跨家庭聚合的平台级数据）只对管理员开放。
  // 留空 = 谁都读不到（fail-closed）：宁可运维先配一次，也不默认把全平台指标敞给每个登录用户。
  // 运行时由 cloud/secrets.js 从云库 `_secrets.adminUserIds` 或 env ADMIN_USER_IDS（逗号分隔）装入。
  ADMIN_USER_IDS: (typeof process !== 'undefined' && process.env && process.env.ADMIN_USER_IDS)
    ? String(process.env.ADMIN_USER_IDS).split(',').map(function (s) { return s.trim() }).filter(Boolean)
    : [],
  // 是否接受旧明文 token：true/false 强制；留 undefined 由 authz 按「是否配了 SECRET」自动判定
  ALLOW_LEGACY_TOKENS: undefined
}

// ---------- 订阅消息（微信到点推送）----------
// 为什么需要：小程序内的「提醒」只在**打开页面时**计算（漏服派生等都是惰性的），
// 老人不点开就什么都收不到 —— 订阅消息是唯一能主动推到微信的能力。
//
// templateId 要去公众平台「订阅消息 → 公共模板库」选模板后拿到，填在这里：
//   · 空字符串 = **未配置**：客户端不弹订阅框、服务端不发（如实降级，不假装能推）；
//   · 客户端与服务端读**同一份** config，所以填上就同时生效，不需要改代码。
// templateId 不是密钥（客户端本来就要把它传给 wx.requestSubscribeMessage），放这里安全。
const SUBSCRIBE = {
  // 键名 = 用途；值是公众平台的模板 ID
  TEMPLATES: {
    dueRemind: '',   // 到点用药提醒（老人/家属）
    missedDose: ''   // 漏服提醒（家属）
  },
  // 用户每同意一次订阅 = 可发一条（微信一次性订阅语义）。
  // 允许多次同意则累加，上限防止"点了十几次"把计数堆到不真实的高度。
  MAX_PER_TEMPLATE: 5,
  // 点击通知跳转的页面
  PAGE: 'pages/elder/today'
}

module.exports = Object.assign({}, current, {
  env: ENV,
  appName: '银龄安伴',
  version: '1.0.0',
  // 测试工具（造数据/清理）的入口密码：连点版本号 5 次后要求输入。
  // 存的是**字符码**而不是明文，避免密码以明文字面量留在代码里（也免得被工具误改）。
  // 当前密码：ylab2026 —— 换密码只要把下面数组换成新密码每个字符的 charCode。
  devToolPasswordCodes: [121, 108, 97, 98, 50, 48, 50, 54],
  storagePrefix: 'wx_',
  requestTimeout: 15000,
  // 老人端不弹请求层的小字 toast（老人看不清、来不及读）：老人端页面有自己的大字提示条
  // （utils/tip + notice-banner）。子女端保留 toast。置 false 可恢复两边都弹。
  elderSilentToast: true,
  tokenKey: 'token',
  userKey: 'userInfo',
  REMINDER: REMINDER,
  SUBSCRIBE: SUBSCRIBE,
  ADVICE_TAGS: ADVICE_TAGS,
  DIET_TABOO: DIET_TABOO,
  FORM_DICT: FORM_DICT,
  ELDER_ACTIONS: ELDER_ACTIONS,
  countOpen: countOpen,
  DIET_POLICY: DIET_POLICY,
  TRACK: TRACK,
  AUTHZ: AUTHZ,
  SESSION: SESSION
})
