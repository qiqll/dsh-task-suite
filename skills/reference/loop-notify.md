# 通知、心跳提醒与 run.log（按需）

`skills/task-loop.md` 的补充。**只在需要开通知、配心跳提醒、或查 run.log 事件含义时读**，日常 tick 不需要本文。

## 1. 系统通知

任务进入「待决策 / 待验证 / 阻塞」和循环停止时各发一次，由 `task_accept`（待决策 / 待验证 / 阻塞）与 `task_loop stop|halt` 触发。

- 默认**静默**：`TASK_NOTIFY=on` 才发，`TASK_NOTIFY=off` 关闭（也认 `1/0/true/false/yes/no`，`config.notify` 同理）。
- 渠道：`TASK_NOTIFY_CMD`（任意命令，`sh -c` 执行，标题 / 文案作为 `$1` / `$2`，默认 10 秒超时，`TASK_NOTIFY_TIMEOUT_MS` 可调）→ macOS `osascript` → Linux `notify-send` → 其他平台 no-op。
- 同一事件 + 任务 ID 默认 600 秒内只发一次（`TASK_NOTIFY_DEDUPE_SEC` 可调），记录在 `auto/notified.json`。
- 文案 ≤100 字（按码点计），结尾总是回复命令；发送失败只在 `run.log` 写 `NOTIFY | WARN`，不影响循环。
- 通知标题固定为 `task · <工作区目录名>`。

## 2. 文案模板

插件按下表拼文案，`detail` 是一句话要点（≤100 字预算，超了截断加 `…`）：

```text
待决策 T-0NN：<一句话要点>｜回复：dsh-task -d T-0NN "…"
待验证 T-0NN：<一句话要点>｜回复：dsh-task -d T-0NN "…"
阻塞 T-0NN：<一句话要点>｜回复：dsh-task -d T-0NN "…"
待验证到期 T-0NN：<一句话要点>｜回复：dsh-task -d T-0NN "…"
循环停止：<一句话要点>｜回复：dsh-task --status
```

调度员要人工复述时，用同样的口径：**先一句结论，再给可复制的回复命令**，不要贴长报告。

## 3. 心跳提醒模板

DSH 没有内建 cron。需要无人值守时用 `schedule_create` 投递提醒，循环运行期间建议每 **4 分钟**（低于 5 分钟的 prompt 缓存寿命），停机时 `schedule_delete`；没有日程也可以完全靠 worker 完成通知驱动。

提醒的 prompt **第一行必须是标记 + 上下文 JSON**，后面才是正文：

```text
[[dsh-task-suite:heartbeat]] {"cwd":"/abs/path/to/project","owner":"sess-..."}
运行 `dsh-task --tick-check`；输出 `ACT` 才加载 skill `task-loop` 继续，否则只回一个点。
```

`task_loop start` 会返回可直接照抄的这一行（含当前任务池根和调度员会话 id），优先用它，不要手写错 cwd。`cwd` 必须是绝对路径；闸门靠它定位任务池，因为 `agent/pre-step` 的 payload 没有 agent / cwd。1.7 的旧模板只有标记、没有 JSON，会 fail-open —— 升级后重建一次日程。

- **闸门**：整批都是带标记的定时消息时，插件在 `agent/pre-step` 先跑 `tick-check`：
  - `NOOP` → 直接丢弃，不产生模型请求；模型根本看不到这条提醒，所以不需要回点。
  - `ACT` → 把 `ACT:<原因>` 直接写回心跳消息，模型加载 `task-loop` 继续，不再重跑 `tick-check`。
  - worker 正在跑且看门狗正常、开工未满 `heartbeatWarmMin`（默认 60 分钟）→ 改写成“NOOP（WARM 保温），只回一个点”，不调用工具；上下文缓存保持热着。
  - 判定后会先走默认上下文装配，再只替换心跳消息，所以本轮 runtime context 不丢；多条重复心跳只保留一条。
  - 人打的心跳、其它 schedule、混了用户消息 / worker 通知的批次、`step > 1` 的回合中投递都不拦；没有 cwd、任务池不存在或判定失败也放行（fail-open）。JSON 里的 owner 与当前 session owner 不一致时，不替别的调度员判定。
- `--tick-check` 纯读、只输出一行 `NOOP` 或 `ACT:<原因>`，绝大多数心跳不必加载 skill、也不读一堆状态，只花几十个 token。
- `ACT` 的原因按调度顺序给出：停机条件（STOP / 交付上限 / 时长 / 无进展）、inbox 未合并、worker 已交付待验收 / 已验收待收尾 / 被叫停、看门狗告警 / 硬超时、待验证到期、有待派发任务、循环未运行、循环空闲超过 `idleStopMin`。
- 看到 `ACT` 就按 `task-loop` 的「一轮 tick」走：`task_loop action=tick`（循环没启动则先 `start`）。`ACT` 里出现「空闲 … 该停机」时按 `task-loop` 的停机收尾，并 `schedule_delete` 心跳。
- **观测**：每次被判定都会在 `auto/heartbeat.log` 记一行 `时间 | DROP/WARM/ACT/ERROR | 原因`（不记 prompt）；`task_status` 末尾汇总最近 24h 的计数与最后一次判定，调 `heartbeatWarmMin` / 查漏拦时先看这里。`task_loop start` 返回带心跳创建参数，`stop` 返回带 `schedule_delete` 收尾提示。

## 4. run.log 事件

行格式统一为 `时间 | 任务 | 事件 | 细节`，旧日志照常可读。

- `DISPATCH`：`task_loop tick` / `task_pick` 认领派发（含 `nonce`、`def=<定义指纹>`）。
- `WATCHDOG`：看门狗命中（判定、时长、最近活动）。
- `DECIDED`：`task_answer` / inbox 答复（含路由结论）。
- `REJECTED`：`task_reject` / 打回。
- `ROLLBACK`：`task_accept rollback=true` 真实回滚（git ref / 快照备份）。
- 另有 `TIMEOUT_PASS` / `VERIFY_DUE` / `HALT` / `STOP` 等流程事件，同样一行一条。
