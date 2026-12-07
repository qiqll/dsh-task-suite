# 微博文案（1.2.5）

> 口径来源：`docs/launch/positioning.md`。**不写「N 个任务 0 打回」这类统计**（见 launch README 的说明）。

## 主推版（约 190 字）

#AI编程# #Agent# 大多数人在用 coding agent 时，用的其实是「助理」：它做一件、你看一件，它说完成、你再去验。

我把它改成了「团队」：主 Agent 只当 Tech Lead——拆任务、派 subagent、验收；worker 说「完成」不算数，机器重跑测试、比对开工基线、审计测试有没有被改弱，通过了才算交付。

需求可以一次投多条进池子，按序消化，不用守着对话等。

开源：github.com/qiqll/dsh-task-suite

## 短版（约 90 字，适合配截图）

#AI编程# 把 Agent 从「助理」变成「团队」：主 Agent 只调度，后台 Agent 交付，机器验收后才算完成。

worker 说完成不算数——重跑测试、比对基线、审计测试改弱，缺一不可。

github.com/qiqll/dsh-task-suite

## 配图

已生成，直接上传：

| 顺序 | 文件 | 内容 |
|---|---|---|
| 1 | `assets/promo/weibo-1-concept.png` | 助理 → 团队 对比（1080×1080） |
| 2 | `assets/promo/weibo-2-gates.png` | 四道门禁（1080×1080） |

想换成真实截图时，建议：Web 面板全屏（任务 / Agent / 指标 / 事件流一屏）、`task_accept` 的验收结论、任务池截图。

重新生成：`python3 scripts/promo_cards.py`

## 发布注意

- 链接直接放在正文里，微博不限制外链
- 首条评论可以补一句：「装法：`dsh plugin --profile desktop add dsh-task-suite`」
- 有人问「和 XX 有什么区别」时，只答差异点：**任务契约 + 机器验收 + 异步队列 + 可见性**，不评价别家
