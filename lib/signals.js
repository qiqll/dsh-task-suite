/**
 * 待验证任务的「后续使用迹象」（对齐 claude-task 0.3.12 的 verify_signals.sh）：只读，纯 git + 文本匹配。
 * 只决定先看哪条，不决定关不关。
 *
 * - COMMITS    本任务的交付提交：subject 里第一个任务 ID 是它（不含 docs(task): / Revert）
 * - VISIBLE    改动是否用户可见（UI / CLI / 对外接口 / 文档路径；查不到提交 = unknown）
 * - LATER      之后改过本任务「非热点」文件、且现已归档或待验证的其他任务
 * - DOWNSTREAM 依赖它 / 衍生自它、且现已归档或待验证的任务（只认编号更大的）
 * - TIER       1 = 无迹象且用户可见或查不到提交（最该先看）· 2 = 无迹象 · 3 = 有迹象（✓）
 *
 * 热点文件（被 ≥ hot 个不同任务改过，默认 4）和测试 / 版本 / changelog / lock 文件不参与 LATER。
 */
import { git } from './util.js'
import { STATUS } from './markdown.js'

const BORING_RE = /(^|\/)(\.claude\/|\.dsh\/|tests?\/|__tests__\/)|_test\.|\.test\.|\.spec\.|(^|\/)test_[^/]*$|conftest\.py$|(^|\/)(CHANGELOG|CHANGES|HISTORY)[^/]*$|(^|\/)(package|plugin|marketplace)\.json$|(^|\/)(pyproject\.toml|VERSION)$|\.lock$|-lock\.(json|yaml)$/
const VISIBLE_RE = /(^|\/)(frontend|web|ui|app|pages|components|views|templates|static|public|cli|bin|cmd|api|routes|handlers|controllers|docs?|locale)\/|\.(tsx|jsx|vue|svelte|html|css|scss)$|(^|\/)README/i
const SKIP_SUBJECT_RE = /^(docs\(task\):|Revert)/

const idNum = id => Number(String(id).replace(/^T-0*/, '')) || 0
const idOf = n => `T-${String(n).padStart(3, '0')}`

/** subject 里第一个任务 ID 的编号（docs(task): / Revert 提交返回 0）。 */
export function subjectTaskNum(subject) {
  const text = String(subject ?? '')
  if (SKIP_SUBJECT_RE.test(text)) return 0
  const m = /T-(\d+)/.exec(text)
  return m ? Number(m[1]) : 0
}

async function gitLines(root, args) {
  const res = await git(root, ['-c', 'core.quotePath=false', ...args], { timeoutMs: 60000 })
  return res.ok ? String(res.stdout || '').split(/\r?\n/).filter(Boolean) : []
}

/** dev-progress.md 里「依赖 … ID」「衍生自 ID」的记录 ID（不看「遗留」行——那是父任务指向子任务）。 */
function progressDownstream(progressText, selfNum) {
  const out = new Set()
  let cur = ''
  const bound = `T-0*${selfNum}(?![0-9])`
  const depRe = new RegExp(`依赖[^。；;]*${bound}`)
  const derivedRe = new RegExp(`衍生自\\s*${bound}`)
  for (const line of String(progressText ?? '').split(/\r?\n/)) {
    if (/^###/.test(line)) { cur = (/T-\d+/.exec(line) || [''])[0]; continue }
    if (/^#/.test(line)) { cur = ''; continue }
    if (!cur || /遗留/.test(line)) continue
    if (depRe.test(line) || derivedRe.test(line)) out.add(cur)
  }
  return out
}

/**
 * 预先取一次全量提交（sha → 任务编号），多个任务共享，避免每条任务都扫一遍 git log。
 * ctx: { backlog, archived: Set, progressText, hot, commitIndex }
 */
export async function buildSignalContext(store, { backlog, archived, progressText, hot = 4 } = {}) {
  const repo = await git(store.root, ['rev-parse', '--is-inside-work-tree'])
  const commits = []
  if (repo.ok) {
    for (const line of await gitLines(store.root, ['log', '--format=%H%x09%s', 'HEAD'])) {
      const [sha, ...rest] = line.split('\t')
      commits.push({ sha, num: subjectTaskNum(rest.join('\t')) })
    }
  }
  return {
    root: store.root,
    git: repo.ok,
    backlog,
    archived: archived || new Set(),
    progressText: progressText ?? '',
    hot,
    commits,
    fileTouchers: new Map(),
  }
}

function settled(ctx, id) {
  if (ctx.archived.has(id)) return true
  const task = ctx.backlog.tasks.find(t => t.id === id)
  return !!task && task.status === STATUS.VERIFY
}

/** 某文件被哪些任务改过（编号集合），按 HEAD 历史；缓存在 ctx 里。 */
async function touchersOf(ctx, file) {
  if (ctx.fileTouchers.has(file)) return ctx.fileTouchers.get(file)
  const rows = []
  for (const line of await gitLines(ctx.root, ['log', '--format=%H%x09%s', 'HEAD', '--', file])) {
    const [sha, ...rest] = line.split('\t')
    rows.push({ sha, num: subjectTaskNum(rest.join('\t')) })
  }
  ctx.fileTouchers.set(file, rows)
  return rows
}

export async function verifySignals(ctx, taskId) {
  const selfNum = idNum(taskId)
  const result = { task: taskId, commits: [], visible: 'unknown', later: [], downstream: [], tier: 1 }
  if (ctx.git) {
    const shas = ctx.commits.filter(c => c.num === selfNum).map(c => c.sha)
    result.commits = shas.map(s => s.slice(0, 7))
    if (shas.length) {
      const files = new Set()
      for (const sha of shas) for (const f of await gitLines(ctx.root, ['show', '--name-only', '--format=', sha])) files.add(f)
      if (files.size) result.visible = [...files].some(f => VISIBLE_RE.test(f)) ? 'yes' : 'no'
      const newestIdx = ctx.commits.findIndex(c => c.sha === shas[0])
      const after = new Set(ctx.commits.slice(0, Math.max(0, newestIdx)).map(c => c.sha))
      const later = new Set()
      for (const file of files) {
        if (BORING_RE.test(file)) continue
        const rows = await touchersOf(ctx, file)
        const distinct = new Set(rows.map(r => r.num).filter(Boolean))
        if (distinct.size >= ctx.hot) continue
        for (const row of rows) {
          if (!after.has(row.sha) || !row.num || row.num === selfNum) continue
          const id = idOf(row.num)
          if (settled(ctx, id)) later.add(id)
        }
      }
      result.later = [...later].sort()
    }
  }
  const bound = new RegExp(`T-0*${selfNum}(?![0-9])`)
  const derivedRe = new RegExp(`衍生自\\s*T-0*${selfNum}(?![0-9])`)
  const cands = new Set()
  for (const t of ctx.backlog.tasks) {
    if (bound.test(String(t.deps || '')) || derivedRe.test(String(t.note || ''))) cands.add(t.id)
  }
  for (const id of progressDownstream(ctx.progressText, selfNum)) cands.add(id)
  result.downstream = [...cands].filter(id => idNum(id) > selfNum && settled(ctx, id)).sort()
  if (result.later.length || result.downstream.length) result.tier = 3
  else result.tier = result.visible === 'no' ? 2 : 1
  return result
}

/** 写进备注的「后续迹象」子句（用「、」分隔，不用 ` · ` / `；`）。 */
export function signalClause(sig) {
  if (sig.tier === 3) {
    const parts = []
    if (sig.later.length) parts.push(`${sig.later.join(' ')} 后来改过同批文件`)
    if (sig.downstream.length) parts.push(`${sig.downstream.join(' ')} 依赖它已交付`)
    return `✓ ${parts.join('、')}`
  }
  if (sig.tier === 2) return '无'
  return sig.visible === 'unknown' ? '无，查不到交付提交，建议先看' : '无，用户可见改动，建议先看'
}

/** 已有子句 → 档位（面板 / 状态排序用；没算过返回 null）。 */
export function tierOfClause(text) {
  const t = String(text ?? '').trim()
  if (!t) return null
  if (t.startsWith('✓')) return 3
  if (/建议先看/.test(t)) return 1
  return 2
}
