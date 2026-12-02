// 数据版本号 —— 专门为「页面跳转不卡」服务的一个极简机制。
//
// 背景：档案页 profile 一次要拉 6 个接口，而且 onShow 每次都全量重拉一遍。
// 从「我的」或子页返回时，数据往往一个字都没变，却要重新等 6 个请求回来再整页
// setData——这一步就是用户感觉到的「跳转卡」。
//
// 用法：
//   · 任何写操作成功后调用 dbVersion.bump()（建档 / 编辑保存 / 老人端确认等）
//   · 页面 onShow 时：若版本与上次看到的相同、且本地已有数据，就不再拉取
//
// 兜底：页面侧还会带一个「过期时间」判断（见 profile.js 的 STALE_MS），
// 万一有写操作漏了 bump，最多延迟一次刷新就能追上，不会永久停在旧数据上。

let version = 0

function get() {
  return version
}

function bump() {
  version += 1
  return version
}

module.exports = {
  get: get,
  bump: bump
}
