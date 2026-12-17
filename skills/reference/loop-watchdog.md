# 硬超时与看门狗（按需）

`skills/task-loop.md` 的补充。**只在 tick / `task_status` 给出 stale、看门狗告警或待验证预告时读**，日常 tick 不需要本文。

## 1. 硬超时

- 单任务从认领起超过 `taskStaleMinutes`（默认 180 分钟）判定 stale，tick 返回 `action=stale`。
- 处理：`interrupt_agent` 停掉 worker，按「无报告 FAILED」`task_accept`（退回待开始、计一次自动失败），再 tick。见 `reference/loop-recovery.md` 第 4 节。
- 这是墙钟硬超时，与 worker 是否还在输出无关。

## 2. 看门狗（只读，默认开）

心跳比较两个时钟：

- **worker 输出**：`current.output`，没有就用 `run.log` 里最后一条非看门狗事件的时间；
- **仓库时间**：新提交 / 非开工脏文件的改动。

两个判定：

- `IDLE`：输出 30 分钟无增长（`watchdogIdleMin`）。
- `SPIN`：输出在长，但 60 分钟无新提交 / 文件变化（`watchdogSpinMin`）。

命中时 `run.log` 记 `WATCHDOG`（判定、时长、最近活动），并在 tick 与 `task_status` 文本里给「建议 nudge / 建议停止」。`review_pending` 不检测；`watchdog=false` 可关。

**nudge → 建议停止**：`IDLE` 从首次命中起超过 `watchdogIdleMin + watchdogNudgeGraceMin`（默认 30 + 40 分钟）才升级为「建议停止」，没到只建议 nudge。

**自动停**：`IDLE` / `SPIN` 从首次命中起卡满 `watchdogAutoStopMin`（默认 0 = 只建议、永不自动停）时，返回文本会明确写「该自动停」，照它执行：`interrupt_agent` 停 worker，再 `task_loop action=halt` 记断点（见 `reference/loop-recovery.md` 第 2 节）。插件本身不会替你去催 worker，需要时用平台工具处理。

## 3. 待验证超时（tick 自动做）

每次 tick 在合并 inbox 之后、挑任务之前跑一遍，不需要你手动触发。

- backlog 的 `**待验证超时：** N 天`（缺省 7；`0` 关闭）决定到期默认通过。到期前 1 天写 `超时预告` 并在 `run.log` 记 `VERIFY_DUE`；满 24 小时且交付提交仍在分支上则归档「已完成」，记 `TIMEOUT_PASS`。循环停过导致错过预告时，已过到期日的任务按原到期日补一条 `（补课）` 预告并在同一次检查归档，不再多等 24 小时；刚到期仍先预告。`dev-progress.md` 的关闭方式写 `超时默认通过（N 天无人打回）`。
- 交付提交已不在分支 / 已被 revert，或文件快照差异为空 → **不关闭**，挂「待决策」，选项：打回重做 / 取消 / 仍按通过关闭。
- 带 `⚠` 标记或 `默认通过：否` 的任务一律不默认通过；完整 HOLD 列表与自动验收规则见 `reference/acceptance.md` §7。外部验证（证据在本仓库之外）的任务交付后必须请需求方在发布 / 升级后亲自核对；flaky（交付运行红过、重跑才判为抖动）也要请需求方人工确认。需求方说「别默认通过 / 我要亲自看」时用 `task_answer` 或 inbox decision 记下即可。
- **先看哪条**：预告列表按「后续迹象」排（纯 git 机械判定）—— 之后有别的已归档 / 待验证任务改过同批非热点文件，或依赖 / 衍生自它的任务已交付 → `后续迹象：✓ …` 排最后；没有迹象且改动用户可见（UI / CLI / 接口 / 文档）或查不到交付提交 → 排最前。被 ≥4 个任务改过的热点文件、测试、版本号、changelog、lock 不算。只影响顺序，不影响关不关。
- tick 的返回文本里会带本次预告 / 归档 / hold 的任务，照实转告需求方（一句话即可，按返回的顺序）。预告时发一条通知（`TASK_NOTIFY` 打开时），先看的列在前，模板见 `reference/loop-notify.md`。
