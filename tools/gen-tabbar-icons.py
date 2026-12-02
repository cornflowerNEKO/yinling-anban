"""生成 tabBar 图标（81x81，透明背景）。

用法：python tools/gen-tabbar-icons.py
"""

import os

from PIL import Image, ImageDraw

SIZE = 81
SCALE = 4
CANVAS = SIZE * SCALE

# 未选中 #5F7A70（对白 4.66:1）、选中 #1E7A5F（5.24:1）—— 与 app.json tabBar 文字色一致
NORMAL = (95, 122, 112, 255)
ACTIVE = (30, 122, 95, 255)

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "tabbar")


def new_canvas():
    return Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))


def px(ratio):
    return CANVAS * ratio


def draw_home(color):
    img = new_canvas()
    draw = ImageDraw.Draw(img)
    draw.polygon(
        [(px(0.5), px(0.08)), (px(0.96), px(0.46)), (px(0.04), px(0.46))],
        fill=color,
    )
    draw.rounded_rectangle(
        [px(0.16), px(0.42), px(0.84), px(0.92)],
        radius=px(0.05),
        fill=color,
    )
    draw.rounded_rectangle(
        [px(0.42), px(0.62), px(0.58), px(0.92)],
        radius=px(0.02),
        fill=(0, 0, 0, 0),
    )
    return img


def draw_mine(color):
    img = new_canvas()
    draw = ImageDraw.Draw(img)
    draw.ellipse([px(0.32), px(0.08), px(0.68), px(0.44)], fill=color)
    draw.pieslice([px(0.14), px(0.46), px(0.86), px(1.24)], start=180, end=360, fill=color)
    return img


def draw_archive(color):
    """档案：带夹子的病历板"""
    img = new_canvas()
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(
        [px(0.14), px(0.1), px(0.86), px(0.94)],
        radius=px(0.09),
        fill=color,
    )
    draw.rounded_rectangle(
        [px(0.34), px(0.02), px(0.66), px(0.2)],
        radius=px(0.05),
        fill=color,
    )
    for i, y in enumerate((0.38, 0.56, 0.74)):
        right = 0.72 if i != 1 else 0.6
        draw.rounded_rectangle(
            [px(0.3), px(y), px(right), px(y + 0.07)],
            radius=px(0.035),
            fill=(0, 0, 0, 0),
        )
    return img


def draw_medicine(color):
    """药品：斜放的胶囊"""
    img = new_canvas()
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(
        [px(0.02), px(0.34), px(0.98), px(0.66)],
        radius=px(0.16),
        fill=color,
    )
    draw.rectangle([px(0.48), px(0.34), px(0.52), px(0.66)], fill=(0, 0, 0, 0))
    return img


def draw_plan(color):
    """用药计划：日历"""
    img = new_canvas()
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(
        [px(0.08), px(0.16), px(0.92), px(0.94)],
        radius=px(0.1),
        fill=color,
    )
    for x in (0.26, 0.62):
        draw.rounded_rectangle(
            [px(x), px(0.02), px(x + 0.12), px(0.3)],
            radius=px(0.05),
            fill=color,
        )
    for row in (0.42, 0.62):
        for x in (0.22, 0.44, 0.66):
            draw.rounded_rectangle(
                [px(x), px(row), px(x + 0.14), px(row + 0.12)],
                radius=px(0.03),
                fill=(0, 0, 0, 0),
            )
    return img


def ascii_preview(img, width=27):
    small = img.resize((width, width // 2 + 1), Image.LANCZOS)
    lines = []
    for y in range(small.height):
        line = ""
        for x in range(small.width):
            alpha = small.getpixel((x, y))[3]
            line += "#" if alpha > 160 else ("+" if alpha > 60 else ".")
        lines.append(line)
    return "\n".join(lines)


def main():
    out = os.path.normpath(OUT_DIR)
    os.makedirs(out, exist_ok=True)

    # 「我的」2026-10-18 起重新成为 tabBar 第 5 栏（用户要求：与其他微信小程序一致，
    # 提到最右一栏）。mine.png / mine-active.png 若缺失，也可用零依赖的
    # tools/gen-mine-tab.js 生成（形状与下面 draw_mine 逐参数一致，不需要 Pillow）。
    jobs = [
        ("home.png", draw_home, NORMAL),
        ("home-active.png", draw_home, ACTIVE),
        ("archive.png", draw_archive, NORMAL),
        ("archive-active.png", draw_archive, ACTIVE),
        ("medicine.png", draw_medicine, NORMAL),
        ("medicine-active.png", draw_medicine, ACTIVE),
        ("plan.png", draw_plan, NORMAL),
        ("plan-active.png", draw_plan, ACTIVE),
        ("mine.png", draw_mine, NORMAL),
        ("mine-active.png", draw_mine, ACTIVE),
    ]

    for name, painter, color in jobs:
        image = painter(color).resize((SIZE, SIZE), Image.LANCZOS)
        path = os.path.join(out, name)
        image.save(path, "PNG")
        print("wrote %s (%dx%d)" % (path, image.width, image.height))

    print()
    print("home 预览:\n" + ascii_preview(draw_home(NORMAL)))


if __name__ == "__main__":
    main()
