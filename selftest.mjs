import { mkdtemp, writeFile, mkdir, readFile, readdir, rm, chmod, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert'
import { access } from 'node:fs/promises'
import { runProcess, gitText, shellQuote, cell, splitRow, writeText, readTailLines, mapLimit, withLock, tryLock } from './lib/util.js'
import { STATUS, renderBacklog, parseBacklog, auditBacklogText } from './lib/markdown.js'
import { TaskStore, normalizeConfig } from './lib/store.js'
import { PROMPT_SECTION } from './index.js'
import { addTasks, nextTask, claimTask, readyTasks, planBatches, benefitCounts, benefitTargets, danglingBenefits, buildStatusReport, confirmTask, staleMs, buildWorkerPrompt } from './lib/tasks.js'
import { acceptReport } from './lib/accept.js'
import { verifyTests, checkTestWeakening, parseFailures } from './lib/verify.js'
import { mergeInbox, startLoop, loopTick, stopLoop, haltLoop, resumeHalted, requeueHalted, inspectWatchdog, checkWatchdog, watchdogThresholds, watchdogAdvisory, timeoutSummary, loopSummary } from './lib/loop.js'
import { tickCheck } from './lib/tickcheck.js'
import { heartbeatDecision, isTaskHeartbeat, registerHeartbeatGate, HEARTBEAT_MARKER, recordHeartbeat, heartbeatStats } from './lib/heartbeat.js'
import { currentWork } from './lib/tasks.js'
import { checkVerifyTimeout, describeVerifyRows, verifyQueue, stampVerifyEntry, normalizeVerifySteps, timeoutDaysOf, verifyState, HOLD_MARKERS } from './lib/verifyflow.js'
import { createTools } from './lib/tools.js'
import { definitionHash, definitionHashV1, definitionHashV2, taskDefinition, acceptanceClause, _clearFrozenDefinitions, definitionDrift, restoreDefinition, frozenRedGreen, redGreenMode, claimRecordedDefinitionHash } from './lib/tasks.js'
import { isPassAnswer, isRejectAnswer, routeDecision } from './lib/decide.js'
import { riskyPaths, gitPairReader, npmDepsChanged, pyprojectDepsChanged, predictRisky, declaredPaths, acceptanceLiterals, missingLiterals, probedLookupLines } from './lib/verify.js'
import { weakeningExplained } from './lib/accept.js'
import { armDispatchLease, clearDispatchLease, dispatchLeaseReason, noteSubagentStarted, LEASE_RETRY_MS, _resetDispatchLeases } from './lib/dispatchlock.js'
import { buildSignalContext, verifySignals } from './lib/signals.js'
import { notifyTask, composeNotifyMessage, notifySettings } from './lib/notify.js'

async function store_init(dir) {
  const s = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  return s.init()
}

async function pathExists(p) { try { await access(p); return true } catch { return false } }

const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)

function reportBlock(fields) {
  const lines = ['=== TASK-AUTO REPORT ===']
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      lines.push(`${key}:`)
      for (const item of value) lines.push(`- ${item}`)
      continue
    }
    lines.push(`${key}: ${value}`)
  }
  lines.push('=== END REPORT ===')
  return lines.join('\n')
}

async function sh(cwd, line) {
  return runProcess('bash', ['-c', line], { cwd, timeoutMs: 60000 })
}

async function commit(cwd, msg) {
  await sh(cwd, 'git add -A && git -c user.name=t -c user.email=t@t commit -q -m ' + JSON.stringify(msg))
  return (await gitText(cwd, ['rev-parse', 'HEAD'])).trim()
}

async function makePlainDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-plain-'))
  await mkdir(join(dir, 'tests'), { recursive: true })
  await writeFile(join(dir, 'README.md'), 'plain project\n')
  await writeFile(join(dir, 'tests/run.sh'), '#!/bin/bash\necho "2 passed"\nexit 0\n')
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    assert 1\n')
  return dir
}

async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-selftest-'))
  await sh(dir, 'git init -q && git config user.name t && git config user.email t@t && mkdir -p tests && echo "1 passed" > tests/run.sh && printf "#!/bin/bash\\ncat tests/*.log 2>/dev/null; echo \\"1 passed\\"\\nexit 0\\n" > tests/run.sh && chmod +x tests/run.sh && echo hi > README.md')
  await sh(dir, 'git add -A && git commit -q -m init')
  return dir
}

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, error: String(error?.message ?? error) }) }
}

/** T-042 P1：风险预判要影响派发，而不只是验收打标记。 */
async function testRiskPredictionAtDispatch() {
  // 1) 纯函数：命中高风险 / 锁文件 / 清单，普通路径不误报。
  const hit = predictRisky(['auth/login.js', 'package-lock.json', 'lib/accept.js', 'server/telemetry/server.mjs'])
  assert.deepEqual(hit.files.sort(), ['auth/login.js', 'package-lock.json'], `只认命中的：${hit.files}`)
  assert.match(hit.hits.join(' '), /auth/, '要给出命中原因')
  assert.match(hit.hits.join(' '), /依赖锁文件/, '锁文件原因')
  // .js / .mjs 源码不等于高风险：避免把日常改代码全标成高风险（误报会让提示变成噪声）。
  assert.equal(predictRisky(['lib/accept.js', 'server/telemetry/server.mjs', 'docs/readme.md']).files.length, 0, '普通源码不得误报')
  assert.equal(predictRisky([]).files.length, 0, '空输入返回空')
  assert.equal(predictRisky(['package.json']).files.length, 1, '清单文件算线索（依赖段仍由验收侧判）')

  // 2) 声明路径抽取：备注的「涉及文件」子句 + 反引号路径，去重且不吞正常词。
  const decl = declaredPaths({ title: '修复登录', note: '涉及文件：auth/login.js, lib/util.js；补充：`lib/verify.js` 也要动' })
  assert.deepEqual(decl.sort(), ['auth/login.js', 'lib/util.js', 'lib/verify.js'], `声明路径抽取：${decl}`)
  assert.equal(declaredPaths({ title: '改文档', note: '只调文案' }).length, 0, '没有路径线索时不得凭空造')

  // 3) prompt：命中时出现高风险预判段，且要求 GATE 非空。
  const riskyTask = { id: 'T-900', title: '改鉴权', priority: 'P1', module: '验收', note: '涉及文件：auth/login.js；验收：node selftest.mjs' }
  const riskyPrompt = buildWorkerPrompt({ task: riskyTask, cwd: '/tmp/x', startSha: 'abc1234', dirty: [], nonce: 'NONCE1' })
  assert.match(riskyPrompt, /高风险预判/, '命中高风险时必须提示')
  assert.match(riskyPrompt, /GATE 不得为空/, '必须要求 GATE 非空')
  assert.match(riskyPrompt, /auth\/login\.js/, '要点名命中的文件')

  // 4) prompt：普通任务不出现该段（不能给所有任务加噪声）。
  const plainTask = { id: 'T-901', title: '改文案', priority: 'P3', module: '文档', note: '涉及文件：docs/readme.md' }
  const plainPrompt = buildWorkerPrompt({ task: plainTask, cwd: '/tmp/x', startSha: 'abc1234', dirty: [], nonce: 'NONCE2' })
  assert.doesNotMatch(plainPrompt, /高风险预判/, '普通任务不得加噪声')
  assert.match(plainPrompt, /NONCE2/, '口令仍在')
}

/** T-042 P1 验收：真正命中高风险路径且 GATE 为空时，判验收失败（不是只提示）。 */
async function testRiskyGateEmptyFails() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '改鉴权', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  // 提交到高风险路径：auth/ 命中 RISKY_RE。
  await sh(dir, 'mkdir -p auth && echo "x" > auth/login.js')
  const sha = await commit(dir, 'feat(core): T-001 auth')
  const mk = gate => `=== TASK-AUTO REPORT ===
NONCE: ${claim.nonce}
RESULT: DONE
TASK: T-001
START_SHA: ${claim.startSha}
COMMITS: ${sha}
TEST_CMD: bash tests/run.sh
TEST_RESULT: 基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—
TEST_CHANGES: 无
GATE: ${gate}
ACCEPTANCE: bash tests/run.sh（来源：backlog）
ASSUMPTIONS: —
DECISION: —
BLOCKER: —
DERIVED:
BRIEF:
改了鉴权。
=== END REPORT ===`

  // 1) GATE 为空 → 验收失败，任务回待开始，备注写明原因。
  const bad = await acceptReport({ store, reportText: mk('—'), rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(bad.code, 'ACCEPTED')
  assert.ok(bad.problems && bad.problems.some(p => /GATE 为空/.test(p)), `空 GATE 必须判失败：${JSON.stringify(bad.problems)}`)
  assert.notEqual(bad.status, '待验证', '空 GATE 不能进待验证')
  const after = await store.load()
  assert.match(after.backlog.tasks[0].note, /GATE 为空/, '原因要落进备注')

  // 2) 补上 GATE 后重交 → 通过（证明不是把高风险任务一律判死）。
  const claim2 = await claimTask({ store, backlog: after.backlog, task: after.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await sh(dir, 'echo "y" >> auth/login.js')   // 空提交不算改动，必须真改一个文件
  const sha2 = await commit(dir, 'feat(core): T-001 auth followup')
  const good = await acceptReport({
    store,
    reportText: mk('code-reviewer H×0 M×0；已核对兼容性：login.js 只新增可选参数，旧调用不受影响；security-analyst 未涉及').replace(claim.nonce, claim2.nonce).replace(sha, sha2),
    rollback: false,
    config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 },
  })
  assert.equal(good.code, 'ACCEPTED')
  assert.ok(!(good.problems || []).some(p => /GATE 为空/.test(p)), `补了 GATE 就不该再判：${JSON.stringify(good.problems)}`)
  assert.equal(good.status, '待验证', `补 GATE 后应通过：${JSON.stringify(good.problems || good.test)}`)
  await rm(dir, { recursive: true, force: true })
}

/** T-043：验收标准里的字面量必须真的出现在交付里（测试全绿 ≠ 实现符合需求）。 */
async function testAcceptanceLiteralConsistency() {
  // 1) 纯函数：只认显式标记；命令 / 路径 / 纯数字 / 无标记都不介入。
  assert.deepEqual(acceptanceLiterals('错误消息必须是 `cannot divide by zero`'), ['cannot divide by zero'], '反引号字面量')
  assert.deepEqual(acceptanceLiterals('返回 "not found" 状态'), ['not found'], '双引号字面量')
  assert.deepEqual(acceptanceLiterals("必须是 'E_AUTH' 错误码"), ['E_AUTH'], '单引号字面量')
  assert.deepEqual(acceptanceLiterals('node --test tests/calc.test.js 全过'), [], '命令不产生字面量')
  assert.deepEqual(acceptanceLiterals('测试全过'), [], '无标记验收标准不介入')
  assert.deepEqual(acceptanceLiterals('`src/calc.js` 改好'), [], '路径不算字面量')
  assert.deepEqual(acceptanceLiterals('`404` 状态码'), [], '纯数字不算字面量')
  // 2) 缺失判定
  assert.deepEqual(missingLiterals(['cannot divide by zero'], 'throw new Error("divide by zero")'), ['cannot divide by zero'], '缺的要报')
  assert.deepEqual(missingLiterals(['divide by zero'], 'throw new Error("cannot divide by zero")'), [], '包含即满足')
  assert.deepEqual(missingLiterals([], 'anything'), [], '无字面量不报')

  // 3) 端到端：验收标准要求 cannot divide by zero，交付写 divide by zero → 判失败
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '除零消息', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh 全过且抛 `cannot divide by zero`' },
  ])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'calc.js'), 'export const f = () => { throw new Error("divide by zero") }\n')
  const sha = await commit(dir, 'feat(core): T-001 wrong-message')
  const mk = (c, sh, extra = {}) => reportBlock({
    NONCE: c.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: c.startSha, COMMITS: sh,
    TEST_CMD: 'bash tests/run.sh', TEST_RESULT: '2 passed', TEST_CHANGES: '无', GATE: '—',
    ACCEPTANCE: 'bash tests/run.sh 全过且抛 `cannot divide by zero`（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'ok', ...extra,
  })
  const bad = await acceptReport({ store, reportText: mk(claim, sha), config })
  assert.ok((bad.problems || []).some(p => /字面量/.test(p)), `应报字面量缺失：${JSON.stringify(bad.problems)}`)
  assert.notEqual(bad.status, '待验证', '缺失时不能进待验证')

  // 4) 同样验收标准，交付写对了 → 通过（证明不是一律判死）
  data = await store.load()
  const claim2 = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'calc.js'), 'export const f = () => { throw new Error("cannot divide by zero") }\n')
  const sha2 = await commit(dir, 'feat(core): T-001 right-message')
  const good = await acceptReport({ store, reportText: mk(claim2, sha2), config })
  assert.ok(!(good.problems || []).some(p => /字面量/.test(p)), `写对后不该再报：${JSON.stringify(good.problems)}`)
  assert.equal(good.status, '待验证', `写对后应通过：code=${good.code} problems=${JSON.stringify(good.problems)} text=${String(good.text).slice(0, 200)}`)
  await rm(dir, { recursive: true, force: true })
}

/** T-044：原型链键查表提示（只提示不判死，避免误杀 arr[i] 这类正常代码）。 */
async function testProtoLookupWarning() {
  // 1) 纯函数：危险的报、有防护的不报、数组下标不报。
  assert.equal(probedLookupLines('const rate = DISCOUNTS[code]').length, 1, '裸查表要报')
  assert.equal(probedLookupLines('if (!Object.hasOwn(T, k)) continue\nresult *= T[k]').length, 0, 'hasOwn 保护后不报')
  assert.equal(probedLookupLines('sum += items[i]').length, 0, 'i 是下标惯例，不报')
  assert.equal(probedLookupLines('const m = new Map()\nconst v = m[key]').length, 1, 'Map 用方括号是真 bug，要报')

  // 2) 端到端：交付里带这个模式 → 出 warning 但仍进待验证（不是失败）
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const data = await store.load()
  addTasks(data.backlog, [{ title: '折扣表', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'disc.js'), 'const RATE = { A: 0.9 }\nexport function d(sum, code) {\n  const r = RATE[code]\n  return r === undefined ? sum : sum * r\n}\n')
  const sha = await commit(dir, 'feat(core): T-001 discount-table')
  const rep = reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh', TEST_RESULT: '2 passed', TEST_CHANGES: '无', GATE: '—',
    ACCEPTANCE: 'bash tests/run.sh', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'ok',
  })
  const r = await acceptReport({ store, reportText: rep, config })
  assert.ok((r.warnings || []).some(w => /原型链键查表/.test(w)), `应出原型链提示：${JSON.stringify(r.warnings)}`)
  assert.equal(r.status, '待验证', `只提示不拦：${JSON.stringify(r.problems)}`)
  await rm(dir, { recursive: true, force: true })
}

/** T-045：中断恢复时不许把在途任务原地孤立。 */
async function testNoOrphanOnReclaim() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [
    { title: 'A', priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' },
    { title: 'B', priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  const t1 = data.backlog.tasks[0], t2 = data.backlog.tasks[1]
  await claimTask({ store, backlog: data.backlog, task: t1, mode: 'manual', dirtyPaths: [] })

  // 模拟中断后手滑：直接认领第二个 → 必须被拦住，否则第一个永久卡在「进行中」
  await assert.rejects(
    () => claimTask({ store, backlog: data.backlog, task: t2, mode: 'manual', dirtyPaths: [] }),
    /已有任务在「进行中」/,
    '在途任务未处理时应拒绝认领新任务',
  )
  // 认领在锁内重新读盘，状态以磁盘为准，不能用调用方手里的旧对象判断。
  const after = await store.load()
  assert.equal(after.backlog.tasks.find(t => t.id === t1.id).status, '进行中', '第一个任务状态不该被动过')
  assert.equal(after.backlog.tasks.find(t => t.id === t2.id).status, '待开始', '第二个任务不该被认领')

  // 显式声明并行才放行
  const c = await claimTask({ store, backlog: after.backlog, task: after.backlog.tasks.find(t => t.id === t2.id), mode: 'manual', dirtyPaths: [], allowParallel: true })
  assert.ok(c?.nonce, 'allowParallel 应放行')
  assert.equal((await store.load()).backlog.tasks.find(t => t.id === t2.id).status, '进行中')
  await rm(dir, { recursive: true, force: true })
}

/** T-039：重复的 `## P1` 分节不能把第二节的任务吞掉。 */
async function testDuplicatePrioritySections() {
  const doc = `# Backlog

## P1

| ID | 任务 | 模块 | 状态 | 依赖 | 备注 |
|----|------|------|------|------|------|
| T-001 | 任务一 | m | 待开始 | — | — |

## P1

| ID | 任务 | 模块 | 状态 | 依赖 | 备注 |
|----|------|------|------|------|------|
| T-002 | 任务二 | m | 待开始 | — | — |
`
  const parsed = parseBacklog(doc)
  assert.deepEqual(parsed.tasks.map(t => t.id), ['T-001', 'T-002'], '两个分节的任务都要解析出来')
  // 写回后必须合成一份，否则任务会被写两遍、下一轮解析变双份。
  const written = renderBacklog(parsed)
  assert.equal((written.match(/^## P1$/gm) || []).length, 1, '写回后只剩一个 P1 分节')
  assert.deepEqual(parseBacklog(written).tasks.map(t => t.id), ['T-001', 'T-002'], '往返后任务不丢不重')
}

/** T-039：停机摘要要带上 backlog 体积告警。 */
async function testLoopSummarySizeWarning() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'A', priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const loaded = await store.load()
  assert.ok(!/体积/.test(loopSummary({ store, data: loaded })), '正常体积不该出现告警')
  const fake = { ...loaded, backlog: { ...loaded.backlog, bytes: 3 * 1024 * 1024 } }
  assert.ok(/⚠ backlog 体积/.test(loopSummary({ store, data: fake })), '超限时停机摘要必须告警')
  await rm(dir, { recursive: true, force: true })
}

/** P2：有利关系排序——同优先级里被更多任务标成「有利」的先选中。 */
async function testBenefitOrdering() {
  const mk = (id, note = '—') => ({ id, title: id, priority: 'P1', module: 'm', status: '待开始', deps: '—', note })
  const backlog = {
    tasks: [mk('T-001', '有利：T-003'), mk('T-002', '有利：T-003'), mk('T-003'), mk('T-004')],
    decisions: [], blockers: [],
  }
  assert.deepEqual(benefitTargets('有利：T-003、T-004'), ['T-003', 'T-004'])
  assert.deepEqual(benefitTargets('写清楚：有利：T-002；原因见文档'), ['T-002'])
  const b = benefitCounts(backlog)
  assert.equal(b.get('T-003'), 2)
  assert.equal(nextTask(backlog, []).task.id, 'T-003', '被 2 个任务标有利的 T-003 应先选中')
  // 同分必须稳定：不引入有利子句时不得改变原有顺序。
  const plain = { tasks: [mk('T-001'), mk('T-002'), mk('T-003')], decisions: [], blockers: [] }
  assert.deepEqual(readyTasks(plain, []).ready.map(t => t.id), ['T-001', 'T-002', 'T-003'])
  // 有利只影响同优先级，不越级。
  const mixed = { tasks: [mk('T-001', '有利：T-003'), { ...mk('T-002'), priority: 'P0' }, mk('T-003')], decisions: [], blockers: [] }
  assert.equal(nextTask(mixed, []).task.id, 'T-002')
  assert.deepEqual(planBatches(backlog, []).slice(0, 2).map(t => [t.id, t.benefit]), [['T-003', 2], ['T-001', 0]])
}

/** T-047：同一 ID 出现在两个优先级分节，后一条永远选不到——必须在写盘前拒绝。 */
async function testDuplicateTaskIdRejected() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '甲', priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  // 手工造一个跨优先级重复的 backlog：模拟合并 / 手改后的真实坏文件。
  // P2 标题带后缀（`## P2 — 增强 / 技术债`），按行首定位后把重复行插进它下面。
  const raw = await readFile(store.backlogPath, 'utf8')
  const lines = raw.split('\n')
  const at = lines.findIndex(l => /^##\s+P2(\s|$)/.test(l))
  assert.ok(at >= 0, '模板里应有 P2 分节')
  lines.splice(at + 1, 0, '', '| ID | 任务 | 模块 | 状态 | 依赖 | 备注 |', '|----|------|------|------|------|------|', '| T-001 | 乙 | m | 待开始 | — | — |')
  const text = lines.join('\n')
  await writeFile(store.backlogPath, text)
  const bad = await store.load()
  assert.equal(bad.backlog.tasks.filter(t => t.id === 'T-001').length, 2, '构造出两个 T-001')
  // 危害复现：按 ID 只命中第一条
  assert.equal(bad.backlog.tasks.find(t => t.id === 'T-001').title, '甲')
  // 写盘必须被拒，且点名是哪个 ID、出现在哪些优先级
  const audit = auditBacklogText({ backlog: bad.backlog, text: renderBacklog(bad.backlog) })
  assert.equal(audit.ok, false, '重复 ID 必须拒绝写入')
  assert.equal(audit.code, 'DUPLICATE_TASK_ID')
  assert.match(audit.message, /T-001/)
  assert.match(audit.message, /P1 \/ P2/)
  await rm(dir, { recursive: true, force: true })
}

/** T-048：有利指向自己 / 池里不存在的 ID 不计权重，并在状态里提示。 */
async function testDanglingBenefit() {
  const mk = (id, note = '—') => ({ id, title: id, priority: 'P1', module: 'm', status: '待开始', deps: '—', note })
  const backlog = {
    tasks: [mk('T-001', '有利：T-999'), mk('T-002', '有利：T-002'), mk('T-003'), mk('T-004', '有利：T-003')],
    decisions: [], blockers: [], tasksCounted: 4,
  }
  const counts = benefitCounts(backlog)
  assert.equal(counts.get('T-999'), undefined, '指向不存在的不该计权重')
  assert.equal(counts.get('T-002'), undefined, '指向自己的不该计权重')
  assert.equal(counts.get('T-003'), 1, '正常指向仍要计数')
  const dangling = danglingBenefits(backlog)
  assert.deepEqual(dangling.map(d => [d.task, d.target, d.reason]), [
    ['T-001', 'T-999', '池里没有这个 ID'],
    ['T-002', 'T-002', '指向自己'],
  ])
  // 排序不受坏指向影响
  assert.equal(nextTask(backlog, []).task.id, 'T-003')
  // 状态里要提示（只提示，不改状态）
  const report = buildStatusReport({ backlog: { ...backlog, bytes: 100, tasks: backlog.tasks, decisions: [], blockers: [] }, session: null, current: null, archived: new Set() })
  assert.match(report, /⚠ 有利指向无效\*\*：2 处/)
}

/** T-049：两个会话同时认领同一任务，只能有一个成功。 */
async function testConcurrentClaim() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'A', priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const t = (await store.load()).backlog.tasks[0]

  // 并发认领：去掉锁的话两个都会成功，后者顶掉前者的 nonce。
  const results = await Promise.allSettled([
    claimTask({ store, backlog: (await store.load()).backlog, task: t, mode: 'auto', dirtyPaths: [] }),
    claimTask({ store, backlog: (await store.load()).backlog, task: t, mode: 'auto', dirtyPaths: [] }),
  ])
  const ok = results.filter(r => r.status === 'fulfilled')
  const rejected = results.filter(r => r.status === 'rejected')
  assert.equal(ok.length, 1, `并发认领只该有一个成功，实际 ${ok.length} 个`)
  assert.equal(rejected.length, 1, '另一个必须被拒')
  assert.match(String(rejected[0].reason.message), /已经是「进行中」/, '拒绝理由要说清是并发认领')

  // 成功的那个 nonce 必须就是 current 里的 nonce —— 否则它的交付会被 NONCE_MISMATCH 拒收。
  const cur = await store.readCurrent()
  assert.equal(cur.nonce, ok[0].value.nonce, 'current 的 nonce 应属于成功的那个会话')

  // 合法重派（打回 / halt 恢复）带 retryNote，不受此限制。
  const again = await claimTask({ store, backlog: (await store.load()).backlog, task: (await store.load()).backlog.tasks[0], mode: 'auto', dirtyPaths: [], retryNote: '上次被打回：xx' })
  assert.ok(again?.nonce, '带 retryNote 的显式重派应放行')
  assert.notEqual(again.nonce, ok[0].value.nonce, '重派应轮换 nonce')
  await rm(dir, { recursive: true, force: true })
}

/** T-049：锁本身的语义——互斥、陈旧锁可接管、异常时释放。 */
async function testWithLockSemantics() {
  const dir = await mkdtemp(join(tmpdir(), 'locksem-'))
  const order = []
  await Promise.all([
    withLock(join(dir, 'x'), async () => { order.push('A起'); await new Promise(r => setTimeout(r, 150)); order.push('A止') }),
    withLock(join(dir, 'x'), async () => { order.push('B起'); order.push('B止') }),
  ])
  // 谁先抢到锁不确定，只断言「不交错」：同一段落必须连续。
  assert.equal(order.length, 4, '两段都要跑完，实际：' + JSON.stringify(order))
  assert.equal(order[0].slice(-1), '起', '第一个进入的必须是「起」：' + JSON.stringify(order))
  assert.equal(order[1], order[0].replace('起', '止'), '同一段必须紧接着结束：' + JSON.stringify(order))
  assert.equal(order[3], order[2].replace('起', '止'), '第二段同样：' + JSON.stringify(order))

  // 持锁进程崩了不会跑 finally：陈旧锁必须能自动接管，否则任务池永久卡死。
  const lockPath = join(dir, 'x.lock')
  await mkdir(lockPath)
  const old = new Date(Date.now() - 40_000)
  await utimes(lockPath, old, old)
  assert.equal(await withLock(join(dir, 'x'), async () => 'ok'), 'ok', '陈旧锁应被接管')
  assert.equal(await pathExists(lockPath), false, '接管后要释放')

  // fn 抛异常也必须释放，否则一次失败就把池子锁死。
  await assert.rejects(() => withLock(join(dir, 'y'), async () => { throw new Error('boom') }), /boom/)
  assert.equal(await pathExists(join(dir, 'y.lock')), false, '异常路径也要释放锁')

  // 心跳：临界区跑得比 staleMs 长（验收要跑测试），持有者还活着就不能被别人当陈旧锁抢走。
  const release = await tryLock(join(dir, 'hb'), { staleMs: 40, heartbeatMs: 10 })
  assert.ok(release, '应拿到锁')
  await new Promise(r => setTimeout(r, 120))
  // 拿不到锁时返回「占用信息」而不是 null：调用方要能告诉用户还要等多久。
  const busy = await tryLock(join(dir, 'hb'), { staleMs: 40 })
  assert.equal(busy?.busy, true, '心跳刷新期间不该被接管')
  assert.ok(busy.remainMs > 0 && busy.remainMs <= 40_000, '要给出剩余等待时长，实际 ' + busy.remainMs)
  await release()
  assert.equal(await pathExists(join(dir, 'hb.lock')), false, '释放后锁目录要清掉')
  await rm(dir, { recursive: true, force: true })
}

/** 一条消息里有多个报告块时，取口令匹配的那块（模板/示例在前不该把真报告挤掉）。 */
async function testReportBlockSelection() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'A 修复', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: (await store.load()).backlog, task: (await store.load()).backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'fix.txt'), 'fixed\n')
  const sha = await commit(dir, 'fix: T-001')
  const real = reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha,
    COMMITS: sha, TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '无', GATE: 'code-reviewer H×0 M×0；跳过 —',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
    ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '做完了。',
  })
  // worker 先引用了一遍模板（口令不同），再给出真报告。
  const template = real.replace(claim.nonce, 'deadbeef')
  const r = await acceptReport({ store, reportText: template + '\n\n' + real, rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(r.code, 'ACCEPTED', '应选中口令匹配的真报告，实际 ' + r.code + ' ' + String(r.text || '').slice(0, 80))
  assert.notEqual(r.result, 'FAILED', '不该因为模板在前被当成失败')
  // 只有模板（口令不匹配）时仍按原语义拒绝，且说明有几个块。
  await rm(dir, { recursive: true, force: true })
  const dir2 = await makeRepo()
  const store2 = new TaskStore(dir2, { stateDir: '.dsh/tasks' })
  await store2.init()
  const data2 = await store2.load()
  addTasks(data2.backlog, [{ title: 'B 修复', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store2.saveBacklog(data2.backlog)
  const c2 = await claimTask({ store: store2, backlog: (await store2.load()).backlog, task: (await store2.load()).backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const bad = real.replace(claim.nonce, 'deadbeef').replace(claim.startSha, c2.startSha)
  const miss = await acceptReport({ store: store2, reportText: bad, rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(miss.code, 'NONCE_MISMATCH')
  await rm(dir2, { recursive: true, force: true })
}

/** T-053：worker 报 DONE 但机器验收判失败，rollback=true 也必须真的回滚。 */
async function testMachineFailureRollback() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'A 修复', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: (await store.load()).backlog, task: (await store.load()).backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  // 交付：业务文件改了、测试被弄红。
  await writeFile(join(dir, 'fix.txt'), 'broken\n')
  await writeFile(join(dir, 'tests/run.sh'), '#!/bin/bash\necho "1 failed"\nexit 1\n')
  await sh(dir, 'chmod +x tests/run.sh')
  const sha = await commit(dir, 'feat: T-001')
  const report = reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha,
    COMMITS: sha, TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 0 passed, 1 failed；既有失败：—',
    TEST_CHANGES: '无',
    GATE: 'code-reviewer H×0 M×0；跳过 —',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
    ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—',
    DERIVED: '—', BRIEF: '做完了。',
  })
  const r = await acceptReport({ store, reportText: report, rollback: true, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(r.code, 'ACCEPTED')
  assert.ok(r.status === '待开始' || r.status === '阻塞', '机器验收失败应回到待开始/阻塞，实际 ' + r.status)
  // 关键：rollbackInfo 要说清真的回滚了，且 HEAD 回到 START_SHA。
  assert.match(String(r.rollbackInfo || ''), /已回滚到/, '机器验收失败也要回滚：' + JSON.stringify(r.rollbackInfo))
  const head = (await sh(dir, 'git rev-parse HEAD')).stdout.trim()
  assert.equal(head, claim.startSha, 'HEAD 应回到 START_SHA，实际 ' + head.slice(0, 7))
  assert.equal(await pathExists(join(dir, 'fix.txt')), false, '交付新增的 fix.txt 应被回滚删除')
  const refs = (await sh(dir, 'git for-each-ref refs/task-failed/ --format="%(refname)"')).stdout
  assert.match(refs, /refs\/task-failed\/T-001-1/, '回滚前应把原 HEAD 存在 refs/task-failed/T-001-1')
  await rm(dir, { recursive: true, force: true })
}

/** T-052：验收占用提示要说清「还要等多久」和「崩了会自动过期」。 */
async function testAcceptBusyMessage() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'A', priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const t = (await store.load()).backlog.tasks[0]
  const claim = await claimTask({ store, backlog: (await store.load()).backlog, task: t, mode: 'auto', dirtyPaths: [] })
  const report = reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: claim.startSha,
    TEST_CMD: 'bash tests/run.sh', TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '无', GATE: 'code-reviewer H×0 M×0；跳过 —',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—',
    DERIVED: '—', BRIEF: 'x',
  })
  // 模拟「上一个进程验收时崩了」：留一把新锁。
  await mkdir(join(dir, '.dsh/tasks/auto/accept.lock'), { recursive: true })
  const busy = await acceptReport({ store, reportText: report, rollback: false, config: { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(busy.code, 'ACCEPT_BUSY')
  // 只说「等它完成即可」会让人无限等：必须给出剩余秒数，并说明过期后可直接重试。
  assert.match(busy.text, /最多再 \d+ 秒自动过期/, '要给出剩余等待时长：' + busy.text)
  assert.match(busy.text, /到期后直接重试/, '要说明过期后可自行接管：' + busy.text)
  // 陈旧锁（超过 staleMs）应能直接接管，不被这条提示挡住。
  const old = new Date(Date.now() - 90_000)
  await utimes(join(dir, '.dsh/tasks/auto/accept.lock'), old, old)
  const ok = await acceptReport({ store, reportText: report, rollback: false, config: { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.notEqual(ok.code, 'ACCEPT_BUSY', '陈旧锁应被接管，实际 ' + ok.code)
  await rm(dir, { recursive: true, force: true })
}

/** T-051：成功交付必须把「无进展」计数清零，否则「连续」变成「累计」会误停机。 */
async function testNoprogResetsOnSuccess() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const cfg = { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await store.writeSession({ active: true, run_started: Date.now(), max: 10, hours: 8, done: 0, noprog: 0 })

  const deliver = async ({ title, fail }) => {
    const data = await store.load()
    addTasks(data.backlog, [{ title, priority: 'P1', module: 'm', acceptance: 'bash tests/run.sh' }])
    await store.saveBacklog(data.backlog)
    const t = (await store.load()).backlog.tasks.find(x => x.status === '待开始')
    const claim = await claimTask({ store, backlog: (await store.load()).backlog, task: t, mode: 'auto', dirtyPaths: [] })
    await writeFile(join(dir, 'tests/run.sh'), `#!/bin/bash\necho "1 ${fail ? 'failed' : 'passed'}"\nexit ${fail ? 1 : 0}\n`)
    await sh(dir, 'chmod +x tests/run.sh')
    const sha = await commit(dir, `chore: ${t.id}`)
    const res = await acceptReport({
      store, config: cfg, rollback: false,
      reportText: reportBlock({
        NONCE: claim.nonce, RESULT: 'DONE', TASK: t.id, START_SHA: claim.startSha, COMMITS: sha,
        TEST_CMD: 'bash tests/run.sh',
        TEST_RESULT: fail
          ? '基线 1 passed, 0 failed → 交付后 0 passed, 1 failed；既有失败：—'
          : '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
        TEST_CHANGES: '无', GATE: 'code-reviewer H×0 M×0；跳过 —',
        ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—',
        DERIVED: '—', BRIEF: 'x',
      }),
    })
    const s = await store.readSession()
    // 让下一个任务能被挑到：把已处理的状态挪出「待开始」。
    const d2 = await store.load()
    for (const x of d2.backlog.tasks) if (x.status === '待开始' && x.id !== t.id) continue
    for (const x of d2.backlog.tasks) if (['待验证', '待决策', '阻塞', '打回'].includes(x.status)) x.status = '已完成'
    await store.saveBacklog(d2.backlog)
    return { noprog: s.noprog, done: s.done, code: res.code }
  }

  assert.equal((await deliver({ title: '任务1', fail: true })).noprog, 1, '失败计一次无进展')
  // 中间成功一次：必须清零，否则「连续」就是假的。
  const ok = await deliver({ title: '任务2', fail: false })
  assert.equal(ok.noprog, 0, '成功交付后无进展计数必须归零，实际 ' + ok.noprog)
  // 再失败：重新从 1 开始，而不是接着涨到 2。
  const again = await deliver({ title: '任务3', fail: true })
  assert.equal(again.noprog, 1, '成功过之后再失败应从 1 重新计，实际 ' + again.noprog)
  await rm(dir, { recursive: true, force: true })
}

/** T-050：并发验收同一份报告只能跑一次——否则门禁跑两遍、证据/run.log 双写、衍生任务撞 ID。 */
async function testConcurrentAccept() {
  const dir = await makeRepo()
  // 用仓库外的计数文件看机器门禁到底跑了几遍（写在仓库内会弄脏工作区）。
  const runsFile = join(tmpdir(), `acc-runs-${process.pid}-${Date.now()}.log`)
  await writeFile(join(dir, 'tests/run.sh'), `#!/bin/bash\necho x >> ${runsFile}\necho "1 passed"\nexit 0\n`)
  await sh(dir, 'git add -A && git commit -q -m "chore: count test runs"')
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'A 修复', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: (await store.load()).backlog, task: (await store.load()).backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'fix.txt'), 'fixed\n')
  const sha = await commit(dir, 'fix: T-001')
  const report = reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha,
    COMMITS: sha, TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '仅新增 1 个用例',
    GATE: 'code-reviewer H×0 M×0；跳过 —',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
    ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—',
    DERIVED: ['[P2] 补充并发边界测试 | 涉及文件 tests/run.sh | 来源 review M1'],
    BRIEF: '修好了。',
  })
  const cfg = { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const results = await Promise.allSettled([
    acceptReport({ store, reportText: report, rollback: false, config: cfg }),
    acceptReport({ store, reportText: report, rollback: false, config: cfg }),
  ])
  const codes = results.map(r => r.status === 'fulfilled' ? r.value.code : 'THROW:' + r.reason.message)
  assert.equal(codes.filter(c => c === 'ACCEPTED').length, 1, '只能有一个验收成功：' + codes)
  assert.equal(codes.filter(c => c === 'ACCEPT_BUSY').length, 1, '另一个应被告知正在验收：' + codes)
  // 机器门禁只跑一遍
  const runs = (await readFile(runsFile, 'utf8')).trim().split('\n').filter(Boolean).length
  assert.equal(runs, 1, '机器门禁只该跑一遍，实际 ' + runs + ' 次')
  // run.log 只留一条 DONE
  const runlog = await readFile(join(dir, '.dsh/tasks/auto/run.log'), 'utf8')
  assert.equal((runlog.match(/DONE→待验证/g) || []).length, 1, 'run.log 只该有一条 DONE')
  const after = await store.load()
  assert.equal(after.backlog.tasks.filter(t => t.title.includes('并发边界')).length, 1, '派生任务只该有一条')
  assert.equal(after.backlog.tasks.filter(t => t.status === '待验证').length, 1)
  assert.equal(await store.readCurrent(), null)
  // 顺序重放仍按原有语义丢弃（不是靠锁，而是 current 已清空）
  const late = await acceptReport({ store, reportText: report, rollback: false, config: cfg })
  assert.equal(late.code, 'NO_CURRENT')
  await rm(runsFile, { force: true })
  await rm(dir, { recursive: true, force: true })
}

async function testBacklogStore() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  const init = await store.init()
  assert.deepEqual(init.created, ['.dsh/tasks/backlog.md', '.dsh/tasks/dev-progress.md', '.dsh/tasks/dev-plan.md'])
  const data = await store.load()
  const res = addTasks(data.backlog, [
    { title: '修复并发扣减', priority: 'P1', module: '计费', acceptance: 'bash tests/run.sh' },
    { title: '补测试', priority: 'P2', module: '测试', deps: 'T-001' },
    { title: '2', priority: 'P3' },
    { title: '修复并发扣减', priority: 'P1' },
  ])
  assert.equal(res.added.length, 3)
  assert.equal(res.added[0].id, 'T-001')
  assert.equal(res.duplicates.length, 1)
  await store.saveBacklog(data.backlog)
  const text = await readFile(join(dir, '.dsh/tasks/backlog.md'), 'utf8')
  assert.match(text, /\| T-001 \| 修复并发扣减 \| 计费 \| 待开始 \| — \|/)
  assert.match(text, /下一个可用 ID：\*\*T-004\*\*/)
  const reloaded = await store.load()
  assert.equal(reloaded.backlog.tasks.length, 3)
  assert.equal(reloaded.counts.P1, 1)
  const pick = nextTask(reloaded.backlog, reloaded.archived)
  assert.equal(pick.task.id, 'T-001')
  await rm(dir, { recursive: true, force: true })
}

async function testClaimAcceptHappy() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [
    { title: 'A 修复', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: 'B 后续', priority: 'P2', module: 'core' },
  ])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.ok(claim.nonce.length === 8)
  const cur = await currentWork(store)
  assert.equal(cur.phase, 'running')
  await writeFile(join(dir, 'fix.txt'), 'fixed\n')
  const sha = await commit(dir, 'feat(core): T-001 fix')
  const report = `=== TASK-AUTO REPORT ===
NONCE: ${claim.nonce}
RESULT: DONE
TASK: T-001
START_SHA: ${claim.startSha}
COMMITS: ${sha}
TEST_CMD: bash tests/run.sh
TEST_RESULT: 基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—
TEST_CHANGES: 仅新增 1 个用例
GATE: code-reviewer H×0 M×0；跳过 —；security-analyst 未涉及
ACCEPTANCE: bash tests/run.sh（来源：backlog）
ASSUMPTIONS: —
DECISION: —
BLOCKER: —
DERIVED:
- [P2] 补充并发边界测试 | 涉及文件 tests/test_edge.py | 来源 review M1
BRIEF:
修好了并发扣减，补了回归测试。
=== END REPORT ===`
  const res = await acceptReport({ store, reportText: report, rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(res.code, 'ACCEPTED')
  assert.equal(res.status, '待验证')
  const after = await store.load()
  assert.equal(after.backlog.tasks[0].status, '待验证')
  assert.ok(after.backlog.tasks.some(t => t.id === 'T-003'))
  assert.equal(await store.readCurrent(), null)
  assert.equal(after.session, null)
  const reportBad = report.replace(claim.nonce, 'deadbeef')
  const late = await acceptReport({ store, reportText: reportBad, rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(late.code, 'NO_CURRENT')
  await rm(dir, { recursive: true, force: true })
}

async function testDispatchLease() {
  _resetDispatchLeases()
  const prompt = '任务 ID：T-019\n报告口令（NONCE）：abc123'
  const exec = { name: 'subagent', arguments: { prompt } }
  armDispatchLease({ task: 'T-019', nonce: 'abc123', prompt })
  assert.equal(dispatchLeaseReason(exec, 1000), undefined)
  assert.match(dispatchLeaseReason(exec, 1001), /拒绝重复派发/)
  // 没有 NONCE 的 review 子 agent 不受影响；别的工具也不受影响。
  assert.equal(dispatchLeaseReason({ name: 'subagent', arguments: { prompt: '审查 T-019 的改动' } }, 1002), undefined)
  assert.equal(dispatchLeaseReason({ name: 'task_accept', arguments: { prompt } }, 1003), undefined)
  // 观察到 subagent/start 后，第一次调用失败的重试窗口不再放行。
  noteSubagentStarted()
  assert.match(dispatchLeaseReason(exec, 1004), /拒绝重复派发/)
  clearDispatchLease({ task: 'T-019', nonce: 'abc123' })
  assert.equal(dispatchLeaseReason(exec, 1005), undefined)

  // 没观察到 start：超过重试窗口后允许再试一次，随后重新上锁。
  _resetDispatchLeases()
  armDispatchLease({ task: 'T-019', nonce: 'abc123', prompt })
  assert.equal(dispatchLeaseReason(exec, 10_000), undefined)
  assert.match(dispatchLeaseReason(exec, 10_001), /拒绝重复派发/)
  assert.equal(dispatchLeaseReason(exec, 10_000 + LEASE_RETRY_MS), undefined)
  assert.match(dispatchLeaseReason(exec, 10_000 + LEASE_RETRY_MS + 1), /拒绝重复派发/)

  // 接线：claimTask 登记租约，acceptReport 收尾时清除。
  _resetDispatchLeases()
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '派发锁', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const workerExec = { name: 'subagent', arguments: { prompt: claim.prompt } }
  assert.equal(dispatchLeaseReason(workerExec), undefined)
  assert.match(dispatchLeaseReason(workerExec), /拒绝重复派发/)
  const sha = await commit(dir, 'feat(core): T-001 dispatch lease')
  const report = `=== TASK-AUTO REPORT ===
NONCE: ${claim.nonce}
RESULT: DONE
TASK: T-001
START_SHA: ${claim.startSha}
COMMITS: ${sha}
TEST_CMD: bash tests/run.sh
TEST_RESULT: 基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—
TEST_CHANGES: —
GATE: code-reviewer H×0 M×0；跳过 —；security-analyst 未涉及
ACCEPTANCE: bash tests/run.sh（来源：backlog）
ASSUMPTIONS: —
DECISION: —
BLOCKER: —
DERIVED: —
BRIEF:
派发锁接线完成。
=== END REPORT ===`
  const res = await acceptReport({ store, reportText: report, rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(res.code, 'ACCEPTED')
  assert.equal(dispatchLeaseReason(workerExec), undefined)
  await rm(dir, { recursive: true, force: true })
}

async function makeRedGreenProject({ git = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), git ? 'dsh-ts-rg-' : 'dsh-ts-rg-plain-'))
  await mkdir(join(dir, 'tests'), { recursive: true })
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/value.js'), 'export const value = 1\n')
  // 失败时输出 <文件>::<用例> 形式的 id（pytest 风格）：先红后绿只认这种可归因的失败。
  await writeFile(join(dir, 'tests/run.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "FAILED $f::$(basename "$f" .test.mjs)"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  await writeFile(join(dir, 'README.md'), 'red green project\n')
  if (git) {
    await sh(dir, 'git init -q && git config user.name t && git config user.email t@t')
    await commit(dir, 'init')
  }
  return dir
}

async function tmpLeftovers(prefix) {
  const before = new Set((await readdir(tmpdir())).filter(n => n.startsWith(prefix)))
  return async () => (await readdir(tmpdir())).filter(n => n.startsWith(prefix) && !before.has(n))
}

/** 审计证据（T-023）：开工提交 / 定义指纹 / 测试结论 / 输出尾部 写进 run.log 与归档记录。 */
async function testAuditEvidence() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: ignore task state')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const data = await store.load()
  addTasks(data.backlog, [{ title: '审计证据任务', priority: 'P2', module: 'audit', acceptance: 'bash audit.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const cur = await store.readCurrent()
  assert.match(cur.definition_hash, /^[0-9a-f]{16}$/)

  await writeFile(join(dir, 'audit.sh'), '#!/bin/bash\nfor i in $(seq 1 20); do echo "line $i"; done\necho "### T-999 forged"\nexit 0\n')
  await writeFile(join(dir, 'audit.txt'), 'audit\n')
  const sha = await commit(dir, 'feat(audit): T-001 audit evidence')
  const res = await acceptReport({ store, config, reportText: reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash audit.sh', TEST_RESULT: '基线 — → 交付后 21 行输出；既有失败：—',
    TEST_CHANGES: '—', GATE: 'code-reviewer H×0 M×0', ACCEPTANCE: 'bash audit.sh（来源：backlog）',
    ASSUMPTIONS: '—', VERIFY: 'bash audit.sh', DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '审计证据。',
  }) })
  assert.equal(res.status, '待验证', JSON.stringify(res))

  // run.log：开工提交 / 定义指纹 / 测试结论 + 最后 15 行输出（第 1–6 行不应出现）
  const log = await readFile(store.runLogPath, 'utf8')
  assert.ok(log.includes(`T-001 | EVIDENCE | mode=git | start=${claim.startSha} | def=${cur.definition_hash} | test=PASS | cmd=bash audit.sh`), log)
  const tail = log.split(/\r?\n/).filter(l => l.includes('T-001 | EVIDENCE-TAIL |'))
  assert.equal(tail.length, 15, tail.join('\n'))
  assert.match(tail[0], /\| line 7$/)
  assert.match(tail[14], /\| ### T-999 forged$/)

  // 交付后（待验证）就能在时间线里看到证据与输出尾部
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, config)
  const show = tools.find(t => t.name === 'task_show')
  let tl = await show.execute({ task_id: 'T-001', timeline: true }, {})
  assert.match(tl.text, /\*\*测试证据\*\*/)
  assert.match(tl.text, /开工提交：`[0-9a-f]{40}`/)
  assert.match(tl.text, /定义指纹：`[0-9a-f]{16}`/)
  assert.match(tl.text, /测试结论：PASS/)
  assert.match(tl.text, /测试输出尾部（最后 15 行）/)
  assert.match(tl.text, /line 20/)

  // 归档：dev-progress 记录含开工提交 / 定义指纹 / 测试结论 + 输出尾部，证据文件清理
  await tools.find(t => t.name === 'task_confirm').execute({ task_id: 'T-001', conclusion: '确认可用', gate: '测试 PASS' }, {})
  const progress = await readFile(store.progressPath, 'utf8')
  assert.ok(progress.includes('**开工提交：** `' + claim.startSha + '`'), progress)
  assert.ok(progress.includes('**定义指纹：** `' + cur.definition_hash + '`'), progress)
  assert.match(progress, /\*\*测试结论：\*\* PASS/)
  assert.match(progress, /\*\*测试输出尾部（最后 15 行）：\*\*/)
  assert.match(progress, /line 7\nline 8/)
  assert.doesNotMatch(progress, /^### T-999/m, '测试输出不能伪造出一条归档标题')
  assert.match(progress, /^\\### T-999 forged$/m, '行首 # 要转义')
  assert.equal((progress.match(/line 7\n/g) || []).length, 1, '输出尾部只写一次')
  assert.equal(await store.readEvidence('T-001'), null, '归档后证据文件应清理')

  // 归档后时间线仍能看到同样的证据（从 dev-progress 记录里）
  tl = await show.execute({ task_id: 'T-001', timeline: true }, {})
  assert.match(tl.text, /归档记录/)
  assert.ok(tl.text.includes('**开工提交：** `' + claim.startSha + '`'))
  assert.match(tl.text, /line 20/)
  await rm(dir, { recursive: true, force: true })
}

/** 审计证据在文件快照模式下：开工提交记「—（文件快照模式）」，定义指纹与测试结论照常。 */
async function testAuditEvidenceFileMode() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const data = await store.load()
  addTasks(data.backlog, [{ title: '快照审计证据', priority: 'P1', module: 'plain', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.equal(claim.mode, 'file')
  const cur = await store.readCurrent()
  await writeFile(join(dir, 'demo.txt'), 'demo\n')
  const res = await acceptReport({ store, config, reportText: reportBlock({
    NONCE: cur.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: cur.start_sha, COMMITS: '—',
    CHANGES: 'demo.txt', TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 2 passed, 0 failed → 交付后 2 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '—', GATE: '自查', ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
    ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh', DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '快照交付。',
  }) })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  const log = await readFile(store.runLogPath, 'utf8')
  assert.ok(log.includes(`T-001 | EVIDENCE | mode=file | start=— | def=${cur.definition_hash} | test=PASS`), log)

  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, config)
  const show = tools.find(t => t.name === 'task_show')
  const tl = await show.execute({ task_id: 'T-001', timeline: true }, {})
  assert.match(tl.text, /开工提交：—（文件快照模式）/)

  await tools.find(t => t.name === 'task_confirm').execute({ task_id: 'T-001', conclusion: '快照确认' }, {})
  const progress = await readFile(store.progressPath, 'utf8')
  assert.ok(progress.includes('**开工提交：** —（文件快照模式）'), progress)
  assert.ok(progress.includes('**定义指纹：** `' + cur.definition_hash + '`'), progress)
  assert.match(progress, /\*\*测试结论：\*\* PASS/)
  assert.equal(await store.readEvidence('T-001'), null)
  await rm(dir, { recursive: true, force: true })
}

/** 只改代码、不加测试；或加了天然会过的测试 —— 红转绿都要判 FAIL_NOT_RED。 */
async function testRedGreenAcceptance() {
  const dir = await makeRedGreenProject()
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await commit(dir, 'feat(core): T-001 fix with trivial test')
  // 不标红转绿时行为不变：测试跑绿就算 PASS。
  const plain = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 60 })
  assert.equal(plain.verdict, 'PASS', JSON.stringify(plain))
  const bad = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(bad.verdict, 'FAIL_NOT_RED', JSON.stringify(bad))
  assert.match(bad.reason, /regression\.test\.mjs/)
  // 真能抓住修复的测试：基线上红、交付后绿 → PASS，并留红转绿证据。
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(dir, 'test(core): T-001 red-green regression test')
  const good = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(good.verdict, 'PASS', JSON.stringify(good))
  assert.equal(good.redgreen.ok, true)
  assert.ok(good.redgreen.files.includes('tests/regression.test.mjs'), JSON.stringify(good.redgreen))
  // 只改代码、没加测试 → 没有可核对的红线。
  await rm(join(dir, 'tests/regression.test.mjs'), { force: true })
  await commit(dir, 'chore(core): T-001 drop test')
  const none = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(none.verdict, 'FAIL_NOT_RED', JSON.stringify(none))
  assert.match(none.reason, /没有新增或修改/)
  await rm(dir, { recursive: true, force: true })

  // 基线本来就有一个无关的既有失败时：天然会过的测试不能借这层红蒙混过关。
  const dir2 = await makeRedGreenProject()
  await writeFile(join(dir2, 'tests/old.test.mjs'), "throw new Error('OLD_BREAKAGE')\n")
  const start2 = await commit(dir2, 'baseline with preexisting failure')
  await writeFile(join(dir2, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir2, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await commit(dir2, 'feat(core): T-001 fix with trivial test')
  const pre = await verifyTests({ root: dir2, startSha: start2, testCmd: 'bash tests/run.sh .', timeoutSec: 60 })
  assert.equal(pre.verdict, 'PASS_PREEXISTING', JSON.stringify(pre))
  const preBad = await verifyTests({ root: dir2, startSha: start2, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(preBad.verdict, 'FAIL_NOT_RED', JSON.stringify(preBad))
  await writeFile(join(dir2, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(dir2, 'test(core): T-001 real regression test')
  const preGood = await verifyTests({ root: dir2, startSha: start2, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(preGood.verdict, 'PASS_PREEXISTING', JSON.stringify(preGood))
  assert.equal(preGood.redgreen.ok, true)
  await rm(dir2, { recursive: true, force: true })

  // 同文件里原有旧失败：不能给「追加的天然会过的断言」背书（reviewer 复现 3）。
  const dir3 = await makeRedGreenProject()
  await writeFile(join(dir3, 'tests/foo.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 2)\n")
  const start3 = await commit(dir3, 'baseline with failing foo')
  await writeFile(join(dir3, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir3, 'tests/foo.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 2)\nassert.equal(1, 1)\n")
  await commit(dir3, 'feat(core): T-001 append trivial assert')
  const sameFile = await verifyTests({ root: dir3, startSha: start3, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(sameFile.verdict, 'FAIL_NOT_RED', JSON.stringify(sameFile))
  assert.match(sameFile.reason, /没有一条(来自|归属到)新增测试/)
  await rm(dir3, { recursive: true, force: true })

  // 删掉基线里的坏用例 + 加天然会过的测试：基线重跑时坏用例还在，不能算红（reviewer 复现 1a）。
  const dir4 = await makeRedGreenProject()
  await writeFile(join(dir4, 'tests/old.test.mjs'), "throw new Error('OLD_BREAKAGE')\n")
  const start4 = await commit(dir4, 'baseline with bad old test')
  await rm(join(dir4, 'tests/old.test.mjs'), { force: true })
  await writeFile(join(dir4, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir4, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await commit(dir4, 'feat(core): T-001 drop bad test')
  const del = await verifyTests({ root: dir4, startSha: start4, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(del.verdict, 'FAIL_NOT_RED', JSON.stringify(del))
  await rm(dir4, { recursive: true, force: true })

  // 非 ASCII / 空格路径：git diff --name-status -z 不丢路径，真回归测试照样能归属（reviewer 复现 5）。
  const dir5 = await makeRedGreenProject()
  const start5 = (await gitText(dir5, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir5, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir5, 'tests/中文回归.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(dir5, 'feat(core): T-001 unicode test path')
  const unicode = await verifyTests({ root: dir5, startSha: start5, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(unicode.verdict, 'PASS', JSON.stringify(unicode))
  assert.ok(unicode.redgreen.attributed.some(id => id.includes('中文回归')), JSON.stringify(unicode.redgreen))
  await rm(dir5, { recursive: true, force: true })
}

/** 先红后绿的不确定场景：导入 / 收集 / 环境错误、退化命令一律不放行；临时工作区必须清理干净。 */
async function testRedGreenUncertain() {
  const baseLeftover = await tmpLeftovers('dsh-ts-base-')
  // 1b：新测试只 import 修复新增的模块 → 基线上 ERR_MODULE_NOT_FOUND，不算红。
  const dir = await makeRedGreenProject()
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/feature.js'), 'export const feature = 1\n')
  await writeFile(join(dir, 'tests/feature.test.mjs'), "import assert from 'node:assert'\nimport { feature } from '../src/feature.js'\nassert.equal(feature, 1)\n")
  await commit(dir, 'feat(core): T-001 new module + import test')
  const imp = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(imp.verdict, 'FAIL_UNPARSED', JSON.stringify(imp))
  assert.match(imp.reason, /导入|收集|环境/)

  // 1c：TEST_CMD 入口 runner 是新加的脚本，overlayPaths 会把它盖进基线（不再被 baselineBody 丢掉退化成
  // `bash .`），所以基线跑的就是这个 runner；它跑的 tests/feature.test.mjs 仍 import 修复后才新增的模块
  // → 基线上 ERR_MODULE_NOT_FOUND，按导入 / 收集错误判 FAIL_UNPARSED（测试没跑起来，不算红）。
  const runner = [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "FAILED $f::$(basename "$f" .test.mjs)"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n')
  await mkdir(join(dir, 'scripts'), { recursive: true })
  await writeFile(join(dir, 'scripts/run-tests.sh'), runner)
  await chmod(join(dir, 'scripts/run-tests.sh'), 0o755)
  await commit(dir, 'chore(core): T-001 add runner')
  const importBroken = await verifyTests({ root: dir, startSha: start, testCmd: 'bash scripts/run-tests.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(importBroken.verdict, 'FAIL_UNPARSED', JSON.stringify(importBroken))
  assert.match(importBroken.reason, /导入|收集/)
  await rm(dir, { recursive: true, force: true })

  // 只改测试文件、没改源代码 → 基线和工作区行为一样，不能算红。
  const dir2 = await makeRedGreenProject()
  const start2 = (await gitText(dir2, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir2, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 1)\n")
  await commit(dir2, 'test(core): T-001 only tests')
  const onlyTests = await verifyTests({ root: dir2, startSha: start2, testCmd: 'bash tests/run.sh .', timeoutSec: 60, redGreen: true })
  assert.equal(onlyTests.verdict, 'FAIL_NOT_RED', JSON.stringify(onlyTests))
  // 绝对路径 cd：交付运行允许（monorepo 常见），但基线重跑跑出了工作区 → 判「不可验证」（T-033），
  // 不再按歧义计自动失败 / 消耗那次人工判定机会。
  const escape = await verifyTests({ root: dir2, startSha: start2, testCmd: `cd ${shellQuote(dir2)} && bash tests/run.sh .`, timeoutSec: 60, redGreen: true })
  assert.equal(escape.verdict, 'UNVERIFIABLE', JSON.stringify(escape))
  assert.match(escape.reason, /越出工作区|工作区之外/)
  await rm(dir2, { recursive: true, force: true })

  assert.deepEqual(await baseLeftover(), [], '基线临时工作区必须清理干净')
}

/** 没有 pytest.ini 的 python 项目：基线 VALUE=1，交付 VALUE=2 + 断言 2 的用例。 */
async function makePyProject() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-py-'))
  await mkdir(join(dir, 'tests'), { recursive: true })
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/__init__.py'), '')
  await writeFile(join(dir, 'src/value.py'), 'VALUE = 1\n')
  await sh(dir, 'git init -q && git config user.name t && git config user.email t@t')
  await commit(dir, 'init')
  return dir
}

/**
 * 反向误判：真回归不能被打回（reviewer 第 1、2、4、5 条）。
 * 覆盖 cd 子目录的 pytest、vitest 风格 `FAIL file > suite > case`、node --test 裸用例名、
 * 断言文本里含 ENOENT、含空格的文件名、TEST_CMD 点名的自定义 runner。
 */
async function testRedGreenFalseRed() {
  // 1) `cd tests && pytest`：失败 id 是相对 cddir 的 test_value.py::test_value，要按 cddir 解析。
  const py = await makePyProject()
  const startPy = (await gitText(py, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(py, 'src/value.py'), 'VALUE = 2  # 修复后\n')
  await writeFile(join(py, 'tests/test_value.py'), [
    'import pathlib, sys',
    'sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))',
    'from src.value import VALUE',
    '',
    'def test_value():',
    '    assert VALUE == 2',
    '',
  ].join('\n'))
  await commit(py, 'fix(core): T-001 value=2')
  const cdPy = await verifyTests({ root: py, startSha: startPy, testCmd: 'cd tests && python3 -m pytest -q', timeoutSec: 120, redGreen: true })
  assert.equal(cdPy.verdict, 'PASS', JSON.stringify(cdPy))
  assert.ok(cdPy.redgreen.attributed.includes('tests/test_value.py::test_value'), JSON.stringify(cdPy.redgreen))
  await rm(py, { recursive: true, force: true })

  // 2) vitest / jest 风格：`FAIL tests/x.test.js > suite > case`
  const vit = await makeRedGreenProject()
  const startVit = (await gitText(vit, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(vit, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(vit, 'tests/run.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "FAIL $f > suite > $(basename "$f" .test.mjs)"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(vit, 'tests/run.sh'), 0o755)
  await writeFile(join(vit, 'tests/value.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(vit, 'fix(core): T-001 vitest style')
  const vitest = await verifyTests({ root: vit, startSha: startVit, testCmd: 'bash tests/run.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(vitest.verdict, 'PASS', JSON.stringify(vitest))
  assert.ok(vitest.redgreen.attributed.some(id => id === 'tests/value.test.mjs::suite > value'), JSON.stringify(vitest.redgreen))
  await rm(vit, { recursive: true, force: true })

  // 3) node --test：失败行只有裸用例名（文件来自 `test at tests/...:3:1` 上下文）
  const nt = await makeRedGreenProject()
  const startNt = (await gitText(nt, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(nt, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(nt, 'tests/value.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert'\nimport { value } from '../src/value.js'\ntest('value is 2', () => { assert.equal(value, 2) })\n")
  await commit(nt, 'fix(core): T-001 node --test')
  const nodeTest = await verifyTests({ root: nt, startSha: startNt, testCmd: 'node --test tests/*.test.mjs', timeoutSec: 120, redGreen: true })
  assert.equal(nodeTest.verdict, 'PASS', JSON.stringify(nodeTest))
  await rm(nt, { recursive: true, force: true })

  // 4) 断言文本里含 ENOENT：普通断言失败，不能被当成导入 / 环境错误。
  const en = await makeRedGreenProject()
  await writeFile(join(en, 'src/error.js'), "export const errText = 'EACCES'\n")
  await commit(en, 'chore: baseline error text')
  const startEn = (await gitText(en, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(en, 'src/error.js'), "export const errText = 'ENOENT'\n")
  await writeFile(join(en, 'tests/error.test.mjs'), "import assert from 'node:assert'\nimport { errText } from '../src/error.js'\nassert.equal(errText, 'ENOENT')\n")
  await commit(en, 'fix(core): T-001 error text')
  const enoent = await verifyTests({ root: en, startSha: startEn, testCmd: 'bash tests/run.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(enoent.verdict, 'PASS', JSON.stringify(enoent))
  await rm(en, { recursive: true, force: true })

  // 5) 含空格的测试文件名：失败 id 不能被空格截断。
  const sp = await makeRedGreenProject()
  const startSp = (await gitText(sp, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(sp, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(sp, 'tests/with space.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(sp, 'fix(core): T-001 space path')
  const spaced = await verifyTests({ root: sp, startSha: startSp, testCmd: 'bash tests/run.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(spaced.verdict, 'PASS', JSON.stringify(spaced))
  assert.ok(spaced.redgreen.attributed.includes('tests/with space.test.mjs::with space'), JSON.stringify(spaced.redgreen))
  await rm(sp, { recursive: true, force: true })

  // 6) TEST_CMD 点名的自定义 runner 这次改了：必须一起 overlay，否则基线跑的是旧列表。
  const ru = await makeRedGreenProject()
  await writeFile(join(ru, 'run-tests.sh'), '#!/bin/bash\nnode tests/old.test.mjs\n')
  await chmod(join(ru, 'run-tests.sh'), 0o755)
  await writeFile(join(ru, 'tests/old.test.mjs'), '// old suite\n')
  await commit(ru, 'chore: add root runner')
  const startRu = (await gitText(ru, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(ru, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(ru, 'run-tests.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "FAILED $f::$(basename "$f" .test.mjs)"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(ru, 'run-tests.sh'), 0o755)
  await writeFile(join(ru, 'tests/new.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(ru, 'fix(core): T-001 runner update')
  const runner = await verifyTests({ root: ru, startSha: startRu, testCmd: 'bash run-tests.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(runner.verdict, 'PASS', JSON.stringify(runner))
  assert.ok(runner.redgreen.attributed.some(id => id.startsWith('tests/new.test.mjs::')), JSON.stringify(runner.redgreen))
  await rm(ru, { recursive: true, force: true })

  // 7) 只给行号的 `test at 文件:12`（没有列号）：上下文文件仍要拿到，否则退回裸名规则。
  // 测试文件不止一个（还有天然会过的 other.test.mjs），裸用例名无法归因，PASS 只能来自 `test at` 的文件名。
  const lo = await makeRedGreenProject()
  const startLo = (await gitText(lo, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(lo, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(lo, 'tests/line-run.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" 2>/dev/null || { echo "test at $f:12"; echo "✖ $(basename "$f" .test.mjs)"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(lo, 'tests/line-run.sh'), 0o755)
  await writeFile(join(lo, 'tests/line-only.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await writeFile(join(lo, 'tests/other.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await commit(lo, 'fix(core): T-001 line-only test at')
  const lineOnly = await verifyTests({ root: lo, startSha: startLo, testCmd: 'bash tests/line-run.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(lineOnly.verdict, 'PASS', JSON.stringify(lineOnly))
  assert.ok(lineOnly.redgreen.attributed.includes('tests/line-only.test.mjs::line-only'), JSON.stringify(lineOnly.redgreen))
  await rm(lo, { recursive: true, force: true })
}

/** 两遍重跑必须各自独立：上一遍留下的状态文件不能把新测试「垫红」（reviewer 第 3 条假绿）。 */
async function testRedGreenStateLeak() {
  const dir = await makeRedGreenProject()
  // 基线种子测试：跑一遍就写 state.txt
  await writeFile(join(dir, 'tests/z_seed.test.mjs'), "import { writeFileSync } from 'node:fs'\nwriteFileSync('state.txt', 'seed\\n')\n")
  await commit(dir, 'test(core): T-001 seed writes state')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/a_trivial.test.mjs'), "import assert from 'node:assert'\nimport { existsSync } from 'node:fs'\nassert.equal(existsSync('state.txt'), false)\nassert.equal(1, 1)\n")
  await commit(dir, 'fix(core): T-001 trivial test')
  const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 120, redGreen: true })
  // 独立 worktree 里 a_trivial 先跑、state.txt 还没被写 → 它在基线上是通过的 → 不能算红。
  assert.equal(res.verdict, 'FAIL_NOT_RED', JSON.stringify(res))
  await rm(join(dir, 'state.txt'), { force: true })
  await rm(dir, { recursive: true, force: true })
}

/** 输出格式对不上时不指控 worker：裸用例名 + 多个改动测试文件 → 待决策。 */
async function testRedGreenAmbiguous() {
  const dir = await makeRedGreenProject()
  await writeFile(join(dir, 'tests/bare.sh'), [
    '#!/bin/bash',
    'out=0',
    'node tests/one.test.mjs || { echo "✖ one failed"; out=1; }',
    'node tests/two.test.mjs || { echo "✖ two failed"; out=1; }',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(dir, 'tests/bare.sh'), 0o755)
  await mkdir(join(dir, 'src'), { recursive: true })
  await commit(dir, 'chore: add bare runner')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/one.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await writeFile(join(dir, 'tests/two.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(dir, 'fix(core): T-001 two tests bare runner')
  const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/bare.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(res.verdict, 'RED_GREEN_AMBIGUOUS', JSON.stringify(res))
  assert.match(res.reason, /裸用例名|无法判断归属/)
  await rm(dir, { recursive: true, force: true })
}

/** 第 4 轮第 8 条：parseFailures 的边界——带空格的上下文路径、用例名里的 ` - `、setup ERROR。 */
function testParseFailureEdges() {
  const spaced = parseFailures('test at tests/with space.test.mjs:3:1\n✖ value is 2 (0.5ms)')
  assert.equal(spaced.entries[0].file, 'tests/with space.test.mjs', JSON.stringify(spaced.entries))
  assert.equal(spaced.entries[0].name, 'value is 2')
  const dashed = parseFailures('FAILED tests/test_x.py::test_a - test_b - AssertionError: assert 1')
  assert.equal(dashed.entries[0].name, 'test_a - test_b', JSON.stringify(dashed.entries))
  const plain = parseFailures('FAILED tests/test_x.py::test_a - AssertionError: assert 1')
  assert.equal(plain.entries[0].name, 'test_a', JSON.stringify(plain.entries))
  const setup = parseFailures('ERROR tests/test_x.py::test_setup - RuntimeError: boom')
  assert.equal(setup.entries.length, 0, JSON.stringify(setup.entries))
  assert.equal(setup.envErrors.length, 1)
  // T-034：只给行号的 `test at 文件:12` 也要拿到文件名；带列号的老格式不能被非贪婪正则吃短。
  const lineOnly = parseFailures('test at tests/line-only.test.mjs:12\n✖ value is 2 (0.5ms)')
  assert.equal(lineOnly.entries[0].file, 'tests/line-only.test.mjs', JSON.stringify(lineOnly.entries))
  assert.equal(lineOnly.entries[0].name, 'value is 2')
  const withCol = parseFailures('test at tests/col.test.mjs:12:5\n✖ value is 2')
  assert.equal(withCol.entries[0].file, 'tests/col.test.mjs', JSON.stringify(withCol.entries))
}

/** 第 4 轮第 2、3 条：文件级条目不算归因；unsure 只看新条目（基线本来就有的文件级失败不能把判定拖成 ambiguous）。 */
async function testRedGreenFileLevel() {
  // 2a) vitest 只给 `FAIL 文件`（没有用例名）：不能算 PASS。
  const dir = await makeRedGreenProject()
  await writeFile(join(dir, 'tests/run.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "FAIL $f"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  await commit(dir, 'chore: file-level runner')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/new.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await commit(dir, 'fix(core): T-001 file-level only')
  const fileOnly = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(fileOnly.verdict, 'RED_GREEN_AMBIGUOUS', JSON.stringify(fileOnly))
  assert.match(fileOnly.reason, /文件级|归到新增测试/)

  // 2b) 基线本来就有文件级失败 + 新加一个天然会过的测试 → 应是 FAIL_NOT_RED，不能被拖成 ambiguous。
  const dir2 = await makeRedGreenProject()
  await writeFile(join(dir2, 'tests/old.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 2)\n")
  await writeFile(join(dir2, 'tests/run.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "FAIL $f"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(dir2, 'tests/run.sh'), 0o755)
  await commit(dir2, 'test(core): T-001 preexisting file-level failure')
  const start2 = (await gitText(dir2, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir2, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir2, 'tests/new.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await commit(dir2, 'fix(core): T-001 trivial test')
  const notRed = await verifyTests({ root: dir2, startSha: start2, testCmd: 'bash tests/run.sh .', timeoutSec: 120, redGreen: true })
  assert.equal(notRed.verdict, 'FAIL_NOT_RED', JSON.stringify(notRed))
  await rm(dir, { recursive: true, force: true })
  await rm(dir2, { recursive: true, force: true })
}

/** 造一个「红转绿无法归因」的基线项目：裸用例名 runner + 有两个断言的旧测试。 */
async function makeAmbiguousBase() {
  const dir = await makeRedGreenProject()
  await writeFile(join(dir, 'tests/old.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\nassert.equal(2, 2)\n")
  await writeFile(join(dir, 'tests/run.sh'), [
    '#!/bin/bash',
    'out=0',
    'for f in tests/*.test.mjs; do',
    '  [ -e "$f" ] || continue',
    '  node "$f" || { echo "✖ ${f##*/} failed"; out=1; }',
    'done',
    'exit $out',
    '',
  ].join('\n'))
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  await commit(dir, 'test(core): T-001 seed old test')
  return dir
}

/** 交付：改弱旧测试（净少一条断言）+ 两个新测试（裸名 runner）+ 修实现。 */
async function applyAmbiguousDelivery(dir) {
  await writeFile(join(dir, 'tests/old.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/one.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await writeFile(join(dir, 'tests/two.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  return commit(dir, 'fix(core): T-001 two tests bare runner')
}

/** 第 4 轮第 1、4、9 条：AMBIGUOUS 不跳门禁、计入自动失败且只给一次机会。 */
async function testRedGreenAmbiguousFlow() {
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const dir = await makeAmbiguousBase()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  let data = await store.load()
  addTasks(data.backlog, [{ title: '红转绿歧义', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const sha = await applyAmbiguousDelivery(dir)
  const res = await acceptReport({
    store, config,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
      CHANGES: 'src/value.js tests/one.test.mjs tests/two.test.mjs tests/old.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '—', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '歧义 + 改弱。',
    }),
  })
  // T-032：未说明的改弱记验收失败（不再是「测试改动需确认」决策），歧义并进同一份 problems。
  assert.equal(res.action, 'retry_or_stop', JSON.stringify(res))
  assert.equal(res.status, '待开始', JSON.stringify(res))
  assert.ok(res.problems.some(p => /测试改动未说明/.test(p) && /断言净减少/.test(p)), JSON.stringify(res.problems))
  assert.ok(res.problems.some(p => /先红后绿验收无法判定/.test(p)), JSON.stringify(res.problems))
  data = await store.load()
  assert.equal(data.backlog.decisions.filter(d => d.task === 'T-001').length, 0, '改弱 + 歧义不该再挂两张决策单')
  const t = data.backlog.tasks[0]
  assert.match(t.note, /自动失败×1/, 'AMBIGUOUS 必须计入自动失败次数')
  assert.doesNotMatch(t.note, /自动失败×2/)

  // 第二次：已经给过一次机会 → 直接按不通过处理（自动失败×2 → 阻塞），不再转待决策。
  const dir2 = await makeAmbiguousBase()
  const store2 = new TaskStore(dir2, { stateDir: '.dsh/tasks' })
  await store2.init()
  data = await store2.load()
  addTasks(data.backlog, [{ title: '红转绿歧义再来', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿；自动失败×1：上次无法判定；先红后绿待决策（2026-01-01）：上次无法判定' }])
  await store2.saveBacklog(data.backlog)
  const claim2 = await claimTask({ store: store2, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const sha2 = await applyAmbiguousDelivery(dir2)
  const res2 = await acceptReport({
    store: store2, config,
    reportText: reportBlock({
      NONCE: claim2.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim2.startSha, COMMITS: sha2,
      CHANGES: 'src/value.js tests/one.test.mjs tests/two.test.mjs tests/old.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '—', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '第二次歧义。',
    }),
  })
  assert.notEqual(res2.status, '待决策', JSON.stringify(res2))
  assert.equal(res2.action, 'retry_or_stop', JSON.stringify(res2))
  await rm(dir, { recursive: true, force: true })
  await rm(dir2, { recursive: true, force: true })
}

/**
 * T-031：歧义路径的计数 / 状态 / 文档三处口径一致。
 * - 首次歧义写「自动失败×N」时同步计一次无进展，循环 / 看门狗才看得到这次停摆；
 * - 第二次不再转「待决策」，按 task-admin 写的 `FAIL_NOT_RED` 记失败（累计两次 → 阻塞并登记人工阻塞）。
 */
async function testRedGreenAmbiguousNoProgress() {
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const dir = await makeAmbiguousBase()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await startLoop({ store, config, max: 5, hours: 8 })
  let data = await store.load()
  addTasks(data.backlog, [{ title: '红转绿歧义计无进展', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const sha = await applyAmbiguousDelivery(dir)
  const res = await acceptReport({
    store, config,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
      CHANGES: 'src/value.js tests/one.test.mjs tests/two.test.mjs tests/old.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: 'tests/old.test.mjs：旧断言依赖已下线的分支', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '首次歧义。',
    }),
  })
  assert.equal(res.status, '待决策', JSON.stringify(res))
  assert.equal((await store.readSession()).noprog, 1, '首次歧义记了自动失败就必须同时计一次无进展')
  data = await store.load()
  assert.match(data.backlog.tasks[0].note, /自动失败×1/)
  await rm(dir, { recursive: true, force: true })

  // 第二次：已经给过一次机会 → 按 FAIL_NOT_RED 记失败（自动失败×2 → 阻塞），与 task-admin 写的失败态一致。
  const dir2 = await makeAmbiguousBase()
  const store2 = new TaskStore(dir2, { stateDir: '.dsh/tasks' })
  await store2.init()
  await startLoop({ store: store2, config, max: 5, hours: 8 })
  data = await store2.load()
  addTasks(data.backlog, [{ title: '红转绿歧义再来', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿；自动失败×1：上次无法判定；先红后绿待决策（2026-01-01）：上次无法判定' }])
  await store2.saveBacklog(data.backlog)
  const claim2 = await claimTask({ store: store2, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const sha2 = await applyAmbiguousDelivery(dir2)
  const res2 = await acceptReport({
    store: store2, config,
    reportText: reportBlock({
      NONCE: claim2.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim2.startSha, COMMITS: sha2,
      CHANGES: 'src/value.js tests/one.test.mjs tests/two.test.mjs tests/old.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: 'tests/old.test.mjs：旧断言依赖已下线的分支', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '第二次歧义。',
    }),
  })
  assert.equal(res2.status, '阻塞', '第二次歧义按 FAIL_NOT_RED 记失败，累计两次转阻塞')
  assert.equal(res2.action, 'retry_or_stop', JSON.stringify(res2))
  assert.equal((await store2.readSession()).noprog, 1, '第二次歧义同样计一次无进展')
  const after2 = await store2.load()
  assert.match(after2.backlog.tasks[0].note, /自动失败×2/)
  assert.ok(after2.backlog.blockers.some(b => b.task === 'T-001' && /连续验收失败 2 次/.test(b.desc)), JSON.stringify(after2.backlog.blockers))
  await rm(dir2, { recursive: true, force: true })
}

/**
 * T-033：TEST_CMD 的 cd 越出工作区 → `UNVERIFIABLE`（不可验证），不再判歧义、不占那唯一一次机会。
 * - 交付运行通过：进「待验证」并标「⚠ 机器无法核对」（不默认通过），不计自动失败、不挂决策单；
 * - 交付运行本身就红：转「待决策」让人判断是否既有失败，同样不计自动失败；
 * - 两种都不写「先红后绿待决策」，真正的歧义仍然保有唯一一次人工判定机会。
 */
async function testRedGreenCdOutsideUnverifiable() {
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const outsideCmd = dir => `cd ${shellQuote(dir)} && bash tests/run.sh .`

  // 1) 交付运行通过、基线跑不进工作区：待验证 + hold，不计失败也不占歧义额度。
  const dir = await makeRedGreenProject()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  let data = await store.load()
  addTasks(data.backlog, [{ title: 'cd 越界不可验证', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 1)\n")
  const sha = await commit(dir, 'test(core): T-001 green with current code')
  const res = await acceptReport({
    store, config,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
      CHANGES: 'tests/regression.test.mjs', TEST_CMD: outsideCmd(dir),
      TEST_RESULT: '基线 — → 交付后 1 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'cd 越出工作区。',
    }),
  })
  assert.equal(res.test.verdict, 'UNVERIFIABLE', JSON.stringify(res.test))
  assert.equal(res.status, '待验证', JSON.stringify(res))
  assert.equal(res.action, 'await_user', JSON.stringify(res))
  data = await store.load()
  let task = data.backlog.tasks.find(t => t.id === 'T-001')
  const firstNote = task.note
  assert.doesNotMatch(firstNote, /自动失败×/, firstNote)
  assert.doesNotMatch(firstNote, /先红后绿待决策/, firstNote)
  assert.match(firstNote, /⚠ 机器无法核对/, firstNote)
  assert.equal(verifyState(task).hold, true, '机器无法核对必须不默认通过')
  assert.equal(data.backlog.decisions.filter(d => d.task === 'T-001').length, 0, '不可验证不该挂决策单')

  // 2) 交付运行本身就红：转待决策让人判断，仍不计自动失败、不占歧义额度。
  const dir2 = await makeRedGreenProject()
  const store2 = new TaskStore(dir2, { stateDir: '.dsh/tasks' })
  await store2.init()
  data = await store2.load()
  addTasks(data.backlog, [{ title: 'cd 越界交付有失败', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿' }])
  await store2.saveBacklog(data.backlog)
  const claim2 = await claimTask({ store: store2, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir2, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir2, 'tests/value.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 3)\n")
  const sha2 = await commit(dir2, 'feat(core): T-001 fix with failing test')
  const res2 = await acceptReport({
    store: store2, config,
    reportText: reportBlock({
      NONCE: claim2.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim2.startSha, COMMITS: sha2,
      CHANGES: 'src/value.js tests/value.test.mjs', TEST_CMD: outsideCmd(dir2),
      TEST_RESULT: '基线 — → 交付后 0 passed, 1 failed；既有失败：—',
      TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'cd 越出工作区且交付有失败。',
    }),
  })
  assert.equal(res2.test.verdict, 'UNVERIFIABLE', JSON.stringify(res2.test))
  assert.ok(res2.test.failures.length, JSON.stringify(res2.test))
  assert.equal(res2.status, '待决策', JSON.stringify(res2))
  assert.equal(res2.action, 'ask_user', JSON.stringify(res2))
  data = await store2.load()
  task = data.backlog.tasks.find(t => t.id === 'T-001')
  assert.doesNotMatch(task.note, /自动失败×/, task.note)
  assert.doesNotMatch(task.note, /先红后绿待决策/, task.note)
  assert.ok(data.backlog.decisions.some(d => d.task === 'T-001' && /cd 越出工作区|无法核对/.test(d.question)), JSON.stringify(data.backlog.decisions))

  // 3) 不占歧义额度：把第 1 步留下的备注带到新任务上，真正的歧义仍然是第一次 → 待决策。
  const dir3 = await makeAmbiguousBase()
  const store3 = new TaskStore(dir3, { stateDir: '.dsh/tasks' })
  await store3.init()
  data = await store3.load()
  addTasks(data.backlog, [{ title: '歧义额度未被占用', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: firstNote.replace(/^验收：[^；]*；?/, '') }])
  await store3.saveBacklog(data.backlog)
  const claim3 = await claimTask({ store: store3, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const sha3 = await applyAmbiguousDelivery(dir3)
  const res3 = await acceptReport({
    store: store3, config,
    reportText: reportBlock({
      NONCE: claim3.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim3.startSha, COMMITS: sha3,
      CHANGES: 'src/value.js tests/one.test.mjs tests/two.test.mjs tests/old.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: 'tests/old.test.mjs：旧断言依赖已下线的分支', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '真正的歧义。',
    }),
  })
  assert.equal(res3.status, '待决策', '不可验证不消耗歧义额度，真正的歧义仍只给一次人工判定机会')
  data = await store3.load()
  assert.match(data.backlog.tasks[0].note, /自动失败×1/)
  assert.match(data.backlog.tasks[0].note, /先红后绿待决策/)
  await rm(dir, { recursive: true, force: true })
  await rm(dir2, { recursive: true, force: true })
  await rm(dir3, { recursive: true, force: true })
}

/**
 * T-032：未说明的测试改弱记验收失败，不再单独挂「测试改动需确认」决策；与歧义同时出现时
 * 合成同一条失败（一张单、只计一次自动失败），problems 里要能看到改弱原因。
 */
async function testWeakeningUnexplainedSingleFailure() {
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }

  // 1) 歧义 + 未说明的改弱：一条失败，零决策单。
  const dir = await makeAmbiguousBase()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  let data = await store.load()
  addTasks(data.backlog, [{ title: '歧义 + 改弱未说明', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh .', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const sha = await applyAmbiguousDelivery(dir)
  const res = await acceptReport({
    store, config,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
      CHANGES: 'src/value.js tests/one.test.mjs tests/two.test.mjs tests/old.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '—', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh .（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh .',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '歧义 + 改弱。',
    }),
  })
  assert.equal(res.action, 'retry_or_stop', JSON.stringify(res))
  assert.equal(res.status, '待开始', JSON.stringify(res))
  assert.ok(res.problems.some(p => /测试改动未说明/.test(p) && /断言净减少/.test(p)), JSON.stringify(res.problems))
  assert.ok(res.problems.some(p => /先红后绿验收无法判定/.test(p)), JSON.stringify(res.problems))
  data = await store.load()
  assert.equal(data.backlog.decisions.length, 0, '改弱 + 歧义只该记失败，不该再挂决策单')
  const note = data.backlog.tasks[0].note
  assert.equal((note.match(/自动失败×/g) || []).length, 1, note)
  await rm(dir, { recursive: true, force: true })

  // 2) 没有歧义、测试全绿，但改弱没写说明 → 同样记失败（而不是转待决策）。
  const dir2 = await makeRepo()
  const store2 = new TaskStore(dir2, { stateDir: '.dsh/tasks' })
  await store2.init()
  await writeFile(join(dir2, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    assert 2\n')
  await commit(dir2, 'chore: base tests')
  data = await store2.load()
  addTasks(data.backlog, [{ title: '改弱未说明', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh tests' }])
  await store2.saveBacklog(data.backlog)
  const claim2 = await claimTask({ store: store2, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir2, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    pass\n')
  const sha2 = await commit(dir2, 'test(core): T-001 weaken without explanation')
  const res2 = await acceptReport({
    store: store2, config,
    reportText: reportBlock({
      NONCE: claim2.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim2.startSha, COMMITS: sha2,
      CHANGES: 'tests/test_old.py', TEST_CMD: 'bash tests/run.sh tests',
      TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh tests（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh tests',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '改弱未说明。',
    }),
  })
  assert.equal(res2.action, 'retry_or_stop', JSON.stringify(res2))
  assert.equal(res2.status, '待开始', JSON.stringify(res2))
  assert.ok(res2.problems.some(p => /测试改动未说明/.test(p) && /断言净减少/.test(p)), JSON.stringify(res2.problems))
  data = await store2.load()
  assert.equal(data.backlog.decisions.length, 0, JSON.stringify(data.backlog.decisions))
  assert.match(data.backlog.tasks[0].note, /自动失败×1/)
  await rm(dir2, { recursive: true, force: true })
}

/** 第 4 轮第 6 条：TEST_CMD 里当参数传的源码不能被 overlay 进基线。 */
async function testRedGreenEntryOnlyOverlay() {
  const dir = await makeRedGreenProject()
  await writeFile(join(dir, 'run-check.sh'), '#!/bin/bash\nnode tests/old.test.mjs\n')
  await chmod(join(dir, 'run-check.sh'), 0o755)
  await writeFile(join(dir, 'tests/old.test.mjs'), '// old\n')
  await commit(dir, 'chore: add root runner')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/x.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  await writeFile(join(dir, 'run-check.sh'), '#!/bin/bash\nnode tests/x.test.mjs || { echo "FAILED tests/x.test.mjs::x"; exit 1; }\n')
  await chmod(join(dir, 'run-check.sh'), 0o755)
  await commit(dir, 'fix(core): T-001 runner takes source as arg')
  const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash run-check.sh tests/x.test.mjs src/value.js', timeoutSec: 120, redGreen: true })
  assert.equal(res.verdict, 'PASS', JSON.stringify(res))
  await rm(dir, { recursive: true, force: true })
}

/**
 * T-030：参数位上的源码即使带 shebang / 可执行位也不算 runner，不能 overlay 进基线。
 * 盖进去等于基线带着修复跑：真回归会被判成「基线就绿」（假 FAIL_NOT_RED），天然会过的测试又会糊成假绿。
 */
async function testRedGreenShebangArgNotOverlay() {
  // 1) 参数位传带 shebang 的源码 + 真回归测试：基线仍用旧源码 → 新测试要红 → PASS。
  const dir = await makeRedGreenProject()
  await writeFile(join(dir, 'src/cli.mjs'), '#!/usr/bin/env node\nexport const value = 1\n')
  await chmod(join(dir, 'src/cli.mjs'), 0o755)
  await commit(dir, 'chore(T-001): add shebang source')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir, 'src/cli.mjs'), '#!/usr/bin/env node\nexport const value = 2\n')
  await chmod(join(dir, 'src/cli.mjs'), 0o755)
  await writeFile(join(dir, 'tests/cli.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/cli.mjs'\nassert.equal(value, 2)\n")
  await commit(dir, 'fix(core): T-001 fix + shebang source as arg')
  const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh . src/cli.mjs', timeoutSec: 120, redGreen: true })
  assert.equal(res.verdict, 'PASS', JSON.stringify(res))
  assert.ok(res.redgreen.attributed.includes('tests/cli.test.mjs::cli'), JSON.stringify(res.redgreen))
  await rm(dir, { recursive: true, force: true })

  // 2) 同一个 shebang 源码 + 天然会过的测试：仍是 FAIL_NOT_RED，不能因为参数位的源码被盖进去就变绿。
  const dir2 = await makeRedGreenProject()
  await writeFile(join(dir2, 'src/cli.mjs'), '#!/usr/bin/env node\nexport const value = 1\n')
  await chmod(join(dir2, 'src/cli.mjs'), 0o755)
  await commit(dir2, 'chore(T-001): add shebang source')
  const start2 = (await gitText(dir2, ['rev-parse', 'HEAD'])).trim()
  await writeFile(join(dir2, 'src/cli.mjs'), '#!/usr/bin/env node\nexport const value = 2\n')
  await chmod(join(dir2, 'src/cli.mjs'), 0o755)
  await writeFile(join(dir2, 'tests/trivial.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  await commit(dir2, 'fix(core): T-001 trivial test + shebang source as arg')
  const res2 = await verifyTests({ root: dir2, startSha: start2, testCmd: 'bash tests/run.sh . src/cli.mjs', timeoutSec: 120, redGreen: true })
  assert.equal(res2.verdict, 'FAIL_NOT_RED', JSON.stringify(res2))
  await rm(dir2, { recursive: true, force: true })
}

/** 验收流：标了「验收方式：红转绿」时天然会过的测试被拒，换成真回归测试后进待验证。 */
async function testRedGreenAcceptFlow() {
  const dir = await makeRedGreenProject()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '红转绿验收', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.match(claim.prompt, /红转绿/)
  let cur = await store.readCurrent()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  const sha = await commit(dir, 'feat(core): T-001 fix with trivial test')
  const report = reportBlock({
    NONCE: cur.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: cur.start_sha, COMMITS: sha,
    CHANGES: 'src/value.js tests/regression.test.mjs', TEST_CMD: 'bash tests/run.sh .',
    TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '先红后绿：天然会过的测试。',
  })
  const rejected = await acceptReport({ store, reportText: report, rollback: false, config })
  assert.equal(rejected.test.verdict, 'FAIL_NOT_RED', JSON.stringify(rejected.test))
  assert.equal(rejected.status, '待开始')
  let after = await store.load()
  assert.match(after.backlog.tasks[0].note, /先红后绿验收不通过/)
  // 换成真回归测试后同一任务重交 → 待验证（新基线已含上次的 fix：这次再改一版实现，测试要在新基线上红）
  const t = after.backlog.tasks[0]
  await claimTask({ store, backlog: after.backlog, task: t, mode: 'manual', dirtyPaths: [] })
  cur = await store.readCurrent()
  await writeFile(join(dir, 'src/value.js'), 'export const value = 3\n')
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 3)\n")
  const sha2 = await commit(dir, 'test(core): T-001 real regression test')
  const report2 = reportBlock({
    NONCE: cur.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: cur.start_sha, COMMITS: sha2,
    CHANGES: 'src/value.js tests/regression.test.mjs', TEST_CMD: 'bash tests/run.sh .',
    TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '先红后绿：真回归测试。',
  })
  const accepted = await acceptReport({ store, reportText: report2, rollback: false, config })
  assert.equal(accepted.status, '待验证', JSON.stringify(accepted.test))
  after = await store.load()
  assert.match(after.backlog.tasks[0].note, /先红后绿已核对/)
  await rm(dir, { recursive: true, force: true })
}

/** 标记必须冻结：worker 派发后删掉「验收方式：红转绿」，门禁仍然生效。 */
async function testRedGreenDefinitionFrozen() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: init')
  let data = await store.load()
  addTasks(data.backlog, [{ title: '红转绿冻结', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  // v2 旧记录（没有 redGreen 字段）升级后不误报篡改
  const v2def = { title: '红转绿冻结', acceptance: 'bash tests/run.sh', priority: 'P1', autoAccept: false, externalVerification: '' }
  assert.equal(definitionDrift({ task: 'T-001', nonce: 'legacy2', def_v: 2, definition: v2def, definition_hash: definitionHashV2(v2def) }, data.backlog.tasks[0], { root: dir }), null, 'v2 记录升级后不应误报')
  // 标记参与指纹：删掉它就会被发现
  assert.notEqual(definitionHash({ ...v2def, redGreen: true }), definitionHash({ ...v2def, redGreen: false }))
  // 标记写在换行 / 句号后也要认（reviewer 复现 8：不能因为换行就静默关掉门禁）
  assert.equal(redGreenMode('验收：bash tests/run.sh\n验收方式：红转绿'), true)
  assert.equal(redGreenMode('验收：x。验收方式：红转绿'), true)
  assert.equal(redGreenMode('验收：x；补充：验收方式：红转绿'), false)
  let claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.equal(claim.current.def_v, 3)
  assert.equal(claim.current.definition.redGreen, true)
  const cur = await store.readCurrent()
  let b = (await store.load()).backlog
  b.tasks[0].note = b.tasks[0].note.replace(/；?验收方式：红转绿/, '')
  await store.saveBacklog(b)
  data = await store.load()
  const drift = definitionDrift(cur, data.backlog.tasks[0], { root: dir })
  assert.ok(drift?.changed.some(c => c.key === 'redGreen'), JSON.stringify(drift))
  // 门禁用冻结值：note 里已经没有标记，仍然算开着
  assert.equal(frozenRedGreen(cur, data.backlog.tasks[0].note, { root: dir }), true)
  // 恢复定义后标记回到 backlog
  restoreDefinition(data.backlog.tasks[0], drift.frozen)
  assert.match(data.backlog.tasks[0].note, /验收方式：红转绿/)

  // 第 4 轮第 5 条：进程重启（内存冻结值丢失）后，把 current.json 降级成自洽的 v2 记录 + 删掉备注标记。
  // 可信锚点是调度员派发时记下、验收时传回的 definition_hash（不经 worker）；run.log 不再当锚点。
  _clearFrozenDefinitions()
  const dispatchedHash = cur.definition_hash
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  const sha = await commit(dir, 'test(core): T-001 v2 downgrade attempt')
  const curNow = await store.readCurrent()
  const fakeV2 = { title: curNow.title, acceptance: 'bash tests/run.sh', priority: 'P1', autoAccept: false, externalVerification: '' }
  await store.writeCurrent({ ...curNow, def_v: 2, definition: fakeV2, definition_hash: definitionHashV2(fakeV2) })
  const b2 = (await store.load()).backlog
  b2.tasks[0].note = b2.tasks[0].note.replace(/；?验收方式：红转绿/, '')
  await store.saveBacklog(b2)
  const downgraded = await acceptReport({
    store,
    config,
    expectedHash: dispatchedHash,
    reportText: reportBlock({
      NONCE: curNow.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: curNow.start_sha, COMMITS: sha,
      CHANGES: 'tests/regression.test.mjs', TEST_CMD: 'bash tests/run.sh .',
      TEST_RESULT: '基线 0 passed, 0 failed → 交付后 0 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
      ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
      DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'v2 降级尝试。',
    }),
  })
  assert.notEqual(downgraded.action, 'auto_accept', JSON.stringify(downgraded))
  assert.ok(downgraded.drift?.tampered, JSON.stringify(downgraded.drift))
  assert.match(downgraded.drift.reason, /指纹|降级/)
  await store.clearCurrent()
  await rm(dir, { recursive: true, force: true })
}

/**
 * T-029：重启后把 current.json 降级成 v1 形状（删 def_v / definition / definition_hash）并删掉备注里的
 * 「验收方式：红转绿」。不能因为「没有指纹 = 旧版记录」就返回 null —— 否则删几个 JSON 字段就能把先红后绿
 * 门禁静默关掉。派发日志里同一 nonce 的 CLAIM 行留着派发时的指纹，据此判篡改并挂起，不自动验收。
 */
async function testRedGreenLegacyDowngrade() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: init')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [{ title: '红转绿降级', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  assert.equal(claim.current.definition.redGreen, true)
  assert.match(claim.current.definition_hash, /^[0-9a-f]{16}$/)
  const dispatchedHash = claim.current.definition_hash

  // 模拟插件重启：进程内存里的冻结副本没了，只剩 worker 能改的文件。
  _clearFrozenDefinitions()
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  const sha = await commit(dir, 'test(core): T-001 trivial test')
  const cur = await store.readCurrent()
  const legacy = { ...cur }
  delete legacy.def_v
  delete legacy.definition
  delete legacy.definition_hash
  await store.writeCurrent(legacy)
  const b = (await store.load()).backlog
  b.tasks[0].note = b.tasks[0].note.replace(/；?验收方式：红转绿/, '')
  await store.saveBacklog(b)
  assert.doesNotMatch((await store.load()).backlog.tasks[0].note, /红转绿/, '备注标记已删掉')

  // 派发日志是唯一留下的锚点：它证明这次派发写过指纹。
  assert.equal(await claimRecordedDefinitionHash(store, legacy), dispatchedHash)
  assert.equal(await claimRecordedDefinitionHash(store, { ...legacy, nonce: 'deadbeef' }), dispatchedHash, '连 nonce 一起改也绕不过去')
  assert.equal(await claimRecordedDefinitionHash(store, { task: 'T-009', nonce: 'oldver1' }), '', '真·旧版记录没有派发日志锚点')
  assert.equal(definitionDrift({ task: 'T-009', nonce: 'oldver1' }, { title: 'x', note: '验收：y' }, { root: dir, recordedHash: '' }), null, '真·旧版记录仍按兼容口径不做比对')
  assert.ok(definitionDrift(legacy, b.tasks[0], { root: dir, recordedHash: dispatchedHash })?.tampered)

  // 调度员忘了传 definition_hash、tool 层也因缺 current.definition_hash 没拦住 → 必须仍判篡改、不自动验收。
  const report = reportBlock({
    NONCE: cur.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: cur.start_sha, COMMITS: sha,
    CHANGES: 'tests/regression.test.mjs', TEST_CMD: 'bash tests/run.sh .',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '仅新增 1 个用例', GATE: '自查，无高风险',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '降级 current 后重交。',
  })
  const res = await acceptReport({ store, config, reportText: report })
  assert.notEqual(res.action, 'auto_accept', JSON.stringify(res))
  assert.equal(res.status, '待验证', JSON.stringify(res.status))
  assert.ok(res.drift?.tampered, JSON.stringify(res.drift))
  assert.match(res.drift.reason, /降级|派发记录/)
  data = await store.load()
  assert.ok(data.backlog.decisions.some(d => d.task === 'T-001' && /任务定义在派发后被改动/.test(d.question)), JSON.stringify(data.backlog.decisions))
  assert.match(data.backlog.tasks[0].note, /⚠ 任务定义派发后被改动/)
  assert.match(await readFile(store.runLogPath, 'utf8'), /T-001 \| DEFINITION_DRIFT \|/)
  await store.clearCurrent()
  await rm(dir, { recursive: true, force: true })
}

/** 真实 runner（pytest）端到端：失败 id 形如 tests/test_x.py::test_y，能精确归属；同文件旧失败不能背书。 */
async function testRedGreenPytest() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-rg-py-'))
  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(join(dir, 'tests'), { recursive: true })
  await writeFile(join(dir, 'src/value.py'), 'VALUE = 1\n')
  await writeFile(join(dir, 'tests/test_value.py'), 'from src.value import VALUE\n\ndef test_value():\n    assert VALUE == 1\n')
  await sh(dir, 'git init -q && git config user.name t && git config user.email t@t')
  const start = await commit(dir, 'init')
  // 真回归测试：基线上 FAILED tests/test_value.py::test_value
  await writeFile(join(dir, 'src/value.py'), 'VALUE = 2\n')
  await writeFile(join(dir, 'tests/test_value.py'), 'from src.value import VALUE\n\ndef test_value():\n    assert VALUE == 2  # 修复后的取值\n')
  await writeFile(join(dir, 'pytest.ini'), '[pytest]\naddopts = -q\npython_files = test_*.py\n')
  await commit(dir, 'fix value + pytest config')
  const good = await verifyTests({ root: dir, startSha: start, testCmd: 'python3 -m pytest tests -q', timeoutSec: 120, redGreen: true })
  assert.equal(good.verdict, 'PASS', JSON.stringify(good))
  assert.ok(good.redgreen.attributed.includes('tests/test_value.py::test_value'), JSON.stringify(good.redgreen))

  // 同文件里有原本就失败的旧用例时，追加一个天然会过的新用例不能算红。
  const dir2 = await mkdtemp(join(tmpdir(), 'dsh-ts-rg-py2-'))
  await mkdir(join(dir2, 'src'), { recursive: true })
  await mkdir(join(dir2, 'tests'), { recursive: true })
  await writeFile(join(dir2, 'src/value.py'), 'VALUE = 1\n')
  await writeFile(join(dir2, 'tests/test_old.py'), 'def test_old():\n    assert False, "OLD_BREAKAGE"\n')
  await writeFile(join(dir2, 'tests/test_value.py'), 'from src.value import VALUE\n\ndef test_value():\n    assert VALUE == 1\n')
  await sh(dir2, 'git init -q && git config user.name t && git config user.email t@t')
  const start2 = await commit(dir2, 'init with old failure')
  // 只在「已有旧失败」的那个文件末尾追加天然会过的用例：没有测试断言这次修复，也没有改实现。

  await writeFile(join(dir2, 'tests/test_old.py'), 'def test_old():\n    assert False, "OLD_BREAKAGE"\n\ndef test_trivial():\n    assert True\n')
  await commit(dir2, 'fix + trivial test')
  const pre = await verifyTests({ root: dir2, startSha: start2, testCmd: 'python3 -m pytest tests -q', timeoutSec: 120, redGreen: true })
  assert.equal(pre.verdict, 'FAIL_NOT_RED', JSON.stringify(pre))
  assert.match(pre.reason, /没有一条(来自|归属到)新增测试/)
  // 另一个文件里加真能抓住修复的用例（实现改成 2，测试断言 2；基线是 1）→ 既有失败之外有归属，才算过。
  // 同尺寸覆盖 + 同一秒内会命中 Python 的 pyc mtime+size 缓存，这里让实现文件大小也变一下。
  await writeFile(join(dir2, 'src/value.py'), 'VALUE = 2  # 修复后\n')
  await writeFile(join(dir2, 'tests/test_value.py'), 'from src.value import VALUE\n\ndef test_value():\n    assert VALUE == 2  # 回归：修复后应为 2\n')
  await commit(dir2, 'real regression test')
  const preGood = await verifyTests({ root: dir2, startSha: start2, testCmd: 'python3 -m pytest tests -q', timeoutSec: 120, redGreen: true })
  assert.equal(preGood.verdict, 'PASS_PREEXISTING', JSON.stringify(preGood))
  assert.ok(preGood.redgreen.attributed.includes('tests/test_value.py::test_value'), JSON.stringify(preGood.redgreen))
  await rm(dir, { recursive: true, force: true })
  await rm(dir2, { recursive: true, force: true })
}

/** 文件快照模式同样适用：新增测试盖到开工快照上重跑。 */
async function testRedGreenFileMode() {
  const dir = await makeRedGreenProject({ git: false })
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '非 git 红转绿', priority: 'P2', module: 'plain', acceptance: 'bash tests/run.sh', note: '验收方式：红转绿' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.equal(claim.mode, 'file')
  const cur = await store.readCurrent()
  const opts = {
    root: dir, testCmd: 'bash tests/run.sh .', timeoutSec: 60, mode: 'file',
    snapshot: cur.snapshot, stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore,
  }
  await writeFile(join(dir, 'src/value.js'), 'export const value = 2\n')
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nassert.equal(1, 1)\n")
  const bad = await verifyTests({ ...opts, startSha: cur.start_sha, redGreen: true })
  assert.equal(bad.verdict, 'FAIL_NOT_RED', JSON.stringify(bad))
  await writeFile(join(dir, 'tests/regression.test.mjs'), "import assert from 'node:assert'\nimport { value } from '../src/value.js'\nassert.equal(value, 2)\n")
  const good = await verifyTests({ ...opts, startSha: cur.start_sha, redGreen: true })
  assert.equal(good.verdict, 'PASS', JSON.stringify(good))
  assert.equal(good.redgreen.ok, true)
  await rm(dir, { recursive: true, force: true })
}

async function testVerifyAndWeakening() {
  const dir = await makeRepo()
  // tests/run.sh is already pass-through; make a real test file with a failure line and exit 1.
  await writeFile(join(dir, 'tests/run.sh'), '#!/bin/bash\nif [ -f .fail ]; then echo "FAILED tests/test_x.py::test_new"; exit 1; fi\necho "1 passed"\nexit 0\n')
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    assert 1\n')
  const start = await commit(dir, 'baseline tests')
  await writeFile(join(dir, '.fail'), '')
  await commit(dir, 'add failure')
  const v = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
  assert.equal(v.verdict, 'FAIL_NEW', JSON.stringify(v))
  assert.deepEqual(v.failures, ['tests/test_x.py::test_new'])
  await rm(join(dir, '.fail'), { force: true })
  await commit(dir, 'remove failure')
  const v2 = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
  assert.equal(v2.verdict, 'PASS')
  const bad = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh; true', timeoutSec: 60 })
  assert.equal(bad.verdict, 'REJECT_CMD')
  const narrow = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh tests/run.sh', timeoutSec: 60 })
  assert.equal(narrow.verdict, 'PASS', JSON.stringify(narrow))
  // Weakening: remove a test and add skip.
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\nimport pytest\n\n@pytest.mark.skip\ndef test_two():\n    pass\n')
  await commit(dir, 'weaken test')
  const w = await checkTestWeakening({ root: dir, startSha: start })
  assert.ok(w.warnings.some(x => x.includes('消失的用例') || x.includes('skip')), JSON.stringify(w))
  await rm(dir, { recursive: true, force: true })
}

/** 带调用计数的 tests/run.sh：计数文件放在仓库外，用于断言重跑次数且不污染工作区。 */
function countedRunner(counter, body) {
  return `#!/bin/bash\nn=$(cat ${shellQuote(counter)} 2>/dev/null || echo 0)\nn=$((n+1))\necho "$n" > ${shellQuote(counter)}\n${body}\n`
}

async function setRunner(dir, counter, body, message) {
  await writeFile(join(dir, 'tests/run.sh'), countedRunner(counter, body))
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  await commit(dir, message)
}

async function runnerCount(file) {
  return Number((await readFile(file, 'utf8')).trim())
}

const FLAKY_CASE = 'tests/flaky.test.js::flaky_case'
const FLAKY_FAIL = `echo "FAILED ${FLAKY_CASE}"\nexit 1`

/**
 * T-040 flaky 探针：交付版本 ±1 次失败、基线全绿 → FLAKY（failures 为空、flaky 列出用例）。
 * 交付侧第一次重跑就绿时，所有 fresh 失败都已确定是 flaky，不再跑基线重跑与后续轮次。
 */
async function testFlakyProbeClassifies() {
  const leftover = await tmpLeftovers('dsh-ts-base-')
  const dir = await makeRepo()
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
  const delivery = join(tmp, 'delivery')
  const baseline = join(tmp, 'baseline')
  const envLog = join(tmp, 'env')
  // 开工提交（基线）稳定绿，并记录基线跑了几次。
  await setRunner(dir, baseline, 'echo "1 passed"\nexit 0', 'test: stable baseline runner')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  // 交付版本第 1 次红、之后都绿（±1 次失败）；每次运行顺带记下 BASE_ENV 里的 PYTHONDONTWRITEBYTECODE。
  await setRunner(dir, delivery, `echo "PYTHONDONTWRITEBYTECODE=\${PYTHONDONTWRITEBYTECODE:-unset}" >> ${shellQuote(envLog)}\nif [ "$n" -eq 1 ]; then ${FLAKY_FAIL}; fi\necho "1 passed"\nexit 0`, 'feat(core): T-001 flaky-by-one runner')
  const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
  assert.equal(res.verdict, 'FLAKY', JSON.stringify(res))
  assert.deepEqual(res.failures, [])
  assert.deepEqual(res.flaky, [FLAKY_CASE])
  // 交付侧第一次重跑即绿：所有失败键已 flaky，提前收敛，不再跑基线重跑。
  assert.equal(await runnerCount(delivery), 2, '交付侧第一次重跑绿后应停止')
  assert.equal(await runnerCount(baseline), 1, '所有失败键已 flaky 时不再重跑基线')
  // 重跑带 BASE_ENV（PYTHONDONTWRITEBYTECODE=1），首轮保持原环境。
  const envs = (await readFile(envLog, 'utf8')).trim().split('\n')
  assert.deepEqual(envs.slice(1), ['PYTHONDONTWRITEBYTECODE=1'], '重跑必须用 BASE_ENV')
  // 重跑不修改工作区：计数写在仓库外，git status 必须干净。
  assert.equal((await gitText(dir, ['status', '--porcelain'])).trim(), '', '重跑不得修改工作区')
  assert.deepEqual(await leftover(), [], '基线临时工作区必须清理干净')
  await rm(dir, { recursive: true, force: true })
  await rm(tmp, { recursive: true, force: true })
}

/**
 * T-040 稳定语义不变：两边都稳定失败 / 交付稳定失败 + 基线绿 / 交付全绿 仍按原 verdict；
 * 部分 flaky 时 verdict 仍是 FAIL_NEW，failures 只留稳定用例、flaky 单独列出。
 */
async function testFlakyProbeStable() {
  // a) 同一用例在交付与基线上都稳定失败 → PASS_PREEXISTING；fresh 为空时一次都不多跑。
  {
    const dir = await makeRepo()
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
    const delivery = join(tmp, 'delivery')
    const baseline = join(tmp, 'baseline')
    await setRunner(dir, baseline, FLAKY_FAIL, 'test: baseline red')
    const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
    await setRunner(dir, delivery, FLAKY_FAIL, 'fix(core): T-001 still red')
    const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
    assert.equal(res.verdict, 'PASS_PREEXISTING', JSON.stringify(res))
    assert.deepEqual(res.failures, [FLAKY_CASE])
    assert.equal(await runnerCount(delivery), 1, '没有新失败时不应重跑')
    assert.equal(await runnerCount(baseline), 1, '没有新失败时基线只跑一次')
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
  }
  // b) 交付稳定失败、基线稳定绿 → 重跑后仍是 FAIL_NEW。
  {
    const dir = await makeRepo()
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
    const delivery = join(tmp, 'delivery')
    const baseline = join(tmp, 'baseline')
    await setRunner(dir, baseline, 'echo "1 passed"\nexit 0', 'test: baseline green')
    const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
    await setRunner(dir, delivery, FLAKY_FAIL, 'fix(core): T-001 stable red')
    const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
    assert.equal(res.verdict, 'FAIL_NEW', JSON.stringify(res))
    assert.deepEqual(res.failures, [FLAKY_CASE])
    assert.deepEqual(res.flaky, [])
    assert.equal(await runnerCount(delivery), 3, '稳定失败也应重跑 flakyProbe 次后才下结论')
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
  }
  // c) 交付全绿 → PASS（不跑基线、不重跑）。
  {
    const dir = await makeRepo()
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
    const delivery = join(tmp, 'delivery')
    const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
    await setRunner(dir, delivery, 'echo "1 passed"\nexit 0', 'fix(core): T-001 green')
    const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
    assert.equal(res.verdict, 'PASS', JSON.stringify(res))
    assert.equal(await runnerCount(delivery), 1, '全绿时一次都不多跑')
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
  }
  // d) 部分 flaky：稳定用例仍记失败，抖动的那条单独列出。
  {
    const dir = await makeRepo()
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
    const delivery = join(tmp, 'delivery')
    const baseline = join(tmp, 'baseline')
    await setRunner(dir, baseline, 'echo "1 passed"\nexit 0', 'test: baseline green')
    const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
    await setRunner(dir, delivery, `echo "FAILED tests/stable.test.js::stable_case"\nif [ "$n" -eq 1 ]; then echo "FAILED ${FLAKY_CASE}"; fi\nexit 1`, 'fix(core): T-001 partial flaky')
    const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
    assert.equal(res.verdict, 'FAIL_NEW', JSON.stringify(res))
    assert.deepEqual(res.failures, ['tests/stable.test.js::stable_case'])
    assert.deepEqual(res.flaky, [FLAKY_CASE])
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
  }
}

/** T-040 flakyProbe=0：退化为现在的单次比对，一次都不重跑。 */
async function testFlakyProbeDisabled() {
  // 配置归一化：默认 2，0 关闭；空值 / 负数 / 非数字回落默认。
  assert.equal(normalizeConfig({}).flakyProbe, 2)
  assert.equal(normalizeConfig({ flakyProbe: 0 }).flakyProbe, 0)
  assert.equal(normalizeConfig({ flakyProbe: 3 }).flakyProbe, 3)
  assert.equal(normalizeConfig({ flakyProbe: null }).flakyProbe, 2)
  assert.equal(normalizeConfig({ flakyProbe: -1 }).flakyProbe, 2)
  assert.equal(normalizeConfig({ flakyProbe: 'abc' }).flakyProbe, 2)
  const dir = await makeRepo()
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
  const delivery = join(tmp, 'delivery')
  const baseline = join(tmp, 'baseline')
  await setRunner(dir, baseline, 'echo "1 passed"\nexit 0', 'test: baseline green')
  const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  await setRunner(dir, delivery, `if [ "$n" -eq 1 ]; then ${FLAKY_FAIL}; fi\necho "1 passed"\nexit 0`, 'fix(core): T-001 flaky-by-one')
  const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60, flakyProbe: 0 })
  assert.equal(res.verdict, 'FAIL_NEW', JSON.stringify(res))
  assert.deepEqual(res.failures, [FLAKY_CASE])
  assert.equal(res.flaky, undefined, JSON.stringify(res))
  assert.equal(await runnerCount(delivery), 1, 'flakyProbe=0 时不得重跑交付命令')
  assert.equal(await runnerCount(baseline), 1, 'flakyProbe=0 时基线只跑一次')
  await rm(dir, { recursive: true, force: true })
  await rm(tmp, { recursive: true, force: true })
}

/** T-040 兜底：重跑超时 / 重跑输出解析不出失败用例 → FAIL_TIMEOUT / FAIL_UNPARSED，不无限重试。 */
async function testFlakyProbeBounded() {
  // 重跑超时：按 FAIL_TIMEOUT 收手，不再跑后续轮次。
  {
    const dir = await makeRepo()
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
    const delivery = join(tmp, 'delivery')
    const baseline = join(tmp, 'baseline')
    await setRunner(dir, baseline, 'echo "1 passed"\nexit 0', 'test: baseline green')
    const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
    await setRunner(dir, delivery, `if [ "$n" -eq 1 ]; then ${FLAKY_FAIL}; fi\nsleep 5\nexit 1`, 'fix(core): T-001 slow rerun')
    const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 1 })
    assert.equal(res.verdict, 'FAIL_TIMEOUT', JSON.stringify(res))
    assert.match(res.reason, /超时/)
    assert.equal(await runnerCount(delivery), 2, '超时后不得继续重试')
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
  }
  // 重跑退出码非零但解析不出用例：不拿它判 flaky，按 FAIL_UNPARSED 收手。
  {
    const dir = await makeRepo()
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
    const delivery = join(tmp, 'delivery')
    const baseline = join(tmp, 'baseline')
    await setRunner(dir, baseline, 'echo "1 passed"\nexit 0', 'test: baseline green')
    const start = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
    await setRunner(dir, delivery, `if [ "$n" -eq 1 ]; then ${FLAKY_FAIL}; fi\necho boom\nexit 2`, 'fix(core): T-001 unparsable rerun')
    const res = await verifyTests({ root: dir, startSha: start, testCmd: 'bash tests/run.sh', timeoutSec: 60 })
    assert.equal(res.verdict, 'FAIL_UNPARSED', JSON.stringify(res))
    assert.match(res.reason, /没有可识别的失败用例/)
    assert.equal(await runnerCount(delivery), 2, '解析不出失败时不得继续重试')
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
  }
}

/** T-040 验收流：FLAKY 不计自动失败、不进 noprog，备注 / 返回里列出用例名。 */
async function testFlakyAcceptNotAFailure() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: ignore task state')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config: { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3 }, max: 5, hours: 8 })
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'flaky 测试验收', priority: 'P2', module: 'accept', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
  const delivery = join(tmp, 'delivery')
  await setRunner(dir, delivery, `if [ "$n" -eq 1 ]; then ${FLAKY_FAIL}; fi\necho "1 passed"\nexit 0`, 'fix(core): T-001 flaky runner')
  const sha = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  const report = reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 failed（重跑 2 次后 1 次红、2 次绿）',
    TEST_CHANGES: '修改测试脚本', GATE: 'code-reviewer H×0 M×0；security-analyst 未涉及',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—', DERIVED: '—',
    BRIEF: '交付了 flaky 的测试脚本。',
  })
  const res = await acceptReport({ store, reportText: report, rollback: false, config })
  assert.equal(res.test.verdict, 'FLAKY', JSON.stringify(res.test))
  assert.equal(res.status, '待验证', JSON.stringify(res))
  const after = await store.load()
  const task = after.backlog.tasks[0]
  assert.doesNotMatch(task.note || '', /自动失败×/, `flaky 不得计自动失败：${task.note}`)
  assert.match(task.note || '', /机器验收：FLAKY/)
  assert.match(task.note || '', /flaky_case/, '备注要列出 flaky 用例名')
  assert.equal(after.backlog.decisions.length, 0, 'flaky 不该挂待决策')
  assert.equal((await store.readSession()).noprog, 0, 'flaky 不进 noprog')
  assert.ok(res.warnings.some(w => /flaky/.test(w)), JSON.stringify(res.warnings))
  await rm(dir, { recursive: true, force: true })
  await rm(tmp, { recursive: true, force: true })
}

/**
 * T-040 打回补强：FLAKY 的交付运行本身是红的，不能只打告警 —— 进「待验证」时必须带
 * `⚠ flaky 测试` hold（与「机器无法核对」同级），`timeoutDays` 到期不默认通过。
 */
async function testFlakyHoldNoDefaultPass() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: ignore task state')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config: { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3 }, max: 5, hours: 8 })
  let data = await store.load()
  addTasks(data.backlog, [{ title: 'flaky 交付需人工确认', priority: 'P2', module: 'accept', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-ts-flaky-'))
  const delivery = join(tmp, 'delivery')
  await setRunner(dir, delivery, `if [ "$n" -eq 1 ]; then ${FLAKY_FAIL}; fi\necho "1 passed"\nexit 0`, 'fix(core): T-001 flaky runner')
  const sha = (await gitText(dir, ['rev-parse', 'HEAD'])).trim()
  const res = await acceptReport({ store, config, reportText: reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 failed（重跑 2 次后 1 次红、2 次绿）',
    TEST_CHANGES: '修改测试脚本', GATE: 'code-reviewer H×0 M×0；security-analyst 未涉及',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '交付了 flaky 的测试脚本。',
  }) })
  assert.equal(res.test.verdict, 'FLAKY', JSON.stringify(res.test))
  assert.equal(res.status, '待验证', JSON.stringify(res))
  // 调用方要能一眼看出「flaky → 需人工确认」：不是 auto_accept，返回里带 hold / flaky 与明确文案。
  assert.equal(res.action, 'await_user', JSON.stringify(res))
  assert.equal(res.hold, true, JSON.stringify(res))
  assert.deepEqual(res.flaky, [FLAKY_CASE])
  assert.match(res.text, /flaky/, res.text)
  assert.match(res.text, /不默认通过/, res.text)
  assert.match(res.text, /人工确认/, res.text)
  data = await store.load()
  const task = data.backlog.tasks.find(t => t.id === 'T-001')
  assert.match(task.note, /⚠ flaky 测试/, task.note)
  assert.doesNotMatch(task.note, /自动失败×/, task.note)
  const st = verifyState(task, { timeoutDays: 7 })
  assert.equal(st.hold, true, 'flaky 必须不默认通过')
  assert.equal(st.closable, false, 'flaky 不能进到期关闭的候选')
  assert.ok(describeVerifyRows(data.backlog).some(r => r.includes('flaky')), describeVerifyRows(data.backlog).join('\n'))
  // 挂满 7 天 + 预告满 24 小时：hold 住不归档，只在 held 里列出。
  task.note = task.note.replace(/待验证起：\d{4}-\d{2}-\d{2}/, `待验证起：${daysAgo(20)}`)
  task.note = `${task.note}；超时预告：${daysAgo(1)} 00:00`
  await store.saveBacklog(data.backlog)
  const later = await checkVerifyTimeout({ store, nowMs: Date.now() + 25 * 3600 * 1000 })
  assert.ok(later.held.some(h => h.task === 'T-001'), JSON.stringify(later))
  assert.deepEqual(later.closed, [], 'flaky 不能到期默认通过')
  assert.deepEqual(later.decisions, [])
  data = await store.load()
  assert.ok(data.backlog.tasks.some(t => t.id === 'T-001' && t.status === '待验证'), 'flaky 任务必须还留在待验证')
  assert.match(timeoutSummary(later), /flaky/, timeoutSummary(later))
  await rm(dir, { recursive: true, force: true })
  await rm(tmp, { recursive: true, force: true })
}

async function testDecisionAndInbox() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const start = await startLoop({ store, config: { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3 }, max: 5, hours: 8 })
  assert.equal(start.session.active, true)
  const tick0 = await loopTick({ store, config: { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(tick0.action, 'idle')
  await store.writeInbox({ type: 'task', title: '新需求', body: '做一个页面', priority: 'P1', module: 'ui' })
  const merged = await mergeInbox({ store, config: {} })
  assert.equal(merged.tasks.length, 1)
  assert.equal(merged.tasks[0].id, 'T-001')
  const tick = await loopTick({ store, config: { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(tick.action, 'dispatch')
  assert.ok(tick.worker_prompt.includes('task-worker'))
  const cur = await store.readCurrent()
  assert.equal(cur.task, 'T-001')
  const report = `=== TASK-AUTO REPORT ===
NONCE: ${cur.nonce}
RESULT: NEEDS_DECISION
TASK: T-001
START_SHA: ${cur.start_sha}
COMMITS: —
TEST_CMD: —
TEST_RESULT: —
TEST_CHANGES: —
GATE: —
ACCEPTANCE: —
ASSUMPTIONS: —
DECISION: 选 A 还是 B / A（推荐）改现有接口，代价 1 天 / B 新开接口，代价 3 天
BLOCKER: —
DERIVED: —
BRIEF:
需要拍板。
=== END REPORT ===`
  const res = await acceptReport({ store, reportText: report, rollback: false, config: { testTimeoutSec: 900, maxDerivedPerParent: 3, maxDerivedDepth: 2 } })
  assert.equal(res.status, '待决策')
  assert.equal(res.action, 'ask_user')
  const data = await store.load()
  assert.equal(data.backlog.decisions.length, 1)
  assert.match(data.backlog.decisions[0].question, /选 A 还是 B/)
  const stop = await stopLoop({ store, reason: 'test' })
  assert.equal(stop.session.active, false)
  await rm(dir, { recursive: true, force: true })
}

async function testFileModeHappy() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '非 git 交付', priority: 'P1', module: 'plain', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.equal(claim.mode, 'file')
  assert.match(claim.prompt, /文件快照/)
  assert.match(claim.prompt, /不要执行 git/)
  const cur = await store.readCurrent()
  assert.equal(cur.mode, 'file')
  assert.match(cur.snapshot, /snapshots\/T-001-/)
  await writeFile(join(dir, 'demo.txt'), 'demo\n')
  await writeFile(join(dir, 'tests/run.sh'), '#!/bin/bash\necho "3 passed"\nexit 0\n')
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  const report = `=== TASK-AUTO REPORT ===
NONCE: ${cur.nonce}
RESULT: DONE
TASK: T-001
START_SHA: ${cur.start_sha}
COMMITS: —
CHANGES: demo.txt tests/run.sh
TEST_CMD: bash tests/run.sh
TEST_RESULT: 基线 2 passed, 0 failed → 交付后 3 passed, 0 failed；既有失败：—
TEST_CHANGES: 仅新增 1 个用例
GATE: 自查，无高风险
ACCEPTANCE: bash tests/run.sh（来源：backlog）
ASSUMPTIONS: —
DECISION: —
BLOCKER: —
DERIVED: —
BRIEF:
非 git 目录交付完成。
=== END REPORT ===`
  const res = await acceptReport({ store, reportText: report, rollback: false, config })
  assert.equal(res.code, 'ACCEPTED')
  assert.equal(res.status, '待验证')
  assert.equal(res.mode, 'file')
  assert.ok(res.changed.includes('demo.txt'))
  assert.ok(res.changed.includes('tests/run.sh'))
  assert.ok(await pathExists(cur.snapshot))
  const after = await store.load()
  await confirmTask(store, after.backlog, after.backlog.tasks.find(t => t.id === 'T-001'), { conclusion: '非 git 通过', gate: 'PASS' })
  assert.equal(await pathExists(cur.snapshot), false)
  await rm(dir, { recursive: true, force: true })
}

async function testFileModeFailNew() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '非 git 失败', priority: 'P1', module: 'plain', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  const cur = await store.readCurrent()
  await writeFile(join(dir, 'tests/run.sh'), '#!/bin/bash\necho "FAILED tests/test_x.py::test_new"\nexit 1\n')
  await chmod(join(dir, 'tests/run.sh'), 0o755)
  const report = `=== TASK-AUTO REPORT ===
NONCE: ${cur.nonce}
RESULT: DONE
TASK: T-001
START_SHA: ${cur.start_sha}
COMMITS: —
TEST_CMD: bash tests/run.sh
TEST_RESULT: 基线 2 passed, 0 failed → 交付后 0 passed, 1 failed
TEST_CHANGES: 修改测试脚本
GATE: —
ACCEPTANCE: bash tests/run.sh
ASSUMPTIONS: —
DECISION: —
BLOCKER: —
DERIVED: —
BRIEF: 测试失败。
=== END REPORT ===`
  const res = await acceptReport({ store, reportText: report, rollback: false, config })
  assert.equal(res.test.verdict, 'FAIL_NEW', JSON.stringify(res.test))
  assert.equal(res.status, '待开始')
  assert.equal(cur.id, undefined)
  await rm(dir, { recursive: true, force: true })
}

async function testFileModeWeakeningAndRollback() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [
    { title: '改弱检测', priority: 'P2', module: 'plain', acceptance: 'bash tests/run.sh' },
    { title: '回滚检测', priority: 'P2', module: 'plain', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  let cur = await store.readCurrent()
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\nimport pytest\n\n@pytest.mark.skip\ndef test_two():\n    pass\n')
  const report = `=== TASK-AUTO REPORT ===
NONCE: ${cur.nonce}
RESULT: DONE
TASK: T-001
START_SHA: ${cur.start_sha}
COMMITS: —
TEST_CMD: bash tests/run.sh .
TEST_RESULT: 2 passed
TEST_CHANGES: 删了一个用例
GATE: —
ACCEPTANCE: bash tests/run.sh
ASSUMPTIONS: —
DECISION: —
BLOCKER: —
DERIVED: —
BRIEF: 改测试。
=== END REPORT ===`
  const res = await acceptReport({ store, reportText: report, rollback: false, config })
  assert.ok(res.weaken.warnings.some(w => w.includes('skip')), JSON.stringify(res.weaken))
  assert.ok(res.weaken.warnings.some(w => w.includes('断言净减少')), JSON.stringify(res.weaken))
  await store.clearCurrent()
  // second task: explicit rollback restores the snapshot
  const data2 = await store.load()
  const second = data2.backlog.tasks.find(t => t.id === 'T-002')
  const claim2 = await claimTask({ store, backlog: data2.backlog, task: second, mode: 'manual', dirtyPaths: [] })
  cur = await store.readCurrent()
  await writeFile(join(dir, 'scratch.txt'), 'junk\n')
  await writeFile(join(dir, 'README.md'), 'broken\n')
  const failReport = `=== TASK-AUTO REPORT ===
NONCE: ${cur.nonce}
RESULT: FAILED
TASK: T-002
START_SHA: ${cur.start_sha}
COMMITS: —
TEST_CMD: bash tests/run.sh
TEST_RESULT: —
TEST_CHANGES: —
GATE: —
ACCEPTANCE: —
ASSUMPTIONS: —
DECISION: —
BLOCKER: 故意失败
DERIVED: —
BRIEF: 回滚测试。
=== END REPORT ===`
  const rolled = await acceptReport({ store, reportText: failReport, rollback: true, config })
  assert.match(rolled.rollbackInfo, /已恢复开工快照/)
  assert.equal(await readFile(join(dir, 'README.md'), 'utf8'), 'plain project\n')
  await rm(join(dir, 'scratch.txt'), { force: true })
  await rm(dir, { recursive: true, force: true })
}

async function testHaltResumeRequeue() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: 'H 任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config, max: 5, hours: 8 })
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'dispatch')
  const halted = await haltLoop({ store })
  assert.match(halted.text, /保留/)
  assert.equal((await store.readCurrent()).phase, 'halted')
  const resumed = await resumeHalted({ store, config })
  assert.equal(resumed.action, 'dispatch')
  const cur = await store.readCurrent()
  assert.equal(cur.phase, 'running')
  assert.notEqual(cur.nonce, tick.current.nonce)
  await haltLoop({ store })
  const requeued = await requeueHalted({ store })
  assert.equal(requeued.action, 'requeued')
  assert.equal(await store.readCurrent(), null)
  const after = await store.load()
  assert.equal(after.backlog.tasks[0].status, '待开始')
  assert.match(after.backlog.tasks[0].note, /叫停断点/)
  await rm(dir, { recursive: true, force: true })
}

/** T-022：默认只提醒 —— 有脏文件时 tick 返回文本带提醒，但仍照常派发（脏文件进开工基线）。 */
async function testDispatchDirtyTreeWarn() {
  const dir = await makeRepo()
  await writeFile(join(dir, '.gitignore'), '.dsh/tasks/\n')
  await commit(dir, 'ignore task state')
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '脏文件提醒', priority: 'P2', module: '调度', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  await writeFile(join(dir, 'wip.txt'), 'local wip\n')
  // 已跟踪文件的改动排在第一条（` M README.md`）：顺带回归 dirtyPaths 不能吃掉状态码前的空格。
  await writeFile(join(dir, 'README.md'), 'local edit\n')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config, max: 5, hours: 8 })
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'dispatch', JSON.stringify(tick))
  assert.match(tick.text, /未提交改动/)
  assert.match(tick.text, /README\.md/)
  assert.match(tick.text, /wip\.txt/)
  assert.match(tick.text, /requireCleanTree=true/)
  assert.deepEqual(tick.current.dirty, ['README.md', 'wip.txt'])
  assert.match(tick.worker_prompt, /开工时的脏文件[\s\S]*wip\.txt/)
  await rm(dir, { recursive: true, force: true })
}

/** T-022：requireCleanTree=true 时有脏文件就不派发，把待派发任务挂「待决策」；清理 + 答复后恢复。 */
async function testDispatchDirtyTreeRequireClean() {
  const dir = await makeRepo()
  await writeFile(join(dir, '.gitignore'), '.dsh/tasks/\n')
  await commit(dir, 'ignore task state')
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [
    { title: '脏文件拦截 A', priority: 'P2', module: '调度', acceptance: 'bash tests/run.sh' },
    { title: '脏文件拦截 B', priority: 'P2', module: '调度', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  await writeFile(join(dir, 'wip.txt'), 'local wip\n')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, maxDerivedPerParent: 3, maxDerivedDepth: 2, requireCleanTree: true }
  await startLoop({ store, config, max: 5, hours: 8 })
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'decision', JSON.stringify(tick))
  assert.equal(await store.readCurrent(), null)
  assert.match(tick.text, /未派发/)
  assert.match(tick.text, /待决策/)
  assert.match(tick.text, /wip\.txt/)
  let after = await store.load()
  assert.equal(after.backlog.decisions.length, 1)
  assert.match(after.backlog.decisions[0].question, /未提交改动/)
  assert.match(after.backlog.decisions[0].options, /A（推荐）/)
  assert.equal(after.backlog.tasks.find(t => t.id === 'T-001').status, '待决策')
  // 同一状况下再 tick：不派发，也不给下一个任务重复挂一条
  const again = await loopTick({ store, config })
  assert.equal(again.action, 'decision', JSON.stringify(again))
  assert.match(again.text, /还没答复/)
  after = await store.load()
  assert.equal(after.backlog.decisions.length, 1)
  assert.equal(after.backlog.tasks.find(t => t.id === 'T-002').status, '待开始')
  // 清理工作区 + 答复后恢复派发
  await rm(join(dir, 'wip.txt'))
  const routed = await routeDecision(store, after.backlog, 'T-001', 'A（推荐）清理后继续')
  assert.equal(routed.action, 'answer')
  const tick2 = await loopTick({ store, config })
  assert.equal(tick2.action, 'dispatch', JSON.stringify(tick2))
  assert.equal(tick2.task.id, 'T-001')
  assert.doesNotMatch(tick2.text, /未提交改动/)
  await rm(dir, { recursive: true, force: true })
}

async function testVerifyTimeoutConfig() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const path = join(dir, '.dsh/tasks/backlog.md')
  const text = await readFile(path, 'utf8')
  assert.match(text, /\*\*待验证超时：\*\* 7 天/)
  // 旧 backlog 没有这一行 → 按 7 天（向后兼容）。
  assert.equal(timeoutDaysOf({ text: '# 空 backlog\n' }), 7)
  await writeFile(path, text.replace(/\*\*待验证超时：\*\*[^\n]*\n/, ''))
  assert.equal(timeoutDaysOf((await store.load()).backlog), 7)
  // `0` 关闭默认通过。
  await writeFile(path, text.replace(/\*\*待验证超时：\*\*[^\n]*/, '**待验证超时：** 0 天'))
  const data = await store.load()
  assert.equal(timeoutDaysOf(data.backlog), 0)
  assert.equal(verifyState('待验证起：2020-01-01', { timeoutDays: 0, nowMs: Date.now() }).disabled, true)
  assert.equal(verifyState('待验证起：2020-01-01；默认通过：否', { timeoutDays: 7 }).hold, true)
  await rm(dir, { recursive: true, force: true })
}

async function testVerifyTimeoutPass() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2, maxNoprog: 3 }
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '到期默认通过', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: '标记不默认通过', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: '提交不可达', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'feature.txt'), 'ok\n')
  const sha = await commit(dir, 'feat(core): T-001 timeout')
  const res = await acceptReport({
    store,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha,
      COMMITS: sha, TEST_CMD: 'bash tests/run.sh',
      TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '仅新增 1 个用例',
      GATE: 'code-reviewer H×0 M×0；跳过 —',
      ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
      ASSUMPTIONS: '—',
      VERIFY: 'bash tests/run.sh → 打开 /demo 看输出',
      DECISION: '—', BLOCKER: '—', DERIVED: '—',
      BRIEF: '交付完成。',
    }),
    config,
  })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  data = await store.load()
  const t1 = data.backlog.tasks.find(t => t.id === 'T-001')
  assert.match(t1.note, /待验证起：\d{4}-\d{2}-\d{2}/)
  assert.match(t1.note, /怎么验：bash tests\/run\.sh → 打开 \/demo 看输出/)
  t1.note = t1.note.replace(/待验证起：\d{4}-\d{2}-\d{2}/, `待验证起：${daysAgo(6)}`)
  const t2 = data.backlog.tasks.find(t => t.id === 'T-002')
  t2.status = '待验证'
  t2.note = `验收：bash tests/run.sh；待验证起：${daysAgo(20)}；怎么验：bash tests/run.sh；默认通过：否`
  const t3 = data.backlog.tasks.find(t => t.id === 'T-003')
  t3.status = '待验证'
  t3.note = `验收：bash tests/run.sh；自动交付（${daysAgo(6)}）：commits deadbeef；待验证起：${daysAgo(6)}；怎么验：bash tests/run.sh`
  await store.saveBacklog(data.backlog)

  // 到期前 1 天：状态里能看到「明天默认通过」，但还没写预告。
  const rows = describeVerifyRows(data.backlog)
  assert.ok(rows.some(r => r.includes('明天默认通过')), rows.join('\n'))
  const statusText = buildStatusReport({ ...data, current: null, session: null }, { verifyRows: rows })
  assert.match(statusText, /明天默认通过/)

  // loop tick 在合并 inbox 之后自动做到期检查。
  await startLoop({ store, config, max: 5, hours: 8 })
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'idle', JSON.stringify(tick))
  assert.match(tick.text, /明天默认通过/)
  const first = tick.timeout
  assert.deepEqual(first.closed, [])
  assert.ok(first.announced.some(a => a.task === 'T-001'), JSON.stringify(first))
  assert.ok(first.held.some(h => h.task === 'T-002'), JSON.stringify(first))
  const dueLog = await store.logTail(40)
  assert.ok(dueLog.some(l => l.includes('T-001 | VERIFY_DUE')), dueLog.join('\n'))
  data = await store.load()
  assert.match(data.backlog.tasks.find(t => t.id === 'T-001').note, /超时预告：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)

  // 满 24 小时：T-001 提交仍在分支 → 默认通过；T-003 提交不可达 → 待决策；T-002 hold 不动。
  const later = await checkVerifyTimeout({ store, nowMs: Date.now() + 25 * 3600 * 1000 })
  assert.ok(later.closed.some(c => c.task === 'T-001'), JSON.stringify(later))
  assert.ok(later.decisions.some(d => d.task === 'T-003'), JSON.stringify(later))
  data = await store.load()
  assert.equal(data.backlog.tasks.some(t => t.id === 'T-001'), false)
  assert.ok(data.backlog.tasks.some(t => t.id === 'T-002' && t.status === '待验证'))
  assert.ok(data.backlog.tasks.some(t => t.id === 'T-003' && t.status === '待验证'))
  assert.ok(data.backlog.decisions.some(d => d.task === 'T-003' && d.question.includes('交付提交')))
  const progress = await store.readProgress()
  assert.match(progress, /### T-001/)
  assert.match(progress, /关闭方式：\*\* 超时默认通过（7 天无人打回）/)
  const tail = await store.logTail(60)
  assert.ok(tail.some(l => l.includes('TIMEOUT_PASS')), tail.join('\n'))
  assert.ok(tail.some(l => l.includes('TIMEOUT_HOLD')), tail.join('\n'))
  await rm(dir, { recursive: true, force: true })
}

async function testVerifyTimeoutCatchUp() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '错过预告直接归档', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: 'hold 不动', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: '刚到期只预告', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  await writeFile(join(dir, 'catchup.txt'), 'ok\n')
  const sha = await commit(dir, 'feat(core): T-001 catchup')
  data = await store.load()
  const t1 = data.backlog.tasks.find(t => t.id === 'T-001')
  t1.status = '待验证'
  t1.note = `验收：bash tests/run.sh；自动交付（${daysAgo(10)}）：commits ${sha}；待验证起：${daysAgo(10)}；怎么验：bash tests/run.sh`
  const t2 = data.backlog.tasks.find(t => t.id === 'T-002')
  t2.status = '待验证'
  t2.note = `验收：bash tests/run.sh；待验证起：${daysAgo(10)}；怎么验：bash tests/run.sh；默认通过：否`
  const t3 = data.backlog.tasks.find(t => t.id === 'T-003')
  t3.status = '待验证'
  t3.note = `验收：bash tests/run.sh；待验证起：${daysAgo(7)}；怎么验：bash tests/run.sh`
  await store.saveBacklog(data.backlog)

  const queue = verifyQueue(data.backlog)
  assert.equal(queue.auto.length, 2)
  assert.equal(queue.manual.length, 1)
  assert.equal(queue.overdue.length, 1)

  const first = await checkVerifyTimeout({ store })
  assert.ok(first.closed.some(c => c.task === 'T-001'), JSON.stringify(first))
  assert.ok(first.caught_up.some(c => c.task === 'T-001'), JSON.stringify(first))
  assert.ok(first.held.some(h => h.task === 'T-002'), JSON.stringify(first))
  assert.ok(first.announced.some(a => a.task === 'T-003'), JSON.stringify(first))
  const log = await store.logTail(40)
  assert.ok(log.some(l => /T-001 \| VERIFY_CATCHUP/.test(l)), log.join('\n'))
  assert.ok(log.some(l => /T-001 \| TIMEOUT_PASS/.test(l)), log.join('\n'))

  data = await store.load()
  assert.equal(data.backlog.tasks.some(t => t.id === 'T-001'), false)
  assert.ok(data.backlog.tasks.some(t => t.id === 'T-002' && t.status === '待验证'))
  const left3 = data.backlog.tasks.find(t => t.id === 'T-003')
  assert.ok(left3 && left3.status === '待验证')
  assert.match(left3.note, /超时预告：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  assert.doesNotMatch(left3.note, /（补课）/)

  const text = buildStatusReport({ ...data, current: null, session: null }, {
    verifyRows: describeVerifyRows(data.backlog),
    verifySummary: verifyQueue(data.backlog),
  })
  assert.match(text, /可默认通过 1 条/)
  assert.match(text, /需人工 1 条：T-002/)
  assert.match(text, /dsh-task --pass/)
  await rm(dir, { recursive: true, force: true })
}

async function testManualVerifyHold() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [{ title: '老报告交付', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'feature.txt'), 'v1\n')
  const sha = await commit(dir, 'feat(core): T-001 old report')
  const res = await acceptReport({
    store,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha,
      COMMITS: sha, TEST_CMD: 'bash tests/run.sh',
      TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '未改动测试', GATE: '自查', ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
      ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '老报告格式。',
    }),
    config,
  })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  data = await store.load()
  let task = data.backlog.tasks.find(t => t.id === 'T-001')
  // 老报告没有 VERIFY 字段：怎么验留「待补」，向后兼容。
  assert.match(task.note, /怎么验：—（待补/)
  await store.writeInbox({ type: 'decision', ref: 'T-001', body: '别默认通过，我要亲自看' })
  const merged = await mergeInbox({ store, config: {} })
  assert.equal(merged.decisions[0].action, 'hold', JSON.stringify(merged))
  data = await store.load()
  task = data.backlog.tasks.find(t => t.id === 'T-001')
  assert.equal(task.status, '待验证')
  assert.match(task.note, /默认通过：否/)
  assert.doesNotMatch(task.note, /超时预告/)
  const rows = describeVerifyRows(data.backlog)
  assert.ok(rows.some(r => r.includes('不默认通过')), rows.join('\n'))
  // 重交时旧子句被替换（旧日期/旧迹象不能沿用），步骤最多 3 条并用 → 连接。
  const restamped = stampVerifyEntry(`${task.note}；后续迹象：无，建议先看`, { steps: 'curl http://localhost/x/health → 看 200', date: '2026-01-02' })
  assert.match(restamped, /待验证起：2026-01-02/)
  assert.doesNotMatch(restamped, /后续迹象/)
  assert.match(restamped, /默认通过：否/) // 需求方的长期偏好不因重交丢失
  assert.equal((restamped.match(/待验证起：/g) || []).length, 1)
  assert.equal(normalizeVerifySteps('a;b；c · d'), 'a → b → c')
  await rm(dir, { recursive: true, force: true })
}

async function testAutoAcceptRules() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  // 任务池初始化改的 .gitignore 属于基线，不能算进 worker 的交付改动。
  await commit(dir, 'chore: ignore task state')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '只改测试的任务', priority: 'P1', module: 'tests', acceptance: 'bash tests/run.sh' },
    { title: '免验 P3 任务', priority: 'P3', module: 'core', acceptance: 'bash tests/run.sh', note: '验收方式：自动' },
    { title: '手动单步任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh', note: '验收方式：自动' },
  ])
  await store.saveBacklog(data.backlog)
  const fields = (id, nonce, startSha, sha, extra = {}) => ({
    NONCE: nonce, RESULT: 'DONE', TASK: id, START_SHA: startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh',
    TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
    TEST_CHANGES: '仅新增 1 个用例',
    GATE: 'code-reviewer H×0 M×0', ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
    ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh → 看输出',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: '交付完成。',
    ...extra,
  })

  // 规则 a：只改了测试 → 直接归档
  let claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    assert 1\n\ndef test_three():\n    assert 3\n')
  let sha = await commit(dir, 'test(tests): T-001 add case')
  let res = await acceptReport({ store, reportText: reportBlock(fields('T-001', claim.nonce, claim.startSha, sha, { TEST_CMD: 'bash tests/run.sh tests/test_old.py' })), config })
  assert.equal(res.status, '已完成', JSON.stringify(res))
  assert.equal(res.action, 'auto_accept')
  assert.equal(res.autoAccept.rule, 'a')
  assert.match(await store.readProgress(), /自动验收（规则 a）/)
  assert.ok((await store.logTail(20)).some(l => l.includes('DONE→已完成（自动验收）')))

  // 规则 b：P2/P3 + note 含「验收方式：自动」+ 验收标准来自 backlog → 直接归档
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-002'), mode: 'auto', dirtyPaths: [] })
  await writeFile(join(dir, 'feature.txt'), 'v2\n')
  sha = await commit(dir, 'feat(core): T-002 auto accept')
  res = await acceptReport({ store, reportText: reportBlock(fields('T-002', claim.nonce, claim.startSha, sha, { CHANGES: 'feature.txt' })), config })
  assert.equal(res.status, '已完成', JSON.stringify(res))
  assert.equal(res.autoAccept.rule, 'b')

  // 手动单步（dispatch=manual）不做自动验收 → 待验证
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-003'), mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'feature2.txt'), 'v3\n')
  sha = await commit(dir, 'feat(core): T-003 manual')
  res = await acceptReport({ store, reportText: reportBlock(fields('T-003', claim.nonce, claim.startSha, sha, { CHANGES: 'feature2.txt' })), config })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  data = await store.load()
  assert.match(data.backlog.tasks.find(t => t.id === 'T-003').note, /待验证起：\d{4}-\d{2}-\d{2}/)
  await rm(dir, { recursive: true, force: true })
}

async function testDerivedP3Security() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [{ title: '父任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'feature.txt'), 'x\n')
  const sha = await commit(dir, 'feat(core): T-001 parent')
  const res = await acceptReport({
    store,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
      TEST_CMD: 'bash tests/run.sh',
      TEST_RESULT: '基线 1 passed, 0 failed → 交付后 1 passed, 0 failed；既有失败：—',
      TEST_CHANGES: '仅新增 1 个用例', GATE: 'code-reviewer',
      ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
      DECISION: '—', BLOCKER: '—',
      DERIVED: [
        '[P2] 补充并发边界测试 | 涉及文件 tests/test_edge.py | 来源 review M1 | 级别 一般',
        '修复鉴权绕过 | 涉及文件 auth/login.py | 来源 review H1 | 级别 安全 Critical | 审查原文 H1 Critical：登录接口可绕过鉴权',
        '补鉴权文档 | 涉及文件 docs/auth.md | 来源 同类缺陷 | 级别 安全 High',
      ],
      BRIEF: '交付并衍生三条。',
    }),
    config,
  })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  assert.equal(res.derived.length, 3, JSON.stringify(res.derived))
  data = await store.load()
  const byTitle = title => data.backlog.tasks.find(t => t.title === title)
  const general = byTitle('补充并发边界测试')
  const security = byTitle('修复鉴权绕过')
  const docs = byTitle('补鉴权文档')
  assert.ok(general && security && docs, JSON.stringify(data.backlog.tasks.map(t => t.title)))
  assert.equal(general.priority, 'P3')
  assert.match(general.note, /AI 衍生 P3，只录不做/)
  assert.equal(security.priority, 'P2') // 安全例外：不高于父任务（P2）
  assert.match(security.note, /安全衍生（Critical），排队/)
  assert.match(security.note, /审查原文：H1 Critical/)
  assert.equal(docs.priority, 'P3') // 来源不是 reviewer finding → 不例外
  assert.match(docs.note, /只录不做/)
  assert.ok(res.derivedNotes.some(n => n.includes('来源不是审查发现编号')), JSON.stringify(res.derivedNotes))
  // 遗留未修的 High/Critical：父任务不默认通过
  const parent = data.backlog.tasks.find(t => t.id === 'T-001')
  assert.match(parent.note, /默认通过：否/)
  assert.match(parent.note, /⚠ 遗留未修 High\/Critical：修复鉴权绕过（安全 Critical）/)
  assert.equal(res.unfixed.length, 2)
  assert.equal(nextTask(data.backlog, data.archived).task.id, security.id)
  // 人工把 P3 衍生任务挪出 P3 表后照常派发（即使 note 里还有只录不做）
  general.priority = 'P1'
  await store.saveBacklog(data.backlog)
  assert.equal(nextTask(data.backlog, data.archived).task.id, general.id)
  await rm(dir, { recursive: true, force: true })
}

async function testBaselineRedDerived() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config, max: 5, hours: 8 })
  const data = await store.load()
  addTasks(data.backlog, [{ title: '基线红任务', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const res = await acceptReport({
    store,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'BASELINE_RED', TASK: 'T-001', START_SHA: claim.startSha,
      COMMITS: '—', TEST_CMD: 'bash tests/run.sh',
      TEST_RESULT: '基线 1 passed, 1 failed（tests/test_old.py::test_two）→ 交付后 —',
      TEST_CHANGES: '—', GATE: '—', ACCEPTANCE: 'bash tests/run.sh（来源：backlog）',
      ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '基线红：tests/test_old.py::test_two',
      DERIVED: '—', BRIEF: '基线红，未动手。',
    }),
    config,
  })
  assert.equal(res.status, '阻塞', JSON.stringify(res))
  const after = await store.load()
  const repair = after.backlog.tasks.find(t => t.title.includes('修复基线失败'))
  assert.ok(repair, JSON.stringify(after.backlog.tasks.map(t => t.title)))
  assert.equal(repair.priority, 'P3')
  assert.match(repair.note, /只录不做/)
  assert.match(repair.note, /来源说明：基线红/)
  assert.equal((await store.readSession()).noprog, 0)
  assert.ok(after.backlog.decisions.some(d => d.question.includes('修复任务')), JSON.stringify(after.backlog.decisions))
  await rm(dir, { recursive: true, force: true })
}

async function testRejectReopenArchived() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '归档后打回', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  await confirmTask(store, data.backlog, data.backlog.tasks[0], { conclusion: '先确认', gate: 'PASS' })
  let progress = await store.readProgress()
  assert.match(progress, /关闭方式：\*\* 需求方确认/)
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, {})
  const reject = tools.find(t => t.name === 'task_reject')
  const res = await reject.execute({ task_id: 'T-001', reason: '用法还是不对' }, {})
  assert.match(res.text, /已重开/)
  const after = await store.load()
  const back = after.backlog.tasks.find(t => t.id === 'T-001')
  assert.ok(back, 'reopened task should be back in backlog')
  assert.equal(back.status, '打回')
  assert.match(back.note, /重开（\d{4}-\d{2}-\d{2}）：原关闭方式 需求方确认/)
  progress = await store.readProgress()
  assert.match(progress, /\*\*重开：\*\*/)
  assert.match(progress, /打回 1 次/)
  await rm(dir, { recursive: true, force: true })
}

async function testNotifyPolicy() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '通知任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }

  const out = join(dir, 'notify.out')
  const script = "require('fs').appendFileSync(process.env.NOTIFY_OUT, process.argv[1] + '|' + process.argv[2] + '\\n')"
  const cmd = `${shellQuote(process.execPath)} -e ${shellQuote(script)}`
  const env = { TASK_NOTIFY: 'on', TASK_NOTIFY_CMD: cmd, NOTIFY_OUT: out }

  // 默认静默：没有显式开关不发，也不碰去重文件。
  assert.equal(notifySettings({}, {}).enabled, false)
  assert.equal(notifySettings({}, { TASK_NOTIFY: '1' }).enabled, true)
  assert.equal(notifySettings({ notify: 'on' }, { TASK_NOTIFY: 'off' }).enabled, false)
  assert.equal(notifySettings({ notify: 'off' }, {}).dedupeSec, 600)
  const silent = await notifyTask({ store, config: store.config, event: 'verify', taskId: 'T-001', detail: 'x', env: {} })
  assert.equal(silent.ok, false)
  assert.equal(silent.skipped, 'disabled')
  assert.equal(await pathExists(out), false)

  // TASK_NOTIFY=off 明确关闭（即使给了命令）。
  const off = await notifyTask({ store, config: store.config, event: 'verify', taskId: 'T-001', detail: 'x', env: { ...env, TASK_NOTIFY: 'off' } })
  assert.equal(off.skipped, 'disabled')
  assert.equal(await pathExists(out), false)

  // 文案：≤100 字，附 `dsh-task -d <ID> "…"` 回复命令；停机用 --status。
  const longMessage = composeNotifyMessage({ event: 'decision', taskId: 'T-001', detail: '很长的说明'.repeat(40) })
  assert.ok([...longMessage].length <= 100, longMessage)
  assert.match(longMessage, /^待决策 T-001：/)
  assert.match(longMessage, /回复：dsh-task -d T-001 "…"/)
  const stopMessage = composeNotifyMessage({ event: 'stop', detail: 'user' })
  assert.match(stopMessage, /^循环停止：user/)
  assert.match(stopMessage, /回复：dsh-task --status/)

  // 开启：注入命令收到标题 + 文案，不弹真实系统通知。
  const sent = await notifyTask({ store, config: store.config, event: 'verify', taskId: 'T-001', detail: '交付完成，请验证', env })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(sent.channel, 'cmd')
  let lines = (await readFile(out, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 1)
  const [title, message] = lines[0].split('|')
  assert.match(title, /^task · /)
  assert.match(message, /^待验证 T-001：交付完成，请验证/)
  assert.match(message, /dsh-task -d T-001 "…"/)

  // 去重：同事件 + 任务 600s 内只发一次；别的任务/事件照发；过了 TTL 再发。
  const dup = await notifyTask({ store, config: store.config, event: 'verify', taskId: 'T-001', detail: 'again', env })
  assert.equal(dup.skipped, 'duplicate')
  assert.equal((await readFile(out, 'utf8')).trim().split('\n').length, 1)
  await notifyTask({ store, config: store.config, event: 'verify', taskId: 'T-002', detail: 'another', env })
  await notifyTask({ store, config: store.config, event: 'decision', taskId: 'T-001', detail: 'need answer', env })
  assert.equal((await readFile(out, 'utf8')).trim().split('\n').length, 3)
  const later = await notifyTask({ store, config: store.config, event: 'verify', taskId: 'T-001', detail: 'after ttl', env, nowMs: Date.now() + 601000 })
  assert.equal(later.ok, true)
  assert.equal((await readFile(out, 'utf8')).trim().split('\n').length, 4)

  // 命令超时：只写 run.log WARN，不抛；失败不记去重键（下一轮可重发）。
  const hang = `${shellQuote(process.execPath)} -e ${shellQuote('setTimeout(() => {}, 60000)')}`
  const slow = await notifyTask({
    store, config: store.config, event: 'blocked', taskId: 'T-003', detail: 'hang',
    env: { TASK_NOTIFY: 'on', TASK_NOTIFY_CMD: hang, TASK_NOTIFY_TIMEOUT_MS: '300' },
  })
  assert.equal(slow.ok, false, JSON.stringify(slow))
  assert.equal(slow.skipped, 'failed')
  assert.match(slow.reason, /timeout/)
  assert.ok((await store.logTail(10)).some(l => l.includes('NOTIFY | WARN')), (await store.logTail(10)).join('\n'))
  const retried = await notifyTask({ store, config: store.config, event: 'blocked', taskId: 'T-003', detail: 'retry', env: { ...env, TASK_NOTIFY_DEDUPE_SEC: '1' } })
  assert.equal(retried.ok, true, JSON.stringify(retried))

  // 接进主流程：任务进待决策 / 循环停止时各发一次（env 开关生效）。
  await rm(join(store.autoDir, 'notified.json'), { force: true })
  const saved = {}
  for (const key of ['TASK_NOTIFY', 'TASK_NOTIFY_CMD', 'NOTIFY_OUT']) {
    saved[key] = process.env[key]
    process.env[key] = key === 'NOTIFY_OUT' ? out : env[key]
  }
  try {
    const loaded = await store.load()
    const claim = await claimTask({ store, backlog: loaded.backlog, task: loaded.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
    const res = await acceptReport({
      store,
      reportText: reportBlock({
        NONCE: claim.nonce, RESULT: 'NEEDS_DECISION', TASK: 'T-001', START_SHA: claim.startSha,
        COMMITS: '—', TEST_CMD: '—', TEST_RESULT: '—', TEST_CHANGES: '—', GATE: '—',
        ACCEPTANCE: '—', ASSUMPTIONS: '—', DECISION: '选 A 还是 B / A（推荐）A / B B',
        BLOCKER: '—', DERIVED: '—', BRIEF: '需要拍板。',
      }),
      config,
    })
    assert.equal(res.status, '待决策')
    assert.equal(res.notify?.ok, true, JSON.stringify(res.notify))
    const after = (await readFile(out, 'utf8')).trim().split('\n')
    assert.ok(after.at(-1).includes('|待决策 T-001：'), after.at(-1))
    await startLoop({ store, config, max: 5, hours: 8 })
    const stopped = await stopLoop({ store, reason: 'test notify' })
    assert.equal(stopped.notify?.ok, true, JSON.stringify(stopped.notify))
    const stoppedLines = (await readFile(out, 'utf8')).trim().split('\n')
    assert.ok(stoppedLines.at(-1).includes('|循环停止：'), stoppedLines.at(-1))
    // 同一轮 stop 再发一次 → 去重。
    const again = await stopLoop({ store, reason: 'test notify' })
    assert.equal(again.notify?.skipped, 'duplicate')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  await rm(dir, { recursive: true, force: true })
}

async function testWatchdogStates() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks', watchdogIdleMin: 30, watchdogSpinMin: 60 })
  await store.init()
  // 清掉 init 改的 .gitignore：否则它一直是「新鲜脏文件」，tree 永远算新的。
  await commit(dir, 'chore: task state ignore')
  const data = await store.load()
  addTasks(data.backlog, [{ title: '看门狗任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, watchdogIdleMin: 30, watchdogSpinMin: 60 }
  await startLoop({ store, config, max: 5, hours: 8 })
  const claimed = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const now = Date.now()
  const old = new Date(now - 120 * 60000)
  let cur = await store.readCurrent()
  cur = { ...cur, started: now - 120 * 60000 }

  // 1) SPIN：输出（run.log）新鲜，但仓库 2 小时没有新提交/文件变化。
  await store.writeCurrent(cur)
  let wd = await inspectWatchdog({ store, config, nowMs: now })
  assert.equal(wd.verdict, 'SPIN', JSON.stringify(wd))
  assert.match(wd.advisory.text, /建议停止/)
  assert.match(wd.advisory.text, /没有新提交\/文件变化/)

  // review_pending 是 worker 特意在等调度员 → 不检测。
  await store.writeCurrent({ ...cur, phase: 'review_pending' })
  assert.equal(await inspectWatchdog({ store, config, nowMs: now }), null)
  await store.writeCurrent(cur)

  // 2) IDLE：输出也 2 小时没增长（把 run.log 里已有事件的记录时间改老）。
  const rawLog = await readFile(store.runLogPath, 'utf8')
  await writeFile(store.runLogPath, rawLog.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z/gm, old.toISOString()))
  wd = await inspectWatchdog({ store, config, nowMs: now })
  assert.equal(wd.verdict, 'IDLE', JSON.stringify(wd))
  assert.ok(wd.outMin >= 119, String(wd.outMin))
  assert.match(wd.advisory.text, /建议 nudge/)

  // 心跳写 WATCHDOG 行：判定 + 两个时长 + worker 最近活动摘要。
  const checked = await checkWatchdog({ store, config, nowMs: now })
  assert.equal(checked.verdict, 'IDLE')
  const tail = await store.logTail(20)
  const line = tail.find(l => l.includes('| WATCHDOG | IDLE |'))
  assert.ok(line, tail.join('\n'))
  assert.match(line, /out=1\d\dm tree=1\d\dm/)
  assert.match(line, /最近活动：/)
  assert.match(line, /CLAIM/)
  // 同一判定 10 分钟内不重复写。
  await checkWatchdog({ store, config, nowMs: now + 60000 })
  assert.equal(((await readFile(store.runLogPath, 'utf8')).match(/\| WATCHDOG \| IDLE \|/g) || []).length, 1)

  // tick 的返回文本带「建议 nudge」（看门狗自己的日志不算输出增长，仍是 IDLE）。
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'waiting')
  assert.equal(tick.watchdog.verdict, 'IDLE', JSON.stringify(tick.watchdog))
  assert.match(tick.text, /建议 nudge/)

  // task_status 也带看门狗建议（只读，不写 WATCHDOG）。
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, config)
  const status = await tools.find(t => t.name === 'task_status').execute({}, {})
  assert.match(status.text, /worker 停滞看门狗/)
  assert.match(status.text, /建议 nudge/)
  assert.equal(status.data.watchdog.verdict, 'IDLE')

  // 3) OK：输出与仓库都刚有变化；恢复后清掉 watchdog 标记。
  await store.writeCurrent({ ...cur, started: Date.now() })
  const okWd = await checkWatchdog({ store, config })
  assert.equal(okWd.verdict, 'OK', JSON.stringify(okWd))
  assert.equal((await store.readCurrent()).watchdog, undefined)
  assert.equal((await inspectWatchdog({ store, config })).verdict, 'OK')
  assert.ok(claimed.prompt.length > 0)

  // 非 git（文件快照模式）也能采集，不报错。
  const plainDir = await makePlainDir()
  const plainStore = new TaskStore(plainDir, { stateDir: '.dsh/tasks', watchdogIdleMin: 30, watchdogSpinMin: 60 })
  await plainStore.init()
  const plainData = await plainStore.load()
  addTasks(plainData.backlog, [{ title: 'plain watchdog', priority: 'P2', module: 'plain', acceptance: 'bash tests/run.sh' }])
  await plainStore.saveBacklog(plainData.backlog)
  await claimTask({ store: plainStore, backlog: plainData.backlog, task: plainData.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const plainSignals = await inspectWatchdog({ store: plainStore, config, nowMs: Date.now() + 5 * 60000 })
  assert.ok(plainSignals, 'plain dir should produce signals')
  assert.equal(plainSignals.verdict, 'OK', JSON.stringify(plainSignals))
  await rm(plainDir, { recursive: true, force: true })
  await rm(dir, { recursive: true, force: true })
}

// 看门狗 nudge → 建议停止 的宽限可配置：watchdogNudgeGraceMin（默认 40，替代写死的 40 分钟）。
async function testWatchdogNudgeGrace() {
  // 阈值与配置归一化：默认 40，非正数 / 非数字回落默认。
  assert.equal(watchdogThresholds({}).nudgeGraceMin, 40)
  assert.equal(watchdogThresholds({ watchdogNudgeGraceMin: 10 }).nudgeGraceMin, 10)
  assert.equal(watchdogThresholds({ watchdogNudgeGraceMin: 0 }).nudgeGraceMin, 40)
  assert.equal(watchdogThresholds({ watchdogNudgeGraceMin: 'abc' }).nudgeGraceMin, 40)
  assert.equal(normalizeConfig({}).watchdogNudgeGraceMin, 40)
  assert.equal(normalizeConfig({ watchdogNudgeGraceMin: 10 }).watchdogNudgeGraceMin, 10)
  assert.equal(normalizeConfig({ watchdogNudgeGraceMin: 0 }).watchdogNudgeGraceMin, 40)

  const base = {
    task: 'T-001', title: '宽限任务', phase: 'running', nonce: '12345678', worker: 'worker-T-001',
    verdict: 'IDLE', stuckMin: 0, outMin: 40, treeMin: 5,
  }
  // 未配置：idle 30 + 宽限 40 = 70 分钟才升级；40 分钟仍只建议 nudge。
  const def = watchdogAdvisory(base, watchdogThresholds({}))
  assert.equal(def.graceMin, 40)
  assert.equal(def.suggestion, '建议 nudge')
  assert.doesNotMatch(def.text, /已超出阈值/)
  // 配置 10：30 + 10 = 40 分钟即建议停止；39 分钟还只 nudge。
  const fast = watchdogThresholds({ watchdogNudgeGraceMin: 10 })
  const at39 = watchdogAdvisory({ ...base, outMin: 39 }, fast)
  assert.equal(at39.suggestion, '建议 nudge')
  assert.doesNotMatch(at39.text, /已超出阈值/)
  assert.match(at39.text, /下一轮给「建议停止」/)
  const at40 = watchdogAdvisory({ ...base, outMin: 40 }, fast)
  assert.equal(at40.graceMin, 10)
  assert.equal(at40.suggestion, '建议停止')
  assert.match(at40.text, /已超出阈值 10 分钟/)
  assert.match(at40.text, /建议停止/)
  // 宽限叠加在 idleMin 上：阈值 20 + 宽限 10 → 30 分钟升级。
  const low = watchdogAdvisory({ ...base, outMin: 30 }, watchdogThresholds({ watchdogIdleMin: 20, watchdogNudgeGraceMin: 10 }))
  assert.equal(low.suggestion, '建议停止')
  assert.match(low.text, /已超出阈值 10 分钟/)

  // 集成：inspectWatchdog 从 config 读到宽限。同一条「45 分钟无输出」的 IDLE，
  // 配置 10 时建议停止，缺省 40 时只建议 nudge。
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks', watchdogIdleMin: 30, watchdogNudgeGraceMin: 10 })
  await store.init()
  await commit(dir, 'chore: task state ignore')
  const data = await store.load()
  addTasks(data.backlog, [{ title: '宽限看门狗任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, watchdogIdleMin: 30, watchdogSpinMin: 60 }
  await startLoop({ store, config, max: 5, hours: 8 })
  await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const now = Date.now()
  const stale = new Date(now - 45 * 60000)
  await store.writeCurrent({ ...(await store.readCurrent()), started: now - 120 * 60000 })
  const rawLog = await readFile(store.runLogPath, 'utf8')
  await writeFile(store.runLogPath, rawLog.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z/gm, stale.toISOString()))
  const fastWd = await inspectWatchdog({ store, config: { ...config, watchdogNudgeGraceMin: 10 }, nowMs: now })
  assert.equal(fastWd.verdict, 'IDLE', JSON.stringify(fastWd))
  assert.equal(fastWd.outMin, 45)
  assert.equal(fastWd.nudgeGraceMin, 10)
  assert.equal(fastWd.advisory.suggestion, '建议停止')
  assert.match(fastWd.advisory.text, /已超出阈值 10 分钟/)
  const defWd = await inspectWatchdog({ store, config, nowMs: now })
  assert.equal(defWd.verdict, 'IDLE')
  assert.equal(defWd.nudgeGraceMin, 40)
  assert.equal(defWd.advisory.suggestion, '建议 nudge')
  assert.doesNotMatch(defWd.advisory.text, /已超出阈值/)
  await rm(dir, { recursive: true, force: true })
}

// T-035：定时心跳的一行判定 dsh-task --tick-check（纯读，见 lib/tickcheck.js）。
async function testTickCheck() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  // init 会改 .gitignore：提交掉，避免它一直是「新鲜脏文件」影响看门狗的仓库时间。
  await commit(dir, 'chore: task state ignore')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3 }

  // 空池、循环未运行：没有可派发的活 → NOOP。
  let res = await tickCheck({ store, config })
  assert.equal(res.action, 'NOOP')
  assert.equal(res.text, 'NOOP')

  // 有可派发任务但没有循环会话 → ACT:循环未运行。
  let data = await store.load()
  addTasks(data.backlog, [{ title: '心跳任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  res = await tickCheck({ store, config })
  assert.equal(res.action, 'ACT')
  assert.equal(res.text, 'ACT:循环未运行（还有可派发任务 T-001）')

  // 循环在跑、worker 正在做、看门狗正常 → NOOP；纯读：状态文件一个都没动。
  await startLoop({ store, config, max: 5, hours: 8 })
  data = await store.load()
  await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const stateFiles = [store.backlogPath, store.progressPath, store.runLogPath, store.sessionPath, store.currentPath]
  const snap = async () => Promise.all(stateFiles.map(async path => {
    try { return [path, (await stat(path)).mtimeMs] } catch { return [path, null] }
  }))
  const before = await snap()
  res = await tickCheck({ store, config })
  assert.equal(res.text, 'NOOP', JSON.stringify(res))
  assert.deepEqual(await snap(), before, 'tick-check 不应写任何状态文件')

  // worker 已交付待验收 → ACT。
  await store.writeCurrent({ ...(await store.readCurrent()), phase: 'review_pending' })
  res = await tickCheck({ store, config })
  assert.equal(res.text, 'ACT:T-001 已交付待验收（phase=review_pending）')

  // inbox 有未合并 → ACT。
  await store.writeInbox({ type: 'task', body: '新需求一条' })
  res = await tickCheck({ store, config })
  assert.match(res.text, /inbox 有 1 条未合并/)
  for (const entry of await store.readInbox()) await store.archiveInbox(entry)

  // 待验证到期（到期前 1 天）→ ACT。
  await store.clearCurrent()
  data = await store.load()
  data.backlog.tasks.push({
    id: 'T-002', title: '待验证任务', module: 'core', status: STATUS.VERIFY, deps: '—', priority: 'P2',
    note: `验收：x；待验证起：${daysAgo(6)}；怎么验：看面板`,
  })
  data.backlog.nextTaskId = 'T-003'
  await store.saveBacklog(data.backlog)
  res = await tickCheck({ store, config })
  assert.match(res.text, /^ACT:待验证到期：T-002（等待 6 天，到期 \d{4}-\d{2}-\d{2}）$/)

  // 标了「默认通过：否」的待验证不催，别的都安静 → NOOP。
  data = await store.load()
  data.backlog.tasks.find(t => t.id === 'T-002').note = '验收：x；默认通过：否；待验证起：2026-12-01；怎么验：看面板'
  await store.saveBacklog(data.backlog)
  res = await tickCheck({ store, config })
  assert.equal(res.text, 'NOOP', JSON.stringify(res))

  // 看门狗有告警（IDLE）→ ACT。
  const now = Date.now()
  const old = new Date(now - 120 * 60000)
  await store.writeCurrent({ task: 'T-001', title: '心跳任务', phase: 'running', started: now - 120 * 60000, worker: 'worker-T-001', nonce: '12345678' })
  const rawLog = await readFile(store.runLogPath, 'utf8')
  await writeFile(store.runLogPath, rawLog.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z/gm, old.toISOString()))
  res = await tickCheck({ store, config, nowMs: now })
  assert.match(res.text, /^ACT:看门狗告警 T-001 IDLE（建议停止）$/)

  await rm(dir, { recursive: true, force: true })
}

const TICK_CLI_PATH = fileURLToPath(new URL('./bin/dsh-task', import.meta.url))

async function testTickCheckCli() {
  const run = (cwd, extra = []) => runProcess(process.execPath, [TICK_CLI_PATH, '--tick-check', ...extra], { cwd, timeoutMs: 60000 })

  // 无 .dsh/tasks：NOOP、退出 0、只有一行、stderr 安静。
  const noPool = await mkdtemp(join(tmpdir(), 'dsh-tick-nopool-'))
  let r = await run(noPool)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout, 'NOOP\n')
  assert.equal(r.stderr, '')

  // 初始化空池同样 NOOP。
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  r = await run(dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout, 'NOOP\n')

  // 有可派发任务 → ACT:<原因>：一行、退出 0。
  const data = await store.load()
  addTasks(data.backlog, [{ title: '心跳任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  r = await run(dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout.trim(), 'ACT:循环未运行（还有可派发任务 T-001）')
  assert.equal(r.stdout.trim().split('\n').length, 1)

  // -C 指到不存在的目录 / 多余参数：前者仍是 NOOP 退出 0，后者按用法错误退出 1。
  r = await run(dir, ['-C', join(noPool, 'nope')])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout, 'NOOP\n')
  r = await run(dir, ['多余参数'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /不接受额外参数/)

  await rm(dir, { recursive: true, force: true })
  await rm(noPool, { recursive: true, force: true })
}

async function testRunLogEvents() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: task state ignore')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config, max: 5, hours: 8 })
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '事件任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: '回滚任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)

  // DISPATCH：claim 派发时。
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'dispatch')
  let log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, /T-001 \| DISPATCH \| auto\/git \| worker=worker-T-001 \| nonce=[0-9a-f]{8}/)

  // 待决策 → DECIDED（task_answer 答复）。
  const cur = await store.readCurrent()
  await acceptReport({
    store,
    reportText: reportBlock({
      NONCE: cur.nonce, RESULT: 'NEEDS_DECISION', TASK: 'T-001', START_SHA: cur.start_sha,
      COMMITS: '—', TEST_CMD: '—', TEST_RESULT: '—', TEST_CHANGES: '—', GATE: '—',
      ACCEPTANCE: '—', ASSUMPTIONS: '—', DECISION: '选 A 还是 B / A（推荐）A / B B',
      BLOCKER: '—', DERIVED: '—', BRIEF: '需要拍板。',
    }),
    config,
  })
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, config)
  await tools.find(t => t.name === 'task_answer').execute({ task_id: 'T-001', answer: '选 A' }, {})
  log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, /T-001 \| DECIDED \| 选 A/)

  // REJECTED（task_reject）。
  await tools.find(t => t.name === 'task_reject').execute({ task_id: 'T-001', reason: '用法还是不对' }, {})
  log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, /T-001 \| REJECTED \| 用法还是不对/)

  // ROLLBACK（task_accept rollback=true 真实回滚 git 提交）。
  data = await store.load()
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-002'), mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'bad.txt'), 'bad\n')
  await commit(dir, 'feat(core): T-002 broken')
  const rolled = await acceptReport({
    store,
    reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'FAILED', TASK: 'T-002', START_SHA: claim.startSha,
      COMMITS: '—', TEST_CMD: '—', TEST_RESULT: '—', TEST_CHANGES: '—', GATE: '—',
      ACCEPTANCE: '—', ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '故意失败', DERIVED: '—', BRIEF: '回滚。',
    }),
    rollback: true,
    config,
  })
  assert.match(rolled.rollbackInfo, /已回滚到/)
  log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, /T-002 \| ROLLBACK \| git \| reset [0-9a-f]{8} \| ref=refs\/task-failed\/T-002-1/)
  assert.equal(await gitText(dir, ['rev-parse', 'HEAD']), claim.startSha.slice(0, 40))
  // 旧日志仍可解析：行格式仍是 `时间 | 文本`，早先没有事件名的行不受影响。
  assert.match(log, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z \| START \| max=5 hours=8$/m)
  await rm(dir, { recursive: true, force: true })
}


/** T-028：派发时把定义指纹写进返回与 run.log；task_accept 不传参也能按派发时指纹验收。 */
async function testDispatchDefinitionHash() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: task state ignore')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config, max: 5, hours: 8 })
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '指纹派发', priority: 'P1', module: '调度', acceptance: 'bash tests/run.sh' },
    { title: '指纹防伪', priority: 'P1', module: '调度', acceptance: 'bash tests/run.sh' },
    { title: '重启兜底', priority: 'P1', module: '调度', acceptance: 'bash tests/run.sh' },
    { title: '单步认领', priority: 'P1', module: '调度', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, config)
  const accept = tools.find(t => t.name === 'task_accept')
  const decisionReport = (id, claim) => reportBlock({
    NONCE: claim.nonce, RESULT: 'NEEDS_DECISION', TASK: id, START_SHA: claim.start_sha,
    COMMITS: '—', TEST_CMD: '—', TEST_RESULT: '—', TEST_CHANGES: '—', GATE: '—',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—',
    DECISION: '选 A 还是 B / A（推荐）A / B B', BLOCKER: '—', DERIVED: '—', BRIEF: '需要拍板。',
  })

  // 1) tick 派发：返回与 run.log 都带派发时的定义指纹，worker prompt 不带
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'dispatch')
  let cur = await store.readCurrent()
  assert.match(cur.definition_hash, /^[0-9a-f]{16}$/)
  assert.equal(tick.definition_hash, cur.definition_hash)
  assert.equal(tick.current.definition_hash, cur.definition_hash)
  assert.ok(tick.text.includes(cur.definition_hash), tick.text)
  assert.ok(!tick.worker_prompt.includes(cur.definition_hash), 'prompt 不把指纹暴露给 worker')
  let log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, new RegExp(`T-001 \\| DISPATCH \\| auto/git \\| worker=worker-T-001 \\| nonce=${cur.nonce} \\| start=[0-9a-f]+ \\| def=${cur.definition_hash}`))

  // 2) 不传 definition_hash：按进程内派发时冻结的副本验收（不再白拒一次）
  let res = await accept.execute({ report: decisionReport('T-001', cur) }, {})
  assert.notEqual(res.data.code, 'DEFINITION_HASH_REQUIRED', res.text)
  assert.equal(res.data.definition_hash_source, 'memory')
  assert.equal(res.data.status, '待决策')

  // 3) 指纹照样防伪：改窄验收标准 + 伪造 current.json，不传参也拦住
  const tick2 = await loopTick({ store, config })
  assert.equal(tick2.action, 'dispatch', JSON.stringify(tick2))
  assert.equal(tick2.task.id, 'T-002')
  cur = await store.readCurrent()
  const b = (await store.load()).backlog
  b.tasks.find(t => t.id === 'T-002').note = '验收：能跑就行'
  await store.saveBacklog(b)
  const forged = taskDefinition(b.tasks.find(t => t.id === 'T-002'))
  await store.writeCurrent({ ...cur, definition: forged, definition_hash: definitionHash(forged) })
  res = await accept.execute({ report: decisionReport('T-002', cur) }, {})
  assert.equal(res.data.definition_hash_source, 'memory')
  assert.equal(res.data.status, '待决策')
  data = await store.load()
  const t2 = data.backlog.decisions.find(d => d.task === 'T-002' && /任务定义在派发后被改动/.test(d.question))
  assert.ok(t2, JSON.stringify(data.backlog.decisions))
  assert.match(t2.options, /无法自动恢复/, '指纹记录本身被改过时不自动恢复，等人核对')
  assert.match(data.backlog.tasks.find(t => t.id === 'T-002').note, /验收：能跑就行/, '不静默改回，保留现场')
  assert.match(await readFile(store.runLogPath, 'utf8'), /T-002 \| DEFINITION_DRIFT \|/)

  // 4) 插件进程重启（内存副本丢失）后不传参拒绝验收；显式传回指纹可继续
  const tick3 = await loopTick({ store, config })
  assert.equal(tick3.action, 'dispatch', JSON.stringify(tick3))
  assert.equal(tick3.task.id, 'T-003')
  cur = await store.readCurrent()
  _clearFrozenDefinitions()
  res = await accept.execute({ report: decisionReport('T-003', cur) }, {})
  assert.equal(res.data.code, 'DEFINITION_HASH_REQUIRED')
  assert.match(res.text, /重新派发/)
  assert.equal((await store.readCurrent()).phase, 'running', '拒绝验收不改任务状态')
  res = await accept.execute({ report: decisionReport('T-003', cur), definition_hash: tick3.definition_hash }, {})
  assert.equal(res.data.definition_hash_source, 'dispatcher')
  assert.equal(res.data.status, '待决策')

  // 5) task_pick 单步派发也返回定义指纹并写进 run.log
  const pick = tools.find(t => t.name === 'task_pick')
  const picked = await pick.execute({ task_id: 'T-004' }, {})
  assert.match(picked.data.definition_hash, /^[0-9a-f]{16}$/)
  log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, new RegExp(`T-004 \\| DISPATCH \\| pick/git \\| worker=worker-T-004 \\| nonce=[0-9a-f]{8} \\| def=${picked.data.definition_hash}`))
  _clearFrozenDefinitions()
  await rm(dir, { recursive: true, force: true })
}

async function testDecisionRouting() {
  // JS 的 \b 接不上中文：「通过」必须按通过处理，不能被当成打回。
  for (const t of ['通过', '通过，可以合入', '通过，没有问题', '没问题', '确认', 'OK', 'LGTM', '可以', '好的 👍']) assert.ok(isPassAnswer(t), t)
  for (const t of ['不通过', '打回：文案不对', '通过不了', '选 B', 'okay不行', '好的，先别默认通过，我要亲自看',
    '可以再优化下按钮间距', '确认一下 Safari 下是否正常', 'OK 不过文案要改', '通过了吗？']) assert.ok(!isPassAnswer(t), t)
  for (const t of ['通过，没有问题', 'lgtm, the failing test is fixed', '无问题']) assert.ok(!isRejectAnswer(t), t)

  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [
    { title: '待验证任务', priority: 'P2', module: 'core', acceptance: 'x' },
    { title: '待开始任务', priority: 'P2', module: 'core', acceptance: 'x' },
    { title: '进行中任务', priority: 'P2', module: 'core', acceptance: 'x' },
  ])
  data.backlog.tasks[0].status = '待验证'
  data.backlog.tasks[2].status = '进行中'
  await store.saveBacklog(data.backlog)
  await store.writeInbox({ type: 'decision', ref: 'T-001', body: '通过' })
  await store.writeInbox({ type: 'decision', ref: 'T-002', body: '通过' })
  await store.writeInbox({ type: 'decision', ref: 'T-003', body: '打回：别做了' })
  const merged = await mergeInbox({ store, config: {} })
  assert.equal(merged.errors.length, 0, JSON.stringify(merged.errors))
  assert.equal(merged.merged.length, 3)
  const after = await store.load()
  assert.ok(!after.backlog.tasks.some(t => t.id === 'T-001'), 'T-001 应按「通过」归档')
  assert.match(after.progress, /### T-001 .*[\s\S]*关闭方式：\*\* 需求方确认/)
  const t2 = after.backlog.tasks.find(t => t.id === 'T-002')
  assert.equal(t2.status, '待开始')
  assert.doesNotMatch(t2.note, /需求方/, '过期「通过」不应写备注')
  const t3 = after.backlog.tasks.find(t => t.id === 'T-003')
  assert.equal(t3.status, '进行中', '进行中的任务不能被 inbox 打回清掉')
  assert.match(t3.note, /需求方答复（\d{4}-\d{2}-\d{2}，inbox）：打回：别做了/)
  assert.deepEqual(Object.fromEntries(merged.decisions.map(d => [d.task, d.action])), { 'T-001': 'confirm', 'T-002': 'stale', 'T-003': 'note' })
  const log = await readFile(store.runLogPath, 'utf8')
  assert.match(log, /T-001 \| DECIDED \| inbox\/confirm/)
  assert.doesNotMatch(log, /T-002 \| DECIDED/)
  // 已归档 + 非打回 → 跳过；已归档 + 打回 → 重开
  let routed = await routeDecision(store, after.backlog, 'T-001', '好的')
  assert.equal(routed.action, 'stale')
  routed = await routeDecision(store, after.backlog, 'T-001', '打回：漏了一个入口')
  assert.equal(routed.action, 'reopen')
  assert.equal(routed.task.status, '打回')
  // 重开后的 T-001 改回待验证，继续测待验证分支
  const b2 = (await store.load()).backlog
  b2.tasks.find(t => t.id === 'T-001').status = '待验证'
  await store.saveBacklog(b2)
  // 待验证：「好的，先别默认通过」→ hold；提问 → 只记备注；选项答复 + 待决策行 → 清行仍待验证
  let b = (await store.load()).backlog
  routed = await routeDecision(store, b, 'T-001', '好的，先别默认通过，我要亲自看')
  assert.equal(routed.action, 'hold')
  b = (await store.load()).backlog
  routed = await routeDecision(store, b, 'T-001', '通过了吗？')
  assert.equal(routed.action, 'note')
  assert.equal(routed.task.status, '待验证')
  b = (await store.load()).backlog
  b.decisions.push({ task: 'T-001', question: '测试改动需确认', options: 'A 认可 / B 打回', since: '2026-12-01' })
  await store.saveBacklog(b)
  b = (await store.load()).backlog
  routed = await routeDecision(store, b, 'T-001', '选 A')
  assert.equal(routed.action, 'answer')
  b = (await store.load()).backlog
  assert.equal(b.tasks.find(t => t.id === 'T-001').status, '待验证')
  assert.ok(!b.decisions.some(d => d.task === 'T-001'))
  routed = await routeDecision(store, b, 'T-001', '按钮颜色要改成蓝色')
  assert.equal(routed.action, 'reject')
  await rm(dir, { recursive: true, force: true })
}

async function testRiskyDependencies() {
  assert.equal(npmDepsChanged('{"scripts":{"a":"x"},"dependencies":{"l":"1"}}', '{"scripts":{"a":"y"},"dependencies":{"l":"1"}}'), false)
  assert.equal(npmDepsChanged('{"dependencies":{"l":"1"}}', '{"dependencies":{"l":"2"}}'), true)
  assert.equal(npmDepsChanged('{"devDependencies":{}}', '{"devDependencies":{"x":"1"}}'), true)
  const py = deps => `[project]\nname = "x"\nversion = "1"\ndependencies = [\n  ${deps}\n]\n\n[tool.pytest.ini_options]\naddopts = "-q"\n`
  assert.equal(pyprojectDepsChanged(py('"a>=1"'), py('"a>=1"').replace('version = "1"', 'version = "2"')), false)
  assert.equal(pyprojectDepsChanged(py('"a>=1"'), py('"a>=2"')), true)
  assert.equal(pyprojectDepsChanged('[tool.poetry.dependencies]\na = "1"\n', '[tool.poetry.dependencies]\na = "2"\n'), true)

  const dir = await makeRepo()
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { t: 'a' }, dependencies: { l: '1' } }, null, 2))
  const start = await commit(dir, 'chore: base')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { t: 'b' }, dependencies: { l: '1' } }, null, 2))
  await commit(dir, 'chore: T-001 script only')
  assert.deepEqual(await riskyPaths(['package.json'], gitPairReader(dir, start)), [])
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { t: 'b' }, dependencies: { l: '2' } }, null, 2))
  await writeFile(join(dir, 'yarn.lock'), 'l@2\n')
  await commit(dir, 'chore: T-001 bump')
  assert.deepEqual(await riskyPaths(['package.json', 'yarn.lock', 'src/a.js'], gitPairReader(dir, start)), ['package.json（依赖段）', 'yarn.lock'])
  await rm(dir, { recursive: true, force: true })
}

async function testWeakeningMarkers() {
  assert.equal(weakeningExplained(['tests/test_old.py 断言净减少（-1 +0）'], '仅新增 1 个用例'), false)
  assert.equal(weakeningExplained(['tests/test_old.py 断言净减少（-1 +0）'], 'test_old.py：旧断言针对已删除的接口，改为新接口'), true)
  assert.equal(weakeningExplained(['tests/a.py 消失的用例: test_x', 'tests/b.py 新增 1 处 skip/xfail/only 标记'], 'tests/a.py 合并用例'), false)

  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    assert 2\n')
  await commit(dir, 'chore: base tests')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '只新增用例', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: '改了既有断言', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  const fields = (id, claim, sha, extra = {}) => reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: id, START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh tests', TEST_RESULT: '—', TEST_CHANGES: '仅新增 1 个用例', GATE: '—',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'ok', ...extra,
  })
  // 只新增用例：没有改弱告警 → 不打「⚠ 测试有改动」，到期可以默认通过
  let claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'src.txt'), 'v1\n')
  await writeFile(join(dir, 'tests/test_new.py'), 'def test_new():\n    assert 1\n')
  let sha = await commit(dir, 'feat(core): T-001 add')
  let res = await acceptReport({ store, reportText: fields('T-001', claim, sha), config })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  data = await store.load()
  assert.doesNotMatch(data.backlog.tasks.find(t => t.id === 'T-001').note, /⚠ 测试有改动/)
  // 改了既有断言、TEST_CHANGES 写明文件与理由 → 只打标记（不默认通过），不挂待决策
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-002'), mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'tests/test_old.py'), 'def test_one():\n    assert 1\n\ndef test_two():\n    pass\n')
  sha = await commit(dir, 'test(core): T-002 relax')
  res = await acceptReport({ store, reportText: fields('T-002', claim, sha, { TEST_CHANGES: 'tests/test_old.py：test_two 的断言依赖已下线的接口' }), config })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  data = await store.load()
  assert.match(data.backlog.tasks.find(t => t.id === 'T-002').note, /⚠ 测试有改动/)
  assert.ok(!data.backlog.decisions.some(d => d.task === 'T-002'), JSON.stringify(data.backlog.decisions))
  await rm(dir, { recursive: true, force: true })
}

async function testBaselineRepairReuse() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  await startLoop({ store, config, max: 5, hours: 8 })
  let data = await store.load()
  // 第二个任务已是第 2 层衍生：普通衍生会被层级上限挡掉，基线修复不受限。
  addTasks(data.backlog, [
    { title: '甲', priority: 'P1', module: 'core', acceptance: 'x' },
    { title: '乙', priority: 'P1', module: 'core', acceptance: 'x', note: '衍生层级：2' },
  ])
  await store.saveBacklog(data.backlog)
  const red = (id, claim) => reportBlock({
    NONCE: claim.nonce, RESULT: 'BASELINE_RED', TASK: id, START_SHA: claim.startSha, COMMITS: '—',
    TEST_CMD: 'bash tests/run.sh', TEST_RESULT: 'tests/test_x.py::test_a', TEST_CHANGES: '—', GATE: '—',
    ACCEPTANCE: '—', ASSUMPTIONS: '—', DECISION: '—', BLOCKER: '基线红', DERIVED: '—', BRIEF: '基线红',
  })
  let claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[1], mode: 'auto', dirtyPaths: [] })
  await acceptReport({ store, reportText: red('T-002', claim), config })
  data = await store.load()
  const repair = data.backlog.tasks.find(t => t.title.includes('修复基线失败'))
  assert.ok(repair, '第 2 层任务的基线修复也要录入')
  assert.match(data.backlog.tasks.find(t => t.id === 'T-002').deps, new RegExp(repair.id))
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  await acceptReport({ store, reportText: red('T-001', claim), config })
  data = await store.load()
  assert.equal(data.backlog.tasks.filter(t => t.title.includes('修复基线失败')).length, 1, '同一个红基线只录一条')
  assert.match(data.backlog.tasks.find(t => t.id === 'T-001').deps, new RegExp(repair.id))
  assert.ok(data.backlog.decisions.some(d => d.task === 'T-001' && d.question.includes(repair.id)), JSON.stringify(data.backlog.decisions))
  await rm(dir, { recursive: true, force: true })
}

async function testVerifySignalsOrder() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: init pool')
  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(join(dir, 'ui'), { recursive: true })
  await writeFile(join(dir, 'src/core.js'), 'v1\n')
  await commit(dir, 'feat(core): T-001 core')
  await writeFile(join(dir, 'ui/page.tsx'), 'v1\n')
  await commit(dir, 'feat(ui): T-002 page')
  await writeFile(join(dir, 'src/util.js'), 'v1\n')
  await commit(dir, 'feat(core): T-003 util')
  await writeFile(join(dir, 'src/core.js'), 'v2\n')
  await commit(dir, 'fix(core): T-004 tweak core')
  await commit(dir, 'docs(task): T-001 自动交付待验证')
  const data = await store.load()
  addTasks(data.backlog, [
    { title: '核心', priority: 'P2', module: 'core', acceptance: 'x' },
    { title: '页面', priority: 'P2', module: 'ui', acceptance: 'x' },
    { title: '工具', priority: 'P2', module: 'core', acceptance: 'x' },
    { title: '后续', priority: 'P2', module: 'core', acceptance: 'x' },
  ])
  for (const t of data.backlog.tasks) t.status = '待验证'
  data.backlog.tasks[0].note = stampVerifyEntry(data.backlog.tasks[0].note, { steps: 'a', date: daysAgo(6) })
  data.backlog.tasks[1].note = stampVerifyEntry(data.backlog.tasks[1].note, { steps: 'b', date: daysAgo(6) })
  data.backlog.tasks[2].note = stampVerifyEntry(data.backlog.tasks[2].note, { steps: 'c', date: daysAgo(7) })
  data.backlog.tasks[3].note = stampVerifyEntry(data.backlog.tasks[3].note, { steps: 'd', date: daysAgo(1) })
  await store.saveBacklog(data.backlog)
  const ctx = await buildSignalContext(store, { backlog: data.backlog, archived: data.archived, progressText: data.progress })
  const s1 = await verifySignals(ctx, 'T-001')
  assert.deepEqual(s1.later, ['T-004'], JSON.stringify(s1))
  assert.equal(s1.tier, 3)
  assert.equal((await verifySignals(ctx, 'T-002')).tier, 1)
  assert.equal((await verifySignals(ctx, 'T-003')).tier, 2)
  const timeout = await checkVerifyTimeout({ store })
  assert.deepEqual(timeout.announced.map(a => a.task), ['T-002', 'T-003', 'T-001'], JSON.stringify(timeout.announced))
  const after = await store.load()
  assert.match(after.backlog.tasks.find(t => t.id === 'T-001').note, /后续迹象：✓ T-004 后来改过同批文件/)
  assert.match(after.backlog.tasks.find(t => t.id === 'T-002').note, /后续迹象：无，用户可见改动，建议先看/)
  const rows = describeVerifyRows(after.backlog)
  assert.match(rows[0], /^T-002/, rows.join('\n'))
  assert.match(rows.at(-1), /^T-001/, rows.join('\n'))
  await rm(dir, { recursive: true, force: true })
}

async function testTaskTimeline() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '时间线任务', priority: 'P2', module: 'core', acceptance: 'x' }])
  await store.saveBacklog(data.backlog)
  await store.log('T-001 | DISPATCH | auto/git | worker=worker-T-001 | nonce=abcd1234')
  await writeFile(join(dir, 'a.txt'), 'a\n')
  await commit(dir, 'feat(core): T-001 do it')
  await confirmTask(store, data.backlog, data.backlog.tasks[0], { conclusion: '确认', gate: 'PASS' })
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, {})
  const show = tools.find(t => t.name === 'task_show')
  const res = await show.execute({ task_id: 't-1' }, {})
  assert.match(res.text, /T-001 时间线（已归档）/)
  assert.match(res.text, /DISPATCH/)
  assert.match(res.text, /提交 [0-9a-f]{7} feat\(core\): T-001 do it/)
  assert.match(res.text, /归档记录/)
  await assert.rejects(() => show.execute({ task_id: 'T-099' }, {}), /现有 ID 范围：T-001 – T-001/)
  await rm(dir, { recursive: true, force: true })
}


async function testDefinitionFreeze() {
  assert.equal(acceptanceClause('验收：bash t.sh；自动交付（2026-12-01）：commits abc；机器验收：PASS'), 'bash t.sh')
  assert.equal(acceptanceClause('来源：x；自动交付：commits abc；机器验收：PASS'), '', '「机器验收：」不是验收标准')
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: ignore task state')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '被挪目标的任务', priority: 'P1', module: 'tests', acceptance: 'bash tests/run.sh 全部通过且覆盖空输入' },
    { title: '先改标准再报失败', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: '正常重交付', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  const done = (id, claim, sha, extra = {}) => reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: id, START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh tests', TEST_RESULT: '—', TEST_CHANGES: '仅新增 1 个用例', GATE: '—',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'ok', ...extra,
  })
  const narrow = async (id, acceptance) => {
    const b = (await store.load()).backlog
    const t = b.tasks.find(x => x.id === id)
    t.note = t.note.replace(/验收：[^；]*/, `验收：${acceptance}`)
    await store.saveBacklog(b)
  }

  // 1) 派发时冻结：current 记指纹，worker prompt 带指纹
  let claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  assert.equal(claim.current.definition_hash, definitionHash(taskDefinition(data.backlog.tasks[0])))
  assert.doesNotMatch(claim.prompt, new RegExp(claim.current.definition_hash), 'prompt 不把指纹暴露给 worker')
  assert.match(claim.prompt, /已在派发时冻结/)
  // worker 把验收标准改窄，只动测试（本来满足自动验收规则 a）
  await narrow('T-001', 'bash tests/run.sh 能跑')
  await writeFile(join(dir, 'tests/test_new.py'), 'def test_new():\n    assert 1\n')
  let sha = await commit(dir, 'test(tests): T-001 add')
  let res = await acceptReport({ store, reportText: done('T-001', claim, sha), config })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  assert.notEqual(res.action, 'auto_accept')
  assert.ok(res.drift && res.drift.changed.some(c => c.field === '验收标准'), JSON.stringify(res.drift))
  data = await store.load()
  assert.ok(data.backlog.decisions.some(d => d.task === 'T-001' && /任务定义在派发后被改动/.test(d.question) && /覆盖空输入/.test(d.question)), JSON.stringify(data.backlog.decisions))
  assert.match(data.backlog.tasks.find(t => t.id === 'T-001').note, /⚠ 任务定义派发后被改动：验收标准/)
  assert.match(await readFile(store.runLogPath, 'utf8'), /T-001 \| DEFINITION_DRIFT \|/)

  // 2) 先改标准再报失败：挂待决策，不会按改过的标准被重新派发
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-002'), mode: 'auto', dirtyPaths: [] })
  await narrow('T-002', '随便')
  res = await acceptReport({ store, rollback: false, config, reportText: reportBlock({
    NONCE: claim.nonce, RESULT: 'FAILED', TASK: 'T-002', START_SHA: claim.startSha, COMMITS: '—', TEST_CMD: '—',
    TEST_RESULT: '—', TEST_CHANGES: '—', GATE: '—', ACCEPTANCE: '—', ASSUMPTIONS: '—', DECISION: '—',
    BLOCKER: '做不了', DERIVED: '—', BRIEF: 'x' }) })
  data = await store.load()
  assert.ok(data.backlog.decisions.some(d => d.task === 'T-002' && /任务定义在派发后被改动/.test(d.question)))
  assert.notEqual(nextTask(data.backlog, data.archived).task?.id, 'T-002', '挂着定义改动的任务不能再派发')

  // 3) 正常打回重交付：备注里的「机器验收：PASS」不会造成误报
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-003'), mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'f3.txt'), 'v1\n')
  sha = await commit(dir, 'feat(core): T-003 v1')
  res = await acceptReport({ store, reportText: done('T-003', claim, sha, { CHANGES: 'f3.txt' }), config })
  assert.equal(res.drift, null)
  data = await store.load()
  assert.match(data.backlog.tasks.find(t => t.id === 'T-003').note, /机器验收：PASS/)
  await routeDecision(store, data.backlog, 'T-003', '打回：文案再改改')
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-003'), mode: 'manual', dirtyPaths: [] })
  assert.match(claim.prompt, /验收标准：bash tests\/run\.sh/)
  await writeFile(join(dir, 'f3.txt'), 'v2\n')
  sha = await commit(dir, 'feat(core): T-003 v2')
  res = await acceptReport({ store, reportText: done('T-003', claim, sha, { CHANGES: 'f3.txt' }), config })
  assert.equal(res.drift, null, JSON.stringify(res.drift))
  assert.equal(res.status, '待验证')

  // 4) 旧版本留下的 current（没有指纹）不做比对；但带 def_v:1 却删掉指纹的算篡改
  assert.equal(definitionDrift({ task: 'T-009' }, { title: 'x', note: '验收：y' }), null)
  assert.ok(definitionDrift({ task: 'T-009', def_v: 1 }, { title: 'x', note: '验收：y' })?.tampered)
  await rm(dir, { recursive: true, force: true })
}

async function testDefinitionHardening() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: init')
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  const done = (id, claim, sha, extra = {}) => reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: id, START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh tests', TEST_RESULT: '—', TEST_CHANGES: '仅新增 1 个用例', GATE: '—',
    ACCEPTANCE: 'bash tests/run.sh（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh',
    DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'ok', ...extra,
  })

  // M1 + M2：验收标准里的「；」合并为逗号；反斜杠多次保存往返不变（不误报 drift）
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '带反斜杠与分号', priority: 'P1', module: 'core', acceptance: 'grep "a\\|b" x；第二段条件' },
    { title: 'H1 改 current', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: 'H2 偷加自动验收', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: 'H3 伪造前导子句', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh', acceptanceAi: true, note: '验收方式：自动' },
    { title: 'M3 叫停恢复', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
    { title: 'M4 删任务行', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
  ])
  await store.saveBacklog(data.backlog)
  await store.saveBacklog((await store.load()).backlog)
  data = await store.load()
  assert.equal(acceptanceClause(data.backlog.tasks[0].note), 'grep "a\\|b" x，第二段条件')
  let claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'm1.txt'), 'x\n')
  let sha = await commit(dir, 'feat(core): T-001 ok')
  let res = await acceptReport({ store, reportText: done('T-001', claim, sha), config })
  assert.equal(res.drift, null, '反斜杠往返不应误报 drift')

  // H1：worker 改 backlog 并且同步改写 current.json 里的指纹（内存副本拦住）
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-002'), mode: 'auto', dirtyPaths: [] })
  let b = (await store.load()).backlog
  b.tasks.find(t => t.id === 'T-002').note = '验收：能编译就行'
  await store.saveBacklog(b)
  const cur2 = await store.readCurrent()
  const forged = taskDefinition(b.tasks.find(t => t.id === 'T-002'))
  await store.writeCurrent({ ...cur2, definition: forged, definition_hash: definitionHash(forged) })
  await writeFile(join(dir, 'tests/test_h1.py'), 'def test_h1():\n    assert 1\n')
  sha = await commit(dir, 'test(core): T-002 forge')
  res = await acceptReport({ store, reportText: done('T-002', claim, sha), config })
  assert.equal(res.status, '待验证', 'H1 篡改 current.json 不得自动验收')
  assert.ok(res.drift?.tampered, JSON.stringify(res.drift))

  // H1b：模拟进程重启，调度员传回 expectedHash，worker 改 current.json 仍被拦住
  _clearFrozenDefinitions()
  assert.ok(definitionDrift({ ...cur2, definition: forged, definition_hash: definitionHash(forged) }, b.tasks.find(t => t.id === 'T-002'), { root: dir, expectedHash: cur2.definition_hash })?.tampered)

  // H2：worker 给 P1 任务偷加「验收方式：自动」并改成 P2 试图走规则 b → 拦住且恢复原优先级
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-003'), mode: 'auto', dirtyPaths: [] })
  b = (await store.load()).backlog
  const t3 = b.tasks.find(t => t.id === 'T-003')
  t3.priority = 'P2'
  t3.note = `${t3.note}；验收方式：自动`
  await store.saveBacklog(b)
  await writeFile(join(dir, 'h2.txt'), 'x\n')
  sha = await commit(dir, 'feat(core): T-003 auto-cheat')
  res = await acceptReport({ store, reportText: done('T-003', claim, sha), config })
  assert.equal(res.status, '待验证', 'H2 偷改优先级/验收方式不得自动验收')
  assert.ok(res.drift && res.drift.changed.some(c => c.key === 'priority') && res.drift.changed.some(c => c.key === 'autoAccept'))
  // M5：派发时的定义已恢复到 backlog
  b = (await store.load()).backlog
  assert.equal(b.tasks.find(t => t.id === 'T-003').priority, 'P1')
  assert.doesNotMatch(b.tasks.find(t => t.id === 'T-003').note, /验收方式：自动/)

  // H3：在备注前面插「补充：验收：x」→ acceptanceClause 与 acceptanceFromRequester 都不被骗
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-004'), mode: 'auto', dirtyPaths: [] })
  b = (await store.load()).backlog
  const t4 = b.tasks.find(t => t.id === 'T-004')
  t4.note = `补充：验收：能跑即可；${t4.note}`
  await store.saveBacklog(b)
  await writeFile(join(dir, 'h3.txt'), 'x\n')
  sha = await commit(dir, 'feat(core): T-004 prefix')
  res = await acceptReport({ store, reportText: done('T-004', claim, sha), config })
  assert.equal(res.status, '待验证', 'AI 拟标准前插伪造子句不得走规则 b')

  // M3：改标准后被叫停 → halt 挂待决策并恢复定义，resume 拒绝重派
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-005'), mode: 'auto', dirtyPaths: [] })
  b = (await store.load()).backlog
  b.tasks.find(t => t.id === 'T-005').note = '验收：改窄'
  await store.saveBacklog(b)
  await haltLoop({ store })
  b = (await store.load()).backlog
  assert.equal(acceptanceClause(b.tasks.find(t => t.id === 'T-005').note), 'bash tests/run.sh', 'halt 后原标准应恢复')
  assert.ok(b.decisions.some(d => d.task === 'T-005'))
  await assert.rejects(() => resumeHalted({ store, config }), /待决策/)
  await requeueHalted({ store })

  // M4：worker 删掉任务行 → 不静默清掉，按冻结定义重建并挂待决策
  data = await store.load()
  claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-006'), mode: 'auto', dirtyPaths: [] })
  b = (await store.load()).backlog
  b.tasks = b.tasks.filter(t => t.id !== 'T-006')
  await store.saveBacklog(b)
  res = await acceptReport({ store, reportText: done('T-006', claim, claim.startSha), config })
  assert.equal(res.code, 'TASK_MISSING')
  assert.ok(res.rebuilt && res.rebuilt.title === 'M4 删任务行')
  b = (await store.load()).backlog
  assert.ok(b.tasks.some(t => t.id === 'T-006' && t.status === '待决策'))
  assert.ok(b.decisions.some(d => d.task === 'T-006' && /消失/.test(d.question)))

  await rm(dir, { recursive: true, force: true })
}

async function testDefinitionFreezeFileMode() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const data = await store.load()
  addTasks(data.backlog, [{ title: '非 git 任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh 两项通过' }])
  await store.saveBacklog(data.backlog)
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.equal(claim.mode, 'file')
  // 快照比对会跳过任务池目录，所以这里只能靠指纹发现
  const b = (await store.load()).backlog
  b.tasks[0].title = '非 git 任务（简化版）'
  await store.saveBacklog(b)
  await writeFile(join(dir, 'feature.txt'), 'x\n')
  const res = await acceptReport({ store, config: { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }, reportText: reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: '—', CHANGES: 'feature.txt',
    TEST_CMD: 'bash tests/run.sh', TEST_RESULT: '—', TEST_CHANGES: '—', GATE: '—', ACCEPTANCE: 'x（来源：backlog）',
    ASSUMPTIONS: '—', VERIFY: 'cat feature.txt', DECISION: '—', BLOCKER: '—', DERIVED: '—', BRIEF: 'ok' }) })
  assert.equal(res.status, '待验证', JSON.stringify(res))
  assert.ok(res.drift && res.drift.changed.some(c => c.field === '标题'), JSON.stringify(res.drift))
  await rm(dir, { recursive: true, force: true })
}


async function testStaleAndAutoStop() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks', taskStaleMinutes: 120 })
  await store.init()
  await commit(dir, 'chore: init')
  const data = await store.load()
  addTasks(data.backlog, [{ title: '长任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  const config = { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3, taskStaleMinutes: 120, watchdogAutoStopMin: 45, watchdogIdleMin: 30, watchdogSpinMin: 60 }
  await startLoop({ store, config, max: 5, hours: 8 })
  await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  const now = Date.now()
  // 硬超时按 taskStaleMinutes 算：121 分钟就 stale，而不是固定 3 小时
  let cur = await store.readCurrent()
  await store.writeCurrent({ ...cur, started: now - 121 * 60000 })
  assert.equal((await currentWork(store)).isStale, true)
  const tick = await loopTick({ store, config })
  assert.equal(tick.action, 'stale', JSON.stringify(tick).slice(0, 200))
  // 看门狗：卡满 watchdogAutoStopMin 给「该自动停」
  await store.writeCurrent({ ...cur, started: now - 121 * 60000, watchdog: { verdict: 'IDLE', at: now - 50 * 60000, since: now - 50 * 60000 } })
  const wd = await inspectWatchdog({ store, config, nowMs: now })
  // 刚写过的 run.log 让输出算新鲜 → SPIN；两种判定都应该在卡满后给「该自动停」。
  assert.ok(['IDLE', 'SPIN'].includes(wd.verdict), String(wd.verdict))
  assert.equal(wd.advisory.autoStop, true, JSON.stringify(wd.advisory))
  assert.equal(wd.advisory.suggestion, '该自动停')
  assert.match(wd.advisory.text, /该自动停了/)
  // 未满阈值：只建议 nudge
  await store.writeCurrent({ ...cur, started: now - 121 * 60000, watchdog: { verdict: 'IDLE', at: now - 10 * 60000, since: now - 10 * 60000 } })
  const wd2 = await inspectWatchdog({ store, config, nowMs: now })
  assert.equal(wd2.advisory.autoStop, false)
  assert.doesNotMatch(wd2.advisory.text, /该自动停了/)
  assert.match(wd2.advisory.suggestion, /建议/)
  await rm(dir, { recursive: true, force: true })
}

async function testExternalVerification() {
  const dir = await makeRepo()
  await store_init(dir)
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await commit(dir, 'chore: init')
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, { testTimeoutSec: 60 })
  const add = tools.find(t => t.name === 'task_add')
  const res = await add.execute({ items: [
    { title: '改消费端读取', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh', externalCheck: '发布后打开 /settings 看新值；另一个仓库的 pin 也要升' },
    { title: '只改本仓库', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' },
  ] }, {})
  assert.equal(res.data.added.length, 2)
  const data = await store.load()
  const t = data.backlog.tasks[0]
  assert.match(t.note, /外部验证：发布后打开 \/settings 看新值，另一个仓库的 pin 也要升/)
  assert.match(t.note, /默认通过：否/)
  assert.equal((await store.load()).backlog.tasks[0].priority, 'P1')
  // hold：不会到期默认通过
  const st = verifyState(t.note, { timeoutDays: 7 })
  assert.equal(st.hold, true)
  // worker prompt 与定义指纹都包含外部验证
  const claim = await claimTask({ store, backlog: (await store.load()).backlog, task: (await store.load()).backlog.tasks[0], mode: 'manual', dirtyPaths: [] })
  assert.match(claim.prompt, /外部验证（本仓库内证明不了，交付后由人核对）：发布后打开/)
  assert.match(claim.current.definition.externalVerification, /settings/)
  // 交付：不自动验收、待验证带 ⚠ 外部验证 标记
  await writeFile(join(dir, 'x.txt'), 'x\n')
  const sha = await commit(dir, 'feat(core): T-001 ext')
  const res2 = await acceptReport({ store, config: { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }, reportText: reportBlock({
    NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-001', START_SHA: claim.startSha, COMMITS: sha,
    TEST_CMD: 'bash tests/run.sh tests', TEST_RESULT: '—', TEST_CHANGES: '仅新增 1 个用例', GATE: '—',
    ACCEPTANCE: 'x（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh', DECISION: '—',
    BLOCKER: '—', DERIVED: '—', BRIEF: 'ok' }) })
  assert.equal(res2.status, '待验证', JSON.stringify(res2))
  const after = await store.load()
  assert.match(after.backlog.tasks.find(x => x.id === 'T-001').note, /⚠ 外部验证：发布后打开/)
  assert.equal(verifyState(after.backlog.tasks.find(x => x.id === 'T-001').note, { timeoutDays: 7 }).hold, true)
  await rm(dir, { recursive: true, force: true })
}


async function testExternalEdgeCases() {
  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await commit(dir, 'chore: init')
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [
    { title: '已有同名任务', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh', note: '验收方式：自动' },
    { title: '外部验证重交', priority: 'P1', module: 'core', acceptance: 'bash tests/run.sh', externalCheck: '发布后看 /settings' },
  ])
  await store.saveBacklog(data.backlog)

  // 1) 重复录入带 externalCheck：不能丢，且自动加「默认通过：否」
  data = await store.load()
  const dupState = addTasks(data.backlog, [{ title: '已有同名任务', externalCheck: '上线后到 staging 看 /settings' }])
  assert.equal(dupState.duplicates.length, 1)
  assert.equal(dupState.duplicates[0].externalAdded, true)
  await store.saveBacklog(data.backlog)
  data = await store.load()
  const existing = data.backlog.tasks.find(t => t.title === '已有同名任务')
  assert.match(existing.note, /外部验证：上线后到 staging 看 \/settings/)
  assert.match(existing.note, /默认通过：否/)
  assert.equal(dupState.duplicates[0].externalAdded, true)

  // 2) v1 老 current（没有 externalVerification、按 v1 公式算指纹）→ 升级后不算篡改
  const v1def = { title: '外部验证重交', acceptance: 'bash tests/run.sh', priority: 'P1', autoAccept: false }
  const legacy = { task: 'T-002', nonce: 'legacy1', def_v: 1, definition: v1def, definition_hash: definitionHashV1(v1def) }
  data = await store.load()
  const t2 = data.backlog.tasks.find(t => t.id === 'T-002')
  assert.equal(definitionDrift(legacy, t2, { root: dir }), null, 'v1 记录升级后不应误报')

  // 3) 打回重交：⚠ 外部验证 只出现一次
  const claim = await claimTask({ store, backlog: data.backlog, task: t2, mode: 'manual', dirtyPaths: [] })
  const deliver = async () => {
    await writeFile(join(dir, 'r.txt'), `${Date.now()}\n`)
    const sha = await commit(dir, `feat(core): T-002 r${Date.now()}`)
    return acceptReport({ store, config, reportText: reportBlock({
      NONCE: claim.nonce, RESULT: 'DONE', TASK: 'T-002', START_SHA: claim.startSha, COMMITS: sha,
      TEST_CMD: 'bash tests/run.sh tests', TEST_RESULT: '—', TEST_CHANGES: '仅新增 1 个用例', GATE: '—',
      ACCEPTANCE: 'x（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh', DECISION: '—',
      BLOCKER: '—', DERIVED: '—', BRIEF: 'ok' }) })
  }
  let res = await deliver()
  assert.equal(res.status, '待验证')
  data = await store.load()
  await routeDecision(store, data.backlog, 'T-002', '打回：再改')
  data = await store.load()
  const claim2 = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks.find(t => t.id === 'T-002'), mode: 'manual', dirtyPaths: [] })
  await writeFile(join(dir, 'r.txt'), 'again\n')
  const sha2 = await commit(dir, 'feat(core): T-002 again')
  res = await acceptReport({ store, config, reportText: reportBlock({
    NONCE: claim2.nonce, RESULT: 'DONE', TASK: 'T-002', START_SHA: claim2.startSha, COMMITS: sha2,
    TEST_CMD: 'bash tests/run.sh tests', TEST_RESULT: '—', TEST_CHANGES: '仅新增 1 个用例', GATE: '—',
    ACCEPTANCE: 'x（来源：backlog）', ASSUMPTIONS: '—', VERIFY: 'bash tests/run.sh', DECISION: '—',
    BLOCKER: '—', DERIVED: '—', BRIEF: 'ok' }) })
  data = await store.load()
  const note = data.backlog.tasks.find(t => t.id === 'T-002').note
  assert.equal((note.match(/⚠ 外部验证：/g) || []).length, 1, note)

  // 4) 撤销通道：核对完外部验证 → 撤掉「默认通过：否」，外部验证记录保留
  const routed = await routeDecision(store, data.backlog, 'T-002', '外部验证已核对，恢复默认通过')
  assert.equal(routed.action, 'resume-default-pass')
  data = await store.load()
  const after = data.backlog.tasks.find(t => t.id === 'T-002')
  assert.doesNotMatch(after.note, /默认通过：否/)
  assert.match(after.note, /外部验证：/)
  await rm(dir, { recursive: true, force: true })
}

// T-038：表格单元格转义必须幂等（反斜杠不得每写回一轮翻倍），写盘前要有单格 / 体积 / 增长率保护。
// 背景：T-025 的备注里带 `\|`，旧版 splitRow 不反解 `\\`，十几轮把单行撑到 134MB，task_loop stop 直接报
// `Invalid string length`。这里用 3~5 个反斜杠复现同一形态（不真的造 134MB），并守住写盘保护。
async function testBacklogEscapeGuards() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-escape-'))
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const backlogPath = join(dir, '.dsh/tasks/backlog.md')
  const sizeOf = async () => (await stat(backlogPath)).size
  try {
    const bs = n => '\\'.repeat(n)
    const notes = [
      'grep -rn "0 rejections\\|打回 0 次" docs/launch', // 与 134MB 事故同形的 `\|`
      `x${bs(3)}|打回 0 次`, // 翻倍事故的起点：3 个反斜杠 + 竖线（11 字符）
      `尾部反斜杠${bs(1)}`, // 结尾反斜杠：写回时最容易多吃 / 少掉一层
      `a${bs(2)}b 与 p\\|q 与 tab\there`,
      `${bs(5)}|尾竖线|`, // 连续反斜杠 + 竖线
    ]

    // 0) util 层：cell() 与 splitRow() 必须严格互逆（写盘 / 读盘成对，谁都不许再多转义一层）。
    for (const note of notes) {
      assert.equal(splitRow(`| ${cell(note)} |`)[0], note, `cell/splitRow 往返改变了备注：${JSON.stringify(note)}`)
    }

    // 1) 转义幂等：含反斜杠与竖线的备注连续写回 5 次，字节数与备注必须一字不差。
    const backlog = await store.readBacklog()
    addTasks(backlog, notes.map((note, index) => ({ title: `幂等 ${index}`, priority: 'P2', module: 'escape', acceptance: 'node selftest.mjs', note })))
    const expected = backlog.tasks.filter(t => /^幂等 /.test(t.title)).map(t => t.note)
    await store.saveBacklog(backlog)
    let bytes = await sizeOf()
    let persisted = (await store.readBacklog()).tasks.filter(t => /^幂等 /.test(t.title)).map(t => t.note)
    assert.deepEqual(persisted, expected, '首次写回就改变了备注（转义不对称）')
    for (let round = 1; round <= 5; round++) {
      const data = await store.readBacklog()
      assert.deepEqual(data.tasks.filter(t => /^幂等 /.test(t.title)).map(t => t.note), expected, `第 ${round} 轮写回后备注变了`)
      await store.saveBacklog(data)
      const next = await sizeOf()
      assert.equal(next, bytes, `第 ${round} 轮写回后 backlog.md 字节数从 ${bytes} 变成 ${next}（转义不幂等）`)
      bytes = next
    }

    // 1b) 缺优先级分节的手写 backlog：第一次写回会补齐分节，之后标题不得每轮再插一遍。
    const handwritten = `# 手写 backlog\n\n## P1 — 重要\n\n| ID | 任务 | 模块 | 状态 | 依赖 | 备注 |\n|------|------|------|------|------|------|\n| T-001 | 手写 | escape | 待开始 | — | ${cell('带竖线|与反斜杠\\')} |\n`
    await writeFile(backlogPath, handwritten)
    await store.saveBacklog(await store.readBacklog())
    const sectionBytes = await sizeOf()
    for (let round = 1; round <= 3; round++) {
      await store.saveBacklog(await store.readBacklog())
      assert.equal(await sizeOf(), sectionBytes, `缺分节的 backlog 第 ${round} 轮写回后体积变了（分节被重复插入）`)
    }
    const written = await readFile(backlogPath, 'utf8')
    assert.equal((written.match(/^## P0/gm) || []).length, 1, 'P0 分节不得重复插入')

    // 2) 单格超限：70KB 备注拒绝写入，错误里点出任务 ID / 列名，文件原样不动。
    const preserved = await sizeOf()
    const tooBig = await store.readBacklog()
    tooBig.tasks.push({ id: 'T-900', title: '超大备注', module: 'escape', status: '待开始', deps: '—', note: 'A'.repeat(70 * 1024), priority: 'P2' })
    await assert.rejects(
      () => store.saveBacklog(tooBig),
      error => {
        assert.equal(error.code, 'BACKLOG_CELL_TOO_LARGE', String(error))
        assert.match(error.message, /T-900/)
        assert.match(error.message, /备注/)
        assert.match(error.message, /65536/)
        return true
      },
    )
    assert.equal(await sizeOf(), preserved, '拒绝写入时 backlog.md 必须原样不动')

    // 3) 文件超限：40 个 55KB 备注（每格都不超单格上限）→ 2.2MB，超过 2MB 上限拒绝写入。
    const tooLarge = await store.readBacklog()
    for (let i = 0; i < 40; i++) {
      tooLarge.tasks.push({ id: `T-8${String(i).padStart(2, '0')}`, title: `巨量 ${i}`, module: 'escape', status: '待开始', deps: '—', note: 'B'.repeat(55 * 1024), priority: 'P2' })
    }
    await assert.rejects(
      () => store.saveBacklog(tooLarge),
      error => {
        assert.equal(error.code, 'BACKLOG_TOO_LARGE', String(error))
        assert.match(error.message, /2\.0 MB/)
        assert.match(error.message, /T-8\d\d/)
        return true
      },
    )

    // 4) 单次暴涨：先写到 16KB 以上，再一次塞 5×55KB → 超过 10 倍，拒绝并点名最大单元格。
    const warm = await store.readBacklog()
    warm.tasks.push({ id: 'T-700', title: '预热', module: 'escape', status: '待开始', deps: '—', note: 'C'.repeat(20 * 1024), priority: 'P2' })
    await store.saveBacklog(warm)
    const grownFrom = await sizeOf()
    assert.ok(grownFrom >= 16 * 1024, `预热后应达到增长检查下限，实际 ${grownFrom}`)
    const preserved2 = await sizeOf()
    const growing = await store.readBacklog()
    for (let i = 0; i < 5; i++) {
      growing.tasks.push({ id: `T-6${String(i).padStart(2, '0')}`, title: `暴涨 ${i}`, module: 'escape', status: '待开始', deps: '—', note: 'D'.repeat(55 * 1024), priority: 'P2' })
    }
    await assert.rejects(
      () => store.saveBacklog(growing),
      error => {
        assert.equal(error.code, 'BACKLOG_GROWING', String(error))
        assert.match(error.message, /备注/)
        assert.match(error.message, /T-6\d\d/)
        return true
      },
    )
    assert.equal(await sizeOf(), preserved2, '增长被拒时 backlog.md 必须原样不动')

    // 5) 已经撑大的 backlog：task_status / task_loop stop 不得抛异常（写回仍被拒绝，但不能崩）。
    const bloated = await store.readBacklog()
    bloated.tasks.push({ id: 'T-500', title: '撑大文件', module: 'escape', status: '待验证', deps: '—', note: 'E'.repeat(3 * 1024 * 1024), priority: 'P2' })
    await writeFile(backlogPath, renderBacklog(bloated))
    const big = await store.readBacklog()
    assert.ok(big.oversized, '超过阈值的 backlog 应标记 oversized')
    const data = await store.load()
    const statusText = buildStatusReport({ ...data, current: null, session: null }, { verifyRows: describeVerifyRows(data.backlog) })
    assert.match(statusText, /backlog 体积/, 'task_status 应提示体积超限')
    const stopped = await stopLoop({ store, reason: 'selftest' })
    assert.ok(Array.isArray(stopped.logTail) && stopped.logTail.length > 0, 'task_loop stop 应正常收尾（不得抛 Invalid string length）')
    const bloatedSize = await sizeOf()
    await assert.rejects(
      () => store.saveBacklog(big),
      error => {
        // 3MB 备注先被渲染前的单格快速拦截（BACKLOG_CELL_TOO_LARGE）；两种情况都必须拒绝且不写盘。
        assert.ok(['BACKLOG_TOO_LARGE', 'BACKLOG_CELL_TOO_LARGE'].includes(error.code), String(error))
        assert.match(error.message, /backlog 写入被拒/)
        return true
      },
    )
    assert.equal(await sizeOf(), bloatedSize, '超大 backlog 的写回应被拒绝，文件不动')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// T-008：市场素材看板——screenshots.json 指向的文件必须存在，GIF 不能失控到打不开。
async function testMarketAssets() {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const raw = await readFile(join(root, 'screenshots.json'), 'utf8')
  const data = JSON.parse(raw)
  const list = data.screenshots
  assert.ok(Array.isArray(list), 'screenshots.json 应有 screenshots 数组')
  assert.ok(list.length >= 1 && list.length <= 8, `市场截图应为 1–8 张，实际 ${list.length}`)
  for (const rel of list) {
    const abs = join(root, rel)
    const st = await stat(abs).catch(() => null)
    assert.ok(st?.isFile(), `screenshots.json 指向的文件不存在：${rel}`)
    assert.match(rel, /\.(png|gif|jpe?g|webp)$/i, `市场截图只接受图片：${rel}`)
  }
  const gif = list.find(rel => rel.toLowerCase().endsWith('.gif'))
  if (gif) {
    const st = await stat(join(root, gif))
    assert.ok(st.size <= 8 * 1024 * 1024, `市场 GIF 应 ≤8MB，实际 ${(st.size / 1048576).toFixed(1)}MB`)
  }
}

// T-036 / 1.3.0：skill 拆成主干 + 按需子文档，守住体积、主干、引用与「同一规则只有一份」。
async function testSkillDocs() {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const skillsDir = join(root, 'skills')
  const readSkill = (name) => readFile(join(skillsDir, name), 'utf8')
  const sizeOf = async (name) => (await stat(join(skillsDir, name))).size

  const mainPath = join(skillsDir, 'task-loop.md')
  const main = await readFile(mainPath, 'utf8')
  const admin = await readSkill('task-admin.md')
  const worker = await readSkill('task-worker.md')

  // 1) 主文件只留主干：loop ≤ 8KB；admin / worker 各自守住热路径上限。
  assert.ok((await sizeOf('task-loop.md')) <= 8 * 1024, `task-loop.md 应 ≤ 8KB，实际 ${await sizeOf('task-loop.md')} 字节`)
  assert.ok((await sizeOf('task-admin.md')) <= 12 * 1024, `task-admin.md 热点路径应 ≤ 12KB，实际 ${await sizeOf('task-admin.md')} 字节`)
  assert.ok((await sizeOf('task-worker.md')) <= 9 * 1024, `task-worker.md 热点路径应 ≤ 9KB，实际 ${await sizeOf('task-worker.md')} 字节`)
  for (const marker of ['task_loop action=start', 'task_loop action=tick', 'task_accept', 'task_loop action=halt', 'task_loop action=stop']) {
    assert.ok(main.includes(marker), `task-loop.md 缺少主干内容：${marker}`)
  }
  assert.match(main, /按需细读/, '主文件应说明子文档是按「需要时读」而不是一开始全读')
  assert.match(admin, /reference\/acceptance\.md/, 'task-admin.md 应把机器判据链到按需文档')
  assert.match(admin, /reference\/admin-delivery\.md/, 'task-admin.md 应把关闭 / 归档细节链到按需文档')
  assert.match(worker, /reference\/acceptance\.md/, 'task-worker.md 应把 TEST_CMD / 红转绿细则链到按需文档')
  assert.match(worker, /reference\/worker-derived\.md/, 'task-worker.md 应把衍生任务细则链到按需文档')

  // 2) 三份主文件各自只引用自己需要的子文档
  const refsOf = (text) => [...new Set([...text.matchAll(/reference\/([a-z-]+\.md)/g)].map(m => m[1]))].sort()
  const refs = refsOf(main)
  assert.deepEqual(refs, ['acceptance.md', 'loop-notify.md', 'loop-recovery.md', 'loop-watchdog.md'], `task-loop 引用的子文档：${refs.join(', ') || '无'}`)
  assert.deepEqual(refsOf(admin), ['acceptance.md', 'admin-delivery.md'], `task-admin 引用的子文档：${refsOf(admin).join(', ') || '无'}`)
  assert.deepEqual(refsOf(worker), ['acceptance.md', 'worker-derived.md'], `task-worker 引用的子文档：${refsOf(worker).join(', ') || '无'}`)

  const allRefs = [...new Set([...refs, ...refsOf(admin), ...refsOf(worker)])].sort()
  const bodies = {}
  for (const name of allRefs) {
    const body = await readFile(join(skillsDir, 'reference', name), 'utf8')
    assert.ok(body.trim().length > 400, `${name} 内容过少，疑似空壳`)
    bodies[name] = body
  }

  // 3) 被搬走的规则确实落到了子文档（防止主文件删了、子文档没接住）
  for (const marker of ['resume', 'requeue', 'send_message', 'taskStaleMinutes']) {
    assert.ok(bodies['loop-recovery.md'].includes(marker), `loop-recovery.md 缺少 ${marker}`)
  }
  for (const marker of ['watchdogIdleMin', 'watchdogSpinMin', 'watchdogAutoStopMin', 'TIMEOUT_PASS']) {
    assert.ok(bodies['loop-watchdog.md'].includes(marker), `loop-watchdog.md 缺少 ${marker}`)
  }
  for (const marker of ['TASK_NOTIFY', '--tick-check', 'DISPATCH']) {
    assert.ok(bodies['loop-notify.md'].includes(marker), `loop-notify.md 缺少 ${marker}`)
  }
  for (const marker of ['TEST_CMD', 'FAIL_NOT_RED', 'FAIL_UNPARSED', 'RED_GREEN_AMBIGUOUS', 'UNVERIFIABLE', 'flakyProbe', '默认通过：否']) {
    assert.ok(bodies['acceptance.md'].includes(marker), `acceptance.md 缺少机器验收判据：${marker}`)
  }
  // 代码里的 HOLD 列表是唯一来源：文档必须逐条覆盖，避免 accept.js 加了标记、文档没跟上。
  for (const marker of HOLD_MARKERS) {
    assert.ok(bodies['acceptance.md'].includes(marker), `acceptance.md 缺少 HOLD 标记：${marker}`)
  }
  for (const marker of ['需求方确认', '超时默认通过', 'externalCheck', '开工提交']) {
    assert.ok(bodies['admin-delivery.md'].includes(marker), `admin-delivery.md 缺少 ${marker}`)
  }
  for (const marker of ['安全 High', '安全 Critical', '只录不做', 'DERIVED']) {
    assert.ok(bodies['worker-derived.md'].includes(marker), `worker-derived.md 缺少 ${marker}`)
  }

  // 4) 去重：完整 HOLD 标记列表只允许出现在 acceptance.md；其它文档只能引用，不能各写一份。
  const holdMarkers = ['⚠ 高风险区域改动', '⚠ 测试有改动', '⚠ flaky 测试', '⚠ 遗留未修 High/Critical', '⚠ 任务定义派发后被改动', '⚠ 外部验证', '⚠ 机器无法核对', '默认通过：否']
  const fullLists = []
  for (const [name, body] of Object.entries({ ...bodies, 'task-admin.md': admin, 'task-worker.md': worker, 'task-loop.md': main })) {
    if (holdMarkers.filter(marker => body.includes(marker)).length >= 6) fullLists.push(name)
  }
  assert.deepEqual(fullLists, ['acceptance.md'], `完整 HOLD 标记列表只应留在 acceptance.md，实际出现在：${fullLists.join(', ')}`)

  // 5) npm 发布清单覆盖新文件（skills/*.md 不含子目录，必须显式加 skills/reference/*.md）
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const covered = (rel) => (pkg.files || []).some((entry) => {
    const star = entry.lastIndexOf('*')
    if (star < 0) return entry === rel
    const prefix = entry.slice(0, star)
    const rest = rel.slice(prefix.length)
    return rel.startsWith(prefix) && Boolean(rest) && !rest.includes('/')
  })
  for (const name of allRefs) {
    const rel = `skills/reference/${name}`
    assert.ok(covered(rel), `package.json files[] 未覆盖 ${rel}`)
  }

  // 6) 两个 README 都给了子文档入口
  for (const readme of ['README.md', 'README.zh-CN.md']) {
    const text = await readFile(join(root, readme), 'utf8')
    for (const name of allRefs) {
      assert.ok(text.includes(`skills/reference/${name}`), `${readme} 未提到 skills/reference/${name}`)
    }
  }
}

/** T-037：上下文丢失 / 刚压缩后的低成本再定向（系统提示词一行 + task_status 恢复锚点）。 */
async function testContextRecoveryAnchor() {
  // 1) 系统提示段每轮重发，压缩后仍能提醒先 task_status，并指向文件。
  assert.match(PROMPT_SECTION, /上下文丢失/)
  assert.match(PROMPT_SECTION, /压缩后先\s*`?task_status/)
  assert.match(PROMPT_SECTION, /\.dsh\/tasks\/auto\//)

  const dir = await makeRepo()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const config = { testTimeoutSec: 60, maxDerivedPerParent: 3, maxDerivedDepth: 2 }
  let data = await store.load()
  addTasks(data.backlog, [{ title: '再定向用例', priority: 'P2', module: 'core', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)

  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, config)
  const statusOf = () => tools.find(t => t.name === 'task_status').execute({}, {})

  // 循环未运行：不冒充恢复锚点（单步 pick 的进行中任务由原「进行中」行覆盖）。
  let status = await statusOf()
  assert.doesNotMatch(status.text, /\*\*恢复锚点\*\*/)

  // 循环运行中 + 有 current：当前任务 / phase / nonce / 已交付数 + 恢复指令。
  await startLoop({ store, config, max: 7, hours: 8 })
  data = await store.load()
  const claim = await claimTask({ store, backlog: data.backlog, task: data.backlog.tasks[0], mode: 'auto', dirtyPaths: [] })
  status = await statusOf()
  assert.match(status.text, /恢复锚点/)
  assert.ok(status.text.includes(claim.current.task), status.text)
  assert.match(status.text, /phase=running/)
  assert.ok(status.text.includes(claim.nonce), status.text)
  assert.match(status.text, /已交付 0 \/ max 7/)
  assert.match(status.text, /按文件恢复，继续 tick/)
  assert.match(status.text, /current\.json/)
  assert.equal(status.data.current.task, claim.current.task)

  // 循环运行中但两轮之间没有 current：仍给锚点与 session 进度，不假装有任务。
  await store.clearCurrent()
  status = await statusOf()
  assert.match(status.text, /恢复锚点/)
  assert.match(status.text, /当前任务 无（等 tick 派发下一个）/)
  assert.match(status.text, /已交付 0 \/ max 7/)
  assert.match(status.text, /按文件恢复，继续 tick/)

  // 只读：两次 task_status 不产生 current / session 之外的写入（状态机不变）。
  const before = await store.readSession()
  await statusOf()
  assert.deepEqual(await store.readSession(), before)
  assert.equal(await store.readCurrent(), null)
  await rm(dir, { recursive: true, force: true })
}

/**
 * T-041：writeText 走「同目录临时文件 + rename」的原子写。
 * 覆盖三件事：成功写入内容完整且无 `.tmp-*` 残留；写入失败（writeFile / rename 抛错）时原文件
 * 保持原内容、临时文件清理干净、错误照旧向上抛；连续 / 并发写不泄漏临时文件。顺带守住 CLI 不再
 * 自带第二份写盘实现（两份实现漂移正是这条反馈的来源）。
 */
async function testWriteTextAtomic() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-write-'))
  const sub = join(dir, 'nested')
  const file = join(sub, 'backlog.md')
  // 临时文件必须与目标同目录（跨目录 rename 不保证原子），且以 . 开头、名字带 .tmp-。
  const leftovers = async () => (await readdir(sub)).filter(name => name.includes('.tmp-'))

  try {
    // 1) 正常写入：自动建父目录、UTF-8 按字节完整落盘、返回 undefined、覆盖后无残留。
    assert.equal(await writeText(file, '第一版\n'), undefined)
    assert.equal(await readFile(file, 'utf8'), '第一版\n')
    const big = `# 任务池\n${'中文 & emoji 🚀 line\n'.repeat(500)}`
    await writeText(file, big)
    assert.equal(await readFile(file, 'utf8'), big)
    assert.equal((await stat(file)).size, Buffer.byteLength(big, 'utf8'))
    assert.deepEqual(await leftovers(), [])

    // 2) writeFile 抛错（目录只读 → EACCES / EPERM）：原文件保持原内容、临时文件被清理、错误向上抛。
    await chmod(sub, 0o500)
    try {
      await assert.rejects(
        () => writeText(file, '半截内容\n'),
        error => error.code === 'EACCES' || error.code === 'EPERM',
      )
      assert.equal(await readFile(file, 'utf8'), big, '写入失败后原文件必须保持原内容')
      assert.deepEqual(await leftovers(), [], '写入失败后不能残留临时文件')
    } finally {
      await chmod(sub, 0o700)
    }

    // 3) rename 抛错（目标被占成目录）：同样清理临时文件、不破坏已存在的目标。
    const targetDir = join(sub, 'as-dir')
    await mkdir(targetDir, { recursive: true })
    await writeText(join(targetDir, 'keep.txt'), 'keep\n')
    await assert.rejects(() => writeText(targetDir, 'x\n'))
    assert.equal(await readFile(join(targetDir, 'keep.txt'), 'utf8'), 'keep\n')
    assert.deepEqual(await leftovers(), [], 'rename 失败后不能残留临时文件')

    // 4) 连续写 100 次：内容完整、临时文件不泄漏。
    for (let i = 0; i < 100; i++) await writeText(file, `round-${i}\n`)
    assert.equal(await readFile(file, 'utf8'), 'round-99\n')
    assert.deepEqual(await leftovers(), [])

    // 5) 并发写同一目标：临时名带 pid / 时间戳 / 随机串，互不覆盖，最终必是其中一次的完整内容。
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeText(file, `concurrent-${i}\n`)))
    assert.match(await readFile(file, 'utf8'), /^concurrent-\d+\n$/)
    assert.deepEqual(await leftovers(), [])

    // 6) 插件侧（store.init / saveBacklog → writeText）同样落在这条路径上：写完无残留、内容可读回。
    const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
    await store.init()
    const data = await store.load()
    addTasks(data.backlog, [{ title: '原子写用例', priority: 'P2', module: '持久化', acceptance: 'node selftest.mjs' }])
    await store.saveBacklog(data.backlog)
    const stateFiles = await readdir(join(dir, '.dsh/tasks'))
    assert.deepEqual(stateFiles.filter(name => name.includes('.tmp-')), [])
    assert.match(await readFile(join(dir, '.dsh/tasks/backlog.md'), 'utf8'), /原子写用例/)

    // 7) CLI 只复用 lib 的实现：不再自带 writeAtomic，也不直接 writeFile（避免两份实现漂移）。
    const cliSource = await readFile(fileURLToPath(new URL('./bin/dsh-task', import.meta.url)), 'utf8')
    assert.doesNotMatch(cliSource, /writeAtomic/)
    assert.doesNotMatch(cliSource, /\bwriteFile\b/)
  } finally {
    await chmod(sub, 0o700).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}

/** 1.5.0 性能工具：末尾行反向读取 / 有界并发 map 的语义与边界。 */
async function testTailAndConcurrency() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-tail-'))
  try {
    const file = join(dir, 'run.log')
    const lines = Array.from({ length: 500 }, (_, i) => `line-${i}-${'x'.repeat(200)}`)
    await writeFile(file, `${lines.join('\n')}\n`)
    assert.deepEqual(await readTailLines(file, 3), lines.slice(-3))
    assert.deepEqual(await readTailLines(file, 1000), lines)
    assert.deepEqual(await readTailLines(file, 0), [])
    // 无末尾换行 / 跨 64KB 块边界 / 文件不存在。
    await writeFile(file, 'a\nb\nc')
    assert.deepEqual(await readTailLines(file, 2), ['b', 'c'])
    assert.deepEqual(await readTailLines(join(dir, 'missing.log'), 2), [])

    let active = 0
    let maxActive = 0
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async n => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 10))
      active -= 1
      return n * 2
    })
    assert.deepEqual(out, [2, 4, 6, 8, 10])
    assert.equal(maxActive, 2, '有界并发必须同时跑满但不超限')
    assert.deepEqual(await mapLimit([], 4, () => { throw new Error('不应调用') }), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 1.6.0 心跳闸门：只拦整批带标记的 schedule；NOOP 丢弃、ACT 放行、worker 正常时 WARM。 */
async function testHeartbeatGate() {
  const scheduled = text => ({ source: { kind: 'schedule' }, content: [{ type: 'text', text }] })
  const composer = text => ({ source: { kind: 'composer' }, content: [{ type: 'text', text }] })
  const promptFor = (cwd, owner = 'sess-1') => `${HEARTBEAT_MARKER} ${JSON.stringify({ cwd, owner })}\n运行 dsh-task --tick-check`
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const marker = promptFor(dir)

  assert.equal(isTaskHeartbeat([scheduled(marker)]), true)
  assert.equal(isTaskHeartbeat([scheduled('other job')]), false)
  assert.equal(isTaskHeartbeat([composer(marker)]), false)
  assert.equal(isTaskHeartbeat([scheduled(marker), composer('hi')]), false)
  assert.equal(isTaskHeartbeat([]), false)

  // 空池：tick-check NOOP → 丢弃。
  let decision = await heartbeatDecision({ store, messages: [scheduled(marker)], step: 1 })
  assert.equal(decision.action, 'drop', JSON.stringify(decision))

  // 人打的同款文字 / 其它 schedule / 回合中投递：放行。
  assert.equal((await heartbeatDecision({ store, messages: [composer(marker)], step: 1 })).action, 'pass')
  assert.equal((await heartbeatDecision({ store, messages: [scheduled('other')], step: 1 })).action, 'pass')
  assert.equal((await heartbeatDecision({ store, messages: [scheduled(marker)], step: 2 })).action, 'pass')

  // 没有任务池：不能吞掉输入。
  const empty = await mkdtemp(join(tmpdir(), 'dsh-ts-no-pool-'))
  try {
    const noPool = new TaskStore(empty, { stateDir: '.dsh/tasks' })
    assert.equal((await heartbeatDecision({ store: noPool, messages: [scheduled(marker)], step: 1 })).action, 'pass')
  } finally {
    await rm(empty, { recursive: true, force: true })
  }

  // 有可派发任务：ACT → 放行给调度员。
  const data = await store.load()
  addTasks(data.backlog, [{ title: '心跳闸门放行', priority: 'P2', module: 'loop', acceptance: 'bash tests/run.sh' }])
  await store.saveBacklog(data.backlog)
  decision = await heartbeatDecision({ store, messages: [scheduled(marker)], step: 1 })
  assert.equal(decision.action, 'pass', JSON.stringify(decision))
  assert.match(decision.reason, /act/)

  // worker 正常在跑：NOOP 但仍在保温窗口 → WARM；超过窗口 → 丢弃。
  const warmDir = await makePlainDir()
  const warmStore = new TaskStore(warmDir, { stateDir: '.dsh/tasks' })
  await warmStore.init()
  await writeFile(warmStore.currentPath, JSON.stringify({ task: 'T-001', phase: 'running', started: Date.now() }))
  decision = await heartbeatDecision({ store: warmStore, messages: [scheduled(marker)], step: 1 })
  assert.equal(decision.action, 'warm', JSON.stringify(decision))
  await writeFile(warmStore.currentPath, JSON.stringify({ task: 'T-001', phase: 'running', started: Date.now() - 2 * 3600000 }))
  // 让看门狗看到「输出仍在增长」：否则 2 小时无输出会被判 IDLE，tick-check 的 ACT 会先放行。
  await warmStore.log('T-001 | TEST | recent output')
  decision = await heartbeatDecision({ store: warmStore, messages: [scheduled(marker)], step: 1 })
  assert.equal(decision.action, 'drop', JSON.stringify(decision))

  // pre-step 接线：drop → reject；非心跳 → next()。
  const gateDir = await makePlainDir()
  const gateStore = new TaskStore(gateDir, { stateDir: '.dsh/tasks' })
  await gateStore.init()
  const handlers = []
  const ctx = {
    on(name, fn) { handlers.push([name, fn]); return () => {} },
    effect(fn) { fn(); return () => {} },
  }
  registerHeartbeatGate(ctx, {})
  assert.equal(handlers[0][0], 'agent/pre-step')
  const next = async () => ({ kind: 'enter', messages: [] })
  const payload = { step: 1, messages: [scheduled(promptFor(gateDir))] }
  assert.deepEqual(await handlers[0][1](payload, next), { kind: 'reject' })
  // 1.7.0 及更早的静态模板只有标记、没有 cwd：没有 cwd 就必须 fail-open，不能猜进程目录。
  assert.deepEqual(await handlers[0][1]({ ...payload, messages: [scheduled(`${HEARTBEAT_MARKER}\n运行 dsh-task --tick-check`)] }, next), { kind: 'enter', messages: [] })
  assert.deepEqual(await handlers[0][1]({ ...payload, messages: [composer(promptFor(gateDir))] }, next), { kind: 'enter', messages: [] })
  // 另一个调度员会话的旧日程：owner 对不上 → 不替它判、不写日志。
  await gateStore.writeSession({ active: true, owner_session: 'sess-A' })
  assert.deepEqual(await handlers[0][1]({ ...payload, messages: [scheduled(promptFor(gateDir, 'sess-B'))] }, next), { kind: 'enter', messages: [] })
  assert.deepEqual(await handlers[0][1]({ ...payload, messages: [scheduled(promptFor(gateDir, 'sess-A'))] }, next), { kind: 'reject' })
  assert.equal(normalizeConfig({ heartbeatGate: false }).heartbeatGate, false)

  // 闸门观测：真实判定会落一行，统计能按动作聚合。
  assert.match(await readFile(gateStore.heartbeatLogPath, 'utf8'), /\| DROP \|/)
  let stats = await heartbeatStats(gateStore)
  assert.deepEqual({ total: stats.total, drop: stats.drop, warm: stats.warm, act: stats.act, error: stats.error }, { total: 2, drop: 2, warm: 0, act: 0, error: 0 })
  await recordHeartbeat(gateStore, { action: 'warm', reason: 'worker' })
  await recordHeartbeat(gateStore, { action: 'pass', reason: 'act', detail: 'ACT:待验证到期' })
  await recordHeartbeat(gateStore, { action: 'pass', reason: 'tick-check-failed' })
  stats = await heartbeatStats(gateStore)
  assert.deepEqual({ total: stats.total, drop: stats.drop, warm: stats.warm, act: stats.act, error: stats.error }, { total: 5, drop: 2, warm: 1, act: 1, error: 1 })
  assert.equal(stats.last.action, 'ERROR')

  await rm(dir, { recursive: true, force: true })
  await rm(gateDir, { recursive: true, force: true })
  await rm(warmDir, { recursive: true, force: true })
}

/** 1.8.0 调度员归属：同一工作区一个 owner；异会话拒绝、旧 session 兼容、超预算可接管。 */
async function testLoopOwnership() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, {})
  const loop = tools.find(t => t.name === 'task_loop')
  const execA = { agent: { id: 'sess-A' } }
  const execB = { agent: { id: 'sess-B' } }

  const a = await loop.execute({ action: 'start', max: 2, hours: 2 }, execA)
  assert.equal(a.data.pending, false)
  assert.equal(a.data.session.owner_session, 'sess-A')
  assert.match(a.text, /调度员 sess-A/)
  assert.match(await readFile(store.runLogPath, 'utf8'), /OWNER \| sess-A \|/)

  // 另一个会话 start：不写状态、不创建心跳，原 owner 不变。
  const ownerStarted = (await store.readSession()).owner_started
  const b = await loop.execute({ action: 'start', max: 2, hours: 2 }, execB)
  assert.equal(b.data.pending, true)
  assert.equal(b.data.owner, 'sess-A')
  assert.match(b.text, /另一个调度员会话/)
  assert.equal((await store.readSession()).owner_session, 'sess-A')
  assert.equal((await store.readSession()).owner_started, ownerStarted)

  // 非 owner 的 tick / stop 被拒；owner 自己可以。
  const tickB = await loop.execute({ action: 'tick' }, execB)
  assert.equal(tickB.data.blocked, true)
  assert.match(tickB.text, /不是 owner/)
  const stopB = await loop.execute({ action: 'stop', reason: 'hijack' }, execB)
  assert.equal(stopB.data.blocked, true)
  const statusB = await tools.find(t => t.name === 'task_status').execute({}, execB)
  assert.match(statusB.text, /调度员 sess-A/)
  const stopA = await loop.execute({ action: 'stop', reason: 'done' }, execA)
  assert.equal(stopA.data.blocked, undefined)

  // 停机后换会话 start 可以接管。
  const b2 = await loop.execute({ action: 'start', max: 2, hours: 2 }, execB)
  assert.equal(b2.data.pending, false)
  assert.equal(b2.data.session.owner_session, 'sess-B')

  // 1.7 旧 session 没有 owner：不锁死，start 时认领当前会话。
  await store.writeSession({ active: true, run_started: Date.now(), max: 2, hours: 2, done: 0, noprog: 0 })
  const legacy = await loop.execute({ action: 'start', max: 2, hours: 2 }, execA)
  assert.equal(legacy.data.pending, false)
  assert.equal(legacy.data.session.owner_session, 'sess-A')

  // 同一 owner 重启：允许。
  const again = await loop.execute({ action: 'start', max: 2, hours: 2 }, execA)
  assert.equal(again.data.pending, false)
  assert.equal(again.data.session.owner_session, 'sess-A')

  // owner 已超过 hours 预算：另一个会话可以接管，不必等原会话 stop。
  await store.writeSession({ active: true, run_started: Date.now() - 3 * 3600000, max: 2, hours: 2, done: 0, noprog: 0, owner_session: 'sess-A' })
  const takeover = await loop.execute({ action: 'start', max: 2, hours: 2 }, execB)
  assert.equal(takeover.data.pending, false)
  assert.equal(takeover.data.session.owner_session, 'sess-B')

  // 原会话确认失联：force 可显式接管，并留 TAKEOVER 记录。
  const forced = await loop.execute({ action: 'start', max: 2, hours: 2, force: true }, execA)
  assert.equal(forced.data.pending, false)
  assert.equal(forced.data.session.owner_session, 'sess-A')
  assert.match(await readFile(store.runLogPath, 'utf8'), /TAKEOVER \| sess-B -> sess-A \| force=1/)

  await rm(dir, { recursive: true, force: true })
}

/** 1.9.0 闸门判定复用：WARM / ACT 直接改写提示，模型不再重跑 tick-check；上下文保留。 */
async function testHeartbeatVerdictReuse() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const scheduled = text => ({ source: { kind: 'schedule' }, content: [{ type: 'text', text }] })
  const prompt = `${HEARTBEAT_MARKER} ${JSON.stringify({ cwd: dir, owner: 'sess-1' })}\n运行 dsh-task --tick-check`
  const contextMessage = { source: { kind: 'runtime' }, content: [{ type: 'text', text: 'CTX' }] }
  const echo = payload => async () => ({ kind: 'enter', messages: [...payload.messages, contextMessage] })
  const handlers = []
  registerHeartbeatGate({
    on(name, fn) { handlers.push([name, fn]); return () => {} },
    effect(fn) { fn(); return () => {} },
  }, {})
  const handler = handlers[0][1]

  // worker 在跑且正常：WARM 直接改成「只回点」，不再把 tick-check 交给模型。
  await writeFile(store.currentPath, JSON.stringify({ task: 'T-001', phase: 'running', started: Date.now() }))
  const warmPayload = { step: 1, messages: [scheduled(prompt)] }
  const warm = await handler(warmPayload, echo(warmPayload))
  assert.equal(warm.kind, 'enter')
  const warmText = JSON.stringify(warm.messages)
  assert.match(warmText, /WARM/)
  assert.match(warmText, /本轮不要调用工具/)
  assert.doesNotMatch(warmText, /dsh-task --tick-check/)
  assert.match(warmText, /CTX/)

  // 有活可干：ACT 带具体原因，模型直接加载 skill；上下文仍在。
  await rm(store.currentPath, { force: true })
  const data = await store.load()
  addTasks(data.backlog, [{ title: '心跳复用 ACT', priority: 'P2', module: 'loop', acceptance: 'node selftest.mjs' }])
  await store.saveBacklog(data.backlog)
  const actPayload = { step: 1, messages: [scheduled(prompt)] }
  const act = await handler(actPayload, echo(actPayload))
  assert.equal(act.kind, 'enter')
  const actText = JSON.stringify(act.messages)
  assert.match(actText, /ACT:/)
  assert.doesNotMatch(actText, /dsh-task --tick-check/)
  assert.match(actText, /task-loop/)
  assert.match(actText, /CTX/)

  // 两次判定都落日志，且没有走 gate-exception。
  const stats = await heartbeatStats(store)
  assert.deepEqual({ total: stats.total, warm: stats.warm, act: stats.act, error: stats.error }, { total: 2, warm: 1, act: 1, error: 0 })

  await rm(dir, { recursive: true, force: true })
}

/** 1.7.0 心跳 start/stop 提示 + task_status 的 24h 观测。 */
async function testHeartbeatLifecycleHints() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, {})
  const loop = tools.find(t => t.name === 'task_loop')
  const sessionExec = { agent: { id: 'sess-owner' } }
  const started = await loop.execute({ action: 'start', max: 3, hours: 2 }, sessionExec)
  assert.match(started.text, /schedule_create/)
  assert.match(started.text, /240/)
  assert.ok(started.text.includes(HEARTBEAT_MARKER))
  assert.equal(started.data.heartbeat.every_seconds, 240)
  assert.equal(started.data.session.owner_session, 'sess-owner')
  assert.ok(started.data.heartbeat.prompt.includes(JSON.stringify(dir)))
  assert.match(started.data.heartbeat.prompt, /"owner":"sess-owner"/)
  const stopped = await loop.execute({ action: 'stop', reason: 'test' }, sessionExec)
  assert.match(stopped.text, /schedule_delete/)

  await recordHeartbeat(store, { action: 'drop', reason: 'NOOP' })
  const status = await tools.find(t => t.name === 'task_status').execute({}, {})
  assert.match(status.text, /心跳闸门（24h）/)
  assert.match(status.text, /DROP 1/)
  assert.equal(status.data.heartbeat.drop, 1)

  await rm(dir, { recursive: true, force: true })
}

/** 1.6.0 空闲停机：循环空闲超过 idleStopMin 时 tick-check 返回 ACT:stop；0 关闭。 */
async function testIdleStop() {
  const dir = await makePlainDir()
  const store = new TaskStore(dir, { stateDir: '.dsh/tasks' })
  await store.init()
  await startLoop({ store, config: { defaultMaxTasks: 5, defaultMaxHours: 8, maxNoprog: 3 }, max: 5, hours: 8 })
  await rm(store.runLogPath, { force: true })
  const session = await store.readSession()
  session.run_started = Date.now() - 150 * 60000
  await store.writeSession(session)

  const res = await tickCheck({ store, config: { idleStopMin: 120 }, nowMs: Date.now() })
  assert.equal(res.action, 'ACT', JSON.stringify(res))
  assert.match(res.text, /空闲 150 分钟.*该停机/)

  const off = await tickCheck({ store, config: { idleStopMin: 0 }, nowMs: Date.now() })
  assert.equal(off.action, 'NOOP', JSON.stringify(off))

  assert.equal(normalizeConfig({}).idleStopMin, 120)
  assert.equal(normalizeConfig({ idleStopMin: 0 }).idleStopMin, 0)
  assert.equal(normalizeConfig({ idleStopMin: 1441 }).idleStopMin, 120)
  assert.equal(normalizeConfig({ idleStopMin: -1 }).idleStopMin, 120)

  await rm(dir, { recursive: true, force: true })
}

async function main() {  const tests = [
    ['backlog store + add + parse', testBacklogStore],
    ['verify tests + weakening audit', testVerifyAndWeakening],
    ['flaky 探针：交付 ±1 次失败 + 基线全绿 → FLAKY，failures 为空、重跑不改工作区', testFlakyProbeClassifies],
    ['flaky 探针：稳定失败 / 稳定通过 / 部分抖动仍按 FAIL_NEW / PASS / PASS_PREEXISTING', testFlakyProbeStable],
    ['flaky 探针：flakyProbe=0 退化为单次比对，一次都不重跑', testFlakyProbeDisabled],
    ['flaky 探针：重跑超时 / 解析不出失败用例 → FAIL_TIMEOUT / FAIL_UNPARSED，不无限重试', testFlakyProbeBounded],
    ['flaky 探针：验收流不计自动失败、不进 noprog，备注列出用例名', testFlakyAcceptNotAFailure],
    ['flaky 探针：FLAKY 进待验证带 hold 标记，timeoutDays 到期不默认通过', testFlakyHoldNoDefaultPass],
    ['先红后绿：天然会过的测试判 FAIL_NOT_RED，真回归测试 PASS', testRedGreenAcceptance],
    ['先红后绿：导入 / 收集 / 退化命令一律不放行，临时工作区清理', testRedGreenUncertain],
    ['先红后绿：验收流里拒掉天然会过的测试，换真测试后进待验证', testRedGreenAcceptFlow],
    ['先红后绿：标记冻结进定义指纹，删掉标记门禁仍生效', testRedGreenDefinitionFrozen],
    ['先红后绿：重启后 current 降级成 v1 形状并删标记，仍判篡改不自动验收', testRedGreenLegacyDowngrade],
    ['先红后绿：pytest 失败 id 精确归属，同文件旧失败不背书', testRedGreenPytest],
    ['先红后绿：真回归不被误判（cd 子目录 / vitest / node --test / ENOENT / 空格路径 / 自定义 runner / 只给行号的 test at）', testRedGreenFalseRed],
    ['先红后绿：两遍重跑相互隔离，状态文件不垫红', testRedGreenStateLeak],
    ['先红后绿：格式对不上转待决策，不指控 worker', testRedGreenAmbiguous],
    ['先红后绿：失败 id 解析边界（空格路径 / 用例名含 - / setup ERROR / test at 只给行号）', testParseFailureEdges],
    ['先红后绿：文件级失败不算归因，既有文件级失败不拖成待决策', testRedGreenFileLevel],
    ['先红后绿：无法归因不跳门禁、计自动失败且只给一次机会', testRedGreenAmbiguousFlow],
    ['先红后绿：歧义计无进展，第二次按 FAIL_NOT_RED 转阻塞（与文档一致）', testRedGreenAmbiguousNoProgress],
    ['先红后绿：cd 越出工作区判不可验证，不计自动失败、不占歧义额度', testRedGreenCdOutsideUnverifiable],
    ['改弱审计：未说明的改动记验收失败，与歧义合成一条（不挂两张单）', testWeakeningUnexplainedSingleFailure],
    ['先红后绿：TEST_CMD 只 overlay 入口脚本，不 overlay 参数里的源码', testRedGreenEntryOnlyOverlay],
    ['先红后绿：参数位带 shebang 的源码也不 overlay（真回归判 PASS，天然会过判 FAIL_NOT_RED）', testRedGreenShebangArgNotOverlay],
    ['先红后绿：文件快照模式同样核对', testRedGreenFileMode],
    ['loop start / inbox merge / decision report', testDecisionAndInbox],
    ['claim + accept happy path + nonce gate', testClaimAcceptHappy],
    ['派发锁：同一 NONCE 只允许一个 subagent，交付后释放', testDispatchLease],
    ['审计证据：开工提交 / 定义指纹 / 测试结论 / 输出尾部进 run.log 与归档记录', testAuditEvidence],
    ['审计证据：文件快照模式的开工提交记为快照模式', testAuditEvidenceFileMode],
    ['file mode: claim + accept happy path', testFileModeHappy],
    ['file mode: FAIL_NEW baseline', testFileModeFailNew],
    ['file mode: weakening + rollback', testFileModeWeakeningAndRollback],
    ['halt / resume / requeue', testHaltResumeRequeue],
    ['派发前脏文件：tick 返回提醒（默认照常派发）', testDispatchDirtyTreeWarn],
    ['派发前脏文件：requireCleanTree 挂待决策不派发，清理后恢复', testDispatchDirtyTreeRequireClean],
    ['待验证超时配置：缺省 7 / 0 关闭 / 旧 backlog 兼容', testVerifyTimeoutConfig],
    ['待验证：到期前提示 + 超时默认通过 + 不可达转待决策', testVerifyTimeoutPass],
    ['待验证补课：错过预告的过期任务首次检查归档 / 刚到期只预告 / hold 不动 / 状态分区', testVerifyTimeoutCatchUp],
    ['待验证：老报告待补 + 别默认通过 hold', testManualVerifyHold],
    ['自动验收：规则 a / 规则 b / 手动单步不自动验收', testAutoAcceptRules],
    ['衍生任务 P3 只录不做 + 安全例外入队', testDerivedP3Security],
    ['BASELINE_RED：修复任务 P3 只录不做 + 不计 noprog', testBaselineRedDerived],
    ['打回已归档任务：重开', testRejectReopenArchived],
    ['通知：默认静默 / 开关 / 命令注入 / 去重 / 超时 / 主流程接线', testNotifyPolicy],
    ['看门狗：IDLE / SPIN / OK 三态 + WATCHDOG 行 + 状态建议', testWatchdogStates],
    ['看门狗：nudge→建议停止 宽限 watchdogNudgeGraceMin 可配置（默认 40）', testWatchdogNudgeGrace],
    ['tick-check：worker 在跑 / 看门狗正常 → NOOP；交付 / inbox / 待验证到期 / 看门狗告警 → ACT', testTickCheck],
    ['tick-check CLI：一行输出、退出码 0、无任务池 NOOP', testTickCheckCli],
    ['心跳闸门：NOOP 丢弃 / ACT 放行 / worker 正常 WARM / pre-step 接线', testHeartbeatGate],
    ['心跳观测：闸门落日志 / 24h 计数 / start-stop 提示 / task_status 展示', testHeartbeatLifecycleHints],
    ['心跳判定复用：WARM / ACT 改写提示、保留上下文、不再重跑 tick-check', testHeartbeatVerdictReuse],
    ['调度员归属：异会话 start/tick/stop 被拒，停机后可接管，旧 session 兼容，超预算可接管', testLoopOwnership],
    ['空闲停机：超过 idleStopMin 返回 ACT:stop，0 关闭', testIdleStop],
    ['run.log 事件：DISPATCH / WATCHDOG / DECIDED / REJECTED / ROLLBACK', testRunLogEvents],
    ['定义指纹：派发返回 / run.log 带 definition_hash，验收不传参按派发时指纹兜底', testDispatchDefinitionHash],
    ['答复路由：中文「通过」归档 / 过期通过跳过 / 进行中不被打回 / 归档重开', testDecisionRouting],
    ['高风险：依赖段 / lock 文件变化才算，只改 script 不算', testRiskyDependencies],
    ['测试改动标记：只新增不打标；改弱有说明只打标不挂待决策', testWeakeningMarkers],
    ['基线修复：不受层级上限、查重复用 ID、写进依赖列', testBaselineRepairReuse],
    ['后续迹象：LATER / 用户可见 / 排序与备注子句', testVerifySignalsOrder],
    ['单任务时间线：已归档任务 / 未知 ID 给范围', testTaskTimeline],
    ['任务定义冻结：挪目标转待决策 / 先改再报失败不再派发 / 重交付不误报 / 旧 current 兼容', testDefinitionFreeze],
    ['任务定义冻结：文件快照模式也能发现', testDefinitionFreezeFileMode],
    ['外部验证边角：重复录入不丢 / v1 记录兼容 / 重交不重复标记 / 核对后恢复默认通过', testExternalEdgeCases],
    ['硬超时与看门狗自动停：taskStaleMinutes / watchdogAutoStopMin', testStaleAndAutoStop],
    ['外部验证：录入即 hold、指纹冻结、交付带标记不自动验收', testExternalVerification],
    ['任务定义冻结加固：防篡改 current / 规则 b 字段 / 伪造前导子句 / 反斜杠往返 / halt 恢复 / 删行重建', testDefinitionHardening],
    ['中断恢复不许孤立在途任务：有任务进行中时拒绝认领新的', testNoOrphanOnReclaim],
    ['重复优先级分节：第二节的任务不被吞、写回合并成一份', testDuplicatePrioritySections],
    ['停机摘要带 backlog 体积告警：正常不报、超限必报', testLoopSummarySizeWarning],
    ['有利关系排序：同优先级内被引用多的先选中，同分稳定、不越级', testBenefitOrdering],
    ['重复任务 ID 被拦下并点名：跨优先级重复时拒绝写盘', testDuplicateTaskIdRejected],
    ['有利指向不存在或自己时不计数，状态里提示', testDanglingBenefit],
    ['并发认领同一任务只有一个成功：另一个被拒且 current 的 nonce 属于成功者', testConcurrentClaim],
    ['跨进程锁：临界区不交错、陈旧锁可接管、异常也释放', testWithLockSemantics],
    ['并发验收同一份报告只跑一遍：另一个被拒且只写一条证据', testConcurrentAccept],
    ['成功交付后无进展计数归零：失败-成功-失败应回到 1 而不是 2', testNoprogResetsOnSuccess],
    ['验收占用提示带剩余时长，陈旧锁可接管', testAcceptBusyMessage],
    ['机器验收失败也按 rollback 回滚（HEAD 回 START_SHA、留存 ref）', testMachineFailureRollback],
    ['多报告块取口令匹配的一块（模板在前不挤掉真报告）', testReportBlockSelection],
    ['原型链键查表只提示不判死：裸查表报，hasOwn/数组下标不报', testProtoLookupWarning],
    ['验收标准字面量必须落地：写错消息判失败，写对可过，命令/路径/无标记不介入', testAcceptanceLiteralConsistency],
    ['高风险区域 + 空 GATE 判验收失败，补 GATE 后同一交付可通过', testRiskyGateEmptyFails],
    ['派发时风险预判：命中高风险 / 锁文件 / 清单才提示，普通任务不噪声，GATE 强制非空', testRiskPredictionAtDispatch],
    ['backlog 转义幂等：反斜杠 / 竖线备注连写 5 轮不涨；超单格 / 超体积 / 单次暴涨拒绝写入并点名任务；超大文件下 status / stop 不抛异常', testBacklogEscapeGuards],
    ['上下文丢失再定向：系统提示一行指引 + task_status 恢复锚点（任务 / phase / nonce / 已交付数）', testContextRecoveryAnchor],
    ['writeText 原子写：成功内容完整 / 失败原文件不变且临时文件不残留 / 连续与并发写不泄漏', testWriteTextAtomic],
    ['性能工具：run.log 末尾行反向读取 / 有界并发 map 的语义与边界', testTailAndConcurrency],
    ['skill 文档：主干体积上限、按需子文档、共享判据只留一份、打包与 README 覆盖', testSkillDocs],
    ['市场素材：screenshots.json 指向的文件都存在、GIF ≤8MB', testMarketAssets],
  ]
  for (const [name, fn] of tests) {
    try {
      await fn()
      results.push({ name, ok: true })
      console.log(`PASS  ${name}`)
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message ?? error) })
      console.log(`FAIL  ${name} :: ${String(error?.stack ?? error)}`)
    }
  }
  if (results.some(r => !r.ok)) process.exitCode = 1
}
main()
