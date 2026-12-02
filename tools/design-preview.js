// tools/design-preview.js —— 把真实 wxss + 手写 DOM 拼成可截图的 HTML 预览
//
// 用途：改完样式后，在浏览器里用 1:1 的手机宽度看一眼，比在开发者工具里来回切页面快。
// 它**不是**运行时的东西，也不进上传包（输出到 .workbuddy/preview/，已在 ignore 列表里）。
//
// 口径：
//   · rpx → px 按 375 宽设备换算（1rpx = 0.5px），与真机 iPhone 视觉一致；
//   · page 选择器改写成 body（小程序里 page 就是根节点）；
//   · 只引真实存在的 wxss 文件，不复制样式，避免"预览好看、真机不对"。
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = path.join(ROOT, '.workbuddy', 'preview')

function rpxToPx(css) {
  return css.replace(/(\d+(?:\.\d+)?)rpx/g, function (_m, n) {
    return (Number(n) / 2) + 'px'
  })
}

function readCss(rel) {
  return pageToBody(rpxToPx(fs.readFileSync(path.join(ROOT, rel), 'utf8')))
}

// 小程序 page 选择器 → body。
// 逐文件先转再拼接：拼接后 page 前面是注释，^ 和 } 都匹配不上，变量块会整段失效
// （表现为所有 var(--color-*) 变空、卡片没有背景色和圆角）。
function pageToBody(css) {
  return css.replace(/(^|[};])(\s*)page(\s*)\{/gm, '$1$2body$3{')
}

function shell(title, cssList, bodyHtml) {
  const css = cssList.map(function (rel) {
    return '/* ' + rel + ' */\n' + readCss(rel)
  }).join('\n')
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN"><head><meta charset="utf-8" />',
    '<meta name="viewport" content="width=375, initial-scale=1" />',
    '<title>' + title + '</title>',
    '<style>',
    '* { box-sizing: border-box; }',
    /* body 做成纵向 flex：页面里的 .page 有 min-height:100vh（小程序里它就是一屏），
       流式排下来会把底栏顶到 100vh 之外、截图永远看不到。
       这里让 .page 吃掉剩余高度、底栏始终落在最底部。 */
    'body { margin: 0; width: 375px; min-height: 100vh; display: flex; flex-direction: column; }',
    'view, text { display: block; }',
    'text { display: inline; }',
    pageToBody(css),
    '.page { flex: 1 0 auto; min-height: 0; }',
    // 原生 tabBar 在真实小程序里是独立于 webview 的一层，这里用固定定位模拟，
    // 只为看"5 栏排布 + 图标长什么样"，不参与任何业务样式。
    TABBAR_CSS,
    '</style></head><body>',
    bodyHtml,
    '</body></html>'
  ].join('\n')
}

// 原生 tabBar 在真实小程序里是独立于 webview 的一层（由微信自己排版，5 栏必然均分）。
// 这里只是画一条"看起来一样"的底栏，所以用流式布局而不是 position:fixed ——
// 无头浏览器里 fixed + left/right:0 会按错误宽度铺开，最后两栏会被截掉，看着像"少了一栏"。
const TABBAR_CSS = [
  '.tb { display: flex; height: 50px; background: #fff; border-top: 1px solid #e5e5e5; }',
  '.tb__item { flex: 1; display: flex; flex-direction: column; align-items: center;',
  '  justify-content: center; color: #5F7A70; font-size: 10px; line-height: 1.2; }',
  '.tb__item--on { color: #1E7A5F; }',
  '.tb__icon { width: 27px; height: 27px; margin-bottom: 2px; }'
].join('\n')

const TAB_ITEMS = [
  { key: 'home', text: '首页', icon: 'home' },
  { key: 'archive', text: '档案', icon: 'archive' },
  { key: 'medicine', text: '药品', icon: 'medicine' },
  { key: 'plan', text: '用药', icon: 'plan' },
  { key: 'mine', text: '我的', icon: 'mine' }
]

function tabBarHtml(active) {
  return '<div class="tb">' + TAB_ITEMS.map(function (item) {
    const on = item.key === active
    return '<div class="tb__item' + (on ? ' tb__item--on' : '') + '">' +
      '<img class="tb__icon" src="../../assets/tabbar/' + item.icon + (on ? '-active' : '') + '.png" />' +
      '<div class="tb__text">' + item.text + '</div>' +
      '</div>'
  }).join('') + '</div>'
}

// ============ 子女端首页 ============
const homeBody = `
<view class="page">
  <view class="greet">
    <view class="greet__text">
      <view class="greet__hi">下午好，示例用户</view>
      <view class="greet__sub">今天由你守护妈妈的用药</view>
    </view>
    <view class="mode-switch">
      <text class="mode-switch__avatar">👨‍👩‍👧</text>
      <text class="mode-switch__text">子女端</text>
      <text class="mode-switch__arrows">⇄</text>
    </view>
  </view>

  <view class="fam-row">
    <view class="fam fam--on">
      <view class="fam__avatar">妈</view>
      <view class="fam__name">妈妈</view>
    </view>
    <view class="fam">
      <view class="fam__avatar">爸</view>
      <view class="fam__name">爸爸</view>
    </view>
    <view class="fam fam--add">
      <view class="fam__avatar fam__avatar--add">＋</view>
      <view class="fam__name">添加</view>
    </view>
  </view>

  <view class="card">
    <view class="progress-head">
      <view class="progress-ring" style="background-image: conic-gradient(#1E7A5F 0deg, #1E7A5F 240deg, #8FD8C0 240deg, #8FD8C0 360deg)">
        <view class="progress-ring__num">4/6</view>
      </view>
      <view class="progress-text">
        <view class="progress-text__title">妈妈今日用药</view>
        <view class="progress-text__sub">18:30 还有 2 次待确认</view>
      </view>
      <view class="progress-go">去确认 ›</view>
    </view>
  </view>

  <view class="alert-row">
    <text class="alert-row__icon">⚠️</text>
    <text class="alert-row__text">苯磺酸氨氯地平片仅剩 3 片，建议及时补货</text>
    <text class="alert-row__go">去处理</text>
  </view>

  <view class="vital-row">
    <view class="vital">
      <view class="vital__label">本周用药完成率</view>
      <view class="vital__value">86%</view>
      <view class="vital__sub">最近 7 天已确认 12/14 次</view>
    </view>
    <view class="vital">
      <view class="vital__label">下次复诊</view>
      <view class="vital__value vital__value--sm">10月24日</view>
      <view class="vital__sub">心内科 · 市第一医院</view>
    </view>
  </view>

  <view class="quick">
    <view class="quick__item">
      <text class="quick__icon">📋</text>
      <text class="quick__label">健康档案</text>
    </view>
    <view class="quick__item">
      <text class="quick__icon">💊</text>
      <text class="quick__label">药品管理</text>
      <text class="quick__badge">1 缺药</text>
    </view>
    <view class="quick__item">
      <text class="quick__icon">⏰</text>
      <text class="quick__label">用药计划</text>
    </view>
    <view class="quick__item">
      <text class="quick__icon">📅</text>
      <text class="quick__label">复诊提醒</text>
      <text class="quick__badge">6天</text>
    </view>
  </view>

  <view class="compliance-note">ℹ️ 小程序不提供血压 / 血糖测量功能，测量请使用家用血压计、血糖仪，测量结果可在「健康档案」中手动登记备查。</view>

  <view class="card">
    <view class="dynamic-title">
      <text class="dynamic-title__dot"></text>
      <text class="dynamic-title__text">家里动态</text>
      <text class="dynamic-title__all">全部 ›</text>
    </view>
    <view class="dynamic-item">08:12 妈妈已服用「苯磺酸氨氯地平片 1片」</view>
    <view class="dynamic-item">08:12 妈妈已服用「阿司匹林肠溶片 1片」</view>
    <view class="dynamic-item">12:05 妈妈已服用「二甲双胍 0.5g」</view>
  </view>
</view>`

// ============ 首页·未登录（游客态）============
// 2026-10-20 审核驳回整改的落地形态：不是遮罩、不是弹窗，就是页面里的一张卡。
// 四宫格、免责声明、底栏全都照常出现 —— 用户能先看、先点，只有真要数据时才去登录。
const homeGuestBody = `
<view class="page">
  <view class="greet">
    <view class="greet__text">
      <view class="greet__hi">你好</view>
      <view class="greet__sub">先看看能做什么，想用时再登录</view>
    </view>
  </view>

  <view class="card guest">
    <view class="guest__title">帮家人记得吃药，从一份档案开始</view>
    <view class="guest__desc">这个小程序能做的事，都写在下面。看完想用了，再登录也不迟。</view>
    <view class="guest__list">
      <view class="guest__row"><text class="guest__ico">📋</text><text class="guest__txt">健康档案：病情、过敏、医嘱、复诊，一处看全</text></view>
      <view class="guest__row"><text class="guest__ico">💊</text><text class="guest__txt">药品库存：还剩几盒，快吃完了提前提醒</text></view>
      <view class="guest__row"><text class="guest__ico">⏰</text><text class="guest__txt">用药提醒：该吃什么、吃没吃，一目了然</text></view>
      <view class="guest__row"><text class="guest__ico">👨‍👩‍👧</text><text class="guest__txt">全家一起看：子女端、老人端，同一份档案</text></view>
    </view>
    <view class="btn btn--primary btn--block guest__cta">微信一键登录</view>
    <view class="guest__note">登录只用来把档案存到你自己的账号下：不读取手机号，也不强制授权头像。</view>
    <view class="guest__brand">了解银龄安伴 ›</view>
  </view>

  <view class="quick">
    <view class="quick__item">
      <text class="quick__icon">📋</text>
      <text class="quick__label">健康档案</text>
    </view>
    <view class="quick__item">
      <text class="quick__icon">💊</text>
      <text class="quick__label">药品管理</text>
    </view>
    <view class="quick__item">
      <text class="quick__icon">⏰</text>
      <text class="quick__label">用药计划</text>
    </view>
    <view class="quick__item">
      <text class="quick__icon">📅</text>
      <text class="quick__label">复诊提醒</text>
    </view>
  </view>

  <view class="compliance-note">ℹ️ 小程序不提供血压 / 血糖测量功能，测量请使用家用血压计、血糖仪，测量结果可在「健康档案」中手动登记备查。</view>
</view>`

// ============ 老人端今日用药 ============
const todayBody = `
<view class="page" style="padding-bottom: 200px">
  <view class="ehead">
    <view class="ehead__app">银龄安伴</view>
    <view class="ehead__switch">
      <text class="ehead__avatar">👵</text>
      <text class="ehead__text">老人端</text>
      <text class="ehead__arrows">⇄</text>
    </view>
  </view>

  <view class="head">
    <view class="head__date">10月18日 周日</view>
    <view class="head__summary">今天一共 3 顿药，还有 2 顿没确认</view>
  </view>

  <view class="card progress">
    <view class="ring" style="background-image: conic-gradient(#1E7A5F 0deg, #1E7A5F 240deg, #8FD8C0 240deg, #8FD8C0 360deg)">
      <view class="ring__num">4/6</view>
    </view>
    <view class="progress__txt">
      <view class="progress__b">今日用药 4 / 6</view>
      <view class="progress__s">还剩 2 次 · 晚 18:30</view>
    </view>
  </view>

  <view class="ecard ecard--pending">
    <view class="etop"><view class="ecard__time">早 08:00</view></view>
    <view class="med-names">
      <view class="med__name"><text>苯磺酸氨氯地平片</text><text class="med__dose"> 1片</text></view>
      <view class="med__name"><text>阿司匹林肠溶片</text><text class="med__dose"> 1片</text></view>
    </view>
    <view class="ebtn-row">
      <view class="act">已经吃了</view>
      <view class="act">待会儿吃</view>
    </view>
  </view>

  <view class="ecard">
    <view class="etop"><view class="ecard__time ecard__time--muted">午 12:00</view></view>
    <view class="med-names">
      <view class="med__name med__name--muted"><text>二甲双胍缓释片</text><text class="med__dose"> 0.5g</text></view>
    </view>
    <view class="done">
      <view class="done__check">✓</view>
      <view class="done__txt">
        <view class="done__main">已服用 · 12:05</view>
        <view class="done__sub">点这里可以更正</view>
      </view>
    </view>
  </view>

  <view class="ecard">
    <view class="etop"><view class="ecard__time ecard__time--muted">早 08:00</view></view>
    <view class="med-names">
      <view class="med__name med__name--muted"><text>阿托伐他汀钙片</text></view>
    </view>
    <view class="done done--warn">
      <view class="done__check done__check--warn">!</view>
      <view class="done__txt">
        <view class="done__main done__main--warn">这顿没记上，已经过了时间</view>
        <view class="done__sub">要是真的吃过了，点一下补记</view>
      </view>
    </view>
  </view>

  <view class="t7">请按医生说的吃，别自己增减。不舒服就找家人或去医院。</view>

  <view class="etab">
    <view class="etab__item etab__item--on"><view class="etab__icon">💊</view><view class="etab__text">用药</view></view>
    <view class="etab__item"><view class="etab__icon">📷</view><view class="etab__text">识别</view></view>
    <view class="etab__item"><view class="etab__icon">🎤</view><view class="etab__text">语音</view></view>
    <view class="etab__item"><view class="etab__icon">🆘</view><view class="etab__text">SOS</view></view>
  </view>
</view>`

// ============ 骨架屏 ============
const skeletonBody = `
<view class="page">
  <view class="sk" aria-hidden="true">
    <view class="sk__fams">
      <view class="sk__fam"><view class="sk__circle sk__circle--lg"></view><view class="sk__bar sk__bar--tiny" style="width: 64%"></view></view>
      <view class="sk__fam"><view class="sk__circle sk__circle--lg"></view><view class="sk__bar sk__bar--tiny" style="width: 64%"></view></view>
      <view class="sk__fam"><view class="sk__circle sk__circle--lg"></view><view class="sk__bar sk__bar--tiny" style="width: 64%"></view></view>
      <view class="sk__fam"><view class="sk__circle sk__circle--lg"></view><view class="sk__bar sk__bar--tiny" style="width: 64%"></view></view>
    </view>
    <view class="sk__card">
      <view class="sk__row">
        <view class="sk__circle sk__circle--ring"></view>
        <view class="sk__row-body">
          <view class="sk__bar sk__bar--title" style="width: 58%"></view>
          <view class="sk__bar sk__bar--line" style="width: 78%"></view>
        </view>
      </view>
    </view>
    <view class="sk__duo">
      <view class="sk__tile"><view class="sk__bar sk__bar--tiny" style="width: 70%"></view><view class="sk__bar sk__bar--value" style="width: 44%"></view></view>
      <view class="sk__tile"><view class="sk__bar sk__bar--tiny" style="width: 62%"></view><view class="sk__bar sk__bar--value" style="width: 52%"></view></view>
    </view>
    <view class="sk__grid">
      <view class="sk__grid-item"><view class="sk__circle sk__circle--sm"></view><view class="sk__bar sk__bar--tiny" style="width: 72%"></view></view>
      <view class="sk__grid-item"><view class="sk__circle sk__circle--sm"></view><view class="sk__bar sk__bar--tiny" style="width: 72%"></view></view>
      <view class="sk__grid-item"><view class="sk__circle sk__circle--sm"></view><view class="sk__bar sk__bar--tiny" style="width: 72%"></view></view>
      <view class="sk__grid-item"><view class="sk__circle sk__circle--sm"></view><view class="sk__bar sk__bar--tiny" style="width: 72%"></view></view>
    </view>
  </view>
</view>`

// ============ 我的 ============
const mineBody = `
<view class="page">
  <view class="hero">
    <view class="hero__avatar">
      <view class="hero__avatar-text">已</view>
    </view>
    <view class="hero__body">
      <view class="hero__name">示例用户</view>
      <view class="hero__meta">已登录 · 子女端</view>
    </view>
  </view>

  <view class="section-title">当前身份</view>
  <view class="card">
    <view class="chip-row">
      <view class="chip chip--on">子女端</view>
      <view class="chip">老人端</view>
    </view>
  </view>

  <view class="actions">
    <view class="btn btn--plain btn--block">退出登录</view>
  </view>

  <view class="card">
    <view class="menu">
      <view class="menu__label">更改个人信息</view>
      <view class="menu__value">头像与昵称</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">通知设置</view>
      <view class="menu__value">额度与即时提醒</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">生成邀请码</view>
      <view class="menu__value">给家人一个 10 分钟有效的号码</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">加入家庭</view>
      <view class="menu__value">输入家人给的 6 位号码</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">AI 与数据</view>
      <view class="menu__value">AI 在帮您做什么、资料提供给了谁</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">隐私与授权</view>
      <view class="menu__value">逐项同意 / 可撤回</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">删除我的全部数据</view>
      <view class="menu__value">需二次确认</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu">
      <view class="menu__label">关于银龄安伴</view>
      <view class="menu__value">品牌页</view>
      <view class="menu__arrow">›</view>
    </view>
    <view class="menu menu--last">
      <view class="menu__label">清空本地缓存</view>
      <view class="menu__arrow">›</view>
    </view>
  </view>

  <view class="compliance-note">请按医生说的吃，别自己增减。不舒服就找家人或去医院。</view>
  <view class="footer">银龄安伴 v1.0.0</view>
</view>`

// 登录页（2026-10-19 极简版：图标 / 名称 / slogan / 协议勾选 / 一键登录）。
// 两点注意：
//   · 用 <img> 而不是 <image> —— 浏览器不认 image 标签，src 不会加载；
//   · 图片路径写相对（preview/ → ../../assets/），wxml 里那份是从根开始写的。
// 用 view 画按钮：HTML 的 button 有 UA 默认样式，会把 112rpx 高度和字号顶歪。
const loginBody = `
<view class="page login-page">
  <view class="login-stage">
    <img class="login-icon" src="../../assets/app-icon.png" alt="银龄安伴" />
    <view class="login-name">银龄安伴</view>
    <view class="login-slogan">银龄有伴 · 用药无忧</view>
  </view>

  <view class="login-foot">
    <view class="btn btn--block login-cta">微信一键登录</view>
    <view class="consent">
      <view class="consent__box consent__box--on"></view>
      <view class="consent__text">我已阅读并同意<text class="consent__link">《用户服务协议》</text><text class="consent__link">《隐私政策》</text></view>
    </view>
    <view class="login-skip">先不登录，随便看看</view>
  </view>
</view>`


const BASE = ['styles/variables.wxss', 'app.wxss']

const PAGES = [
  {
    name: 'login',
    title: '登录页（仅微信一键登录）',
    css: BASE.concat(['pages/consent/login.wxss']),
    body: loginBody
  },
  {
    name: 'home',
    title: '子女端首页',
    css: BASE.concat(['pages/index/index.wxss']),
    body: homeBody + tabBarHtml('home')
  },
  {
    name: 'home-guest',
    title: '首页·未登录（游客可浏览）',
    css: BASE.concat(['pages/index/index.wxss']),
    body: homeGuestBody + tabBarHtml('home')
  },
  {
    name: 'mine',
    title: '我的（tabBar 最右一栏）',
    css: BASE.concat(['pages/mine/mine.wxss']),
    body: mineBody + tabBarHtml('mine')
  },
  {
    name: 'today',
    title: '老人端今日用药',
    css: BASE.concat([
      'pages/elder/today.wxss',
      'components/elder-head/elder-head.wxss',
      'components/elder-tabbar/elder-tabbar.wxss'
    ]),
    body: todayBody
  },
  {
    name: 'skeleton',
    title: '骨架屏',
    css: BASE.concat(['components/skeleton/skeleton.wxss']),
    body: skeletonBody
  }
]

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true })

PAGES.forEach(function (page) {
  const html = shell(page.title, page.css, page.body)
  const file = path.join(OUT_DIR, page.name + '.html')
  fs.writeFileSync(file, html, 'utf8')
  console.log('preview: ' + path.relative(ROOT, file))
})
