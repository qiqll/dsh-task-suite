import { join } from 'node:path'
import { STATUS, PRIORITIES } from './markdown.js'
import { TaskError } from './store.js'
import {
  taskById, addDecision, addBlocker, addDerivedTasks, confirmTask,
  parseWorkerReport, writePlan, unfixedHighCritical, definitionDrift, handleDefinitionDrift, forgetDefinition, externalProof, frozenRedGreen,
  claimRecordedDefinitionHash, acceptanceClause,
} from './tasks.js'
import { commitsInRange, changedEntries, dirtyPaths, verifyTests, checkTestWeakening, riskyPaths, gitPairReader, snapshotPairReader, acceptanceLiterals, missingLiterals, probedLookupLines } from './verify.js'
import { day, epoch, formatDuration, git, gitText, normalizeTitle, tailLines, truncate, tryLock } from './util.js'
import { restoreSnapshot } from './filesnapshot.js'
import { stampVerifyEntry, normalizeVerifySteps, shouldAutoAccept, verifyHoldMarkers } from './verifyflow.js'
import { notifyTask } from './notify.js'
import { clearDispatchLease } from './dispatchlock.js'

const NOTIFY_EVENT = {
  [STATUS.DECISION]: 'decision',
  [STATUS.VERIFY]: 'verify',
  [STATUS.BLOCKED]: 'blocked',
}

function decideOptions(text) {
  const t = String(text ?? '').trim()
  if (!t) return { question: '（未给出问题）', options: '—' }
  const parts = t.split(/\s+\/\s+/).filter(Boolean)
  if (parts.length === 1) return { question: parts[0], options: '—' }
  return { question: parts[0], options: parts.slice(1).join('；') }
}

/**
 * 测试改弱告警是否都在报告 TEST_CHANGES 里说明了：TEST_CHANGES 不能为空 / 「—」/ 只写「仅新增」，
 * 且每条告警涉及的文件都要在 TEST_CHANGES 里出现（全路径或文件名）。
 */
export function weakeningExplained(warnings, testChanges) {
  const text = String(testChanges ?? '').trim()
  if (!warnings?.length) return true
  if (!text || text === '—' || /^仅新增/.test(text)) return false
  return warnings.every(w => {
    // 告警格式是「<路径> …」或「删除了测试文件 <路径>」「测试文件被移出测试路径 <旧> → <新>」：取第一个像路径的词。
    const tokens = String(w).replace(/^(删除了测试文件|测试文件被移出测试路径)\s*/, '').split(/\s+/)
    const path = tokens.find(tok => /[/.]/.test(tok) && !/^[（(]/.test(tok))
    if (!path) return false
    const base = path.split('/').pop()
    return text.includes(path) || (base && text.includes(base))
  })
}

function noteAppend(task, text) {
  const parts = String(task.note && task.note !== '—' ? task.note : '').split('；').map(x => x.trim()).filter(Boolean)
  // `⚠ <键>：…` 标记按键去重：重交付 / 打回重做时只保留最新一条（避免随重试次数线性膨胀）。
  const mark = /^⚠\s*([^：:]+)[：:]/.exec(String(text ?? ''))
  const kept = mark ? parts.filter(x => !new RegExp(`^⚠\\s*${mark[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[：:]`).test(x)) : parts
  kept.push(text)
  task.note = kept.join('；')
}

/**
 * 交付审计证据（T-023）：开工提交、定义指纹、测试结论与测试输出最后 15 行。
 * 写进 run.log（EVIDENCE / EVIDENCE-TAIL 行）供 timeline 复盘，同时落盘成
 * auto/evidence/T-0NN.json，归档时由 confirmTask 读进 dev-progress 记录。
 */
function deliveryEvidence({ task, current, report, test, startSha, fileMode }) {
  const tail = String(test?.tail || tailLines(test?.output, 15) || '').replace(/\s+$/, '')
  return {
    task: task.id,
    nonce: current?.nonce || '',
    at: new Date().toISOString(),
    mode: fileMode ? 'file' : 'git',
    start_sha: fileMode ? '' : String(startSha || ''),
    definition_hash: String(current?.definition_hash || ''),
    test_cmd: String(report?.test_cmd || '').replace(/[\r\n\t]+/g, ' ').trim(),
    test_verdict: String(test?.verdict || ''),
    test_failures: test?.failures || [],
    test_preexisting: test?.preexisting || [],
    test_flaky: test?.flaky || [],
    test_tail: tail,
  }
}

/** run.log 行：一行摘要 + 每行输出一行 EVIDENCE-TAIL（保持「时间 | 文本」单行格式，dashboard 照常解析）。 */
function evidenceLogLines(evidence) {
  const lines = [
    `${evidence.task} | EVIDENCE | mode=${evidence.mode} | start=${evidence.start_sha || '—'} | def=${evidence.definition_hash || '—'} | test=${evidence.test_verdict || '—'} | cmd=${evidence.test_cmd || '—'}`,
  ]
  for (const line of String(evidence.test_tail || '').split(/\r?\n/)) {
    lines.push(`${evidence.task} | EVIDENCE-TAIL | ${line}`)
  }
  return lines
}

export async function acceptReport(args) {
  // 验收是「读 current → 跑测试 → 改状态 / 记证据 / 加衍生任务」的复合操作。
  // 两个调度员同时收到同一份报告时都会跑完整流程：测试跑两遍、证据和 run.log 各写两份，
  // 派生任务还会两次算出同一个 ID（后写的覆盖前者，等于丢了一个细节）。
  // 验收可能很慢，所以不排队：拿不到锁直接告诉调用方「另一个会话正在验收」。
  const release = await tryLock(join(args.store.autoDir, 'accept'), { staleMs: 60_000, heartbeatMs: 5_000 })
  if (!release || release.busy) {
    // 锁可能是「另一个会话正在跑」，也可能是「上一个进程崩了留下的」。
    // 后者只能等过期，所以必须把剩余时间说出来，否则「等它完成即可」等于让人无限等。
    const secs = Math.ceil((release?.remainMs ?? 60_000) / 1000)
    return {
      ok: false, code: 'ACCEPT_BUSY',
      text: `另一个会话正在验收（同一任务正在跑机器门禁），这份重复的验收通知已丢弃，不要重试。` +
        `正常情况下它会自行完成；若那个会话已经崩了，这把锁最多再 ${secs} 秒自动过期，到期后直接重试即可接管。`,
    }
  }
  try {
    return await acceptReportUnlocked(args)
  } finally {
    await release()
  }
}

/**
 * 按 rollback=true 回滚一次交付：git 先存 refs/task-failed/<id>-<n> 再 reset --keep，
 * 文件模式恢复开工快照（恢复前现场备份在 auto/rollback）。
 * worker 自报失败与机器验收判失败都要走这里——两者都是「验收失败」。
 */
async function rollbackDelivery({ store, task, startSha, fileMode, snapshotPath, failures, backlog }) {
  if (fileMode) {
    try {
      const restored = await restoreSnapshot({
        root: store.root,
        snapshot: snapshotPath,
        stateRel: store.rel(store.dir),
        ignore: store.config.snapshotIgnore,
        backupRoot: join(store.autoDir, 'rollback'),
      })
      await store.log(`${task.id} | ROLLBACK | file | restored=${restored.restored} deleted=${restored.deleted} | backup=${store.rel(restored.backup)}`)
      return `已恢复开工快照：恢复 ${restored.restored} 个文件，删除 ${restored.deleted} 个新增文件（恢复前备份在 ${store.rel(restored.backup)}）。`
    } catch (error) {
      return `快照回滚失败：${error.message}。现场未改动，请人工处理。`
    }
  }
  const commits = await commitsInRange(store.root, startSha)
  const foreign = commits.filter(c => !c.subject.includes(task.id))
  if (foreign.length) {
    addDecision(backlog, { task: task.id, question: '验收区间出现非本任务提交，是否回滚？', options: `A（推荐）保留现场人工检查/${foreign.map(c => c.sha.slice(0, 7)).join(' ')}；B 回滚到 ${startSha.slice(0, 7)}`, since: day() })
    return `未回滚：验收区间出现非本任务提交 ${foreign.map(c => c.sha.slice(0, 7)).join(', ')}，需人工处理。`
  }
  const ref = `refs/task-failed/${task.id}-${failures}`
  await git(store.root, ['update-ref', ref, 'HEAD'])
  const reset = await git(store.root, ['reset', '--keep', startSha])
  if (reset.ok) await store.log(`${task.id} | ROLLBACK | git | reset ${startSha.slice(0, 8)} | ref=${ref}`)
  return reset.ok
    ? `已回滚到 ${startSha.slice(0, 8)}（原 HEAD 保存在 ${ref}）。`
    : `回滚失败（--keep 拒绝）：${reset.text}。现场未改动，请人工处理。`
}

async function acceptReportUnlocked({ store, reportText, rollback = false, review, timeoutSec, expectedHash, config }) {
  const current = await store.readCurrent()
  if (!current) return { ok: false, code: 'NO_CURRENT', text: '当前没有正在验收的任务（缺少 auto/current.json）。这可能是迟到或重复的通知，已丢弃。' }
  const report = parseWorkerReport(reportText, current.nonce)
  if (!report) return { ok: false, code: 'NO_REPORT', text: `未找到报告块。当前任务 ${current.task} 仍在进行，请让 worker 重新交付带 NONCE 的报告。` }
  if (report.nonce !== current.nonce) return { ok: false, code: 'NONCE_MISMATCH', text: `报告口令 ${report.nonce || '（缺失）'} 与当前任务 ${current.task} 的口令不一致。这是迟到或重复的通知，已丢弃。${report.blockCount > 1 ? `（消息里有 ${report.blockCount} 个报告块，没有一块口令匹配）` : ''}` }
  if (report.task && report.task !== current.task) return { ok: false, code: 'TASK_MISMATCH', text: `报告任务 ${report.task} 与当前任务 ${current.task} 不一致，已丢弃。` }
  if (!['running', 'review_pending', 'accepting'].includes(current.phase)) {
    return { ok: false, code: 'PHASE_MISMATCH', text: `当前阶段 ${current.phase} 不接受新报告，已丢弃。` }
  }
  // current.json 缺指纹（v1 形状）时，用派发日志判断它是真·旧版记录还是被降级出来的（T-029）。
  // 只用来判篡改：记录本应有指纹却没了，不能按「旧版记录」静默放过、把红转绿门禁关掉。
  const recordedHash = await claimRecordedDefinitionHash(store, current)

  const data = await store.load()
  const backlog = data.backlog
  const decisionsBefore = backlog.decisions.length
  const task = taskById(backlog, current.task)
  if (!task) {
    // 任务行消失：若有派发时的冻结记录，重建一行并挂待决策（而不是静默清理）。
    const missingDrift = definitionDrift(current, { title: '', note: '', priority: '' }, { root: store.root, expectedHash, recordedHash })
    if (missingDrift) {
      const def = missingDrift.frozen || current.definition || {}
      const rebuilt = {
        id: current.task,
        title: def.title || current.title || '（任务行被删除）',
        module: current.module || '—',
        status: STATUS.DECISION,
        deps: '—',
        note: `${def.acceptance ? `验收：${def.acceptance}；` : ''}${def.autoAccept ? '验收方式：自动；' : ''}⚠ 任务行在派发后从 backlog 消失，已按派发时记录重建`,
        priority: PRIORITIES.includes(def.priority) ? def.priority : 'P2',
      }
      backlog.tasks.push(rebuilt)
      addDecision(backlog, {
        task: current.task,
        question: `任务 ${current.task} 在派发后从 backlog 消失（可能被误删或被 worker 篡改）`,
        options: 'A（推荐）保留重建的任务行并人工核查；B 确认已归档并删除此行',
        since: day(),
      })
      await store.saveBacklog(backlog)
      await store.log(`${current.task} | DEFINITION_DRIFT | task row missing | rebuilt`)
      forgetDefinition(store.root, current.nonce)
      clearDispatchLease({ nonce: current.nonce })
      await store.clearCurrent()
      return { ok: false, code: 'TASK_MISSING', drift: missingDrift, rebuilt, text: `⚠ 任务 ${current.task} 在派发后从 backlog 消失，已按派发时的冻结定义重建并挂「待决策」。` }
    }
    forgetDefinition(store.root, current.nonce)
    clearDispatchLease({ nonce: current.nonce })
    await store.clearCurrent()
    return { ok: false, code: 'TASK_MISSING', text: `任务 ${current.task} 不在待办池中（可能已被手工移动）。current 已清理。` }
  }

  // 派发时冻结的任务定义（标题 / 验收标准 / 优先级 / 验收方式）：在任何备注改动之前比对。
  // 指纹由调度员在派发时记下、验收时传回（不经 worker 之手）；不传就只能靠进程内冻结值。
  const drift = definitionDrift(current, task, { root: store.root, expectedHash, recordedHash })
  const startSha = current.start_sha || report.start_sha
  const fileMode = current.mode === 'file' && !!current.snapshot
  const snapshotPath = fileMode ? current.snapshot : ''
  const elapsed = formatDuration(epoch() - (current.started || epoch()))
  let result = report.result
  let finishNotify = null

  // 任务定义被改动：任何结论都恢复派发时定义（可信时）并挂待决策；只记录一次。
  let driftDesc = ''
  const recordDrift = async (kind = 'other') => {
    if (!drift || driftDesc) return driftDesc
    const handled = await handleDefinitionDrift({ store, backlog, task, drift, kind })
    driftDesc = handled.desc
    return driftDesc
  }

  const finish = async ({ status, verdict, tone, action, brief, extraText, noprogDelta = 0, doneDelta = 0, halt = false, logText }) => {
    await recordDrift(status === STATUS.VERIFY ? 'verify' : 'other')
    task.status = status
    await store.saveBacklog(backlog)
    const session = await store.readSession()
    if (session) {
      session.done = (session.done || 0) + doneDelta
      // 「连续无进展」必须是**连续**：成功交付一次就把计数清零。
      // 只在失败时加、成功时不减，会变成「累计无进展」——中间明明有产出，
      // 几个失败分摊在多个成功任务之间也会凑够阈值误停机。
      session.noprog = doneDelta > 0 ? 0 : Math.max(0, (session.noprog || 0) + noprogDelta)
      await store.writeSession(session)
    }
    await writePlan(store, backlog, await store.archivedIds(), halt ? { ...current, phase: 'halted' } : null)
    const current2 = await store.readCurrent()
    if (current2) {
      await store.writeCurrent({ ...current2, phase: halt ? 'halted' : 'accepted', verdict })
      forgetDefinition(store.root, current2.nonce)
      clearDispatchLease({ nonce: current2.nonce })
      await store.clearCurrent()
    }
    await store.log(logText || `${task.id} | ${result}→${status} | commits ${report.commits.length} | ${elapsed} | 衍生 ${report.derived.length} | ${truncate(brief || '', 120)}`)
    // 进入待决策 / 待验证 / 阻塞时各发一次系统通知（默认静默，失败只写 run.log WARN）。
    const notifyEvent = NOTIFY_EVENT[status]
    const notify = notifyEvent
      ? await notifyTask({ store, config: store.config, event: notifyEvent, taskId: task.id, detail: brief || verdict })
      : null
    finishNotify = notify
    return {
      ok: true,
      code: 'ACCEPTED',
      task: task.id,
      result,
      status,
      attitude: tone,
      action,
      halt,
      brief: brief || '',
      notify,
      text: extraText || `任务 ${task.id}：${result} → ${status}`,
      current: null,
      report,
    }
  }

  if (result === 'GATE_PENDING_REVIEW' && !review) {
    const next = { ...current, phase: 'review_pending', gate_note: report.gate }
    await store.writeCurrent(next)
    await store.log(`${task.id} | GATE_PENDING_REVIEW | 等调度员代为审查`)
    return {
      ok: true, code: 'REVIEW_PENDING', task: task.id, result, status: task.status, action: 'review',
      text: `worker 无法派发子 agent。请调度员审查 ${startSha}..HEAD，把发现（High/Critical/Medium）发给 worker-${task.id}（同一 nonce ${current.nonce}），让它修完重新交付报告。`,
      report,
    }
  }

  if (result === 'GATE_PENDING_REVIEW') {
    const verdict = String(review).trim()
    if (!/^(pass|通过|ok|approved|approve|可以|lgtm)/i.test(verdict)) {
      return {
        ok: false, code: 'REVIEW_FIX', task: task.id, result, status: task.status, action: 'review_fix',
        text: `调度员复审未通过，暂不验收。请把以下发现发回 worker-${task.id}（nonce ${current.nonce}）修复，修完让它重新输出报告；随后再 task_accept 同一报告 + review="pass: ..."。\n\n${verdict}`,
        report,
      }
    }
    report.result = 'DONE'
    result = 'DONE'
    report.gate = `${report.gate ? `${report.gate}；` : ''}调度员复审：${verdict}`
  }

  if (result === 'NEEDS_DECISION') {
    const d = decideOptions(report.decision || report.blocker)
    addDecision(backlog, { task: task.id, question: d.question, options: d.options, since: day() })
    task.status = STATUS.DECISION
    await store.saveBacklog(backlog)
    await finish({ status: STATUS.DECISION, verdict: `待决策：${d.question}`, tone: 'decision', action: 'ask_user', brief: report.brief, extraText: `任务 ${task.id} 需要你拍板：\n问题：${d.question}\n选项：${d.options}`, noprogDelta: 1 })
    return { ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.DECISION, action: 'ask_user', decision: d, brief: report.brief, notify: finishNotify, report, text: `任务 ${task.id} 挂入待决策：${d.question}｜${d.options}` }
  }

  if (result === 'BLOCKED' || result === 'BASELINE_RED') {
    let blockerText = report.blocker || (result === 'BASELINE_RED' ? `基线红：${report.test_result || '（用例未列出）'}` : '（未给出原因）')
    if (result === 'BASELINE_RED') {
      const derivedText = `修复基线失败：${report.test_result || '（用例未列出）'} | 涉及文件 ${report.fields?.TEST_CMD || '—'} | 来源 基线红`
      // 基线修复任务不受层级 / 数量上限约束；查重命中时用已有条目的 ID。
      const derived = addDerivedTasks(backlog, task, [derivedText], config, { baseline: true })
      noteAppend(task, `基线红（${day()}）：${blockerText}`)
      const repair = derived.added[0] || derived.existing[0]
      if (repair) {
        const deps = String(task.deps || '').split(/[，,、;\s]+/).filter(d => d && d !== '—' && d !== '-')
        if (!deps.includes(repair.id)) task.deps = [...deps, repair.id].join(', ')
      }
      // 基线修复任务同样只录不做（P3）：停在待决策，等人把它的优先级挪上去；不计 noprog。
      addDecision(backlog, {
        task: task.id,
        question: `基线红，修复任务${repair ? ` ${repair.id}` : ''}已记为 P3 只录不做，是否提高优先级后派发`,
        options: repair
          ? `A（推荐）把 ${repair.id} 移到 P1/P2 表后由循环派发；B 保持 P3 只录不做，人工修基线`
          : 'A 人工修基线；B 放弃本任务',
        since: day(),
      })
    }
    const hid = addBlocker(backlog, { desc: `任务 ${task.id} 阻塞：${blockerText}`, task: task.id })
    await store.saveBacklog(backlog)
    await finish({ status: STATUS.BLOCKED, verdict: `阻塞（${hid}）：${truncate(blockerText, 120)}`, tone: 'blocked', action: 'report_blocker', brief: report.brief, extraText: `任务 ${task.id} 阻塞：${blockerText}\n已登记人工阻塞 ${hid}。${result === 'BASELINE_RED' ? '\n已挂入待决策：基线修复任务默认 P3 只录不做，需你决定是否提高优先级。' : ''}`, noprogDelta: result === 'BASELINE_RED' ? 0 : 1 })
    return { ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.BLOCKED, action: 'report_blocker', blocker: blockerText, blockerId: hid, brief: report.brief, notify: finishNotify, report, text: `任务 ${task.id} 阻塞：${truncate(blockerText, 200)}${result === 'BASELINE_RED' ? '\n基线修复任务已记为 P3 只录不做，已挂待决策。' : ''}` }
  }

  if (result !== 'DONE') {
    // FAILED / unknown / absent.
    const reason = report.blocker || report.fields?.RESULT || '未给出原因'
    const failMatch = /自动失败×(\d+)/.exec(task.note || '')
    const failures = (failMatch ? Number(failMatch[1]) : 0) + 1
    noteAppend(task, `自动失败×${failures}：${truncate(reason, 160)}`)

    const rollbackInfo = rollback
      ? await rollbackDelivery({ store, task, startSha, fileMode, snapshotPath, failures, backlog })
      : ''
    const leftovers = fileMode ? [] : (await dirtyPaths(store.root)).filter(p => !(current.dirty || []).includes(p))
    if (leftovers.length) {
      addDecision(backlog, { task: task.id, question: '失败任务的遗留未提交文件，请决定去留', options: `${leftovers.join('；')}（A 保留 / B 删除）`, since: day() })
    }
    const status = failures >= 2 ? STATUS.BLOCKED : STATUS.TODO
    if (status === STATUS.BLOCKED) addBlocker(backlog, { desc: `任务 ${task.id} 连续自动失败 ${failures} 次：${truncate(reason, 120)}`, task: task.id })
    await store.saveBacklog(backlog)
    await finish({ status, verdict: `自动失败×${failures}：${truncate(reason, 120)}`, tone: 'failed', action: 'retry_or_stop', brief: report.brief, extraText: `任务 ${task.id} 交付失败（第 ${failures} 次）：${truncate(reason, 300)}\n${rollbackInfo}${leftovers.length ? `\n遗留文件：${leftovers.join(', ')}` : ''}`, noprogDelta: 1 })
    return { ok: true, code: 'ACCEPTED', task: task.id, result, status, action: 'retry_or_stop', failures, rollbackInfo, brief: report.brief, notify: finishNotify, report, text: `任务 ${task.id} 自动失败×${failures}，已回到 ${status}` }
  }

  // ---- DONE: machine acceptance ----
  const problems = []
  const warnings = []

  const commits = fileMode ? [] : await commitsInRange(store.root, startSha)
  if (!fileMode) {
    if (!report.commits.length) problems.push('报告中没有任何 commit。')
    if (!commits.length) problems.push(`验收区间 ${startSha.slice(0, 8)}..HEAD 没有提交。`)
  }
  const foreign = fileMode ? [] : commits.filter(c => !c.subject.includes(task.id))
  if (foreign.length) {
    addDecision(backlog, {
      task: task.id,
      question: '验收区间出现非本任务提交，工作区独占可能被打破',
      options: 'A（推荐）保留现场，人工确认这些提交归属；B 忽略并继续验收',
      since: day(),
    })
    await store.saveBacklog(backlog)
    await finish({ status: STATUS.DECISION, verdict: '非本任务提交', tone: 'decision', action: 'halt', brief: report.brief, halt: true, extraText: `验收停机：${startSha.slice(0, 8)}..HEAD 中出现不属于 ${task.id} 的提交：\n${foreign.map(c => `${c.sha.slice(0, 8)} ${c.subject}`).join('\n')}\n未回滚。已挂入待决策。`, noprogDelta: 1 })
    return { ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.DECISION, action: 'halt', halt: true, brief: report.brief, notify: finishNotify, report, text: '验收区间出现非本任务提交，已停机挂待决策。' }
  }
  const stateRel = `${store.rel(store.dir)}/`
  // 一次验收只算一遍改动集：verifyTests / checkTestWeakening / 高风险路径都复用它。
  // 以前每个门禁各跑一次 git diff，大仓库上白付几个子进程。
  let changedEntriesList = []
  let changed = []
  if (fileMode) {
    changedEntriesList = await changedEntries({
      root: store.root,
      startSha,
      mode: 'file',
      snapshot: snapshotPath,
      stateRel: store.rel(store.dir),
      ignore: store.config.snapshotIgnore,
    })
    changed = changedEntriesList.map(entry => entry.path)
    if (!changed.length) warnings.push('未检测到任何文件改动（快照与当前工作区一致）')
    const declared = String(report.fields?.CHANGES || '').trim()
    if (declared && declared !== '—') {
      const listed = declared.split(/[,\s，、]+/).filter(Boolean)
      const missing = changed.filter(p => !listed.some(x => p === x || p.endsWith(x)))
      if (missing.length) warnings.push(`报告 CHANGES 未列出这些改动：${missing.slice(0, 10).join(', ')}`)
    }
  } else {
    const reported = new Set(report.commits)
    const unlisted = commits.filter(c => !reported.has(c.sha) && !reported.has(c.sha.slice(0, 7)))
    if (unlisted.length) problems.push(`有提交未写入报告 COMMITS：${unlisted.map(c => c.sha.slice(0, 7)).join(', ')}`)
    changedEntriesList = await changedEntries({
      root: store.root,
      startSha,
      mode: 'git',
      stateRel: store.rel(store.dir),
      ignore: store.config.snapshotIgnore,
    })
    changed = changedEntriesList.map(entry => entry.path)
    const touchedDirty = changed.filter(p => (current.dirty || []).some(d => p === d || p.startsWith(`${d}/`)))
    if (touchedDirty.length) problems.push(`改动了开工时的脏文件：${touchedDirty.join(', ')}`)
    const touchedState = changed.filter(p => p.startsWith(stateRel))
    if (touchedState.length) problems.push(`改动了任务池状态文件：${touchedState.join(', ')}`)
    const dirtyNow = await dirtyPaths(store.root)
    const leftovers = dirtyNow.filter(p => !(current.dirty || []).includes(p))
    if (leftovers.length) {
      warnings.push(`worker 遗留未提交改动：${leftovers.join(', ')}`)
      addDecision(backlog, { task: task.id, question: 'worker 遗留未提交改动，请决定去留', options: `${leftovers.join('；')}（A 保留 / B 删除）`, since: day() })
    }
  }

  let test = { verdict: 'FAIL_UNPARSED', failures: [], preexisting: [], output: '' }
  // 备注标了「验收方式：红转绿」：新增测试必须在开工提交上失败，天然会过的测试不算交付。
  const redGreen = frozenRedGreen(current, task.note, { root: store.root })
  if (!report.test_cmd) problems.push('报告未提供 TEST_CMD。')
  else {
    test = await verifyTests({
      root: store.root, startSha, testCmd: report.test_cmd, timeoutSec: timeoutSec || config.testTimeoutSec,
      mode: fileMode ? 'file' : 'git', snapshot: snapshotPath,
      stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore,
      redGreen, flakyProbe: store.config.flakyProbe, changes: changedEntriesList,
    })
  }
  if (test.verdict === 'REJECT_CMD') {
    // Give the worker one chance to resubmit a compliant command under the same nonce.
    const next = { ...current, phase: 'review_pending', reject_cmd: test.reason }
    await store.writeCurrent(next)
    await store.log(`${task.id} | REJECT_CMD | ${test.reason}`)
    return {
      ok: true, code: 'REVIEW_PENDING', task: task.id, result, status: task.status, action: 'fix_test_cmd',
      text: `TEST_CMD 不合规：${test.reason}\n请把这条意见发给 worker-${task.id}（同一 nonce ${current.nonce}），让它按 task-worker 的 TEST_CMD 规则重给并重跑测试，再返回同一格式报告。`,
      report, test,
    }
  }
  if (test.verdict === 'FAIL_NOT_RED') {
    problems.push(`先红后绿验收不通过：${test.reason || '新增测试在基线（开工提交）上就通过，测试未覆盖这次修复'}`)
  } else if (test.verdict === 'FLAKY') {
    // 重跑归类为 flaky（交付不是每次都红 / 基线红过）：不是这次的新失败，不进 problems、
    // 不写「自动失败×N」、不涨 noprog，只在告警与备注里列出用例名。
    // 但交付运行本身是红的 —— 必须标 hold（⚠ flaky），没有人工确认就不能到期默认通过。
    warnings.push(`⚠ flaky 测试（交付 / 基线重跑结果不一致，不计自动失败；进「待验证」后不默认通过，需人工确认）：${(test.flaky || []).join(', ') || '—'}`)
  } else if (test.verdict === 'FAIL_NEW' || test.verdict === 'FAIL_TIMEOUT' || test.verdict === 'FAIL_UNPARSED' || test.verdict === 'REJECT_CMD') {
    problems.push(`测试未通过：${test.verdict}${test.failures?.length ? `（${test.failures.join(', ')}）` : ''}${test.reason ? `：${test.reason}` : ''}`)
    // 部分 flaky：稳定的新失败仍然记失败，但把被排除的抖动用例单独列出来。
    if (test.flaky?.length) warnings.push(`⚠ 已排除 flaky 用例（重跑结果不一致，不计入本次失败）：${test.flaky.join(', ')}`)
  }
  if (test.verdict === 'PASS_PREEXISTING') warnings.push('测试存在既有失败（基线已红）：' + test.preexisting.join(', '))
  // 不可验证（T-033）：TEST_CMD 的 cd 越出工作区，基线重跑没地方跑。属工具限制，不是 worker 能修的
  // 格式问题 —— 不计自动失败、不写「先红后绿待决策」，真正的歧义额度仍然留着。
  const unverifiable = test.verdict === 'UNVERIFIABLE'
  if (unverifiable) {
    warnings.push(`机器无法核对先红后绿：${test.reason || '基线重跑没法在开工提交上执行'}`)
    if (test.preexisting?.length) warnings.push('测试存在既有失败（基线已红）：' + test.preexisting.join(', '))
  }

  const weaken = await checkTestWeakening({
    root: store.root, startSha, mode: fileMode ? 'file' : 'git', snapshot: snapshotPath,
    stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore,
    entries: changedEntriesList, changedFiles: changed,
  })
  if (weaken.warnings.length) {
    if (weakeningExplained(weaken.warnings, report.test_changes)) warnings.push(`⚠ 测试有改动：${weaken.warnings.join('；')}（报告说明：${report.test_changes}）`)
    else {
      // 未说明的改弱按验收失败处理（退回待开始，worker 补说明后重交），不再另挂「测试改动需确认」决策：
      // 同一件事只让人答一次。歧义（RED_GREEN_AMBIGUOUS）随后会并进同一份 problems，也只记一条失败。
      problems.push(`测试改动未说明（疑似改弱）：${weaken.warnings.join('；')}；请在报告 TEST_CHANGES 里逐条写明文件与理由后重交`)
    }
  }

  // 需求-测试一致性（T-043）：验收标准里用引号/反引号标出的字面量，必须真的出现在交付里。
  // 抓的是「测试本身写错了」这类改弱审计看不见的问题：测试全绿，但实现的和要求的不一样。
  // 只在验收标准显式标了字面量时生效，普通任务（「测试全过」）完全不受影响。
  const lits = acceptanceLiterals(acceptanceClause(task.note))
  if (lits.length) {
    const pairReader = fileMode ? snapshotPairReader(store.root, snapshotPath) : gitPairReader(store.root, startSha)
    const bodies = []
    for (const f of changed) {
      if (!/\.(?:[cm]?[jt]sx?|[a-z]{1,4})$/.test(f)) continue   // 只看文本文件，跳过二进制
      try {
        const pair = await pairReader(f)
        if (pair?.newText) bodies.push(pair.newText)
      } catch { /* 读不到就当没写，走缺失分支 */ }
    }
    const missing = missingLiterals(lits, bodies.join('\n'))
    if (missing.length) {
      problems.push(`验收标准要求的字面量在交付里找不到：${missing.map(m => `「${m}」`).join('、')}；请确认是需求写错还是实现走偏——测试全绿不代表实现符合需求`)
    }
  }

  // 原型链键查表（提示，不判定）：`TABLE[key]` 遇到 'toString' 会拿到原型链函数而非 undefined，
  // 于是 `if (x === undefined) continue` 拦不住，金额会算出 NaN。
  // 只提示不拦：静态扫描无法区分 `arr[i]` 和 `TABLE[userInput]`，硬判会误杀正常代码。
  {
    const pairReader = fileMode ? snapshotPairReader(store.root, snapshotPath) : gitPairReader(store.root, startSha)
    const hits = []
    for (const f of changed) {
      if (!/\.(?:[cm]?[jt]sx?)$/.test(f)) continue
      try {
        const pair = await pairReader(f)
        const diffText = pair?.newText || ''
        for (const h of probedLookupLines(diffText).slice(0, 20)) hits.push(`${f}:${h.line} ${h.text}`)
      } catch { /* 读不到就跳过 */ }
    }
    if (hits.length && hits.length <= 20) {
      warnings.push(`疑似原型链键查表（TABLE[key] 未用 Object.hasOwn / Map 保护，传入 'toString' 会得到 NaN），仅供人工确认：${hits.slice(0, 5).join('；')}${hits.length > 5 ? ` 等 ${hits.length} 处` : ''}`)
    }
  }

  const risky = await riskyPaths(changed, fileMode ? snapshotPairReader(store.root, snapshotPath) : gitPairReader(store.root, startSha))
  if (risky.length) {
    warnings.push(`⚠ 高风险区域改动：${risky.join(', ')}`)
    if (report.assumptions && report.assumptions !== '—') {
      addDecision(backlog, { task: task.id, question: '高风险区域内的自选方案需确认', options: `${report.assumptions}（A 认可 / B 打回重做）`, since: day() })
    }
    // 派发时已要求「GATE 不得为空」，这里必须真的判：否则那句提示只是空话。
    // 只对**实际**命中高风险路径的交付判，不按派发预判判（预判可能落空，落空就不该扣分）。
    const gate = String(report.gate || '').trim()
    if (!gate || gate === '—' || gate === '-') {
      problems.push(`高风险区域改动（${risky.join(', ')}）但报告 GATE 为空：请在 GATE 里写清对既有行为 / 数据 / 接口的兼容性结论后重交`)
    }
  }

  // 先红后绿无法归因：所有其它门禁（problems / 测试改弱 / 高风险）都跑完之后再决定怎么处理。
  const priorFailures = Number((/自动失败×(\d+)/.exec(task.note || '') || [0, 0])[1])
  // 每任务只给一次「无法判定 → 待决策」的机会：靠备注里的待决策记录判断，跟普通失败次数分开记。
  const priorAmbiguous = /先红后绿待决策/.test(task.note || '')
  const ambiguous = test.verdict === 'RED_GREEN_AMBIGUOUS'
  if (ambiguous) {
    // 第二次不再转「待决策」：按 FAIL_NOT_RED 记一次失败，与其它失败共用「累计两次转阻塞」的计数。
    if (priorAmbiguous) problems.push(`先红后绿验收无法判定（本次已是第 ${priorFailures + 1} 次失败）：${test.reason || ''}；已给过一次人工判定机会，按 FAIL_NOT_RED 处理`)
    else if (problems.length) problems.push(`先红后绿验收无法判定：${test.reason || ''}（与上面的问题一并处理）`)
  }

  if (problems.length) {
    const failures = 1 + Number((/自动失败×(\d+)/.exec(task.note || '') || [0, 0])[1])
    // worker 报 DONE 但机器验收判失败，同样是「验收失败」：rollback=true 时必须回滚，
    // 否则用户以为现场已经还原，坏代码其实还在工作区里。
    const rollbackInfo = rollback
      ? await rollbackDelivery({ store, task, startSha, fileMode, snapshotPath, failures, backlog })
      : ''
    noteAppend(task, `自动失败×${failures}：${truncate(problems.join('；'), 200)}`)
    // 部分 flaky：被排除的抖动用例也写进备注，复盘时能对上「为什么少了这几条失败」。
    if (test.flaky?.length) noteAppend(task, `flaky 用例（重跑结果不一致，不计入本次失败）：${truncate(test.flaky.join(', '), 160)}`)
    const status = failures >= 2 ? STATUS.BLOCKED : STATUS.TODO
    if (status === STATUS.BLOCKED) addBlocker(backlog, { desc: `任务 ${task.id} 连续验收失败 ${failures} 次`, task: task.id })
    await store.saveBacklog(backlog)
    await finish({ status, verdict: `验收失败：${truncate(problems.join('；'), 150)}`, tone: 'failed', action: 'retry_or_stop', brief: report.brief, noprogDelta: 1, extraText: `任务 ${task.id} 未通过机器验收：\n- ${problems.join('\n- ')}\n${rollbackInfo ? `${rollbackInfo}\n` : ''}${warnings.length ? `告警：${warnings.join('；')}` : ''}` })
    return { ok: true, code: 'ACCEPTED', task: task.id, result, status, action: 'retry_or_stop', problems, warnings, test, weaken, rollbackInfo, brief: report.brief, notify: finishNotify, report, text: `任务 ${task.id} 未通过验收：${problems.join('；')}${rollbackInfo ? `\n${rollbackInfo}` : ''}` }
  }

  // 不可验证且交付运行本身有失败（T-033）：机器分不清这些失败是不是本次新增，但也不该按失败计数
  // （cd 越界是工具限制）。转「待决策」让人对着失败列表判断，不占「先红后绿待决策」那唯一一次机会。
  if (unverifiable && test.failures?.length) {
    const detail = truncate(test.reason || '基线重跑没法核对', 140)
    const decision = {
      question: `cd 越出工作区，机器无法核对基线；交付运行的失败是否本次新增需要你判断：${truncate(test.failures.join(', '), 120)}`,
      options: 'A（推荐）人工核对后认可这些失败是既有问题 → 答复后任务回到待开始（可 task_confirm 归档或重新派发）；B 打回：把 TEST_CMD 的 cd 改成仓库内的相对路径后重交',
    }
    addDecision(backlog, { task: task.id, ...decision, since: day() })
    await finish({
      status: STATUS.DECISION,
      verdict: `待决策：机器无法核对基线（cd 越出工作区）`,
      tone: 'decision',
      action: 'ask_user',
      brief: report.brief,
      extraText: `任务 ${task.id} 的 TEST_CMD 用 cd 跳到了工作区外，机器没法把测试贴回开工提交核对，而交付运行本身还有失败：\n${test.failures.map(f => `- ${f}`).join('\n')}\n${detail}\n本结果不计自动失败、不占先红后绿的歧义额度。`,
      noprogDelta: 1,
    })
    return {
      ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.DECISION, action: 'ask_user',
      decision, test, brief: report.brief, notify: finishNotify, report,
      text: `任务 ${task.id} 转待决策：机器无法核对基线（cd 越出工作区），交付运行的失败需人工判断；不计自动失败、不占歧义额度。`,
    }
  }

  if (ambiguous) {
    // 首次且没有其它问题：计一次自动失败（重复出现会被上面拦住），转待决策由人判定。
    // 失败计数与无进展计数必须同步：只写备注不加 noprog，循环 / 看门狗就看不到这次停摆。
    const detail = test.reason || '基线失败无法归因到新增测试'
    const failures = priorFailures + 1
    noteAppend(task, `自动失败×${failures}：先红后绿无法自动核对（仅给一次人工判定机会）`)
    noteAppend(task, `先红后绿待决策（${day()}）：${truncate(detail, 160)}`)
    const decision = {
      question: `先红后绿无法自动核对：${truncate(detail, 100)}`,
      options: 'A 人工看基线重跑输出，认可新增测试确实覆盖修复 → 答复后任务回到待开始（可 task_confirm 归档，或重新派发）；B 打回：走 task_reject，让 worker 换一个会打印失败用例的 TEST_CMD',
    }
    addDecision(backlog, { task: task.id, ...decision, since: day() })
    await finish({
      status: STATUS.DECISION,
      verdict: `待决策：先红后绿无法自动核对（${truncate(detail, 60)}）`,
      tone: 'decision',
      action: 'ask_user',
      brief: report.brief,
      extraText: `任务 ${task.id} 的先红后绿结果无法自动判定（不是判定为失败）。\n原因：${detail}\n基线重跑输出（尾部）：\n\`\`\`\n${test.tail || test.output || '（空）'}\n\`\`\`\n注意：已计入自动失败×${failures} 与一次无进展；同一任务再出现一次会按 FAIL_NOT_RED 处理（累计两次失败转「阻塞」）。`,
      noprogDelta: 1,
    })
    return {
      ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.DECISION, action: 'ask_user',
      decision, test, brief: report.brief, notify: finishNotify, report,
      text: `任务 ${task.id} 转待决策：先红后绿无法自动归因（${detail}）；已计入自动失败×${failures} 与一次无进展，再出现一次按 FAIL_NOT_RED 处理。`,
    }
  }

  // 审计证据（T-023）：开工提交、定义指纹、测试结论与最后 15 行输出。先落盘（归档时读进
  // dev-progress.md），再写 run.log（EVIDENCE / EVIDENCE-TAIL，timeline 汇总展示）；
  // 自动验收与待验证两条路都留痕。
  const evidence = deliveryEvidence({ task, current, report, test, startSha, fileMode })
  await store.writeEvidence(task.id, evidence)
  for (const line of evidenceLogLines(evidence)) await store.log(line)

  // All good: 先写交付信息与衍生任务，再判自动验收（规则 a / b）。
  const redGreenNote = test.redgreen?.ok ? '（先红后绿已核对）' : ''
  noteAppend(task, fileMode
    ? `自动交付（${day()}）：文件快照模式，改动 ${changed.length} 个文件；机器验收：${test.verdict}${redGreenNote}；假设：${report.assumptions || '—'}`
    : `自动交付（${day()}）：commits ${commits.map(c => c.sha.slice(0, 7)).join(' ')}；机器验收：${test.verdict}${redGreenNote}；假设：${report.assumptions || '—'}`)
  // flaky 用例名落进备注：验收不失败，但人需要知道哪几条是抖的。
  if (test.flaky?.length) noteAppend(task, `flaky 用例（重跑结果不一致，不计失败）：${truncate(test.flaky.join(', '), 160)}`)
  if (report.test_changes && report.test_changes !== '—') noteAppend(task, `测试改动：${truncate(report.test_changes, 120)}`)
  if (fileMode) noteAppend(task, `文件快照：${snapshotPath}`)
  const derived = addDerivedTasks(backlog, task, report.derived, config)
  // 遗留未修的 High / Critical（安全与一般都算）：不自动验收、不默认通过，必须由人看过。
  const unfixed = unfixedHighCritical(report.derived)
  // 任务定义在派发后被改动：机器验收照常跑完，但结论只能是待验证 + 待决策，由人判定按哪版标准验收。
  if (drift) warnings.push(`⚠ 任务定义派发后被改动：${await recordDrift('verify')}`)
  const auto = shouldAutoAccept({
    report,
    task,
    changed,
    test,
    weakenWarnings: weaken.warnings,
    risky,
    warnings,
    newDecisions: backlog.decisions.length - decisionsBefore,
    dispatch: current.dispatch || 'manual',
    unfixed,
    drift,
  })
  const autoAccepted = auto.ok && !backlog.decisions.some(d => d.task === task.id)
  task.status = STATUS.VERIFY

  if (autoAccepted) {
    const closeMethod = `自动验收（规则 ${auto.rule}）`
    await store.saveBacklog(backlog)
    await confirmTask(store, backlog, task, {
      conclusion: `${closeMethod}：${report.brief || task.title}`,
      gate: `机器验收 ${test.verdict}｜${auto.reason}`,
      closeMethod,
      silent: true,
    })
    await finish({
      status: STATUS.DONE,
      verdict: `已完成（${closeMethod}）`,
      tone: 'success',
      action: 'auto_accept',
      brief: report.brief,
      doneDelta: 1,
      logText: `${task.id} | DONE→已完成（自动验收） | ${closeMethod} | start=${evidence.start_sha || '—'} | def=${evidence.definition_hash || '—'} | test=${test.verdict} | ${auto.reason} | commits ${commits.length} | ${elapsed} | 衍生 ${report.derived.length}`,
      extraText: `任务 ${task.id} 机器验收全过，按${closeMethod}直接归档「已完成」（${auto.reason}）。`,
    })
    return {
      ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.DONE, action: 'auto_accept',
      commits: commits.map(c => ({ sha: c.sha, subject: c.subject })), changed, mode: fileMode ? 'file' : 'git', warnings, test, weaken,
      derived: derived.added, derivedSkipped: derived.skipped, derivedNotes: derived.notes, autoAccept: { rule: auto.rule, reason: auto.reason },
      brief: report.brief, notify: finishNotify, report,
      text: `任务 ${task.id} 通过机器验收 → 已完成（${closeMethod}，${auto.reason}）。${derived.added.length ? `\n衍生任务：${derived.added.map(t => t.id).join(', ')}` : ''}`,
    }
  }

  // 进「待验证」：先标不默认通过的原因，再写 待验证起 / 怎么验（老报告留待补）。
  // FLAKY 的交付运行红过，必须和「机器无法核对」同级 hold：没人工确认就不能到期默认通过。
  const flakyCases = test.verdict === 'FLAKY' ? (test.flaky || []) : []
  const holdMarkers = verifyHoldMarkers({
    risky, weakenWarnings: weaken.warnings, unfixed, drift,
    external: externalProof(task.note),
    unverifiable: unverifiable ? truncate(test.reason || '基线重跑没法核对', 140) : '',
    flaky: flakyCases,
  })
  for (const marker of holdMarkers) noteAppend(task, marker)
  task.note = stampVerifyEntry(task.note, { steps: normalizeVerifySteps(report.verify) })
  await store.saveBacklog(backlog)
  const flakyHoldText = flakyCases.length
    ? `\n⚠ flaky 测试（交付运行曾红过，重跑才归类为抖动）：${flakyCases.join(', ')}；已标「⚠ flaky 测试」→ 不默认通过、到期不会自动归档，需要你人工确认后再 task_confirm。`
    : ''
  await finish({
    status: STATUS.VERIFY,
    verdict: `待验证（${test.verdict}）`,
    tone: 'success',
    action: 'await_user',
    brief: report.brief,
    doneDelta: 1,
    logText: `${task.id} | DONE→待验证 | start=${evidence.start_sha || '—'} | def=${evidence.definition_hash || '—'} | test=${test.verdict} | commits ${commits.length} | ${elapsed} | 衍生 ${report.derived.length} | ${truncate(report.brief || '', 120)}`,
    extraText: `任务 ${task.id} 已交付，待你验证。\n怎么验：${normalizeVerifySteps(report.verify) || '—（待补：worker 报告未给 VERIFY）'}${flakyHoldText}`,
  })
  return {
    ok: true, code: 'ACCEPTED', task: task.id, result, status: STATUS.VERIFY, action: 'await_user',
    hold: holdMarkers.length > 0, flaky: flakyCases,
    commits: commits.map(c => ({ sha: c.sha, subject: c.subject })), changed, mode: fileMode ? 'file' : 'git', warnings, test, weaken,
    derived: derived.added, derivedSkipped: derived.skipped, derivedNotes: derived.notes,
    brief: report.brief, notify: finishNotify, report,
    text: `任务 ${task.id} 通过机器验收 → 待验证。${drift ? `\n⚠ 任务定义在派发后被改动，已挂待决策：按派发时的标准验收，还是认可新标准。` : ''}${unfixed.length ? `\n⚠ 遗留未修 High/Critical ${unfixed.length} 条：不自动验收、不默认通过，需要你亲自看。` : ''}${flakyHoldText}${warnings.length ? `\n告警：${warnings.join('；')}` : ''}${derived.added.length ? `\n衍生任务：${derived.added.map(t => t.id).join(', ')}` : ''}${derived.notes.length ? `\n未按安全例外处理：${derived.notes.join('；')}` : ''}`,
    unfixed,
    drift,
  }
}
