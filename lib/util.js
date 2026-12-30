import { spawn } from 'node:child_process'
import { mkdir, open, readFile, writeFile, readdir, rename, appendFile, rm, stat, symlink, access, utimes } from 'node:fs/promises'
import { constants as FS } from 'node:fs'
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { randomBytes } from 'node:crypto'

export const now = () => new Date().toISOString()
export const day = () => new Date().toISOString().slice(0, 10)
export const month = () => new Date().toISOString().slice(0, 7)
export const epoch = () => Date.now()
export const nonce = () => randomBytes(4).toString('hex')

export async function exists(path) {
  try { await access(path, FS.F_OK); return true } catch { return false }
}
export async function isDir(path) {
  try { return (await stat(path)).isDirectory() } catch { return false }
}

export async function readText(path) {
  return readFile(path, 'utf8')
}

/**
 * 只读文件末尾 `count` 行：从后往前按块读，读到足够行数就停。
 *
 * run.log 会随着循环不断增长，dashboard / task_status 每次只看最后 200 行。
 * 先 readFile 整文件再 slice 的代价是 O(文件大小) 的 I/O 与内存；长跑之后
 * 每次轮询都要付一遍。这里按 64KB 块反向读，通常一次系统调用就够。
 */
export async function readTailLines(path, count = 8) {
  const n = Math.max(0, Math.floor(Number(count) || 0))
  if (n === 0) return []
  let handle
  try {
    handle = await open(path, 'r')
    const { size } = await handle.stat()
    if (!size) return []
    const chunkSize = 64 * 1024
    const chunks = []
    let pos = size
    let newlines = 0
    while (pos > 0 && newlines <= n) {
      const len = Math.min(chunkSize, pos)
      pos -= len
      const buffer = Buffer.allocUnsafe(len)
      const { bytesRead } = await handle.read(buffer, 0, len, pos)
      if (!bytesRead) break
      const chunk = buffer.subarray(0, bytesRead)
      chunks.push(chunk)
      // 只数换行，不转字符串：块内可能切在 UTF-8 多字节中间。
      newlines += chunk.toString('latin1').split('\n').length - 1
    }
    const text = Buffer.concat(chunks.reverse()).toString('utf8')
    const lines = text.trim().split(/\r?\n/)
    return lines.slice(-n)
  } catch {
    return []
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** 有界并发 map：I/O 密集的重活（逐文件 hash / git show）别串行白等。 */
export async function mapLimit(items, limit, fn) {
  const list = [...items]
  const results = new Array(list.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), list.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= list.length) return
      results[index] = await fn(list[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 原子写文件：同目录临时文件 + rename。
 *
 * 直接 `writeFile` 覆盖时，进程中途崩溃会留下半截文件（backlog.md 被截断 = 任务池损坏）。
 * 这里先写同目录下的临时文件再 rename —— rename 把「换成完整新内容」做成一步，目标文件
 * 要么是旧内容、要么是新内容。临时文件必须与目标同目录（跨目录 / 跨文件系统的 rename 不保证原子），
 * 名字带 pid + 时间戳 + 随机串，并发写同一目标时不会互相覆盖；失败（writeFile 或 rename 抛错）
 * 时删掉临时文件再向上抛，原文件保持原内容。临时文件以 `.` 开头，不会被 readInbox 之类的
 * 目录扫描当成数据。
 *
 * 签名与行为保持原样：自动 `mkdir -p` 父目录、UTF-8 编码、返回 `undefined`。
 * `appendText` 不这么做（追加语义没有 rename 等价物）。
 */
export async function writeText(path, text) {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  // 截断 basename 是为了不让长文件名把临时名顶过 NAME_MAX；按码点切，避免切坏代理对。
  const label = Array.from(basename(path)).slice(0, 40).join('')
  const tmp = join(dir, `.tmp-${label}-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`)
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

export async function appendText(path, text) {
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, text, 'utf8')
}

export async function listDir(path) {
  try { return await readdir(path, { withFileTypes: true }) } catch { return [] }
}

export async function move(from, to) {
  await mkdir(dirname(to), { recursive: true })
  await rename(from, to)
}

export { rm, mkdir, symlink }

/** Split a markdown table row into trimmed cells, honouring escaped pipes. */
export function splitRow(line) {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  const cells = []
  let cur = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    // 与 cell() 对称：`\\` → `\`，`\|` → `|`；其他反斜杠原样保留（手写的 `a\b` 不受影响）。
    if (ch === '\\' && (s[i + 1] === '|' || s[i + 1] === '\\')) { cur += s[i + 1]; i++; continue }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

export function cell(value) {
  return String(value ?? '—').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '—'
}

export function isSeparatorRow(cells) {
  return cells.every(c => /^:?-{2,}:?$/.test(c.replace(/\s/g, '')))
}

export function isPlaceholderRow(cells) {
  return cells.length <= 2 && (cells[0] === '—' || cells[0] === '-' || cells[0] === '')
}

/** Run a process, capturing stdout+stderr, with a hard timeout and process-group kill. */
export function runProcess(command, args, opts = {}) {
  const {
    cwd = process.cwd(),
    timeoutMs = 120000,
    env = process.env,
    shell = false,
    maxBytes = 24 * 1024 * 1024,
  } = opts
  return new Promise(resolvePromise => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error), timedOut: false, spawnError: true })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let truncated = false
    const push = (chunk, which) => {
      const text = chunk.toString()
      if (which === 'out') {
        if (stdout.length + text.length > maxBytes) { truncated = true } else { stdout += text }
      } else {
        if (stderr.length + text.length > maxBytes) { truncated = true } else { stderr += text }
      }
    }
    child.stdout.on('data', c => push(c, 'out'))
    child.stderr.on('data', c => push(c, 'err'))
    const killTree = signal => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch { try { child.kill(signal) } catch {} }
    }
    const timer = setTimeout(() => { timedOut = true; killTree('SIGTERM'); setTimeout(() => killTree('SIGKILL'), 3000).unref?.() }, Math.max(1, timeoutMs))
    timer.unref?.()
    const done = (code, signal, error) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, stdout, stderr, timedOut, truncated, spawnError: !!error, error: error ? String(error.message ?? error) : undefined })
    }
    child.on('error', error => done(-1, null, error))
    child.on('close', (code, signal) => done(code ?? -1, signal, null))
  })
}

export async function git(cwd, args, opts = {}) {
  const res = await runProcess('git', args, { cwd, timeoutMs: 60000, ...opts })
  return { ...res, ok: res.code === 0, text: (res.stdout || '').trim() }
}

export async function gitText(cwd, args) {
  const res = await git(cwd, args)
  return res.code === 0 ? res.text : ''
}

export function relPath(root, path) {
  const rel = relative(root, resolve(root, path))
  return rel === '' ? '.' : rel
}

export function resolveInside(root, maybeRelative) {
  return isAbsolute(maybeRelative) ? maybeRelative : join(root, maybeRelative)
}

export function dedupeLines(lines) {
  return [...new Set(lines.filter(Boolean))]
}

export function truncate(text, max = 12000) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字符）` : s
}

export function tailLines(text, count = 20) {
  // 先去掉结尾空行：命令输出几乎都以 \n 结尾，否则「最后 N 行」会少取一行。
  return String(text ?? '').replace(/\s+$/, '').split(/\r?\n/).slice(-count).join('\n')
}

export function normalizeTitle(title) {
  return String(title ?? '')
    .replace(/[`*_#>\[\]()]|（[^）]*）|\([^)]*\)/g, '')
    .replace(/[，,。；;：:、\s]+/g, '')
    .toLowerCase()
}

/** 人类可读的字节数（用于 backlog 体积告警 / 拒写错误信息）。 */
export function humanBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60}m`
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

export const TEST_PATH_RE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]*$|_test\.[a-z]+$|\.(test|spec)\.[a-z]+$|(^|\/)conftest\.py$/
export const CFG_PATH_RE = /(^|\/)(pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|\.coveragerc|Makefile|package\.json|(vitest|vite|jest|playwright|karma)\.config\.[a-z]+)$/

/**
 * 跨进程互斥锁：用 `mkdir` 的原子性实现（同一个名字只会有一次创建成功）。
 * 认领是「读 → 判断没有在途任务 → 写 *」的复合操作，单次写原子不够，
 * 两个会话同时认领会都读到「无进行中」，于是都成功，后者顶掉前者的 nonce。
 *
 * 进程崩溃会把锁目录留在原地，所以超过 staleMs 视为陈旧锁直接接管（宁可偶尔重复，
 * 也不要永久卡死）。拿不到锁时按 retryMs 退避重试，总共最多等 timeoutMs。
 */
export async function withLock(dir, fn, { staleMs = 30_000, timeoutMs = 15_000, retryMs = 50 } = {}) {
  const lockPath = `${dir}.lock`
  await mkdir(dirname(lockPath), { recursive: true })
  const started = Date.now()
  for (;;) {
    try {
      await mkdir(lockPath)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      // 陈旧锁：持有者可能已经崩了（没有 finally 可跑），按 mtime 判断。
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > staleMs) { await rm(lockPath, { recursive: true, force: true }); continue }
      } catch { continue }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`等待锁超时（${lockPath}）：另一个会话正在写任务池，稍后重试。`)
      }
      await new Promise(r => setTimeout(r, retryMs))
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 尝试拿锁，拿不到立刻返回 null（不排队）。
 * 验收可能跑很久的测试，第二个调用者不该挂在队列里等，而应直接知道「另一个会话正在验收」。
 */
export async function tryLock(dir, { staleMs = 30_000, heartbeatMs = 0 } = {}) {
  const lockPath = `${dir}.lock`
  await mkdir(dirname(lockPath), { recursive: true })
  for (;;) {
    try {
      await mkdir(lockPath)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > staleMs) { await rm(lockPath, { recursive: true, force: true }); continue }
      } catch { continue }
      // 告诉调用方还剩多久算陈旧：进程崩溃留下的锁只能靠超时清理，
      // 用户需要知道「等」是有限度的，而不是永远等下去。
      const info = await stat(lockPath).catch(() => null)
      const ageMs = info ? Date.now() - info.mtimeMs : 0
      return { busy: true, ageMs, remainMs: Math.max(0, staleMs - ageMs) }
    }
  }
  // 长临界区（验收要跑测试，可能几分钟）必须定期刷新 mtime，
  // 否则别人会按「超过 staleMs 就接管」把还在跑的锁抢走，并发又回来了。
  let beat = null
  if (heartbeatMs > 0) {
    beat = setInterval(() => {
      const at = new Date()
      utimes(lockPath, at, at).catch(() => {})
    }, heartbeatMs)
    if (typeof beat.unref === 'function') beat.unref()
  }
  return async () => {
    if (beat) clearInterval(beat)
    await rm(lockPath, { recursive: true, force: true }).catch(() => {})
  }
}
