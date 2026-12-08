#!/usr/bin/env python3
"""大肥鱼陪看桥 · 图标：把系统 🐳 emoji 栅格化成四档 PNG（不再自绘鲸鱼）。

主人生气了：自己画的白鲸不像样，直接用系统 emoji。所以这里**不做任何几何造型**，
只做一件事：让 Chrome 用 Noto Color Emoji 把 🐳 画出来，裁掉四周空白、居中成正方形，
再降采样成 16/32/48/128 四张**透明背景**的 PNG。

- 字体：/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf（系统已装，CBDT 位图字体，
  原生 136px 一档；这里放大到 512px 视口渲染，Chrome 负责缩放，最后统一 LANCZOS 降采样）
- 渲染：google-chrome --headless=new 截图（PIL 直接读 CBDT 需要 fonttools，没必要）
- 输出：icons/icon{16,32,48,128}.png，透明底，不带圆角底板

用法：
    python3 tools/build-icons.py [输出目录]      # 默认 ../icons

依赖：google-chrome、Pillow、Noto Color Emoji。渲染结果可复现（同一 Chrome 版本下逐字节一致）。
"""
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageChops, ImageFilter

EMOJI = '\U0001F433'  # 🐳
FONT_STACK = '"Noto Color Emoji", "Apple Color Emoji", "Segoe UI Emoji", sans-serif'

RENDER_PX = 512        # HTML 里的字号（视口足够大，别裁掉）
CANVAS_PX = 768        # 截图窗口；emoji 宽高约 1.1× 字号，768 保证四周留白不被裁
ALPHA_THRESHOLD = 8    # 算「有内容」的 alpha 下限，剪裁时忽略极淡边缘
SIZES = (16, 32, 48, 128)

PAGE = f'''<!doctype html>
<meta charset="utf-8">
<style>
  html, body {{ margin: 0; padding: 0; background: transparent; height: 100%; }}
  body {{ display: flex; align-items: center; justify-content: center; overflow: hidden; }}
  .emoji {{ font-family: {FONT_STACK}; font-size: {RENDER_PX}px; line-height: 1; }}
</style>
<span class="emoji">{EMOJI}</span>
'''


def find_chrome():
    """Chrome 可执行文件；允许 CHROME 环境变量覆盖（无头服务器上偶尔会装在别处）。"""
    for name in (os.environ.get('CHROME'), 'google-chrome', 'google-chrome-stable',
                 'chromium', 'chromium-browser'):
        if not name:
            continue
        path = shutil.which(name)
        if path:
            return path
    sys.exit('找不到 google-chrome / chromium；用 CHROME=/path/to/chrome 指定')


def render_page(out_png):
    """用 headless Chrome 把 PAGE 截成一张透明底 PNG。"""
    chrome = find_chrome()
    with tempfile.TemporaryDirectory(prefix='fatfish-emoji-') as tmp:
        html = os.path.join(tmp, 'emoji.html')
        with open(html, 'w', encoding='utf-8') as fh:
            fh.write(PAGE)
        cmd = [
            chrome,
            '--headless=new',
            '--no-sandbox',
            '--disable-gpu',
            '--disable-dev-shm-usage',
            '--hide-scrollbars',
            '--force-device-scale-factor=1',
            f'--window-size={CANVAS_PX},{CANVAS_PX}',
            '--default-background-color=00000000',  # 透明背景，不是白/黑底
            f'--screenshot={out_png}',
            'file://' + html,
        ]
        # Chrome 的 dbus 噪音走 stderr，这里不需要；失败时异常里带返回码
        subprocess.run(cmd, check=True, timeout=120,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not os.path.exists(out_png):
        sys.exit('Chrome 没有产出截图')


def square_glyph(png):
    """裁掉四周空白 → 居中放进正方形画布（保持长宽比，透明补边）。"""
    image = Image.open(png).convert('RGBA')
    alpha = image.getchannel('A').point(lambda v: 255 if v > ALPHA_THRESHOLD else 0)
    bbox = alpha.getbbox()
    if not bbox:
        sys.exit('截图里是空的：系统没有彩色 emoji 字体？')
    glyph = image.crop(bbox)

    side = max(glyph.size)
    canvas = Image.new('RGBA', (side, side), (0, 0, 0, 0))
    canvas.paste(glyph, ((side - glyph.width) // 2, (side - glyph.height) // 2), glyph)
    return canvas


def premultiplied_resize(base, size):
    """按预乘 alpha 降采样：透明像素（RGB=0）不会把边沿拖黑，缩完再还原直通 alpha。"""
    alpha = base.getchannel('A')
    rgb = base.convert('RGB')
    premul = ImageChops.multiply(rgb, Image.merge('RGB', (alpha, alpha, alpha)))
    small = premul.resize((size, size), Image.LANCZOS)
    small_alpha = alpha.resize((size, size), Image.LANCZOS)

    out = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    src, dst, mask = small.load(), out.load(), small_alpha.load()
    for y in range(size):
        for x in range(size):
            cover = mask[x, y]
            if not cover:
                continue
            r, g, b = src[x, y]
            dst[x, y] = (min(255, r * 255 // cover), min(255, g * 255 // cover),
                         min(255, b * 255 // cover), cover)
    return out


def sharpen_luma(img, radius=1.0, percent=80):
    """只锐化亮度通道（YCbCr 的 Y），保留 alpha——避免 RGB 锐化把边缘染出紫/橙彩边。"""
    ycbcr = img.convert('RGB').convert('YCbCr')
    luma, cb, cr = ycbcr.split()
    luma = luma.filter(ImageFilter.UnsharpMask(radius=radius, percent=percent, threshold=0))
    out = Image.merge('YCbCr', (luma, cb, cr)).convert('RGBA')
    out.putalpha(img.getchannel('A'))
    return out


def build(base, size):
    icon = premultiplied_resize(base, size)
    if size <= 16:
        # 16px 是系统 emoji 的极限：眼、腹纹、水柱会糊成一团，只补一点亮度锐化（不动色相）
        icon = sharpen_luma(icon, radius=1.0, percent=80)
    return icon


def main():
    outdir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'icons')
    os.makedirs(outdir, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix='fatfish-emoji-shot-') as tmp:
        shot = os.path.join(tmp, 'raw.png')
        render_page(shot)
        base = square_glyph(shot)
        print(f'emoji {EMOJI} 渲染 {RENDER_PX}px → 内容 {base.width}×{base.height}')

    for size in SIZES:
        path = os.path.join(outdir, f'icon{size}.png')
        build(base, size).save(path, optimize=True)
        print(f'{path}  {os.path.getsize(path):>6} bytes')


if __name__ == '__main__':
    main()
