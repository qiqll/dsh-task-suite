import { join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { STATUS, PRIORITIES, PRIORITY_TITLES, BACKLOG_LIMITS } from './markdown.js'
import {
  taskById, addTasks, nextTask, claimTask, writePlan, countsOf, acceptanceClause, addDecision,
  definitionDrift, handleDefinitionDrift, forgetDefinition, staleMs, claimRecordedDefinitionHash,
} from './tasks.js'
import { routeDecision } from './decide.js'
import { day, epoch, formatDuration, git, gitText, readText, truncate, humanBytes } from './util.js'
import { dirtyPaths } from './verify.js'
import { normalizeConfig } from './store.js'
import { diffAgainstSnapshot } from './filesnapshot.js'
import { checkVerifyTimeout, describeVerifyRows } from './verifyflow.js'
import { notifyTask } from './notify.js'
import { clearDispatchLease } from './dispatchlock.js'


export function timeoutSummary(timeout) {
  if (!timeout) return ''
  const parts = []
  if (timeout.closed?.length) parts.push(`到期默认通过已归档：${timeout.closed.map(c => `${c.task}（${c.days} 天）`).join('、')}`)
  if (timeout.caught_up?.length) parts.push(`补课：${timeout.caught_up.map(c => `${c.task}（错过预告，按到期日处理）`).join('、')}`)
  if (timeout.announced?.length) parts.push(`明天默认通过（先看的在前，✓ = 已有后续使用迹象）：${timeout.announced.map(a => `${a.task}${a.tier === 3 ? '✓' : ''}`).join('、')}（有问题用 task_reject 打回）`)
  if (timeout.held?.length) parts.push(`不默认通过（高风险 / 改测试 / flaky / 机器无法核对 / 已设置）：${timeout.held.map(h => h.task).join('、')}`)
  if (timeout.decisions?.length) parts.push(`交付提交不可达转待决策：${timeout.decisions.map(d => d.task).join('、')}`)
  return parts.length ? `\n\n待验证到期检查：${parts.join('；')}` : ''
}

/**
 * worker 停滞看门狗（对齐 claude-task 0.3.8 的 worker_progress.sh，只读）。
 *
 * 心跳时比较两个时间戳，不读 transcript、不给 subagent 发消息：
 * - out  = worker 输出（current.output 指向的文件，缺省用 auto/run.log）多久没增长 → IDLE
 * - tree = 工作区多久没变（新提交 / 非开工脏文件的改动）→ 输出在长但 tree 不动 = SPIN
 * 命中时写一行 `WATCHDOG`，并在 tick / task_status 里给调度员「建议 nudge / 建议停止」。
 */
const WATCHDOG_LOG_GAP_MS = 10 * 60 * 1000
const WATCHDOG_SCAN_LIMIT = 4000
const WATCHDOG_SKIP_DIRS = new Set([
  '.git', 'node_modules', '.dsh', '.claude', 'dist', 'build', 'out', 'target',
  'coverage', 'venv', '.venv', '__pycache__', '.next', '.cache', '.idea',
])

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function watchdogThresholds(config = {}) {
  return {
    enabled: config.watchdog !== false,
    idleMin: positiveNumber(config.watchdogIdleMin, 30),
    spinMin: positiveNumber(config.watchdogSpinMin, 60),
    // IDLE 从「建议 nudge」升级为「建议停止」的宽限期（默认 40 分钟，替代写死的 40）。
    nudgeGraceMin: positiveNumber(config.watchdogNudgeGraceMin, 40),
    // 0 = 只给建议，不自动停（默认）。
    autoStopMin: Number.isFinite(Number(config.watchdogAutoStopMin)) && Number(config.watchdogAutoStopMin) > 0
      ? Number(config.watchdogAutoStopMin) : 0,
  }
}

async function mtimeOf(path) {
  try { return (await stat(path)).mtimeMs } catch { return 0 }
}

async function scanNewestMtime(root, store, limit = WATCHDOG_SCAN_LIMIT) {
  const stateRel = store.rel(store.dir)
  let best = 0
  let seen = 0
  const walk = async (dir, depth) => {
    if (depth > 8 || seen >= limit) return
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (seen >= limit) return
      if (WATCHDOG_SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      const rel = store.rel(full)
      if (rel === stateRel || rel.startsWith(`${stateRel}/`)) continue
      if (entry.isDirectory()) { await walk(full, depth + 1); continue }
      if (!entry.isFile()) continue
      seen++
      const t = await mtimeOf(full)
      if (t > best) best = t
    }
  }
  await walk(root, 0)
  return best
}

async function newestTreeMtime({ store, current, startedMs }) {
  const stateRel = `${store.rel(store.dir)}/`
  const baseline = new Set((current.dirty || []).map(p => String(p).replace(/^\.\//, '')))
  let newest = startedMs
  const startSha = String(current.start_sha || '')
  const repo = await git(store.root, ['rev-parse', '--is-inside-work-tree'])
  const gitMode = repo.ok && startSha && !startSha.startsWith('file:')
  if (!gitMode) return Math.max(newest, await scanNewestMtime(store.root, store))

  const head = await gitText(store.root, ['rev-parse', 'HEAD'])
  if (head && head !== startSha) {
    const committed = Number(await gitText(store.root, ['log', '-1', '--format=%ct', 'HEAD']))
    if (Number.isFinite(committed) && committed * 1000 > newest) newest = committed * 1000
  }
  const status = await git(store.root, ['--no-optional-locks', 'status', '--porcelain', '-z', '-uall'])
  let skipNext = false
  for (const entry of String(status.stdout || '').split('\0')) {
    if (!entry) { skipNext = false; continue }
    if (skipNext) { skipNext = false; continue }
    const code = entry.slice(0, 2)
    const path = entry.slice(3)
    if (/[RC]/.test(code)) skipNext = true
    if (!path || path.startsWith(stateRel) || path === stateRel.slice(0, -1)) continue
    if (baseline.has(path)) continue
    const t = await mtimeOf(join(store.root, path))
    if (t > newest) newest = t
  }
  return newest
}

const DISPATCHER_ONLY_LINE_RE = /\| (WATCHDOG|NOTIFY) \|/

/**
 * 「worker 输出」最后活跃时间：current.output（若配置）> run.log 里最后一条非看门狗/非通知的
 * 事件时间。看门狗自己写 run.log 不算输出增长，否则 IDLE 会被自己的日志刷成 SPIN。
 * 旧格式日志（无 ISO 前缀）只能退回文件 mtime。
 */
async function outputLastActivity(store, current, startedMs) {
  let outAt = startedMs
  if (current.output && typeof current.output === 'string') {
    const t = await mtimeOf(current.output)
    if (t > outAt) outAt = t
  }
  let parsed = 0
  let hasLines = false
  try {
    const lines = (await readText(store.runLogPath)).split(/\r?\n/).filter(Boolean)
    hasLines = lines.length > 0
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \| (.*)$/.exec(lines[i])
      if (!m) continue
      if (DISPATCHER_ONLY_LINE_RE.test(m[2])) continue
      parsed = Date.parse(m[1])
      if (!Number.isFinite(parsed)) parsed = 0
      break
    }
  } catch {}
  if (parsed > outAt) return parsed
  if (!parsed && hasLines) {
    const t = await mtimeOf(store.runLogPath)
    if (t > outAt) outAt = t
  }
  return outAt
}

/** 只读采集信号：不写文件、不改 current。current 不存在时返回 null。 */
export async function workerSignals({ store, current, nowMs = epoch() } = {}) {
  const cur = current || (await store.readCurrent())
  if (!cur) return null
  const startedMs = Number(cur.started) || nowMs
  const outAt = await outputLastActivity(store, cur, startedMs)
  const treeAt = await newestTreeMtime({ store, current: cur, startedMs })
  return {
    task: cur.task,
    title: cur.title,
    phase: cur.phase,
    nonce: cur.nonce,
    worker: cur.worker,
    startedMs,
    outAt,
    treeAt,
    outMin: Math.max(0, Math.floor((nowMs - outAt) / 60000)),
    treeMin: Math.max(0, Math.floor((nowMs - treeAt) / 60000)),
    recent: await store.logTail(3),
  }
}

export function judgeWatchdog(signals, thresholds = watchdogThresholds()) {
  if (!signals) return 'OK'
  if (signals.outMin >= thresholds.idleMin) return 'IDLE'
  if (signals.treeMin >= thresholds.spinMin) return 'SPIN'
  return 'OK'
}

/** 给调度员的建议（不直接操作 worker：DSH 侧只给建议）。 */
export function watchdogAdvisory(signals, thresholds = watchdogThresholds()) {
  if (!signals || signals.verdict === 'OK') return { verdict: 'OK', suggestion: '', nudge: false, autoStop: false, text: '' }
  const tail = signals.nonce ? `（报告口令 ${signals.nonce}）` : ''
  // 卡满 autoStopMin（从首次命中看门狗算起）：给出「该自动停」的判定，由心跳会话执行 interrupt。
  const stuckMin = signals.stuckMin ?? 0
  const autoStop = thresholds.autoStopMin > 0 && stuckMin >= thresholds.autoStopMin
  const autoHint = autoStop
    ? `⏱ 已卡 ${stuckMin} 分钟（阈值 ${thresholds.autoStopMin}，watchdogAutoStopMin），该自动停了：用 \`interrupt_agent\` 停掉 ${signals.worker || 'worker'}，然后 \`task_accept\` 同一报告口令的空报告会被拒 —— 直接按「停滞」处理：\`task_loop action=halt\` 记断点，或把 current 的 phase 改为 review_pending 后由调度员按 FAILED 结案。`
    : ''
  if (signals.verdict === 'IDLE') {
    // 阈值 idleMin + nudge 宽限 grace = 「建议停止」的触发点；默认 30 + 40 = 70 分钟。
    const grace = thresholds.nudgeGraceMin ?? 40
    const over = signals.outMin >= thresholds.idleMin + grace
    const stopHint = over
      ? `已超出阈值 ${grace} 分钟（watchdogNudgeGraceMin），建议停止：用 \`interrupt_agent\` 停掉 ${signals.worker || 'worker'}，按 FAILED（停滞）处理${tail}，再 tick。`
      : `若 nudge 后仍无输出，下一轮给「建议停止」。`
    return {
      verdict: 'IDLE',
      nudge: true,
      autoStop,
      stuckMin,
      graceMin: grace,
      suggestion: autoStop ? '该自动停' : over ? '建议停止' : '建议 nudge',
      text: `⏱ worker ${signals.task} 疑似卡住：输出 ${signals.outMin} 分钟无增长（仓库 ${signals.treeMin} 分钟无变化，阈值 ${thresholds.idleMin} 分钟）。建议 nudge：本插件不能直接给 subagent 发消息，先确认它是否在跑长命令，必要时用平台工具催一次。${stopHint}${autoHint ? `\n${autoHint}` : ''}`,
    }
  }
  return {
    verdict: 'SPIN',
    nudge: false,
    autoStop,
    stuckMin,
    suggestion: autoStop ? '该自动停' : '建议停止',
    text: `⏱ worker ${signals.task} 疑似原地打转：输出仍在增长，但 ${signals.treeMin} 分钟没有新提交/文件变化（阈值 ${thresholds.spinMin} 分钟）。建议停止：用 \`interrupt_agent\` 停掉 ${signals.worker || 'worker'}，按失败路径处理（保留提交${tail}），再 tick。${autoHint ? `\n${autoHint}` : ''}`,
  }
}

/**
 * 心跳用：采集 → 判定 → 命中时写 WATCHDOG 行（同判定 10 分钟内不重复写）。
 * phase 不是 running（如 review_pending 特意在等）时不检测。
 */
export async function checkWatchdog({ store, config = {}, nowMs = epoch() } = {}) {
  const thresholds = watchdogThresholds(config)
  if (!thresholds.enabled) return null
  const current = await store.readCurrent()
  if (!current || current.phase !== 'running') return null
  const signals = await workerSignals({ store, current, nowMs })
  signals.verdict = judgeWatchdog(signals, thresholds)
  // 卡了多久：从 current.watchdog.since（首次命中看门狗的时间）算起；刚命中就从现在算。
  // since 是「本轮开工以来第一次被判停滞」的时间：OK 也保留，否则 20 分钟抖一次心跳的 worker
  // 永远攒不满 watchdogAutoStopMin（它恰恰是最该停的那类）。claim 时 naturally 重写 current 清空。
  const since = Number(current.watchdog?.since || 0) || nowMs
  signals.stuckMin = signals.verdict === 'OK' ? 0 : Math.max(0, Math.floor((nowMs - since) / 60000))
  signals.advisory = watchdogAdvisory(signals, thresholds)
  if (signals.verdict === 'OK') {
    if (current.watchdog && current.watchdog.verdict !== 'OK') {
      await store.writeCurrent({ ...current, watchdog: { ...current.watchdog, verdict: 'OK', at: nowMs } })
    }
    return signals
  }
  const last = current.watchdog
  const shouldLog = !last || last.verdict !== signals.verdict || nowMs - Number(last.at || 0) >= WATCHDOG_LOG_GAP_MS
  if (shouldLog) {
    const recent = signals.recent
      .map(line => String(line).replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z \| /, ''))
      .join(' / ')
    await store.log(`${signals.task} | WATCHDOG | ${signals.verdict} | out=${signals.outMin}m tree=${signals.treeMin}m stuck=${signals.stuckMin}m | ${signals.advisory.suggestion} | 最近活动：${truncate(recent || '（无）', 200)}`)
    await store.writeCurrent({ ...current, watchdog: { verdict: signals.verdict, at: nowMs, since: current.watchdog?.since || nowMs } })
  }
  return signals
}

/** 只读版本（task_status 用）：不写日志、不改 current。 */
export async function inspectWatchdog({ store, config = {}, nowMs = epoch() } = {}) {
  const thresholds = watchdogThresholds(config)
  if (!thresholds.enabled) return null
  const current = await store.readCurrent()
  if (!current || current.phase !== 'running') return null
  const signals = await workerSignals({ store, current, nowMs })
  signals.verdict = judgeWatchdog(signals, thresholds)
  const since = Number(current.watchdog?.since || 0) || nowMs
  signals.stuckMin = signals.verdict === 'OK' ? 0 : Math.max(0, Math.floor((nowMs - since) / 60000))
  signals.advisory = watchdogAdvisory(signals, thresholds)
  signals.idleMin = thresholds.idleMin
  signals.spinMin = thresholds.spinMin
  signals.nudgeGraceMin = thresholds.nudgeGraceMin
  signals.autoStopMin = thresholds.autoStopMin
  return signals
}

export function watchdogSummary(signals) {
  if (!signals || signals.verdict === 'OK') return ''
  const auto = signals.autoStopMin ? `（卡满 ${signals.autoStopMin} 分钟自动给「该自动停」）` : ''
  return `\n\n**⚠ worker 停滞看门狗**${auto}\n${signals.advisory.text}`
}

function inboxItems(entry) {
  const body = String(entry.body ?? '').trim()
  const lines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const bullet = lines.filter(l => /^[-*]\s+/.test(l))
  if (bullet.length > 1) {
    return bullet.map(line => {
      const text = line.replace(/^[-*]\s+/, '')
      const acc = /验收：(.+)$/.exec(text)
      const clean = text.replace(/[；;]\s*验收：.+$/, '')
      return { title: clean, acceptance: acc ? acc[1].trim() : entry.acceptance, externalCheck: entry.externalCheck, module: entry.module, priority: entry.priority, note: text }
    })
  }
  const first = lines[0] || entry.title || '（空投递）'
  return [{ title: entry.title || first, acceptance: entry.acceptance, externalCheck: entry.externalCheck, module: entry.module, priority: entry.priority, note: body }]
}

export async function mergeInbox({ store, config }) {
  const entries = await store.readInbox()
  const result = { tasks: [], decisions: [], merged: [], errors: [] }
  for (const entry of entries) {
    try {
      if (entry.type === 'decision') {
        const ref = entry.ref
        if (!ref) { result.errors.push(`${entry.file}: 缺少 ref，无法处理决策`); continue }
        const data = await store.load()
        const answer = entry.body.trim()
        const routed = await routeDecision(store, data.backlog, ref, answer, { source: 'inbox' })
        if (routed.action === 'unknown') { result.errors.push(`${entry.file}: ${routed.text}`); continue }
        // 过期的批量确认（任务已不在待验证）照常移进 .merged，不报错、不记事件。
        result.decisions.push({ task: ref, action: routed.action, answer, previous: routed.previous, text: routed.text })
        if (routed.event) await store.log(`${ref} | ${routed.event} | inbox/${routed.action} | ${truncate(answer, 120)}`)      } else {
        const items = inboxItems(entry)
        const data = await store.load()
        const backlog = data.backlog
        const added = addTasks(backlog, items, {})
        await store.saveBacklog(backlog)
        result.tasks.push(...added.added)
        if (added.duplicates.length) result.decisions.push(...added.duplicates.map(d => ({ task: d.id, action: 'duplicate', answer: entry.body })))
      }
      await store.archiveInbox(entry)
      result.merged.push(entry.file)
    } catch (error) {
      result.errors.push(`${entry.file}: ${error?.message ?? error}`)
    }
  }
  if (result.merged.length) {
    await store.log(`INBOX | merged ${result.merged.length} | tasks ${result.tasks.length} | decisions ${result.decisions.length}`)
  }
  return result
}

export function ownerTag(owner) {
  const value = String(owner || '').trim()
  return value ? value.slice(0, 8) : 'legacy'
}

/**
 * 启动循环。`owner` 是发起会话的 id：同一工作区只允许一个会话成为调度员。
 * 另一个会话仍在预算内运行时返回 `pending`，不写任何状态；预算已用完的旧 owner 可被接管。
 * `owner` 缺省（旧调用 / 测试）时保留旧 owner，不阻塞。
 */
export async function startLoop({ store, config, max, hours, owner = '', force = false }) {
  if (!(await store.initialized())) throw new Error('任务池未初始化，请先调用 task_init。')
  const previous = (await store.readSession()) || {}
  const ownerId = String(owner || '').trim()
  const previousOwner = String(previous.owner_session || '').trim()
  const previousActive = previous.active !== false
  const takeover = previousActive && previousOwner && ownerId && previousOwner !== ownerId
  if (takeover && !force) {
    const budgetHours = Number(previous.hours)
    const elapsed = epoch() - Number(previous.run_started || 0)
    const overBudget = Number.isFinite(budgetHours) && budgetHours > 0 && elapsed >= budgetHours * 3600000
    if (!overBudget) {
      return {
        session: previous,
        current: await store.readCurrent(),
        branch: '',
        onMain: false,
        pending: true,
        owner: previousOwner,
      }
    }
  }
  const session = {
    run_started: epoch(),
    max: Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : (previous.max ?? config.defaultMaxTasks),
    hours: Number.isFinite(Number(hours)) && Number(hours) > 0 ? Number(hours) : (previous.hours ?? config.defaultMaxHours),
    done: 0,
    noprog: 0,
    active: true,
    started_at: day(),
    owner_session: ownerId || previousOwner || '',
    owner_started: epoch(),
  }
  await store.writeSession(session)
  await store.clearStop()
  const current = await store.readCurrent()
  await store.log(`START | max=${session.max} hours=${session.hours}`)
  if (takeover) await store.log(`TAKEOVER | ${ownerTag(previousOwner)} -> ${ownerTag(ownerId)} | force=${force ? 1 : 0}`)
  if (session.owner_session) await store.log(`OWNER | ${ownerTag(session.owner_session)} | since=${session.owner_started}`)
  const branch = await gitText(store.root, ['branch', '--show-current'])
  return { session, current, branch, onMain: /^(master|main)$/.test(branch), pending: false, owner: session.owner_session }
}

/** 脏文件列表的短摘要（最多 8 个，避免撑爆返回文本）。 */
export function dirtyPreview(dirty) {
  const list = (dirty || []).filter(Boolean)
  if (!list.length) return ''
  return list.length > 8 ? `${list.slice(0, 8).join('、')} 等 ${list.length} 个` : list.join('、')
}

/**
 * 派发前的工作区检查（T-022）。
 *
 * 开工前残留的未提交改动在 worker 开工时就已存在：验收时容易被当成本任务的改动，
 * 也会让基线测试失真。默认只在 tick 返回里提醒、不阻断派发；`config.requireCleanTree=true`
 * 时由 loopTick 把待派发的任务挂「待决策」、不认领。
 */
export function dirtyTreeAdvisory(dirty) {
  const list = (dirty || []).filter(Boolean)
  if (!list.length) return ''
  return `⚠ 工作区有 ${list.length} 个未提交改动（${dirtyPreview(list)}）：它们在 worker 开工前就存在，验收时容易被当成本任务的改动，也可能让测试基线失真。建议先提交或清理再派发；配置 requireCleanTree=true 可改为直接拦下（挂「待决策」，不派发）。`
}

// 「脏工作区」待决策行的固定开头：用来判断是否已经为同一状况挂过一条，避免每轮 tick 挂一个新任务。
const DIRTY_TREE_QUESTION_RE = /^工作区有 \d+ 个未提交改动/

export async function loopTick({ store, config }) {
  const cfg = normalizeConfig(config)
  const session = await store.readSession()
  if (!session || session.active === false) {
    return { action: 'not_running', text: '自动循环未运行。用 `task_loop action=start` 启动，或用 `task_pick` 单步执行。' }
  }
  if (await store.stopRequested()) {
    return { action: 'stop', reason: 'STOP 文件存在', text: '已请求停机（STOP 存在）。不再派发；请调用 `task_loop action=stop` 做收尾总结。' }
  }
  const elapsedH = (epoch() - session.run_started) / 3600000
  if (session.done >= session.max) return stopReason('达到本次交付上限', session, config)
  if (elapsedH >= session.hours) return stopReason('达到本次最长时长', session, config)
  if (session.noprog >= config.maxNoprog) return stopReason(`连续 ${session.noprog} 次无进展`, session, config)

  const merge = await mergeInbox({ store, config })
  // 待验证到期检查：合并 inbox 之后、挑任务之前跑（心跳 idle 时也会跑到）。
  const timeout = await checkVerifyTimeout({ store })
  const due = timeoutSummary(timeout)

  const current = await store.readCurrent()
  if (current) {
    if (current.phase === 'accepted') {
      await store.clearCurrent()
    } else if (current.phase === 'halted') {
      return { action: 'halted', current, text: `任务 ${current.task} 被叫停，phase=halted。向需求方复述断点（${current.halt_note || '未记录'}），问是继续还是放回队列。不回滚。${due}`, merge, timeout }
    } else if (current.phase === 'running' || current.phase === 'review_pending' || current.phase === 'accepting') {
      const stale = epoch() - (current.started || epoch()) > staleMs(config)
      // review_pending 是 worker 特意在等调度员，不看看门狗。
      const watchdog = current.phase === 'running' ? await checkWatchdog({ store, config }) : null
      const watchdogText = watchdog && watchdog.verdict !== 'OK' ? `\n\n${watchdog.advisory.text}` : ''
      return {
        action: stale ? 'stale' : 'waiting',
        current,
        stale,
        watchdog,
        text: (stale
          ? `worker ${current.worker} 开工已超过 ${Math.round(staleMs(config) / 60000)} 分钟（${formatDuration(epoch() - current.started)}，taskStaleMinutes 可调）。用 interrupt_agent 停掉它，然后按 task-worker 的失败路径提交/处理 FAILED（报告口令 ${current.nonce}）。${due}`
          : `任务 ${current.task} 正由 ${current.worker} 处理（phase=${current.phase}，已 ${formatDuration(epoch() - current.started)}）。等完成通知，不要并行开工。${due}`) + watchdogText,
        merge,
        timeout,
      }
    }
  }

  const data = await store.load()
  const backlog = data.backlog
  const pick = nextTask(backlog, data.archived)
  if (!pick.task) {
    return {
      action: 'idle',
      text: `没有可派发的任务。待决策 ${backlog.decisions.length} 条，阻塞 ${backlog.tasks.filter(t => t.status === STATUS.BLOCKED).length} 条，待验证 ${backlog.tasks.filter(t => t.status === STATUS.VERIFY).length} 条。${due}`,
      counts: countsOf(backlog).counts,
      decisions: backlog.decisions,
      blocked: pick.blocked.slice(0, 8).map(b => ({ task: b.task.id, reason: b.reason })),
      verifyRows: describeVerifyRows(backlog),
      merge,
      timeout,
    }
  }
  const task = pick.task
  // 派发前工作区检查：文件模式按开工快照比对，残留改动不会被算成 worker 的改动，跳过。
  const dirty = store.config.mode === 'file' ? [] : await dirtyPaths(store.root)
  if (dirty.length && cfg.requireCleanTree) {
    const existing = backlog.decisions.find(d => DIRTY_TREE_QUESTION_RE.test(d.question || ''))
    if (existing) {
      return {
        action: 'decision',
        task: { id: task.id, title: task.title, priority: task.priority, module: task.module },
        dirty,
        decisions: backlog.decisions,
        current: null,
        merge,
        timeout,
        text: `⚠ 工作区仍有 ${dirty.length} 个未提交改动（${dirtyPreview(dirty)}）。${existing.task} 的待决策（${existing.since}）还没答复，本轮不派发、也不重复挂起。清理后答复该条，再 tick 即会重新派发。${due}`,
      }
    }
    task.status = STATUS.DECISION
    addDecision(backlog, {
      task: task.id,
      question: `工作区有 ${dirty.length} 个未提交改动（${dirtyPreview(dirty)}），requireCleanTree 已开启，未派发 ${task.id}`,
      options: `A（推荐）先提交 / 清理这些改动，答复后 tick 重新派发；B 暂时关闭 requireCleanTree（cordis.patch.yml 的 config）后重试`,
      since: day(),
    })
    await store.saveBacklog(backlog)
    await writePlan(store, backlog, await store.archivedIds(), null)
    return {
      action: 'decision',
      task: { id: task.id, title: task.title, priority: task.priority, module: task.module, acceptance: acceptanceClause(task.note) },
      dirty,
      decisions: backlog.decisions,
      current: null,
      merge,
      timeout,
      text: `⚠ 未派发 ${task.id}：工作区有 ${dirty.length} 个未提交改动（${dirtyPreview(dirty)}）。requireCleanTree 已开启，已把 ${task.id} 挂「待决策」。请先提交或清理这些改动，答复后再 tick（答复只清待决策行；工作区仍脏会再次挂起）。${due}`,
    }
  }
  const treeAdvisory = dirtyTreeAdvisory(dirty)
  let retryNote = ''
  const rework = /打回（[^）]*）：(.+)$/.exec(task.note || '')
  const fail = /自动失败×\d+：(.+)$/.exec(task.note || '')
  if (rework) retryNote = `上次被打回：${rework[1]}`
  else if (fail) retryNote = `上次自动失败：${fail[1]}`
  const claimed = await claimTask({ store, backlog, task, mode: 'auto', dirtyPaths: dirty, retryNote })
  await store.log(`${task.id} | DISPATCH | auto/${claimed.mode} | worker=${claimed.current.worker} | nonce=${claimed.nonce} | start=${String(claimed.startSha).slice(0, 14)} | def=${claimed.current.definition_hash}`)
  const defHint = `派发时定义指纹：\`${claimed.current.definition_hash}\`（验收时作为 definition_hash 传给 task_accept）。`
  return {
    action: 'dispatch',
    task: { id: task.id, title: task.title, priority: task.priority, module: task.module, acceptance: acceptanceClause(task.note) },
    worker_prompt: claimed.prompt,
    current: claimed.current,
    definition_hash: claimed.current.definition_hash,
    branch: await gitText(store.root, ['branch', '--show-current']),
    onMain: /^(master|main)$/.test(await gitText(store.root, ['branch', '--show-current'])),
    merge,
    timeout,
    text: `已认领 ${task.id}（${task.priority}·${task.module}）。${defHint}调用 subagent 工具，把 worker_prompt 原样作为 prompt 派发（后台运行），然后结束本回合等通知。${treeAdvisory ? `\n\n${treeAdvisory}` : ''}${due}`,
  }
}

function stopReason(reason, session, config) {
  return {
    action: 'stop',
    reason,
    session,
    text: `停机条件命中：${reason}。请调用 \`task_loop action=stop\`，然后给需求方总结（已交付、待决策、阻塞、待验证、失败留存）。`,
  }
}

export async function stopLoop({ store, reason = 'user' }) {
  await store.requestStop(reason)
  const session = await store.readSession()
  if (session) await store.writeSession({ ...session, active: false, stopped_at: epoch(), stop_reason: reason })
  await store.log(`STOP | ${reason}`)
  const notify = await notifyTask({
    store,
    config: store.config,
    event: 'stop',
    detail: `自动循环已停止（${reason}）`,
    key: `STOP:${session?.run_started ?? 'loop'}`,
  })
  return { session: await store.readSession(), logTail: await store.logTail(10), notify }
}

export async function haltLoop({ store }) {
  const current = await store.readCurrent()
  await store.requestStop('halt')
  if (current) {
    let haltNote
    if (current.mode === 'file' && current.snapshot) {
      const diff = await diffAgainstSnapshot({ root: store.root, snapshot: current.snapshot, stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore })
      haltNote = `文件快照:\n${current.snapshot}\n改动(${diff.count}): ${diff.changed.join(', ') || '无'}`
    } else {
      const commits = await gitText(store.root, ['log', '--format=%h %s', `${current.start_sha}..HEAD`])
      const dirty = await dirtyPaths(store.root)
      const newDirty = dirty.filter(p => !(current.dirty || []).includes(p))
      haltNote = `commits:\n${commits || '（无）'}\ndirty(新增): ${newDirty.join(', ') || '无'}`
    }
    const data = await store.load()
    const task = taskById(data.backlog, current.task)
    const drift = task ? definitionDrift(current, task, { root: store.root, recordedHash: await claimRecordedDefinitionHash(store, current) }) : null
    if (drift) {
      await handleDefinitionDrift({ store, backlog: data.backlog, task, drift, kind: 'other' })
      await store.saveBacklog(data.backlog)
    }
    await store.writeCurrent({ ...current, phase: 'halted', halt_note: haltNote })
    clearDispatchLease({ nonce: current.nonce })
    const session = await store.readSession()
    if (session) await store.writeSession({ ...session, active: false, stopped_at: epoch(), stop_reason: 'halt' })
    await store.log(`HALT | ${current.task}`)
    const notify = await notifyTask({
      store,
      config: store.config,
      event: 'stop',
      taskId: current.task,
      detail: `已叫停 ${current.task}（halt，未回滚）`,
      key: `STOP:halt:${current.nonce ?? current.task}`,
    })
    return { current: { ...current, phase: 'halted' }, haltNote, notify, text: `已叫停 ${current.task}。未回滚，改动保留。断点：\n${haltNote}` }
  }
  await store.log('HALT | 无进行中任务')
  const session = await store.readSession()
  const notify = await notifyTask({
    store, config: store.config, event: 'stop', detail: '已停机（没有进行中任务）', key: `STOP:halt:${session?.run_started ?? 'none'}`,
  })
  return { current: null, notify, text: '已停机（没有进行中任务）。' }
}

export function loopSummary({ store, data }) {
  const { backlog } = data
  const lines = []
  lines.push('## 自动循环收尾')
  lines.push('')
  lines.push(`待决策：${backlog.decisions.length} 条`)
  for (const d of backlog.decisions) lines.push(`- ${d.task}：${d.question}｜${d.options}`)
  lines.push(`阻塞：${backlog.tasks.filter(t => t.status === STATUS.BLOCKED).length} 条`)
  for (const t of backlog.tasks.filter(t => t.status === STATUS.BLOCKED)) lines.push(`- ${t.id}：${t.note}`)
  lines.push(`待验证：${backlog.tasks.filter(t => t.status === STATUS.VERIFY).length} 条`)
  for (const row of describeVerifyRows(backlog)) lines.push(`- ${row}`)
  // 体积告警必须和 task_status 口径一致：停机摘要往往是用户唯一会读的收尾，
  // 漏掉它等于「backlog 已超限、保存会被拒」这件事在停机时才安静地消失。
  const backlogBytes = Number(backlog.bytes ?? 0)
  if (backlogBytes > BACKLOG_LIMITS.maxBytes) {
    lines.push(`**⚠ backlog 体积**：${humanBytes(backlogBytes)} 超过上限 ${humanBytes(BACKLOG_LIMITS.maxBytes)} —— 保存会被拒绝（不会静默写盘）。多半是备注里的反斜杠 / 竖线被每轮写回重复转义，修好后再保存。`)
  }
  return lines.join('\n')
}



export async function resumeHalted({ store, config, owner = '' }) {
  const current = await store.readCurrent()
  if (!current) throw new Error('没有可恢复的任务（current.json 不存在）。')
  if (current.phase !== 'halted') throw new Error(`当前任务 ${current.task} 的阶段是 ${current.phase}，不是 halted。`)
  const data = await store.load()
  const task = taskById(data.backlog, current.task)
  if (!task) { forgetDefinition(store.root, current.nonce); await store.clearCurrent(); throw new Error(`halted 任务 ${current.task} 已不在待办池，current 已清理。`) }
  const drift = definitionDrift(current, task, { root: store.root, recordedHash: await claimRecordedDefinitionHash(store, current) })
  if (drift) {
    await handleDefinitionDrift({ store, backlog: data.backlog, task, drift, kind: 'other' })
    await store.saveBacklog(data.backlog)
    throw new Error(`任务 ${task.id} 的定义在派发后被改动，已恢复派发时的定义并挂入「待决策」，请先答复后再继续。`)
  }
  if (data.backlog.decisions.some(d => d.task === task.id)) {
    throw new Error(`任务 ${task.id} 在「待决策」表里有未答复的问题，请先用 task_answer 答复后再继续。`)
  }
  forgetDefinition(store.root, current.nonce)
  const dirty = await dirtyPaths(store.root)
  const claimed = await claimTask({ store, backlog: data.backlog, task, mode: 'auto', dirtyPaths: dirty, retryNote: `上次被叫停的断点：\n${current.halt_note || '（未记录）'}` })
  const session = await store.readSession()
  const effectiveOwner = String(owner || session?.owner_session || '').trim()
  if (session) await store.writeSession({
    ...session,
    active: true,
    owner_session: effectiveOwner,
    owner_started: epoch(),
  })
  await store.log(`${task.id} | RESUME | start=${claimed.startSha.slice(0, 8)}`)
  if (effectiveOwner) await store.log(`OWNER | ${ownerTag(effectiveOwner)} | resume=${claimed.startSha.slice(0, 8)}`)
  await store.log(`${task.id} | DISPATCH | resume/${claimed.mode} | worker=${claimed.current.worker} | nonce=${claimed.nonce} | def=${claimed.current.definition_hash}`)
  return {
    action: 'dispatch',
    task: { id: task.id, title: task.title, priority: task.priority, module: task.module },
    worker_prompt: claimed.prompt,
    current: claimed.current,
    definition_hash: claimed.current.definition_hash,
    text: `已从断点重新派发 ${task.id}（新 START_SHA ${claimed.startSha.slice(0, 10)}，nonce ${claimed.nonce}，定义指纹 \`${claimed.current.definition_hash}\`）。断点记录已放进 worker prompt。`,
  }
}

export async function requeueHalted({ store }) {
  const current = await store.readCurrent()
  if (!current) throw new Error('没有可放回队列的任务（current.json 不存在）。')
  const data = await store.load()
  const task = taskById(data.backlog, current.task)
  if (task) {
    const drift = definitionDrift(current, task, { root: store.root, recordedHash: await claimRecordedDefinitionHash(store, current) })
    if (drift) await handleDefinitionDrift({ store, backlog: data.backlog, task, drift, kind: 'other' })
    task.status = STATUS.TODO
    task.note = `${task.note && task.note !== '—' ? `${task.note}；` : ''}叫停断点（${day()}）：${truncate(current.halt_note || '被需求方放回队列', 200)}`
    await store.saveBacklog(data.backlog)
    await writePlan(store, data.backlog, await store.archivedIds(), null)
  }
  forgetDefinition(store.root, current.nonce)
  clearDispatchLease({ nonce: current.nonce })
  await store.clearCurrent()
  await store.log(`${current.task} | REQUEUE | 回待开始`)
  const session = await store.readSession()
  if (session) await store.writeSession({ ...session, active: false })
  return { action: 'requeued', task: current.task, text: `已把 ${current.task} 放回「待开始」，断点写入备注。` }
}
