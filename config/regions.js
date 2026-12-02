const OTHER = '其他（手动填写）'

const REGIONS = [
  {
    name: '四川省',
    cities: [
      {
        name: '达州市',
        districts: [
          { name: '万源市', towns: ['太平镇', '白沙镇', '青花镇', '旧院镇'] },
          { name: '通川区', towns: ['东城街道', '西城街道', '朝阳街道'] },
          { name: '宣汉县', towns: ['东乡镇', '南坝镇', '双河镇'] }
        ]
      },
      {
        name: '成都市',
        districts: [
          { name: '武侯区', towns: ['玉林街道', '桂溪街道', '簇桥街道'] },
          { name: '锦江区', towns: ['春熙路街道', '书院街街道'] },
          { name: '成华区', towns: ['猛追湾街道', '双桥子街道'] }
        ]
      },
      {
        name: '绵阳市',
        districts: [
          { name: '涪城区', towns: ['城厢街道', '工区街道'] },
          { name: '江油市', towns: ['中坝镇', '太平镇'] }
        ]
      }
    ]
  },
  {
    name: '北京市',
    cities: [
      {
        name: '北京市',
        districts: [
          { name: '朝阳区', towns: ['三里屯街道', '望京街道', '酒仙桥街道'] },
          { name: '海淀区', towns: ['中关村街道', '学院路街道'] },
          { name: '西城区', towns: ['金融街街道', '什刹海街道'] }
        ]
      }
    ]
  },
  {
    name: '上海市',
    cities: [
      {
        name: '上海市',
        districts: [
          { name: '黄浦区', towns: ['南京东路街道', '豫园街道'] },
          { name: '浦东新区', towns: ['陆家嘴街道', '花木街道'] },
          { name: '徐汇区', towns: ['徐家汇街道', '天平路街道'] }
        ]
      }
    ]
  },
  {
    name: '广东省',
    cities: [
      {
        name: '广州市',
        districts: [
          { name: '越秀区', towns: ['北京街道', '六榕街道'] },
          { name: '天河区', towns: ['天河南街道', '石牌街道'] }
        ]
      },
      {
        name: '深圳市',
        districts: [
          { name: '南山区', towns: ['粤海街道', '招商街道'] },
          { name: '福田区', towns: ['园岭街道', '福田街道'] }
        ]
      }
    ]
  },
  {
    name: '江苏省',
    cities: [
      {
        name: '南京市',
        districts: [
          { name: '鼓楼区', towns: ['湖南路街道', '宁海路街道'] },
          { name: '玄武区', towns: ['梅园新村街道'] }
        ]
      },
      {
        name: '苏州市',
        districts: [
          { name: '姑苏区', towns: ['观前街道', '平江街道'] },
          { name: '昆山市', towns: ['玉山镇', '花桥镇'] }
        ]
      }
    ]
  },
  {
    name: '浙江省',
    cities: [
      {
        name: '杭州市',
        districts: [
          { name: '西湖区', towns: ['西湖街道', '灵隐街道'] },
          { name: '余杭区', towns: ['良渚街道', '仓前街道'] }
        ]
      },
      {
        name: '宁波市',
        districts: [
          { name: '海曙区', towns: ['鼓楼街道', '南门街道'] }
        ]
      }
    ]
  }
]

function provinceNames() {
  return REGIONS.map(function (p) {
    return p.name
  }).concat([OTHER])
}

function cityNames(pi) {
  const province = REGIONS[pi]
  if (!province) return [OTHER]
  return province.cities.map(function (c) {
    return c.name
  }).concat([OTHER])
}

function districtNames(pi, ci) {
  const province = REGIONS[pi]
  const city = province && province.cities[ci]
  if (!city) return [OTHER]
  return city.districts.map(function (d) {
    return d.name
  }).concat([OTHER])
}

function townNames(pi, ci, di) {
  const province = REGIONS[pi]
  const city = province && province.cities[ci]
  const district = city && city.districts[di]
  if (!district) return [OTHER]
  return district.towns.slice().concat([OTHER])
}

// 四列联动：列变化后重算后续列的可选项
function buildRange(index) {
  const idx = index || [0, 0, 0, 0]
  return [
    provinceNames(),
    cityNames(idx[0]),
    districtNames(idx[0], idx[1]),
    townNames(idx[0], idx[1], idx[2])
  ]
}

function labelsOf(index) {
  const range = buildRange(index)
  return range.map(function (list, i) {
    return list[Math.min(index[i] || 0, list.length - 1)]
  })
}

function hasOther(labels) {
  return (labels || []).some(function (label) {
    return label === OTHER
  })
}

// 地址字符串：把「其他（手动填写）」换成手填内容，逐级拼接
function compose(labels, manual) {
  const parts = []
  ;(labels || []).forEach(function (label, i) {
    if (label === OTHER) {
      const text = String((manual || [])[i] || '').trim()
      if (text) parts.push(text)
      return
    }
    parts.push(label)
  })
  return parts.join('')
}

// 用已有地址反查选择器位置；返回 null = 子集里没有，走手动填写
function indexOfAddress(address) {
  const text = String(address || '').trim()
  if (!text) return null
  for (let pi = 0; pi < REGIONS.length; pi += 1) {
    const p = REGIONS[pi]
    if (text.indexOf(p.name) !== 0) continue
    for (let ci = 0; ci < p.cities.length; ci += 1) {
      const c = p.cities[ci]
      if (text.indexOf(c.name, p.name.length) !== p.name.length) continue
      for (let di = 0; di < c.districts.length; di += 1) {
        const d = c.districts[di]
        const prefix = p.name + c.name + d.name
        if (text.indexOf(prefix) !== 0) continue
        const rest = text.slice(prefix.length)
        if (!rest) return [pi, ci, di, 0]
        const ti = d.towns.indexOf(rest)
        if (ti > -1) return [pi, ci, di, ti]
      }
    }
  }
  return null
}

// 云端接口模式：'local' = 内置子集（离线兜底）；'remote' = 调 GET /api/region/list。
// 默认走 remote：行政区划本来就该由后端统一维护，前端不该自带一份会过期的副本。
// 接口失败时页面自动回落到内置子集，建档不会卡住（见 pages/family/bind.js applyRegionRange）。
const REGION_MODE = 'remote'

// 给定已选各级名称，返回下一级的候选（本地子集版；云端版由页面调接口）
function childrenOf(names) {
  const picked = names || []
  if (!picked.length) return provinceNames()
  const province = REGIONS.filter(function (p) { return p.name === picked[0] })[0]
  if (!province) return [OTHER]
  if (picked.length === 1) return cityNames(REGIONS.indexOf(province))
  const city = province.cities.filter(function (c) { return c.name === picked[1] })[0]
  if (!city) return [OTHER]
  if (picked.length === 2) return districtNames(REGIONS.indexOf(province), province.cities.indexOf(city))
  const district = city.districts.filter(function (d) { return d.name === picked[2] })[0]
  if (!district) return [OTHER]
  return district.towns.slice().concat([OTHER])
}

module.exports = {
  REGION_MODE: REGION_MODE,
  childrenOf: childrenOf,
  OTHER: OTHER,
  REGIONS: REGIONS,
  buildRange: buildRange,
  labelsOf: labelsOf,
  hasOther: hasOther,
  compose: compose,
  indexOfAddress: indexOfAddress
}
