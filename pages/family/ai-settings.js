// pages/family/ai-settings —— 「AI 与数据」（子女端查看页）
//
// 这一页回答的是**家人真正会问的问题**：AI 帮我做了什么、我的资料给了谁、怎么关掉。
// ⚠️ 硬规矩（2026-10-12 用户实测反馈后立的）：**文案是给家人看的，不是给开发者看的**。
// 不许出现文件名/路径、npm、环境变量、接口格式、供应商候选清单、"重启后端"、MOCK/真实接口。
//    · 提供方只展示"公司名"（隐私指引披露的是公司，不是模型版本号）
//    · 原始 baseUrl / model 属于工程细节，不再展示给用户；要用它们排障请走 /health
//    · 关掉 AI 的入口指向「我的 → 隐私与授权」，而不是让用户去改配置
var api = require('../../api/index')
var storage = require('../../utils/storage')

// 服务地址 → 用户看得懂的公司名。认不出就如实说"外部 AI 服务"，不猜、也不把域名甩给用户。
function providerName(baseUrl) {
  var u = String(baseUrl || '').toLowerCase()
  if (!u) return ''
  if (u.indexOf('deepseek') > -1) return '深度求索（DeepSeek）'
  if (u.indexOf('siliconflow') > -1) return '硅基流动（SiliconFlow）'
  if (u.indexOf('volces') > -1 || u.indexOf('volcengine') > -1) return '火山引擎（豆包）'
  if (u.indexOf('dashscope') > -1 || u.indexOf('aliyun') > -1) return '阿里云（通义千问）'
  if (u.indexOf('bigmodel') > -1 || u.indexOf('zhipu') > -1) return '智谱（GLM）'
  if (u.indexOf('openai') > -1) return 'OpenAI'
  return '外部 AI 服务提供方'
}

Page({
  data: {
    loading: true,
    status: null,
    providers: { text: '', vision: '', asr: '' },
    // 语音识别上次失败的原因（老人端语音页会写进本地）：让家人知道该充值/改配置了
    asrFail: null
  },

  onLoad() {
    this.loadStatus()
  },

  onShow() {
    this.setData({ asrFail: storage.get('asr_fail', null) })
    if (!this.data.loading) this.loadStatus()
  },

  loadStatus() {
    var that = this
    // 本机有一次语音失败过：只用来决定"要不要提示"，**不展示原因**
    // （余额/密钥这类是内部信息，家人的视角是"现在能不能用、我该做什么"）
    var fail = storage.get('asr_fail', null)
    this.setData({ loading: true, asrFail: fail && fail.code ? fail : null })
    api.ai.status().then(
      function (res) {
        var st = res || {}
        that.setData({
          loading: false,
          status: st,
          providers: {
            text: providerName(st.text && st.text.baseUrl),
            vision: providerName(st.vision && st.vision.baseUrl),
            asr: providerName(st.asr && st.asr.baseUrl)
          }
        })
      },
      function () {
        // 拿不到状态时给用户一句人话 + 重试；不要暴露内部错误文本
        that.setData({ loading: false, status: null })
      }
    )
  },

  onRefresh() {
    this.loadStatus()
  }
})
