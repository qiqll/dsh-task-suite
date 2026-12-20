import { mkdtemp, rm, symlink, access, readFile, copyFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute, relative, resolve, basename, dirname } from 'node:path'
import { runProcess, git, gitText, mapLimit, TEST_PATH_RE, CFG_PATH_RE, tailLines, truncate } from './util.js'
import { diffAgainstSnapshot, makeBaselineCopy } from './filesnapshot.js'

const BANNED = [' -k', '--deselect', '--ignore', '--lf', '--last-failed', '--co', '--collect-only', '-p no:', '--exitfirst=0', '--testNamePattern', ' -t ', '--passWithNoTests', 'exit ', ' true', 'echo ']

export function parseTestCommand(cmd) {
  const raw = String(cmd ?? '').trim()
  if (!raw) return { ok: false, reason: 'TEST_CMD 为空' }
  const m = /^cd\s+('[^']*'|"[^"]*"|[^\s;|&]+)\s*&&\s*(.*)$/.exec(raw)
  const cddir = m ? m[1].replace(/^(['"])(.*)\1$/, '$2') : '.'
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
  if (!scopes.length) scopes = [relative(root, resolve(root, cddir)) || '.']
  const files = changed ?? (await changedPaths(root, startSha)).filter(Boolean)
  const uncovered = []
  for (const file of files) {
    if (!TEST_PATH_RE.test(file)) continue
    if (cddir !== '.' && !file.startsWith(`${cddir.replace(/^\.\//, '')}/`)) continue
    const ok = scopes.some(scope => scope === '.' || file === scope || file.startsWith(`${scope}/`))
    if (!ok) uncovered.push(file)
  }
  return uncovered
}

const FAIL_SUMMARY_RE = /^failing tests:?$/i

function looksLikeTestPath(s) {
  return /[/\\]/.test(s) || /\.(m?[jt]sx?|cjs|py|rb|go|rs|java|php)$/.test(s)
}

/**
 * 解析失败用例。支持：
 * - pytest：`FAILED tests/test_x.py::test_y - msg`、`ERROR tests/test_x.py`（收集错误）
 * - vitest/jest：`FAIL tests/x.test.js > suite > case`、`FAIL tests/x.test.js` 段头 + 后续裸用例名
 * - node --test：`✖ 用例名`，上下文取自 `test at tests/x.test.mjs:3:1`
 *   （列号可有可无：有的 runner 只打 `test at tests/x.test.mjs:12`，同样要拿到文件名）
 * - go：`--- FAIL: TestX` / `FAIL\tpkg`
 * file 保留 runner 原样（可能相对 cddir、相对仓库根或绝对路径），由调用方归一后再比对。
 */
export function parseFailures(output) {
  const entries = []
  const envErrors = []
  let context = null
  const push = (file, name, raw) => entries.push({ file: file || null, name: String(name ?? '').trim(), raw: String(raw ?? '').trim() })
  for (const rawLine of String(output ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line.trim()) continue
    // 行号必给、列号可选；路径用非贪婪，`a.test.mjs:12:5` 不会被吃成 `a.test.mjs:12`。
    let m = /^\s*test at (.+?):\d+(?::\d+)?\s*$/.exec(line)
    if (m) { context = m[1].trim(); continue }
    m = /^(FAILED|ERROR)\s+(.+)$/.exec(line)
    if (m) {
      const rest = m[2].trim()
      // pytest 的 setup / collection ERROR 一律算环境错误：不是「测试抓住了修复」。
      if (m[1] === 'ERROR') { envErrors.push(stripPytestMsg(rest)); continue }
      const sep = rest.indexOf('::')
      if (sep > 0) { push(rest.slice(0, sep), stripPytestMsg(rest.slice(sep + 2)), rest); continue }
      const cleaned = stripPytestMsg(rest)
      if (looksLikeTestPath(cleaned) && !/\s/.test(cleaned)) { context = cleaned; push(cleaned, '', cleaned); continue }
      push(null, cleaned, cleaned)
      continue
    }
    m = /^\s*--- FAIL: (\S+)/.exec(line)
    if (m) { push(null, m[1], m[1]); continue }
    m = /^\s*(×|✗|✖|FAIL)\s+(.+)$/.exec(line)
    if (m) {
      const rest = m[2].replace(/\s+\([0-9.]+m?s\)$/, '').trim()
      if (!rest || FAIL_SUMMARY_RE.test(rest)) continue
      const gt = rest.indexOf(' > ')
      if (gt > 0) {
        const file = rest.slice(0, gt).trim()
        if (looksLikeTestPath(file)) { context = file; push(file, rest.slice(gt + 3), rest); continue }
      }
      if (looksLikeTestPath(rest) && !/\s/.test(rest)) { context = rest; push(rest, '', rest); continue }
      push(context, rest, rest)
      continue
    }
    m = /^\s*not ok \d+ - (.+)$/.exec(line)
    if (m) { push(null, stripPytestMsg(m[1]), m[1]); continue }
  }
  return { entries, envErrors }
}

/** pytest 的 `FAILED 文件::用例 - 断言摘要`：只在 ` - ` 后面确实像消息时截断，用例名里带 ` - ` 不丢。 */
function stripPytestMsg(text) {
  const s = String(text ?? '')
  const i = s.lastIndexOf(' - ')
  if (i < 0) return s.trim()
  const tail = s.slice(i + 3).trim()
  const isMsg = /^(?:E\s|assert\b|AssertionError\b|[\w.]*Error\b|Failed\b|expected\b|raise\b|unittest\.)/.test(tail)
  return (isMsg ? s.slice(0, i) : s).trim()
}

/** 失败用例 id（保留空格；断言文本里的 ` - xxx` 摘要丢掉），用于基线比对与报告展示。 */
export function failedTestIds(output) {
  const { entries } = parseFailures(output)
  return [...new Set(entries.map(e => e.raw).filter(Boolean))].sort()
}

/** 把 runner 输出的文件路径归一成仓库根相对路径：先按 cddir 解析，绝对路径直接相对化。 */
function repoPath(root, cddir, file) {
  const clean = String(file ?? '').replace(/^\.\//, '')
  if (!clean) return ''
  if (isAbsolute(clean)) return relative(root, clean).split('\\').join('/')
  const base = String(cddir ?? '.').replace(/^\.\//, '').replace(/\/+$/, '')
  if (base && base !== '.' && clean.startsWith(`${base}/`)) return clean
  return join(base === '.' ? '' : base, clean).split('\\').join('/')
}

/** 失败用例的稳定键：归属判定与「是否既有失败」都按它比。 */
function failureKey(entry, root, cddir) {
  if (!entry.file) return `bare:${entry.name}`
  return `${repoPath(root, cddir, entry.file)}::${entry.name}`
}

function failureSignature(output) {
  const lines = String(output ?? '').split(/\r?\n/).filter(l => /(Error|assert)/.test(l) && !/^\s+at /.test(l))
  const last = lines.at(-1)
  return last ? `SIG: ${last.trim()}` : ''
}

/** `cd` 目标是否仍在工作区内（只用于基线重跑：交付运行允许 cd 子目录 / 绝对路径）。 */
function insideDir(base, target) {
  const rel = relative(resolve(base), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function runIn(root, cddir, body, timeoutMs, env) {
  const cwd = resolve(root, cddir)
  if (!(await pathExists(cwd))) return { missing: true, code: -1, output: `目录不存在: ${cwd}` }
  const res = await runProcess('bash', ['-c', body], { cwd, timeoutMs, env: env ? { ...process.env, ...env } : process.env })
  const output = `${res.stdout}${res.stderr}`
  return { ...res, output, cwd }
}

/** 基线重跑：cd 目录必须留在基线工作区内，否则跑到的不是「没有这次修复」的树。 */
async function runBaseline({ wt, cddir, body, timeoutSec, env }) {
  if (!insideDir(wt, resolve(wt, cddir))) return { outside: true, output: `cd 目录越出基线工作区: ${cddir}`, code: -1 }
  return runIn(wt, cddir, body, Math.max(1, timeoutSec) * 1000, env)
}

/**
 * cd 越出基线工作区：基线重跑没法在开工提交的临时工作区里执行，机器核对不了先红后绿。
 * monorepo 里 TEST_CMD 用绝对路径 cd 很常见 —— 这是工具限制，不是 worker 能修的格式问题：
 * 判「不可验证」（UNVERIFIABLE），不计自动失败、不占「先红后绿待决策」的唯一一次机会。
 * 交付运行通过时由 accept 进「待验证」并标「不默认通过」；交付运行本身就红时转「待决策」让人判断。
 */
function unverifiable(parsed, extra = {}) {
  return {
    verdict: 'UNVERIFIABLE',
    reason: `基线重跑的 cd 目录越出工作区（${parsed.cddir}），机器无法核对先红后绿：这是工具限制，不是 TEST_CMD 的格式问题（不计自动失败、不占歧义额度）。请人工确认新增测试在开工提交上确实失败，或把 TEST_CMD 的 cd 改成仓库内的相对路径后重交`,
    failures: [],
    ...extra,
  }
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

/**
 * 改动文件（git：startSha..HEAD；文件模式：快照差异），-z 输出避免非 ASCII / 空格路径被加引号后静默丢掉。
 * 返回 [{ status, path, from? }]（重命名取新路径，from 是旧路径）。
 */
export async function changedEntries({ root, startSha, mode, snapshot, stateRel, ignore }) {
  if (mode === 'file') {
    const diff = await diffAgainstSnapshot({ root, snapshot, stateRel, ignore })
    return [
      ...diff.added.map(path => ({ status: 'A', path })),
      ...diff.modified.map(path => ({ status: 'M', path })),
      ...diff.deleted.map(path => ({ status: 'D', path })),
    ]
  }
  const res = await git(root, ['diff', '--name-status', '-M', '-z', startSha, 'HEAD'])
  if (!res.ok) return []
  const parts = String(res.stdout ?? '').split('\0')
  const out = []
  for (let i = 0; i < parts.length;) {
    const status = parts[i++]
    if (!status) continue
    const renamed = status.startsWith('R') || status.startsWith('C')
    const first = parts[i++] ?? ''
    if (renamed) { const path = parts[i++] ?? ''; if (path) out.push({ status: status[0], path, from: first }) }
    else if (first) out.push({ status: status[0], path: first })
  }
  return out
}

/**
 * 红转绿要盖进基线工作区的文件：测试文件、测试入口 / 配置（CFG_PATH_RE），
 * 以及 TEST_CMD 的入口脚本——只有解释器后面那第一支脚本（commandEntry），不认参数位置。
 * 参数位置可能是这次要修的源码，带 shebang / 可执行位也一样：盖进基线等于让基线带着修复跑，
 * 真回归会被判成「基线就绿」（假 FAIL_NOT_RED）。宁可漏盖 runner，也不能把修复盖进去。
 */
async function overlayPaths({ root, startSha, mode, snapshot, stateRel, ignore, cddir = '.', body = '', entries }) {
  const changedEntriesList = entries ?? await changedEntries({ root, startSha, mode, snapshot, stateRel, ignore })
  const changed = new Set(changedEntriesList.filter(e => e.status !== 'D').map(e => e.path))
  const tests = []
  const configs = []
  const entryPath = commandEntry(body)
  for (const path of changed) {
    if (TEST_PATH_RE.test(path)) { tests.push(path); continue }
    if (CFG_PATH_RE.test(path)) { configs.push(path); continue }
    if (entryPath && repoPath(root, cddir, entryPath) === path) configs.push(path)
  }
  const dedupe = list => [...new Set(list)]
  return { tests: dedupe(tests), configs: dedupe(configs), all: dedupe([...tests, ...configs]) }
}

/** TEST_CMD 的入口：解释器（bash/node/python…）后的第一个非选项 token；`python3 -m pytest` 返回 pytest。 */
function commandEntry(body) {
  const tokens = String(body ?? '').split(/\s+/).filter(Boolean)
  const interp = /^(?:[^\s/]*\/)?(?:bash|sh|zsh|dash|node|nodejs|python3?|ruby|perl|deno|bun|npx|npm|pnpm|yarn)$/
  let i = 0
  if (tokens[0] && interp.test(tokens[0])) {
    i = 1
    while (tokens[i]?.startsWith('-')) i++
  }
  const token = tokens[i]
  return token && !token.startsWith('-') ? token.split('::')[0] : ''
}

/** 把交付后的测试 / 入口文件盖进基线工作区：红线要在「没有这次修复」的代码上验。 */
async function overlayTestFiles({ root, wt, files }) {
  for (const rel of files) {
    const to = resolve(wt, rel)
    if (!insideDir(wt, to)) throw new Error(`overlay 路径越出基线工作区: ${rel}`)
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

// 基线工作区里跑多遍时，别让解释器把上一遍的字节码缓存带到下一遍。
const BASE_ENV = { PYTHONDONTWRITEBYTECODE: '1' }

/** 清掉 overlay 文件所在目录的解释器缓存（pyc 按 mtime+size 校验，覆盖同尺寸文件可能命中旧字节码）。 */
async function clearRunnerCaches({ wt, files }) {
  const dirs = new Set([''])
  for (const file of files) dirs.add(dirname(file))
  for (const dir of dirs) {
    await rm(join(wt, dir, '__pycache__'), { recursive: true, force: true }).catch(() => {})
  }
  await rm(join(wt, '.pytest_cache'), { recursive: true, force: true }).catch(() => {})
}

// 收集 / 导入阶段的错误：测试压根没跑起来，不能算「新测试抓住了修复」。
// 只认「行首」的收集 / 导入错误：断言文本里出现 ENOENT / SyntaxError 之类的字样不算。
const COLLECT_BREAK_RE = /^\s*(?:E\s+)?(?:\w*Error\s*:?\s*\[?)?(?:ERR_MODULE_NOT_FOUND|Cannot find module|ModuleNotFoundError|ImportError|Errors during collection|ERROR collecting|error: no tests ran|no tests ran|collected 0 items|No tests found|Failed to load url|SyntaxError)/m
// 命令行本身跑不起来（bash . / 脚本不存在）：也是「没法核对」，不是「测试没覆盖」。
const SHELL_BREAK_RE = /^\s*(?:bash|sh|zsh|\/bin\/[a-z]+):.*(?:is a directory|command not found|No such file or directory|Permission denied)/im

function attributedTo(entry, { root, cddir, tests }) {
  // 文件级条目（没有用例名）不算归因：那是「这个文件里有失败」，证明不了新用例覆盖了修复。
  if (!entry.name) return ''
  // 路径状的「裸名」多半是 runner 的文件级标题（`✖ tests/x.test.cjs`、`FAIL x [ path ]`），不算用例名。
  if (/[/\[\]]/.test(entry.name)) return ''
  if (entry.file) {
    const file = repoPath(root, cddir, entry.file)
    return tests.includes(file) ? file : ''
  }
  if (tests.length === 1) return tests[0]
  return ''
}

/**
 * 先红后绿：把交付后的测试 / 入口盖到**另一份**基线工作区上重跑（与未 overlay 的那遍完全隔离，
 * 防止上一遍留下的状态文件让新测试「凭空变红」）。
 * 判定：基线非零退出 + 至少一条失败用例归属到被 overlay 的测试文件 + 该用例不在未 overlay 的基线输出里。
 * 输出格式对不上（裸用例名且改了多个测试文件、只有文件级失败、用例数没增加等）不指控 worker，转待决策。
 */
/** 未 overlay 的基线跑出来的失败键：基线是「收集 / 导入错误」时这些红不算既有失败（测试根本没跑起来）。 */
function plainFailureKeys(output, root, cddir) {
  const parsed = parseFailures(output)
  if (parsed.envErrors.length || COLLECT_BREAK_RE.test(output)) return []
  return parsed.entries.map(e => failureKey(e, root, cddir))
}

/** 一次运行的失败用例键集合：与基线比对同一套归一化（repoPath + failureKey）。 */
function failureKeySet(output, root, cddir) {
  return new Set(parseFailures(output).entries.map(entry => failureKey(entry, root, cddir)))
}

/** 报告里展示的 raw id → 归一化失败键，用来把 fresh 列表映射回每次重跑的输出。 */
function rawKeyMap(output, root, cddir) {
  const map = new Map()
  for (const entry of parseFailures(output).entries) {
    const raw = String(entry.raw ?? '').trim()
    if (raw && !map.has(raw)) map.set(raw, failureKey(entry, root, cddir))
  }
  return map
}

/**
 * 新失败重跑归类：基线比对只跑一次时，跟任务无关的抖动会被当成新失败（开工提交上恰好通过、
 * 交付后恰好失败 → FAIL_NEW + 自动失败×N，两次转阻塞）。
 * 判出 fresh 失败后，交付命令与基线命令各重跑 flakyProbe 次（基线在**同一个** worktree 里跑，
 * 不重建；用 BASE_ENV 防止把字节码 / 缓存写进工作区），再逐用例归类：
 * - 交付侧不是每次都红，或基线侧出现过红 → FLAKY（不计自动失败，只在备注里列出用例名）；
 * - 两边都稳定（交付每次都红、基线从没红）→ 保持 FAIL_NEW。
 * 重跑超时 → FAIL_TIMEOUT；命令跑不起来 / 失败但解析不出用例 → FAIL_UNPARSED：
 * 都不拿不稳定结果去判 FLAKY，也不无限重试（次数固定为 flakyProbe）。
 */
async function probeFlakyFailures({ root, wt, cddir, body, baseBody, timeoutSec, flakyProbe, fresh, deliveryOutput }) {
  const keyOf = rawKeyMap(deliveryOutput, root, cddir)
  const keyFor = raw => keyOf.get(raw) || raw
  const keys = [...new Set(fresh.map(keyFor))]
  const flakyKeys = new Set()
  const timeoutMs = Math.max(1, timeoutSec) * 1000
  const stop = (verdict, reason, output) => ({ verdict, reason, failures: fresh, output: truncate(output), tail: tailLines(output, 15) })
  for (let i = 0; i < flakyProbe; i++) {
    const round = i + 2
    const again = await runIn(root, cddir, body, timeoutMs, BASE_ENV)
    if (again.timedOut) return stop('FAIL_TIMEOUT', `交付侧第 ${round} 次运行超时，无法确认新失败是否 flaky`, again.output)
    if (again.missing) return stop('FAIL_UNPARSED', `交付侧第 ${round} 次运行跑不起来：${again.output}`, again.output)
    const againRed = again.code === 0 ? new Set() : failureKeySet(again.output, root, cddir)
    // 非零退出却解析不出失败用例：不能把「没看到这条」当成 flaky（runner 退化 / 命令问题）。
    if (again.code !== 0 && !againRed.size) return stop('FAIL_UNPARSED', `交付侧第 ${round} 次运行失败，但输出里没有可识别的失败用例，无法判定是否 flaky`, again.output)
    for (const key of keys) if (!againRed.has(key)) flakyKeys.add(key)
    // 所有 fresh 失败都已经确定是 flaky：再跑 baseline / 下一轮不会改变 verdict，
    // 直接收敛（长测试套件上最多省掉一半重跑时间）。
    if (keys.every(key => flakyKeys.has(key))) break

    const baseAgain = await runBaseline({ wt, cddir, body: baseBody, timeoutSec, env: BASE_ENV })
    if (baseAgain.outside) return stop('FAIL_UNPARSED', baseAgain.output, baseAgain.output)
    if (baseAgain.timedOut) return stop('FAIL_TIMEOUT', `基线侧第 ${round} 次运行超时，无法确认新失败是否 flaky`, baseAgain.output)
    if (baseAgain.missing) return stop('FAIL_UNPARSED', `基线侧第 ${round} 次运行跑不起来：${baseAgain.output}`, baseAgain.output)
    const baseRed = baseAgain.code === 0 ? new Set() : failureKeySet(baseAgain.output, root, cddir)
    if (baseAgain.code !== 0 && !baseRed.size) return stop('FAIL_UNPARSED', `基线侧第 ${round} 次运行失败，但输出里没有可识别的失败用例，无法判定是否 flaky`, baseAgain.output)
    for (const key of keys) if (baseRed.has(key)) flakyKeys.add(key)
    if (keys.every(key => flakyKeys.has(key))) break
  }
  const stable = fresh.filter(raw => !flakyKeys.has(keyFor(raw)))
  const flaky = [...new Set(fresh.filter(raw => flakyKeys.has(keyFor(raw))))]
  // 全部 fresh 都是抖动：没有稳定新失败，verdict 用 FLAKY（failures 为空、用例名进 flaky）。
  if (!stable.length) return { verdict: 'FLAKY', failures: [], flaky }
  // 部分抖动：verdict 仍是 FAIL_NEW，但 failures 只留稳定那部分，flaky 单独列出。
  return { verdict: 'FAIL_NEW', failures: stable, flaky }
}

async function redGreenRun({ root, startSha, mode, snapshot, stateRel, ignore, parsed, timeoutSec, files, plainKeys }) {
  if (!files.tests.length) {
    return { verdict: 'FAIL_NOT_RED', reason: '任务标了「验收方式：红转绿」，但交付没有新增或修改任何测试文件（无法证明测试能抓住这次修复）', failures: [] }
  }
  const out = await withBaseline({ root, startSha, mode, snapshot }, async wt => {
    await overlayTestFiles({ root, wt, files: files.all })
    await clearRunnerCaches({ wt, files: files.all })
    const cmd = await baselineBody(root, wt, parsed.cddir, parsed.body)
    return runBaseline({ wt, cddir: parsed.cddir, body: cmd, timeoutSec, env: BASE_ENV })
  })
  if (out?.error) return { verdict: 'FAIL_UNPARSED', reason: out.error, failures: [] }
  if (out.outside) return unverifiable(parsed, { output: out.output, tail: tailLines(out.output, 15) })
  if (out.missing) return { verdict: 'FAIL_UNPARSED', reason: `基线工作区里没有测试目录：${parsed.cddir}`, failures: [], output: truncate(out.output) }
  if (out.timedOut) return { verdict: 'FAIL_TIMEOUT', reason: '红转绿基线重跑超时，无法确认新增测试在基线上失败', failures: [], output: truncate(out.output) }
  const output = out.output
  if (out.code === 0) {
    return { verdict: 'FAIL_NOT_RED', reason: `新增测试在基线（开工提交）上就通过了，未覆盖这次修复：${files.tests.join(', ')}`, failures: files.tests, output: truncate(output) }
  }
  const { entries, envErrors } = parseFailures(output)
  // 收集 / 导入错误即使用 runner 也顺带打印了失败行，也不算断言失败（不是测试抓住了修复）。
  if (envErrors.length || COLLECT_BREAK_RE.test(output)) {
    return { verdict: 'FAIL_UNPARSED', reason: `基线重跑在收集 / 导入阶段就失败了，测试没跑起来，无法核对先红后绿：${truncate(envErrors[0] || '', 120)}`, failures: [], output: truncate(output), tail: tailLines(output, 15) }
  }
  if (!entries.length) {
    if (SHELL_BREAK_RE.test(output)) {
      return { verdict: 'FAIL_UNPARSED', reason: '基线重跑的命令没跑起来（脚本 / 目录问题），无法核对先红后绿', failures: [], output: truncate(output), tail: tailLines(output, 15) }
    }
    return { verdict: 'RED_GREEN_AMBIGUOUS', reason: `基线重跑失败了（退出码 ${out.code}），但输出里没有可识别的用例名，机器无法判断是不是新测试变红；请人工看基线输出，或换一个会打印失败用例的 TEST_CMD`, failures: [], output: truncate(output), tail: tailLines(output, 15) }
  }
  const keys = entries.map(e => failureKey(e, root, parsed.cddir))
  // 只看「这次新增的失败」：基线本来就有的失败不该影响判定（既不该算归因，也不该触发「格式对不上」）。
  const fresh = entries.filter((entry, i) => !plainKeys.includes(keys[i]))
  if (!fresh.length) {
    return {
      verdict: 'FAIL_NOT_RED',
      reason: `基线重跑的失败都在开工提交上已存在，没有一条来自新增测试（${files.tests.join(', ')}）：${[...new Set(keys)].slice(0, 8).join(', ')}`,
      failures: [...new Set(keys)], output: truncate(output), tail: tailLines(output, 15),
    }
  }
  const attributed = fresh.filter(entry => attributedTo(entry, { root, cddir: parsed.cddir, tests: files.tests }))
  if (attributed.length) {
    return {
      verdict: 'PASS',
      redgreen: { files: files.tests, ok: true, attributed: [...new Set(attributed.map(e => failureKey(e, root, parsed.cddir)))], baselineFailures: [...new Set(keys)] },
      failures: [], output: truncate(output), tail: tailLines(output, 15),
    }
  }
  // 新失败归不到新测试：只有「格式真的对不上」才转待决策，其余按 FAIL_NOT_RED 处理。
  const unsure = []
  if (files.tests.length > 1 && fresh.some(e => !e.file && e.name)) unsure.push(`输出里只有裸用例名（${fresh.filter(e => !e.file && e.name).slice(0, 3).map(e => e.name).join('、')}），而本次改了 ${files.tests.length} 个测试文件，无法判断归属`)
  if (fresh.some(e => e.file && !e.name)) unsure.push('输出里只有文件级失败（没有到用例名），无法确定是哪个用例变红')
  if (fresh.some(e => e.file && !files.tests.includes(repoPath(root, parsed.cddir, e.file)) && files.tests.some(t => basename(t) === basename(repoPath(root, parsed.cddir, e.file))))) {
    unsure.push('输出里的测试路径与改动文件只在文件名上一致（根目录 / 别名不同），无法确认是同一批文件')
  }
  if (unsure.length) {
    return { verdict: 'RED_GREEN_AMBIGUOUS', reason: `基线失败，但机器无法把失败归到新增测试：${unsure.join('；')}`, failures: [...new Set(keys)].slice(0, 8), output: truncate(output), tail: tailLines(output, 15) }
  }
  return {
    verdict: 'FAIL_NOT_RED',
    reason: `基线的失败没有一条归属到新增测试（${files.tests.join(', ')}）：${[...new Set(keys)].slice(0, 8).join(', ')}`,
    failures: [...new Set(keys)], output: truncate(output), tail: tailLines(output, 15),
  }
}

export async function verifyTests({ root, startSha, testCmd, timeoutSec = 900, signal, mode = 'git', snapshot, stateRel, ignore = [], redGreen = false, flakyProbe = 2, changes }) {
  const parsed = parseTestCommand(testCmd)
  // 0 / 非数字 = 关闭重跑，退化为原来的单次基线比对。
  const probes = Math.max(0, Math.floor(Number(flakyProbe) || 0))
  if (!parsed.ok) return { verdict: 'REJECT_CMD', reason: parsed.reason, failures: [], preexisting: [], output: '' }
  if (mode === 'file' && (!snapshot || !(await pathExists(join(snapshot, 'manifest.json'))))) {
    return { verdict: 'REJECT_CMD', reason: '基线快照不存在，无法做非 git 验收（请重新认领任务）', failures: [], preexisting: [], output: '' }
  }
  if (mode !== 'file') {
    const valid = await git(root, ['cat-file', '-e', `${startSha}^{commit}`])
    if (!valid.ok) return { verdict: 'REJECT_CMD', reason: `start_sha 无效或不存在: ${startSha}`, failures: [], preexisting: [], output: '' }
  }
  const changedEntriesList = changes ?? await changedEntries({ root, startSha, mode, snapshot, stateRel, ignore })
  const changedFiles = changedEntriesList.filter(e => e.status !== 'D').map(e => e.path)
  const cddirExists = await pathExists(resolve(root, parsed.cddir))
  if (!cddirExists) return { verdict: 'REJECT_CMD', reason: `cd 目录不存在: ${parsed.cddir}`, failures: [], preexisting: [], output: '' }
  const uncovered = await checkCoverage({ root, cddir: parsed.cddir, body: parsed.body, startSha, changed: changedFiles })
  if (uncovered.length) return { verdict: 'REJECT_CMD', reason: `改动的测试文件不在命令范围内: ${uncovered.join(', ')}`, failures: [], preexisting: [], output: '' }

  const run = await runIn(root, parsed.cddir, parsed.body, Math.max(1, timeoutSec) * 1000)
  if (run.timedOut) return { verdict: 'FAIL_TIMEOUT', failures: [], preexisting: [], output: truncate(run.output), missing: run.missing }
  if (run.missing) return { verdict: 'FAIL_UNPARSED', reason: run.output, failures: [], preexisting: [], output: run.output }
  if (run.code === 0) {
    if (!redGreen) return { verdict: 'PASS', failures: [], preexisting: [], output: truncate(run.output), tail: tailLines(run.output, 15) }
    // 交付后全绿只是必要条件：还要证明新增测试在开工提交上确实是红的。
    // 未 overlay 的那遍与 overlay 的那遍用**两份**基线工作区，避免上一遍留下的状态文件把新测试「垫红」。
    try {
      const files = await overlayPaths({ root, startSha, mode, snapshot, stateRel, ignore, cddir: parsed.cddir, body: parsed.body, entries: changedEntriesList })
      const plain = await withBaseline({ root, startSha, mode, snapshot }, async wt => {
        const body = await baselineBody(root, wt, parsed.cddir, parsed.body)
        return runBaseline({ wt, cddir: parsed.cddir, body, timeoutSec, env: BASE_ENV })
      })
      if (plain?.error) return { verdict: 'FAIL_UNPARSED', reason: plain.error, failures: [], preexisting: [], output: truncate(run.output) }
      if (plain.outside) return { ...unverifiable(parsed, { output: truncate(run.output), tail: tailLines(run.output, 15) }), preexisting: [] }
      if (plain.timedOut) return { verdict: 'FAIL_TIMEOUT', reason: '基线超时，无法核对先红后绿', failures: [], preexisting: [] }
      const plainKeys = plainFailureKeys(plain.output, root, parsed.cddir)
      const green = await redGreenRun({ root, startSha, mode, snapshot, stateRel, ignore, parsed, timeoutSec, files, plainKeys })
      if (green.verdict !== 'PASS') return { ...green, preexisting: [] }
      return { verdict: 'PASS', failures: [], preexisting: [], output: truncate(run.output), tail: tailLines(run.output, 15), redgreen: green.redgreen }
    } catch (error) {
      return { verdict: 'FAIL_UNPARSED', reason: `先红后绿核对失败：${error?.message ?? error}`, failures: [], preexisting: [], output: '' }
    }
  }

  let failures = failedTestIds(run.output)
  const signature = failures.length ? '' : failureSignature(run.output)
  if (!failures.length && !signature) {
    return { verdict: 'FAIL_UNPARSED', reason: '测试命令失败了，但输出里没有可识别的失败用例（命令 / 目录问题或 runner 退化）', failures: [], preexisting: [], output: truncate(run.output), tail: tailLines(run.output, 15) }
  }
  if (!failures.length && signature) failures = [signature]

  // Compare against the baseline: git worktree, or a copy of the file snapshot.
  try {
    const files = redGreen ? await overlayPaths({ root, startSha, mode, snapshot, stateRel, ignore, cddir: parsed.cddir, body: parsed.body }) : { tests: [], configs: [], all: [] }
    let plainKeys = []
    const baseline = await withBaseline({ root, startSha, mode, snapshot }, async wt => {
      const baseBody = await baselineBody(root, wt, parsed.cddir, parsed.body)
      const base = await runBaseline({ wt, cddir: parsed.cddir, body: baseBody, timeoutSec, env: BASE_ENV })
      if (base.outside) return { ...unverifiable(parsed, { failures, output: truncate(run.output), tail: tailLines(run.output, 15) }), preexisting: [] }
      let baseFailures = failedTestIds(base.output)
      if (failures.some(f => f.startsWith('SIG:'))) baseFailures = [failureSignature(base.output)]
      if (base.timedOut) return { verdict: 'FAIL_TIMEOUT', reason: '基线超时，无法比对', failures, preexisting: [], output: truncate(run.output) }
      const baseKeys = new Set(plainFailureKeys(base.output, root, parsed.cddir))
      const preexisting = failures.filter(f => baseFailures.includes(f))
      const fresh = failures.filter(f => !baseFailures.includes(f))
      plainKeys = [...baseKeys]
      // 有新失败才重跑：全绿 / 全既有失败时一次都不多跑（常规验收不受影响）。
      // 只有签名（解析不到用例名）的失败没法逐用例归类，保持原来的 FAIL_NEW。
      if (fresh.length && probes > 0 && !fresh.some(f => f.startsWith('SIG:'))) {
        const probed = await probeFlakyFailures({
          root, wt, cddir: parsed.cddir, body: parsed.body, baseBody, timeoutSec, flakyProbe: probes, fresh, deliveryOutput: run.output,
        })
        // 归类到 FLAKY / 稳定 FAIL_NEW 时展示首轮交付输出；重跑超时 / 解析不出时保留重跑输出，便于人看现场。
        if (probed.verdict === 'FAIL_TIMEOUT' || probed.verdict === 'FAIL_UNPARSED') return { ...probed, preexisting }
        return { ...probed, preexisting, output: truncate(run.output), tail: tailLines(run.output, 15) }
      }
      if (fresh.length) return { verdict: 'FAIL_NEW', failures: fresh, preexisting, output: truncate(run.output), tail: tailLines(run.output, 15) }
      return { verdict: 'PASS_PREEXISTING', failures: preexisting, preexisting, output: truncate(run.output), tail: tailLines(run.output, 15) }
    })
    if (baseline?.error) return { verdict: 'FAIL_UNPARSED', reason: baseline.error, failures, preexisting: [], output: truncate(run.output) }
    if (redGreen && baseline.verdict === 'PASS_PREEXISTING') {
      const green = await redGreenRun({ root, startSha, mode, snapshot, stateRel, ignore, parsed, timeoutSec, files, plainKeys })
      if (green.verdict !== 'PASS') return { ...green, preexisting: baseline.preexisting }
      return { ...baseline, redgreen: green.redgreen }
    }
    return baseline
  } catch (error) {
    return { verdict: 'FAIL_UNPARSED', reason: `基线核对失败：${error?.message ?? error}`, failures, preexisting: [], output: truncate(run.output) }
  }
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

export async function checkTestWeakening({ root, startSha, head = 'HEAD', mode = 'git', snapshot, stateRel, ignore = [], entries, changedFiles }) {
  if (mode === 'file') return checkTestWeakeningFiles({ root, snapshot, stateRel, ignore })
  const warnings = []
  const changedEntriesList = entries ?? await changedEntries({ root, startSha, mode, snapshot, stateRel, ignore })
  const show = async ref => {
    const res = await git(root, ['show', ref], { timeoutMs: 60000 })
    return res.ok ? res.stdout : null
  }
  const pairs = []
  for (const entry of changedEntriesList) {
    const from = entry.from || (entry.status === 'A' ? '' : entry.path)
    if (entry.status === 'D') {
      if (TEST_PATH_RE.test(entry.path)) warnings.push(`删除了测试文件 ${entry.path}`)
      continue
    }
    const nowTest = TEST_PATH_RE.test(entry.path)
    const wasTest = from ? TEST_PATH_RE.test(from) : true
    if (!nowTest) {
      if (from && wasTest) warnings.push(`测试文件被移出测试路径 ${from} → ${entry.path}`)
      continue
    }
    if (from && !wasTest) warnings.push(`测试文件被移入测试路径 ${from} → ${entry.path}`)
    pairs.push([from, entry.path, entry.status])
  }
  const pairWarnings = await mapLimit(pairs, 8, async ([oldPath, newPath, status]) => {
    const oldText = status === 'A' ? '' : await show(`${startSha}:${oldPath}`)
    const newText = await show(`${head}:${newPath}`)
    if (oldText === null || newText === null) return []
    const local = []
    analyzeTestTexts(oldText, newText, newPath, local)
    return local
  })
  for (const list of pairWarnings) warnings.push(...list)
  // Test config that newly ignores or deselects cases.
  const changed = changedFiles ?? changedEntriesList.map(entry => entry.path)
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
/**
 * 派发前的高风险预判：派发时还不知道会改哪些文件，只能按任务里声明的线索判断。
 *
 * 线索来源（都不新增字段）：
 *   - 备注里的 `涉及文件：a/b, c/d`（衍生任务已经在用这个约定）；
 *   - 标题 / 验收标准里出现的路径片段（反引号包裹或带 `/` 的 token）。
 *
 * 返回 `{ files, hits }`：`files` 是认出来的路径，`hits` 是命中的规则名。
 * 这是**预判**不是判定：真正的判定仍由验收时的 `riskyPaths()` 按实际 diff 做。
 */
export function predictRisky(paths) {
  const files = []
  const hits = []
  const seen = new Set()
  for (const raw of paths || []) {
    const p = String(raw || '').trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    if (RISKY_RE.test(p)) { files.push(p); hits.push(riskyReason(p)) }
    else if (LOCK_RE.test(p)) { files.push(p); hits.push('依赖锁文件') }
    else if (MANIFEST_RE.test(p)) { files.push(p); hits.push('依赖清单（改动依赖段才算）') }
  }
  return { files, hits: [...new Set(hits)] }
}

/** 命中的规则给人看（取第一个匹配的关键词）。 */
function riskyReason(p) {
  const m = RISKY_RE.exec(p)
  return m ? `命中 ${m[0]}` : '高风险路径'
}

/** 是否形状像路径：带 `/`、有已知后缀，或本身是个目录名。 */
const PATHISH_RE = /^[\w.@-]+(?:\/[\w.@-]+)+$|^[\w.@-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|ya?ml|toml|md|py|go|rs|sh|sql|lock)$/

/**
 * 从任务里抽取「声明过的文件」：备注的 `涉及文件` 子句 + 标题 / 验收标准里像路径的 token。
 * 只做保守抽取，宁可漏也不要凭猜测把普通任务标成高风险。
 */
export function declaredPaths(task) {
  const out = []
  const note = String(task?.note || '')
  for (const m of note.matchAll(/(?:^|；)\s*涉及文件\s*[:：]\s*([^；]+)/g)) {
    for (const part of m[1].split(/[,，、\s]+/)) if (part.trim()) out.push(part.trim())
  }
  const text = `${task?.title || ''} ${note}`
  for (const m of text.matchAll(/`([^`\s]+)`/g)) if (PATHISH_RE.test(m[1])) out.push(m[1])
  for (const m of text.matchAll(/(?:^|[\s(（，,])([\w.@-]+(?:\/[\w.@-]+)+)/g)) if (PATHISH_RE.test(m[1])) out.push(m[1])
  return [...new Set(out)]
}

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

/**
 * 从验收标准里抽「被明确标出来的字面量」：反引号 `` `x` ``、双引号 "x"、单引号 'x'。
 *
 * 只认这几种显式标记，因为这才是「验收标准要求的具体值」。
 * 没有标记的验收标准（如「测试全过」）不产生任何字面量 → 这个检查完全不介入，
 * 不会给普通任务增加噪声。
 *
 * 排除：纯命令（含空格或 / 的路径）、纯数字、单字符、中文整句。
 */
export function acceptanceLiterals(acceptance) {
  const text = String(acceptance ?? '')
  const out = new Set()
  const push = v => {
    const t = String(v ?? '').trim()
    if (t.length < 3 || t.length > 120) return
    if (/^[\d.,%]+$/.test(t)) return             // 纯数字
    // 命令 / 路径：形如 `node --test x`、`npm run test:all`、`src/a.js`。
    // 注意：**不能**用「含空格就排除」来判命令 —— 错误消息字面量本身就常带空格
    // （`cannot divide by zero`），那样会把要检查的东西全过滤掉。
    if (/^(?:node|npm|pnpm|yarn|bun|bash|sh|python3?|pytest|go|cargo|make|git)\s/.test(t)) return
    if (/^[\w./-]+\.(?:js|mjs|cjs|ts|tsx|py|go|rs|json|ya?ml|md|sh)$/.test(t)) return
    if (/^[\w.-]+\/[\w./-]+$/.test(t)) return    // 目录路径
    out.add(t)
  }
  for (const m of text.matchAll(/`([^`]+)`/g)) push(m[1])
  for (const m of text.matchAll(/"([^"]+)"/g)) push(m[1])
  for (const m of text.matchAll(/'([^']+)'/g)) push(m[1])
  return [...out]
}

/**
 * 验收标准里的字面量，在交付的正文里有没有出现。
 *
 * 抓的是这类问题：验收标准写「抛 `cannot divide by zero`」，交付的代码却抛
 * "divide by zero" —— 测试可能全绿（因为测试也写错了），但需求没被忠实实现。
 *
 * 传 text（所有改动文件的新内容拼起来），返回缺失的字面量。
 */
export function missingLiterals(literals, text) {
  if (!literals.length) return []
  const body = String(text ?? '')
  return literals.filter(lit => !body.includes(lit))
}

/**
 * 原型链键查表：`TABLE[key]` 这种写法，当 key 是外部传进来的字符串时，
 * `TABLE['toString']` 会拿到 Object.prototype 上的函数而不是 undefined，
 * 于是 `if (x === undefined) continue` 拦不住，后续运算产出 NaN。
 *
 * 只在**本次改动的行**上扫，且只当「提示」用，不当判定：
 * 静态扫描无法区分 `arr[i]`（安全）和 `TABLE[userInput]`（危险），
 * 全库扫的误报率实测约 20/8586 行，不可接受；限定改动行能压到可读范围。
 *
 * 返回可疑行（行号 + 原文）。
 */
export function probedLookupLines(text) {
  const out = []
  const PROTECTED = /Object\.hasOwn|hasOwnProperty|new Map|Object\.create\(null\)|\.get\(|\?\?|Object\.prototype\.hasOwn/
  const lines = String(text ?? '').split('\n')
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('//') || line.startsWith('*')) continue
    const m = /\b([A-Za-z_$][\w$]*)\[([a-zA-Z_$][\w$]*)\]/.exec(line)
    if (!m) continue
    const [, table, key] = m
    // `items[i]` / `arr[idx]` 这类下标惯例放行：变量名是常见索引名就当数组。
    if (/^(i|j|k|n|idx|index|len|count|cursor|pos|offset)$/i.test(key)) continue
    // 看上下文：同一个表在本行或前 3 行内被 hasOwn / Map / create(null) 保护过，就不报。
    const window = lines.slice(Math.max(0, i - 3), i + 1).join('\n')
    if (new RegExp(`Object\\.hasOwn\\(\\s*${table}\\b`).test(window)) continue
    if (new RegExp(`Object\\.create\\(null\\)[\\s\\S]{0,80}${table}\\b`).test(window)) continue
    if (PROTECTED.test(line)) continue
    out.push({ line: i + 1, text: line.slice(0, 120) })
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
  // -z：非 ASCII / 带空格的路径不会被 git 加引号（引号路径过不了 TEST_PATH_RE，会被静默跳过）。
  const res = await git(root, ['diff', '--name-only', '-z', `${startSha}`, head])
  if (!res.ok) return []
  return String(res.stdout ?? '').split('\0').filter(Boolean)
}

export async function commitsInRange(root, startSha, head = 'HEAD') {
  const out = await gitText(root, ['log', '--format=%H%x09%s', `${startSha}..${head}`])
  return out.split(/\r?\n/).filter(Boolean).map(line => {
    const [sha, ...rest] = line.split('\t')
    return { sha, subject: rest.join('\t') }
  })
}

export async function dirtyPaths(root) {
  // 用原始 stdout：gitText 会 trim 整段输出，第一条状态码前的空格被吃掉后
  // slice(3) 会少一个字符（` M .gitignore` → `gitignore`），路径就错了。
  const res = await git(root, ['status', '--porcelain'])
  if (!res.ok) return []
  return String(res.stdout ?? '').split(/\r?\n/).filter(Boolean)
    .map(line => line.slice(3).trim())
    .filter(Boolean)
}

export async function diffNameOnly(root, startSha, head = 'HEAD') {
  const res = await git(root, ['diff', '--name-only', '-z', startSha, head])
  return res.ok ? String(res.stdout ?? '').split('\0').filter(Boolean) : []
}
