// utils/privacy.js —— 隐私授权前置（合规 / 审核）
//
// 背景：小程序调用**隐私接口**（相机、相册、麦克风…）前，用户必须已同意
// 《用户隐私保护指引》。微信是强校验：指引未发布/未审核通过、或用户未同意时，
// 这些接口会直接失败。本项目老人端两条主路径正是拍照识药与语音问药，
// 所以按**微信推荐的标准流程**接（也就是"其他小程序"的通行做法）：
//
//   ① 注册 `wx.onNeedPrivacyAuthorization`（官方委托式流程）：
//      隐私接口被调用、而用户还没同意时，微信**不再自己弹窗**，而是回调给我们；
//      我们展示自己的同意界面，用户点完再调用 `resolve({event:'agree'|'disagree'})`。
//      好处：只有一个弹窗、文案自己写、还能放"查看指引"。
//   ② 同意界面上必须有查看《用户隐私保护指引》的入口 → `wx.openPrivacyContract()`。
//   ③ 注册委托后**不要**再手动 `requirePrivacyAuthorize`：那会变成
//      "我们弹一次 + 微信再弹一次"的双弹窗，同意链路也更绕（实测很糟）。
//
// 拒绝的反馈路径：用户不同意 → 隐私接口本身会 `fail`（如 chooseMedia:fail），
// 由各页面的 fail 分支提示具体原因（见 pages/mine/userinfo 的 failReason）。
// 因此 onDenied 只在"用户当场选择暂不使用"时兜底触发一次，不作为唯一出口。
//
// 三条设计取舍：
//   · 不阻断老基础库与工具链桩环境：没有 `onNeedPrivacyAuthorization` 时**同步**放行，
//     保持页面原有调用顺序（否则 page-smoke 会因多一个微任务而错位）；
//   · 拒绝不静默：调用方仍可给降级文案；
//   · 委托回调只注册一次（重复注册会叠加，和录音管理器回调是同一类坑）。
'use strict'

let registered = false
let pendingResolve = null
let lastDenied = null
let privacyDesc = ''

// 同意界面：同意 / 查看《用户隐私保护指引》/ 暂不使用。
// 用 showActionSheet：原生 UI、适老化（大字、大点击区），且不必在每个页面引入组件。
function showConsent(desc) {
  if (typeof wx.showActionSheet !== 'function') {
    if (pendingResolve) { pendingResolve({ event: 'disagree' }); pendingResolve = null }
    return
  }
  wx.showActionSheet({
    alertText: String(desc || ''),
    itemList: ['同意', '查看《用户隐私保护指引》', '暂不使用'],
    success: function (res) {
      if (res.tapIndex === 0) {
        if (pendingResolve) { pendingResolve({ event: 'agree' }); pendingResolve = null }
        return
      }
      if (res.tapIndex === 1) {
        if (typeof wx.openPrivacyContract === 'function') {
          wx.openPrivacyContract({
            fail: function () { wx.showToast({ title: '指引还没配置好，请稍后再试', icon: 'none' }) }
          })
        } else {
          wx.showToast({ title: '当前微信版本打不开指引', icon: 'none' })
        }
        showConsent(desc)   // 看完继续让他选，不把这次的选择丢掉
        return
      }
      if (pendingResolve) { pendingResolve({ event: 'disagree' }); pendingResolve = null }
      if (typeof lastDenied === 'function') lastDenied()
    },
    fail: function () {
      // 点遮罩关闭：按"暂不同意"处理，绝不能把 pendingResolve 悬着（否则后续接口全部静默失败）
      if (pendingResolve) { pendingResolve({ event: 'disagree' }); pendingResolve = null }
      if (typeof lastDenied === 'function') lastDenied()
    }
  })
}

function ensureRegistered() {
  if (registered) return
  if (typeof wx === 'undefined' || typeof wx.onNeedPrivacyAuthorization !== 'function') return
  registered = true
  wx.onNeedPrivacyAuthorization(function (resolve) {
    pendingResolve = resolve
    showConsent(privacyDesc || '为了完成这次操作，需要你同意《用户隐私保护指引》。')
  })
}

// withPrivacy(desc, run, onDenied)
//   desc     说明文案（一句人话：为什么需要、只用它做什么）
//   run      已同意（或无需同意）时执行 —— 正常调隐私接口即可，同意界面会自动出现
//   onDenied 用户当场拒绝时的降级文案（可选）
function withPrivacy(desc, run, onDenied) {
  const go = typeof run === 'function' ? run : function () {}
  privacyDesc = String(desc || '')
  lastDenied = typeof onDenied === 'function' ? onDenied : null

  if (typeof wx === 'undefined' || typeof wx.onNeedPrivacyAuthorization !== 'function') {
    // 老基础库 / 工具链桩环境：同步放行，页面行为不变
    go()
    return
  }
  ensureRegistered()
  go()
}

// 自检（只打控制台，不给用户看）：一次就能判断"到底卡在哪"。
//   needAuthorization=false            → 已同意，隐私不是原因
//   needAuthorization=true + 合约名为空 → **后台的《用户隐私保护指引》没配好/没生效**
//                                        （这种情况客户端怎么点都没用，必须去后台补）
//   openPrivacyContract=false          → 基础库过旧，连"查看指引"都打不开
// 排查"换头像点了没反应/同意了还是没用"时，先看这三行。
function diagnose() {
  if (typeof wx === 'undefined') return
  console.log('[privacy] onNeedPrivacyAuthorization=' + (typeof wx.onNeedPrivacyAuthorization === 'function') +
    ' openPrivacyContract=' + (typeof wx.openPrivacyContract === 'function'))
  if (typeof wx.getPrivacySetting !== 'function') {
    console.log('[privacy] 无 getPrivacySetting（基础库过旧，隐私校验按旧规则）')
    return
  }
  wx.getPrivacySetting({
    success: function (res) {
      const r = res || {}
      console.log('[privacy] needAuthorization=' + r.needAuthorization +
        ' 指引名=' + (r.privacyContractName || '(空：后台可能还没配好)'))
    },
    fail: function (err) {
      console.log('[privacy] getPrivacySetting 失败: ' + String((err && err.errMsg) || ''))
    }
  })
}

module.exports = { withPrivacy: withPrivacy, diagnose: diagnose }
