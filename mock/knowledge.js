// ============================================================
// mock/knowledge.js —— 忌口保守决策引擎
//
// 【为什么单独成文件】
// 忌口问答的结论直接关系「老人会不会把东西吃下去」，而 AI 在这一环最容易犯的错
// 不是答错，而是**答得太肯定**：查不到冲突就说「可以吃」。本文件的全部设计围绕
// 一条红线展开：
//
//     AI 不发放「可以吃」的许可。
//
// 任何一次「能不能吃 X」，结论只允许落在两档，且都指向「先别吃 / 先问过再吃」：
//   - not_eat    —— 有依据（档案记了忌口/过敏，或知识层检索到冲突）
//   - ask_first  —— 查不到任何依据，仍建议先问医生或家里人
// 区别只在**理由**，不在结论。因为「知识库没查到」不等于「安全」：任何知识库与
// 检索都不可能覆盖全部食物 × 全部用药的组合，放行一次的代价远大于让用户多问一句。
//
// 【联网检索的位置】
// judge() 是 async 的，就是为了给真实检索留位置：把 searchRemote() 换成后端
// /api/knowledge/search 调用即可，调用方无需改动。M1 演示阶段 searchRemote
// 返回 null，只走本地演示知识库（mock handler 支持 async：utils/request.js
// 的 mock 分支是 resolve(handler(data))，Promise 会被自动展开）。
//
// 【数据纪律】
// 与 mock/data.js 一致：以下条目全部为虚构演示内容，严禁引入未核验的真实
// 用药指导。正式版应替换为经医学审核的数据源。
// ============================================================
'use strict'

const config = require('../config/index')

const POLICY = config.DIET_POLICY

// ---------- 演示知识库 ----------
// item/aliases 用于在问题里识别食物；conflicts 为与之冲突的用药/慢病类别。
// 命中冲突时给出 reason（保守话术，只说「建议不吃」，不解释剂量/机制以免越界）。
const KB = [
  {
    item: '西柚',
    aliases: ['柚子', '葡萄柚', '西柚汁'],
    conflicts: ['降压', '降脂', '抗凝', '心律'],
    reason: '家里录入的用药里可能有受西柚影响的品种，建议不吃'
  },
  {
    item: '酒',
    aliases: ['酒精', '白酒', '啤酒', '红酒', '黄酒'],
    conflicts: ['降压', '降糖', '安眠', '镇静', '护肝'],
    reason: '与家里录入的用药可能相互影响，建议不喝'
  },
  {
    item: '海鲜',
    aliases: ['虾', '蟹', '贝', '鱼生'],
    conflicts: ['过敏', '痛风', '抗凝'],
    reason: '家里录入的档案里有相关忌口或过敏记录，建议不吃'
  },
  {
    item: '辛辣',
    aliases: ['辣椒', '麻辣', '火锅', '胡椒'],
    conflicts: ['胃', '肠', '降压'],
    reason: '可能刺激肠胃或影响药效，建议不吃'
  },
  {
    item: '咸菜',
    aliases: ['腌菜', '酱菜', '咸鱼', '腐乳'],
    conflicts: ['高血压', '降压', '肾'],
    reason: '含盐量高，与家里录入的慢病或用药冲突，建议不吃'
  },
  {
    item: '甜食',
    aliases: ['蛋糕', '糖果', '甜点', '含糖饮料', '蜂蜜'],
    conflicts: ['糖尿病', '降糖', '血糖'],
    reason: '升糖较快，与家里录入的慢病或用药冲突，建议不吃'
  },
  {
    item: '浓茶',
    aliases: ['茶', '咖啡', '浓咖啡'],
    conflicts: ['安眠', '镇静', '补铁', '心律'],
    reason: '可能影响药效或睡眠，建议少喝或不喝'
  },
  {
    item: '牛奶',
    aliases: ['奶', '乳制品'],
    conflicts: ['补铁', '抗生素', '四环素'],
    reason: '可能影响部分药物吸收，建议与服药时间间隔开'
  }
]

// 慢病 / 用药类别关键词：用于判断老人档案是否与某条知识条目相关。
// 取档案里的 disease 与 medicine.name 做包含匹配。
//
// 药品通用名 → 用药类别的别名映射。
// 药名改用公开通用名之后，类别不再出现在药名里（「苯磺酸氨氯地平片」里没有「降压」
// 两个字），没有这层映射，西柚 / 酒精这类「与降压药冲突」的条目会全部漏判。
const MED_CATEGORY = [
  { match: ['氨氯地平', '硝苯地平', '缬沙坦', '厄贝沙坦', '氯沙坦', '替米沙坦', '依那普利', '培哚普利', '氢氯噻嗪'], categories: ['降压'] },
  { match: ['美托洛尔', '比索洛尔', '地高辛', '胺碘酮'], categories: ['降压', '心律'] },
  { match: ['阿托伐他汀', '瑞舒伐他汀', '辛伐他汀', '非诺贝特'], categories: ['降脂'] },
  { match: ['阿司匹林', '氯吡格雷', '华法林', '利伐沙班'], categories: ['抗凝'] },
  { match: ['二甲双胍', '格列', '阿卡波糖', '胰岛素'], categories: ['降糖'] },
  { match: ['麝香保心', '复方丹参', '速效救心', '单硝酸异山梨酯', '硝酸甘油'], categories: ['心脏', '心律'] },
  { match: ['碳酸钙', '维生素D', '骨化三醇', '阿仑膦酸'], categories: ['补钙'] },
  { match: ['艾司唑仑', '佐匹克隆', '地西泮', '阿普唑仑'], categories: ['安眠', '镇静'] }
]

// 把药品名展开成类别关键词（一个药可能同时属于多个类别）
function medCategories(names) {
  const out = []
  const list = Array.isArray(names) ? names : []
  list.forEach(function (name) {
    MED_CATEGORY.forEach(function (row) {
      for (let i = 0; i < row.match.length; i++) {
        if (includes(name, row.match[i])) {
          row.categories.forEach(function (c) { if (out.indexOf(c) === -1) out.push(c) })
          return
        }
      }
    })
  })
  return out
}

// ---------- 文本工具 ----------
// 忌口标签形如「忌海鲜」「低盐」「忌西柚/柚子」，需还原出可匹配的核心词。
// 「无特殊忌口」是「无限制」标记，不参与匹配。
const TABOO_PREFIX = ['忌', '低', '少', '禁', '无', '限']
// 「无限制」标记不参与匹配：忌口是「无特殊忌口」，过敏史是「无过敏史」。
// 不剔除的话「无过敏史」会被剥前缀成「过敏史」，家属写「没有过敏史」反而触发误报。
const NO_RESTRICTION_LABELS = ['无特殊忌口', '无过敏史']
const TABOO_NO_RESTRICTION = NO_RESTRICTION_LABELS[0]

function stripTabooPrefix(label) {
  let s = String(label || '').trim()
  for (let i = 0; i < TABOO_PREFIX.length; i++) {
    if (s.indexOf(TABOO_PREFIX[i]) === 0 && s.length > 1) {
      s = s.slice(1)
      break
    }
  }
  return s
}

// 一个忌口标签可能对应多个可匹配词（「忌西柚/柚子」→ ['西柚','柚子']）
// 括号内容一律剥掉。此处的必要性来自**用户自定义输入**而非演示数据：家属在「其他忌口」
// 里可能写「海鲜（虾蟹类）」，不剥离就会拿「蟹类）」这种碎片去匹配。
// 注：演示种子数据已不再逐条带「（演示示例）」后缀（改由页面顶部统一声明），
// 但剥离逻辑仍保留——它对自定义输入是刚需，且对干净标签是无害的恒等操作。
function tabooTerms(label) {
  let raw = String(label || '').trim()
  if (!raw || NO_RESTRICTION_LABELS.indexOf(raw) > -1) return []
  raw = raw.replace(/[（(][^）)]*[）)]/g, '')
  const core = stripTabooPrefix(raw)
  if (!core) return []
  return core.split('/').map(function (s) { return s.trim() }).filter(Boolean)
}

function includes(haystack, needle) {
  return String(haystack || '').indexOf(String(needle || '')) > -1
}

// ---------- 本地检索 ----------
function lookupLocal(item) {
  for (let i = 0; i < KB.length; i++) {
    const entry = KB[i]
    if (item === entry.item) return entry
    for (let j = 0; j < entry.aliases.length; j++) {
      if (item === entry.aliases[j]) return entry
    }
  }
  return null
}

// 从问题里识别食物/物品：优先匹配知识库条目，其次匹配档案忌口词。
function extractItem(question, ctx) {
  const q = String(question || '')
  let i
  for (i = 0; i < KB.length; i++) {
    const entry = KB[i]
    if (includes(q, entry.item)) return entry.item
    for (let j = 0; j < entry.aliases.length; j++) {
      if (includes(q, entry.aliases[j])) return entry.aliases[j]
    }
  }
  // 知识库没命中，再看老人自己录入的忌口词
  const own = (ctx && ctx.tabooTerms) || []
  for (i = 0; i < own.length; i++) {
    if (includes(q, own[i])) return own[i]
  }
  return guessItem(q)
}

// 兜底提取：知识库与档案都没命中时，试着从问句里剥出被问的那个名词。
// 例：「阿司匹林能吃吗」→ 阿司匹林。之所以要做这一步，是因为知识库不可能收录
// 全部食物，直接答「没有听出您问的是哪一种」等于把用户说清楚的东西当没听见，
// 而 judge() 对未知项本就按「先问过再吃」处理，多拿到一个词不会降低安全水位。
// 提取不出就返回 ''，renderVerdict 会据此省略主语，不会出现「关于「」」的空引号。
// 中文没有空格分词，所以这里必须**宁缺毋滥**：只接受 2~4 字的纯名词，
// 凡带疑问词/指代/动词残留的一律放弃。曾经放宽到 8 字，结果「今天这个药吃几次」
// 「医生怎么说的」被当成食物名，整句被劫持进忌口分支（用法/医嘱分支反而不生效）。
// 提取不出就返回 ''，由 judge() 走 ask_first，安全水位不受影响。
function guessItem(question) {
  let s = String(question || '').replace(/[？?。，,、！!；;：:\s]/g, '')
  s = s.replace(/^(请问一下|请问|问一下|我想问|我想知道|帮我|帮我看看)/, '')
  s = s.replace(/^(我能|我可以|我要|我想|能不能|可不可以|能|可以)/, '')
  s = s.replace(/(能吃吗|可以吗|能喝吗|可以吃|可以喝|能吃|能喝|吃吗|喝吗|行不行|行吗|有事吗|有没有事)$/, '')
  s = s.replace(/^(吃|喝)/, '')
  s = s.trim()
  if (s.length < 2 || s.length > 4) return ''
  if (/[怎么什么几多少吃喝说吗的呢了这那个]/.test(s)) return ''
  return s
}

// 档案侧是否与该知识条目的冲突类别相关（慢病名或药品名包含冲突关键词）
function ctxConflicts(entry, ctx) {
  if (!entry || !ctx) return false
  const names = ctx.medicineNames || []
  const hay = (ctx.disease || []).concat(names).concat(medCategories(names)).join(' ')
  for (let i = 0; i < entry.conflicts.length; i++) {
    if (includes(hay, entry.conflicts[i])) return true
  }
  return false
}

// ---------- 联网检索接入点（M1 未启用） ----------
// 正式版在此处调用后端检索服务，返回形如
//   { reason: '...', source: 'xxx 用药数据库' }
// 返回 null 表示无远程结论，judge() 会自动回落到本地演示知识库。
// 注意：即使远程返回「无冲突」，judge() 也不会据此放行（见文件头红线）。
async function searchRemote(item) {
  // M1 演示阶段无后端检索服务，保持关闭。
  // 接入示例（需后端提供 /api/knowledge/search 端点）：
  //   const res = await api.knowledge.search({ item: item, elderId: ctx.elderId })
  //   return res && res.reason ? { reason: res.reason, source: res.source } : null
  return null
}

// ---------- 保守裁决 ----------
// 返回 { verdict, kind, item, reasons[], source }；verdict 恒为保守档位。
async function judge(question, ctx) {
  const item = extractItem(question, ctx)
  const reasons = []
  let kind = 'unknown'
  let source = ''

  if (!item) {
    // 问题里识别不出具体食物：不猜、不断，把「先问过再吃」作为默认结论
    return {
      verdict: 'ask_first',
      kind: 'unknown',
      item: '',
      reasons: ['没有听出您问的是哪一种，不敢乱说'],
      source: ''
    }
  }

  // 1) 档案里明确记了忌口或过敏 —— 最硬的依据
  const own = (ctx && ctx.tabooTerms) || []
  const allergy = (ctx && ctx.allergy) || []
  let hitOwn = false
  for (let i = 0; i < own.length; i++) {
    if (includes(item, own[i]) || includes(own[i], item)) { hitOwn = true; break }
  }
  for (let i = 0; i < allergy.length; i++) {
    if (includes(item, allergy[i]) || includes(allergy[i], item)) { hitOwn = true; break }
  }
  if (hitOwn) {
    kind = 'taboo_hit'
    source = '家人录入的档案'
    reasons.push('家里录入的忌口/过敏里有「' + item + '」，建议不吃')
  }

  // 2) 知识层检索（本地演示库 → 远程未命中时回落）
  const entry = lookupLocal(item)
  if (entry && ctxConflicts(entry, ctx)) {
    if (kind !== 'taboo_hit') kind = 'conflict'
    source = source || '用药安全知识库'
    reasons.push(entry.reason)
  }

  const remote = await searchRemote(item)
  if (remote && remote.reason) {
    if (kind === 'unknown') kind = 'conflict'
    source = source || remote.source || '联网检索'
    reasons.push(remote.reason)
  }

  // 3) 没有任何依据 —— 仍然不放行
  if (!reasons.length) {
    return {
      verdict: 'ask_first',
      kind: 'unknown',
      item: item,
      reasons: ['档案和知识库里都没有关于「' + item + '」的依据，不敢说它能吃'],
      source: ''
    }
  }

  return {
    verdict: 'not_eat',
    kind: kind,
    item: item,
    reasons: reasons,
    source: source
  }
}

// 把裁决渲染成一句老人听得懂的话（结论在前，理由在后，末尾必带兜底要求）
function renderVerdict(result, ctx) {
  const item = result.item
  // 识别不出名词时省略主语，否则会渲染成「关于「」，…」这种空引号
  const subject = item ? '关于「' + item + '」，' : ''
  const lead = result.verdict === 'not_eat'
    ? subject + '建议不吃。'
    : subject + '先别急着吃，问过医生或家里人再决定。'
  const tail = result.verdict === 'not_eat'
    ? '要是特别想吃，请先问医生或让家里人问一问药师。'
    : '让家里人帮您问一问医生，确认过再吃更稳妥。'
  const body = result.reasons.join('；')
  return lead + body + '。' + tail
}

module.exports = {
  KB: KB,
  TABOO_NO_RESTRICTION: TABOO_NO_RESTRICTION,
  tabooTerms: tabooTerms,
  extractItem: extractItem,
  lookupLocal: lookupLocal,
  searchRemote: searchRemote,
  judge: judge,
  renderVerdict: renderVerdict,
  POLICY: POLICY
}
