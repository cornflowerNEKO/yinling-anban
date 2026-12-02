// pages/elder/photo —— 拍照/相册识药（M1 mock）+ 人工确认后入库
// 依赖契约：api.photo.recognize / api.medicine.create（docs/工程/工程基线.md §2）。
// 合规：T4 话术常驻识别结果顶部（策划书 11.2，逐字，见 photo.wxml）；
// 人工确认（逐条勾选）后才入库，不存在自动全选 / 一键全部保存（F-B03）；
// 低置信 <0.60 不展示候选（F-B04）；0.60–0.85 显示 T11 提示后仍须人工确认。
//
// 设计稿（《完整原型》page-2）：取景框 →「📷 拍照识别」→「问问这药」→「🎤 语音 · 方言切换」。
// 老人端零键盘是既有产品硬原则（D1：老人端键盘输入次数恒为 0），因此「问问这药」不给输入框，
// 改为在题干旁给一个 🎤 语音提问入口，复用语音页既有的「按住说话 / 选择式提问」路径（裁定 2）。
const api = require('../../api/index')
const photoSize = require('../../utils/photoSize')
const router = require('../../utils/router')
const currentElder = require('../../utils/currentElder')
const storage = require('../../utils/storage')
const tip = require('../../utils/tip')
const privacy = require('../../utils/privacy')
const track = require('../../utils/track')
const tts = require('../../utils/tts')
const dbVersion = require('../../utils/dbVersion')

const DIALECT_KEY = 'dialect'

Page({
  data: {
    elderId: '',
    phase: 'idle',          // idle | recognizing | done | saved | failed
    imgPath: '',
    items: [],
    missed: [],
    // 这一条识别是真AI 还是演示数据（后端回报 source）：
    // demoNotice 非空时页面必须显示出来——不能让演示候选被当成「真认出来了」
    source: '',
    demoNotice: '',
    selectedCount: 0,
    savedCount: 0,
    // 识别结果下面的「问问这药」问答块（设计稿 page-2）。
    // question 是当前气泡里显示的题干；inputText 是打字框里的草稿（用户要求新增输入框）。
    // history 存已问过的问题与回答：多问几轮时页面只留最后一问一答的话，
    // 老人往回翻才找得到自己刚才问过什么、答了什么。
    qa: {
      question: '这个药是干什么的？',
      asking: false,
      answer: '',
      fromAI: false,
      inputText: '',
      // 2026-10-29：回答必须说清"问的是哪个对象"——老人看不到前面的图/候选，
      // 只说"这个药"他不知道指的是哪一个。
      subjectLabel: '',
      photo: '',
      demo: false
    },
    qaHistory: [],
    // 语音播报（后台开关控制）：off/text/tts 三态，与问答页同一口径。
    // speakingKey 标记"当前正在播哪一条"（历史条目 h0/h1…，当前问答 cur），
    // 同一个键再点一次 = 停止。
    speechMode: 'text',
    speakingKey: '',
    // 「🎤 语音 · 方言切换」（设计稿 page-2 第三张卡，t3 F13）：选择结果落 storage，
    // 由语音页的「识别结果」行读取，两页共用同一个选择。
    dialect: 'mandarin',
    // 健康信息授权已撤回（服务端 40301）：要拿服务端原话说，并给一条真能走通的路
    authRevoked: false,
    authText: '',
    // 上传层错误（如 413照片太大）：与「没认出来」分开说，避免老人原样反复重拍
    sendError: '',
    // 一份档案都没有：如实说，不回落到写死的演示档案
    noElder: false,
    // 未登录 ≠ 没有档案（2026-10-28，与语音页同口径）
    needLogin: false,
    // 老人端大字提示（如「请先点选要保存的药」），由 utils/tip 管理
    tip: { show: false, text: '', level: 'info' }
  },

  onLoad(options) {
    this.elderId = (options && options.elderId) || currentElder.get() || ''
    this.saving = false
    this._dead = false
    // 「当前家人」是否已核对（见 ensureElder）
    this._elderVerified = false
    this.setData({
      elderId: this.elderId,
      dialect: storage.get(DIALECT_KEY, 'mandarin') === 'dialect' ? 'dialect' : 'mandarin'
    })
    this.ensureElder()
    this.loadSpeechSettings()
  },

  // 语音播报开关（后台管理端可改）：与问答页同一份判断，页内只提供「听一听」点播，
  // 不自动播报——识药页的主线是核对药名，自动出声会打断。
  loadSpeechSettings() {
    api.app.settings().then((res) => {
      if (this._dead) return
      const enabled = !res || res.ttsEnabled !== false
      const ready = !!(res && res.ttsReady)
      this.setData({ speechMode: enabled ? (ready ? 'tts' : 'text') : 'off' })
    }, () => {
      if (!this._dead) this.setData({ speechMode: 'text' })
    })
  },

  // 听一听：同一键再点一次停止；换一条自动停上一条（tts 内部单例播放器）
  onPlayAnswer(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {}
    const text = String(ds.text || '')
    const key = String(ds.key || '')
    if (!text) return
    // 后台关了语音播报：按钮不显示，这里再挡一次（防御旧页面状态）
    if (this.data.speechMode !== 'tts') return
    if (this.data.speakingKey === key) {
      tts.stop()
      this.setData({ speakingKey: '' })
      return
    }
    tts.stop()
    this.setData({ speakingKey: key })
    tts.speak(text, {
      onEnd: () => {
        if (!this._dead) this.setData({ speakingKey: '' })
      },
      onError: () => {
        if (this._dead) return
        this.setData({ speakingKey: '' })
        tip.show(this, '语音暂时播不出来，看文字也一样', 'warn')
      }
    })
  },

  // 回到本页时重新核对一次：家人可能趁这段时间把档案删了（t5 F-R1）
  onShow() {
    this._elderVerified = false
    // 授权红条要能自己消失（2026-11-03）：老人按提示去隐私页重新同意后返回本页，
    // 旧代码只在重新选图时才清 authRevoked —— 红条一直挂着，还把「再试一次」顶掉了。
    if (this.data.authRevoked) this.recheckConsent()
    return this.ensureElder()
  },

  // 静默复查健康信息授权：已恢复就把红条撤掉（不弹任何提示，失败也不打扰）
  recheckConsent() {
    const that = this
    try {
      api.consent.state().then(function (st) {
        if (that._dead) return
        const item = ((st && st.items) || []).filter(function (i) { return i.key === 'health' })[0]
        if (item && item.granted) that.setData({ authRevoked: false, authText: '' })
      }, function () {})
    } catch (err) {
      // 复查失败就保持原状：宁可多显示一条红条，也不要谎报"已经可以用了"
    }
  },

  onUnload() {
    this._dead = true
    // 离页停播：老人已经离开，声音还在响会吓人
    tts.release()
    tip.clear(this)
  },

  // 切走/切后台也停播，回来再点即可
  onHide() {
    if (this.data.speakingKey) {
      tts.stop()
      this.setData({ speakingKey: '' })
    }
  },

  // 当前家人（t5 F-R1：「非空就信」会说假话，保存时才报「请先创建老人档案」）：
  // options / currentElder 给的值可能是**已经失效**的（那位家人的档案被删了），
  // 所以一律以服务端档案列表为准：
  //   · 值还在列表里            → 用它；
  //   · 值不在列表里（曾选中、如今已删）→ 清掉脏值并标 noElder（如实说「没找到您的档案」）；
  //   · 从来没有选中过（冷启动 / 首次进入）→ 取列表第一条（pick 会落库）。
  // 一次进入只核对一次（_elderVerified），保存/重试不会重复打 elder.list。
  ensureElder() {
    if (this._elderVerified) return Promise.resolve(this.elderId)
    return api.elder.list().then(
      (res) => {
        if (this._dead) return ''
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
        this.setData({ elderId: this.elderId, noElder: !this.elderId, needLogin: false })
        return this.elderId
      },
      // 核对失败要分开看：
      //   · 未登录（guest/401）→ 这不是网络问题，也不是"没加入家庭"，要说清并给登录入口；
      //   · 其它失败 ≠ 没有档案（t1 F6 红线）：不标 noElder，按已知 id 继续，
      //     让真正的网络失败在保存那一步如实暴露出来。
      function (err) {
        if (err && (err.guest || err.statusCode === 401)) {
          this.setData({ noElder: true, needLogin: true })
          return ''
        }
        return this.elderId || ''
      }.bind(this)
    )
  },

  // 空态上的「微信登录」：未登录时先有身份
  onLogin() {
    router.navigateTo('/pages/consent/login')
  },

  // 空态上的「输入配对码」：老人自己加入家庭（2026-10-26，与今日用药页对齐）
  onJoinFamily() {
    router.navigateTo('/pages/mine/join')
  },

  // 空态上的「再试一次」：家人可能刚建好档，所以要重新核对
  // （必须清掉 _elderVerified 缓存，否则会直接返回上一次的空结论）
  onRetryElder() {
    this._elderVerified = false
    this.elderId = currentElder.get() || ''
    return this.ensureElder()
  },

  onCamera() {
    this.choose('camera')
  },

  onAlbum() {
    this.choose('album')
  },

  choose(source) {
    const that = this
    // 隐私授权前置（合规/审核）：相册与相机属隐私接口，未同意《用户隐私保护指引》时真机会直接失败。
    // 老基础库/工具链桩环境没有这些 API → withPrivacy 同步放行，页面行为不变。
    privacy.withPrivacy(
      '拍照识药要用到相机或相册，只用来认药盒上的字，不会用在别处。',
      function () { that.doChoose(source) },
      function () { tip.show(that, '需要先同意隐私授权，才能拍照识药', 'warn') }
    )
  },

  doChoose(source) {
    const that = this
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: [source],
      // 原图动辄几 MB，base64 后会被后端 body 上限挡回来；压到 640 宽足够认药盒文字
      sizeType: ['compressed'],
      success(res) {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        that.setData({
          imgPath: file.tempFilePath,
          phase: 'recognizing',
          items: [],
          missed: [],
          selectedCount: 0,
          authRevoked: false,
          authText: '',
          // 换了一张照片 = 换了一种药，之前那一问一答对不上新药，清掉别留着误导
          qaHistory: []
        })
        // 先把图压成 base64 再发：真视觉模型要的是图片本身，
        // 后端读不到小程序沙盒里的临时文件（早前 fs.readFileSync 必然失败）。
        // 压不出来也照样往下走，由后端回落演示数据——页面会标明是不是真识别的。
        that.toBase64(file.tempFilePath)
          .catch(function () { return '' })
          .then(function (imageBase64) {
            if (that._dead) return
            that.recognize(file.tempFilePath, imageBase64)
          })
      },
      // 拒授权 / 相机不可用必须出声（t1 F11）：此前只写了 success，
      // 老人点了「拍照识别」之后页面什么都不发生，也不知道要去设置里开权限。
      fail(err) {
        const msg = (err && err.errMsg) || ''
        if (msg.indexOf('cancel') > -1) return
        if (/auth|deny|permission|authorize/i.test(msg)) {
          wx.showModal({
            title: '需要相机或相册权限',
            content: '请在设置里允许使用相机与相册，才能拍照认药。',
            confirmText: '去设置',
            cancelText: '从相册选',
            success(res) {
              if (res.confirm) {
                if (typeof wx.openSetting === 'function') wx.openSetting({})
                return
              }
              that.choose('album')
            }
          })
          return
        }
        tip.show(that, '没能打开相机，请再试一次', 'warn')
      }
    })
  },

  // 压缩到 640 宽的 jpg → base64。
  // 不压缩直接读原图：手机随手一拍就好几 MB，base64 再涨三分之一，
  // 会撞上后端 8MB body 上限，用户看到的是「没认出来」——很难查。
  // 压不出来（老基础库 /文件系统异常）返回空串，由后端决定回落方式。
  toBase64(tempFilePath) {
    return new Promise(function (resolve) {
      let settled = false
      const finish = function (value) {
        if (settled) return
        settled = true
        resolve(value)
      }
      // 兜底超时：个别基础库版本在失败时不回调，卡住比报错更难排查
      setTimeout(function () { finish('') }, 8000)

      if (typeof wx.compressImage !== 'function' || typeof wx.getFileSystemManager !== 'function') {
        // 没有压缩能力时退一步：直接读原图（宁可撞上限也别什么都不做）
        readOriginal(tempFilePath, finish)
        return
      }
      wx.compressImage({
        src: tempFilePath,
        quality: 70,
        compressedWidth: 640,
        success(res) {
          const out = (res && res.tempFilePath) || tempFilePath
          readOriginal(out, finish)
        },
        fail() {
          readOriginal(tempFilePath, finish)
        }
      })
    })
  },

  recognize(filePath, imageBase64) {
    const that = this
    // 入参形状对齐 api/index.js 的签名 recognize(filePath, imageBase64)：
    // 传 {filePath} 会让请求体变成 {filePath:{filePath}}，真后端 fs.readFileSync 收到对象直接抛错（t1 F8）。
    // imageBase64 是压缩后的图片本体，有它才走真视觉模型；没有则后端回落演示数据。
    api.photo.recognize(filePath, imageBase64).then(
      function (res) {
        if (that._dead) return
        // 后端会回报这一条走的是真识别还是演示数据：如实标在页面上，
        // 不让「演示候选」被当成「真认出来了」。
        that.setData({
          source: (res && res.source) || '',
          demoNotice: (res && res.notice) || ''
        })
        const list = (res && res.items) || []
        const items = []
        const missed = []
        list.forEach(function (raw, index) {
          const confidence = Number(raw && raw.confidence)
          // 没有置信度 ≠ 可信（2026-11-03）：旧写法 Number(undefined)=NaN → low=false，
          // 缺字段的候选被当成高置信直接给老人勾选。缺失一律按"不确定"处理。
          const hasScore = isFinite(confidence)
          const low = hasScore && confidence < 0.6
          const noName = !raw || !String(raw.name || '').trim()
          // matched=false 表示需人工录入（契约）；低置信 <0.60 不展示候选（F-B04），
          // 两者都归入「没认出来」，由子女端补录，老人端零键盘不强行录入。
          if (!raw || raw.matched === false || low || noName) {
            missed.push(raw || {})
            return
          }
          items.push({
            uid: 'r' + index,
            name: raw.name || '',
            spec: raw.spec || '',
            // 云端识别将来会带回剂量/单位/时间（字段已预留，mock 阶段为空）
            dose: raw.dose || '',
            unit: raw.unit || '',
            times: Array.isArray(raw.times) ? raw.times.slice() : [],
            confidence: confidence,
            // 0.60–0.85（或压根没有分数）都显示 T11 低置信提示，仍须人工确认后才可入库
            lowConf: !hasScore || confidence < 0.85,
            checked: false
          })
        })
        that.setData({ items: items, missed: missed, phase: 'done', authRevoked: false, authText: '' })
      },
      function (err) {
        if (that._dead) return
        // 上传/识别失败 ≠ 没认出来。此前失败也落到 phase='done' + 空列表，
        // 页面显示「没认出来，请再拍一张」，老人会一直重拍（其实是网络问题）。
        // 改为独立的 failed 态：保留刚拍的照片、明说没传出去、给一个重试入口。
        // 授权已撤回（40301）不能再说成网络问题：说重试是假出路，老人会一直点（t1 F9）。
        const revoked = isAuthRevoked(err)
        that.setData({
          items: [],
          missed: [],
          phase: 'failed',
          authRevoked: revoked,
          authText: revoked ? serverMessage(err) : '',
          // 图片太大（后端 413）要说人话：让老人换个拍法，别原样重试
          sendError: !revoked && Number(err && err.statusCode) === 413
            ? String(err.message || '照片太大了，请重新拍一张')
            : ''
        })
      }
    )
  },

// failed 态的重试：不重新拍，把刚选的那张照片再传一次。
    // 重新压缩一遍而不是复用上次的 base64：临时文件可能已被系统清理，
    // 复用一份读不到的数据会让重试永远失败。
    onRetryRecognize() {
      const that = this
      if (!this.data.imgPath || this.data.phase === 'recognizing') return
      this.setData({ phase: 'recognizing' })
      this.toBase64(this.data.imgPath)
        .catch(function () { return '' })
        .then(function (imageBase64) {
          if (that._dead) return
          that.recognize(that.data.imgPath, imageBase64)
        })
    },

  // 授权已撤回时真正能走通的那条路（老人端四个页面没有任何编辑入口，只给去隐私与授权）
  onGoPrivacy() {
    router.navigateTo('/pages/consent/privacy')
  },

  onToggle(e) {
    if (this.data.phase !== 'done') return
    const ix = e.currentTarget.dataset.ix
    const it = this.data.items[ix]
    if (!it) return
    const checked = !it.checked
    // 走路径更新这一行 + 增量计数，避免整份候选列表重渲染
    this.setData({
      ['items[' + ix + '].checked']: checked,
      selectedCount: this.data.selectedCount + (checked ? 1 : -1)
    })
  },

  onSave() {
    if (this.saving) return
    const picked = this.data.items.filter(function (i) { return i.checked })
    if (!picked.length) {
      tip.show(this, '请先点选要保存的药', 'warn')
      return
    }
    const that = this
    this.saving = true
    // 档案 id 只解析一次（ensureElder 已核对过时是同步 resolve，不会多发请求）
    this.ensureElder().then(function (elderId) {
      if (that._dead) return
      if (!elderId) {
        // 读不到 / 选中的档案已被删：都说「没找到您的档案」，别让老人以为是自己点错了（t1 F1 / t5 F-R1）
        that.saving = false
        that.setData({ noElder: true })
        tip.show(that, '还没有加入家庭：请家里人建好档案后把您加进来', 'warn')
        return
      }
      // 与药箱里已有的药重名时先问一句（2026-10-26）：
      // 老人最常见的操作就是"拍两次同一个药盒"。两条同名药会各自生成用药计划，
      // 同一天同一时段收到两条提醒 —— 子女端不删就一直在。
      // 确认"还要存"也尊重：两瓶同名药是合法的；取消则留在结果页，可取消勾选重名那条。
      // 注意：这个回调是 function（this 不是页面实例），要用 that ——
      // 用 this.confirmDuplicateNames 会抛 TypeError 且整条链没有 catch，表现为"点了没反应"
      return that.confirmDuplicateNames(elderId, picked).then(function (okId) {
        if (!okId) return null
        elderId = okId
        // 人工确认后才入库：source 固定 'photo'。
        // 识别契约只返回 {name,spec,confidence,matched}；剂量与服用时间老人端零键盘不采集，
        // 先以空值入库，由子女端在档案页补全后生成提醒计划。
      const tasks = picked.map(function (it) {
        // 逐条独立结算：Promise.all 一旦有某条失败就整体 reject，但其余药品其实已经入库，
        // 用户按提示「再点一次」会把成功的那些重复写一遍。这里把失败挑出来单独保留。
        return api.medicine
          .create({
            elderId: elderId,
            name: it.name,
            spec: it.spec,
            dose: '',
            unit: '',
            times: [],
            isKeyMed: false,
            source: 'photo',
            reminderText: ''
          })
          .then(
            function () {
              return { ok: true, item: it }
            },
            function (err) {
              return { ok: false, item: it, reason: isAuthRevoked(err) ? 'auth' : 'net' }
            }
          )
      })
      return Promise.all(tasks).then(function (results) {
        if (that._dead) return
        const failed = results.filter(function (r) { return !r.ok })
        that.saving = false
        // 有新药入库就让缓存失效（2026-11-03 补）：同一台设备切到子女端时，
        // 药品页/用药页/首页都有 30 秒 STALE 窗口，不 bump 的话老人刚存进去的药
        // 在子女端"看不见"，要等窗口过期或下拉刷新才出现。
        if (results.some(function (r) { return r.ok })) dbVersion.bump()
        if (!failed.length) {
          that.setData({ phase: 'saved', savedCount: picked.length })
          return
        }
        // 只把没成功的留在候选列表里，已入库的移出，重试就不会产生重复药品
        const failedUid = {}
        failed.forEach(function (it) { failedUid[it.item.uid] = true })
        const authFail = failed.some(function (r) { return r.reason === 'auth' })
        that.setData({
          phase: 'done',
          authRevoked: authFail,
          // 红条必须有正文（2026-11-03）：旧写法 authRevoked=true 但 authText 为空，
          // 老人看到一条只有按钮、没有字的红条，不知道发生了什么。
          authText: authFail ? '健康信息授权已撤回，这次没存进药箱：请家里人在「我的 → 隐私与授权」重新同意' : '',
          items: that.data.items.filter(function (it) {
            return failedUid[it.uid]
          }),
          selectedCount: failed.length
        })
        tip.show(that, authFail
          ? '健康信息授权已撤回：请家里人在「我的 → 隐私与授权」重新同意'
          : '有 ' + failed.length + ' 个没保存成功，请再试一次', 'warn')
      })
      })
    }).catch(function (err) {
      // 任何一环失败（含读不到已有药列表、重复名确认请求超时）都必须复位 saving，
      // 否则按钮从此点不动、也没有任何提示（2026-11-02 修）
      if (that._dead) return
      that.saving = false
      that.setData({ saving: false })
      tip.show(that, (err && err.message) || '这回没存上，等会儿再试一次', 'warn')
    })
  },

  // 重名确认：药箱里已有同名药时弹一次确认（一次覆盖所有重名项）。
  // 返回 elderId（继续保存）或 null（取消）。读不到已有列表就不拦（宁可通过，不误伤）。
  confirmDuplicateNames(elderId, picked) {
    var that = this
    return api.medicine.list(elderId).then(function (res) {
      if (that._dead) return null
      var names = {}
      ;((res && res.list) || []).forEach(function (m) {
        names[String(m.name || '').trim()] = true
      })
      var dupNames = []
      ;(picked || []).forEach(function (it) {
        var n = String(it.name || '').trim()
        if (n && names[n] && dupNames.indexOf(n) < 0) dupNames.push(n)
      })
      if (!dupNames.length) return elderId
      return new Promise(function (resolve) {
        wx.showModal({
          title: '药箱里已经有同名药',
          content: '「' + dupNames.join('」「') + '」已经存过了。再存一份的话，这两份都会提醒。还要存吗？',
          confirmText: '还要存',
          cancelText: '不存了',
          success: function (r) {
            if (!r.confirm) that.saving = false
            resolve(r.confirm ? elderId : null)
          },
          fail: function () {
            that.saving = false
            resolve(null)
          }
        })
      })
    })
  },

  // 「问问这药」：走既有的 api.ask.text（不新增接口），回答照 T2 口径标明来源。
  // 认不出答案（空回答）与没问上（网络失败）分开说，别让老人反复点。
  // 提问主体。「问一问」传空question 用固定题干；打字提问传自己的问题。
    // 两条路走同一个 api.ask.text —— 不新增接口、不新增 AI 能力。
    onAskDrug(e) {
      // 允许从按钮的 data-question 覆盖题干（打字提问就是从这里带过来的）
      const custom = e && e.currentTarget && e.currentTarget.dataset
        ? String((e.currentTarget.dataset.question) || '').trim()
        : ''
      this.submitQa(custom)
    },

  // 打字提问的输入
  onQaInput(e) {
    this.setData({ 'qa.inputText': String((e && e.detail && e.detail.value) || '') })
  },

  // 点「发送」：把输入框里的问题发出去。不加二次确认弹层——
  // 点了发送就是想发，再弹一个「确定要问吗」只会让人多点一下屏幕。
  onQaSend() {
    if (this.data.qa.asking) return
    const question = String(this.data.qa.inputText || '').trim()
    if (!question) {
      tip.show(this, '请先写下想问的话', 'info')
      return
    }
    // 老人端键盘输入埋点（F-F05「老人端键盘输入次数」的分母来源）：
    // 只报「在哪个页面输入了 1 次」，不采输入内容（config.TRACK 的敏感键闸门会再拦一层）。
    track.kbInput('photo')
    this.submitQa(question)
  },

  // 当前问的是哪个对象（识别候选里选中的那个；没有就退回"这张照片"）
  subjectOf() {
    const items = this.data.items || []
    const picked = items.filter(function (it) { return it.checked })[0] || items[0]
    if (picked && picked.name) return String(picked.name)
    return this.data.qa && this.data.qa.photo ? '这张照片' : ''
  },

  // 统一渲染：题干原样展示，"我问的是：X"单独一行，AI 收到的题干里也带上对象
  applyQaAnswer(res, asked, subjectLabel, photo) {
    const answer = (res && res.answer) || ''
    if (!answer) {
      this.setData({ 'qa.asking': false })
      tip.show(this, '没听懂，您可以再问一次', 'warn')
      return
    }
    this.setData({
      qaHistory: this.data.qaHistory.concat([{
        q: asked,
        a: answer,
        subject: subjectLabel || '',
        fromAI: !!(res && res.fromAI) || (res && res.answerType) === 'ai'
      }]),
      qa: {
        question: asked,
        asking: false,
        answer: answer,
        fromAI: !!(res && res.fromAI) || (res && res.answerType) === 'ai',
        inputText: '',
        subjectLabel: subjectLabel || '',
        photo: photo || '',
        demo: !!(res && res.notice)
      }
    })
  },

  // 选图 → 压缩 → base64（2026-11-02 补）：onAskPhoto 一直在调它，但**这个方法从来没定义过**，
  // 真机点「拍张照问它」直接抛 TypeError、页面毫无反应（冒烟测试打桩掩盖了它）。
  pickImageBase64(cb) {
    const that = this
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: (res) => {
        const file = (res.tempFiles || [])[0]
        if (!file || !file.tempFilePath) {
          tip.show(that, '没拿到图片，请再试一次', 'warn')
          return
        }
        photoSize.compressToLimit(file.tempFilePath).then(
          function (r) { cb(r.base64) },
          function (err) {
            tip.show(that, (err && err.message) || photoSize.TOO_LARGE_TIP, 'warn')
          }
        )
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '')
        if (msg.indexOf('cancel') > -1) return
        // 相机/相册权限被拒：给一条能走的路，别只是"打不开"（2026-11-03）
        if (/auth|deny|permission/i.test(msg)) {
          tip.show(that, '没有相机权限：请在微信右上角「…」→ 设置里打开相机', 'warn')
          return
        }
        tip.show(that, '打不开相机，请再试一次', 'warn')
      }
    })
  },

  // 拍一张照片问它（2026-10-29）：能认药，也能认别的东西（包装、单据、"这是什么"）
  onAskPhoto() {
    if (this.data.qa.asking) return
    const that = this
    this.pickImageBase64(function (b64) {
      if (!b64) return
      that.setData({ 'qa.asking': true })
      const subject = that.subjectOf()
      api.ask.image({
        elderId: that.elderId || currentElder.get(),
        question: String(that.data.qa.inputText || '').trim() || '这是什么？',
        subject: subject,
        imageBase64: b64
      }).then(
        function (res) {
          if (that._dead) return
          that.applyQaAnswer(res, String((res && (res.question || that.data.qa.inputText)) || '这是什么？'), subject || '这张照片', b64)
        },
        function (err) {
          if (that._dead) return
          that.setData({ 'qa.asking': false })
          const revoked = isAuthRevoked(err)
          that.setData({ authRevoked: revoked, authText: revoked ? serverMessage(err) : '' })
          tip.show(that, revoked
            ? '健康信息授权已撤回，答不了了：请家里人在「我的 → 隐私与授权」重新同意'
            : '这张照片没问上，等会儿再试一次', 'warn')
        }
      )
    })
  },

  submitQa(question) {
    if (this.data.qa.asking) return
    const that = this
    const q = String(question || '').trim()
    const asked = q || this.data.qa.question
    const subject = this.subjectOf()
    // Bug 修复（2026-10-30）：文字/点选提问**不是**针对照片的，
    // 必须把上一张缩略图清掉，否则用户会以为 AI 在说的是那张图。
    this.setData({ 'qa.asking': true, 'qa.subjectLabel': subject, 'qa.photo': '' })
    // AI 收到的题干带上对象：这样"这是什么/怎么吃"不会指代不明；
    // 页面上展示的仍是用户原话，另起一行「我问的是：X」。
    const sent = subject ? ('关于「' + subject + '」：' + asked) : asked
    api.ask.text({ elderId: this.elderId || currentElder.get(), question: sent, subject: subject }).then(
      function (res) {
        if (that._dead) return
        that.applyQaAnswer(res, asked, subject, that.data.qa.photo || '')
      },
      function (err) {
        if (that._dead) return
        const revoked = isAuthRevoked(err)
        that.setData({
          'qa.asking': false,
          authRevoked: revoked,
          authText: revoked ? serverMessage(err) : ''
        })
        tip.show(that, revoked
          ? '健康信息授权已撤回，答不了了：请家里人在「我的 → 隐私与授权」重新同意'
          : '这回没问上，等会儿再问一次', 'warn')
      }
    )
  },

  // 老人端零键盘：不给输入框，给一个语音入口，接到语音页既有的「按住说话 / 点一个问题」
  onVoiceAsk() {
    const id = this.elderId || currentElder.get()
    router.redirectTo('/pages/elder/ask', id ? { elderId: id } : null)
  },

  onDialect(e) {
    const dialect = e.currentTarget.dataset.dialect === 'dialect' ? 'dialect' : 'mandarin'
    storage.set(DIALECT_KEY, dialect)
    this.setData({ dialect: dialect })
  },

  onReset() {
    this.setData({
      phase: 'idle',
      imgPath: '',
      items: [],
      missed: [],
      selectedCount: 0,
      savedCount: 0,
      authRevoked: false,
      authText: '',
      sendError: '',
      source: '',
      demoNotice: '',
      qaHistory: [],
      qa: { question: this.data.qa.question, asking: false, answer: '', fromAI: false, inputText: '' }
    })
  },

  onBack() {
    router.navigateBack()
  }
})

// 授权已撤回（服务端 40301）与一般网络失败要分开说（t1 F9）：
// 前者重试一万次也不会成功，得让老人去重新同意；后者才是「等会儿再试」。
function isAuthRevoked(err) {
  if (!err) return false
  if (err.code === 40301) return true
  return /授权/.test(String(err.message || ''))
}

// 读文件为 base64：toBase64 的最后一步，读不了就交回空串（由调用方决定回落）
function readOriginal(filePath, done) {
  if (typeof wx.getFileSystemManager !== 'function') return done('')
  wx.getFileSystemManager().readFile({
    filePath: filePath,
    encoding: 'base64',
    success(res) {
      done(res && res.data ? String(res.data) : '')
    },
    fail() {
      done('')
    }
  })
}

function serverMessage(err) {
  return String((err && err.message) || '健康信息授权已撤回，请家人在「我的 → 隐私与授权」重新同意。')
}
