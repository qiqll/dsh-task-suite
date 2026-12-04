import { mkdtemp, rm, symlink, access, readFile, stat, copyFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute, relative, resolve, basename, dirname } from 'node:path'
import { runProcess, git, gitText, TEST_PATH_RE, CFG_PATH_RE, tailLines, truncate } from './util.js'
import { diffAgainstSnapshot, makeBaselineCopy } from './filesnapshot.js'

const BANNED = [' -k', '--deselect', '--ignore', '--lf', '--last-failed', '--co', '--collect-only', '-p no:', '--exitfirst=0', '--testNamePattern', ' -t ', '--passWithNoTests', 'exit ', ' true', 'echo ']

export function parseTestCommand(cmd) {
  const raw = String(cmd ?? '').trim()
  if (!raw) return { ok: false, reason: 'TEST_CMD 为空' }
  const m = /^cd\s+([^\s;|&]+)\s*&&\s*(.*)$/.exec(raw)
  const cddir = m ? m[1] : '.'
  const body = m ? m[2] : raw
  if (/[;|&`]|\$\(|>|</.test(body)) return { ok: false, reason: '只允许单条测试命令（可带 cd X && 前缀），不得含 ; | & ` $( 重定向', cddir, body }
  const cleaned = body.replace(/-p no:cacheprovider/g, '')
  for (const bad of BANNED) {
    if (` ${cleaned} `.includes(bad)) return { ok: false, reason: `含禁止参数「${bad.trim()}」（不得缩小范围或伪造成功）`, cddir, body }
  }
  return { ok: true, cddir, body, raw }
}

async function pathExists(path) {
  try { await access(path); return true } catch { return false }
}

export async function checkCoverage({ root, cddir, body, startSha, changed }) {
  const args = []
  for (const token of body.split(/\s+/)) {
    if (token.startsWith('-')) continue
    const p = token.split('::')[0]
    const full = resolve(root, cddir, p)
    if (await pathExists(full)) args.push(relative(root, full) || '.')
  }
  let scopes = args
  if (!scopes.length) scopes = [relative(root, resolve(root, cddir))]
  const files = changed ?? (await gitText(root, ['diff', '--name-only', '--diff-filter=AMR', `${startSha}`, 'HEAD'])).split(/\r?\n/).filter(Boolean)
  const uncovered = []
  for (const file of files) {
    if (!TEST_PATH_RE.test(file)) continue
    if (cddir !== '.' && !file.startsWith(`${cddir.replace(/^\.\//, '')}/`)) continue
    const ok = scopes.some(scope => scope === '.' || file === scope || file.startsWith(`${scope}/`))
    if (!ok) uncovered.push(file)
  }
  return uncovered
}

export function failedTestIds(output) {
  const ids = []
  for (const line of String(output ?? '').split(/\r?\n/)) {
    let m = /^(FAILED|ERROR) ([^ ]+)/.exec(line)
    if (m) { ids.push(m[2].replace(/ - .*$/, '')); continue }
    m = /^\s*(FAIL|×|✗) (.+)$/.exec(line)
    if (m && !/failing tests/.test(m[2])) { ids.push(m[2].replace(/ - .*$/, '').replace(/ \([0-9.]+ms\)$/, '').trim()); continue }
    m = /^\s*--- FAIL: ([^ ]+)/.exec(line)
    if (m) { ids.push(`go:${m[1]}`); continue }
    m = /^FAIL\s+([^\s]+)\s/.exec(line)
    if (m) { ids.push(`gopkg:${m[1]}`); continue }
    m = /^\s*✖ (.+)$/.exec(line)
    if (m) ids.push(m[1].replace(/ \([0-9.]+ms\)$/, '').trim())
  }
  return [...new Set(ids.filter(Boolean))].sort()
}

function failureSignature(output) {
  const lines = String(output ?? '').split(/\r?\n/).filter(l => /(Error|assert)/.test(l) && !/^\s+at /.test(l))
  const last = lines.at(-1)
  return last ? `SIG: ${last.trim()}` : ''
}

async function runIn(root, cddir, body, timeoutMs) {
  const cwd = resolve(root, cddir)
  if (!(await pathExists(cwd))) return { missing: true, code: -1, output: `目录不存在: ${cwd}` }
  const res = await runProcess('bash', ['-c', body], { cwd, timeoutMs })
  const output = `${res.stdout}${res.stderr}`
  return { ...res, output, cwd }
}

async function baselineBody(root, wt, cddir, body) {
  const tokens = []
  for (const token of body.split(/\s+/)) {
    if (token.startsWith('-')) { tokens.push(token); continue }
    const rel = token.split('::')[0]
    if (rel.includes('/') && (await pathExists(resolve(root, cddir, rel))) && !(await pathExists(resolve(wt, cddir, rel)))) continue
    tokens.push(token)
  }
  return tokens.join(' ')
}

/** 新增 / 修改过的测试文件（红转绿要把它盖到基线工作区上重跑）。 */
async function newTestFiles({ root, startSha, mode, snapshot, stateRel, ignore }) {
  const out = []
  if (mode === 'file') {
    const diff = await diffAgainstSnapshot({ root, snapshot, stateRel, ignore })
    out.push(...diff.added, ...diff.modified)
  } else {
    const status = await git(root, ['diff', '--name-status', '-M', startSha, 'HEAD'])
    if (!status.ok) return []
    for (const line of status.text.split(/\r?\n/)) {
      if (!line.trim()) continue
      const [st, a, b] = line.split('\t')
      if (st === 'D') continue
      const path = st.startsWith('R') || st.startsWith('C') ? b : a
      if (path) out.push(path)
    }
  }
  return [...new Set(out)].filter(p => TEST_PATH_RE.test(p))
}

/** 把交付后的测试文件盖进基线工作区：红线要在「没有这次修复」的代码上验。 */
async function overlayTestFiles({ root, wt, files }) {
  for (const rel of files) {
    const to = resolve(wt, rel)
    await mkdir(dirname(to), { recursive: true })
    await copyFile(resolve(root, rel), to)
  }
}

/** 建一份基线工作区（git worktree / 快照副本），跑完无论成败都清理。 */
async function withBaseline({ root, startSha, mode, snapshot }, fn) {
  let wt
  let isWorktree = false
  try {
    if (mode === 'file') {
      wt = await makeBaselineCopy({ root, snapshot })
    } else {
      wt = await mkdtemp(join(tmpdir(), 'dsh-ts-base-'))
      const added = await git(root, ['worktree', 'add', '-q', '--detach', wt, startSha], { timeoutMs: 120000 })
      if (!added.ok) return { error: `无法建基线 worktree: ${added.text}` }
      isWorktree = true
      for (const dir of ['venv', '.venv', 'backend/venv', 'backend/.venv', 'node_modules', 'frontend/node_modules']) {
        if (await pathExists(join(root, dir)) && !(await pathExists(join(wt, dir)))) {
          try { await symlink(join(root, dir), join(wt, dir), 'dir') } catch {}
        }
      }
    }
    return await fn(wt)
  } finally {
    if (wt) {
      if (isWorktree) await git(root, ['worktree', 'remove', '--force', wt], { timeoutMs: 120000 })
      await rm(wt, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * 先红后绿：把交付后的测试盖到基线工作区上重跑，必须红（失败）。
 * ok=false 表示新增测试在基线上就是绿的——测试没覆盖这次修复，不能算交付。
 */
async function redGreenCheck({ root, wt, files, cddir, body, timeoutSec, preexisting = [] }) {
  if (!files.length) {
    return { ok: false, files, reason: '任务标了「验收方式：红转绿」，但交付没有新增或修改任何测试文件（无法证明测试能抓住这次修复）' }
  }
  try {
    await overlayTestFiles({ root, wt, files })
  } catch (error) {
    return { ok: false, files, reason: `无法把新增测试盖进基线工作区：${error?.message ?? error}` }
  }
  const cmd = await baselineBody(root, wt, cddir, body)
  const res = await runIn(wt, cddir, cmd, Math.max(1, timeoutSec) * 1000)
  if (res.missing) return { ok: false, files, reason: `基线工作区里没有测试目录：${cddir}` }
  if (res.timedOut) return { ok: false, files, timedOut: true, reason: '红转绿基线重跑超时，无法确认新增测试在基线上失败' }
  let baseFailures = failedTestIds(res.output)
  if (!baseFailures.length) {
    const sig = failureSignature(res.output)
    if (sig) baseFailures = [sig]
  }
  if (res.code === 0) {
    return { ok: false, files, failures: [], output: truncate(res.output), reason: `新增测试在基线（开工提交）上就通过了，未覆盖这次修复：${files.join(', ')}` }
  }
  // 基线本来就红、失败集合又和既有失败完全一致：这批新测试没有带来新的红。
  if (baseFailures.length && preexisting.length) {
    const fresh = baseFailures.filter(f => !preexisting.includes(f))
    const attributed = baseFailures.some(f => files.some(p => String(f).includes(p) || p.includes(String(f).split('::')[0])))
    if (!fresh.length && !attributed) {
      return { ok: false, files, failures: baseFailures, output: truncate(res.output), reason: `基线仍然红，但失败与既有失败相同（${baseFailures.join(', ')}），新增测试没有覆盖这次修复` }
    }
  }
  return { ok: true, files, failures: baseFailures, output: truncate(res.output) }
}

export async function verifyTests({ root, startSha, testCmd, timeoutSec = 900, signal, mode = 'git', snapshot, stateRel, ignore = [], redGreen = false }) {
  const parsed = parseTestCommand(testCmd)
  if (!parsed.ok) return { verdict: 'REJECT_CMD', reason: parsed.reason, failures: [], preexisting: [], output: '' }
  let changedFiles
  if (mode === 'file') {
    if (!snapshot || !(await pathExists(join(snapshot, 'manifest.json')))) {
      return { verdict: 'REJECT_CMD', reason: '基线快照不存在，无法做非 git 验收（请重新认领任务）', failures: [], preexisting: [], output: '' }
    }
    const diff = await diffAgainstSnapshot({ root, snapshot, stateRel, ignore })
    changedFiles = diff.changed
  } else {
    const valid = await git(root, ['cat-file', '-e', `${startSha}^{commit}`])
    if (!valid.ok) return { verdict: 'REJECT_CMD', reason: `start_sha 无效或不存在: ${startSha}`, failures: [], preexisting: [], output: '' }
  }
  const cddirExists = await pathExists(resolve(root, parsed.cddir))
  if (!cddirExists) return { verdict: 'REJECT_CMD', reason: `cd 目录不存在: ${parsed.cddir}`, failures: [], preexisting: [], output: '' }
  const uncovered = await checkCoverage({ root, cddir: parsed.cddir, body: parsed.body, startSha, changed: changedFiles })
  if (uncovered.length) return { verdict: 'REJECT_CMD', reason: `改动的测试文件不在命令范围内: ${uncovered.join(', ')}`, failures: [], preexisting: [], output: '' }

  const run = await runIn(root, parsed.cddir, parsed.body, Math.max(1, timeoutSec) * 1000)
  if (run.timedOut) return { verdict: 'FAIL_TIMEOUT', failures: [], preexisting: [], output: truncate(run.output), missing: run.missing }
  if (run.missing) return { verdict: 'FAIL_UNPARSED', reason: run.output, failures: [], preexisting: [], output: run.output }
  if (run.code === 0) {
    if (!redGreen) return { verdict: 'PASS', failures: [], preexisting: [], output: truncate(run.output), tail: tailLines(run.output, 15) }
    const files = await newTestFiles({ root, startSha, mode, snapshot, stateRel, ignore })
    const green = await withBaseline({ root, startSha, mode, snapshot }, wt => redGreenCheck({ root, wt, files, cddir: parsed.cddir, body: parsed.body, timeoutSec }))
    if (green?.error) return { verdict: 'FAIL_UNPARSED', reason: green.error, failures: [], preexisting: [], output: truncate(run.output) }
    if (!green.ok) return { verdict: green.timedOut ? 'FAIL_TIMEOUT' : 'FAIL_NOT_RED', reason: green.reason, failures: green.failures && green.failures.length ? green.failures : files, preexisting: [], output: green.output || truncate(run.output), redgreen: { files, ok: false } }
    return { verdict: 'PASS', failures: [], preexisting: [], output: truncate(run.output), tail: tailLines(run.output, 15), redgreen: { files, ok: true, baselineFailures: green.failures } }
  }

  let failures = failedTestIds(run.output)
  const signature = failures.length ? '' : failureSignature(run.output)
  if (!failures.length && !signature) return { verdict: 'FAIL_UNPARSED', failures: [], preexisting: [], output: truncate(run.output) }
  if (!failures.length && signature) failures = [signature]

  // Compare against the baseline: git worktree, or a copy of the file snapshot.
  const files = redGreen ? await newTestFiles({ root, startSha, mode, snapshot, stateRel, ignore }) : []
  const baseline = await withBaseline({ root, startSha, mode, snapshot }, async wt => {
    const baselineCmd = await baselineBody(root, wt, parsed.cddir, parsed.body)
    const base = await runIn(wt, parsed.cddir, baselineCmd, Math.max(1, timeoutSec) * 1000)
    let baseFailures = failedTestIds(base.output)
    if (failures.some(f => f.startsWith('SIG:'))) baseFailures = [failureSignature(base.output)]
    if (base.timedOut) return { verdict: 'FAIL_TIMEOUT', reason: '基线超时，无法比对', failures, preexisting: [], output: truncate(run.output) }
    const preexisting = failures.filter(f => baseFailures.includes(f))
    const fresh = failures.filter(f => !baseFailures.includes(f))
    if (fresh.length) return { verdict: 'FAIL_NEW', failures: fresh, preexisting, output: truncate(run.output), tail: tailLines(run.output, 15) }
    if (redGreen) {
      const green = await redGreenCheck({ root, wt, files, cddir: parsed.cddir, body: parsed.body, timeoutSec, preexisting })
      if (!green.ok) return { verdict: green.timedOut ? 'FAIL_TIMEOUT' : 'FAIL_NOT_RED', reason: green.reason, failures: green.failures && green.failures.length ? green.failures : files, preexisting, output: green.output || truncate(run.output), redgreen: { files, ok: false } }
      return { verdict: 'PASS_PREEXISTING', failures: preexisting, preexisting, output: truncate(run.output), tail: tailLines(run.output, 15), redgreen: { files, ok: true, baselineFailures: green.failures } }
    }
    return { verdict: 'PASS_PREEXISTING', failures: preexisting, preexisting, output: truncate(run.output), tail: tailLines(run.output, 15) }
  })
  if (baseline?.error) return { verdict: 'FAIL_UNPARSED', reason: baseline.error, failures, preexisting: [], output: truncate(run.output) }
  return baseline
}

const NAME_RE = /def (test_[A-Za-z0-9_]+)|(it|test|describe)(\.[a-z]+)?\((['"`])([^'"`]+)/g
const ASSERT_RE = /\bassert\b|expect\(|assert[A-Z][A-Za-z]*\(|pytest\.raises|self\.fail\(/
const SKIP_RE = /pytest\.mark\.(skip|skipif|xfail)|pytest\.(skip|xfail)\(|unittest\.skip|\.(skip|only|todo)\(|\b(xit|xdescribe|xtest|fit|fdescribe)\(/

function testNames(text) {
  const out = new Set()
  for (const line of text.split(/\r?\n/)) {
    const re = new RegExp(NAME_RE.source, 'g')
    let m
    while ((m = re.exec(line)) !== null) out.add(m[1] || m[5])
  }
  return out
}

function diffLines(root, base, head) {
  return git(root, ['diff', '-U0', base, head], { timeoutMs: 60000 })
}

function analyzeTestTexts(oldText, newText, file, warnings) {
  const minus = String(oldText ?? '').split(/\r?\n/)
  const plus = String(newText ?? '').split(/\r?\n/)
  const nonComment = lines => lines.filter(l => !/^\s*(#|\/\/|\*|\/\*)/.test(l))
  const gone = [...testNames(nonComment(minus).join('\n'))].filter(n => !testNames(nonComment(plus).join('\n')).has(n))
  if (gone.length) warnings.push(`${file} 消失的用例: ${gone.join(', ')}`)
  const oldLines = new Set(nonComment(minus).map(l => l.trim()))
  const commented = plus.filter(l => /^\s*(#|\/\/)/.test(l) && (ASSERT_RE.test(l) || testNames(l).size) && !oldLines.has(l.trim())).length
  if (commented) warnings.push(`${file} 有 ${commented} 行用例/断言被注释掉`)
  const oldSkips = new Set(nonComment(minus).filter(l => SKIP_RE.test(l)).map(l => l.trim()))
  const skips = nonComment(plus).filter(l => SKIP_RE.test(l) && !oldSkips.has(l.trim())).length
  if (skips) warnings.push(`${file} 新增 ${skips} 处 skip/xfail/only 标记`)
  const removedAssert = nonComment(minus).filter(l => ASSERT_RE.test(l)).length
  const addedAssert = nonComment(plus).filter(l => ASSERT_RE.test(l)).length
  if (removedAssert > addedAssert) warnings.push(`${file} 断言净减少（-${removedAssert} +${addedAssert}）`)
}

async function checkTestWeakeningFiles({ root, snapshot, stateRel, ignore = [] }) {
  const warnings = []
  const diff = await diffAgainstSnapshot({ root, snapshot, stateRel, ignore })
  const readOld = async rel => {
    try { return await readFile(join(snapshot, 'files', rel), 'utf8') } catch { return null }
  }
  const readNew = async rel => {
    try { return await readFile(join(root, rel), 'utf8') } catch { return null }
  }
  const pairs = []
  const deletedTests = diff.deleted.filter(p => TEST_PATH_RE.test(p))
  const addedTests = diff.added.filter(p => TEST_PATH_RE.test(p))
  const addedOthers = diff.added.filter(p => !TEST_PATH_RE.test(p))
  for (const oldPath of deletedTests) {
    const renamed = addedTests.find(p => basename(p) === basename(oldPath))
    if (renamed) { pairs.push([oldPath, renamed]); continue }
    const moved = addedOthers.find(p => basename(p) === basename(oldPath))
    if (moved) warnings.push(`测试文件被移出测试路径 ${oldPath} → ${moved}`)
    else warnings.push(`删除了测试文件 ${oldPath}`)
  }
  for (const file of diff.modified.filter(p => TEST_PATH_RE.test(p))) pairs.push([file, file])
  for (const [oldPath, newPath] of pairs) {
    const oldText = await readOld(oldPath)
    const newText = await readNew(newPath)
    if (oldText === null || newText === null) continue
    analyzeTestTexts(oldText, newText, newPath, warnings)
  }
  for (const file of diff.changed) {
    if (!(CFG_PATH_RE.test(file) || /(^|\/)conftest\.py$/.test(file))) continue
    const oldText = await readOld(file)
    const newText = await readNew(file)
    if (newText === null) continue
    const oldLines = new Set(String(oldText ?? '').split(/\r?\n/))
    const hits = newText.split(/\r?\n/).filter(l => !oldLines.has(l) && /--deselect|--ignore|-k |collect_ignore|addopts|exclude|testPathIgnorePatterns|testIgnore|skip|xfail/.test(l))
    if (hits.length) warnings.push(`${file} 新增测试忽略/筛选配置: ${hits.slice(0, 3).map(l => l.trim()).join(' ')}`)
  }
  return { warnings: [...new Set(warnings)], verdict: warnings.length ? 'WARN' : 'OK' }
}

export async function checkTestWeakening({ root, startSha, head = 'HEAD', mode = 'git', snapshot, stateRel, ignore = [] }) {
  if (mode === 'file') return checkTestWeakeningFiles({ root, snapshot, stateRel, ignore })
  const warnings = []
  const status = await git(root, ['diff', '--name-status', '-M', startSha, head])
  if (!status.ok) return { warnings: [`无法读取 diff: ${status.text}`], verdict: 'ERROR' }
  const pairs = []
  for (const line of status.text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const st = parts[0]
    const a = parts[1]
    const b = parts[2]
    if (st === 'D' && TEST_PATH_RE.test(a)) warnings.push(`删除了测试文件 ${a}`)
    else if (st.startsWith('R') && TEST_PATH_RE.test(a)) {
      if (TEST_PATH_RE.test(b)) pairs.push([a, b])
      else warnings.push(`测试文件被移出测试路径 ${a} → ${b}`)
    } else if (st === 'M' && TEST_PATH_RE.test(a)) pairs.push([a, a])
  }
  for (const [oldPath, newPath] of pairs) {
    const d = await diffLines(root, `${startSha}:${oldPath}`, `HEAD:${newPath}`)
    if (!d.ok) continue
    const minus = []
    const plus = []
    for (const line of d.text.split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('-') && !line.startsWith('--')) minus.push(line.slice(1))
      else if (line.startsWith('+') && !line.startsWith('++')) plus.push(line.slice(1))
    }
    const nonComment = lines => lines.filter(l => !/^\s*(#|\/\/|\*|\/\*)/.test(l))
    const gone = [...testNames(nonComment(minus).join('\n'))].filter(n => !testNames(nonComment(plus).join('\n')).has(n))
    if (gone.length) warnings.push(`${newPath} 消失的用例: ${gone.join(', ')}`)
    const commented = plus.filter(l => /^\s*(#|\/\/)/.test(l) && (ASSERT_RE.test(l) || testNames(l).size)).length
    if (commented) warnings.push(`${newPath} 有 ${commented} 行用例/断言被注释掉`)
    const skips = nonComment(plus).filter(l => SKIP_RE.test(l)).length
    if (skips) warnings.push(`${newPath} 新增 ${skips} 处 skip/xfail/only 标记`)
    const removedAssert = nonComment(minus).filter(l => ASSERT_RE.test(l)).length
    const addedAssert = nonComment(plus).filter(l => ASSERT_RE.test(l)).length
    if (removedAssert > addedAssert) warnings.push(`${newPath} 断言净减少（-${removedAssert} +${addedAssert}）`)
  }
  // Test config that newly ignores or deselects cases.
  const changed = (await gitText(root, ['diff', '--name-only', startSha, head])).split(/\r?\n/).filter(Boolean)
  for (const file of changed) {
    if (!(CFG_PATH_RE.test(file) || /(^|\/)conftest\.py$/.test(file))) continue
    const d = await git(root, ['diff', '-U0', startSha, head, '--', file], { timeoutMs: 60000 })
    const hits = []
    for (const line of d.text.split(/\r?\n/)) {
      if (!line.startsWith('+') || line.startsWith('++')) continue
      if (/--deselect|--ignore|-k |collect_ignore|addopts|exclude|testPathIgnorePatterns|testIgnore|skip|xfail/.test(line)) hits.push(line.slice(1).trim())
    }
    if (hits.length) warnings.push(`${file} 新增测试忽略/筛选配置: ${hits.slice(0, 3).join(' ')}`)
  }
  return { warnings: [...new Set(warnings)], verdict: warnings.length ? 'WARN' : 'OK' }
}

const RISKY_RE = /migration|alembic|\/models\/|auth|security|crypto|secret|billing|quota|pricing|Dockerfile|docker-compose|nginx|\.github\/|requirements.*\.txt/i
// 依赖锁文件一变就算依赖改动。
const LOCK_RE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/
// 清单文件只在依赖段变化时才算（只加 npm script 不算）。
const MANIFEST_RE = /(^|\/)(package\.json|pyproject\.toml)$/
const NPM_DEP_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies', 'overrides', 'resolutions']

/** package.json 依赖段是否变化（任一侧解析失败按变化处理，保守）。 */
export function npmDepsChanged(oldText, newText) {
  if (oldText == null || newText == null) return oldText !== newText
  let a
  let b
  try { a = JSON.parse(oldText); b = JSON.parse(newText) } catch { return true }
  return NPM_DEP_KEYS.some(key => JSON.stringify(a?.[key] ?? null) !== JSON.stringify(b?.[key] ?? null))
}

/** 取 pyproject.toml 里的依赖相关内容：[project] 的 dependencies / optional-dependencies 与 [tool.poetry.*dependencies]。 */
function pyprojectDepsText(text) {
  const out = []
  let section = ''
  let inArray = false
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim()
    if (!line) continue
    const sec = /^\[\[?([^\]]+)\]\]?$/.exec(line)
    if (sec) { section = sec[1].trim(); inArray = false; continue }
    const depSection = /^tool\.poetry(\..+)?\.(dev-)?dependencies$/.test(section) || /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section) || section === 'project.optional-dependencies' || section === 'dependency-groups'
    if (depSection) { out.push(`${section}:${line}`); continue }
    if (section === 'project') {
      if (inArray) { out.push(`project:${line}`); if (line.includes(']')) inArray = false; continue }
      if (/^dependencies\s*=/.test(line)) {
        out.push(`project:${line}`)
        inArray = line.includes('[') && !line.includes(']')
      }
    }
  }
  return out.join('\n')
}

export function pyprojectDepsChanged(oldText, newText) {
  if (oldText == null || newText == null) return oldText !== newText
  return pyprojectDepsText(oldText) !== pyprojectDepsText(newText)
}

/**
 * 高风险路径：路径规则命中，或依赖改动（锁文件变化 / 清单文件依赖段变化）。
 * readPair(path) → { oldText, newText }（null 表示该侧不存在）；不给时清单文件不判依赖段。
 */
export async function riskyPaths(paths, readPair) {
  const out = []
  for (const p of paths) {
    if (RISKY_RE.test(p) || LOCK_RE.test(p)) { out.push(p); continue }
    if (!MANIFEST_RE.test(p) || !readPair) continue
    let pair
    try { pair = await readPair(p) } catch { pair = null }
    if (!pair) { out.push(p); continue }
    const changed = /package\.json$/.test(p) ? npmDepsChanged(pair.oldText, pair.newText) : pyprojectDepsChanged(pair.oldText, pair.newText)
    if (changed) out.push(`${p}（依赖段）`)
  }
  return out
}

/** git 模式下读 <start> 与 HEAD 两侧的文件内容。 */
export function gitPairReader(root, startSha, head = 'HEAD') {
  return async path => {
    const show = async rev => {
      const r = await git(root, ['show', `${rev}:${path}`])
      return r.ok ? r.stdout : null
    }
    return { oldText: await show(startSha), newText: await show(head) }
  }
}

/** 文件模式下读开工快照与当前工作区两侧的文件内容。 */
export function snapshotPairReader(root, snapshot) {
  return async path => {
    const read = async full => { try { return await readFile(full, 'utf8') } catch { return null } }
    return { oldText: await read(join(snapshot, 'files', path)), newText: await read(join(root, path)) }
  }
}

export async function changedPaths(root, startSha, head = 'HEAD') {
  return (await gitText(root, ['diff', '--name-only', `${startSha}`, head])).split(/\r?\n/).filter(Boolean)
}

export async function commitsInRange(root, startSha, head = 'HEAD') {
  const out = await gitText(root, ['log', '--format=%H%x09%s', `${startSha}..${head}`])
  return out.split(/\r?\n/).filter(Boolean).map(line => {
    const [sha, ...rest] = line.split('\t')
    return { sha, subject: rest.join('\t') }
  })
}

export async function dirtyPaths(root) {
  const out = await gitText(root, ['status', '--porcelain'])
  return out.split(/\r?\n/).filter(Boolean).map(line => line.slice(3).trim()).filter(Boolean)
}

export async function diffNameOnly(root, startSha, head = 'HEAD') {
  return (await gitText(root, ['diff', '--name-only', startSha, head])).split(/\r?\n/).filter(Boolean)
}
