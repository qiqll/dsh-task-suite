#!/usr/bin/env python3
"""生成 CSDN 文章配图（封面 / 架构图 / 状态机）。

用法：python3 scripts/csdn_figures.py
输出：docs/launch/assets/promo/csdn-*.png
复用 promo_cards.py 的配色与排版工具。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PIL import Image, ImageDraw
from promo_cards import (
    bg, card, font, block, accent_bar, pill,
    TEXT, MUTED, PANEL, PANEL2, TEAL, BLUE, AMBER, RED,
)

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   'docs', 'launch', 'assets', 'promo')


def arrow(d, p1, p2, color=(90, 104, 128), width=4, head=14):
    d.line([p1, p2], fill=color, width=width)
    (x1, y1), (x2, y2) = p1, p2
    if abs(x2 - x1) >= abs(y2 - y1):
        s = 1 if x2 > x1 else -1
        d.polygon([(x2, y2), (x2 - head * s, y2 - head * 0.6), (x2 - head * s, y2 + head * 0.6)], fill=color)
    else:
        s = 1 if y2 > y1 else -1
        d.polygon([(x2, y2), (x2 - head * 0.6, y2 - head * s), (x2 + head * 0.6, y2 - head * s)], fill=color)


def box(img, rect, title, lines, accent=TEAL, radius=22, tsize=34, lsize=24, fill=PANEL2):
    img = card(img, rect, fill=fill, radius=radius, outline=(255, 255, 255, 16))
    d = ImageDraw.Draw(img)
    x1, y1, x2, y2 = rect
    d.rectangle([x1, y1 + 16, x1 + 6, y1 + 64], fill=accent)
    d.text((x1 + 26, y1 + 20), title, font=font(tsize, 'bold'), fill=TEXT)
    y = y1 + 20 + tsize + 18
    for line in lines:
        block(d, (x1 + 26, y), line, font(lsize), MUTED, x2 - x1 - 52, lh=1.5)
        y += int(lsize * 1.5) + 6
    return img


# ------------------------------------------------------------------ 封面
def cover():
    W, H = 1200, 630
    img = bg(W, H, glow=(0.78, 0.2, 0.6, 0.32))
    d = ImageDraw.Draw(img)
    accent_bar(d, (72, 96), 72, 8)
    d.text((72, 132), 'DSH 插件实战', font=font(30), fill=TEAL)
    block(d, (72, 196), '把 AI 编程从「助理」\n变成「工程团队」', font(66, 'bold'), TEXT, W - 144, lh=1.22)
    d.text((72, 396), '主 Agent 只调度 · 后台 Agent 交付 · 四道门禁机器验收', font=font(28), fill=MUTED)
    pill(d, (72, 470), 'dsh-task-suite  v1.2.5', font(24, mono=True), TEXT, (28, 38, 54))
    pill(d, (392, 470), 'MIT', font(24, mono=True), TEAL, (20, 44, 42))
    d.text((72, H - 66), 'github.com/qiqll/dsh-task-suite', font=font(24, mono=True), fill=(96, 108, 130))
    return img


# ------------------------------------------------------------------ 架构图
def architecture():
    W, H = 1400, 1000
    img = bg(W, H, glow=(0.5, 0.12, 0.5, 0.22))
    d = ImageDraw.Draw(img)
    d.text((70, 62), '整体架构', font=font(46, 'bold'), fill=TEXT)
    d.text((70, 126), '一条需求从投递到归档，经过四个角色', font=font(26), fill=MUTED)

    # 用户
    img = box(img, [70, 210, 400, 400], '需求方（你）', [
        '投递需求 / 查进度',
        '最后点头确认归档',
        '随时插话，不必等',
    ], accent=BLUE)
    d = ImageDraw.Draw(img)

    # 主 Agent
    img = box(img, [500, 180, 900, 430], '主 Agent（调度员）', [
        '合并 inbox → 挑任务',
        '派发 subagent worker',
        '机器验收 → 回写状态',
    ], accent=TEAL, tsize=36)
    d = ImageDraw.Draw(img)

    # 任务池
    img = box(img, [1000, 180, 1330, 470], '任务池 .dsh/tasks', [
        'backlog.md',
        'dev-plan.md',
        'dev-progress.md',
        'inbox/ · auto/',
    ], accent=AMBER, tsize=32, lsize=22)
    d = ImageDraw.Draw(img)

    # 门禁
    img = box(img, [500, 520, 900, 760], '四道门禁', [
        '① 一次性口令 nonce',
        '② 提交归属',
        '③ 基线重跑（先红后绿）',
        '④ 测试改弱审计',
    ], accent=RED, tsize=34, lsize=23)
    d = ImageDraw.Draw(img)

    # worker
    img = box(img, [1000, 540, 1330, 800], 'Worker（独立上下文）', [
        '定向 → 实施',
        '跑测试 → 提交',
        '只回 1–2KB 报告',
    ], accent=TEAL, tsize=30, lsize=22)
    d = ImageDraw.Draw(img)

    # 箭头
    arrow(d, (400, 305), (496, 305), (110, 130, 170))
    arrow(d, (900, 300), (996, 300), (110, 130, 170))
    arrow(d, (1150, 470), (1150, 536), (110, 130, 170))
    arrow(d, (996, 640), (904, 640), (110, 130, 170))
    arrow(d, (700, 760), (700, 800), (90, 104, 128))
    # 门禁 → 任务池（回到状态）
    d.line([(700, 800), (700, 880), (1330, 880)], fill=(90, 104, 128), width=4)
    d.line([(1330, 880), (1330, 806)], fill=(90, 104, 128), width=4)
    d.polygon([(1330, 800), (1322, 816), (1338, 816)], fill=(90, 104, 128))
    d.text((760, 846), '通过 → 待验证 → 归档', font=font(24), fill=(120, 134, 158))
    d.text((430, 286), '对话 / 拆解', font=font(22), fill=(120, 134, 158))
    d.text((916, 268), '读写状态', font=font(22), fill=(120, 134, 158))
    d.text((925, 610), '交付', font=font(22), fill=(120, 134, 158))
    d.text((1166, 492), '派发', font=font(22), fill=(120, 134, 158))

    d.text((70, H - 60), 'dsh-task-suite  ·  主 Agent 只做 Tech Lead，具体工作交给独立上下文的 subagent',
           font=font(22), fill=(96, 108, 130))
    return img


# ------------------------------------------------------------------ 状态机
def state_machine():
    W, H = 1400, 780
    img = bg(W, H, glow=(0.5, 0.15, 0.5, 0.20))
    d = ImageDraw.Draw(img)
    d.text((70, 58), '任务状态机', font=font(44, 'bold'), fill=TEXT)
    d.text((70, 120), '「完成」不是 worker 说了算', font=font(26), fill=MUTED)

    nodes = [
        (60, 240, 300, 360, '待开始', 'TODO', BLUE),
        (370, 240, 610, 360, '进行中', 'RUNNING', TEAL),
        (680, 240, 920, 360, '待验证', 'VERIFY', AMBER),
        (990, 240, 1240, 360, '已完成', 'DONE', TEAL),
    ]
    for x1, y1, x2, y2, name, en, color in nodes:
        img = card(img, [x1, y1, x2, y2], fill=PANEL2, radius=20, outline=(255, 255, 255, 16))
        d = ImageDraw.Draw(img)
        d.text((x1 + 30, y1 + 38), name, font=font(38, 'bold'), fill=color)
        d.text((x1 + 30, y1 + 92), en, font=font(20, mono=True), fill=(110, 124, 148))
    d = ImageDraw.Draw(img)
    for x in (300, 610, 920):
        arrow(d, (x + 2, 300), (x + 66, 300), (110, 130, 170))

    # 打回
    img = card(img, [370, 440, 920, 570], fill=(36, 24, 24), radius=18, outline=(255, 99, 99, 60))
    d = ImageDraw.Draw(img)
    d.text((400, 468), '打回（REWORK）', font=font(28, 'bold'), fill=RED)
    d.text((400, 516), '验收不过 → 记录问题 → 重新排队，worker 补完再交', font=font(22), fill=(200, 150, 150))
    d = ImageDraw.Draw(img)
    arrow(d, (800, 366), (800, 436), (255, 99, 99), 3)
    d.line([(400, 440), (400, 380)], fill=(255, 99, 99), width=3)
    d.polygon([(400, 374), (392, 390), (408, 390)], fill=(255, 99, 99))

    # 异常态
    img = card(img, [80, 470, 640, 690], fill=(30, 26, 16), radius=18, outline=(255, 176, 32, 50))
    d = ImageDraw.Draw(img)
    d.text((110, 498), '异常态', font=font(28, 'bold'), fill=AMBER)
    for i, (name, desc) in enumerate([
        ('待决策', '需要人拍板（歧义 / 高风险）'),
        ('阻塞', '缺前置条件，等人工事项'),
        ('已取消', '明确不做'),
    ]):
        d.text((110, 546 + i * 46), f'{name}', font=font(24, 'bold'), fill=TEXT)
        d.text((230, 546 + i * 46), desc, font=font(22), fill=MUTED)

    # 门禁说明
    img = card(img, [700, 470, 1330, 690], fill=(16, 32, 34), radius=18, outline=(53, 224, 200, 50))
    d = ImageDraw.Draw(img)
    d.text((730, 498), '进入「待验证」的前提', font=font(28, 'bold'), fill=TEAL)
    for i, line in enumerate([
        'nonce 对得上 · 提交归属正确',
        '基线重跑：新增测试在开工提交上失败',
        '测试改弱逐条说明过',
    ]):
        d.text((730, 546 + i * 44), '✓  ' + line, font=font(22), fill=(170, 210, 205))

    d.text((70, H - 52), '任何一道不过 → 退回重做；四道全过 → 人点头 → 归档',
           font=font(22), fill=(96, 108, 130))
    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, img in {
        'csdn-1-cover.png': cover(),
        'csdn-2-architecture.png': architecture(),
        'csdn-3-state-machine.png': state_machine(),
    }.items():
        path = os.path.join(OUT, name)
        img.save(path, optimize=True)
        print(f'{name}  {img.size[0]}x{img.size[1]}  {os.path.getsize(path)//1024}KB')


if __name__ == '__main__':
    main()
