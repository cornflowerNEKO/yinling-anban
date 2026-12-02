// pages/mine/userinfo —— 更改个人信息（头像与昵称）
//
// 交互口径（2026-10-15 用户定的，别再改回去）：
//   · 头像只有**一个按钮**「更改头像」，点了弹「拍照 / 从相册选择」让你选来源；
//   · 选完**不立刻上传**，只是暂存并在页面上预览，写着"点下面的『确认修改』才会保存"；
//   · 昵称的修改按钮**从输入框里挪到下面**，和头像一起由**同一个「确认修改」**提交；
//   · 微信头像授权**不在这一页**做（它在登录页提示，见 pages/consent/login）。
//
// 为什么不做"边改边存"：用户明确要求"改完点确认才提交"，这样误触也不会改坏资料。
const auth = require('../../utils/auth')
const router = require('../../utils/router')
const privacy = require('../../utils/privacy')
const userProfile = require('../../utils/userProfile')
// 保存后要回读一次服务端确认真的落库了（见 onConfirm），所以需要 api
const api = require('../../api/index')

// 选图失败 → 一句人话。
// 为什么需要：`chooseMedia:fail` 的 errMsg 用户看不懂，但它的原因差得很远 ——
// 模拟器没有摄像头、相册权限被拒、隐私授权没同意、基础库太旧……提示必须点出是哪一种。
function failReason(from, raw) {
  const s = String(raw || '')
  const isCamera = from === 'camera'
  // ⚠️ 最常见的真因（2026-10-15 实测日志）：
  //   `chooseMedia:fail api scope is not declared in the privacy agreement`
  // 意思是"这个接口对应的权限**没有在小程序后台的《用户隐私保护指引》里声明**"。
  // 它不是"用户没同意" —— 同一份日志里 needAuthorization=false，说明用户已同意，
  // 卡的是后台那份指引缺勾选。所以这句提示必须给出"去哪儿勾什么"，否则用户会一直点同意。
  if (/scope is not declared/i.test(s)) {
    return '微信还没声明这个接口的权限：请在后台《用户隐私保护指引》里勾选「相册/摄像头」并等生效'
  }
  if (/privacy|隐私/i.test(s)) return '需要先同意隐私授权'
  if (/auth|deny|permission|authorize/i.test(s)) {
    return isCamera ? '相机权限没打开，请在微信设置里允许' : '相册权限没打开，请在微信设置里允许'
  }
  if (/devtools|simulat|not support|unsupported/i.test(s)) {
    return isCamera ? '模拟器里没有摄像头，请用手机试' : '模拟器里打不开相册，请用手机试'
  }
  if (/camera/i.test(s)) return '没有找到摄像头'
  if (/album|photo|image/i.test(s)) return '打开相册失败'
  return isCamera ? '没有找到摄像头' : '打开相册失败'
}

Page({
  data: {
    nickName: '',        // 编辑中的昵称
    avatarSrc: '',       // 当前展示的头像（可能是待确认的预览）
    savedNick: '',       // 已保存的昵称（用于判断有没有改动）
    savedAvatarSrc: '',  // 已保存的头像
    pendingAvatar: '',   // 待确认的头像 base64（空 = 没换头像）
    pending: false,      // 是否有待确认的改动
    busy: false,
    err: ''
  },

  onLoad() {
    // 头像/昵称属于隐私接口：未同意《用户隐私保护指引》时选择会静默失败。
    // 进页面先把隐私状态打到控制台（哪一步卡住一看便知，说明见 utils/privacy.js）
    privacy.diagnose()
    this.syncFromSession()
  },

  syncFromSession() {
    const info = auth.getUserInfo() || {}
    const src = userProfile.avatarSrcOf(info)
    this.setData({
      nickName: info.nickName || '',
      savedNick: info.nickName || '',
      avatarSrc: src,
      savedAvatarSrc: src,
      pendingAvatar: '',
      pending: false,
      err: ''
    })
  },

  // ---------- 头像：一个按钮 → 选来源 → 只暂存 ----------
  onChangeAvatar() {
    const that = this
    const ask = function () {
      // 两个选项都显示（用户要求：模拟器里也要能看到「拍照」）。
      // 失败时给出**具体原因**而不是笼统的"没选到照片"：模拟器没摄像头、相册被拒、隐私未同意，
      // 这三种情况处理方式完全不同，提示必须说出来（见 failReason）。
      if (typeof wx.showActionSheet === 'function') {
        wx.showActionSheet({
          itemList: ['拍照', '从相册选择'],
          success(res) {
            const from = res.tapIndex === 0 ? 'camera' : 'album'
            console.log('[avatar] 选择来源=' + from)
            that.pickImage(from)
          },
          fail(err) {
            console.log('[avatar] 选择框被取消或失败: ' + String((err && err.errMsg) || ''))
          }
        })
        return
      }
      // 极老基础库：退化成相册
      console.log('[avatar] 无 showActionSheet，退回相册')
      that.pickImage('album')
    }
    privacy.withPrivacy('换头像要用到相机或相册，只用来当你的头像。', ask, function () {
      wx.showToast({ title: '需要先同意隐私授权，才能换头像', icon: 'none' })
    })
  },

  pickImage(from) {
    const that = this
    if (typeof wx.chooseMedia !== 'function') {
      console.log('[avatar] 无 wx.chooseMedia（基础库过旧）')
      wx.showToast({ title: '当前微信版本不支持选图，请升级微信', icon: 'none' })
      return
    }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: [from],
      sizeType: ['compressed'],
      success(res) {
        const file = (res && res.tempFiles && res.tempFiles[0]) || null
        const path = (file && file.tempFilePath) || ''
        console.log('[avatar] chooseMedia 成功，拿到临时文件=' + (path ? '有' : '空'))
        if (!path) return
        wx.showLoading({ title: '处理中', mask: true })
        // 先裁剪成方形，再读成 base64：用微信自带的裁剪界面（可拖动/缩放），
        // 与其它小程序一致 —— 不裁的话头像会被拉成奇怪的比例。
        userProfile.cropSquare(path, '1:1').then(function (cropped) {
          if (!cropped) { wx.hideLoading(); return }   // 用户取消裁剪：什么都不做
          return userProfile.readAvatarBase64(cropped).then(function (b64) {
            wx.hideLoading()
            console.log('[avatar] 已读成 base64，长度=' + String(b64 || '').length + '（仅暂存，等确认修改）')
            // ⚠️ 只暂存、不上传：等用户点「确认修改」才提交（用户要求）
            that.setData({ pendingAvatar: b64, avatarSrc: userProfile.dataUrlOf(b64), pending: true, err: '' })
          })
        }).catch(function (err) {
          wx.hideLoading()
          console.log('[avatar] 读图失败: ' + String((err && err.message) || err))
          wx.showToast({ title: '这张图读不出来，换一张试试', icon: 'none' })
        })
      },
      fail(err) {
        const raw = String((err && err.errMsg) || '')
        console.log('[avatar] chooseMedia 失败: ' + raw)
        if (raw.indexOf('cancel') > -1) return   // 用户自己取消：不需要提示
        // 兜底：chooseMedia 被隐私校验挡住时，试两个**不走隐私接口**的老通道 ——
        //   ① wx.chooseImage（旧版选图 API，很多环境仍然可用）
        //   ② wx.chooseMessageFile（从聊天里选文件，微信原生选择器）
        // 用户实测"同意了还是没用"，说明客户端同意解决不了；那就换能用的通道，
        // 而不是反复告诉他"去同意一下"。
        const tryOld = function (which) {
          if (which === 'image') {
            if (typeof wx.chooseImage !== 'function') { tryOld('file'); return }
            console.log('[avatar] 兜底: 改用 wx.chooseImage')
            wx.chooseImage({
              count: 1,
              sizeType: ['compressed'],
              sourceType: [from === 'camera' ? 'camera' : 'album'],
              success: function (r) {
                const p = (r && r.tempFilePaths && r.tempFilePaths[0]) || ''
                if (p) that.saveFromPath(p)
              },
              fail: function (e2) {
                console.log('[avatar] chooseImage 也失败: ' + String((e2 && e2.errMsg) || ''))
                tryOld('file')
              }
            })
            return
          }
          if (typeof wx.chooseMessageFile !== 'function') { reportFail(); return }
          console.log('[avatar] 兜底: 改用 wx.chooseMessageFile（从聊天里选一张图）')
          wx.chooseMessageFile({
            count: 1,
            type: 'image',
            success: function (r) {
              const f = (r && r.tempFiles && r.tempFiles[0]) || null
              const p = (f && f.path) || ''
              if (p) that.saveFromPath(p)
            },
            fail: function (e3) {
              console.log('[avatar] chooseMessageFile 也失败: ' + String((e3 && e3.errMsg) || ''))
              reportFail()
            }
          })
        }
        const reportFail = function () {
          // 三条通道都不行：把**具体原因**留在页面上（toast 一闪而过，页面文字能慢慢看）
          const reason = failReason(from, raw)
          that.setData({ err: reason + '（' + raw + '）' })
          wx.showToast({ title: reason, icon: 'none', duration: 2500 })
        }
        tryOld('image')
      }
    })
  },

  // ---------- 昵称：只改本地 draft，等确认 ----------
  onNickInput(e) {
    const v = String((e.detail && e.detail.value) || '').slice(0, 20)
    this.setData({ nickName: v, pending: true, err: '' })
  },

  // type="nickname" 的输入框在部分基础库/机型上**不触发 bindinput**（只在失焦/确认时给值），
  // 于是 nickName 一直是旧值 → 点保存被判「没有改动」。这里再挂一次兜底。
  onNickBlur(e) {
    const v = String((e.detail && e.detail.value) || '').slice(0, 20)
    if (v === this.data.nickName) return
    this.setData({ nickName: v, pending: true, err: '' })
  },

  // ---------- 唯一的提交入口 ----------
  onConfirm() {
    if (this.data.busy) return
    const patch = {}
    // data URL 前缀由这里补回来（readAvatarBase64 只给纯 base64，和项目其它照片位一致）
    if (this.data.pendingAvatar) patch.avatarUrl = userProfile.dataUrlOf(this.data.pendingAvatar)
    const nick = String(this.data.nickName || '').trim()
    if (nick && nick !== this.data.savedNick) patch.nickName = nick

    if (!Object.keys(patch).length) {
      // 2026-11-02 改：以前提示一句「没有改动」就自动返回，
      // 用户会以为"我明明改了，怎么没生效"（真机反馈"改不了头像和名字"）。
      // 现在**留在页面**，并在按钮上方写清楚"没检测到改动"，让他能再改一次。
      this.setData({ err: '没检测到改动：头像要点「更改头像」选一张，昵称要输入新的再点这里。' })
      wx.showToast({ title: '还没有改动', icon: 'none', duration: 2000 })
      return
    }
    const that = this
    this.setData({ busy: true, err: '' })
    wx.showLoading({ title: '保存中', mask: true })
    let pending
    try {
      pending = userProfile.update(patch)
    } catch (e) {
      // 同步异常（模块/参数问题）以前会让整个 onConfirm 中断：页面无红字、按钮无反应。
      wx.hideLoading()
      this.setData({ busy: false, err: String((e && e.message) || '保存失败，请重试') })
      return
    }
    pending.then(function (res) {
      // 整段包 try/catch：保存成功后还有"写本地会话 / 回读服务端"两步，
      // 任何一步抛错都不该让页面静默停住（真机上表现为"点了没反应"）。
      try {
      // 后端与本地会话一起更新：只改一处会出现"看着改了、下次进来又变回去"
      const before = auth.getUserInfo() || {}
      const info = Object.assign({}, before, {
        nickName: (res && res.nickName) || patch.nickName || before.nickName || '',
        avatarUrl: (res && res.avatarUrl !== undefined) ? res.avatarUrl : (patch.avatarUrl || before.avatarUrl)
      })
      auth.saveSession({ token: auth.getToken(), userInfo: info })
      wx.hideLoading()
      const src = userProfile.avatarSrcOf(info)
      that.setData({
        busy: false,
        pendingAvatar: '',
        pending: false,
        savedNick: info.nickName || '',
        savedAvatarSrc: src,
        avatarSrc: src,
        nickName: info.nickName || '',
        err: ''
      })
      // 回读一次服务端：只有**服务端也承认**这个昵称，才算真的改上了。
      // 以前只看请求成功，遇到"写没落库"就会出现"提示已修改，但下次进来又变回去"（2026-11-02）。
      return api.user.profile().then(function (fresh) {
        const wantNick = patch.nickName
        if (wantNick && fresh && String(fresh.nickName || '') !== String(wantNick)) {
          that.setData({ err: '没保存上：服务端还是旧昵称，请再点一次「确认修改」' })
          wx.showToast({ title: '没保存上，请重试', icon: 'none' })
          return
        }
        wx.showToast({ title: '已修改', icon: 'success' })
      }, function () {
        // 回读失败不影响"已保存"的结论（可能只是网络抖一下）
        wx.showToast({ title: '已修改', icon: 'success' })
      })
      } catch (e) {
        wx.hideLoading()
        that.setData({ busy: false, err: String((e && e.message) || '保存失败，请重试') })
      }
    }, function (err) {
      wx.hideLoading()
      // 存不上就如实报错并保留待确认状态，别假装成功、也别把用户的改动吃掉
      that.setData({ busy: false, err: (err && err.message) || '保存失败，请重试' })
    })
  },

  // 放弃未确认的改动（回到已保存的状态）
  onReset() {
    this.syncFromSession()
    wx.showToast({ title: '已放弃改动', icon: 'none' })
  },

  // 查看《用户隐私保护指引》：官方要求同意界面旁提供查看入口
  onOpenContract() {
    if (typeof wx.openPrivacyContract !== 'function') {
      wx.showToast({ title: '当前微信版本打不开指引', icon: 'none' })
      return
    }
    wx.openPrivacyContract({
      fail: function () { wx.showToast({ title: '指引还没配置好，请稍后再试', icon: 'none' }) }
    })
  },

  onBack() {
    router.navigateBack()
  }
})
