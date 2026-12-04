/**
 * 单任务时间线（对齐 claude-task 0.3.10 的 `/task:status T-0NN`）：只读。
 * 按时间串起 run.log 事件、提到它的提交（调度员记账提交单独标出）、失败留存 ref、
 * 待决策 / 人工阻塞 / 未合并答复、归档记录与重开，以及父任务和衍生任务。
 */
import { git, readText } from './util.js'
import { parseProgressRecord } from './markdown.js'

const idNum = id => Number(String(id).replace(/^T-0*/, '')) || 0

function idRegex(id) {
  return new RegExp(`T-0*${idNum(id)}(?![0-9])`)
}

/** 归档记录正文（### 标题到下一个 ### 之前）。 */
function progressBody(progressText, id) {
  const source = String(progressText ?? '')
  const m = new RegExp(`^###\\s+${id}\\s+.+$`, 'm').exec(source)
  if (!m) return ''
  const rest = source.slice(m.index)
  const next = rest.indexOf('\n### ', 1)
  return (next > 0 ? rest.slice(0, next) : rest).trim()
}

function fmt(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

export async function buildTimeline(store, id, { backlog, archived } = {}) {
  const re = idRegex(id)
  const task = backlog.tasks.find(t => t.id === id)
  const progressText = await store.readProgress()
  const record = parseProgressRecord(progressText, id)
  if (!task && !record) return null

  const events = []
  const tailFromLog = []
  // run.log
  let log = ''
  try { log = await readText(store.runLogPath) } catch {}
  for (const line of log.split(/\r?\n/)) {
    const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \| (.*)$/.exec(line)
    if (!m || !re.test(m[2])) continue
    const at = Date.parse(m[1])
    if (!Number.isFinite(at)) continue
    const text = m[2].replace(/^T-\d+ \| /, '')
    // 测试输出的每一行各占一条 run.log（T-023）：收进尾部，不混进事件列表。
    const tail = /^EVIDENCE-TAIL \| ?(.*)$/.exec(text)
    if (tail) { tailFromLog.push(tail[1]); continue }
    events.push({ at, kind: 'log', text })
  }
  // 提交：subject 提到该 ID 的（调度员记账提交标出来）
  const repo = await git(store.root, ['rev-parse', '--is-inside-work-tree'])
  const failedRefs = []
  if (repo.ok) {
    const res = await git(store.root, ['log', '--format=%h%x09%cI%x09%s', '-E', `--grep=T-0*${idNum(id)}([^0-9]|$)`, 'HEAD'], { timeoutMs: 60000 })
    for (const line of String(res.stdout || '').split(/\r?\n/).filter(Boolean)) {
      const [sha, date, ...rest] = line.split('\t')
      const subject = rest.join('\t')
      if (!re.test(subject)) continue
      const at = Date.parse(date)
      const bookkeeping = /^docs\(task\):/.test(subject)
      events.push({ at, kind: 'commit', text: `${bookkeeping ? '记账提交' : '提交'} ${sha} ${subject}` })
    }
    const refs = await git(store.root, ['for-each-ref', '--format=%(refname) %(objectname:short)', `refs/task-failed/${id}-*`])
    for (const line of String(refs.stdout || '').split(/\r?\n/).filter(Boolean)) failedRefs.push(line)
  }
  events.sort((a, b) => a.at - b.at)

  const lines = [`## ${id} 时间线${task ? `（当前：${task.status}，${task.priority}）` : record ? '（已归档）' : ''}`, '']
  const title = task?.title || record?.title
  if (title) lines.push(`**任务**：${title}`)
  const note = task?.note || ''
  const parent = /来源：衍生自 (T-\d+)/.exec(note)?.[1] || /衍生自\s*(T-\d+)/.exec(progressBody(progressText, id))?.[1]
  if (parent) lines.push(`**父任务**：${parent}`)
  const children = backlog.tasks.filter(t => new RegExp(`来源：衍生自 ${id}(?![0-9])`).test(t.note || '')).map(t => `${t.id}（${t.status}，${t.priority}）`)
  if (children.length) lines.push(`**衍生任务**：${children.join('、')}`)
  lines.push('')

  if (events.length) {
    lines.push('**事件**（时间为 UTC，旧→新）')
    for (const e of events) lines.push(`- ${fmt(e.at)} ${e.text}`)
  } else lines.push('**事件**：run.log 与提交里都没有记录')

  // 交付审计证据（T-023）：开工提交 / 定义指纹 / 测试结论 / 输出尾部。归档后证据文件已清理，
  // 同样的字段在下面「归档记录」正文里（dev-progress.md 是最终事实来源）。
  const evidence = await store.readEvidence(id)
  if (evidence) {
    lines.push('', '**测试证据**')
    lines.push(`- 开工提交：${evidence.mode === 'file' || !evidence.start_sha ? '—（文件快照模式）' : `\`${evidence.start_sha}\``}`)
    lines.push(`- 定义指纹：${evidence.definition_hash ? `\`${evidence.definition_hash}\`` : '—'}`)
    lines.push(`- 测试结论：${evidence.test_verdict || '—'}${evidence.test_cmd ? `（\`${evidence.test_cmd}\`）` : ''}`)
  }
  const tailText = String(evidence?.test_tail || (!record ? tailFromLog.join('\n') : '') || '').trim()
  if (tailText) lines.push('', '**测试输出尾部（最后 15 行）**', '', '```', tailText, '```')

  const decisions = backlog.decisions.filter(d => d.task === id)
  if (decisions.length) {
    lines.push('', '**待决策**')
    for (const d of decisions) lines.push(`- ${d.since} ${d.question}｜选项：${d.options}`)
  }
  const blockers = backlog.blockers.filter(b => b.task === id)
  if (blockers.length) {
    lines.push('', '**人工阻塞**')
    for (const b of blockers) lines.push(`- ${b.id} ${b.desc}（${b.status}）`)
  }
  const inbox = (await store.readInbox()).filter(e => e.ref === id)
  if (inbox.length) {
    lines.push('', '**未合并的答复**')
    for (const e of inbox) lines.push(`- ${e.file}：${String(e.body || '').trim().slice(0, 80)}`)
  }
  if (failedRefs.length) {
    lines.push('', '**失败留存**')
    for (const r of failedRefs) lines.push(`- ${r}`)
  }
  if (task && note && note !== '—') {
    lines.push('', '**备注子句**')
    for (const part of note.split('；').map(p => p.trim()).filter(Boolean)) lines.push(`- ${part}`)
  }
  const body = progressBody(progressText, id)
  if (body) {
    lines.push('', '**归档记录**（dev-progress.md）', '', body)
  }
  return lines.join('\n')
}
