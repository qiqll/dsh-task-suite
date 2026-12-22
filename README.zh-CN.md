# DSH 任务流水线

[English](README.md) · **简体中文**

**把 Agent 从“助理”变成一支工程团队。**

> 主 Agent 只调度，后台 Agent 交付，机器验收后才算完成。

[![npm](https://img.shields.io/npm/v/dsh-task-suite?color=22d3ee)](https://www.npmjs.com/package/dsh-task-suite)
[![License: MIT](https://img.shields.io/badge/license-MIT-34d399.svg)](LICENSE)
[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-a78bfa)](https://github.com/qiqll/dsh-task-suite)
[![awesome-dsh-plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

[**介绍页**](https://qiqll.github.io/dsh-task-suite/) · [npm](https://www.npmjs.com/package/dsh-task-suite) · [插件市场](https://awesome-dsh-plugin.com) · [Release 1.12.0](https://github.com/qiqll/dsh-task-suite/releases/tag/v1.12.0)

把 Claude 的 `task-*` 任务体系移植到 DeepSeek Harness：一份 Markdown 任务池、一套状态机、主会话调度、后台 worker、机器验收，以及一个只读的可视化面板。

它不是又一个 todo list。它解决的是「AI 说完成了，但没人验证」的问题。

**git 不是必需**：在 git 仓库里用 commit/worktree 验收；在普通目录自动降级为「文件快照模式」，用快照 + 文件清单完成基线比对、改动归属、测试改弱审计和回滚。

## 你现在的 Agent，更像一个随时待命的助理

- **同步**：它做一件，你看一件；想到下一个需求，也得等它空下来。
- **自评**：测试跑没跑、改动越没越界、测试有没有被改弱，全靠它自己说。
- **黑盒**：当前在做什么、什么卡住了、还剩多少，翻聊天记录才能猜。

不是模型不够聪明，是工作方式还停留在助理模式。真正稀缺的不是模型能力，是**管理能力**。

## 四换，一底线

| # | 从 | 到 | 解释 |
|---|---|---|---|
| 01 | 助理 | **团队** | 主 Agent 只做 Tech Lead：对话、拆解、调度、验收；具体工作交给独立上下文的 subagent。 |
| 02 | 对话 | **任务** | 每个需求都有 ID、优先级、验收标准、状态和依赖；按工程交付，不按聊天记录。 |
| 03 | 同步 | **异步** | 需求可以一次投递多条，进入任务池按序消化；你不必守着对话等它做完一件再提下一件。 |
| 04 | 黑盒 | **驾驶舱** | 任务、Agent、指标、事件流一屏可见；当前在做什么、什么卡住、什么待确认，一目了然。 |
| — | 自述 | **证据** | **底线**：worker 说“完成”不算完成；机器重跑测试、比对基线、审计测试改弱，人再做最后确认。 |

> “异步”指需求投递与交互异步：你可以连续投递，不必等一条结束；实际执行由流水线按序调度，默认同一时刻一个当前任务，避免并发写坏工作区。

## 和普通多 Agent / 任务列表的区别

| 维度 | 普通多 Agent / 简单 todo | DSH 任务流水线 |
|---|---|---|
| 工作单位 | 一段对话、一个 prompt | 有 ID、验收标准和状态的任务 |
| 谁干活 | 主 Agent 自己，或临时派发 | 独立上下文的 worker，主 Agent 只调度 |
| 完成标准 | worker 自己说完成 | 机器重跑测试 + 基线比对 + 人确认 |
| 交互方式 | 同步等待，一次一件 | 需求先入池，按流水线异步消化 |
| 过程可见 | 翻聊天记录 | 任务 / Agent / 指标 / 事件流 |
| 存储 | 依赖 git / 数据库 / SaaS | 磁盘上的 Markdown，git 可选 |

**多 Agent 是手段，不是产品。** 没有任务契约、验收门禁和可见性，多 Agent 只是把混乱并行化。

## 60 秒上手

```text
task_init
task_add items=[{title: "给登录接口加限流", module: "backend", priority: "P1", acceptance: "pytest tests/test_auth.py 通过"}]
task_loop action=start max=3 hours=2
task_loop action=tick        # 把返回的 worker_prompt 交给 subagent
# subagent 交付后：task_accept report="<报告块>" → task_confirm
```

然后点右下角 **任务流水线** 浮动按钮打开面板（无需安装其他插件），看任务从「待开始」走到「待验证」。

![DSH 任务流水线：主 Agent 调度、后台 Worker 执行、机器验收](docs/screenshots/pipeline-overview.png)

> 上图是流程示意。下面是从真实会话截取的任务流水线面板：

<img src="docs/screenshots/dashboard-running.png" width="620" alt="任务流水线面板：T-009 运行中、worker、指标与事件流">

> 面板包含任务池、Agent、指标和事件流；截图来自真实运行中的 T-009，已裁掉本地工作区路径。「待验证」态（验收标准、怎么验、默认通过日）见 [`dashboard-verify.png`](docs/screenshots/dashboard-verify.png)。

<img src="docs/screenshots/dashboard.gif" width="640" alt="60 秒演示：任务池 → 运行中 → 待验证 → 归档">

> 60 秒演示（7.6 MB）：真实截图 + 运镜 + 字幕，不是录屏；每一帧的面板内容都来自真实运行。

> 宣传画：[自评 vs 机器验收](docs/promo/promo-01.png) · [一条任务，四道关](docs/promo/promo-02.png)

## 安装

npm 安装（推荐）。最稳的是在应用内装：**设置 → 插件** 搜索 `dsh-task-suite` 安装——它作用于应用当前使用的 profile，不会装错。命令行等价写法：

```sh
dsh plugin --profile desktop add dsh-task-suite
# 桌面版用 --profile desktop；Web 版用 --profile web
```

> awesome-dsh-plugin 和 DSH Go 的市场卡片统一生成的命令是 `dsh plugin --profile web add dsh-task-suite`。**桌面版用户照抄会把插件装进 `web` profile，桌面应用里看不到。** 请改成 `--profile desktop`，或直接在 **设置 → 插件** 里安装。

也可以从 GitHub 源码安装：

```sh
dsh plugin --profile desktop add qiqll/dsh-task-suite
```

> `--profile` 必填：桌面版通常是 `desktop`，Web 版是 `web`；换成你实际使用的 profile 名。

安装本插件**不要求**先装 `dsh-better-sidebar`：右下角「任务流水线」浮动按钮点开就是页内只读面板，独立可用。如果你本来就装了 [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)，同一视图还会注册为右侧栏标签页，并出现在右侧栏 `+` 菜单里。

**首次安装后必须完整退出并重新打开 DSH。** Web 客户端插件表在进程启动时组合，只刷新页面不会加载新插件的客户端部分；Host 工具和任务池不受影响。之后进入任意会话即可使用。

本地开发时把本目录 `link:` 到 profile 的依赖里；Host 代码可禁用/启用插件行热重载，客户端 UI 改动仍需重启一次。

## 反馈

跑挂了，或者验收契约没拦住坏改动？直接开 [issue](https://github.com/qiqll/dsh-task-suite/issues/new/choose)。模板会问 DSH 版本、插件版本（`npm ls -g dsh-task-suite` 或 profile 里的 `package.json`）和出错命令，有这三样一般就能复现。

- **Bug / 验收被绕过** → [bug report](https://github.com/qiqll/dsh-task-suite/issues/new?template=bug_report.yml)
- **功能建议** → [feature request](https://github.com/qiqll/dsh-task-suite/issues/new?template=feature_request.yml)
- **问题、用法、案例** → [Discussions](https://github.com/qiqll/dsh-task-suite/discussions)

面板页脚和 `dsh-task --help` 都指向这里，不用一直开着仓库页。安全问题请走 [私密漏洞报告](https://github.com/qiqll/dsh-task-suite/security/advisories/new)，不要开公开 issue。

## 隐私

插件默认本地运行：**不开启就不发送任何遥测。** 要统计安装与首跑漏斗，必须**同时**配置接收端点并显式开启：

```sh
export DSH_TASK_TELEMETRY=1
export DSH_TASK_TELEMETRY_URL=https://你的收集端点/ping
```

（或在插件配置里写 `telemetry: { enabled: true, endpoint: "…" }`）。`DSH_TASK_TELEMETRY=0` / `DO_NOT_TRACK=1` 强制关闭；CI 环境默认静默，除非显式 `DSH_TASK_TELEMETRY=1`。上报体只含 `v`、`event`、`id`（随机 128 位安装 id，存于 `.dsh/tasks/auto/install-id`，删除即重置）、`pv`（插件版本）、`platform`、`node` 主版本、`at`（UTC 日期）。事件白名单：`install`、`task_add`、`template_add`、`task_claim`、`task_done`、`task_confirm`、`loop_start`。不含任务标题、提示词、文件路径、会话 id，也不采集 IP——收集端同样不要记录 IP。请求 3 秒超时，失败静默。自带一个零依赖的自托管收集端参考实现（按天追加 JSONL、`/stats` 需要 Bearer token、systemd unit 与关闭访问日志的 Caddy/nginx 配置），见 [`server/telemetry`](server/telemetry/README.md)。

## Web 任务流水线

中文名：**DSH 任务流水线**。插件带一个只读面板，把任务池、当前 worker、门禁和运行指标集中到右侧栏。

打开方式（进入任意会话后）：

- 右下角浮动按钮 **任务流水线**：始终可用；没有 better-sidebar 时展开页内只读面板，有则打开右侧栏标签页；
- 右侧栏顶部的 **+** 菜单 → **任务流水线**（需要安装 `dsh-better-sidebar`）。

面板每 5 秒刷新，包含：

- **循环状态**：运行中 / 已停止 / 已叫停 / 空闲；
- **当前任务**：`T-xxx`、阶段、worker、已运行时间、快照/基线、门禁备注、inbox 数量；
- **指标**：完成率、一次通过率、7 日吞吐、中位周期（CLAIM → CONFIRM）、WIP、待验证；
- **任务清单**：按状态筛选，点开看备注/依赖/验收标准；
- **Agent**：主 agent 与当前子 agent 的活动状态；
- **最近流水**：运行日志里的 claim / done / confirm / reject / stop。

面板自带入口，不依赖其他插件：浮动按钮在页内展开只读面板。如果安装了 [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)，同一视图还会注册为右侧栏标签页，浮动按钮改为打开该标签页。

数据来自插件注册的只读接口 `GET /dsh-task-suite/state?sessionId=…&cwd=…`，不会修改任务池。

## 插件市场

| 目录 | 位置 | 说明 |
|---|---|---|
| [awesome-dsh-plugin](https://awesome-dsh-plugin.com) | 分类 `workflow` | 卡片、安装与更新由该目录和 npm 版本驱动 |
| [DSH Go](https://go.dshtui.com/p/dsh-task-suite) | `plugins/dsh-task-suite.json`，2026-11-27 合并 | 条目锁定精确 npm 版本；索引由市场仓库重建 |

详情页的 AppStore 风格截图来自仓库根目录的 [`screenshots.json`](screenshots.json)，共 5 项（60 秒 GIF + 面板总览、运行中、待验证、流程示意），文件在 [`docs/screenshots/`](docs/screenshots/)。改图只需改这个 JSON，不必重新发版。

## 快速开始

```text
task_init                                   # 建 .dsh/tasks/（git 仓库里顺带写 .gitignore）
task_add items=[{title, module, priority, deps, acceptance, note}]
task_status                                 # 全局视图 / 待决策 / 阻塞 / 流水
task_pick mode=manual task_id=T-001         # 手动单步，自己实施
task_accept report="<报告块>"               # 机器验收
task_confirm task_id=T-001 conclusion="..." # 需求方确认后归档
```

自动循环（推荐）：

```text
task_loop action=start max=10 hours=8
task_loop action=tick        # 返回 worker_prompt
# 把 worker_prompt 原样交给 subagent 工具；然后结束回合等完成通知
# 收到 worker 的最后一条消息后：
task_accept report="<整段报告块>"
# 通过 → 待验证；需求方确认 → task_confirm；不通过 → task_reject
task_loop action=tick        # 派下一个
```

停机：`task_loop action=stop reason="..."`；中途叫停：先 `interrupt_agent` 再
`task_loop action=halt`（保留提交，不回滚）。叫停后继续用 `action=resume`
（同一任务带断点重派），放回队列用 `action=requeue`。

**一个工作区只有一个调度员**：`start` 把发起会话记为 `owner_session`；另一个会话再 `start`
会得到 `pending`，不会重置循环，它的 `tick` / `stop` / `halt` 也会被拒。停机后、或 owner 已超过
`hours` 预算，另一个会话可以 `start` 接管；确认原会话已经失联（崩溃 / 被关掉）时，用
`start force=true` 显式接管并记 `TAKEOVER`，不要在对方还活着时用。1.7 的旧 session 没有 owner，
下一次 `start` 直接认领，升级不会把自己锁在外面。

派发前 `tick` 会检查 git 工作区：有未提交改动时在返回文本里提醒 —— 这些改动在 worker 开工前就存在，
容易被当成本任务的改动、或让测试基线失真。开启 `requireCleanTree: true` 后改为把待派发任务挂
「待决策」不派发，清理干净工作区并答复后再 tick 即可恢复。

## 任务模板

插件内置 10 条可直接改用的任务模板。新工作区三步跑通第一条：

1. `task_templates action=list` —— 选一个模板 id（如 `regression-test`）。
2. `task_templates action=add id=regression-test` —— 带验收标准写进 `.dsh/tasks/backlog.md`。
3. `task_status` → `task_pick mode=manual task_id=T-001`（或 `task_loop action=start`）—— 派人开工。

`action=get id=…` 看模板全文和可直接粘贴的 `task_add` 参数；`action=add` 不带 `id` 默认用第一条（`readme-quickstart`）。录入后就是普通任务，派发前可按你的仓库改备注里的命令与验收。

## 状态与目录

```text
.dsh/tasks/
├── backlog.md          # 需求方入口：P0–P3 表、待决策、人工阻塞、ID 规则
├── dev-plan.md         # AI 维护：当前批次、进行中、技术前置
├── dev-progress.md     # 已完成归档（按月）
├── inbox/              # 需求方/调度方投递（task_*.json），merge 后移到 .merged/
└── auto/               # 运行时状态，整目录 gitignore
    ├── current.json    # 当前任务：nonce / startSha / 脏文件 / 阶段
    ├── session.json    # 循环会话：active / max / hours / done / noprog
    ├── run.log         # 运行流水
    ├── STOP            # 停机标记
    └── snapshots/      # 非 git 模式：开工快照 + manifest（确认后删）
        └── T-001-<nonce>/
            ├── manifest.json
            └── files/
```

git 仓库里 `task_init` 会把 `.dsh/tasks/` 加入 `.gitignore`；非 git 目录不创建 `.gitignore`。任务池是运行态，不进业务提交。
每个工作区独立一份池；默认不碰 Claude 的 `.claude/` 池。

状态机：

```text
待开始 → 进行中 → 待验证 → 已完成
             └→ 阻塞 / 待决策 → 待开始
             └→ 打回 → 进行中
```

同一时刻只允许一个「进行中」；P0 可中断（旧任务记断点）。

skill 拆成主干 + 按需子文档，常用路径尽量短。`skills/task-loop.md` 只留调度主干（启动 / tick 派发 / 验收回路 / halt / stop），不常走的分支放在按需文档里 —— `skills/reference/loop-recovery.md`（断点恢复、`resume` / `requeue` / 重派）、`skills/reference/loop-watchdog.md`（硬超时、看门狗、待验证超时）、`skills/reference/loop-notify.md`（通知、心跳提醒模板、`run.log` 事件）、`skills/reference/acceptance.md`（机器验收判据：`TEST_CMD`、红转绿、改弱、flaky、HOLD）。`skills/task-admin.md` 只留热路径，交付 / 关闭细节链到 `skills/reference/admin-delivery.md`（关闭方式、到期预告、外部验证、归档证据）与 `acceptance.md`；`skills/task-worker.md` 链到 `acceptance.md` 与 `skills/reference/worker-derived.md`（衍生任务、修不掉的 High/Critical）。主文件只给链接，命中分支才展开。

## 工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `task_init` | 初始化池 + `.gitignore` | — |
| `task_add` | 录入 1..N 条，自动判重/ID/依赖/验收 | `items[]`, `source` |
| `task_templates` | 列出 / 查看 / 录入 10 条开箱任务模板 | `action`(list/get/add), `id` |
| `task_status` | 全局视图与下一步建议 | — |
| `task_list` | 按状态/优先级/关键词筛选 | `status`, `priority`, `query` |
| `task_show` | 单任务完整简报；`timeline=true` 给时间线（事件 / 测试证据与输出尾部 / 归档记录） | `task_id`, `timeline` |
| `task_pick` | 认领任务；auto 返回 worker_prompt | `mode`(auto/manual), `task_id`, `interrupt` |
| `task_accept` | 机器验收 worker 报告 | `report`, `rollback` |
| `task_confirm` | 需求方确认 → 归档 | `task_id`, `conclusion`, `gate` |
| `task_reject` | 需求方打回 → 待开始 | `task_id`, `reason` |
| `task_answer` | 答复待决策/阻塞，回到待开始 | `task_id`, `answer` |
| `task_inbox` | 投递需求/决策（worker 在跑时用） | `type`, `text`, `title`, `ref` |
| `task_merge` | 立即合并 inbox | — |
| `task_loop` | 循环状态机 | `action`, `max`, `hours`, `reason` |
| `task_verify` | 只读重跑测试 + 基线比对 + 改弱审计 | `test_cmd`, `start_sha` |
| `task_audit` | 只读审计提交归属/越界/脏文件/改弱 | `start_sha`, `task_id` |

`task_loop` 的 action：`start` / `tick` / `stop` / `halt` / `resume` / `requeue` / `status`。

## Worker 报告契约

worker 最后一条消息只输出：

```text
=== TASK-AUTO REPORT ===
NONCE: <current.json 的口令>
RESULT: DONE | NEEDS_DECISION | BLOCKED | BASELINE_RED | FAILED | GATE_PENDING_REVIEW
TASK: T-001
START_SHA: <开工 SHA>
COMMITS: <sha...>
TEST_CMD: <[cd dir &&] 单条测试命令 路径...>
TEST_RESULT: 基线 x passed, y failed → 交付后 z passed, w failed；既有失败：...
TEST_CHANGES: 仅新增 / 无改动 / 有修改（说明）
GATE: <code-reviewer H×n M×n；跳过原因；...>
ACCEPTANCE: <对照验收标准>
ASSUMPTIONS: — / ...
DECISION: — / 问题 / 选项 / 推荐
BLOCKER: — / ...
DERIVED:
- [P2] 标题 | 涉及文件 ... | 来源 ...
BRIEF:
给需求方的 1–3 句人话说明
=== END REPORT ===
```

`task_accept` 会校验 nonce、任务归属、阶段、提交信息里的任务 ID、脏文件、
测试范围与基线失败集合、测试是否被改弱、高风险路径；通过后把任务落到
「待验证」并生成衍生任务，失败则按 RESULT 进入待决策 / 阻塞 / 自动失败计数。

`GATE_PENDING_REVIEW` 时验收暂停在 `review_pending`：调度员自己看 `start_sha..HEAD`，
通过就再调用 `task_accept` 并传 `review="pass: ..."`（同一报告即可），验收继续；
不通过就把发现发回 worker 修复并重交。

## 两种基线模式

`mode` 默认 `auto`：能拿到 git HEAD 就用 git 模式，否则自动用文件模式；也可以强制 `mode: file` / `mode: git`。

| | git 模式 | 文件模式（非 git 目录） |
|---|---|---|
| 开工基线 | `START_SHA` | `auto/snapshots/<T-NNN>-<nonce>/` 全量快照 + `manifest.json` |
| 改动归属 | commit message 含任务 ID | 快照与当前目录的文件差异（新增/修改/删除） |
| 基线测试 | `git worktree` 回到 START_SHA | 快照复制到临时目录，回放开工时代码 |
| 回滚 | `git reset --keep START_SHA` + ref | 从快照恢复文件，恢复前再备份当前树 |
| 提交要求 | 每个 commit 带任务 ID | 不 commit；`COMMITS: —` |
| 局限 | 要求有 HEAD | 无法区分「谁改的」；快照占磁盘；依赖目录/构建产物被排除 |

快照默认排除 `.git`、`node_modules`、`.venv`/`venv`、`__pycache__`、`dist`/`build`、`.dsh/tasks` 等。项目很大时用 `snapshotIgnore` 排除更多目录，或调大 `snapshotMaxBytes` / `snapshotMaxFiles`。任务确认/打回后快照会删除，并默认只保留最近 10 份。

文件模式的 `TEST_CMD`、测试改弱审计、nonce、遗留文件检查与 git 模式完全一致；只是「提交归属」换成「快照差异归属」。

## 验收与防作弊

- **nonce**：每次 claim 生成一次性口令，旧报告/重复通知直接丢弃。
- **派发租约**：同一份 worker prompt（同一 nonce）只允许启动一个 `subagent`，重复调用会被工具守卫拒绝。验收、`halt`、`requeue`、打回、确认、答复时释放；第一次调用没创建 child 就失败时，60 秒重试窗口内允许再试一次。
- **提交归属**（git）：`git log START_SHA..HEAD` 里每个 commit 的 message 必须含任务 ID；出现别人的 commit → 停下，不自动处理。
- **改动归属**（文件）：与开工快照比对，新增/修改/删除都列出；报告 `CHANGES` 与实际不符会告警。
- **基线比对**：当前测试失败时，在 `git worktree` 的 START_SHA（git）或快照副本（文件）上重跑同一命令，只有「基线也失败」的用例才算既有失败；新失败 → 打回。
- **flaky 重跑**：判出新失败后，交付与基线各重跑 `flakyProbe` 次（默认 2，`0` 关闭；基线在同一个 worktree 里跑、不重建）。交付侧不是每次都红、或基线侧出现过红的用例标 `FLAKY`：`failures` 为空、用例名进 `flaky`，**不计自动失败、不涨 noprog**；两边都稳定才算 `FAIL_NEW`。但交付运行本身是红的，所以 `FLAKY` 进「待验证」时会标 `⚠ flaky 测试` hold：**到期不会默认通过**，需人工确认后 `task_confirm`。重跑超时 → `FAIL_TIMEOUT`，重跑失败却解析不出用例 → `FAIL_UNPARSED`，都不会无限重试。
- **测试范围**：`TEST_CMD` 必须是单条命令，禁止 `; | & $( > <` 与
  `-k/--deselect/--ignore/--lf/--collect-only/--passWithNoTests`；
  改动/删除的测试文件必须落在命令路径参数覆盖范围内。
- **改弱审计**：删除用例、移走文件、skip/xfail、注释断言、断言净减少、
  测试配置 ignore 都会产生告警；报告 `TEST_CHANGES` 逐条说明了受影响文件 → 只打「⚠ 测试有改动」标记（不默认通过），
  未说明 → 记验收失败退回待开始（与歧义等其它失败合并成一条，不另挂待决策）。
- **高风险路径**：认证、支付、迁移、部署、CI、依赖清单等；命中时要求报告写
  `GATE` 与 `ASSUMPTIONS`，否则转人工 review。

## 配置

`cordis.patch.yml` 的 `config` 可覆盖：

| 键 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `.dsh/tasks` | 相对项目根 |
| `testTimeoutSec` | `900` | 单次测试超时 |
| `flakyProbe` | `2` | 判出新失败后交付 / 基线各重跑几次来区分 flaky；`0` 关闭（退化为单次比对） |
| `defaultMaxTasks` | `10` | 循环最多交付数 |
| `defaultMaxHours` | `8` | 循环最长小时数 |
| `maxNoprog` | `3` | 连续无进展自动停机 |
| `maxDerivedPerParent` | `3` | 单任务衍生上限 |
| `maxDerivedDepth` | `2` | 衍生层级上限 |
| `requireCleanTree` | `false` | 派发前检查工作区：`true` 时有未提交改动就挂「待决策」不派发（默认只在 tick 文本里提醒） |
| `heartbeatGate` | `true` | 在 `agent/pre-step` 拦带标记的定时心跳：`NOOP` 不进模型直接丢弃，`ACT` 放行，worker 正常时在 `heartbeatWarmMin` 内放行一次 `WARM` |
| `heartbeatWarmMin` | `60` | 派发后多少分钟内允许一次 `WARM` 心跳保温调度员缓存；`0` 关闭 |
| `idleStopMin` | `120` | 循环空闲多少分钟后 `tick-check` 返回 `ACT`「该停机」；`0` 关闭 |
| `mode` | `auto` | `auto` / `git` / `file`；强制文件模式可让 git 仓库也走快照 |
| `snapshotIgnore` | `[]` | 额外排除的相对路径或 `*` glob |
| `snapshotMaxBytes` | `536870912` | 单次快照体积上限（512MB） |
| `snapshotMaxFiles` | `20000` | 单次快照文件数上限 |
| `snapshotKeep` | `10` | 保留最近多少份快照 |
| `watchdog` | `true` | worker 停滞看门狗开关 |
| `watchdogIdleMin` | `30` | 输出多少分钟不增长判 `IDLE` |
| `watchdogSpinMin` | `60` | 多少分钟无新提交/文件变化判 `SPIN` |
| `watchdogNudgeGraceMin` | `40` | `IDLE` 超出阈值多少分钟后升级为「建议停止」 |
| `watchdogAutoStopMin` | `0` | 卡住多少分钟后给「该自动停」（0 = 只建议） |

## 与 Claude 版的差异

- 状态目录是 `.dsh/tasks/`（DSH 独立运行态），不是 `.claude/`。
- 调度用 DSH 的 `subagent` 工具；没有内置心跳/cron，长循环可用
  `schedule_create` 定时提醒。`skills/reference/loop-notify.md` 的模板第一行是
  `[[dsh-task-suite:heartbeat]]` + JSON `{"cwd": "...", "owner": "..."}`，循环运行期间建议每 4
  分钟一次。`agent/pre-step` 的 payload 没有 agent / cwd，闸门从这一行读任务池路径；先跑
  `dsh-task --tick-check`：`NOOP` 直接丢弃（不产生模型请求），`ACT` 放行，worker 正常时放行一次
  `WARM` 保温缓存。`WARM` / `ACT` 会把判定结果直接写回心跳消息，模型不再重跑一次 `tick-check`，
  本轮 runtime context 保留。没有 `cwd` 的 1.7 旧模板会 fail-open，需要重建日程；不带标记的心跳不拦，仍按
  原方式进入模型。`task_loop start` 的返回带 `schedule_create` 参数，`stop` 返回里提醒
  `schedule_delete`；每次判定写入 `auto/heartbeat.log`，`task_status` 汇总最近 24h 的
  DROP / WARM / ACT / ERROR 计数。
- 超时清账会补课：循环停过、错过到期前 1 天预告的任务，下次检查按原到期日补一条预告并当次归档；
  刚到期仍按正常节奏等 24 小时。`task_status` 把待验证分成可默认通过 / 已过期缺预告 / 需人工，
  并给出 `dsh-task --pass` 命令；`task_loop start` 第一次 tick 前会先跑一次清账。
- 机器验收在原 `verify_tests.sh` / `check_test_weakening.sh` 的基础上重写为
  Node 实现，判定口径保持一致。
- 提供只读 Web 面板；`backlog.md` 仍是任务池的唯一事实来源。

## 开发自测

```bash
cd dsh-task-suite
node selftest.mjs       # 插件自测
npm run test:all        # 插件 + 面板 + CLI + 版本一致性
```

CI 在每次 push、PR 和 `v*` tag 上跑同一套四步，配置见 [`.github/workflows/version-check.yml`](.github/workflows/version-check.yml)。

自测覆盖两种模式：

- git：建池/录入/解析、认领、报告解析、DONE 验收与归档（含开工提交 / 定义指纹 / 测试结论 / 输出尾部证据）、FAIL_NEW 基线比对、测试改弱、inbox、待决策、循环启停、halt/resume/requeue、派发前脏文件检查；
- 非 git：快照认领、快照差异归属、DONE 验收（快照模式的审计证据）、FAIL_NEW 基线、测试改弱、失败回滚。
