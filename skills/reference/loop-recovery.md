# 断点恢复与重派（按需）

`skills/task-loop.md` 的补充。**命中下面某条时才读**：会话断了怎么接、halt 之后继续还是放回、worker 被平台打断怎么续、失败怎么回滚。日常 tick 不需要本文。

## 1. 启动时已有 `auto/current.json`

按 `phase` 分支（`task_status` 能看到开工时长与断点）：

- `phase=running`：worker 可能还在跑。先看开工时长；没超过 `taskStaleMinutes`（默认 180 分钟）就等完成通知，**不要重复派发**。超了按 `reference/loop-watchdog.md` 的硬超时处理。
- `phase=review_pending`：报告已到、卡在门禁复审。不要再等 worker；立刻自己审 `start_sha..HEAD`，然后 `task_accept` 同一报告 + `definition_hash="<派发时 tick 返回的>"` + `review="pass: ..."`。有发现就用 `send_message` 发回同一 worker 修复后重交。
- `phase=halted`：向需求方复述 `halt_note`（提交 + 半成品文件），问「继续这个任务（重新派发，带断点）」还是「放回队列」。继续 → `task_loop action=resume`（返回新的 `worker_prompt`，照常 `subagent` 派发）；放回 → `task_loop action=requeue`。**两个都不回滚。**
- `phase=accepted`：上次验收只差落盘，直接 `task_loop action=tick` 让它清掉。

## 2. 「立刻停」与断点

1. `interrupt_agent` 停 worker（已产生的提交保留）。
2. `task_loop action=halt`：写 STOP、`current` 记断点（提交 + 半成品文件），**不回滚**；返回文本里的 `halt_note` 就是断点原文。
3. 需求方说「继续」→ `task_loop action=resume`，用返回的 `worker_prompt` 照常派发（带断点、同一 nonce）；说「放回队列」→ `task_loop action=requeue`（清 current，任务回待开始，下次 tick 重新派发）。
4. 恢复后 tick 继续；`resume` 返回的是「续做」，`requeue` 返回的是「重派」，别把两者混着用。
5. 恢复时 `task_accept` / `halt` / `resume` / `requeue`、P0 插队都会核对派发时冻结的定义指纹：被改动或任务行消失时恢复原定义并挂「待决策」，**不自动验收、不默认通过**。

## 3. 平台中断：先分辨是不是基础设施

worker 因 API 错误 / 连接重置 / 限流等平台原因停下、没交报告，**不算任务失败**：

1. `task_audit start_sha=<current.start_sha> task_id=<ID>` 核对提交归属与遗留文件。
2. 用 `send_message` 让同一个 worker 从断点续做（同一 nonce），**每个任务最多续 2 次**。
3. 第 3 次仍中断才按 FAILED（无报告）`task_accept`；worker 已不可续（会话结束）时直接按 FAILED 处理。

## 4. stale（硬超时）

`task_loop action=tick` 返回 `stale`：先 `interrupt_agent` 停掉 `current.worker`，再按「无报告 FAILED」`task_accept`（任务退回待开始并计一次失败），然后 tick。阈值与看门狗判定见 `reference/loop-watchdog.md`。

## 6. 异常 action 速查

主文件只留热路径（正常一轮会碰到的 `dispatch` / `waiting` / `idle` / `stop` 与 `auto_accept` / `await_user` / `ask_user` / `review`）。下面这些命中时才看：

| action | 处理 |
|---|---|
| `stale` | `interrupt_agent` 停掉 `current.worker`，按「无报告 FAILED」`task_accept`（退回待开始、计一次失败），再 tick。阈值见 `loop-watchdog.md`。 |
| `halted` | 复述 `halt_note`（提交 + 半成品文件），问「继续（`resume`，带断点）」还是「放回（`requeue`）」；两个都不回滚。 |
| `not_running` | 说明循环未启动；要跑就 `task_loop action=start`，别直接 tick。 |
| `decision` | `requireCleanTree=true` 且工作区脏：转告问题与选项，清理后 tick；同一状况只挂一条。 |
| `retry_or_stop` | 1 次回待开始 → tick 重派；连续 2 次已是「阻塞」→ 报需求方，不硬试。 |
| `halt` | 出现非本任务提交：停止派发，贴提交列表等人工判定（不回滚）。 |
| `fix_test_cmd` | 把 TEST_CMD 不合规原因发回同一 worker（同一 nonce），重给命令并重跑；不改验收标准。 |

## 5. 失败回滚

`task_accept ... rollback=true` 时才回滚，且只在验收失败路径上发生（worker 自报失败、以及 worker 报 DONE 但机器验收判失败，两条都算）：

- git 模式：先把当前 HEAD 存进 `refs/task-failed/<任务 ID>-<失败次数>`，再 `git reset --keep <START_SHA>`；区间里有非本任务提交时不回滚，改为挂「待决策」等人工。
- 文件快照模式：恢复开工快照，恢复前的现场备份在 `auto/rollback/`。

默认 `rollback=false`：提交保留，人工决定。看门狗超时 / halt 也**从不**自动回滚。
