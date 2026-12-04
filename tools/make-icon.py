#!/usr/bin/env python3
"""生成 DeskFlow 应用图标（build/icon.ico、build/icon.png、assets/icon-256.png）。

要点：
- 底板用浅色圆角块 + 细边，深色任务栏上看得见，浅色任务栏靠藏青图形本身。
- 16/24/32/48/64 用未压缩的 BMP 条目写进 ico —— 只用 PNG 条目的 ico 在部分
  Windows 上任务栏会渲染成空白方块，这是「任务栏图标不显示」的常见原因。
"""
import os
import struct
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INK = (51, 73, 111, 255)        # --indigo-600
INK_SOFT = (197, 207, 224, 255)  # indigo-200
PLATE = (51, 73, 111, 255)
EDGE = (39, 56, 90, 255)
BAR = (51, 73, 111, 255)

S = 1024


def rr(d, box, r, fill=None, outline=None, width=0):
    d.rounded_rectangle(box, radius=r, fill=fill, outline=outline, width=width)


def master():
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    m = 40
    rr(d, (m, m, S - m, S - m), 224, fill=PLATE, outline=EDGE, width=14)
    # 后一张卡（浅）
    rr(d, (232, 258, 632, 636), 56, fill=INK_SOFT)
    # 前一张卡（藏青）
    rr(d, (376, 396, 792, 800), 60, fill=(255, 255, 255, 255))
    # 卡片上的两条横杠
    rr(d, (444, 486, 660, 520), 17, fill=BAR)
    rr(d, (444, 566, 588, 600), 17, fill=BAR)
    return img


def resized(img, size):
    return img.resize((size, size), Image.LANCZOS)


def dib_bytes(im):
    """32bpp BGRA + AND 掩码，写成 ico 里的 BMP 条目。"""
    w, h = im.size
    px = im.convert('RGBA').load()
    rows = []
    for y in range(h - 1, -1, -1):
        row = bytearray()
        for x in range(w):
            r, g, b, a = px[x, y]
            row += bytes((b, g, r, a))
        rows.append(bytes(row))
    pixels = b''.join(rows)
    mask_row = ((w + 31) // 32) * 4
    mask = b'\x00' * (mask_row * h)
    header = struct.pack('<IiiHHIIiiII', 40, w, h * 2, 1, 32, 0, len(pixels) + len(mask), 0, 0, 0, 0)
    return header + pixels + mask


def png_bytes(im):
    import io
    b = io.BytesIO()
    im.save(b, format='PNG', optimize=True)
    return b.getvalue()


def write_ico(path, entries):
    blobs = []
    out = bytearray(struct.pack('<HHH', 0, 1, len(entries)))
    offset = 6 + 16 * len(entries)
    for size, data in entries:
        w = 0 if size >= 256 else size
        out += struct.pack('<BBBBHHII', w, w, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
        blobs.append(data)
    with open(path, 'wb') as f:
        f.write(bytes(out))
        for b in blobs:
            f.write(b)


def main():
    m = master()
    m.save(os.path.join(ROOT, 'build', 'icon.png'))
    resized(m, 256).save(os.path.join(ROOT, 'assets', 'icon-256.png'))
    resized(m, 512).save(os.path.join(ROOT, 'build', 'icon-512.png'))

    sizes = [16, 24, 32, 48, 64, 128, 256]
    entries = []
    for s in sizes:
        im = resized(m, s)
        entries.append((s, png_bytes(im) if s >= 128 else dib_bytes(im)))
    write_ico(os.path.join(ROOT, 'build', 'icon.ico'), entries)
    # 打进 asar 的那一份：窗口/任务栏图标在打包后也能取到多尺寸 ico
    os.makedirs(os.path.join(ROOT, 'src', 'assets'), exist_ok=True)
    write_ico(os.path.join(ROOT, 'src', 'assets', 'icon.ico'), entries)
    # NSIS 安装器只用小图标，给它一份 16~128 的
    write_ico(os.path.join(ROOT, 'build', 'icon-nsis.ico'), [e for e in entries if e[0] <= 128])
    print('icon ok')


if __name__ == '__main__':
    main()
