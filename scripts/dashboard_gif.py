#!/usr/bin/env python3
"""生成 60 秒面板演示 GIF（docs/screenshots/dashboard.gif）。

素材是 docs/screenshots/ 下的**真实面板截图**（dashboard-overview / -running /
-verify、pipeline-overview），本脚本负责分镜、平移、字幕与进度条，再用 ffmpeg
统一调色板编码成 GIF。

诚实说明：这不是屏幕录制，是「真实截图 + 运镜 + 字幕」的合成动画——每一帧里的
面板内容都来自真实截图，没有重绘、没有假数据。录制方法见 docs/demo.md。

用法：
    python3 scripts/dashboard_gif.py                 # 完整 60 秒
    python3 scripts/dashboard_gif.py --seconds 6     # 预览短版
"""
import argparse
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PIL import Image, ImageDraw
from promo_cards import bg, card, font, accent_bar, TEXT, MUTED, PANEL, PANEL2, TEAL, BLUE, AMBER

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, 'docs', 'screenshots')
OUT = os.path.join(SHOTS, 'dashboard.gif')

W, H = 800, 450
FPS = 13
MARGIN = 40
CARD_TOP = 34
CARD_H = H - CARD_TOP - 100
CARD_W = W - 2 * MARGIN


def smooth(x):
    x = max(0.0, min(1.0, x))
    return x * x * (3 - 2 * x)


def load(name, target_w=None, target_h=None):
    im = Image.open(os.path.join(SHOTS, name)).convert('RGB')
    if target_w:
        im = im.resize((target_w, round(im.height * target_w / im.width)), Image.LANCZOS)
    elif target_h:
        im = im.resize((round(im.width * target_h / im.height), target_h), Image.LANCZOS)
    return im


class Stage:
    """一屏：底部字幕条 + 进度条，上面的卡片区域放截图。"""

    def __init__(self):
        self.shadow = Image.new('RGBA', (W, H), (0, 0, 0, 0))

    def base(self):
        img = bg(W, H, glow=(0.5, 0.16, 0.5, 0.26))
        return img

    def card_frame(self, img, shot, caption, progress, zoom=1.0):
        d = ImageDraw.Draw(img, 'RGBA')
        x0 = (W - CARD_W) // 2
        card_box = [x0, CARD_TOP, x0 + CARD_W, CARD_TOP + CARD_H]
        img.paste((0, 0, 0), (card_box[0] + 4, card_box[1] + 8), Image.new('L', (1, 1), 0))
        card(img, card_box, fill=(8, 10, 16), radius=14, outline=(255, 255, 255, 26))
        # 截图裁切窗口
        iw, ih = shot.size
        cw = card_box[2] - card_box[0] - 4
        ch = card_box[3] - card_box[1] - 4
        if zoom != 1.0:
            nw, nh = int(iw / zoom), int(ih / zoom)
            ox, oy = (iw - nw) // 2, (ih - nh) // 2
            shot = shot.crop((ox, oy, ox + nw, oy + nh))
            iw, ih = shot.size
        crop = shot.crop((0, 0, min(cw, iw), min(ch, ih)))
        img.paste(crop, (card_box[0] + 2, card_box[1] + 2))
        self.caption(d, caption, progress)
        return img

    def pan(self, shot, caption, progress, vertical=True):
        img = self.base()
        d = ImageDraw.Draw(img, 'RGBA')
        x0 = (W - CARD_W) // 2
        card_box = [x0, CARD_TOP, x0 + CARD_W, CARD_TOP + CARD_H]
        card(img, card_box, fill=(8, 10, 16), radius=14, outline=(255, 255, 255, 26))
        cw = card_box[2] - card_box[0] - 4
        ch = card_box[3] - card_box[1] - 4
        # 前 18% / 后 18% 停在原地：静止帧几乎不占体积，也让运镜有呼吸。
        eased = max(0.0, min(1.0, (progress - 0.24) / 0.52))
        p = smooth(eased)
        if vertical:
            crop = shot.crop((0, int((shot.height - ch) * p), min(cw, shot.width), int((shot.height - ch) * p) + ch))
        else:
            crop = shot.crop((int((shot.width - cw) * p), 0, int((shot.width - cw) * p) + cw, ch))
        img.paste(crop, (card_box[0] + 2, card_box[1] + 2))
        self.caption(d, caption, progress)
        return img

    def caption(self, d, text, progress):
        if text:
            f = font(19, 'bold')
            tw = d.textlength(text, font=f)
            x1 = 34 + tw + 44
            d.rounded_rectangle([34, H - 74, x1, H - 32], radius=21, fill=(10, 13, 20, 232), outline=(255, 255, 255, 28))
            d.ellipse([50, H - 58, 60, H - 48], fill=TEAL)
            d.text((72, H - 66), text, font=f, fill=TEXT)
        # 进度条
        d.rectangle([0, H - 4, W, H], fill=(18, 22, 32))
        d.rectangle([0, H - 4, int(W * max(0.0, min(1.0, progress_global(progress)))), H], fill=TEAL)


_global_t = [0.0]


def progress_global(_):
    return _global_t[0]


def title_card(img, t):
    d = ImageDraw.Draw(img, 'RGBA')
    accent_bar(d, (MARGIN + 24, 150), 64, 8)
    d.text((MARGIN + 24, 186), 'DSH 插件演示', font=font(26), fill=TEAL)
    d.text((MARGIN + 24, 238), '任务流水线', font=font(64, 'bold'), fill=TEXT)
    d.text((MARGIN + 24, 330), '主 Agent 只调度 · 后台 worker 交付 · 机器验收', font=font(24), fill=MUTED)
    d.text((MARGIN + 24, 372), '面板是只读的：任务池 · Agent · 门禁 · 事件流', font=font(20), fill=(120, 132, 154))


def install_card(img, progress):
    d = ImageDraw.Draw(img, 'RGBA')
    box = [MARGIN + 24, 130, W - MARGIN - 24, 420]
    card(img, box, fill=(16, 20, 30), radius=16, outline=(255, 255, 255, 22))
    d = ImageDraw.Draw(img, 'RGBA')
    f = font(19, mono=True)
    lines = [
        ('$ ', None),
    ]
    cmd = 'dsh plugin --profile desktop add dsh-task-suite'
    n = int(len(cmd) * min(1.0, progress / 0.75))
    d.text((box[0] + 28, box[1] + 40), '$', font=f, fill=TEAL)
    d.text((box[0] + 52, box[1] + 40), cmd[:n], font=f, fill=TEXT)
    if n < len(cmd) and int(progress * 12) % 2 == 0:
        cx = box[0] + 52 + d.textlength(cmd[:n], font=f)
        d.rectangle([cx + 2, box[1] + 38, cx + 12, box[1] + 64], fill=TEAL)
    if progress > 0.62:
        d.text((box[0] + 52, box[1] + 92), '✓ installed  dsh-task-suite 1.2.x', font=font(18, mono=True), fill=(120, 230, 200))
    if progress > 0.78:
        d.text((box[0] + 52, box[1] + 130), '任务池：.dsh/tasks/  (backlog / dev-plan / dev-progress)', font=font(17, mono=True), fill=MUTED)
    if progress > 0.9:
        d.text((box[0] + 52, box[1] + 162), '面板：侧边栏「任务流水线」', font=font(17, mono=True), fill=MUTED)


def end_card(img):
    d = ImageDraw.Draw(img, 'RGBA')
    accent_bar(d, (MARGIN + 24, 168), 64, 8)
    d.text((MARGIN + 24, 204), 'github.com/qiqll/dsh-task-suite', font=font(34, 'bold', mono=True), fill=TEXT)
    d.text((MARGIN + 24, 262), 'npm  i  dsh-task-suite   ·   MIT', font=font(22, mono=True), fill=MUTED)
    d.text((MARGIN + 24, 320), '装完有问题？README 的 Feedback 段有 issue 模板与 Discussions', font=font(20), fill=(140, 152, 172))


def build(seconds):
    ov = load('dashboard-overview.png', target_w=CARD_W - 4)
    run = load('dashboard-running.png', target_w=CARD_W - 4)
    ver = load('dashboard-verify.png', target_w=CARD_W - 4)
    pipe = load('pipeline-overview.png', target_h=CARD_H - 4)

    total = seconds
    scenes = []
    t = 0.0
    scenes.append((t, t + 3.0, 'title')); t += 3.0
    d = (total - 3.0 - 3.5 - 5.0) / 4 if total >= 40 else (total - 3.0 - 3.0) / 4
    for shot, cap, vert in [(ov, '真实面板：任务池 / Agent / 指标 / 事件流', True),
                            (run, '后台 worker 在独立上下文里交付', True),
                            (ver, '机器验收 → 待验证，等你点头', True),
                            (pipe, '主 Agent 调度 → worker 交付 → 门禁验收', False)]:
        scenes.append((t, t + d, ('pan', shot, cap, vert))); t += d
    scenes.append((t, t + 5.0, 'install')); t += 5.0
    scenes.append((t, total, 'end'))

    frames = int(total * FPS)
    proc = subprocess.Popen([
        'ffmpeg', '-y', '-loglevel', 'error',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
        '-vf', 'split[a][b];[a]palettegen=max_colors=44:stats_mode=diff[p];'
               '[b][p]paletteuse=dither=none:diff_mode=rectangle',
        '-loop', '0', OUT,
    ], stdin=subprocess.PIPE)

    stage = Stage()
    for i in range(frames):
        t = i / FPS
        _global_t[0] = t / total
        cur = scenes[-1]
        for s in scenes:
            if s[0] <= t < s[1]:
                cur = s
                break
        kind = cur[2]
        if isinstance(kind, tuple):
            _, shot, cap, vert = kind
            kind = 'pan'
        p = (t - cur[0]) / max(1e-6, cur[1] - cur[0])
        if kind == 'title':
            img = stage.base()
            title_card(img, p)
            d = ImageDraw.Draw(img, 'RGBA')
            stage.caption(d, '', p)
        elif kind == 'install':
            img = stage.base()
            install_card(img, p)
            d = ImageDraw.Draw(img, 'RGBA')
            stage.caption(d, '一条命令装进 DSH', p)
        elif kind == 'end':
            img = stage.base()
            end_card(img)
            stage.caption(ImageDraw.Draw(img, 'RGBA'), '', p)
        else:
            img = stage.pan(shot, cap, p, vertical=vert)
        proc.stdin.write(img.convert('RGB').tobytes())
        if i % 60 == 0:
            print(f'  frame {i}/{frames}', flush=True)
    proc.stdin.close()
    proc.wait()
    size = os.path.getsize(OUT) / 1024 / 1024
    print(f'{OUT}  {seconds:.0f}s  {W}x{H} @ {FPS}fps  {size:.1f} MB')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--seconds', type=float, default=60.0)
    args = ap.parse_args()
    build(args.seconds)
