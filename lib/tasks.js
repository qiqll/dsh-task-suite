import { STATUS, PRIORITIES, renderPlan, appendProgress, parseProgressRecord, markProgressReopened, BACKLOG_LIMITS } from './markdown.js'
import { normalizeTitle, cell, day, now, nonce as makeNonce, epoch, formatDuration, gitText, readText, humanBytes, withLock } from './util.js'
import { progressEntry, TaskError } from './store.js'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { detectMode, snapshotProject, pruneSnapshots, removeSnapshot } from './filesnapshot.js'
import { armDispatchLease } from './dispatchlock.js'
import { predictRisky, declaredPaths } from './verify.js'

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 }

export function taskById(backlog, id) {
  return backlog.tasks.find(t => t.id === id)
}

export function materialize(backlog) {
  return {
    doc: backlog.doc,
    tasks: [...backlog.tasks],
    decisions: [...backlog.decisions],
    blockers: [...backlog.blockers],
    nextTaskId: backlog.nextTaskId,
    nextBlockerId: backlog.nextBlockerId,
  }
}

export function bumpTaskId(backlog, used) {
  let n = Number(String(backlog.nextTaskId).slice(2)) || 1
  const ids = new Set(backlog.tasks.map(t => t.id).concat(used || []))
  while (ids.has(`T-${String(n).padStart(3, '0')}`)) n++
  backlog.nextTaskId = `T-${String(n + 1).padStart(3, '0')}`
  return `T-${String(n).padStart(3, '0')}`
}

export function bumpBlockerId(backlog) {
  const id = backlog.nextBlockerId
  const n = Number(String(id).slice(2)) || 1
  backlog.nextBlockerId = `H-${String(n + 1).padStart(3, '0')}`
  return id
}

export function parseDerivedLevel(note) {
  const m = /衍生层级：(\d+)/.exec(note || '')
  return m ? Number(m[1]) : 0
}

export function addTasks(backlog, items, opts = {}) {
  const added = []
  const duplicates = []
  const skipped = []
  const used = []
  for (const item of items) {
    const title = String(item?.title ?? '').trim()
    if (!title) { skipped.push({ title: '', reason: '缺少任务标题' }); continue }
    if (item.status && !Object.values(STATUS).includes(item.status)) {
      skipped.push({ title, reason: `非法状态 ${item.status}` })
      continue
    }
    const key = normalizeTitle(title)
    const existing = backlog.tasks.find(t => normalizeTitle(t.title) === key)
    if (existing) {
      const stamp = day()
      const extra = String(item.note ?? '').trim()
      let note = `${existing.note && existing.note !== '—' ? `${existing.note}；` : ''}重复录入（${stamp}）${extra ? `：${extra}` : ''}`
      // 重复录入时带来的外部验证不能丢：否则第二次投递的「发布后要核对的事」会被静默吞掉。
      const newExternal = normalizeAcceptance(item.externalCheck)
      let externalAdded = false
      if (newExternal && !externalProof(note)) {
        note = note.replace(/；?$/, '；')
        note += `外部验证：${newExternal}；默认通过：否`
        externalAdded = true
      }
      existing.note = note
      duplicates.push({ id: existing.id, title, externalAdded })
      continue
    }
    let priority = String(item.priority ?? opts.defaultPriority ?? 'P2').toUpperCase()
    if (!PRIORITIES.includes(priority)) priority = 'P2'
    let parent = item.parent ? String(item.parent).trim().toUpperCase() : undefined
    let derivedLevel = Number.isFinite(Number(item.derivedLevel)) ? Number(item.derivedLevel) : (parent ? 0 : 0)
    if (parent) {
      const parentTask = taskById(backlog, parent)
      if (parentTask) {
        if (PRIORITY_RANK[priority] > PRIORITY_RANK[parentTask.priority]) priority = parentTask.priority
        derivedLevel = parseDerivedLevel(parentTask.note) + 1
      }
    }
    const id = bumpTaskId(backlog, used)
    used.push(id)
    const acceptance = normalizeAcceptance(item.acceptance)
    const external = normalizeAcceptance(item.externalCheck)
    const noteParts = []
    if (acceptance) noteParts.push(`验收：${acceptance}${item.acceptanceAi ? '（AI 拟，可改）' : ''}`)
    else noteParts.push('验收：（未提供，AI 拟，可改）')
    if (parent) noteParts.push(`来源：衍生自 ${parent}${derivedLevel ? `（第 ${derivedLevel} 层）` : ''}`)
    if (derivedLevel) noteParts.push(`衍生层级：${derivedLevel}`)
    if (item.source) noteParts.push(`来源说明：${item.source}`)
    if (external) noteParts.push(`外部验证：${external}`)
    if (external) noteParts.push('默认通过：否')
    const extra = String(item.note ?? '').trim()
    if (extra) noteParts.push(extra)
    const task = {
      id,
      title,
      module: String(item.module ?? '').trim() || (opts.defaultModule ?? '—'),
      status: item.status || STATUS.TODO,
      deps: String(item.deps ?? '').trim() || '—',
      note: noteParts.join('；'),
      priority,
    }
    backlog.tasks.push(task)
    added.push(task)
  }
  return { added, duplicates, skipped }
}

export function dependencyState(task, backlog, archived) {
  const deps = String(task.deps ?? '').split(/[，,、;\s]+/).filter(Boolean)
  const reasons = []
  let ready = true
  for (const dep of deps) {
    if (dep === '—' || dep === '-') continue
    if (/^T-\d{3}$/.test(dep)) {
      const target = taskById(backlog, dep)
      if (target && target.status === STATUS.DONE) continue
      if (archived?.has(dep)) { reasons.push(`${dep} 已完成（已归档）`); continue }
      if (!target) { ready = false; reasons.push(`${dep} 不在待办池且未归档（依赖未知）`); continue }
      ready = false
      reasons.push(`${dep} 状态 ${target.status}`)
    } else if (/^H-\d{3}$/.test(dep)) {
      const blocker = backlog.blockers.find(b => b.id === dep)
      if (blocker && /已解除|已完成|已解决/.test(blocker.status)) continue
      ready = false
      reasons.push(`${dep} 人工阻塞${blocker ? `（${blocker.status}）` : '（条目缺失）'}`)
    }
  }
  return { ready, reasons }
}

export function skipReason(task, backlog, archived) {
  if (task.status === STATUS.DECISION) return '待决策'
  if (task.status === STATUS.BLOCKED) return '阻塞'
  if (task.status === STATUS.VERIFY) return '待验证'
  if (task.status === STATUS.DONE || task.status === STATUS.CANCELLED) return `状态 ${task.status}`
  if (Task_isRetryCandidate(task)) { /* allowed */ } else if (task.status !== STATUS.TODO) return `状态 ${task.status}`
  // AI 衍生任务默认 P3 只录不做：只有仍留在 P3 表里才跳过；人工挪到 P0–P2 表即照常派发。
  if (task.priority === 'P3' && /只录不做/.test(task.note || '')) return 'AI 衍生 P3，只录不做（需人工提高优先级）'
  if (/自动失败×2|需需求方定|先不排/.test(task.note || '')) return '备注标记暂不做'
  if (backlog.decisions.some(d => d.task === task.id)) return '待决策表中有未答复问题'
  return undefined
}

function Task_isRetryCandidate(task) {
  return task.status === STATUS.REWORK
}

export function readyTasks(backlog, archived) {
  const ready = []
  const blocked = []
  const benefit = benefitCounts(backlog)
  for (const p of PRIORITIES) {
    const bucket = []
    for (const task of backlog.tasks.filter(t => t.priority === p)) {
      const skip = skipReason(task, backlog, archived)
      if (skip) { blocked.push({ task, reason: skip }); continue }
      const dep = dependencyState(task, backlog, archived)
      if (!dep.ready) { blocked.push({ task, reason: dep.reasons.join('；') }); continue }
      bucket.push(task)
    }
    // 同优先级内：被更多任务标成「有利」的先做。只是排序，不引入新状态。
    bucket.sort((a, b) => (benefit.get(b.id) || 0) - (benefit.get(a.id) || 0))
    ready.push(...bucket)
  }
  return { ready, blocked }
}

/** 任务备注里的 `有利：T-0NN` 子句：做完当前任务会让哪些任务变简单（排序依据，不是状态）。 */
export function benefitTargets(note) {
  const text = String(note ?? '')
  const ids = []
  const re = /有利[：:]\s*((?:T-\d{3}[、,，\s/]*)+)/g
  let m
  while ((m = re.exec(text))) {
    for (const id of m[1].match(/T-\d{3}/g) || []) ids.push(id)
  }
  return [...new Set(ids)]
}

/** 每个任务被多少个别的任务标成「有利」。被引用越多，先做它越能解锁别人。 */
export function benefitCounts(backlog) {
  const counts = new Map()
  const known = new Set(backlog.tasks.map(t => t.id))
  for (const t of backlog.tasks) {
    for (const id of benefitTargets(t.note)) {
      // 自己指向自己不算「别人做我更容易」；指向不存在 / 已归档的 ID 也不该抬高排序权重。
      if (id === t.id || !known.has(id)) continue
      counts.set(id, (counts.get(id) || 0) + 1)
    }
  }
  return counts
}

/** 备注里写了但没用的「有利」指向：自己指向自己、或指向池里不存在的任务。 */
export function danglingBenefits(backlog) {
  const known = new Set(backlog.tasks.map(t => t.id))
  const out = []
  for (const t of backlog.tasks) {
    for (const id of benefitTargets(t.note)) {
      if (id === t.id) out.push({ task: t.id, target: id, reason: '指向自己' })
      else if (!known.has(id)) out.push({ task: t.id, target: id, reason: '池里没有这个 ID' })
    }
  }
  return out
}

export function nextTask(backlog, archived) {
  const { ready, blocked } = readyTasks(backlog, archived)
  return { task: ready[0], blocked, ready }
}

export function planBatches(backlog, archived) {
  const { ready } = readyTasks(backlog, archived)
  const benefit = benefitCounts(backlog)
  return ready.slice(0, 10).map((t) => {
    const hit = benefit.get(t.id) || 0
    const base = `${t.priority} · ${t.module}`
    return { ...t, benefit: hit, reason: hit ? `${base} · 有利 ×${hit}` : base }
  })
}

export async function writePlan(store, backlog, archived, current) {
  const { counts } = countsOf(backlog)
  const text = renderPlan({
    batches: planBatches(backlog, archived),
    current,
    todoCounts: counts,
    date: day(),
  })
  await store.writePlan(text)
  return text
}

export function countsOf(backlog) {
  const counts = { P0: 0, P1: 0, P2: 0, P3: 0, verify: 0, blocked: 0, decision: 0, doing: 0, rework: 0 }
  for (const t of backlog.tasks) {
    counts[t.priority] = (counts[t.priority] || 0) + 1
    if (t.status === STATUS.VERIFY) counts.verify++
    else if (t.status === STATUS.BLOCKED) counts.blocked++
    else if (t.status === STATUS.DECISION) counts.decision++
    else if (t.status === STATUS.DOING) counts.doing++
    else if (t.status === STATUS.REWORK) counts.rework++
  }
  return { counts }
}

/** 任务硬超时：超过它就算卡死（默认 3 小时，taskStaleMinutes 可调）。 */
export function staleMs(config = {}) {
  const min = Number(config.taskStaleMinutes)
  return (Number.isFinite(min) && min > 0 ? min : 180) * 60 * 1000
}

export async function currentWork(store) {
  const current = await store.readCurrent()
  if (!current) return null
  return {
    ...current,
    elapsedMs: epoch() - (current.started || epoch()),
    elapsed: formatDuration(epoch() - (current.started || epoch())),
    isStale: current.phase === 'running' && epoch() - (current.started || epoch()) > staleMs(store.config),
  }
}

export function buildStatusReport(data, extra = {}) {
  const { backlog, session, current, archived, plan } = data
  const { counts } = countsOf(backlog)
  const lines = []
  lines.push(`## 任务池 · ${day()}`)
  lines.push('')
  if (current) {
    const elapsed = formatDuration(epoch() - (current.started || epoch()))
    lines.push(`**进行中**：${current.task}（${current.phase}，已 ${elapsed}${current.mode === 'file' ? '，文件快照模式' : ''}${current.worker ? `，worker ${current.worker}` : ''}）`)
  } else lines.push('**进行中**：无')
  lines.push(`**待验证**：${counts.verify} 条${counts.verify ? ' —— 等需求方确认，到期无人打回则默认通过' : ''}`)
  const vq = extra.verifySummary
  if (vq && counts.verify) {
    const bits = []
    if (vq.auto.length) {
      let line = `- 可默认通过 ${vq.auto.length} 条`
      if (vq.closable.length) line += `（${vq.closable.length} 条现在可归档）`
      else if (vq.overdue.length) line += `（${vq.overdue.length} 条已过期但缺预告；下一次 tick / start 会补课）`
      bits.push(line)
      bits.push(`  归档用 \`dsh-task --pass\`（hold 会跳过；只关部分用 \`--except\`）`)
    }
    if (vq.manual.length) {
      bits.push(`- 需人工 ${vq.manual.length} 条：${vq.manual.slice(0, 8).map(r => r.id).join('、')}${vq.manual.length > 8 ? ' …' : ''}`)
    }
    for (const bit of bits) lines.push(bit)
  }
  for (const row of extra.verifyRows || []) lines.push(`- ${row}`)
  lines.push(`**待决策**：${backlog.decisions.length} 条${backlog.decisions.length ? ' —— 需要你拍板' : ''}`)
  if (session && session.active !== false) {
    const owner = String(session.owner_session || '').trim()
    lines.push(`**自动循环**：运行中（已交付 ${session.done ?? 0} / max ${session.max ?? '—'}，无进展 ${session.noprog ?? 0}${owner ? `，调度员 ${owner.slice(0, 8)}` : ''}）`)
    // 恢复锚点（T-037）：DSH 自动压缩后调度员会丢细节，系统提示每轮重发但细节靠文件。
    // 只读输出，不改状态机；current / session 就是断点本身。
    const anchor = current
      ? `${current.task}（phase=${current.phase ?? '—'}，nonce=${current.nonce || '—'}）`
      : '无（等 tick 派发下一个）'
    const autoDir = extra.autoDir || '.dsh/tasks/auto'
    lines.push(`**恢复锚点**：当前任务 ${anchor}，已交付 ${session.done ?? 0} / max ${session.max ?? '—'} —— 上下文丢失或刚压缩：按文件恢复，继续 tick（以 \`${autoDir}/current.json\`、\`${autoDir}/session.json\`、\`${autoDir}/run.log\` 为准，别凭记忆重述）。`)
  } else lines.push('**自动循环**：未运行')
  // 「有利」写错不会报错、只会让排序悄悄失效，所以显式提示（只提示，不改状态）。
  const dangling = danglingBenefits(backlog)
  if (dangling.length) {
    const sample = dangling.slice(0, 5).map(d => `${d.task}→${d.target}（${d.reason}）`).join('、')
    lines.push(`**⚠ 有利指向无效**：${dangling.length} 处不影响排序 —— ${sample}${dangling.length > 5 ? ' …' : ''}`)
  }
  // 体积异常时明确告警：读得动不代表还能安全写回（写盘保护会拒绝并报任务 ID）。
  const backlogBytes = Number(backlog.bytes ?? 0)
  if (backlogBytes > BACKLOG_LIMITS.maxBytes) {
    lines.push(`**⚠ backlog 体积**：${humanBytes(backlogBytes)} 超过上限 ${humanBytes(BACKLOG_LIMITS.maxBytes)} —— 保存会被拒绝（不会静默写盘）。多半是备注里的反斜杠 / 竖线被每轮写回重复转义，修好后再保存。`)
  }
  lines.push('')
  lines.push('| 优先级 | 待开始 | 阻塞 | 合计 |')
  lines.push('|--------|-------|------|------|')
  for (const p of PRIORITIES) {
    const total = counts[p] || 0
    const blocked = backlog.tasks.filter(t => t.priority === p && t.status === STATUS.BLOCKED).length
    lines.push(`| ${p} | ${Math.max(0, total - blocked)} | ${blocked} | ${total} |`)
  }
  if (backlog.decisions.length) {
    lines.push('', '**待决策清单**（最优先处理）')
    for (const d of backlog.decisions) lines.push(`- ${d.task}：${d.question}｜选项：${d.options}｜挂起 ${d.since}`)
  }
  const blockedRows = backlog.tasks.filter(t => t.status === STATUS.BLOCKED)
  if (blockedRows.length) {
    lines.push('', '**阻塞明细**')
    for (const t of blockedRows) lines.push(`- ${t.id}（${t.priority}）：${t.note}`)
  }
  const stale = staleDependencies(backlog, archived)
  if (stale.length) {
    lines.push('', '**⚠ 阻塞可解除**')
    for (const s of stale) lines.push(`- ${s.task} 依赖的 ${s.dep} 已完成，可改回「待开始」`)
  }
  const rework = backlog.tasks.filter(t => t.status === STATUS.REWORK)
  if (rework.length) {
    lines.push('', '**打回待重做**')
    for (const t of rework) lines.push(`- ${t.id}：${t.note}`)
  }
  if (extra.inboxCount) lines.push('', `**待合并投递**：${extra.inboxCount} 个 inbox 文件`)
  if (extra.logTail?.length) {
    lines.push('', '**最近运行流水**')
    for (const line of extra.logTail) lines.push(`- ${line}`)
  }
  const next = nextTask(backlog, archived)
  if (next.task) {
    lines.push('', `**建议下一步**：${next.task.id}（${next.task.priority}·${next.task.module}）${next.task.title}`)
  } else if (!backlog.tasks.length) {
    lines.push('', '待办池为空。用 `task_add` 录入需求；不要自己发明任务。')
  } else {
    lines.push('', '没有可派发的任务（全部待决策 / 阻塞 / 待验证）。处理上面的队列，或录入新需求。')
  }
  if (extra.plan) lines.push('', `计划视图：\`${extra.plan}\``)
  return lines.join('\n')
}

export function staleDependencies(backlog, archived) {
  const out = []
  for (const t of backlog.tasks) {
    if (t.status !== STATUS.BLOCKED) continue
    for (const dep of String(t.deps || '').match(/T-\d{3}/g) || []) {
      if (archived?.has(dep)) out.push({ task: t.id, dep })
    }
  }
  return out
}

export function buildTaskBrief(task, backlog, opts = {}) {
  const lines = []
  lines.push(`## ${task.id} ${task.title}`)
  lines.push('')
  lines.push(`- 优先级：${task.priority}`)
  lines.push(`- 模块：${task.module}`)
  lines.push(`- 状态：${task.status}`)
  lines.push(`- 依赖：${task.deps}`)
  const acceptance = acceptanceClause(task.note)
  lines.push(`- 验收标准：${acceptance || '（未给出，AI 拟定并在报告中标注）'}`)
  lines.push(`- 备注：${task.note}`)
  const decisions = backlog.decisions.filter(d => d.task === task.id)
  if (decisions.length) {
    lines.push('', '**待决策（先处理）**')
    for (const d of decisions) lines.push(`- ${d.question}｜选项：${d.options}`)
  }
  lines.push('', `下一步：${opts.next || '按 skill `task-worker` 实施并交付'}`)
  return lines.join('\n')
}

export function buildWorkerPrompt({ task, cwd, startSha, dirty, nonce, retryNote, mode = 'git', snapshot, snapshotCount, snapshotBytes, definitionHash: defHash }) {
  const reportHint = '最后一条消息只输出 `=== TASK-AUTO REPORT ===` 到 `=== END REPORT ===` 的报告块，字段见 skill `task-worker`。'
  const fileMode = mode === 'file'
  const baseline = fileMode
    ? `基线模式：文件快照（非 git 目录）
基线快照：${snapshot}（${snapshotCount ?? '?'} 个文件，${snapshotBytes >= 1024 * 1024 ? `${(snapshotBytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round((snapshotBytes || 0) / 1024))} KB`}）
注意：本目录不是 git 仓库。**不要执行 git init / git add / git commit**；改动直接留在工作区，验收系统会按快照比对 changed files。报告里 COMMITS 填 —，CHANGES 列出改动文件（可留 —，系统会自己算）。`
    : `START_SHA：${startSha || '—'}`
  // 高风险预判（T-042 P1）：派发时按任务声明的文件判断，命中则要求交付时给出兼容性结论。
  // 这是**预判**；真正的判定仍由验收时的 riskyPaths 按实际 diff 做。
  const risk = predictRisky(declaredPaths(task))
  const riskHint = risk.files.length
    ? `\n高风险预判：本任务涉及 ${risk.files.join('、')}（${risk.hits.join('、')}）。这不是终判，但交付时你必须：\n1) 在报告 GATE 里写清这次改动对既有行为 / 数据 / 接口的兼容性影响，不能只写「跳过」；\n2) GATE 不得为空 —— 空缺视为未审查，验收会挂待决策。\n验收侧会按实际 diff 再判一次，命中即打「⚠ 高风险区域改动」且不默认通过。\n`
    : ''
  const dirtyHint = fileMode
    ? '开工时的脏文件：无（文件模式以快照为准，不区分 git 脏文件）'
    : `开工时的脏文件（不许碰、不许 add、不许 commit）：\n${dirty && dirty.length ? dirty.map(f => `- ${f}`).join('\n') : '无'}`
  return `读取并严格遵循 skill \`task-worker\`（先调用 skill 工具加载它），交付任务 ${task.id}。

项目根：${cwd}
任务 ID：${task.id}
任务标题：${task.title}
优先级：${task.priority}
模块：${task.module}
验收标准：${acceptanceClause(task.note) || '（未提供，自行拟一条可用命令判定的标准并在报告标注 AI 拟定）'}${externalProof(task.note) ? `\n外部验证（本仓库内证明不了，交付后由人核对）：${externalProof(task.note)}` : ''}
任务备注：${task.note}
${redGreenMode(task.note) ? '验收方式：红转绿——新增的测试必须在 START_SHA（开工提交）上失败、交付后通过；只写天然就会通过的测试会被判 FAIL_NOT_RED（测试未覆盖修复）。基线重跑要能把失败归到新测试：pytest 的 `文件::用例`、vitest/jest 的 `FAIL 文件 > ...`、node --test 的用例名（带 `test at 文件` 上下文）都能认；裸用例名要求本次只改一个测试文件。导入 / 收集 / 环境错误判 FAIL_UNPARSED；格式确实对不上转「待决策」并附基线输出，不直接判你不通过（但会计一次自动失败与一次无进展，同一任务只给一次机会）。 `cd` 越出工作区判 UNVERIFIABLE（不可验证：不计自动失败、不占歧义额度，但会进待验证并标不默认通过，或转待决策由人判断）——能改成仓库内相对路径就改，别拿它当兜底。\n' : ''}${baseline}
报告口令（NONCE）：${nonce}
${defHash ? '任务定义（标题、优先级、验收标准、验收方式）已在派发时冻结：不要改任务池里的这些内容，改了会被发现，本次交付转待决策，且按派发时的版本验收。\n' : ''}
${dirtyHint}${riskHint}
${retryNote ? `上次失败/打回原因与需求方意见：\n${retryNote}\n` : ''}
${reportHint}
你是后台 worker，没有人回答你的问题：需要决策时返回 NEEDS_DECISION，缺前置条件时返回 BLOCKED，全部完成后返回 DONE。`
}

export function workerReportTemplate(task, startSha, nonce, mode = 'git') {
  return `=== TASK-AUTO REPORT ===
NONCE: ${nonce}
RESULT: DONE
TASK: ${task.id}
START_SHA: ${startSha || '—'}
COMMITS: ${mode === 'file' ? '—' : '<sha1> <sha2> ...'}
CHANGES: ${mode === 'file' ? '<相对路径列表；留 — 由系统按快照计算>' : '<可选：改动文件列表>'}
TEST_CMD: <可在项目根直接运行的完整命令>
TEST_RESULT: 基线 <x passed, y failed> → 交付后 <x passed, y failed>；既有失败：<用例名或 —>
TEST_CHANGES: <对既有测试的每一处修改及理由，写出文件路径；只新增用例填「仅新增 N 个用例」>
GATE: code-reviewer <发现概要>；已修 <…>；跳过 <… + 理由>
ACCEPTANCE: <验收标准>（来源：backlog | AI 拟定）
ASSUMPTIONS: <自行做的选择；无填 —>
VERIFY: <怎么验：≤3 步，用 → 连接；第一步是可运行命令或 URL；没有分号>
DECISION: —
BLOCKER: —
DERIVED: <[P?] 标题 | 涉及文件 … | 来源 … | 级别 安全 Critical/安全 High/High/Critical/一般 | 审查原文 …；无填 —（默认 P3 只录不做）>
BRIEF:
<5–10 行简报>
=== END REPORT ===`
}

export async function claimTask({ store, backlog, task, mode, run, dirtyPaths, retryNote, allowParallel = false }) {
  // 认领是「读 → 判断没有在途任务 → 写 backlog / current」的复合操作。
  // 单次写是原子的，但两个会话可以同时读到「没有进行中」再各写一次：
  // 两条都成功、后者的 nonce 顶掉前者，而前者已经把代码写进工作区了 ——
  // 它的交付会被 NONCE_MISMATCH 拒收，既没人验收也没人回滚。
  // 所以整个认领必须串行；锁内重新读盘，不能用调用方传进来的旧快照。
  return withLock(join(store.autoDir, 'claim'), () => claimTaskLocked({ store, backlog, task, mode, run, dirtyPaths, retryNote, allowParallel }))
}

async function claimTaskLocked({ store, backlog, task, mode, run, dirtyPaths, retryNote, allowParallel }) {
  const cwd = store.root
  // 锁内以磁盘为准：调用方手里的 backlog 可能是并发前读的。
  const fresh = await store.load()
  const freshBacklog = fresh.backlog
  const freshTask = freshBacklog.tasks.find(t => t.id === task.id)
  if (!freshTask) throw new TaskError('TASK_MISSING', `任务 ${task.id} 已不在待办池（可能被并发归档/删除）。`)
  if (!allowParallel) {
    const inflight = freshBacklog.tasks.filter(t => t.id !== task.id && t.status === STATUS.DOING)
    if (inflight.length) {
      throw new TaskError('TASK_IN_FLIGHT',
        `已有任务在「进行中」：${inflight.map(t => t.id).join('、')}。` +
        `中断恢复时请先处理它（验收 / 打回 / 标记阻塞），否则它的交付会被永久孤立。` +
        `确实要并行请传 allowParallel。`,
      )
    }
  }
  // 任务已经在「进行中」时，只有显式重派（retryNote：打回重做 / halt 恢复）才允许再认领。
  // 并发场景下第二个会话走的是同样的「pick 下一个」，没有 retryNote，必须挡住：
  // 否则它会顶掉前一个的 nonce，而前一个 worker 已经把代码写进工作区了。
  if (freshTask.status === STATUS.DOING && !retryNote) {
    const cur = await store.readCurrent()
    throw new TaskError('TASK_ALREADY_CLAIMED',
      `任务 ${task.id} 已经是「进行中」（current 指向 ${cur?.task ?? '无'}，nonce ${cur?.nonce ?? '—'}）。` +
      `并发认领会派出两个 worker，只有一个 nonce 有效，另一个的代码会白写、且没人验收。` +
      `确实要重派，请走 halt/resume 或打回流程（它们会带上重派说明）。`,
    )
  }
  // 用 fresh 的对象继续，保证写回的是最新状态。
  task = freshTask
  backlog = freshBacklog
  const nc = makeNonce()
  const fileMode = await detectMode(cwd, store.config.mode) === 'file'
  let startSha = ''
  let snapshot = ''
  let snapshotCount = 0
  let snapshotBytes = 0
  let dirty = []
  if (fileMode) {
    const dir = join(store.snapshotsDir, `${task.id}-${nc}`)
    const info = await snapshotProject({
      root: cwd,
      dest: dir,
      stateRel: store.rel(store.dir),
      ignore: store.config.snapshotIgnore,
      maxBytes: store.config.snapshotMaxBytes,
      maxFiles: store.config.snapshotMaxFiles,
    })
    snapshot = info.dir
    snapshotCount = info.manifest.count
    snapshotBytes = info.manifest.bytes
    startSha = `file:${nc}`
    await pruneSnapshots({ snapshotsDir: store.snapshotsDir, keep: Math.max(1, store.config.snapshotKeep) })
  } else {
    startSha = (await gitText(cwd, ['rev-parse', 'HEAD'])) || ''
    if (!startSha) throw new Error('当前目录不是 git 仓库或没有提交，无法记录 START_SHA')
    dirty = (dirtyPaths ?? []).filter(Boolean)
  }
  const session = (await store.readSession()) || {}
  task.status = STATUS.DOING
  await store.saveBacklog(backlog)
  // 新一轮交付从干净证据开始：上一轮的开工提交 / 测试输出不能串到这一轮。
  await store.removeEvidence(task.id)
  const current = {
    task: task.id,
    title: task.title,
    nonce: nc,
    phase: 'running',
    start_sha: startSha,
    dirty,
    started: epoch(),
    worker: `worker-${task.id}`,
    output: '',
    run_started: session.run_started || epoch(),
    max: session.max ?? store.config.defaultMaxTasks,
    hours: session.hours ?? store.config.defaultMaxHours,
    done: session.done ?? 0,
    noprog: session.noprog ?? 0,
    mode: fileMode ? 'file' : 'git',
    dispatch: mode === 'manual' ? 'manual' : 'auto',
    snapshot,
    snapshot_count: snapshotCount,
    snapshot_bytes: snapshotBytes,
  }
  // 冻结任务定义（标题 / 验收标准 / 优先级 / 验收方式），验收时重算比对，防止派发后被挪动目标。
  current.def_v = DEFINITION_VERSION
  current.definition = taskDefinition(task)
  current.definition_hash = definitionHash(current.definition)
  current.module = task.module
  await store.writeCurrent(current)
  rememberDefinition(store.root, current)
  await writePlan(store, backlog, await store.archivedIds(), current)
  // CLAIM 行带 nonce / def_v / redgreen（还有 def 指纹）：进程重启后内存冻结值丢了，
  // 它是「这次派发到底冻了什么」在文件里的唯一记录，current.json 被降级时可据此发现（T-029）。
  await store.log(`${task.id} | CLAIM | ${mode}/${current.mode} | start=${startSha.slice(0, 14)} | ${fileMode ? `snapshot=${snapshotCount} files` : `dirty=${dirty.length}`} | nonce=${nc} | def=${current.definition_hash} | def_v=${DEFINITION_VERSION} | redgreen=${current.definition.redGreen ? 1 : 0}`)
  const prompt = buildWorkerPrompt({ task, cwd, startSha, dirty, nonce: nc, retryNote, mode: current.mode, snapshot, snapshotCount, snapshotBytes, definitionHash: current.definition_hash })
  // 自动派发登记派发租约：同一份 prompt（同一 NONCE）只允许一个 subagent 启动。
  if (mode !== 'manual') armDispatchLease({ task: task.id, nonce: nc })
  return { current, prompt, brief: buildTaskBrief(task, backlog), startSha, nonce: nc, dirty, mode: current.mode }
}

/** 备注里的「验收：…」子句原文（没有返回空串）。只认以「验收：」开头的子句。 */
export function acceptanceClause(note) {
  // 按子句开头匹配：「机器验收：PASS」「补充：验收：…」等子句不会被当成验收标准。
  const part = String(note ?? '').split('；').map(x => x.trim()).find(x => /^验收：/.test(x))
  return part ? part.slice(3).trim() : ''
}

/**
 * 备注里的「外部验证：…」子句：真正的证据在本仓库之外（线上服务 / 另一个仓库 / 人工界面）。
 * 四道门禁只证明本仓库就绪，证明不了消费端；这类任务一律不自动验收、不默认通过。
 */
export function externalProof(note) {
  const part = String(note ?? '').split('；').map(x => x.trim()).find(x => /^外部验证：/.test(x))
  return part ? part.slice(5).trim() : ''
}

/** 录入时规范化验收标准：备注用「；」分子句，标准里的分号换成逗号，避免被拆成几段只冻结第一段。 */
export function normalizeAcceptance(text) {
  if (text == null) return ''
  return String(text).replace(/\s*[；;]\s*/g, '，').replace(/\r?\n/g, ' ').trim()
}

/** 「外部验证已核对 / 恢复默认通过」这类答复：撤掉 `默认通过：否`（外部验证子句保留，作为核对记录）。 */
export const RESUME_DEFAULT_PASS_RE = /外部验证(?:已|都已)?核对|恢复默认通过|可以默认通过|取消不默认通过|允许默认通过/

/** 备注子句分隔：「；」是工具写的，换行 / 句号来自需求方随手粘的文本，都算子句边界。 */
function noteSegments(note) {
  return String(note ?? '').replace(/\r\n?/g, '\n').split(/[；;\n。]/).map(x => x.trim()).filter(Boolean)
}

function hasNoteClause(note, re) {
  return noteSegments(note).some(part => re.test(part))
}

const AUTO_ACCEPT_RE = /^验收方式[:：]\s*自动/
const RED_GREEN_RE = /^验收方式[:：]\s*红转绿/

/** 备注里标了「验收方式：红转绿」：新增测试必须在开工提交上失败（先红后绿）。 */
export function redGreenMode(note) {
  return hasNoteClause(note, RED_GREEN_RE)
}

/**
 * 派发时冻结的「任务定义」：标题、验收标准、优先级、「验收方式：自动」与「验收方式：红转绿」标记。
 * 后几项决定自动验收规则 b 与先红后绿门禁，也必须冻结。验收时按同一口径重算，
 * 不一致说明派发后有人（多半是 worker）挪动了目标。只覆盖这一个任务，
 * 不哈希整份 backlog——循环在 worker 运行期间也会合并 inbox，backlog 会被合法改写。
 */
export function taskDefinition(task) {
  const note = String(task?.note ?? '')
  return {
    title: String(task?.title ?? '').trim(),
    acceptance: acceptanceClause(note),
    priority: String(task?.priority ?? ''),
    autoAccept: hasNoteClause(note, AUTO_ACCEPT_RE),
    externalVerification: externalProof(note),
    redGreen: hasNoteClause(note, RED_GREEN_RE),
  }
}

function sha16(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/** v1（1.2.2 之前）：没有 external 字段；只用于校验升级前留下的 current.json。 */
export function definitionHashV1(def) {
  return sha16(`v1\ntitle:${def.title}\nacceptance:${def.acceptance}\npriority:${def.priority}\nautoAccept:${def.autoAccept ? 1 : 0}`)
}

/** v2（1.2.3）：有 external，没有 redGreen。 */
export function definitionHashV2(def) {
  return sha16(`v2\ntitle:${def.title}\nacceptance:${def.acceptance}\npriority:${def.priority}\nautoAccept:${def.autoAccept ? 1 : 0}\nexternal:${def.externalVerification ?? ''}`)
}

/** v3：加上「验收方式：红转绿」标记——否则 worker 删掉标记就能整道关静默失效。 */
export function definitionHash(def) {
  return sha16(`v3\ntitle:${def.title}\nacceptance:${def.acceptance}\npriority:${def.priority}\nautoAccept:${def.autoAccept ? 1 : 0}\nexternal:${def.externalVerification ?? ''}\nredGreen:${def.redGreen ? 1 : 0}`)
}

export const DEFINITION_VERSION = 3

// 可信副本：插件进程内存，worker（只能读写文件）改不到。current.json 里的副本只用于
// 进程重启后的恢复，两者不一致即视为被篡改。
const FROZEN = new Map()
const frozenKey = (root, nonce) => `${root}::${nonce}`

export function rememberDefinition(root, current) {
  if (current?.nonce && current.definition_hash) {
    FROZEN.set(frozenKey(root, current.nonce), { definition: { ...current.definition }, hash: current.definition_hash })
  }
}

export function forgetDefinition(root, nonce) {
  FROZEN.delete(frozenKey(root, nonce))
}

/**
 * 派发时冻结在插件进程内存里的指纹（worker 改不到）。调度员忘了传 `definition_hash` 时，
 * `task_accept` 用它兜底，不必人工重试一次；进程重启后没有这个副本，只能由调用方传。
 */
export function frozenDefinitionHash(root, nonce) {
  if (!root || !nonce) return ''
  return FROZEN.get(frozenKey(root, nonce))?.hash || ''
}

/** 仅供自测模拟进程重启。 */
export function _clearFrozenDefinitions() {
  FROZEN.clear()
}

const FIELD_LABELS = { title: '标题', acceptance: '验收标准', priority: '优先级', autoAccept: '免验标记', externalVerification: '外部验证', redGreen: '先红后绿标记' }

/** 冻结记录里这个字段是否可信（v1 没有 external，v2 没有 redGreen）。 */
function frozenKnows(frozen, key) {
  if (key === 'redGreen') return typeof frozen.redGreen === 'boolean'
  if (key === 'externalVerification') return frozen.externalVerification != null
  return Object.hasOwn(frozen, key)
}

/**
 * 这个任务在 `run.log` 里记下的派发指纹（同任务的 CLAIM / DISPATCH 行；nonce 也被改过时照样能认）。
 * 用途只有一件事：判断「缺指纹的 current.json」是真·旧版记录，还是被 worker 降级出来的。
 * 派发行是插件在认领那一刻写下的，只改文件的 worker 改不到已经写下的日志；连 run.log 一起
 * 伪造属于超出本地信任边界的攻击（本仓库内没有仓库外的可信锚点），不在门禁保证范围内。
 * 记录本身带指纹时不需要回查日志，直接返回空串。
 */
export async function claimRecordedDefinitionHash(store, current) {
  const nonce = String(current?.nonce || '')
  const taskId = String(current?.task || '')
  if ((!nonce && !taskId) || current?.def_v || current?.definition_hash || !store?.runLogPath) return ''
  let text = ''
  try { text = await readText(store.runLogPath) } catch { return '' }
  for (const line of text.split(/\r?\n/).reverse()) {
    const parts = line.split(' | ').map(x => x.trim())
    if (!parts.includes('CLAIM') && !parts.includes('DISPATCH')) continue
    const field = key => { const hit = parts.find(x => x.startsWith(`${key}=`)); return hit ? hit.slice(key.length + 1) : '' }
    // 按任务 id 匹配：只降级 current.json（保留 nonce）是最省事的绕过，改 nonce 也不该让门禁消失。
    if (!(taskId && parts.includes(taskId)) && field('nonce') !== nonce) continue
    const def = field('def')
    if (/^[0-9a-f]{16}$/.test(def)) return def
  }
  return ''
}

/**
 * 比对冻结的任务定义与 backlog 现状。返回 null 表示一致（或旧版 current 没有指纹）。
 * 可信来源优先级：进程内存 > 调度员传回的 expectedHash > current.json。
 * recordedHash 是 `claimRecordedDefinitionHash()` 从派发日志取回的指纹：有它说明缺指纹的
 * current.json 是被降级出来的，不能当「旧版记录」静默放过（否则删掉 def_v / definition /
 * definition_hash 就能把先红后绿门禁关掉）。它只用来判篡改，不能用来恢复定义。
 * 返回 { frozen, now, hash, nowHash, changed[], tampered, reason }：
 * tampered=true 表示指纹记录本身被改过 / 删过（frozen 可能不可信，不能用来恢复）。
 */
export function definitionDrift(current, task, { root, expectedHash, recordedHash } = {}) {
  if (!current) return null
  const trusted = root && current.nonce ? FROZEN.get(frozenKey(root, current.nonce)) : null
  const legacy = !current.def_v && !current.definition_hash && !trusted
  const downgrade = legacy ? String(recordedHash || '') : ''
  if (legacy && !expectedHash && !downgrade) return null
  const fileDef = current.definition && typeof current.definition === 'object' ? current.definition : null
  const fileHash = current.definition_hash || ''
  // 升级兼容：按指纹能对上哪一版公式就按哪一版比对（v1 无 external、v2 无 redGreen）。
  // 老 current.json 不会被误判成篡改；新记录一律 v3。
  let version = 3
  if (!trusted && fileDef && fileHash) {
    if (current.def_v === 1 || definitionHashV1(fileDef) === fileHash) version = 1
    else if (current.def_v === 2 || definitionHashV2(fileDef) === fileHash) version = 2
  }
  const hashFor = def => (version === 1 ? definitionHashV1(def) : version === 2 ? definitionHashV2(def) : definitionHash(def))
  const now = taskDefinition(task)
  const nowHash = definitionHash(now)
  const reasons = []
  let frozen = trusted?.definition || null
  let hash = trusted?.hash || ''
  if (trusted) {
    if (fileHash !== trusted.hash) reasons.push('current.json 里的指纹与派发时不一致')
  } else if (!fileHash || !fileDef) {
    reasons.push(downgrade
      ? `current.json 缺少派发时的指纹记录（run.log 的派发记录为 ${downgrade}，记录疑似被降级）`
      : 'current.json 缺少派发时的指纹记录')
    if (downgrade) hash = downgrade
  } else if (hashFor(fileDef) !== fileHash) reasons.push('current.json 里的定义与指纹对不上')
  else {
    frozen = version === 1 ? { ...fileDef, externalVerification: fileDef.externalVerification ?? '' } : fileDef
    hash = fileHash
  }
  if (expectedHash && hash && expectedHash !== hash) {
    reasons.push('调度员传回的指纹与记录不一致')
    frozen = null
  } else if (expectedHash && !hash) {
    hash = expectedHash
  }
  const tampered = reasons.length > 0
  // 旧版记录按旧版口径比对：v1 不看 external、v2 不看 redGreen，避免升级即误报。
  if (!tampered && hash === hashFor(now)) return null
  if (!tampered && expectedHash && expectedHash === nowHash) return null
  const changed = []
  if (frozen) {
    for (const key of Object.keys(FIELD_LABELS)) {
      if (!frozenKnows(frozen, key)) continue
      const a = frozen[key] ?? (key === 'autoAccept' ? false : '')
      const b = now[key]
      if (a !== b) changed.push({ field: FIELD_LABELS[key], key, from: String(a === true ? '是' : a === false ? '否' : a), to: String(b === true ? '是' : b === false ? '否' : b) })
    }
  }
  if (tampered) changed.unshift({ field: '指纹记录', key: 'record', from: hash || '（缺失）', to: reasons.join('；') })
  return { frozen: tampered ? null : frozen, now, hash: hash || '（未知）', nowHash, changed, tampered, reason: reasons.join('；') }
}

/** 派发时冻结的定义（进程内存 > current.json）。门禁（先红后绿等）只看冻结值，不看可能被改过的 note。 */
export function frozenDefinition(current, root) {
  const trusted = root && current?.nonce ? FROZEN.get(frozenKey(root, current.nonce)) : null
  if (trusted?.definition) return trusted.definition
  return current?.definition && typeof current.definition === 'object' ? current.definition : null
}

/** 先红后绿门禁是否开启：派发时的冻结值为准；旧 current 没有定义时才退回备注。 */
export function frozenRedGreen(current, note, { root } = {}) {
  const def = frozenDefinition(current, root)
  if (def && typeof def.redGreen === 'boolean') return def.redGreen
  return redGreenMode(note)
}

/** 一句话描述改动（决策行用，截短）。 */
export function describeDrift(drift, max = 60) {
  const cut = t => (t.length > max ? `${t.slice(0, max)}…` : t) || '（空）'
  return drift.changed.map(c => (c.key === 'record' ? `指纹记录异常（${c.to}）` : `${c.field}「${cut(c.from)}」→「${cut(c.to)}」`)).join('、')
}

/** 把冻结的定义写回 backlog 任务（标题、验收标准、优先级、验收方式：自动 / 红转绿）。返回是否有改动。 */
export function restoreDefinition(task, frozen) {
  if (!task || !frozen) return false
  const before = JSON.stringify([task.title, task.note, task.priority])
  task.title = frozen.title || task.title
  if (frozen.priority && PRIORITIES.includes(frozen.priority)) task.priority = frozen.priority
  const knowsRedGreen = typeof frozen.redGreen === 'boolean'
  const DROP = [/^验收：/, /^外部验证：/, AUTO_ACCEPT_RE]
  let parts = noteSegments(task.note)
  parts = parts.filter(x => !DROP.some(re => hasNoteClause(x, re)))
  if (knowsRedGreen) parts = parts.filter(x => !hasNoteClause(x, RED_GREEN_RE))
  if (frozen.acceptance) parts.unshift(`验收：${frozen.acceptance}`)
  if (frozen.externalVerification) parts.splice(1, 0, `外部验证：${frozen.externalVerification}`)
  if (frozen.autoAccept) parts.push('验收方式：自动')
  if (knowsRedGreen && frozen.redGreen) parts.push('验收方式：红转绿')
  task.note = parts.join('；') || '—'
  return before !== JSON.stringify([task.title, task.note, task.priority])
}

/**
 * 发现定义改动时的统一处理：恢复派发时的定义（指纹记录可信时）、挂待决策、写 run.log（全文）。
 * kind='verify' 用于进待验证的交付，其余用于失败 / 阻塞 / 叫停等。
 */
export async function handleDefinitionDrift({ store, backlog, task, drift, kind = 'other' }) {
  const restored = drift.frozen ? restoreDefinition(task, drift.frozen) : false
  const desc = describeDrift(drift)
  const fix = restored ? '派发时的定义已恢复到 backlog' : '无法自动恢复，请人工核对 backlog'
  const options = kind === 'verify'
    ? `A（推荐）按派发时的标准人工验收（${fix}）；B 改用新标准：手动改 backlog 后回复；C 打回重做`
    : `A（推荐）按派发时的标准重新排队（${fix}）；B 改用新标准：手动改 backlog 后回复`
  addDecision(backlog, {
    task: task.id,
    question: `任务定义在派发后被改动（指纹 ${drift.hash} → ${drift.nowHash}）：${desc}`,
    options,
    since: day(),
  })
  const full = drift.changed.map(c => `${c.field}：${c.from} → ${c.to}`).join(' ｜ ')
  await store.log(`${task.id} | DEFINITION_DRIFT | ${drift.hash} → ${drift.nowHash} | ${restored ? 'restored' : 'not-restored'} | ${full.slice(0, 600)}`)
  return { desc, restored }
}

export function parseWorkerReport(text, expectedNonce) {
  const raw = String(text ?? '')
  const START = '=== TASK-AUTO REPORT ==='
  const END = '=== END REPORT ==='
  // 一条消息里可能不止一个报告块：worker 先引用模板/示例、再给真报告很常见。
  // 以前只看第一块，遇到这种情况会把模板当成报告（口令不匹配），真报告被丢掉。
  // 有期望口令时优先取口令匹配的那块；都不匹配才退回第一块，让上层报口令不一致。
  const blocks = []
  let from = 0
  while (from <= raw.length) {
    const start = raw.indexOf(START, from)
    if (start < 0) break
    const end = raw.indexOf(END, start + START.length)
    if (end < 0) break
    blocks.push({ start, end })
    from = end + END.length
  }
  if (!blocks.length) return null
  const parseBlock = ({ start, end }) => {
    const block = raw.slice(start, end + END.length)
    const body = raw.slice(start + START.length, end)
    const fields = {}
    let currentKey = null
    const derived = []
    for (const line of body.split(/\r?\n/)) {
      const m = /^([A-Z_]+):\s*(.*)$/.exec(line)
      if (m) {
        currentKey = m[1]
        if (currentKey === 'DERIVED') {
          const val = m[2].trim()
          if (val && val !== '—') derived.push(val)
          continue
        }
        fields[currentKey] = m[2].trim()
        continue
      }
      if (currentKey === 'DERIVED' && line.trim().startsWith('-')) derived.push(line.trim().slice(1).trim())
      else if (currentKey === 'BRIEF' && line.trim()) fields.BRIEF = `${fields.BRIEF || ''}${fields.BRIEF ? '\n' : ''}${line.trim()}`
      else if (currentKey === 'VERIFY' && line.trim()) fields.VERIFY = `${fields.VERIFY || ''}${fields.VERIFY ? ' → ' : ''}${line.trim()}`
    }
    return { block, fields, derived }
  }
  const parsed = blocks.map(parseBlock)
  const picked = (expectedNonce && parsed.find(x => x.fields.NONCE === expectedNonce)) || parsed[0]
  const { block, fields, derived } = picked
  const commits = (fields.COMMITS || '').split(/[\s,]+/).filter(s => /^[0-9a-f]{7,40}$/i.test(s))
  return {
    blockCount: blocks.length,
    block,
    raw,
    nonce: fields.NONCE || '',
    result: (fields.RESULT || 'FAILED').trim().toUpperCase(),
    task: fields.TASK || '',
    start_sha: fields.START_SHA || '',
    commits,
    test_cmd: fields.TEST_CMD || '',
    test_result: fields.TEST_RESULT || '',
    test_changes: fields.TEST_CHANGES || '',
    gate: fields.GATE || '',
    acceptance: fields.ACCEPTANCE || '',
    assumptions: fields.ASSUMPTIONS || '',
    verify: fields.VERIFY || '',
    decision: fields.DECISION === '—' ? '' : (fields.DECISION || ''),
    blocker: fields.BLOCKER === '—' ? '' : (fields.BLOCKER || ''),
    derived,
    brief: fields.BRIEF || '',
    fields,
  }
}

/** 报告 DERIVED 行里的来源是不是 reviewer finding（安全例外的必要条件）。 */
export function isReviewerSource(source) {
  const text = String(source ?? '').trim()
  if (!text) return false
  if (/\breviewer\b/i.test(text)) return true
  if (/^(review|reviewer|code[- ]?review|security[- ]?(review|analyst)|安全审查)\b/i.test(text)) return true
  // 「review M1」「code-review H2」「R3」这类 finding ID。
  return /\b(?:review|code-review|security)\s*[-#:]?\s*[A-Z]?\d+/i.test(text)
}

/**
 * 解析一条 DERIVED：
 *   [P2] 标题 | 涉及文件 x/y | 来源 review M1 | 级别 安全 High | 审查原文 H1 安全高危：…
 * 级别：`安全 Critical` / `安全 High` / `High` / `Critical` / `一般`（缺省一般）。
 */
export function parseDerivedItem(line) {
  const text = String(line ?? '').replace(/^[-*]\s*/, '').trim()
  if (!text) return null
  const segs = text.split(/\s*\|\s*/)
  let head = segs.shift() || ''
  let priority = ''
  const pm = /^\[(P[0-3])\]\s*/.exec(head)
  if (pm) { priority = pm[1]; head = head.slice(pm[0].length) }
  let files = ''
  let source = ''
  let level = ''
  let quote = ''
  for (const seg of segs) {
    const m = /^(涉及文件|来源|级别|审查原文)\s*[:：]?\s*(.*)$/.exec(seg)
    if (!m) continue
    if (m[1] === '涉及文件') files = m[2].trim()
    else if (m[1] === '来源') source = m[2].trim()
    else if (m[1] === '级别') level = m[2].trim()
    else quote = m[2].trim()
  }
  if (quote === '—' || quote === '-') quote = ''
  return { priority, title: head.trim().replace(/[。；]$/, ''), files, source, level: level || '一般', quote }
}

/** 级别是否为 High / Critical（安全与一般正确性问题都算）。 */
export function isHighOrCritical(level) {
  return /\b(High|Critical)\b|高危|严重/i.test(String(level ?? ''))
}

const SECURITY_QUOTE_RE = /安全|security|注入|inject|xss|csrf|ssrf|越权|鉴权|认证|授权|auth|token|密钥|secret|加密|crypto|泄露|leak|rce|traversal|路径穿越/i

/**
 * 安全例外三条全要对上：级别是安全 High/Critical、来源是审查发现编号、
 * 带了审查原文且原文写明同一级别并属于安全类。返回 { ok, reason }。
 */
export function securityException(item) {
  const grade = String(item?.level ?? '')
  const m = /安全\s*(High|Critical)/i.exec(grade)
  if (!m) return { ok: false, reason: '' }
  if (!isReviewerSource(item.source)) return { ok: false, reason: '来源不是审查发现编号' }
  const quote = String(item.quote ?? '')
  if (!quote) return { ok: false, reason: '缺少审查原文' }
  if (!new RegExp(m[1], 'i').test(quote) && !(m[1].toLowerCase() === 'critical' ? /严重/ : /高危/).test(quote)) {
    return { ok: false, reason: `审查原文里没有「${m[1]}」定级` }
  }
  if (!SECURITY_QUOTE_RE.test(quote)) return { ok: false, reason: '审查原文看不出是安全问题' }
  return { ok: true, reason: '' }
}

/** DERIVED 里遗留未修的 High / Critical（安全与一般都算）：这类交付必须由人看过。 */
export function unfixedHighCritical(derived) {
  return (derived || [])
    .map(parseDerivedItem)
    .filter(item => item && item.title && isHighOrCritical(item.level))
}

/**
 * 录入衍生任务（默认 P3 只录不做）。
 * opts.baseline=true：基线修复任务，不受层级 / 每父数量上限约束；查重命中时返回已有条目。
 * 返回 { added, skipped, existing, notes }：existing 是查重命中的已有任务，notes 是要写进简报的说明。
 */
export function addDerivedTasks(backlog, parent, derived, config, opts = {}) {
  const added = []
  const skipped = []
  const existing = []
  const notes = []
  if (!derived?.length) return { added, skipped, existing, notes }
  const baseline = !!opts.baseline
  const parentLevel = parseDerivedLevel(parent.note)
  const level = parentLevel + 1
  if (!baseline && level > config.maxDerivedDepth) return { added, skipped: [{ reason: `衍生层级 ${level} 超过上限 ${config.maxDerivedDepth}` }], existing, notes }
  const existingCount = backlog.tasks.filter(t => (t.note || '').includes(`来源：衍生自 ${parent.id}`)).length
  let capacity = baseline ? Infinity : Math.max(0, config.maxDerivedPerParent - existingCount)
  for (const line of derived.slice(0, 8)) {
    if (capacity <= 0) { skipped.push({ line, reason: '父任务衍生数量已满' }); continue }
    const item = parseDerivedItem(line)
    if (!item || !item.title) { skipped.push({ line, reason: '无法解析' }); continue }
    const { title, files, source, level: grade } = item
    const dup = backlog.tasks.find(t => normalizeTitle(t.title) === normalizeTitle(title) && (!files || (t.note || '').includes(files.split(/[，,]/)[0].trim())))
    if (dup) {
      dup.note = `${dup.note}；重复来源：衍生自 ${parent.id}（${day()}）${source ? `，${source}` : ''}`
      skipped.push({ line, reason: `与 ${dup.id} 重复，已并入备注` })
      existing.push(dup)
      continue
    }
    // 默认 P3 只录不做。唯一例外：审查判定的安全 High/Critical（来源是审查编号且附审查原文），
    // 此时按不高于父任务的优先级入队（父任务的优先级是上限）。
    const exception = securityException(item)
    const security = exception.ok
    if (!security && exception.reason) notes.push(`「${truncateTitle(title)}」标了 ${grade}，但${exception.reason}，按 P3 只录不做`)
    let p = 'P3'
    if (security) {
      const rank = Math.max(PRIORITY_RANK[parent.priority] ?? 2, PRIORITY_RANK[item.priority] ?? PRIORITY_RANK[parent.priority] ?? 2)
      p = PRIORITIES[rank]
    }
    const id = bumpTaskId(backlog)
    const noteParts = [
      '验收：（AI 拟，可改）',
      `来源：衍生自 ${parent.id}（第 ${level} 层）`,
      `衍生层级：${level}`,
    ]
    if (files) noteParts.push(`涉及文件：${files}`)
    if (source) noteParts.push(`来源说明：${source}`)
    noteParts.push(`级别：${grade}`)
    if (item.quote) noteParts.push(`审查原文：${item.quote.slice(0, 80)}`)
    if (p === 'P3') noteParts.push('AI 衍生 P3，只录不做')
    if (security) noteParts.push(`安全衍生（${/Critical/i.test(grade) ? 'Critical' : 'High'}），排队`)
    const task = {
      id,
      title,
      module: parent.module,
      status: STATUS.TODO,
      deps: '—',
      note: noteParts.join('；'),
      priority: p,
    }
    backlog.tasks.push(task)
    added.push(task)
    capacity--
  }
  return { added, skipped, existing, notes }
}

function truncateTitle(title) {
  const t = String(title ?? '')
  return t.length > 24 ? `${t.slice(0, 24)}…` : t
}

export function removeDecision(backlog, taskId) {
  const before = backlog.decisions.length
  backlog.decisions = backlog.decisions.filter(d => d.task !== taskId)
  return before !== backlog.decisions.length
}

export function addDecision(backlog, { task, question, options, since }) {
  if (backlog.decisions.some(d => d.task === task && d.question === question)) return
  backlog.decisions.push({ task, question: question || '（未给出）', options: options || '—', since: since || day() })
}

export function addBlocker(backlog, { desc, task }) {
  const existing = backlog.blockers.find(b => b.task === task && b.desc === desc)
  if (existing) return existing.id
  const id = bumpBlockerId(backlog)
  backlog.blockers.push({ id, desc: desc || '（未描述）', task: task || '—', status: '待处理' })
  return id
}

export async function confirmTask(store, backlog, task, opts = {}) {
  const idx = backlog.tasks.findIndex(t => t.id === task.id)
  if (idx < 0) throw new Error(`找不到任务 ${task.id}`)
  backlog.tasks.splice(idx, 1)
  removeDecision(backlog, task.id)
  await store.saveBacklog(backlog)
  const progress = await store.readProgress()
  let commits = '`—`'
  const commitInfo = opts.commits?.length ? opts.commits.map(c => `\`${c.slice(0, 7)}\``).join(' · ') : ''
  if (commitInfo) commits = commitInfo
  else {
    const m = /commits ([0-9a-f]{7,40}(?: [0-9a-f]{7,40})*)/.exec(task.note || '')
    if (m) commits = m[1].split(' ').map(c => `\`${c.slice(0, 7)}\``).join(' · ')
  }
  const closeMethod = opts.closeMethod || '需求方确认'
  // 验收时落盘的审计证据（开工提交 / 定义指纹 / 测试结论 / 输出尾部）：写进归档记录后清理。
  const ev = await store.readEvidence(task.id)
  const proof = ev
    ? {
        mode: ev.mode || 'git',
        startSha: ev.start_sha || '',
        definitionHash: ev.definition_hash || '',
        testVerdict: ev.test_verdict || '',
        testTail: ev.test_tail || '',
      }
    : null
  const entry = progressEntry({
    task: task.id,
    date: day(),
    priority: task.priority,
    module: task.module,
    conclusion: { title: task.title, text: opts.conclusion || task.title },
    commits,
    gate: opts.gate || '未记录',
    leftover: opts.leftover,
    derived: opts.derived,
    closeMethod,
    evidence: opts.evidence,
    proof,
  })
  await store.writeProgress(appendProgress(progress, entry))
  await store.removeEvidence(task.id)
  const current = await store.readCurrent()
  const snap = current?.task === task.id ? current.snapshot : (/文件快照：([^；\n]+)/.exec(task.note || '') || [])[1]
  if (snap) await removeSnapshot(snap, store.snapshotsDir)
  if (current && current.task === task.id) await store.clearCurrent()
  if (!opts.silent) await store.log(`${task.id} | ${opts.event || 'CONFIRM'} | 已完成 | ${closeMethod}${opts.conclusion ? ` | ${opts.conclusion}` : ''}`)
  return entry
}

export async function rejectTask(store, backlog, task, reason) {
  task.status = STATUS.REWORK
  const kept = String(task.note || '')
    .split('；')
    .filter(part => !/^(超时预告|后续迹象)：/.test(part.trim()))
    .join('；')
  task.note = `${kept && kept !== '—' ? `${kept}；` : ''}打回（${day()}）：${reason}`
  removeDecision(backlog, task.id)
  await store.saveBacklog(backlog)
  const current = await store.readCurrent()
  const snap = current?.task === task.id ? current.snapshot : (/文件快照：([^；\n]+)/.exec(task.note || '') || [])[1]
  if (snap) await removeSnapshot(snap, store.snapshotsDir)
  if (current && current.task === task.id) await store.clearCurrent()
  await store.removeEvidence(task.id)
  await store.log(`${task.id} | REJECT | 打回 | ${reason}`)
}

/**
 * 打回一个已归档的任务：按 dev-progress 记录把行加回 backlog（状态「打回」），
 * 在归档记录末尾追加 `**重开：**`。返回重建的任务；找不到记录返回 null。
 */
export async function reopenArchivedTask(store, backlog, id, reason) {
  const progress = await store.readProgress()
  const record = parseProgressRecord(progress, id)
  if (!record) return null
  const acceptance = record.acceptance && !/^（未提供/.test(record.acceptance)
    ? record.acceptance
    : '（未提供，AI 拟，可改）'
  const task = {
    id,
    title: record.title,
    module: record.module || '—',
    status: STATUS.REWORK,
    deps: '—',
    note: `验收：${acceptance}；重开（${day()}）：原关闭方式 ${record.closeMethod || '未知'}；打回：${reason}`,
    priority: record.priority || 'P2',
  }
  backlog.tasks.push(task)
  await store.saveBacklog(backlog)
  await store.writeProgress(markProgressReopened(progress, id, day()))
  await store.log(`${id} | REJECT | 重开（原关闭方式 ${record.closeMethod || '未知'}） | ${reason}`)
  return task
}

export async function answerTask(store, backlog, taskId, answer) {
  const decision = backlog.decisions.find(d => d.task === taskId)
  removeDecision(backlog, taskId)
  const task = taskById(backlog, taskId)
  let resolvedTask = task
  if (task) {
    task.note = `${task.note && task.note !== '—' ? `${task.note}；` : ''}需求方决策（${day()}）：${answer}`
    if (task.status === STATUS.DECISION || task.status === STATUS.BLOCKED) task.status = STATUS.TODO
    await store.saveBacklog(backlog)
  }
  await store.log(`${taskId} | ANSWER | ${answer}`)
  return { task: resolvedTask, decision }
}

export { PRIORITY_RANK }
