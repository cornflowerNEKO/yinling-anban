// pages/elder/ask —— 语音/文字用药问答（M1 mock 转写与回答）
// 依赖契约：api.ask.text / api.ask.voice（docs/工程/工程基线.md §2）。
// 合规话术（策划书 11.2，逐字、不折叠，固定话术位在 ask.wxml）：
//   T2 回答气泡顶部横条；T5 播报首句；T6 回答区底部常驻。
// 回答三段模板：archive 档案内答案 / judgment 「能不能吃能不能做」判断式 / refer_child 转介子女（F-B02）。
//
// 设计稿（《完整原型》page-3）：识别结果 → 大话筒（按住说话）→ 常用指令四宫格。
// 「🎤 语音 · 方言切换」卡按设计稿在**识别页**（page-2 第三张卡，t3 F13），
// 本页读同一个 storage 值把它体现在「识别结果」的来源行上。
const api = require('../../api/index')
const storage = require('../../utils/storage')
const currentElder = require('../../utils/currentElder')
const location = require('../../utils/location')
const router = require('../../utils/router')
const tip = require('../../utils/tip')
const privacy = require('../../utils/privacy')
const track = require('../../utils/track')
const tts = require('../../utils/tts')

const DIALECT_KEY = 'dialect'

// ---- 微信官方「同声传译」插件（wechatSI）的管理器 ----
// 为什么放模块级：`getRecordRecognitionManager()` 在部分基础库返回**单例**，
// 而插件只提供 onStop/onError/onRecognize、**没有 off***。若每次进页面都 onStop 一次，
// 回调就会随进出次数叠加（与录音管理器当年那个坑一模一样，t2 P9 实测 1→6）。
// 所以：只绑一次，回调统一转发给"当前活跃的那个语音页"。
let siManagerRef = null
let siBound = false
let siCurrentPage = null

function siForward(method) {
  return function (res) {
    const page = siCurrentPage
    if (page && !page.unloaded && typeof page[method] === 'function') page[method](res)
  }
}

// 选择式提问（零键盘：能点就不打）。文案与「老人提问可答清单」前四项同源同项（F-B02）
const EXAMPLES = [
  '今天这个药吃几次？',
  '这个药是饭前还是饭后吃？',
  '下次复诊是哪天？',
  '这个药一次吃多少？'
]

// 回答类型白名单：只用于判断（尤其是识别 AI 回答），UI 不再显示分类标题。
// 此前卡片上会顶一行 44rpx 大字分类标题（「档案里记的」「能不能吃 / 能不能做」
// 「这个得问家里人」等）——这是内部概念，老人看着不知道是啥（用户实测反馈已移除）。
// 老人只需要看到答案本身；唯一必须保留的标识是「这是 AI 生成的」（合规 + 防误导）。
const ANSWER_KINDS = ['archive', 'ai', 'judgment', 'refer_child']

// 老人端零键盘：提问只走「点现成的问题」和「说话」两条路，不做文字输入。
// 文字框对老人是负担（要切输入法、字小看不清），且使用率极低，移除后页面只剩一条主路径。
Page({
  data: {
    elderId: '',
    asking: false,
    // 上一条没问上（网络/服务问题）：不能什么都不显示，老人会以为「点了没用」
    askFailed: false,
    // 授权已撤回（40301）：说重试是假出路，要带老人去重新同意（t1 F9）
    authRevoked: false,
    authText: '',
    micGranted: true,
    recording: false,
    // 「按了没反应」的修复（2026-10-27 用户反馈）：
    //   pressFeedback = touchstart 立刻置位（authorize 是异步的，等它回来按钮才变样，
    //   真机上会有半秒"按了没反应"，老人会以为没按上而反复按）；
    //   recSeconds    = 录音秒数，每 0.5 秒跳一下 —— 数字在动，才看得出"正在听"。
    pressFeedback: false,
    recSeconds: 0,
    // 语音识别是否真的接入：null=还不知道（不显示提示），false=演示模式（明说）
    asrReady: null,
    // 松手后到出答案之间要**明确说"正在识别"**（2026-10-28 用户反馈：
    // "语音结束后没反应，好像没成功一样"——那几秒空白最难受）。
    // 未登录 ≠ 没有档案（2026-10-28 用户反馈"分不清是不是必须建档/登录"）：
    // 两种原因给两种话和两条出路，别都写成"还没有加入家庭"。
    needLogin: false,
    // 进页面就开始解析"当前家人"，并把状态显示出来（2026-10-29 用户反馈：
    // 第一次说话/提问要卡一会儿，因为档案解析是等用户操作后才发起的）
    preparing: false,
    // 紧急联系人（2026-10-29）：老人端"打给家人"直接拨第一位
    contacts: [],
    contactsLoaded: false,
    // 语音服务不可用（例如服务商欠费）：别让老人一遍遍按了再失败（2026-10-28）
    voiceBlocked: false,
    voiceBlockedText: '',
    asrBusy: false,
    asrBusyText: '',
    // 最近一次录音（2026-10-28 用户反馈"不知道语音到底有没有被听到"）：
    // { path, seconds, kb } —— 有它就能「听一遍我刚才说的」，也能看到录了多久、多大。
    lastAudio: null,
    // 打字提问（用户要求新增，此前按「老人端零键盘」整条移除）。
    // 采用**默认收起**的形态：老人端不用键盘仍是主路径（话筒 + 四宫格 + 常用指令），
    // 想打字的人点一下「⌨ 打字提问」才展开，两条路都在，谁也不用为另一条路让位。
    typing: false,
    inputText: '',
    // 发送中的输入框：禁用自己，防连点重复提交（submitQuestion 也有 asking 守卫，双保险）
    sending: false,
    // 语音语言（设计稿 page-2 的「普通话 / 方言」切换，选择在识别页，本页只读它）
    dialect: 'mandarin',
    listening: false,
    listenText: '',
    // 语音播报三态（后台开关 + 服务端是否配好语音合成，进页面时查一次）：
    //   tts  = 真播报；text = 原有文字稿；off = 后台关了，不出现「听一遍」
    speechMode: 'text',
    speaking: false,
    answer: null,
    // 老人端大字提示（麦克风未授权 / 没听清 / 没听懂 / 怎么问），由 utils/tip 管理
    tip: { show: false, text: '', level: 'info' },
    examples: EXAMPLES
  },

  onLoad(options) {
    this.elderId = (options && options.elderId) || currentElder.get() || ''
    this.unloaded = false
    // 「当前家人」是否已核对（见 ensureElder）
    this._elderVerified = false
    this.setData({
      elderId: this.elderId,
      dialect: storage.get(DIALECT_KEY, 'mandarin') === 'dialect' ? 'dialect' : 'mandarin'
    })
    this.setupRecorder()
    // 语音识别优先走微信官方「同声传译」插件（免费、音频不经第三方），装不上就回落服务端 ASR
    this.setupRecognition()
    // 进页面就把「当前家人」解析好（并顺带把云函数唤醒），
    // 这样第一次说话/打字时不用再等这一跳网络
    this.prefetchElder()
    // 语音识别到底接没接入，进页面就问一次（用户反馈「不知道语音功能有没有用」）
    this.loadAsrState()
    // 系统麦克风权限单独读一次：曾拒绝过时只有设置页能恢复（见 refreshRecordAuth）
    this.refreshRecordAuth()
    // 档案解析已由上面的 prefetchElder() 发起，这里不再重复请求
    this.loadConsent()
    this.loadSpeechSettings()
  },

  // 语音播报开关（后台管理端可改）：进页面查一次 { ttsEnabled, ttsReady }。
  // 三态取舍：
  //   off  —— 后台关掉：页面不出现「听一遍」，回答只给文字（老人自己看/家人念）
  //   tts  —— 开关开 + 服务端配好语音合成：真播报（自动播一次 + 可重播）
  //   text —— 开关开但服务端没配合成：保留原来的文字稿，并如实说明还没接入
  // 接口失败按 text 处理：宁可退回文字稿，也不能让页面直接没有「听一遍」。
  loadSpeechSettings() {
    api.app.settings().then((res) => {
      if (this.unloaded) return
      const enabled = !res || res.ttsEnabled !== false
      const ready = !!(res && res.ttsReady)
      this.setData({ speechMode: enabled ? (ready ? 'tts' : 'text') : 'off' })
    }, () => {
      if (!this.unloaded) this.setData({ speechMode: 'text' })
    })
  },

  // 方言选择在识别页（设计稿 page-2），本页每次显示都重读一次，改完切回来就是新值；
  // 同时重新核对「当前家人」：家人可能趁这段时间把档案删了（t5 F-R1）
  onShow() {
    const dialect = storage.get(DIALECT_KEY, 'mandarin') === 'dialect' ? 'dialect' : 'mandarin'
    if (dialect !== this.data.dialect) this.setData({ dialect: dialect })
    this._elderVerified = false
    // 从设置页/隐私页回来时权限可能已经变了，重新读一次（否则会一直以为被拒）
    this.refreshRecordAuth()
    return this.ensureElder()
  },

  // 当前家人（t1 F1 / t2 P3 / t5 F-R1）：不写死演示档案，也不信「非空就有效」——
  // options / currentElder 给的值可能是**已经失效**的（那位家人的档案被删了）：
  //   · 值还在列表里            → 用它；
  //   · 值不在列表里（曾选中、如今已删）→ 清掉脏值并标 noElder，如实说「没找到您的档案」；
  //   · 从来没有选中过（冷启动 / 首次进入）→ 取列表第一条（pick 会落库）。
  // 预取档案 + 去重：同一时刻只发一次 elder.list，
  // 页面打开就开始，用户按住说话时通常已经好了（冷启动最明显）
  prefetchElder() {
    if (this._elderVerified) return Promise.resolve(this.elderId)
    if (this._elderPromise) return this._elderPromise
    const that = this
    this.setData({ preparing: true })
    this._elderPromise = this.ensureElder().then(
      function (id) {
        that._elderPromise = null
        if (!that.unloaded) that.setData({ preparing: false })
        that.loadContacts(id)
        return id
      },
      function (err) {
        that._elderPromise = null
        if (!that.unloaded) that.setData({ preparing: false })
        throw err
      }
    )
    // 预取失败不要变成未处理的 Promise 拒绝（真正的失败会在提问那一步如实暴露）
    this._elderPromise.catch(function () {})
    return this._elderPromise
  },

  ensureElder() {
    if (this._elderVerified) return Promise.resolve(this.elderId)
    return api.elder.list().then(
      (res) => {
        if (this.unloaded) return ''
        const list = (res && res.list) || []
        const wanted = this.elderId || currentElder.get()
        const hit = wanted
          ? list.filter(function (item) { return item && item.id === wanted })[0]
          : null
        this._elderVerified = true
        if (hit) {
          this.elderId = hit.id
          currentElder.set(hit.id)
          this.setData({ elderId: hit.id, noElder: false, needLogin: false })
          return this.elderId
        }
        if (wanted) {
          this._staleElderId = wanted
          currentElder.clear()
        }
        const elder = wanted ? null : currentElder.pick(list)
        this.elderId = elder ? elder.id : ''
        this.setData({
          elderId: this.elderId,
          noElder: !this.elderId,
          needLogin: false,
          // 没有档案时也要收掉"读取中"：否则老人点「打给家人」会一直听到"正在读取…"
          contactsLoaded: true
        })
        return this.elderId
      },
      // 核对失败要分开看：
      //   · 未登录（guest/401）→ 这是"没有身份"，不是网络问题，必须说清并给登录入口；
      //   · 其它失败 ≠ 没有档案（t1 F6 红线）：不标 noElder，按已知 id 继续，
      //     让真正的网络失败在提问那一步如实暴露出来。
      function (err) {
        if (err && (err.guest || err.statusCode === 401)) {
          this.setData({ noElder: true, needLogin: true, contactsLoaded: true })
          return ''
        }
        return this.elderId || ''
      }.bind(this)
    )
  },

  // 空态上的「微信登录」：未登录时先有身份，才谈得上被家人加进来
  onLogin() {
    router.navigateTo('/pages/consent/login')
  },

  // 空态上的「输入配对码」：老人自己加入家庭（2026-10-26，与今日用药页对齐）
  onJoinFamily() {
    router.navigateTo('/pages/mine/join')
  },

  // 空态上的「再试一次」：家人可能刚建好档，必须清缓存重新核对
  onRetryElder() {
    this._elderVerified = false
    this.elderId = currentElder.get() || ''
    return this.ensureElder()
  },

  // 麦克风授权（F-F02）：未授权时语音入口降级为「点现成的问题」，
  // 不弹系统授权框、不打断问答（拒绝必须有可走通的降级路径）。
  loadConsent() {
    api.consent.policy().then(
      (policy) => {
        const mic = ((policy && policy.scopes) || []).filter(function (s) {
          return s.key === 'mic'
        })[0]
        this.micDecline = (mic && mic.decline) || ''
      },
      function () {}
    )
    api.consent.state().then(
      (state) => {
        const mic = ((state && state.items) || []).filter(function (s) {
          return s.key === 'mic'
        })[0]
        if (!this.unloaded) this.setData({ micGranted: !!(mic && mic.granted) })
      },
      function () {}
    )
  },

  onUnload() {
    this.unloaded = true
    this.holding = false
    // 插件路径：录音由插件管理器持有，**离页必须显式停**，
    // 否则麦克风会一直录到 60 秒上限（老人已经离开页面却还在录，既费电也不合规）
    if (this.data.recording && this.asrMode === 'plugin' && this.siManager && typeof this.siManager.stop === 'function') {
      try { this.siManager.stop() } catch (err) { /* 停不掉也不能影响离页 */ }
    }
    if (this.data.recording && this.recorder) this.recorder.stop()
    // 转发目标置空：插件回调（可能晚到）不再打到已销毁的页面上
    if (siCurrentPage === this) siCurrentPage = null
    // 录音管理器是单例：不注销监听器的话，每进出本页一次就多挂一对回调（t2 P9，实测 5 次 1→6）
    if (this.recorder) {
      if (typeof this.recorder.offStop === 'function') this.recorder.offStop(this.onRecorderStop)
      if (typeof this.recorder.offError === 'function') this.recorder.offError(this.onRecorderError)
    }
    if (this.listenTimer) clearTimeout(this.listenTimer)
    if (this.scrollTimer) clearTimeout(this.scrollTimer)
    if (this.speakTimer) clearTimeout(this.speakTimer)
    // 识别兜底定时器与「听一遍我刚才说的」播放器也要回收（2026-11-03）：
    // 前者会在页面销毁后再 setData，后者会让录音在离开页面后继续播。
    this.clearAsrBusy()
    if (this._player && typeof this._player.destroy === 'function') {
      try { this._player.destroy() } catch (err) { /* 销毁失败不影响离页 */ }
      this._player = null
    }
    // 语音播报：离页必须停 —— 老人已经离开页面，声音还在响会吓人，也费电
    tts.release()
    tip.clear(this)
  },

  // 切到别的页面（含锁屏/切后台）也停播：回来再看时重新点「听一遍」即可
  onHide() {
    // 切后台/锁屏/来电时 touchend 不会再来：必须主动收麦（2026-11-03 修）。
    // 否则老人以为已经离开，麦克风还在录到 60 秒上限。
    this.holding = false
    if (this.data.recording) {
      try {
        if (this._recEngine === 'plugin' && this.siManager && typeof this.siManager.stop === 'function') {
          this.siManager.stop()
        } else if (this.recorder && typeof this.recorder.stop === 'function') {
          this.recorder.stop()
        }
      } catch (err) { /* 停不掉也别让页面挂掉 */ }
      this.stopRecTicker()
      this.clearAsrBusy()
      this.setData({ recording: false, pressFeedback: false })
    }
    // 离开页面时把"500ms 后自动播报"的定时器也清掉：否则跳到别的页/锁屏后突然出声
    if (this.speakTimer) { clearTimeout(this.speakTimer); this.speakTimer = null }
    if (this.data.speaking) {
      tts.stop()
      this.setData({ speaking: false })
    }
  },

  // 回答出现后把它滚进视野。
  // 为什么需要：回答卡片在页面中部，可它在答案出现前不存在——
  // 上面的「识别结果」「打字框」都很高，答案一渲染往往落在屏幕外，
  // 老人刚问完看着还是空白，得自己往回滚才知道答了。
  // 用 scroll-into-view 而不是 pageScrollTo：后者滚的是整页，会连提问气泡一起推走。
  scrollToAnswer() {
    if (this.unloaded) return
    if (this.scrollTimer) clearTimeout(this.scrollTimer)
    // 等一帧，确保回答已渲染、拿到真实高度
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null
      if (this.unloaded) return
      if (typeof wx.pageScrollTo !== 'function') return
      const query = wx.createSelectorQuery ? wx.createSelectorQuery() : null
      if (!query) return
      query
        .select('.answer-card')
        .boundingClientRect((rect) => {
          if (this.unloaded) return
          if (!rect || !rect.height) return
          const info = wx.getSystemInfoSync ? wx.getSystemInfoSync() : null
          const screenHeight = (info && info.windowHeight) || 0
// 顶边已经完整露出来了就不动它，免得多余的滚动让人晕
if (rect.top > 0 && rect.top < screenHeight - 40) return
          wx.pageScrollTo({
            scrollTop: Math.max(0, rect.top - 24),
            duration: 220
          })
        })
        .exec()
    }, 60)
  },

  startAsrBusy() {
    const sec = Math.max(1, this.data.recSeconds || 1)
    this.setData({ asrBusy: true, asrBusyText: '已录 ' + sec + ' 秒，正在识别您的话…' })
    if (this._asrTimer) clearTimeout(this._asrTimer)
    // 慢网时别让人以为卡死：6 秒后换一句话，说明还在等
    this._asrTimer = setTimeout(() => {
      this._asrTimer = null
      if (!this.data.asrBusy) return
      this.setData({ asrBusyText: '还在识别，网络可能有点慢…' })
    }, 6000)
  },

  clearVoiceBlocked() {
    // 两件事分开处理（2026-11-03 修）：`voiceBlocked` 是"这一屏要不要显示失败提示"，
    // 每次进页面都重置为 false；`asr_fail` 是给子女端看的"本机语音识别失败过"的持久标记。
    // 旧写法拿 voiceBlocked 当前置条件 —— 于是每次重进页面后再识别成功，这句都提前 return，
    // 标记永远删不掉，子女在「AI 与数据」页长期看到一条已经不符合事实的提示。
    if (storage.get('asr_fail')) storage.remove('asr_fail')
    if (this.data.voiceBlocked) this.setData({ voiceBlocked: false, voiceBlockedText: '' })
  },

  clearAsrBusy() {
    if (this._asrTimer) {
      clearTimeout(this._asrTimer)
      this._asrTimer = null
    }
    if (this.data.asrBusy) this.setData({ asrBusy: false, asrBusyText: '' })
  },

  // 「听一遍我刚才说的」：证明麦克风/录音真的工作，而不是靠一句"已识别"。
  onPlayLastAudio() {
    const audio = this.data.lastAudio
    if (!audio || !audio.path) {
      tip.show(this, '这次没有录到声音，请按住话筒再说一遍', 'warn')
      return
    }
    try {
      if (this._player) {
        this._player.stop()
        this._player.destroy()
        this._player = null
      }
      const player = wx.createInnerAudioContext()
      player.src = audio.path
      player.onEnded(() => { this._playing = false })
      player.onError(() => {
        this._playing = false
        tip.show(this, '这段录音放不出来，请再说一遍', 'warn')
      })
      this._player = player
      this._playing = true
      player.play()
      tip.show(this, '正在放您刚才说的话…', 'info')
    } catch (err) {
      tip.show(this, '放不出来，请再说一遍', 'warn')
    }
  },

  // 语音识别接入状态（2026-10-28）：只读一次、失败就保持"未知"不显示提示。
  // 未接入时页面会明说"听不出您说的话"，而不是让老人对着一句固定演示文字发懵。
  loadAsrState() {
    api.ai.status().then(
      (st) => {
        if (this.unloaded) return
        this.setData({ asrReady: !!(st && st.asr && st.asr.ready) })
      },
      function () { /* 读不到就保持未知 */ }
    )
  },

  // 触觉反馈：按下/结束各轻震一次（老人靠触觉确认"点到了"，比只变个颜色可靠）
  buzz(type) {
    if (typeof wx === 'undefined' || typeof wx.vibrateShort !== 'function') return
    try { wx.vibrateShort({ type: type || 'light', fail: function () {} }) } catch (err) { /* 不影响主流程 */ }
  },

  // 停掉录音秒数跳动的计时器（所有 recording→false 的路径都要调，防止离页后仍跑）
  stopRecTicker() {
    if (this._recTicker) {
      clearInterval(this._recTicker)
      this._recTicker = null
    }
  },

  setupRecorder() {
    const that = this
    this.recorder = wx.getRecorderManager()
    // 回调存成具名引用：onUnload 里要按同一个引用注销（见上）
    this.onRecorderStop = function (res) {
      if (that.unloaded) return
      that.setData({ recording: false })
      const duration = Math.max(1, Math.round((res && res.duration ? res.duration : 0) / 1000))
      // 真 ASR 必须拿到音频本身：录音管理器只给一个临时文件路径，
      // 后端读不到小程序沙盒里的文件，所以把音频读成 base64 一起发上去。
      // 读不到音频时仍按老路径发（时长），让后端决定是转写还是走兜底。
      that.askVoice(duration, (res && res.tempFilePath) || '')
    }
    this.onRecorderError = function () {
      if (that.unloaded) return
      // 被来电/微信语音抢麦时只回调 onError、不回调 onStop：
      // 不清 busy 的话「正在识别您的话…」会一直挂在屏幕上（2026-11-03 修）
      that.clearAsrBusy()
      that.setData({ recording: false, pressFeedback: false })
      tip.show(that, '没听清，请再点一次话说一遍；也可以在下面打字问', 'warn')
    }
    this.recorder.onStop(this.onRecorderStop)
    this.recorder.onError(this.onRecorderError)
  },

  // 语音识别：**优先用微信官方「同声传译」插件**（wechatSI），装不上就回落服务端 ASR。
  //
  // 为什么优先插件：
  //   · 免费 —— 官方插件不收费，不需要任何第三方 ASR 的 key；
  //   · 隐私更干净 —— 音频在**微信侧**转文字，不经过任何第三方 AI 服务商
  //     （因此启用插件时，《用户隐私保护指引》的"第三方共享"一栏**不必**列语音服务商）；
  //   · 少一条链路 —— 不用把录音读成 base64 上传，弱网下更稳。
  // 代价：方言支持弱于 SenseVoice（方言提问的用户仍可走服务端 ASR，见下）。
  //
  // 回落规则（很重要，别改成"只用插件"）：
  //   · 后台没添加插件、或 app.json 没声明 → requirePlugin 抛错 → asrMode='server'，
  //     行为与从前完全一致（录音 → base64 → api.ask.voice）；
  //   · 插件识别出空文字 → 也退回服务端 ASR（老人说话轻、环境吵时经常发生）；
  //   · 想强制走服务端（例如配了支持方言的 SenseVoice）→ 把 asrMode 直接置 'server' 即可。
  setupRecognition() {
    this.asrMode = 'server'
    let plugin = null
    try {
      // 测试桩/未声明插件时这里会抛 ReferenceError → 由 catch 兜住
      plugin = requirePlugin('WechatSI')
    } catch (err) {
      plugin = null
    }
    if (!plugin || typeof plugin.getRecordRecognitionManager !== 'function') return false
    const manager = plugin.getRecordRecognitionManager()
    if (!siManagerRef) siManagerRef = manager
    // 绑定只做一次；每次进页面只把"当前页"指过来（见模块级注释）
    siCurrentPage = this
    if (!siBound) {
      siManagerRef.onRecognize(siForward('handleSiRecognize'))
      siManagerRef.onStop(siForward('handleSiStop'))
      siManagerRef.onError(siForward('handleSiError'))
      siBound = true
    }
    this.siManager = siManagerRef
    this.asrMode = 'plugin'
    return true
  },

  // 插件实时片段：目前不展示（页面上已有"正在听"的录音态），最终结果以 handleSiStop 为准。
  // 这个方法必须存在：siForward 按方法名转发，缺了它这一段回调就被丢掉。
  handleSiRecognize() {},

  // 插件给出最终文字：走**既有的文字问答链路**（真 AI + 档案上下文 + 拒答闸门口径完全一致）。
  // 识别为空（老人说话轻、环境吵）时退回服务端 ASR，而不是直接报错。
  handleSiStop(res) {
    this.setData({ recording: false })
    const text = String((res && res.result) || '').trim()
    const duration = Math.max(1, Math.round(((res && res.duration) || 0) / 1000) || 1)
    if (text) {
      this.submitQuestion(text, true)
      return
    }
    this.askVoice(duration, (res && res.tempFilePath) || '')
  },

  handleSiError() {
    this.clearAsrBusy()
    this.setData({ recording: false, pressFeedback: false })
    tip.show(this, '没听清，请再点一次话说一遍；也可以在下面打字问', 'warn')
  },

  // 临时音频文件 → base64。
  // 失败**不打断提问**：返回空串，askVoice 仍会把时长发上去，
  // 由后端决定走真 ASR 还是兜底转写（比直接报错让老人重说一遍友好）。
  readAudioBase64(tempFilePath) {
    if (!tempFilePath || typeof wx.getFileSystemManager !== 'function') {
      return Promise.resolve('')
    }
    return new Promise(function (resolve) {
      let settled = false
      const finish = function (value) {
        if (settled) return
        settled = true
        resolve(value)
      }
      // 兜底：个别基础库版本在读失败时不回调，卡住比报错更难排查
      setTimeout(function () { finish('') }, 3000)
      wx.getFileSystemManager().readFile({
        filePath: tempFilePath,
        encoding: 'base64',
        success(res) {
          finish(res && res.data ? String(res.data) : '')
        },
        fail() {
          finish('')
        }
      })
    })
  },

  // 读一次**系统**麦克风权限。与"隐私同意"是两件事：
  // consent 说"我同意录音了"，authSetting 说"微信允许这个能力调麦克风"——后者为 false
  // （曾拒绝过）时 `wx.authorize` 不再弹窗，只有设置页能打开，所以要把这个状态记下来，
  // 让语音入口的「去开启」指向 wx.openSetting（见 onVoiceHold）。
  refreshRecordAuth() {
    if (typeof wx.getSetting !== 'function') return
    const that = this
    wx.getSetting({
      success(res) {
        if (that.unloaded) return
        const v = (res && res.authSetting) ? res.authSetting['scope.record'] : undefined
        that.micBlocked = (v === false)
        if (that.micBlocked) that.setData({ micGranted: false })
      }
    })
  },

  // 按住说话 / 松手识别（设计稿 page-3 的交互口径）
  onVoiceHold() {
    // 说话前先停播报：喇叭还在响时录音，会把播报声一起录进去（识别结果会串）
    if (this.data.speaking) {
      tts.stop()
      this.setData({ speaking: false })
    }
    if (!this.data.micGranted) {
      const that = this
      wx.showModal({
        title: '语音已关闭',
        content: (this.micDecline || '麦克风授权未开启，语音提问暂时不可用。') + '可以点下面的问题继续问。',
        confirmText: '去开启',
        cancelText: '点问题问',
        success(res) {
          if (!res.confirm) return
          // 曾拒绝过麦克风时 `wx.authorize` 不会再弹窗，**只有系统设置页能重新打开开关**，
          // 所以这里必须走 openSetting（此前只跳隐私页，跳过去也开不了，用户会一直卡住）。
          if (that.micBlocked && typeof wx.openSetting === 'function') {
            wx.openSetting({
              success(s) {
                const ok = !!(s && s.authSetting && s.authSetting['scope.record'])
                if (ok) that.setData({ micGranted: true })
              }
            })
            return
          }
          router.navigateTo('/pages/consent/privacy')
        }
      })
      return
    }
    if (this.data.voiceBlocked) {
      const that2 = this
      wx.showModal({
        title: '语音暂时不可用',
        content: '语音暂时用不了，可以先点下面的问题，或在下面打字问。',
        confirmText: '知道了',
        showCancel: false,
        success() { that2.closeTyping && that2.closeTyping() }
      })
      return
    }
    if (this.data.recording) return
    const that = this
    // 按下立刻给反馈（2026-10-27）：authorize 是异步回调，等它回来按钮才变样，
    // 真机上会有半秒"按了没反应"。先按压态 + 轻震，录音真正开始后切"正在听"。
    this.setData({ pressFeedback: true })
    this.buzz('light')
    // 隐私授权前置（合规/审核）：麦克风属隐私接口，未同意《用户隐私保护指引》时真机会直接失败。
    // 老基础库/工具链桩环境没有这些 API → withPrivacy 同步放行，页面行为不变。
    privacy.withPrivacy(
      '语音问药要用到麦克风，只用来听懂您说的话，不会用在别处。',
      function () { that.startVoiceRecord() },
      function () { tip.show(that, '需要先同意隐私授权，才能用语音问药', 'warn') }
    )
  },

  startVoiceRecord() {
    const that = this
    this.holding = true
    wx.authorize({
      scope: 'scope.record',
      success() {
        // 松手早于授权回调：这时已经不该再开录音了，否则会一直录到 60 秒上限
        if (!that.holding) return
        // 方言模式必须走服务端 ASR：同声传译插件只认普通话，硬用会把方言听错
        that._recEngine = (that.asrMode === 'plugin' && that.siManager && that.data.dialect !== 'dialect') ? 'plugin' : 'server'
        if (that._recEngine === 'plugin') {
          // 插件自己录音并实时转写（普通话，音频不出微信、零费用）
          that.siManager.start({ duration: 60000, lang: 'zh_CN' })
        } else {
          that.recorder.start({
            duration: 60000,
            format: 'mp3',
            sampleRate: 16000,
            numberOfChannels: 1,
            encodeBitRate: 48000
          })
        }
        that.setData({ recording: true, pressFeedback: false, recSeconds: 0 })
        // 秒数每秒 +1：数字在动，老人才看得出"它正在听"
        that.stopRecTicker()
        that._recSec = 0
        that._recTicker = setInterval(function () {
          if (that.unloaded) { that.stopRecTicker(); return }
          that._recSec = (that._recSec || 0) + 1
          that.setData({ recSeconds: that._recSec })
        }, 1000)
      },
      fail() {
        that.setData({ pressFeedback: false })
        tip.show(that, '请允许使用麦克风，才好听见您说话', 'warn')
      }
    })
  },

  onVoiceRelease() {
    this.holding = false
    this.stopRecTicker()
    if (!this.data.recording) {
      // 轻点（不是按住）：没录到任何东西。以前这里直接 return，按钮一直停在"按下"的深色态，
      // 老人不知道发生了什么（2026-11-03 修）：复位 + 说清楚要按住。
      if (this.data.pressFeedback) {
        this.setData({ pressFeedback: false })
        tip.show(this, '请按住话筒说话，说完再松手', 'warn')
      }
      return
    }
    // 松手的第一时间就让用户看到"我在处理了"：录音已结束、识别还没回来的那 1–3 秒
    // 以前页面上什么都没有，看起来就像"没成功"
    this.startAsrBusy()
    // 必须按"这次实际是谁在录"来停：方言模式虽然装插件，录音走的是 recorder，
    // 之前只看 asrMode 就 stop 插件并 return → recorder 一直录到 60 秒上限（2026-11-02 修）
    if (this._recEngine === 'plugin' && this.siManager) {
      // 松手即停，插件随后回调 onStop 给出最终文字
      this.siManager.stop()
      return
    }
    this.recorder.stop()
  },

  // 语音提问：先把录音读成 base64，再连同方言一起发给后端。
  // 后端配了 ASR 就真转写 + LLM 作答；没配则由后端回落演示转写（响应里 source 会说明）。
  askVoice(duration, tempFilePath) {
    const that = this
    this.lastAsk = { kind: 'voice' }
    this.setData({ asking: true, askFailed: false })
    // 录音时长留底：音频读不出来时仍要能把问题发出去
    const readAudio = this.readAudioBase64(tempFilePath)
      .catch(function () { return '' })

    readAudio.then(function (audioBase64) {
      if (that.unloaded) return
      return that.prefetchElder().then(function (elderId) {
        if (that.unloaded) return
        if (!elderId) {
          // sending 也要归位，否则输入区的发送键会一直灰着（这条分支不走 failAsk）
          that.setData({ asking: false, sending: false })
          tip.show(that, that.data.needLogin
            ? '还没有登录：登录后家里人才能把您加进来'
            : '还没有加入家庭：请家里人建好档案后把您加进来', 'warn')
          return
        }
        // 语音问天气时也要能带上位置：**已授权才取**（不弹窗），
        // 没授权就不带，由后端转写后判断"是天气但没位置"并如实说不知道。
        location.getIfAuthorized().then(function (pos) {
          if (that.unloaded) return
          const payload = {
            elderId: elderId,
            duration: duration,
            audioBase64: audioBase64 || '',
            dialect: that.data.dialect
          }
          if (pos) payload.location = pos
          api.ask.voice(payload).then(
            function (res) { that.renderAnswer(res, true) },
            // 失败要说出来，并留在页面上等人重试（此前只是把 asking 收掉，页面毫无反应）
            function (err) { that.failAsk(err) }
          )
        })
      })
    })
  },

  // 失败分流（t1 F9）：授权已撤回（40301）不是网络问题，说「等会儿再试」是假出路，
  // 老人会一直点；这时把服务端原话摆出来并给一条去重新同意的路。
  failAsk(err) {
    if (this.unloaded) return
    this.clearAsrBusy()
    const revoked = isAuthRevoked(err)
    const msg = String((err && err.message) || '')
    // 失败横幅要**说清是哪种失败**：文案错配会让老人一直重试一件不可能成功的事
    // （例如语音识别服务余额不足，重试一万次也不会好）。
    // 只按"服务不可用"分类，**不把账单/配置类原文摆给用户**（2026-10-28 用户要求）。
    // 记录也只存标记，不存服务商原文 —— 那些属于内部信息。
    const serviceDown = (err && err.code === 'ASR_UNAVAILABLE') || /语音暂时用不了/.test(msg)
    const explain = serviceDown
      ? '语音暂时用不了，先点下面的问题或打字问'
      : '这回没问上，等会儿再问一次'
    if (serviceDown) {
      storage.set('asr_fail', { at: Date.now(), code: 'ASR_UNAVAILABLE' })
    }
    this.setData({
      asking: false,
      // 失败也要放开发送键：留着置灰的话老人只会看到「按钮按不动」，不知道要重试
      sending: false,
      askFailed: !revoked,
      failText: explain,
      voiceBlocked: serviceDown,
      voiceBlockedText: serviceDown ? '语音暂时用不了' : '',
      authRevoked: revoked,
      authText: revoked ? (msg || '健康信息授权已撤回，AI 回答已停用。') : ''
    })
  },

  onGoPrivacy() {
    router.navigateTo('/pages/consent/privacy')
  },

  onExample(e) {
    this.submitQuestion(e.currentTarget.dataset.q)
  },

  // ===== 打字提问（用户要求新增）=====
  // 展开/收起输入区。收起时顺手清掉没发出去的草稿：
  // 下次再展开还留着半句话，很容易被误当成「刚才那句」直接发出去。
  onToggleTyping() {
    if (this.data.sending) return
    if (this.data.typing) {
      this.setData({ typing: false, inputText: '' })
      return
    }
    this.setData({ typing: true })
  },

  onInput(e) {
    this.setData({ inputText: String((e && e.detail && e.detail.value) || '') })
  },

  // 点「发送」：直接发。不加二次确认弹层——老人点了发送就是想发，
  // 再弹一个「确定要问吗」只会让人多点一下屏幕（真要防误发，靠发送后按钮置灰就够了）。
  onSend() {
    if (this.data.sending) return
    const question = String(this.data.inputText || '').trim()
    if (!question) {
      tip.show(this, '请先写下想问的话', 'info')
      return
    }
    if (this.data.asking) {
      tip.show(this, '正在问上一个问题，请稍等', 'info')
      return
    }
    // 老人端键盘输入埋点（F-F05「老人端键盘输入次数」的分母来源）：
    // 只上报「在哪个页面输入了 1 次」，不采输入内容（config.TRACK 的敏感键闸门会再拦一层）。
    track.kbInput('ask')
    this.setData({ sending: true })
    this.submitQuestion(question)
  },

  // 输入区清掉并收起（发送成功或页面卸载时调用）
  closeTyping() {
    if (!this.data.typing && !this.data.inputText) return
    this.setData({ typing: false, inputText: '', sending: false })
  },

  // 常用指令四宫格（设计稿 page-3）：同样走「选择式提问」这条既有路径，不新增接口
  onQuick(e) {
    this.submitQuestion(e.currentTarget.dataset.q)
  },

  // fromVoice=true 表示这句话是**说**出来的（插件转写或语音兜底），页面据此按语音态展示；
  // 文字输入与常用问题仍不传（默认 false），既有调用点行为不变。
  submitQuestion(question, fromVoice) {
    const q = String(question || '').trim()
    if (!q) {
      tip.show(this, '点上面一个问题，或点话筒说', 'info')
      return
    }
    if (this.data.asking) return
    const that = this
    this.lastAsk = { kind: 'text', question: q }
    if (this.data.preparing) tip.show(this, '正在准备，马上就好…', 'info')
    this.setData({ asking: true, askFailed: false, authRevoked: false })
    this.prefetchElder().then((elderId) => {
      if (that.unloaded) return
      if (!elderId) {
        // sending 也要归位，否则输入区的发送键会一直灰着（这条分支不走 failAsk）
        that.setData({ asking: false, sending: false })
        tip.show(that, '还没有加入家庭：请家里人建好档案后把您加进来', 'warn')
        return
      }
      // 天气类问题才去取定位（2026-10-29 用户要求）：
      //   · 取到 → 把坐标一并发上去，模型才可能给出当地天气；
      //   · 取不到（没开定位/拒绝）→ 明确告诉后端 denied，由后端回答
      //     "没开定位，所以不知道天气"，绝不编造天气。
      const weather = location.asksWeather(q)
      const locating = weather ? location.getOnce() : Promise.resolve(undefined)
      locating.then(function (pos) {
        if (that.unloaded) return
        const payload = { elderId: elderId, question: q }
        if (weather) {
          if (pos) payload.location = pos
          else payload.locationDenied = true
        }
        api.ask.text(payload).then(
          function (res) { that.renderAnswer(res, !!fromVoice) },
          function (err) { that.failAsk(err) }
        )
      })
    }).catch(function (err) {
      // 预取档案失败（弱网/未登录）：asking 一定要收回来，
      // 否则页面常驻「正在问，请稍等…」，所有提问入口都被 asking 守卫吞掉（2026-11-02）
      if (that.unloaded) return
      that.setData({ asking: false, sending: false })
      tip.show(that, (err && err.message) || '这回没连上，等会儿再问一次', 'warn')
    })
  },

  // 常用指令里的「重说一遍」与网络横幅上的「再试一次」共用：文字提问就重问同一句，
  // 语音没法重放，就请老人再按住说一遍（不能什么都不发生）
  onRetryAsk() {
    if (this.data.asking) return
    const last = this.lastAsk
    if (last && last.kind === 'text' && last.question) {
      this.submitQuestion(last.question)
      return
    }
    this.setData({ askFailed: false })
    tip.show(this, '再说一遍：按住话筒，或点下面一个问题', 'info')
  },

  renderAnswer(res, fromVoice) {
    // 页面已经销毁（老人问完就退出）：AI 20 秒后才回来，不能再 setData（2026-11-03）
    if (this.unloaded) return
    const kind = res && res.answerType && ANSWER_KINDS.indexOf(res.answerType) > -1
      ? res.answerType : 'refer_child'
    const answer = (res && res.answer) || ''
    if (!answer) {
      this.setData({ asking: false, sending: false })
      // 识别中状态必须一起收掉，否则"正在识别您的话…"会一直挂着（2026-11-02）
      this.clearAsrBusy()
      this.clearVoiceBlocked && this.clearVoiceBlocked()
      tip.show(this, '没听懂，您可以再问一次', 'warn')
      return
    }
    this.clearAsrBusy()
    this.clearVoiceBlocked()
    this.setData({
      asking: false,
      askFailed: false,
      authRevoked: false,
      // 问题问出来了就把输入区收起并清空：草稿留着会被误当成「还没发出去」再发一次
      sending: false,
      answer: {
        kind: kind,
        // AI 回答要有醒目标识（用户要求：把「这是 AI」大字提示出来）—— 这是唯一保留的标识
        fromAI: kind === 'ai' || !!(res && res.fromAI),
        answer: answer,
        // 演示转写（后端 notice 非空）时**不要把固定的演示句当成"您说"**：
        // 老人看到"您说：今天早上八点该吃什么药"会以为自己被听错了（2026-10-28）
        transcript: (fromVoice && res.transcript && !res.notice) ? res.transcript : '',
        disclaimer: res.disclaimer || '',
        demo: !!(res && res.notice),
        // voice=true 表示这条回答来自语音输入；配合 demo 就能区分
        // 「微信/云端真的听懂了」还是「演示转写」
        voice: !!fromVoice,
        fromPlugin: !!fromVoice && this.asrMode === 'plugin',
        notice: (res && res.notice)
          ? '现在还没有接入语音识别，听不出您说的话。可以点下面的问题，或在下面打字问。'
          : ''
      }
    })
    if (!(fromVoice || (res && res.transcript))) this.closeTyping()
    // 回答可能在视口之外（它在页面中部，之前并不存在），滚进来让人一眼看见
    this.scrollToAnswer()
    // 自动播报（后台开关开着、服务端也配好了语音合成时）：老人不用自己找按钮。
    // 延迟半秒等渲染与滚动先完成；离页 / 换一条回答都会清掉这个定时器。
    if (this.data.speechMode === 'tts' && this.data.answer && this.data.answer.fromAI) {
      if (this.speakTimer) clearTimeout(this.speakTimer)
      this.speakTimer = setTimeout(() => {
        this.speakTimer = null
        if (this.unloaded) return
        this.speakAnswer()
      }, 500)
    }
  },

  // 「点一下听一遍」（F-C06）：播报首句必须是 T5 固定字符串，随后播报回答正文（文字与播报一致）。
  // M1 没有接入真实 TTS：面板里如实写明「以下为文字播报稿」，不承诺「已经念给您听」——
  // 按钮文案与面板说明必须一致，否则就是对老人说假话（t1 F17）。
  onListen() {
    if (!this.data.answer) return
    // 后台把语音播报关了：按钮本来就不显示，这里再挡一次（防止旧页面状态残留）
    if (this.data.speechMode === 'off') return
    // 真播报：点一下听 / 再点一下停
    if (this.data.speechMode === 'tts') {
      if (this.data.speaking) {
        tts.stop()
        this.setData({ speaking: false })
        return
      }
      this.speakAnswer()
      return
    }
    // 基础版（文字稿）：沿用原行为——展开大字稿，6 秒后收起
    if (this.data.listening) {
      this.setData({ listening: false })
      return
    }
    this.setData({ listening: true, listenText: this.data.answer.answer })
    if (this.listenTimer) clearTimeout(this.listenTimer)
    this.listenTimer = setTimeout(() => {
      this.setData({ listening: false })
    }, 6000)
  },

  // 播报当前回答（真语音）。失败不静默：停掉"播报中"状态，用大字提示条说明，
  // 并让文字稿面板保持可见——老人至少能看到答案，而不是按了半天没动静。
  speakAnswer() {
    const answer = this.data.answer
    if (!answer || !answer.answer) return
    if (this.speakTimer) {
      clearTimeout(this.speakTimer)
      this.speakTimer = null
    }
    if (this.data.speaking) tts.stop()
    this.setData({ speaking: true, listening: false, listenText: answer.answer })
    tts.speak(answer.answer, {
      onEnd: () => {
        if (!this.unloaded) this.setData({ speaking: false })
      },
      onError: () => {
        if (this.unloaded) return
        this.setData({ speaking: false, listening: true })
        tip.show(this, '语音暂时播不出来，文字稿在下面', 'warn')
        // 15 秒后收起文字稿，避免一直占着屏幕
        if (this.listenTimer) clearTimeout(this.listenTimer)
        this.listenTimer = setTimeout(() => {
          if (!this.unloaded) this.setData({ listening: false })
        }, 15000)
      }
    })
  },

  // 急症固定按钮（F-B02）：直接拨打 120，不做症状追问、不做判断
  // 拉一次联系人（只读，失败静默：没有号码时按钮会引导去找家人）
  loadContacts(elderId) {
    if (!elderId) return
    const that = this
    api.elder.get(elderId).then(function (elder) {
      if (that.unloaded) return
      that.setData({ contacts: (elder && elder.contacts) || [], contactsLoaded: true, contactsFailed: false })
    }, function () {
      // 读失败也必须收掉"正在读取…"（2026-11-03 修）：旧写法静默，
      // 老人点「打给家人」只会看到「正在读取家人的电话，稍等一下…」永远等下去。
      if (that.unloaded) return
      that.setData({ contactsLoaded: true, contactsFailed: true })
    })
  },

  // 「打给家人」：有联系人直接拨（先确认），没有就说清去哪加
  onCallFamily() {
    // 联系人还没读回来时不要误报"还没填"——先告诉他稍等
    if (!this.data.contactsLoaded && !this.data.preparing) {
      tip.show(this, '正在读取家人的电话，稍等一下…', 'info')
      return
    }
    // 读失败 ≠ 没填号码（2026-11-03）：旧写法会一直停在"正在读取"，没有出口
    if (this.data.contactsFailed) {
      tip.show(this, '没读到家人的号码，可能是网络不好：请家人在「我的」里再填一次', 'warn')
      return
    }
    const first = (this.data.contacts || [])[0]
    if (!first || !first.phone) {
      wx.showModal({
        title: '还没有家人的电话',
        content: '请家里人在「档案」页填一个紧急联系人，之后这里就能一键拨通。',
        showCancel: false,
        confirmText: '知道了'
      })
      return
    }
    wx.showModal({
      title: '给' + (first.name || '家人') + '打电话？',
      content: '号码：' + first.phone,
      confirmText: '拨打',
      cancelText: '再想想',
      success(res) {
        if (res.confirm) wx.makePhoneCall({ phoneNumber: String(first.phone) })
      }
    })
  },

  onCall120() {
    wx.showModal({
      title: '现在打 120？',
      content: '确定要拨打急救电话 120 吗？',
      confirmText: '拨打',
      cancelText: '再想想',
      success(res) {
        if (res.confirm) wx.makePhoneCall({ phoneNumber: '120' })
      }
    })
  }
})

// 授权已撤回（服务端 40301）与一般网络失败要分开（t1 F9）
function isAuthRevoked(err) {
  if (!err) return false
  if (err.code === 40301) return true
  return /授权/.test(String(err.message || ''))
}
