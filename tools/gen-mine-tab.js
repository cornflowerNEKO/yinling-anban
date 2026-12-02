// tools/gen-mine-tab.js —— 生成「我的」这一栏的 tabBar 图标（零依赖，不需要 Pillow）
//
// 为什么单独一个脚本：其余四组图标由 tools/gen-tabbar-icons.py（PIL）生成，
// 而 Pillow 不是本机必备依赖。这里用纯 node 画同样的形状，保证无 PIL 环境也能补齐。
// 形状与 py 版 draw_mine **逐参数一致**：头 = 半径 0.18 的圆（圆心 0.5/0.26），
// 肩 = 上半椭圆（圆心 0.5/0.85，半径 0.36/0.39），与 py 的
// ellipse([0.32,0.08,0.68,0.44]) + pieslice([0.14,0.46,0.86,1.24],180,360) 等价。
//
// 尺寸 81x81、透明底、两种状态色与 app.json 的 tabBar 配色一致：
//   未选中 #5F7A70（对白 4.66:1）、选中 #1E7A5F（5.24:1）。
//
// 用法：node tools/gen-mine-tab.js

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const SIZE = 81
const SS = 4 // 每像素 4x4 超采样，边缘才不会有锯齿
const NORMAL = [95, 122, 112]
const ACTIVE = [30, 122, 95]
const OUT_DIR = path.join(__dirname, '..', 'assets', 'tabbar')

// ---------- 形状判定（归一化坐标 0..1） ----------
function inHead(x, y) {
  const dx = x - 0.5
  const dy = y - 0.26
  return dx * dx + dy * dy <= 0.18 * 0.18
}

function inShoulder(x, y) {
  if (y > 0.85) return false
  const dx = (x - 0.5) / 0.36
  const dy = (y - 0.85) / 0.39
  return dx * dx + dy * dy <= 1
}

function paint(color) {
  const raw = Buffer.alloc(SIZE * SIZE * 4)
  const n = SIZE * SS
  for (let py = 0; py < SIZE; py += 1) {
    for (let px = 0; px < SIZE; px += 1) {
      let hit = 0
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const x = (px * SS + sx + 0.5) / n
          const y = (py * SS + sy + 0.5) / n
          if (inHead(x, y) || inShoulder(x, y)) hit += 1
        }
      }
      const alpha = Math.round((255 * hit) / (SS * SS))
      const i = (py * SIZE + px) * 4
      raw[i] = color[0]
      raw[i + 1] = color[1]
      raw[i + 2] = color[2]
      raw[i + 3] = alpha
    }
  }
  return raw
}

// ---------- PNG 编码（RGBA8，filter 0） ----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  }
  return (c ^ 0xFFFFFFFF) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

function encodePng(rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)
  ihdr.writeUInt32BE(SIZE, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  // 每行前加一个 filter 字节（0 = None）
  const lines = Buffer.alloc(SIZE * (SIZE * 4 + 1))
  for (let y = 0; y < SIZE; y += 1) {
    const dst = y * (SIZE * 4 + 1)
    lines[dst] = 0
    rgba.copy(lines, dst + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(lines, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function write(name, color) {
  const file = path.join(OUT_DIR, name)
  fs.writeFileSync(file, encodePng(paint(color)))
  console.log('wrote %s (%dx%d)', path.relative(path.join(__dirname, '..'), file), SIZE, SIZE)
}

fs.mkdirSync(OUT_DIR, { recursive: true })
write('mine.png', NORMAL)
write('mine-active.png', ACTIVE)
