# Changelog

本文件记录 `dsh-task-suite` 的重要变更。版本号遵循 [semver](https://semver.org/)；`package.json` 的 `version` 是 npm 上用于判断更新的版本。

## 1.19.0 — 2026-12-31

小步升级：**`rollback=true` 在机器验收失败时真的回滚了；一条消息里有多个报告块时不再选错。**

今天按计划查「日期与截止时间」，那部分前后一致（UTC 口径统一），没发现问题。顺着看下去抓到两个真问题，都是「用户以为已经生效、实际没有」：

- **机器验收失败也按 `rollback=true` 回滚（T-053）**：以前只有 worker 自报 FAILED 才回滚；worker 报 DONE、机器验收却判失败（测试红、测试改弱、高风险缺 GATE…）时，`rollback=true` 静默失效——用户以为现场还原了，坏代码其实还在工作区里。现在两条失败路径共用同一套回滚（git 先存 `refs/task-failed/<id>-<n>` 再 `reset --keep`；文件模式恢复开工快照），返回里也带 `rollbackInfo`。
- **多报告块时按口令选真报告（T-054）**：`parseWorkerReport` 以前只取第一个 `=== TASK-AUTO REPORT ===` 块。worker 先引用一遍模板/示例、再给真报告时，模板会被当成报告，真实交付被丢掉，报错还说「这是迟到或重复的通知」——误导排查方向。现在扫描所有报告块，优先取口令匹配的那块；都不匹配才回退第一块并说明「有 N 个块，没有一块口令匹配」。

### 今天验证过、确认无需改动的路径

- 待验证起 / 到期日 / 预告时间戳：全链路 UTC，`days`、`due`、`closable` 计算一致
- 待验证超时配置（`**待验证超时：** N 天`）：backlog 解析与 `timeoutDaysOf` 一致，`0` 能关闭默认通过
- hold 标记（外部验证、高风险、测试改动、flaky 等）阻止到期默认通过
- CLI `--pass` 批量跳过 hold、显式 ID 可确认；`--except` 排除生效

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 92 PASS（新增 2 条）
version-check: 1.19.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

两条修复都先用真实仓库复现（git 与文件快照两种模式都验过），再补进 selftest。

## 1.18.0 — 2026-12-30

小步升级：**验收被占用时说清「还要等多久」，崩溃留下的锁不再让人无限等。**

今天验证的是「超时与挂起」，大部分路径本来就是对的（测试命令挂起会准时 `FAIL_TIMEOUT`、不留残余进程；看门狗对真正停滞的 worker 判定正确；陈旧锁能自动接管）。只有一个地方会把人困住：

- **验收占用提示带等待时长（T-052）**：进程在验收中途崩溃时，锁会留在原地。此时再验收一律返回 `ACCEPT_BUSY`，原来的提示是「等它完成即可，不要重试」——可那个会话已经死了，用户只能无限等。现在提示里写明「最多再 N 秒自动过期，到期后直接重试即可接管」，`tryLock` 也改为返回占用信息（`busy` / `ageMs` / `remainMs`）而不是 `null`，调用方能算出剩余时间。

### 今天验证过、确认无需改动的路径

写进这里是为了下次不必重查：

- 测试命令永久挂起 → 20 秒准时 `FAIL_TIMEOUT`，任务回到「待开始」，无残留 `sleep` 进程
- 验收锁陈旧（超过 `staleMs`）→ 自动接管，不阻塞
- worker 停滞 2 小时 → 看门狗判 `IDLE` 并给出 nudge / 停止建议（阈值 30 / 60 分钟）
- `timeoutSec` 传 0 或负数 → 被 `Math.max(1, …)` 兜住，不会变成「永不超时」

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 90 PASS（新增 1 条）
version-check: 1.18.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

## 1.17.0 — 2026-12-29

小步升级：**「连续无进展」真的连续了；验收锁补上心跳。**

两个问题都属于「计数器/锁的语义写对了字面，但没写对它真正要表达的意思」。

- **成功交付后无进展计数归零（T-051）**：`session.noprog` 只在失败时加，成功时从不减。于是「连续 3 次无进展」实际是**累计** 3 次无进展——失败分摊在多个成功任务之间也会凑够阈值，触发误停机。实测「失败 → 成功 → 失败」后计数是 **2**（应为 1），循环看起来一直在产出，却被判定卡住。现在成功交付（`doneDelta > 0`）即清零。
- **验收锁加心跳（T-050 后续）**：1.16.0 给验收加了 `tryLock`，但 `staleMs` 是 30 秒——验收跑长测试时，第二个验收会把还在跑的锁当陈旧锁接管，并发又回来了。现在持有者每 5 秒刷新锁 mtime，`staleMs` 放宽到 60 秒；只要进程活着就不会被抢走。这条修复昨天已提交在 main 上（`db4c5f2`），随本版首次发布。

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 89 PASS（新增 1 条）
version-check: 1.17.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

无进展计数用真实验收流验证：失败 → 成功 → 失败后 `noprog` 回到 1（修复前是 2）。

## 1.16.0 — 2026-12-28

小步升级：**验收也串行化——同一份报告被两个会话同时验收，门禁只跑一遍。**

1.15.0 给「认领」加了锁，今天补上另一半：**验收**。验收和认领一样是复合操作（读 current → 跑测试 → 改状态 / 记证据 / 加衍生任务），原子写资助不了它。

- **并发验收只跑一次（T-050）**：两个调度员同时收到同一份 worker 报告时，以前两份都会跑完整流程：
  - 机器门禁跑**两遍**（测试套件被重复执行）
  - 证据和 `run.log` 各写**两份**（`EVIDENCE`、`DONE→待验证` 都重复）
  - 派生任务**两次算出同一个 ID**（后写的覆盖前者，等于丢了一个细节）

  现在验收入口先拿一把 `tryLock`：拿到锁的照常跑；拿不到的直接返回 `ACCEPT_BUSY` 并说明「另一个会话正在验收，这份重复通知已丢弃，不要重试」。**不排队**——验收可能跑很久的测试，第二个调用者不该挂在队列里等。
- **顺序重放语义不变**：第一份验收完成、`current` 清空后，再来的同一份报告仍按原样返回 `NO_CURRENT`，不靠锁而靠状态。
- 新增可复用的 `tryLock`（与 `withLock` 同源于 `mkdir` 原子性），供「拿不到就立刻告知」的短临界区使用。

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 88 PASS（新增 1 条）
version-check: 1.16.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

并发验收用两个并发调用验证：一个 `ACCEPTED`、一个 `ACCEPT_BUSY`，测试脚本只执行 1 遍、`run.log` 只有一条 `DONE`、派生任务只有一条。

## 1.15.0 — 2026-12-25

小步升级：**认领不再是「读—判断—写」的裸奔，两个会话同时 pick 只会有一个成功。**

前两天修的都是「写错数据」的问题，这一版修的是「同时写」。单次写盘早就是原子的（临时文件 + rename），但**认领这个动作本身是复合的**，原子写保不了它。

- **认领加跨进程锁（T-049）**：`claimTask` 现在是「读 → 判断没有在途任务 → 写 backlog / current」。两个会话同时 `task_pick` 同一任务时，都会读到「没有进行中」，于是都成功。后果不是简单的重复：
  - 两条都拿到 nonce，`current.json` 只留最后一个
  - 前一个 worker 已经把代码写进工作区，它的报告却会被 `NONCE_MISMATCH` 拒收
  - **代码白写、没人验收、也没人回滚**

  现在整个认领串行，且**锁内重新读盘**（不能用调用方手里的旧快照——那正是并发时失真的东西）。任务已是「进行中」时，无 `retryNote` 的再次认领直接拒绝，并给出当前 nonce；打回重做、halt 恢复这类显式重派照常放行。

- **锁的可用性**（同一个 T-049）：用 `mkdir` 的原子性实现跨进程互斥。持锁进程崩了不会跑 `finally`，所以锁目录超过 30 秒视为陈旧直接接管——宁可偶尔重复，也不要任务池永久卡死。临界区抛异常同样释放。

顺带修好的：归档后再认领、同一任务重复归档，以前会在旧快照上判断，现在都被锁内重读挡住。

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 87 PASS（新增 2 条）
version-check: 1.15.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

并发认领用**两个真实子进程**验证过：只有一个成功，另一个被拒且 `current` 的 nonce 属于成功者。

## 1.14.0 — 2026-12-24

小步升级：**两个「写错了也不报错、只是悄悄失效」的问题。**

这一版延续 1.13.0 的主题：静默失效比报错更贵。两个问题都不会让命令失败，只会让某条任务从此不存在、或让某个排序依据悄悄归零。

- **重复任务 ID 拒绝写盘（T-047）**：同一个 `T-001` 出现在 P1 和 P2 两个分节时（手工编辑、合并、复制粘贴都可能造成），解析会得到**两条**任务，但所有按 ID 查找的地方（`taskById`、验收、归档、依赖解析）都只命中**第一条**。第二条永远选不到、也收不了尾，全程没有告警。现在写盘前直接拒绝并点名：`任务 ID T-001 重复（出现在 P1 / P2）`。之所以必须挡在写盘而不是只在读时提示，是因为回读校验本身用 `find(t => t.id === …)` 找任务，重复 ID 会把它一起掩盖掉。
- **有利指向无效不再计权重（T-048）**：`有利：T-0NN` 写成指向自己、或指向池里不存在的 ID 时，以前照样计入排序权重——等于让一条根本不会被解锁的任务排到前面。现在这两种情况都不计权重，且 `task_status` 会提示「⚠ 有利指向无效」并列出具体是哪几处。只提示不改状态。

### 池子清理

8 条积压的待验证任务核实后归档（T-040 / T-032 / T-033 自 v1.10.0、T-044 / T-045 自 1.12.0、T-039 / T-046 自 1.13.0、T-042 竞品拆解），每条核对了提交归属、版本、以及对应 selftest 用例实际通过。

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 85 PASS（新增 2 条）
version-check: 1.14.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

## 1.13.0 — 2026-12-23

小步升级：**调度侧的三个静默问题被修掉，再补上「有利关系」排序。**

这一版的主题是「别再默默吞掉东西」：两个问题都不会报错，只会安静地少做事、少提醒。

- **重复优先级分节不再吞任务（T-039）**：`parseBacklog` 对每个优先级只取第一个 `## P1` 分节。手写或合并后如果出现重复分节，第二节的**任务会无声消失**——不报错、不告警，调度永远选不到它。现在所有同名分节都会解析，写回时合并成一份（不重复、不膨胀）。
- **停机摘要带 backlog 体积告警（T-039）**：`task_status` 会提示 backlog 超限（保存会被拒），但 `task_loop stop` 的收尾摘要漏了它。收尾摘要常常是用户唯一会读的那一屏，漏掉等于这件事在停机时安静消失。现在两处口径一致。
- **「有利关系」排序（T-046）**：任务备注可写 `有利：T-0NN`（做完它会让 T-0NN 更容易），`nextTask` 在**同优先级内**按被引用次数排序，`dev-plan.md` 的「当前批次」表多一列「有利」。只是排序，不引入新状态、不越级；同分保持原序。来自 T-042 竞品拆解里那条一直没做的 P2。
- **中断恢复实验文档（`docs/launch/interruption-recovery.md`）**：上一轮 A/B 的中断重开对比，**包括三处污染/不对称的自述**；同时记录了实验挖出的真 bug（T-045，已随 1.12.0 发布）。

### 池记录修正

T-043 已在 1.12.0 交付但池里仍是「待开始」，本次按已交付归档；T-044 / T-045 此前发过但从未入池，补录为待验证；本期工作补录为 T-046。

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 83 PASS（新增 3 条）
version-check: 1.13.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

## 1.12.0 — 2026-12-22

小步升级：**三道新门禁全部来自实测发现，不是设计出来的。**

这一版没有拍脑袋加功能。我们用 A/B 实验把自己的插件和纯对话对比了四轮，每轮都记录了插件输掉的地方，然后把输掉的漏洞补成门禁。

- **需求-测试一致性检查（T-043）**：验收标准里用反引号/引号标出的字面量（如 `` `cannot divide by zero` ``）必须真的出现在交付的代码里。抓的是「测试全绿但实现和需求不是一回事」——改弱审计看测试改没改，真实重跑看测试红不红，但没人看测试本身对不对。只在验收标准显式标了字面量时生效，`测试全过` 这类普通任务完全不介入；命令、路径、纯数字都排除，避免误报。
- **原型链键查表提示（T-044）**：`TABLE[key]` 遇到 `toString` 会拿到 `Object.prototype` 上的函数而不是 `undefined`，于是 `if (x === undefined) continue` 拦不住，金额会算出 `NaN`。这个 bug 是实验里插件组自己写出来的，纯对话组反而避开了——所以补成提示。**只提示不判失败**：静态扫描分不清 `arr[i]` 和 `TABLE[userInput]`，我们实测全库扫 8586 行有 20 处误报，硬判会误杀正常代码；因此限定本次改动的行、`i/j/idx` 这类下标惯例放行、同表前 3 行内有 `Object.hasOwn` 保护则不报。
- **中断恢复不许孤立在途任务（T-045）**：`claimTask` 以前不检查是否有任务在进行中。中断后再认领新任务会直接放行，后果是旧任务永久卡在「进行中」——代码已提交、测试已过，但 `current.json` 只记得最后一个，它再也没人验收。现在会拒绝并提示「请先处理它」，要并行必须显式传 `allowParallel`。
- **故障注入基准（`bench/cheat-probe.mjs`）**：9 种作弊手法对应 9 道门禁，每条都要求**被预期的那道门禁**拦下（只拦下不算数，拦错了门禁也不算数），并带一个诚实对照组必须正常放行。`npm run test:all` 和 CI 都会跑它，任何门禁退化立刻红。
- **工程对比评测器（`bench/h-judge.mjs`）**：用隐藏测试给交付打分，不看交付自己的测试——否则等于让考生自己出题。
- **自托管遥测收集端（`server/telemetry/`）**：零依赖参考实现，默认监听回环、无访问日志、`/stats` 需鉴权、token 不落模板；附 systemd 单元、Caddyfile、部署脚本与隐私断言测试。

### 实测文档（这几份是这一版的另一半价值）

- `docs/launch/ab-experiment.md` — 四轮 A/B 的完整记录，**包括插件输掉的两次**，以及我自己三次判断错误的修正过程。
- `docs/launch/throughput-vs-quality.md` — 六模块工程实测。「吞吐更快」「bug 更少」两个卖点**都没有得到支持**（5.1 分钟 vs 74 分钟、都是 0 bug），文档如实写了这个结论，并把定位改为「可交接」。
- `docs/launch/quantified-comparison.md` — 可复现的量化对比，纠正了「字节 vs 字符」单位不一致会伪造出 1/35 优势的陷阱。
- `docs/research/2026-12-20-competitive-teardown.md` — 竞品拆解，结论是真正的同赛道对手是 `dsh-agent-team-playbook`。

### 验证

```text
npm run test:all
test-dashboard: 11/11 PASS
test-client: 5/5 PASS
test-templates: 4/4 PASS
test-telemetry: 4/4 PASS
test-telemetry-server: 11/11 PASS
selftest: 13/13 PASS
version-check: 1.12.0 一致
作弊手法：拦住 9 / 9 = 100%
对照组（诚实交付）：正常放行 ✅
```

## 1.11.0 — 2026-12-20

小步升级：**不装 better-sidebar 也能用，开箱有模板，漏斗可自愿上报。**

- **面板不再依赖 better-sidebar（T-020）**：浮动「任务流水线」入口移到核心 `shell.overlay` 槽位，未安装 dsh-better-sidebar 时点击也能展开页内只读浮层；已安装且注入成功时仍优先打开右栏 tab，`registerTab` / `openTab` 抛错自动回退浮层。浮层补 `aria-modal`、Escape 关闭、焦点圈定与关闭后焦点归还；新增 `test-client.mjs`（5 项）。
- **安装说明对齐真实入口（T-021）**：两个 README 的安装段改为应用内 Settings → Plugins 优先，写明目录卡片 `dsh plugin --profile web add dsh-task-suite` 会装到 web profile 的陷阱，并说明面板不依赖 better-sidebar（仅右栏 tab 需要）。
- **任务模板（T-022）**：新增 `lib/templates.js`（10 条中文模板）与 `task_templates` 工具（`action=list/get/add`，`add` 直接入池并自动去重）；README 增加任务模板段与工具表。
- **匿名遥测，默认关闭（T-023）**：新增 `lib/telemetry.js`。仅当 `DSH_TASK_TELEMETRY=1` 且配置 `DSH_TASK_TELEMETRY_URL`（或插件配置 `telemetry.enabled=true` + `telemetry.endpoint`）时发送；`DSH_TASK_TELEMETRY=0` / `DO_NOT_TRACK=1` / CI 关闭。上报体仅 `v / event / id / pv / platform / node / at`（随机 128 位安装 id，存于 `.dsh/tasks/auto/install-id`），不含任务标题、路径、会话与 IP；事件白名单 `install / task_add / template_add / task_claim / task_done / task_confirm / loop_start`。`package.json` 的 `dshWorkshop.permissions` 增加 `network`；README 中英增加 Privacy 段；新增 `test-telemetry.mjs`（4 项）。
- **CI**：workflow 安装 pytest（先红后绿的 pytest 解析自测依赖它，之前 Ubuntu runner 上没有导致自测失败），并把 client / templates / telemetry 自测纳入检查。

### 验证

```text
npm run test:all
112 PASS（selftest 75 + dashboard 11 + client 5 + templates 4 + telemetry 4 + CLI 13）
version-check: 1.11.0 一致
```

**没做**：竞品拆解与渠道归因、OMDSH / hrhgit / awesome 收录补齐（T-024 / T-025）；并行 worker、模型分级、`/task:reflect` 仍未开始。

## 1.10.0 — 2026-12-17

小步升级：**验收债补课——错过预告的过期任务，不再多等一天。**

循环停过一段时间后，`待验证` 可能早已过到期日却还没发预告；旧逻辑第一次检查只补预告，再等 24 小时，于是旧账会长期卡在队列里。现在：

- `checkVerifyTimeout` 对 `已过到期日但缺预告` 的任务，按原到期日补一条 `超时预告：<due> 00:00（补课）`，本次检查即可归档；刚到期（`days == timeoutDays`）仍按正常节奏先预告 24 小时。
- 补课归档照常写 `VERIFY_CATCHUP` 与 `TIMEOUT_PASS`，关闭方式仍是 `超时默认通过（N 天无人打回）`；交付提交不可达仍转待决策，hold 任务不动。
- `task_status` 的待验证段新增「可默认通过 / 已过期缺预告 / 需人工」计数，并给出 `dsh-task --pass` 命令（hold 自动跳过；只关部分用 `--except`）。
- `task_loop start` 启动时先跑一次到期检查，返回补课 / 归档摘要，再进入第一次 tick。
- 文档：`loop-watchdog`、`admin-delivery` 补补课口径。

### 验证

```text
npm run test:all
99 PASS（selftest 75 + dashboard 11 + CLI 13）
version-check: 1.10.0 一致
```

**没做**：并行 worker、模型分级、`/task:reflect` 仍未开始。

## 1.9.0 — 2026-12-16

小步升级：**闸门只判一次，模型不再重跑 tick-check。**

1.8 让闸门拿到了 cwd，但 WARM / ACT 仍把原始心跳 prompt 交给模型，模型又执行一次 `tick-check`；WARM 窗口内每 4 分钟重复一次。现在 `agent/pre-step` 判定后直接改写这一批心跳消息：

- `DROP` 仍然 `reject`，不进模型。
- `WARM` 改成极短提示“NOOP（WARM 保温），本轮不要调用工具，只回一个点”，不再跑 CLI。
- `ACT` 带上 `ACT:<原因>`，直接加载 `task-loop`，不再让模型重跑 `tick-check`。
- 先走默认上下文装配，再只替换心跳消息，本轮 runtime context 不丢；多条重复心跳只保留一条。
- `tick-check` 失败、没有任务池、非心跳、`step > 1` 仍然原样放行（fail-open），行为和 1.8 一致。
- 文档：`loop-notify` 补判定复用口径；`task-loop` 主文件补一句；两个 README 同步。

### 验证

```text
npm run test:all
98 PASS（selftest + dashboard + CLI）
version-check: 1.9.0 一致
```

**没做**：并行 worker、模型分级、`/task:reflect` 仍未开始。

## 1.8.0 — 2026-12-15

小步升级：**一个工作区只认一个调度员；心跳闸门也终于拿到真正的任务池路径。**

1.6 / 1.7 的闸门有一个只在真实 DSH 里才会暴露的问题：`agent/pre-step` 的 payload 只有 `messages / turn / step / signal`，没有 agent，也没有 cwd。旧实现退回 `process.cwd()`，GUI 启动时通常不是工作区，于是所有心跳都 fail-open。这一版把 cwd 写进心跳 prompt 本身，闸门不再猜。

- **调度员归属**：`session.json` 新增 `owner_session` / `owner_started`；`task_loop action=start` 用 `exec.agent.id` 记录 owner。另一个会话再 start 时返回 `pending`，不改写 session、不创建心跳；非 owner 的 `tick` / `stop` / `halt` / `resume` / `requeue` 直接拒绝。停机后、或 owner 已超过 `hours` 预算，另一个会话可以 start 接管；确认原会话失联时可 `start force=true` 显式接管并记 `TAKEOVER`。1.7 的旧 session 没有 owner，首次 start 会认领当前会话，不会锁死。`run.log` 记 `OWNER` 行，`task_status` 显示调度员。
- **闸门拿到 cwd**：`task_loop start` 生成的心跳 prompt 第一行改为
  `[[dsh-task-suite:heartbeat]] {"cwd":"/abs/project","owner":"sess-..."}`；闸门从标记行读 cwd，找不到 cwd 的旧模板仍然 fail-open。owner 与当前 session 不一致的日程不替它判定，避免跨会话误丢。
- **文档**：`task-loop` 补 owner / pending 口径；`loop-notify` 的心跳模板改为带 cwd / owner 的 JSON 行，并说明旧模板要重建；两个 README 同步。
- **没做**：并行 worker、模型分级、`/task:reflect` 仍未开始。

### 验证

```text
npm run test:all
97 PASS（selftest + dashboard + CLI）
version-check: 1.8.0 一致
```

## 1.7.0 — 2026-12-14

小步升级：**让心跳闸门看得见，也让 start / stop 不再漏建、漏删日程。**

1.6.0 把 NOOP 挡在模型外，但闸门是静默的：不知道丢了多少、保温了几次、有没有异常；`task_loop start` 也不提心跳，容易跑成「没有心跳的长循环」，`stop` 后又可能留下继续唤醒的日程。

- **闸门观测**：每次被判定写一行 `auto/heartbeat.log`：`时间 | DROP/WARM/ACT/ERROR | 原因`，不记 prompt 正文。`task_status` 末尾汇总最近 24h 的 DROP / WARM / ACT / ERROR 计数与最后一次判定；验收 / 调 `heartbeatWarmMin` 时先看这里。
- **start 提示**：`task_loop action=start` 的返回新增 `heartbeat` 数据与可直接照抄的 `schedule_create` 参数（240 秒、带 `[[dsh-task-suite:heartbeat]]` 标记），并说明同一循环只建一个。
- **stop 提示**：`task_loop action=stop` 的返回追加 `schedule_delete` 收尾提醒，避免停机后日程继续唤醒。
- **文档**：`task-loop` 启动步骤补建心跳；`loop-notify` 补日志 / `task_status` 观测口径；两个 README 同步。
- **没做**：调度员归属 / 多会话互斥留到下一版；这一版不改变闸门判定与状态机。

### 验证

```text
npm run test:all
96 PASS（selftest + dashboard + CLI）
version-check: 1.7.0 一致
```

## 1.6.0 — 2026-12-13

第四个里程碑：**心跳闸门，把 NOOP 拦在模型之外。**

Claude Code 版用 `prompt.submit` 钩子先把心跳跑一遍 `tick.sh`，`NOOP` 直接丢掉；DSH 没有这个钩子，但 `agent/pre-step` 瀑布事件可以返回 `{ kind: 'reject' }`，在模型请求前丢弃这一批输入。现在带标记的定时心跳走同一条快路径。

- **`agent/pre-step` 心跳闸门**：整批都是带 `[[dsh-task-suite:heartbeat]]` 标记的 `schedule` 消息时，先跑只读的 `tick-check`；`NOOP` 直接 `reject`，不产生模型请求，也不把心跳写进对话。`ACT` 原样放行。
- **WARM 保温**：worker 正在跑且看门狗正常、开工未满 `heartbeatWarmMin`（默认 60 分钟）时，`NOOP` 也放行一次，让调度员上下文保持热缓存；模型跑完 tick-check 看到 `NOOP`，回一个点即可。派发 60 分钟后不再保温，避免替长跑 worker 白付缓存费。
- **只拦该拦的**：人打的心跳、其它不带标记的 `schedule`、混了用户消息 / worker 通知的批次、`step > 1` 的回合中投递一律放行；任务池不存在、`tick-check` 失败或超时也放行（fail-open），不改变原有调度。
- **空闲停机**：循环还在跑、但没有 current / inbox / 可派发任务 / 到期待验证，且距最后一次活动超过 `idleStopMin`（默认 120 分钟，`0` 关闭）时，`tick-check` 返回 `ACT:…该停机`；下一次心跳由调度员收尾并删掉日程。
- **文档与模板**：`skills/reference/loop-notify.md` 改为 4 分钟心跳模板（低于 5 分钟缓存寿命），第一行带标记；`README` / `README.zh-CN.md` 的配置表补 `heartbeatGate` / `heartbeatWarmMin` / `idleStopMin`。

### 验证

```text
npm run test:all
95 PASS（selftest + dashboard + CLI）
version-check: 1.6.0 一致
```

## 1.5.0 — 2026-12-11

第三个里程碑：**验收快路径，不改判定。**

这一版只做无行为变化的性能优化。任务状态机、门禁条件、verdict 与报告格式都不变；变的是同样的工作少跑几遍、少等几次 I/O。

- **run.log 反向 tail**：`logTail` 不再 `readFile` 整文件再 `slice`，改为从末尾按 64KB 块读，读到足够行数就停。50MB 日志实测从 42.7ms/次降到 0.3ms/次，dashboard / `task_status` 的长跑轮询不再随日志增长线性变慢。
- **验收 changed 集合只算一次**：`acceptReport` 算出 `changedEntries` 后透传给 `verifyTests` / `checkTestWeakening`，不再让每个门禁各跑一次 `git diff`；一次验收少 3 个 git 子进程，大仓库收益更明显。
- **flaky 重跑提前收敛**：某一轮交付重跑已经绿了、或所有 fresh 失败键都已判定为 flaky 时，直接结束，不再跑 baseline 和后续 probe。verdict 不变；不稳定测试最多省掉一半重跑时间。
- **非 git 快照并行哈希**：逐文件 hash 改为 8 路有界并发；小文件走 `readFile`，避免为 800B 文件开 stream。2,000 文件快照的 diff 从串行等待改为并发。
- **测试改弱审计并行 `git show`**：多个测试文件改动时不再逐个串行取旧/新版本；告警顺序仍按文件顺序稳定输出。

### 验证

```text
npm run test:all
93 PASS（selftest + dashboard + CLI）
version-check: 1.5.0 一致
```

## 1.4.0 — 2026-12-10

第二个里程碑：**派发锁，补上任务状态拦不住的那次重复调用。**

`current.json` 只能阻止调度员再 tick 一次；它拦不住模型在同一回合里把同一份 worker prompt 再交给 `subagent` 一次。那种情况下两个 worker 会同时写同一个工作区，而验收只认第一个报告。现在插件注册一个全局 `tools.guard`：worker prompt 里的 `报告口令（NONCE）` 就是派发租约，同一 NONCE 只允许一个 `subagent` 启动，重复调用直接返回拒绝理由。

租约只活在插件进程内，不写任务池状态；验收 `finish`、`halt`、`requeue`、`task_reject`、`task_confirm`、`task_answer` 和 P0 插队都会释放。第一次 `subagent` 调用本身失败（没有创建 child、`subagent/start` 没发生）时，60 秒重试窗口后允许再试一次，避免一次工具错误把任务卡死。`task_loop` 的 `dispatch` 说明和 `selftest` 都同步了这条契约。

### Added

- **派发租约**（`lib/dispatchlock.js`）：`claimTask` 在自动派发时按 NONCE 登记；`tools.guard` 只对带 `报告口令（NONCE）` 的 `subagent` 调用生效，review / 其它子 agent 不受影响；`subagent/start` 观察器把已启动的租约标成 started，阻止失败重试窗口误放行。
- **释放路径**：`acceptReport` 的 `finish`、两个 `TASK_MISSING` 分支、`haltLoop`、`requeueHalted`、`task_pick interrupt`、`task_reject`、`task_confirm`、`task_answer` 都会清除租约；`stopLoop` 故意不清（worker 可能还在跑）。
- **回归测试**：`selftest` 新增「同一 NONCE 只允许一个 subagent，交付后释放」，覆盖首次放行、重复拒绝、无 NONCE 的 review 放行、start 后不再重试、60 秒重试窗口，以及 `claimTask` → `acceptReport` 的真实接线。

## 1.3.0 — 2026-12-09

第一个里程碑：**给 skill 上下文做减法，不改状态机。**

三份主 skill 从 35.2KB 降到 26.7KB（−24%）。更关键的是「什么时候读」：手动录入 / 挑任务 / 确认打回只加载 `task-admin` 的热路径（17.5KB → 10.6KB，−39%）；worker 正常交付只加载 `task-worker` 的契约（10.6KB → 8.9KB，−16%），并且不再默认 `task_show` 整份简报；`task-loop` 保持 7.2KB 不变。只有真的遇到 `TEST_CMD` 边界、红转绿、flaky、改弱审计或关闭归档时，才展开对应子文档。

同一套验收规则不再各写一份。`skills/reference/acceptance.md` 成为机器判据的唯一来源（`TEST_CMD`、闸门、verdict、红转绿、改弱、flaky、HOLD），`admin-delivery.md` 收关闭方式 / 到期 / 外部验证 / 归档证据，`worker-derived.md` 收衍生任务与修不掉的 High/Critical。顺带把 `⚠ 任务定义派发后被改动` 补进 HOLD 列表——此前 `task-admin` / `task-loop` 的散文副本漏了它，正是「同一规则多份副本会漂移」的实例。

`selftest` 新增三组文档结构断言：主文件体积上限、子文档按需引用、完整 HOLD 列表只允许出现在 `acceptance.md`。

### Changed

- **`task-admin` 17.5KB → 10.6KB**：状态机、录入、挑任务、答复路由等热路径保留；交付判据、三种关闭方式、到期预告、外部验证、归档证据移到 `skills/reference/acceptance.md` 与 `skills/reference/admin-delivery.md`，主文件只留一行指针。门禁改成「与 worker Step 4 相同」，不再维护第二份步骤清单。
- **`task-worker` 10.6KB → 8.9KB**：`TEST_CMD` 的完整边界、红转绿失败 id 归属、改弱审计、衍生任务安全例外分别移到 `acceptance.md` / `worker-derived.md`；主文件保留正常交付必须知道的格式、禁令和报告模板。Step 1 不再默认 `task_show`，验收标准以派发时冻结的 prompt 为准，只有需要依赖 / 衍生来源 / 待决策 / 断点时才读整份简报。
- **`task-loop` 7.2KB**：只把验收闸门与 HOLD 判据改成指向 `acceptance.md`，主干 action 与体积上限不变。
- **共享判据集中**：`TEST_CMD` 规则从 3 处副本收敛为 `acceptance.md` §1 + 主文件一句格式摘要；高风险领域清单只留在 `task-worker`；完整 HOLD 列表只留在 `acceptance.md`，`task-admin` / `task-loop` / `loop-watchdog` 只引用。
- **文档**：两个 README 的 skill 拆分说明同步新子文档；`selftest` 的 `testSkillDocs` 覆盖主文件体积上限、子文档非空、引用关系、打包清单与 README 入口。

## 1.2.8 — 2026-12-08

市场卡片终于有动图了。

`docs/screenshots/dashboard.gif`：60 秒、800×450、12.5 fps、7.6 MB，分镜是标题 → 面板总览 → 运行中 → 待验证 → 流程示意 → 安装与仓库地址。**它是「真实截图 + 运镜 + 字幕」的合成动画，不是屏幕录制**——每帧的面板内容都取自仓库里的真实截图，没有重绘、没有假数据；生成脚本是 `scripts/dashboard_gif.py`，换了截图重跑即可。

面板顶部补了常驻的「反馈」入口。此前只有页脚的链接，要滚到底才看得到；现在标题右侧就有，直接指向 issue 模板选择页。

顺带给市场素材加了回归测试：`screenshots.json` 里每条路径必须存在且是图片、数量 1–8、GIF ≤ 8 MB。改素材时留下一张死链，或者塞进一个几十兆的 GIF，`selftest` 会直接红。

### Added

- **60 秒面板演示 GIF**（`docs/screenshots/dashboard.gif`）：800×450 / 12.5 fps / 7.6 MB，分镜为标题 → 面板总览 → 运行中 → 待验证 → 流程示意 → 安装与仓库地址。**是「真实截图 + 运镜 + 字幕」的合成动画，不是屏幕录制**——每帧面板内容取自 `docs/screenshots/` 下 4 张真实 PNG，没有重绘也没有假数据；生成脚本 `scripts/dashboard_gif.py`（`--seconds` 可出短预览），换截图后重跑即可。中英 README 已嵌入，`docs/screenshots/README.md` 与 `docs/demo.md` 写清了这一点，避免被当成录屏。
- **市场素材回归测试**：`selftest` 新增 `testMarketAssets`——`screenshots.json` 里的每个路径都必须存在且是图片、数量 1–8、GIF ≤8 MB。防止改素材时留下死链，或把几十兆的 GIF 塞进市场页。
- **面板顶部加了反馈入口**：此前只有面板页脚的「反馈 / Report an issue」链接，要滚到底才看得到；现在标题右侧常驻一个「反馈」，直接指向 issue 模板选择页（`issues/new/choose`）。页脚那个保留。

## 1.2.7 — 2026-12-08

只有一件事：把调度员的手册**从 8.2KB 压到 7.2KB**。

没有功能变更，也没删任何一条规则。改的是「什么时候读」——每次 tick 都会加载的主文件只留在正常一轮里真正会用到的那些（`dispatch` / `waiting` / `idle` / `stop`、`auto_accept` / `await_user` / `ask_user` / `review`）；7 个冷路径 action（`stale` / `halted` / `not_running` / `decision` / `retry_or_stop` / `halt` / `fix_test_cmd`）移到 `reference/loop-recovery.md` 新增的「§6 异常 action 速查」，主文件只留一行指针。

起因是主文件已经顶到 8192 字节的上限——只剩 12 字节，下次加一句话测试就会红。顺带把两个 action 表格改成紧凑列表、删掉与 `reference/` 重复的解释。

一句话：**用「冷路径多读一份文档」换「正常一轮少占 1KB 上下文」。**

### Changed

- **`task-loop` 主文件瘦身 8.2KB → 7.2KB**：两个 action 表格改成紧凑列表、删掉与 `reference/` 重复的解释；7 个冷路径 action（`stale` / `halted` / `not_running` / `decision` / `retry_or_stop` / `halt` / `fix_test_cmd`）移到 `skills/reference/loop-recovery.md` 新增的「§6 异常 action 速查」，主文件只留热路径（`dispatch` / `waiting` / `idle` / `stop` 与 `auto_accept` / `await_user` / `ask_user` / `review`）加一行指针。规则一条没删，只是把不常命中的部分改成按需加载。

## 1.2.6 — 2026-12-07

两条外部反馈都落在同一个地方：**机器给出的结论，不能比它能证明的更多。**

flaky 测试以前会被当成新失败，一个跟任务无关的抖动就能把做对了的任务卡住——现在重跑归类，抖动的标 `FLAKY`、不计失败次数；但它的交付运行确实红过，所以照样 hold、到期不默认通过。**不记你的失败次数，也不替你放行。**

写盘以前是直接覆盖，进程中途崩溃会留下半截 `backlog.md`。现在同目录临时文件 + `rename`，目标文件只可能是旧内容或完整新内容；CLI 与插件共用同一份实现。

### Fixed

- **插件写盘改原子，CLI 复用同一实现**：`store.saveBacklog` → `lib/util.js` 的 `writeText` 之前是 `mkdir` + 直接 `writeFile` 覆盖，进程中途崩溃会在 `backlog.md` 留下半截文件（任务池损坏）。现在 `writeText` 改成「同目录临时文件 + `rename`」：目标文件只可能是旧内容或完整新内容；`writeFile` / `rename` 抛错时先删临时文件再向上抛，原文件保持原内容；临时名带 pid / 时间戳 / 随机串（并发写同一目标不互相覆盖），不落在 `/tmp`，失败后无 `.tmp-*` 残留。`bin/dsh-task` 删掉自带的 `writeAtomic` 与只为换写盘而存在的 `CliStore`，改为复用 `TaskStore` → `writeText`（两份实现漂移正是这条反馈的来源）；签名、`mkdir -p`、UTF-8、返回 `undefined` 不变，`appendText` 的追加以不改。`selftest.mjs` 新增用例：成功内容完整且无残留、模拟 `writeFile` 抛错（目录只读）时原文件不变且清理干净、`rename` 失败清理、连续 100 次与并发 20 次写不泄漏、CLI 不再出现 `writeFile` / `writeAtomic`。
- **flaky 测试不再算任务失败**：基线比对只跑一次时，不稳定测试（在开工提交上恰好通过、交付后恰好失败）会被判 `FAIL_NEW` 并计一次 `自动失败×N`，两次转「阻塞」—— 一个跟任务无关的抖动就能卡住做对了的任务。现在判出新失败后，交付命令与基线命令各重跑 `flakyProbe` 次（新增配置，默认 2，`0` 关闭；基线在同一个 worktree 内重跑、不重建，重跑带 `PYTHONDONTWRITEBYTECODE=1` 等环境变量、不写工作区），逐用例归类：交付侧不是每次都红、或基线侧出现过红 → `FLAKY`（`failures` 为空、用例名进 `flaky`；部分抖动时 `FAIL_NEW` 只留稳定用例），`FLAKY` **不计自动失败、不涨 `noprog`**；但交付运行本身是红的，所以进「待验证」时标 `⚠ flaky 测试` hold —— `HOLD_RE` 认它，**到期不会默认通过**，必须人工确认后 `task_confirm`（`task_accept` 返回 `hold=true` 与 `flaky`，文本点明不默认通过）；两边都稳定仍按 `FAIL_NEW`。重跑本身超时 → `FAIL_TIMEOUT`，重跑失败却解析不出用例 → `FAIL_UNPARSED`，都不会无限重试。两个 README 的配置表与验收说明、`skills/task-admin.md`、`skills/task-loop.md`、`skills/reference/loop-watchdog.md`、`task_accept` 描述同步。

## 1.2.5 — 2026-12-05

这一版把「上下文」当一等公民：心跳不再需要整篇加载 skill（`--tick-check` 一行判定）、`task-loop` 主文件砍到一半（恢复 / 看门狗 / 通知模板按需展开）、压缩后系统提示与 `task_status` 都能把现场拉回来。顺手修了一个潜伏很久的数据损坏 —— 备注里的反斜杠每写回一轮就翻一倍，十几轮把 `backlog.md` 撑成 134MB 单行，`task_loop stop` 直接报 `Invalid string length`。

### Added

- **上下文丢失 / 刚压缩后的低成本再定向**：系统提示里的 task-suite 段每轮重发，新增一行「上下文丢失或压缩后先 `task_status`」；`task_status` 在自动循环运行中额外输出「恢复锚点」——当前任务 / phase / nonce / 已交付数，并以「按文件恢复，继续 tick」指明以 `auto/current.json`、`session.json`、`run.log` 为唯一依据，不凭压缩前的记忆重述。纯提示与只读输出，不改状态机。
- **`dsh-task --tick-check`：定时心跳的一行判定**：只读检查任务池，输出 `NOOP` 或 `ACT:<原因列表>`（worker 已交付待验收 / 已请求停机或该停机 / inbox 有未合并 / 待验证到期 / 看门狗告警 / worker 硬超时 / 有待派发任务 / 循环未运行），找不到 `.dsh/tasks` 时也输出 `NOOP`，退出码恒为 0。定时提醒的 prompt 可以改成「运行 `dsh-task --tick-check`；`NOOP` 只回一个点，否则加载 skill `task-loop` 继续」，让绝大多数心跳只花几十个 token。纯读、不写任何状态，不依赖插件进程（bin 可独立跑，`-C` 可指定项目目录）。
- **backlog 写盘保护**：`saveBacklog`（含 `bin/dsh-task` 的原子写）落盘前先审计渲染结果 —— 单格 > 64KB、单文件 > 2MB、单次写回涨幅 > 10 倍（旧文件 ≥ 16KB 才判断，避免批量录入误报）直接拒绝，错误信息点出任务 ID / 列名 / 字符数与旧→新体积（`BACKLOG_CELL_TOO_LARGE` / `BACKLOG_TOO_LARGE` / `BACKLOG_GROWING`）；写出去再回读比对，字段对不上按 `BACKLOG_ESCAPE_DRIFT` / `BACKLOG_NOT_CANONICAL` 拒绝。任何一项不过 `backlog.md` 原样不动，不再静默写盘；阈值与检查函数放在 `lib/markdown.js`（`BACKLOG_LIMITS` / `auditBacklogText`）便于单测。`readBacklog` 带上 `bytes` / `oversized`，`task_status` 在文件已超 2MB 时给出体积告警。

### Changed

- **`task-loop` skill 拆成主干 + 按需子文档**：主文件从约 17.6KB 降到 8KB 以内，只留调度主干（启动 / tick 派发 / `task_accept` 验收回路 / halt / stop / 停机条件）；断点恢复与重派、硬超时与看门狗（含待验证超时细则）、系统通知与心跳提醒模板分别移到 `skills/reference/loop-recovery.md`、`loop-watchdog.md`、`loop-notify.md`，主文件按「需要时读」链接，命中对应分支才展开。`package.json` 的 `files[]` 与两个 README 同步覆盖新文件；`selftest.mjs` 增加文档结构检查（主文件体积与主干关键词、子文档存在且被引用、打包清单与 README 覆盖）。

### Fixed

- **表格单元格转义幂等（T-025 的 134MB 单行）**：备注里带 `\|` 或连续反斜杠时，旧版 `splitRow` 只反解 `\|`、不反解 `\\`，`cell()` 每写回一轮就把反斜杠翻一倍，十几轮把 `.dsh/tasks/backlog.md` 撑成 134MB 单行（`2^27` 量级），`task_loop action=stop` 直接报 `Invalid string length`。现在 `cell()` 与 `splitRow()` 严格互逆（`\\` ↔ `\`、`\|` ↔ `|`，其他反斜杠原样保留），并加回归用例：把含反斜杠与竖线的备注（`grep …\|…`、3~5 个连续反斜杠、结尾反斜杠）连续写回 5 次，断言 `backlog.md` 字节数与备注一字不差；写盘保护再兜一层，转义一旦不对称会被回读比对拦住而不是悄悄写坏。同一用例覆盖已膨胀的 backlog 下 `task_status` / `task_loop stop` 不抛异常。
- **`test at 文件:行`（无列号）也能归因**：先红后绿解析 node --test 风格输出时要求 `文件:行:列`，只给行号的 runner 拿不到上下文文件，失败退回裸用例名规则 —— 本次改了两个以上测试文件就判「格式对不上」转待决策。现在列号可选（`test at tests/x.test.mjs:12` 与 `:12:5` 都认；路径非贪婪切分，`a.test.mjs:12:5` 不会被吃成 `a.test.mjs:12`）。`selftest.mjs` 里 1c 的过时注释同步改成实际路径（新 runner 会被 overlay，`FAIL_UNPARSED` 来自 import 错误），断言收紧到「导入 / 收集」。
- **`TEST_CMD` 的 `cd` 越出工作区判「不可验证」，不再占先红后绿那唯一一次机会**：monorepo 里用绝对路径 `cd` 很常见，基线重跑没法在开工提交的临时工作区里执行，之前判 `RED_GREEN_AMBIGUOUS` —— 既计一次 `自动失败×N` 与无进展，又消耗「只给一次人工判定」的额度，而这属于工具限制、不是 worker 能修的格式问题。现在判 `UNVERIFIABLE`（不可验证）：交付运行通过时进「待验证」并标 `⚠ 机器无法核对`（不默认通过、不自动验收）；交付运行本身有失败时转「待决策」让人判断是不是既有失败。两种情况都**不计自动失败、不写「先红后绿待决策」**，真正的歧义仍然保有那一次机会。`task-admin` / `task-worker` / `task_accept` 描述同步。

## 1.2.4 — 2026-12-04

把「先红后绿」验收从纸面做成真的能挡：交付后新增/改过的测试必须叠到开工提交上重跑并失败，测试天然会过、基线没跑到新测试、把验收标准改窄、把记录降级都挡在使用者踩坑之前。另加看门狗宽限期可配置、派发前脏文件检查、交付审计证据（开工提交 / 定义指纹 / 测试结论）。

### Added

- **派发时记录定义指纹**：`task_loop tick` / `task_pick` / `task_loop resume` 在返回里带 `definition_hash`，`run.log` 的 `DISPATCH` 行也记 `def=<指纹>`；`task-loop` skill 明确要求验收时把它作为 `task_accept` 的 `definition_hash` 传回，自动验收不用再从别处找指纹。
- **交付审计证据**：机器验收通过后，把开工提交、任务定义指纹、测试结论与测试输出最后 15 行写进 `run.log`（`EVIDENCE` / `EVIDENCE-TAIL` 行，保持「时间 | 文本」单行格式，面板照常解析）并落盘 `auto/evidence/T-0NN.json`；`task_confirm`（含自动验收、超时默认通过、`dsh-task --pass`）归档时把这四项写进 `dev-progress.md` 的归档记录，`task_show timeline=true` 在交付后与归档后都能看到测试输出尾部。证据在重新派发 / 打回 / 归档后清理，不会串到下一轮；文件快照模式的开工提交记为「—（文件快照模式）」。
- **看门狗 nudge→建议停止的宽限可配置**：新增 `watchdogNudgeGraceMin`（默认 40 分钟，替代写死的 40）。`IDLE` 时输出停摆超过 `watchdogIdleMin + watchdogNudgeGraceMin` 就给出「建议停止」与停机步骤，未到仍只建议 nudge；写 0 / 非数字回落默认 40。
- **派发前脏文件检查**：`task_loop tick` 在 git 工作区有未提交改动时会在返回文本里提醒 —— 这些改动在 worker 开工前就存在，容易被当成本任务的改动、或让测试基线失真。新增 `requireCleanTree`（默认 `false`）：设为 `true` 时不再派发，而是把待派发的任务挂「待决策」并返回 `action=decision`，同一状况只挂一条；清理工作区并答复后 tick 会自动重新派发。文件快照模式按开工快照比对，不做该检查。

### Fixed

- **未说明的测试改弱不再单独挂决策单**：之前「改弱审计有告警 + 报告 `TEST_CHANGES` 没说清」会压一条 warning 再挂一条「测试改动需确认」决策，先红后绿歧义又挂一条 —— 同一件事停在待决策、要人答两次。现在未说明的改弱直接进 `problems` 记验收失败（退回待开始，worker 补说明后重交即可），与歧义等其它失败合并成同一条；`TEST_CHANGES` 逐条说明过的改弱仍只打「⚠ 测试有改动」标记、不默认通过。
- **歧义路径的计数、状态与文档对齐**：先红后绿判 `RED_GREEN_AMBIGUOUS` 时，备注记「自动失败×N」但 `noprogDelta=0`，`task_loop` 的无进展计数与看门狗看不到这次停摆；第二次歧义转「阻塞」也与 `task-admin` 写的「按 `FAIL_NOT_RED` 处理」对不上。现在首次歧义同时计一次无进展，第二次不再转「待决策」而是按 `FAIL_NOT_RED` 记失败（与其它失败同一计数：累计两次转「阻塞」并登记人工阻塞），`task-admin` / `task-worker` / `task_accept` 描述与实现三处口径一致。
- **先红后绿 overlay 不再认参数位上的 shebang 脚本**：之前 `TEST_CMD` 里当参数传的文件只要带 shebang / 可执行位就会被当 runner 盖进基线 —— 源码里带 `#!` 的修复被一起盖进去，基线带着修复跑，真回归被判成「基线就绿」（假 `FAIL_NOT_RED`）。现在只认解释器后第一支脚本（`bash run.sh …` 的 `run.sh`），参数位一律不 overlay。
- **把 `current.json` 降级成旧版形状不再能关掉红转绿门禁**：重启后删掉 `def_v` / `definition` / `definition_hash`、再删备注里的 `验收方式：红转绿`，之前 `definitionDrift` 会按「旧版记录没有指纹」返回 null 静默放过，门禁随备注一起消失。现在 `CLAIM` / `DISPATCH` 行都记同一任务的 `def` 指纹（`CLAIM` 另记 `nonce` / `def_v` / `redgreen`）；缺失指纹的 `current.json` 只要能对上派发记录（连 `nonce` 一起改也不算），就判「记录被降级 = 篡改」，`task_accept` / `halt` / `resume` / `requeue` / P0 插队全部挂「待决策」、不自动验收。没有派发记录的真正旧版 current 仍按兼容口径不做比对，不会误报。连 `run.log` 一起伪造仍属超出本地信任边界的攻击，不在门禁保证范围内。
- **自动验收不再被指纹门禁白拒一次**：`task_accept` 没收到 `definition_hash` 时，按插件进程内派发时冻结的副本兜底（worker 只能改文件，改不到内存），仍不从 `current.json` 取；进程重启后没有副本才拒绝验收并提示重新派发。定义被改窄 / `current.json` 被伪造仍按原来的口径挂「待决策」。
- `tailLines` 先去掉结尾空行再取最后 N 行：命令输出几乎都以换行结尾，之前「最后 15 行」实际只有 14 行（测试输出尾部、基线输出都受影响）。
- `IDLE` 已超过宽限期时，`WATCHDOG` 行与 `task_status` 返回的建议由「建议 nudge，仍无输出则建议停止」改为「建议停止」，与同一段文本里的停机步骤一致。
- `dirtyPaths` 改用原始 `git status --porcelain` 输出解析：整段 trim 会吃掉首行状态码前的空格，把 ` M .gitignore` 读成 `gitignore`（开工脏文件清单、验收遗留文件检查与本次派发提醒都会显示错的路径）。

## 1.2.3 — 2026-12-04

回应 dev.to 读者反馈：验收标准派发后被改窄、证据在本仓库之外、卡住的 worker 吃掉夜间预算。

### 升级

```sh
dsh plugin --profile desktop add dsh-task-suite
```

升级后完整重启一次 DSH。升级前已派发、尚未验收的任务按 v1 指纹兼容比对，不会被误判为篡改。

### Added

- **任务定义冻结**：认领任务时冻结标题、优先级、验收标准、「验收方式：自动」标记与外部验证内容的 sha256 指纹，分别存一份在插件进程内存（worker 写不到）和 `current.json`（带 `def_v: 2`，供重启后恢复），也支持调度员通过 `task_accept` 的 `definition_hash` 参数加强校验。`task_accept`（含非 DONE 与任务行被删除）以及 `halt` / `resume` / `requeue` / P0 插队都会核对：被改动时自动把派发时的定义恢复回 backlog、不自动验收、不默认通过、挂「待决策」，`run.log` 记 `DEFINITION_DRIFT` 完整对比；任务行被删除时按冻结定义重建并挂「待决策」。只比对本任务的定义，不哈希整份 backlog；文件快照模式同样覆盖。
- **外部验证（证据在本仓库之外）**：`task_add` 新增 `externalCheck`（inbox 用 `external_check`），写入备注「外部验证：…」并自动标「默认通过：否」；同名重复录入时也会补写，不会被「并入已有条目」静默吞掉。核对完可回「外部验证已核对 / 恢复默认通过」撤掉该标记（记录保留）。批量 `dsh-task --pass` 统一按 `verifyState().hold` 判定，不再维护第二份正则。这类任务不会自动验收、不会到期默认通过，交付后备注带 `⚠ 外部验证：…`（面板显示为 hold 原因），「怎么验」里写明发布 / 升级后要核对的命令或 URL。任务定义指纹同时冻结外部验证内容，worker 删掉它会被发现。`task_verify` / `task_add` 的描述明确说明：基线比对只覆盖本仓库的开工提交，共享 staging、另一个仓库、已部署服务不会回滚，比对结论不可信。
- **硬超时与看门狗自动停可配置**：新增 `taskStaleMinutes`（默认 180 分钟，替代写死的 3 小时；写 0 会回落默认值）与 `watchdogAutoStopMin`（默认 0 = 只建议）；设为正值后，`IDLE`/`SPIN` 从首次命中起卡满该时长，看门狗与 `task_status` 的返回会明确写「该自动停」并给出停机 / 结案步骤（DSH 插件不能自己 interrupt subagent，由心跳会话执行）。

### Fixed

- 任务定义指纹升到 v2（带外部验证字段）：升级前留下的 `current.json` 按 v1 公式兼容比对，不会在升级后被误判成「被篡改」。
- 重交付 / 打回重做时 `⚠ <键>：…` 标记按键去重，备注不再随重试次数线性膨胀。
- 看门狗的「卡住时长」在判定回到 OK 后仍保留，抖动型 worker 也能攒满 `watchdogAutoStopMin`。
- 交付备注里的机器验收结果由 `验收：PASS` 改写为 `机器验收：PASS`，所有读取点统一改用 `acceptanceClause`（只认以「验收：」开头的子句）；录入时把验收标准里的分号归一化为逗号，避免多段标准只冻结第一段。
- 修复 Markdown 表格 `splitRow` 与 `cell` 转义不对称：反斜杠在连续保存后不再翻倍。

## 1.2.2 — 2026-12-03

对照 claude-task 0.3.13 之后的 review 修复（d1b110d）与 0.3.10 / 0.3.12 的功能逐项补齐，并修了几处答复与验收的偏差。

### 升级

```sh
dsh plugin --profile desktop add dsh-task-suite
```

升级后完整重启一次 DSH 让面板刷新。行为变化：只新增测试用例的任务现在会正常走到期默认通过；判断不了的答复不再自动打回，只写进备注、保留待验证。

### Fixed

- **中文「通过」被当成打回**：答复判定用的 `\b` 只认 ASCII，`task_answer` / inbox 收到「通过」「确认」「可以」时会把待验证任务打回。现在三条答复入口（`task_answer`、inbox 合并、`dsh-task -d`）共用 `lib/decide.js` 的同一套路由。
- **`dsh-task -d` 对待验证 / 已归档任务无效**：之前只记备注；现在待验证按通过 / 别默认通过 / 打回处理，已归档任务收到打回会重开（与 1.1.2 文档一致）。
- **过期的批量「通过」不再写进备注**；进行中的任务收到 inbox 打回只记备注，不会被清掉 current。
- **「⚠ 测试有改动」判得太宽**：之前只要改过任何测试文件（包括只新增用例）就不默认通过；现在只在测试改弱审计有告警时才打标。告警是否「有说明」改为逐条核对报告 `TEST_CHANGES` 是否提到对应文件（原逻辑只认「仅新增」，正好反了）。
- **依赖改动不算高风险**：`package.json`（dependencies / devDependencies / peerDependencies / optionalDependencies / overrides / resolutions）与 `pyproject.toml`（`[project] dependencies`、optional-dependencies、poetry 依赖段）的依赖变化，以及各类 lock 文件，现在都命中高风险；只改 npm script 不算。

### Changed

- **安全例外须附审查原文**：`DERIVED` 新增 `审查原文` 字段；`级别` 为安全 High/Critical、来源是审查编号、原文写明该级别且属安全类，三条全对上才按父任务优先级入队，否则按 P3 录并在 `derivedNotes` 里说明原因。
- **遗留未修的 High / Critical**（安全与一般正确性都算）：不自动验收、不默认通过，备注加 `默认通过：否；⚠ 遗留未修 High/Critical：…`，面板 hold 原因同步显示。
- **基线修复任务**不受衍生层级 / 数量上限约束；查重命中时复用已有 ID，并写进被阻塞任务的依赖列。
- **自动循环在跑时**，`dsh-task -d` / `--pass` 改投 inbox，由调度员下次 tick 合并，不再与调度员并发写 backlog；session 超出时长预算或 3 小时无流水且无进行中任务时视为已停，照常直接写。
- **批量 `dsh-task --pass`**（不写 ID）跳过标了 `默认通过：否` / `⚠ 遗留未修 High/Critical` 的任务，需显式写 ID 才关。
- **答复判定收紧**：「别默认通过」先于通过类判断；「通过」后面只允许附和语与标点，带转折 / 提问 / 修改意图的不算通过；「没有问题」不再被「有问题」误判为打回；判断不了的答复只写备注、保留待验证，不再一律打回。

### Added

- **后续迹象排序**（`lib/signals.js`，对齐 verify_signals.sh）：纯 git 判定待验证任务之后是否被别的任务改过同批非热点文件、是否有依赖 / 衍生任务已交付、改动是否用户可见；到期预告、`task_status`、面板待验证卡片都按「无迹象且用户可见 → 无迹象 → 未检查 → ✓」排，并写 `后续迹象：` 子句。只影响先看哪条。
- **到期预告通知**：预告时发一条 `待验证到期` 通知（`TASK_NOTIFY` 打开时），先看的列在前。
- **单任务时间线**：`task_show task_id=T-0NN timeline=true`（已归档任务直接查）按时间列出 run.log 事件、相关提交（记账提交单独标出）、失败留存 ref、待决策 / 人工阻塞 / 未合并答复、归档与重开、父任务与衍生任务；未知 ID 提示现有 ID 范围。
- `task-loop` skill：worker 因 API 错误 / 连接重置等中断时先核对现场、用同一 nonce 续做（最多 2 次），再按失败处理。

## 1.2.1 — 2026-11-30

反馈入口补齐：用户不用再翻仓库才能提问题。

### Added

- **README 的 `## Feedback` / `## 反馈`**：安装命令下面直接给出 Issues（bug / 功能）与 Discussions 入口，并说明安全报告走私密通道。
- **面板页脚**：右下角仪表盘底部新增「反馈 / Report an issue」链接（`client.js`）。
- **`dsh-task --help`**：末尾补上 Issues 与安全报告地址。
- **`SECURITY.md`**：写明支持版本、私密报告方式与范围（验收门禁绕过、路径逃逸、跨工作区数据泄漏在范围内）。

### Changed

- Issue 模板的 `config.yml` 继续把用法问题引导到 Discussions；开启 Discussions 后该链接即可用。

## 1.2.0 — 2026-11-26

发布工程化版本：把「能发」和「发对了」变成 CI 可验证的流程，并让仓库对英文用户可读。

### Added

- **双语 README**：`README.md` 为英文（npm / GitHub 默认展示），`README.zh-CN.md` 为中文原版，两边顶部互相链接；npm 包同时带上两份。
- **版本一致性检查** `scripts/check-version.mjs`：校验 `package.json`、`CHANGELOG.md` 最新条目、两份 README 的 Release 链接、`files[]` 是否含中文 README，以及 CI 上的 `v*` tag 是否与版本号一致。
- **GitHub Actions** `.github/workflows/version-check.yml`：push / PR / tag 时跑插件自测、面板自测、CLI 自测、版本一致性与 `npm pack --dry-run`。
- **Issue 模板**：`bug_report.yml`、`feature_request.yml`、`config.yml`（引导使用问题去 Discussions）。
- **发布脚本** `scripts/release.sh`：幂等地完成 push → npm publish → tag → GitHub Release，已完成的步骤自动跳过，支持 `--dry-run`。
- `npm run test:all`：一次跑完插件、面板、CLI 三套自测与版本检查。

### Changed

- 默认 README 语言从中文改为英文；中文内容完整保留在 `README.zh-CN.md`，不再是「只有中文」的单语仓库。
- `package.json` 的 `files[]` 增加 `README.zh-CN.md`。

### 升级

```sh
dsh plugin --profile desktop add dsh-task-suite
```

行为与 1.1.2 一致，本版本没有运行时变更；升级后可完整重启一次 DSH 让面板刷新。

## 1.1.2 — 2026-11-25

验收语义对齐 claude-task 0.3.12 / 0.3.13，并补齐市场投稿所需的清单与素材：

- **超时默认通过**：任务进入待验证时写入 `**待验证超时：** N 天`（backlog 未声明时默认 7 天，`0` 关闭），同时写 `待验证起` 与 `怎么验`（≤3 步，优先命令或 URL）。到期前 1 天发一次 `超时预告` 通知；满 24 小时仍无人打回、且交付提交仍在分支上未被回退，则归档为「已完成」并在 `run.log` 记 `TIMEOUT_PASS`。命中高风险改动、改动测试、或备注写了 `默认通过：否` 的任务永不默认通过；存量任务首次检查时从其提交推断起始日期（`· 存量`）。循环在合并 inbox 后与空闲心跳时检查，`/task:next` 在无循环运行时也会检查。
- **自动验收**：循环的机器验收全部通过（`PASS`、无测试改弱告警、无高风险路径、无新增待决策、无 ASSUMPTIONS）时，满足规则 a（只改测试）或规则 b（P2/P3 且录入时标了 `验收方式：自动`、验收标准来自需求方）的任务直接归档为「已完成」，`run.log` 记 `DONE→已完成（自动验收）`；简报仍会发出，只是不弹通知。手动单步（`/task:next`）永不做自动验收。
- **衍生的 P3 只录不做**：worker 报告里的 `DERIVED` 任务默认记为 P3「AI 衍生 P3，只录不做」，循环不派发；人工把任务移到 P0–P2 表后才照常派发。唯一例外是 reviewer 判定的安全 High / Critical 问题（来源为 reviewer finding ID），此时按其父任务优先级排队；基线变红后的修复任务同样只录不做，改由待决策通知人工提高优先级。
- **重开**：打回已归档任务（`dsh-task -d T-0NN "打回：…"`）会按 `dev-progress.md` 里的记录重建任务行并重新排队，`dev-progress.md` 记录末尾追加 `**重开：**`，`run.log` 记 `REJECT | 重开`。关闭方式（需求方确认 / 自动验收 / 超时默认通过）会随归档记录保留。
- **`bin/dsh-task` CLI**：新增终端命令（对齐 claude-task 的 `qtask`），支持 `--status` 查看任务池概览、`-d/--decision` 批量答复待决策、`--pass [ID…] [--except ID…]` 确认待验证、`--selftest` 在临时目录自检；直接读写项目下的 `.dsh/tasks/`（临时文件 + rename 原子写，写后回读校验），不经过 inbox。
- **市场卡片素材**：新增 `screenshots.json`（3 张面板截图）与 `assets/icon-512.png`，README 增加 npm / License / DSH plugin / awesome-dsh-plugin 徽章与介绍页链接；`files` 白名单补上 `client.js`、`bin/*`、`assets/*.png` 与 `LICENSE`，`npm pack` 的 tarball 因此包含 `LICENSE`、`bin/dsh-task`、`cordis.patch.yml`。
- **`dshWorkshop` 清单**：`package.json` 顶层新增 `dshWorkshop`（`omdsh-workshop-package/v1`），声明 profile bundle 的安装/生命周期语义、权限、兼容版本与 `task_status` 能力，满足 OMDSH Hub v2 投稿 preflight 的逐值比对。
