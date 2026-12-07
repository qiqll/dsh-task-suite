#!/usr/bin/env python3
"""生成 dsh-task-suite 的宣传图（微博 / 小红书）。

用法：python3 scripts/promo_cards.py
输出：docs/launch/assets/promo/*.png
依赖：Pillow（工作区自带）；字体用 macOS 系统字体。
"""
import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'docs', 'launch', 'assets', 'promo')
CJK = '/System/Library/Fonts/Hiragino Sans GB.ttc'
MONO = '/System/Library/Fonts/Menlo.ttc'

BG = (10, 13, 20)
PANEL = (19, 24, 34)
PANEL2 = (24, 30, 42)
TEXT = (242, 245, 249)
MUTED = (138, 148, 166)
TEAL = (53, 224, 200)
BLUE = (76, 141, 255)
AMBER = (255, 176, 32)
RED = (255, 99, 99)

_fonts = {}


def font(size, weight='regular', mono=False):
    key = (size, weight, mono)
    if key in _fonts:
        return _fonts[key]
    if mono:
        f = ImageFont.truetype(MONO, size, index=0)
    else:
        f = ImageFont.truetype(CJK, size, index=2 if weight == 'bold' else 0)
    _fonts[key] = f
    return f


def bg(w, h, glow=(0.72, 0.18, 0.55, 0.30)):
    """深色底 + 两团径向光晕。"""
    img = Image.new('RGB', (w, h), BG)
    d = ImageDraw.Draw(img, 'RGBA')
    # 顶部主光
    gx, gy, gr, ga = glow
    for r in range(int(gr * max(w, h)), 0, -6):
        a = int(ga * 90 * (1 - r / (gr * max(w, h))) ** 2)
        d.ellipse([gx * w - r, gy * h - r, gx * w + r, gy * h + r], fill=(76, 141, 255, a))
    # 右下副光
    for r in range(int(0.45 * max(w, h)), 0, -6):
        a = int(60 * (1 - r / (0.45 * max(w, h))) ** 2)
        d.ellipse([0.95 * w - r, 1.0 * h - r, 0.95 * w + r, 1.0 * h + r], fill=(53, 224, 200, a))
    # 细网格
    grid = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    step = 60
    for x in range(0, w, step):
        gd.line([(x, 0), (x, h)], fill=(255, 255, 255, 6))
    for y in range(0, h, step):
        gd.line([(0, y), (w, y)], fill=(255, 255, 255, 6))
    img = Image.alpha_composite(img.convert('RGBA'), grid).convert('RGB')
    return img


def wrap(draw, text, f, max_w):
    lines, cur = [], ''
    for ch in text:
        if ch == '\n':
            lines.append(cur)
            cur = ''
            continue
        if draw.textlength(cur + ch, font=f) > max_w and cur:
            lines.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return lines


def block(draw, xy, text, f, fill, max_w, lh=1.35, tracking=0):
    x, y = xy
    for line in wrap(draw, text, f, max_w):
        if tracking:
            cx = x
            for ch in line:
                draw.text((cx, y), ch, font=f, fill=fill)
                cx += draw.textlength(ch, font=f) + tracking
        else:
            draw.text((x, y), line, font=f, fill=fill)
        y += int(f.size * lh)
    return y


def pill(draw, xy, text, f, fg, bgc, pad=(26, 12), radius=None):
    x, y = xy
    tw = draw.textlength(text, font=f)
    w, h = tw + pad[0] * 2, f.size + pad[1] * 2
    r = radius if radius is not None else h // 2
    draw.rounded_rectangle([x, y, x + w, y + h], radius=r, fill=bgc)
    draw.text((x + pad[0], y + pad[1] - 1), text, font=f, fill=fg)
    return x + w, y + h


def card(img, box, fill=PANEL, outline=(255, 255, 255, 14), radius=28, width=2):
    layer = Image.new('RGBA', img.size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ld.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)
    return Image.alpha_composite(img.convert('RGBA'), layer).convert('RGB')


def accent_bar(d, xy, w=64, h=8):
    x, y = xy
    for i in range(w):
        t = i / max(w - 1, 1)
        c = tuple(int(TEAL[j] + (BLUE[j] - TEAL[j]) * t) for j in range(3))
        d.rectangle([x + i, y, x + i + 1, y + h], fill=c)


def brand(d, w, h, tag='dsh-task-suite  ·  1.2.5'):
    f = font(26, mono=True)
    tw = d.textlength(tag, font=f)
    d.text(((w - tw) / 2, h - 74), tag, font=f, fill=MUTED)


# ---------------------------------------------------------------- 小红书 3:4
W3, H3 = 1080, 1440


def cover():
    img = bg(W3, H3)
    d = ImageDraw.Draw(img)
    accent_bar(d, (88, 250))
    f1 = font(96, 'bold')
    y = block(d, (88, 300), '别再把 AI\n当助理用了', f1, TEXT, W3 - 176, lh=1.18)
    f2 = font(56, 'regular')
    y = block(d, (88, y + 46), '它该当你的 Tech Lead', f2, TEAL, W3 - 176, lh=1.3)
    d.text((88, y + 40), '主 Agent 只调度 · 后台 Agent 交付 · 机器验收后才算完成', font=font(30), fill=MUTED)
    f3 = font(30, mono=True)
    d.text((88, H3 - 210), 'github.com/qiqll/dsh-task-suite', font=f3, fill=MUTED)
    brand(d, W3, H3)
    return img


def pain():
    img = bg(W3, H3, glow=(0.5, 0.1, 0.5, 0.25))
    d = ImageDraw.Draw(img)
    d.text((88, 150), '你是不是也这样', font=font(44, 'bold'), fill=MUTED)
    lines = [
        ('让 AI 改个功能，它说「完成了」。', TEXT),
        ('你去看，测试没跑。', AMBER),
        ('你去问，它说「跑了呀」。', AMBER),
        ('你再问改了什么，它开始回忆。', RED),
    ]
    y = 300
    for text, color in lines:
        y = block(d, (88, y), text, font(58, 'regular'), color, W3 - 176, lh=1.35) + 54
    # 结论卡
    img = card(img, [88, y + 40, W3 - 88, y + 330])
    d = ImageDraw.Draw(img)
    d.text((132, y + 100), '不是它不聪明', font=font(46, 'bold'), fill=TEXT)
    d.text((132, y + 180), '是我们还在用「助理」的方式用它', font=font(38), fill=MUTED)
    d.text((132, y + 250), '—— 它做一件，你看一件', font=font(38), fill=MUTED)
    brand(d, W3, H3)
    return img


def shift():
    img = bg(W3, H3, glow=(0.5, 0.12, 0.5, 0.25))
    d = ImageDraw.Draw(img)
    d.text((88, 140), '四换，一底线', font=font(56, 'bold'), fill=TEXT)
    d.text((88, 220), '所有介绍的主骨架', font=font(30), fill=MUTED)
    rows = [
        ('01', '助理', '团队', '主 Agent 只做 Tech Lead'),
        ('02', '对话', '任务', '每个需求都有 ID 与验收标准'),
        ('03', '同步', '异步', '一次投多条，按序消化'),
        ('04', '黑盒', '驾驶舱', '一屏看清在做什么'),
    ]
    y = 320
    for idx, a, b, note in rows:
        img = card(img, [88, y, W3 - 88, y + 180], fill=PANEL2, radius=24)
        d = ImageDraw.Draw(img)
        d.text((128, y + 55), idx, font=font(38, 'bold', mono=True), fill=(70, 84, 108))
        d.text((230, y + 48), a, font=font(46), fill=MUTED)
        d.text((390, y + 48), '→', font=font(46), fill=(70, 84, 108))
        d.text((470, y + 48), b, font=font(50, 'bold'), fill=TEAL)
        d.text((230, y + 120), note, font=font(28), fill=MUTED)
        y += 198
    img = card(img, [88, y + 6, W3 - 88, y + 176], fill=(28, 22, 12), radius=24, outline=(255, 176, 32, 60))
    d = ImageDraw.Draw(img)
    d.text((128, y + 44), '底线：worker 说「完成」不算完成', font=font(36, 'bold'), fill=AMBER)
    d.text((128, y + 106), '机器重跑测试 + 比对基线 + 审计测试改弱', font=font(28), fill=(200, 170, 110))
    brand(d, W3, H3)
    return img


def gates():
    img = bg(W3, H3, glow=(0.5, 0.1, 0.5, 0.22))
    d = ImageDraw.Draw(img)
    d.text((88, 140), '交付的四道门禁', font=font(60, 'bold'), fill=TEXT)
    d.text((88, 232), '任何一道不过，都退回重做', font=font(32), fill=MUTED)
    items = [
        ('01', '一次性口令', '报告里的 nonce 对不上，直接作废'),
        ('02', '提交归属', '改动的文件必须属于这个任务'),
        ('03', '基线重跑', '在开工提交上重跑，确认是新失败'),
        ('04', '测试改弱审计', '删断言 / 跳过用例，逐条要说明'),
    ]
    y = 340
    for idx, title, desc in items:
        img = card(img, [88, y, W3 - 88, y + 190], fill=PANEL2, radius=24)
        d = ImageDraw.Draw(img)
        d.ellipse([128, y + 62, 198, y + 132], fill=(22, 46, 44))
        d.text((146, y + 78), '✓', font=font(40, 'bold'), fill=TEAL)
        d.text((232, y + 56), title, font=font(42, 'bold'), fill=TEXT)
        d.text((232, y + 120), desc, font=font(28), fill=MUTED)
        y += 204
    img = card(img, [88, y + 10, W3 - 88, y + 150], fill=(14, 30, 40), radius=24, outline=(53, 224, 200, 50))
    d = ImageDraw.Draw(img)
    d.text((128, y + 44), '四道全过 → 「待验证」→ 你点头 → 归档', font=font(34, 'bold'), fill=TEAL)
    brand(d, W3, H3)
    return img


def start():
    img = bg(W3, H3, glow=(0.5, 0.12, 0.5, 0.25))
    d = ImageDraw.Draw(img)
    d.text((88, 140), '三步上手', font=font(60, 'bold'), fill=TEXT)
    d.text((88, 232), '不用改工作流，装了就能用', font=font(32), fill=MUTED)
    steps = [
        ('① 安装', 'dsh plugin --profile desktop add dsh-task-suite'),
        ('② 录入', '「把这些需求录入任务池」'),
        ('③ 挂机', '「自动跑」—— 然后去干别的'),
    ]
    y = 360
    for title, cmd in steps:
        img = card(img, [88, y, W3 - 88, y + 220], fill=PANEL2, radius=24)
        d = ImageDraw.Draw(img)
        d.text((128, y + 44), title, font=font(38, 'bold'), fill=TEAL)
        block(d, (128, y + 112), cmd, font(26, mono=True), MUTED, W3 - 300, lh=1.4)
        y += 240
    img = card(img, [88, y + 16, W3 - 88, y + 236], fill=(16, 22, 32), radius=24)
    d = ImageDraw.Draw(img)
    d.text((128, y + 56), '不是必需 git：普通目录自动降级为', font=font(30), fill=MUTED)
    d.text((128, y + 112), '「文件快照模式」，照样比对、审计、回滚', font=font(30), fill=MUTED)
    brand(d, W3, H3)
    return img


def end():
    img = bg(W3, H3, glow=(0.5, 0.3, 0.55, 0.35))
    d = ImageDraw.Draw(img)
    accent_bar(d, (88, 520), 96, 10)
    d.text((88, 600), 'dsh-task-suite', font=font(84, 'bold', mono=True), fill=TEXT)
    d.text((88, 730), '把 Agent 从「助理」变成「团队」', font=font(44), fill=TEAL)
    d.text((88, 830), 'GitHub 搜  dsh-task-suite', font=font(36), fill=MUTED)
    d.text((88, 900), 'npm  ·  dsh plugin add dsh-task-suite', font=font(30, mono=True), fill=MUTED)
    brand(d, W3, H3)
    return img


# ---------------------------------------------------------------- 微博 1:1
def weibo_concept():
    W, H = 1080, 1080
    img = bg(W, H, glow=(0.5, 0.15, 0.55, 0.30))
    d = ImageDraw.Draw(img)
    d.text((80, 120), '把 Agent 从「助理」变成「团队」', font=font(58, 'bold'), fill=TEXT)
    d.text((80, 210), '主 Agent 只调度 · 后台 Agent 交付 · 机器验收后才算完成', font=font(28), fill=MUTED)
    left = [80, 330, 520, 860]
    right = [560, 330, 1000, 860]
    img = card(img, left, fill=PANEL2, radius=26, outline=(255, 255, 255, 12))
    img = card(img, right, fill=(16, 34, 40), radius=26, outline=(53, 224, 200, 70))
    d = ImageDraw.Draw(img)
    d.text((120, 370), '助理', font=font(52, 'bold'), fill=MUTED)
    d.text((120, 450), '做一件', font=font(32), fill=MUTED)
    d.text((120, 505), '你看一件', font=font(32), fill=MUTED)
    d.text((120, 560), '它说完成', font=font(32), fill=RED)
    d.text((120, 640), '你再验一遍', font=font(32), fill=MUTED)
    d.text((510, 570), '→', font=font(60, 'bold'), fill=(70, 84, 108))
    d.text((600, 370), '团队', font=font(52, 'bold'), fill=TEAL)
    d.text((600, 450), '拆任务', font=font(32), fill=TEXT)
    d.text((600, 505), '派 subagent', font=font(32), fill=TEXT)
    d.text((600, 560), '机器验收', font=font(32), fill=TEAL)
    d.text((600, 640), '你只点头', font=font(32), fill=TEXT)
    d.text((80, 930), 'github.com/qiqll/dsh-task-suite', font=font(26, mono=True), fill=MUTED)
    return img


def weibo_gates():
    W, H = 1080, 1080
    img = bg(W, H, glow=(0.5, 0.1, 0.5, 0.22))
    d = ImageDraw.Draw(img)
    d.text((80, 110), 'worker 说「完成」不算完成', font=font(52, 'bold'), fill=TEXT)
    d.text((80, 190), '四道门禁，任何一道不过都退回重做', font=font(28), fill=MUTED)
    items = [
        ('一次性口令', 'nonce 对不上，报告直接作废'),
        ('提交归属', '改动的文件必须属于这个任务'),
        ('基线重跑', '在开工提交上重跑，确认是新失败'),
        ('测试改弱审计', '删断言 / 跳过用例，逐条要说明'),
    ]
    y = 290
    for i, (t, s) in enumerate(items):
        img = card(img, [80, y, W - 80, y + 130], fill=PANEL2, radius=20)
        d = ImageDraw.Draw(img)
        d.text((116, y + 34), f'0{i+1}', font=font(34, 'bold', mono=True), fill=(64, 78, 100))
        d.text((196, y + 30), t, font=font(34, 'bold'), fill=TEXT)
        d.text((196, y + 82), s, font=font(24), fill=MUTED)
        y += 152
    d.text((80, 990), 'dsh-task-suite  ·  1.2.5', font=font(24, mono=True), fill=MUTED)
    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    cards = {
        'xhs-1-cover.png': cover(),
        'xhs-2-pain.png': pain(),
        'xhs-3-shift.png': shift(),
        'xhs-4-gates.png': gates(),
        'xhs-5-start.png': start(),
        'xhs-6-end.png': end(),
        'weibo-1-concept.png': weibo_concept(),
        'weibo-2-gates.png': weibo_gates(),
    }
    for name, img in cards.items():
        path = os.path.join(OUT, name)
        img.save(path, optimize=True)
        print(f'{name}  {img.size[0]}x{img.size[1]}  {os.path.getsize(path)//1024}KB')


if __name__ == '__main__':
    main()
