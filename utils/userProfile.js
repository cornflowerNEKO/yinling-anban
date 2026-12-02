// utils/userProfile.js —— 用户资料（头像/昵称）的共用逻辑
//
// 为什么抽出来：这块原来是「我的」页里的私有方法，2026-10-15 用户要求把
// 「更改个人信息」也做成独立页面，于是变成**两处都要用**同一套规则。
// 其中有一条特别不能漂移：
//   `chooseAvatar` 给的是**临时路径**（wxfile://tmp_xxx），小程序重启即失效 ——
//   凡是渲染头像的地方都必须把它当"没有头像"，否则会渲染出一张空白图。
// 所以判定与读取统一放这里，页面只管调。
'use strict'

const api = require('../api/index')

// 头像值 → 可直接喂给 <image src> 的地址（没有/已失效则返回空串）
function avatarSrcOf(userInfo) {
  const raw = String((userInfo && userInfo.avatarUrl) || '')
  if (!raw) return ''
  if (raw.indexOf('data:') === 0) return raw
  // 历史数据：早期版本存的是**裸 base64**（没有 data: 前缀）。
  // 这是「换了头像却显示不出来」的根源之一 —— 裸串既不以 data: 开头，
  // 也不像 URL，会被下面当成失效相对路径丢掉。按图片魔数补前缀即可救回，
  // 不用让用户重新选一次（"我换过了怎么还是空白"就是这么来的）。
  if (raw.indexOf('/9j/') === 0 || raw.indexOf('iVBORw0KGgo') === 0) return dataUrlOf(raw)
  // 临时路径（wxfile://）/ 相对路径：已不可用，视为没头像
  if (raw.indexOf('wxfile://') === 0 ||
      (raw.indexOf('http://') !== 0 && raw.indexOf('https://') !== 0 && raw.indexOf('cloud://') !== 0)) {
    return ''
  }
  // 未来若改用云存储直链，可直接返回
  return raw
}

// 头像转 base64：压缩到 200px 见方足够（只当小圆头像用，压太大白白撑大云库文档）。
// 单张控制在 ~20KB 内，base64 约 27KB，离文档 16MB 上限极远。
function readAvatarBase64(path) {
  return new Promise(function (resolve, reject) {
    if (!path) { reject(new Error('没有头像文件')); return }
    const fs = wx.getFileSystemManager()
    const finish = function (p) {
      try {
        const b64 = String(fs.readFileSync(p, 'base64') || '')
        if (b64) resolve(b64)
        else reject(new Error('空图片'))
      } catch (e) {
        reject(e)
      }
    }
    if (typeof wx.compressImage !== 'function') { finish(path); return }
    wx.compressImage({
      src: path,
      quality: 80,
      compressedWidth: 200,
      compressedHeight: 200,
      success: function (c) { finish(c.tempFilePath || path) },
      // 压缩失败就用原图：能显示比"为了小而失败"更重要
      fail: function () { finish(path) }
    })
  })
}

// 裁剪成方形（微信自带裁剪界面：可拖动、可缩放 —— 这就是其它小程序的通行做法）。
// 用官方 `wx.cropImage({src, cropScale})`：不自己写 canvas 裁剪器，省一堆代码与机型坑。
// 三种情况都要能收敛：
//   · 基础库不支持 → **原样返回**（不能因为裁剪而让人换不了头像）；
//   · 用户取消裁剪 → 返回空串（调用方据此中止这次选择，别拿原图顶上去）；
//   · 裁剪失败（个别机型）→ 退回原图，能不空着就不空着。
function cropSquare(path, cropScale) {
  return new Promise(function (resolve) {
    if (!path) { resolve(''); return }
    if (typeof wx.cropImage !== 'function') {
      console.log('[avatar] 基础库不支持 cropImage，跳过裁剪')
      resolve(path)
      return
    }
    wx.cropImage({
      src: path,
      cropScale: cropScale || '1:1',
      success: function (res) {
        const p = (res && res.tempFilePath) || ''
        console.log('[avatar] 裁剪完成，用裁剪结果')
        resolve(p || path)
      },
      fail: function (err) {
        const raw = String((err && err.errMsg) || '')
        console.log('[avatar] cropImage 失败: ' + raw)
        if (raw.indexOf('cancel') > -1) { resolve(''); return }
        resolve(path)
      }
    })
  })
}

// 保存到后端（昵称/头像）；失败会 reject，由页面决定怎么提示与回滚
function update(patch) {
  return api.user.update(patch)
}

// 纯 base64 → 可直接喂给 <image src> 的 data URL。
// 为什么要判格式：相册里可能是 PNG，`wx.compressImage` 成功时又通常是 JPEG；
// 前缀写死 jpeg 会让部分机型把 PNG 渲染成裂图（宁可多这 4 行）。
function dataUrlOf(b64) {
  const s = String(b64 || '')
  if (!s) return ''
  if (s.indexOf('data:') === 0) return s
  // JPEG 的 base64 以 /9j/ 开头；PNG 以 iVBORw0KGgo 开头
  if (s.indexOf('/9j/') === 0) return 'data:image/jpeg;base64,' + s
  if (s.indexOf('iVBORw0KGgo') === 0) return 'data:image/png;base64,' + s
  return 'data:image/jpeg;base64,' + s
}

module.exports = {
  avatarSrcOf: avatarSrcOf,
  readAvatarBase64: readAvatarBase64,
  update: update,
  dataUrlOf: dataUrlOf,
  cropSquare: cropSquare
}
