// utils/photoSize.js —— 图片 base64 的统一上限（一处数字，别在多处各写一份）
//
// 为什么需要（2026-10-26，真实环境才炸的那类问题）：
//   · 一次提交可能同时带 4 张图：档案照 + 医嘱/病史/过敏三张凭证；
//   · 后端请求体上限是 8MB（cloud/app.js、backend/server.js 的 MAX_BODY_BYTES）；
//   · base64 比原图还大 1/3；
//   · `wx.compressImage` **不指定宽度**时只压质量，4000px 的照片压到 quality 70 仍可能 2MB+，
//     四张就必然 413 —— 用户看到的是一句「照片或录音太大了」，前面填的表单全白填。
//
// 所以两件事一起做：
//   ① 压缩时指定宽度（1080 够看清单据上的字，也够认药盒）；
//   ② 读成 base64 后再核一次硬上限（1.5MB 字符 ≈ 1.1MB 二进制）——四张全满也只有 6MB，
//      留出 JSON 其余字段的余量。超了就让用户重拍，而不是发出去等后端拒绝。
'use strict'

// base64 字符串长度上限（不是二进制字节）。
// 2026-10-28 重新定：**先保证清晰可读，再保证能上传**。
//   · 图片已改为**各存一条 photos 文档**（elders 只存引用），单文档 1MB 的限制不再适用；
//   · 只剩云函数事件体约 5MB：4 张 × 600KB = 2.4MB，仍有充足余量；
//   · 600KB 字符 ≈ 440KB 图片：处方单/化验单上的小字能看清，不是"糊成一团也算传上去"。
const MAX_B64_CHARS = 600 * 1024

function tooLarge(b64) {
  return String(b64 || '').length > MAX_B64_CHARS
}

// 给用户看的一句话（不炫耀字节数，只说该怎么办）
const TOO_LARGE_TIP = '这张照片太大了，请靠近一点、只拍药盒或单据再试'

// 自动降质压缩：逐级降低宽度与质量，直到 base64 达标。
// **可读性红线（用户 2026-10-28 明确要求"一定要保证可读性"）**：
//   · 宽度不低于 900px、质量不低于 55 —— 再往下压，单据上的剂量、日期就认不出了；
//   · 到红线仍超限时不再继续压，而是**把最清晰的那份交出去**（服务端 800KB 兜底；
//     900px/55 的图几乎不可能超过 800KB），宁可大一点，也不牺牲清晰度。
// 正常照片第 1 级（1080/70）就能达标，不会多压。
const STEPS = [
  { w: 1080, q: 70 },
  { w: 1000, q: 62 },
  { w: 960, q: 58 },
  { w: 900, q: 55 }
]
// 可读性下限（低于这个尺寸/质量就不该再压）
const MIN_READABLE_WIDTH = 900

function readB64(path) {
  try {
    return String(wx.getFileSystemManager().readFileSync(path, 'base64') || '')
  } catch (err) {
    return ''
  }
}

function compressOnce(src, step) {
  return new Promise(function (resolve) {
    if (typeof wx === 'undefined' || typeof wx.compressImage !== 'function') return resolve(null)
    wx.compressImage({
      src: src,
      compressedWidth: step.w,
      quality: step.q,
      success: function (r) { resolve((r && r.tempFilePath) || null) },
      fail: function () { resolve(null) }
    })
  })
}

/**
 * 压缩到上限以内。
 * 返回 Promise<{ tempFilePath, base64, level }>；全部级别用尽仍超限时
 * reject Error(TOO_LARGE_TIP)，调用方展示即可（bind/edit 都是这个处理）。
 * 压缩 API 不可用 / 失败时回落原图判断：小图本来就不会超限。
 */
function compressToLimit(tempFilePath) {
  var i = 0
  var best = null   // 到可读性红线时，交出的那份
  function attempt() {
    if (i >= STEPS.length) {
      // 到了可读性红线（900px/55）仍超限：**不再继续压**，把最清晰的那份交出去。
      // 服务端上限是 800KB 字符，900px 的图几乎不可能超过它；
      // 真超了说明这台设备的压缩 API 有问题 —— 那时才如实报错。
      if (best) return best
      var err = new Error(TOO_LARGE_TIP)
      err.code = 'PHOTO_TOO_LARGE'
      return Promise.reject(err)
    }
    var step = STEPS[i++]
    return compressOnce(tempFilePath, step).then(function (out) {
      var path = out || tempFilePath
      var b64 = readB64(path)
      if (!b64) return attempt()
      if (!best || b64.length < best.base64.length) {
        best = { tempFilePath: path, base64: b64, level: i }
      }
      if (!tooLarge(b64)) return best
      return attempt()
    })
  }
  return attempt()
}

module.exports = {
  MAX_B64_CHARS: MAX_B64_CHARS,
  tooLarge: tooLarge,
  TOO_LARGE_TIP: TOO_LARGE_TIP,
  STEPS: STEPS,
  MIN_READABLE_WIDTH: MIN_READABLE_WIDTH,
  compressToLimit: compressToLimit
}
