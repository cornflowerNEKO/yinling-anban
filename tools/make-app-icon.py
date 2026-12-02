"""tools/make-app-icon.py —— 把品牌图裁成登录页用的圆形 App 图标

源图：.workbuddy/brand/app-icon-source.jpg（1280×1280，含圆形徽标 + 中文名 + 水印）
输出：assets/app-icon.png

为什么要处理，不能直接用原图：
  1. 源图下方烧进了「银龄安伴」四个字，而页面里的名字是文本渲染的，直接用会重复；
  2. 源图是一整块白底方图，压在浅绿页面背景上会显出一个方块；
  3. 右下角有生成工具的水印，不在徽标范围内，裁成圆形后自然被排除。

实测几何（脚本里写死，源图换了要重新量）：
  圆心 (633, 521)、外环半径 389 —— 由中心行/中心列的边界反推，
  四个方向的边界（上 133 / 下 909 / 左 242 / 右 1023）与这个圆心半径一致。

用法：
  python tools/make-app-icon.py                # 默认 320
  python tools/make-app-icon.py --size 512     # 换尺寸
  python tools/make-app-icon.py --colors 0     # 关闭调色板量化（存真彩色 PNG）
"""

import argparse
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, '.workbuddy', 'brand', 'app-icon-source.jpg')
OUT = os.path.join(ROOT, 'assets', 'app-icon.png')

CX, CY = 633, 521
R = 389          # 外环半径
PAD = 6          # 裁切时多留几像素，蒙版只到 R+2，边缘不会贴死
MASK_R = R + 2   # 蒙版半径略大于外环，保证环本身不被削掉
SS = 4           # 蒙版超采样倍数（缩小后就是抗锯齿）

# 为什么默认 320：页面里显示 208rpx，3 倍屏折合约 312 物理像素，320 刚好够锐。
# 为什么默认量化到 256 色：这幅图是扁平插画，256 色肉眼无差别，
# 但真彩色 PNG 要 130 KB，量化后 21 KB —— 一个登录页图标没必要占掉主包 1/6 的余量。
# （量化只对 RGBA 生效的前提是 FASTOCTREE，MEDIANCUT 不收带 alpha 的图。）
DEFAULT_SIZE = 320
DEFAULT_COLORS = 256


def build(src, size):
    im = Image.open(src).convert('RGB')
    side = 2 * (R + PAD)
    box = (CX - (R + PAD), CY - (R + PAD), CX + (R + PAD), CY + (R + PAD))
    art = im.crop(box)

    # 高分辨率蒙版再缩小：等价于 4x4 超采样，圆边缘不会有锯齿
    mask = Image.new('L', (side * SS, side * SS), 0)
    d = ImageDraw.Draw(mask)
    c = (side * SS) / 2.0
    r = MASK_R * SS
    d.ellipse([c - r, c - r, c + r, c + r], fill=255)
    mask = mask.resize((side, side), Image.LANCZOS)

    art.putalpha(mask)
    return art.resize((size, size), Image.LANCZOS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--size', type=int, default=DEFAULT_SIZE)
    ap.add_argument('--colors', type=int, default=DEFAULT_COLORS,
                    help='调色板颜色数；0 = 不量化（真彩色 PNG，文件大得多）')
    ap.add_argument('--src', default=SRC)
    ap.add_argument('--out', default=OUT)
    args = ap.parse_args()

    if not os.path.exists(args.src):
        raise SystemExit('源图不存在: ' + args.src)

    icon = build(args.src, args.size)
    if args.colors:
        # FASTOCTREE 是唯二支持 RGBA 的量化算法（MEDIANCUT 会直接抛 ValueError）。
        # dither 必须关：Floyd–Steinberg 会把扁平色块打成高频噪点，
        # 浏览器再把 384 缩到 120 显示时噪点被平均成一层灰雾 —— 图标看着"发虚"就是这个原因。
        icon = icon.quantize(colors=args.colors, method=Image.FASTOCTREE, dither=Image.NONE)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    icon.save(args.out, 'PNG', optimize=True)
    kb = os.path.getsize(args.out) / 1024.0
    print('wrote %s (%dx%d, %.1f KB)' % (os.path.relpath(args.out, ROOT), args.size, args.size, kb))


if __name__ == '__main__':
    main()
