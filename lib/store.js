import { join, dirname } from 'node:path'
import { readFile, readdir, rename, mkdir, access, writeFile, appendFile, stat } from 'node:fs/promises'
import { exists, isDir, readText, readTailLines, writeText, appendText, listDir, move, now, epoch, month } from './util.js'
import { createTelemetry, telemetryEvent } from './telemetry.js'
import { BACKLOG_TEMPLATE, PROGRESS_TEMPLATE, parseBacklog, renderBacklog, completedIds, renderPlan, appendProgress, STATUS, BACKLOG_LIMITS, auditBacklogText, largestCell } from './markdown.js'

export class TaskError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TaskError'
    this.code = code
  }
}

export function normalizeConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {}
  return {
    stateDir: typeof c.stateDir === 'string' && c.stateDir.trim() ? c.stateDir.trim() : '.dsh/tasks',
    testTimeoutSec: Number.isFinite(Number(c.testTimeoutSec)) && Number(c.testTimeoutSec) > 0 ? Number(c.testTimeoutSec) : 900,
    // 判出新失败后，交付与基线各重跑几次来区分「真回归」和 flaky（0 = 关闭，退化为单次比对）。
    // 显式 null / 空值按「没配」处理，回落默认 2；负数 / 非数字同样回落。
    flakyProbe: c.flakyProbe != null && Number.isFinite(Number(c.flakyProbe)) && Number(c.flakyProbe) >= 0 ? Math.floor(Number(c.flakyProbe)) : 2,
    defaultMaxTasks: Number.isFinite(Number(c.defaultMaxTasks)) && Number(c.defaultMaxTasks) > 0 ? Number(c.defaultMaxTasks) : 10,
    defaultMaxHours: Number.isFinite(Number(c.defaultMaxHours)) && Number(c.defaultMaxHours) > 0 ? Number(c.defaultMaxHours) : 8,
    maxNoprog: Number.isFinite(Number(c.maxNoprog)) && Number(c.maxNoprog) > 0 ? Number(c.maxNoprog) : 3,
    maxDerivedPerParent: Number.isFinite(Number(c.maxDerivedPerParent)) && Number(c.maxDerivedPerParent) > 0 ? Number(c.maxDerivedPerParent) : 3,
    maxDerivedDepth: Number.isFinite(Number(c.maxDerivedDepth)) && Number(c.maxDerivedDepth) >= 0 ? Number(c.maxDerivedDepth) : 2,
    mode: ['auto', 'git', 'file'].includes(c.mode) ? c.mode : 'auto',
    snapshotMaxBytes: Number.isFinite(Number(c.snapshotMaxBytes)) && Number(c.snapshotMaxBytes) > 0 ? Number(c.snapshotMaxBytes) : 512 * 1024 * 1024,
    snapshotMaxFiles: Number.isFinite(Number(c.snapshotMaxFiles)) && Number(c.snapshotMaxFiles) > 0 ? Number(c.snapshotMaxFiles) : 20000,
    snapshotKeep: Number.isFinite(Number(c.snapshotKeep)) && Number(c.snapshotKeep) >= 0 ? Number(c.snapshotKeep) : 10,
    snapshotIgnore: Array.isArray(c.snapshotIgnore) ? c.snapshotIgnore.filter(x => typeof x === 'string') : [],
    // worker 停滞看门狗：默认开，只记录 / 建议；watchdogAutoStopMin>0 时给出「该自动停」的判定。
    watchdog: c.watchdog !== false,
    watchdogIdleMin: Number.isFinite(Number(c.watchdogIdleMin)) && Number(c.watchdogIdleMin) > 0 ? Number(c.watchdogIdleMin) : 30,
    watchdogSpinMin: Number.isFinite(Number(c.watchdogSpinMin)) && Number(c.watchdogSpinMin) > 0 ? Number(c.watchdogSpinMin) : 60,
    // IDLE 从「建议 nudge」升级为「建议停止」的宽限期（分钟，默认 40；非正数回落默认）。
    watchdogNudgeGraceMin: Number.isFinite(Number(c.watchdogNudgeGraceMin)) && Number(c.watchdogNudgeGraceMin) > 0 ? Number(c.watchdogNudgeGraceMin) : 40,
    // 可选自动处置（默认关，只建议）：IDLE/SPIN 满一段时间后由调度员自动停下 worker，按失败处理 ——
    // DSH 插件不能自己 interrupt subagent，所以这里只输出「该自动停」的判定与文本，由心跳会话执行。
    watchdogAutoStopMin: Number.isFinite(Number(c.watchdogAutoStopMin)) && Number(c.watchdogAutoStopMin) > 0 ? Number(c.watchdogAutoStopMin) : 0,
    // 单任务硬超时（分钟），超过即判定 stale，由调度员 interrupt 后按 FAILED 处理。默认 180；0 无效（回落默认）。
    taskStaleMinutes: Number.isFinite(Number(c.taskStaleMinutes)) && Number(c.taskStaleMinutes) > 0 ? Number(c.taskStaleMinutes) : 180,
    // 心跳闸门：带 [[dsh-task-suite:heartbeat]] 标记的定时心跳，在 agent/pre-step 先跑 tick-check；
    // NOOP 直接丢弃（不进模型），ACT 放行，worker 正常运行时放行一次保温。默认开。
    heartbeatGate: c.heartbeatGate !== false,
    // worker 在跑且看门狗正常时，开工多少分钟内允许一次 WARM 心跳进模型保温缓存；0 = 不保温。
    heartbeatWarmMin: c.heartbeatWarmMin != null && Number.isFinite(Number(c.heartbeatWarmMin)) && Number(c.heartbeatWarmMin) >= 0
      ? Math.floor(Number(c.heartbeatWarmMin))
      : 60,
    // 循环空闲多少分钟后让下一次心跳返回 ACT:stop（0 = 不自动停，默认 120，上限 1440）。
    idleStopMin: c.idleStopMin != null && Number.isFinite(Number(c.idleStopMin)) && Number(c.idleStopMin) >= 0 && Number(c.idleStopMin) <= 1440
      ? Math.floor(Number(c.idleStopMin))
      : 120,
    // 派发前工作区检查（git 模式）：默认只在 tick 返回里提醒；true 时有脏文件就挂「待决策」、不派发。
    requireCleanTree: c.requireCleanTree === true || String(c.requireCleanTree ?? '').trim().toLowerCase() === 'true',
    // 通知：默认静默；环境变量 TASK_NOTIFY / TASK_NOTIFY_CMD 可覆盖。
    notify: ['on', '1', 'true', 'yes', 'off', '0', 'false', 'no'].includes(String(c.notify ?? '').trim().toLowerCase())
      ? String(c.notify).trim().toLowerCase()
      : 'off',
    notifyCmd: typeof c.notifyCmd === 'string' ? c.notifyCmd : '',
    notifyDedupeSec: Number.isFinite(Number(c.notifyDedupeSec)) && Number(c.notifyDedupeSec) > 0 ? Number(c.notifyDedupeSec) : 600,
    notifyTimeoutMs: Number.isFinite(Number(c.notifyTimeoutMs)) && Number(c.notifyTimeoutMs) > 0 ? Number(c.notifyTimeoutMs) : 10000,
    // 匿名用量计数：默认关闭；enabled=true 且提供 endpoint（或环境变量 DSH_TASK_TELEMETRY=1 + DSH_TASK_TELEMETRY_URL）才发送。
    telemetry: {
      enabled: c.telemetry && typeof c.telemetry === 'object' ? c.telemetry.enabled === true : false,
      endpoint: c.telemetry && typeof c.telemetry === 'object' && typeof c.telemetry.endpoint === 'string' ? c.telemetry.endpoint : '',
    },
  }
}

export class TaskStore {
  constructor(root, config) {
    this.root = root
    this.config = normalizeConfig(config)
    this.dir = this.config.stateDir.startsWith('/') ? this.config.stateDir : join(root, this.config.stateDir)
    this.backlogPath = join(this.dir, 'backlog.md')
    this.planPath = join(this.dir, 'dev-plan.md')
    this.progressPath = join(this.dir, 'dev-progress.md')
    this.inboxDir = join(this.dir, 'inbox')
    this.mergedDir = join(this.dir, 'inbox', '.merged')
    this.autoDir = join(this.dir, 'auto')
    this.currentPath = join(this.autoDir, 'current.json')
    this.sessionPath = join(this.autoDir, 'session.json')
    this.runLogPath = join(this.autoDir, 'run.log')
    this.heartbeatLogPath = join(this.autoDir, 'heartbeat.log')
    this.stopPath = join(this.autoDir, 'STOP')
    this.snapshotsDir = join(this.autoDir, 'snapshots')
    this.telemetry = createTelemetry({ config: this.config.telemetry, store: this })
  }

  rel(path) {
    return path.startsWith(this.root) ? path.slice(this.root.length + 1) : path
  }

  async initialized() {
    return exists(this.backlogPath)
  }

  async ensureInitialized() {
    if (!(await this.initialized())) {
      throw new TaskError('NO_TASK_POOL', `任务池未初始化：${this.rel(this.backlogPath)} 不存在。请先调用 task_init。`)
    }
  }

  async init() {
    const created = []
    const skipped = []
    await mkdir(this.inboxDir, { recursive: true })
    await mkdir(this.autoDir, { recursive: true })
    await mkdir(this.snapshotsDir, { recursive: true })
    for (const [path, template] of [
      [this.backlogPath, BACKLOG_TEMPLATE],
      [this.progressPath, PROGRESS_TEMPLATE.replace('YYYY-MM', month())],
    ]) {
      if (await exists(path)) skipped.push(this.rel(path))
      else { await writeText(path, template); created.push(this.rel(path)) }
    }
    if (!(await exists(this.planPath))) {
      await writeText(this.planPath, renderPlan({ batches: [], current: null, todoCounts: {}, date: new Date().toISOString().slice(0, 10) }))
      created.push(this.rel(this.planPath))
    } else skipped.push(this.rel(this.planPath))

    // Runtime state is not committed by default. Only touch .gitignore when
    // the project actually has git metadata; a plain directory needs no git file.
    if (await exists(join(this.root, '.git'))) {
      const gitignore = join(this.root, '.gitignore')
      const line = `${this.config.stateDir.replace(/\/+$/, '')}/`
      try {
        const current = (await exists(gitignore)) ? await readText(gitignore) : ''
        if (!current.split(/\r?\n/).includes(line)) {
          const prefix = current && !current.endsWith('\n') ? '\n' : ''
          await writeText(gitignore, `${current}${prefix}# DSH task suite runtime state\n${line}\n`)
        }
      } catch {}
    }

    return { dir: this.rel(this.dir), created, skipped }
  }

  async readBacklog() {
    if (!(await exists(this.backlogPath))) throw new TaskError('NO_TASK_POOL', `任务池未初始化：${this.rel(this.backlogPath)} 不存在。请先调用 task_init。`)
    const text = await readText(this.backlogPath)
    const parsed = parseBacklog(text)
    parsed.text = text
    // 体积信息供 task_status / 写盘保护使用：读得动不代表还能安全写回。
    parsed.bytes = Buffer.byteLength(text, 'utf8')
    parsed.oversized = parsed.bytes > BACKLOG_LIMITS.maxBytes
    return parsed
  }

  async backlogBytes() {
    try { return (await stat(this.backlogPath)).size } catch { return 0 }
  }

  /**
   * 渲染 backlog 并做写盘前校验：单格体积、文件体积、单次增长率、写后回读一致性。
   * 任何一项不过就抛 TaskError（带任务 ID 与列名）—— 绝不静默写坏文件。
   */
  async renderBacklogForSave(backlog) {
    // 渲染前先按原始长度拦一次：100MB 级备注转义后会变成 200MB 字符串，没必要先造出来。
    const raw = largestCell(backlog, { escaped: false })
    if (raw && raw.length > BACKLOG_LIMITS.maxCellBytes) {
      throw new TaskError(
        'BACKLOG_CELL_TOO_LARGE',
        `backlog 写入被拒：${raw.id} 的「${raw.label}」原始长度 ${raw.length} 字符，写盘转义后必然超过单格上限 ${BACKLOG_LIMITS.maxCellBytes} 字符（多半是反斜杠 / 竖线被重复转义）。backlog.md 未改动；修好该备注后再保存。`,
      )
    }
    const text = renderBacklog(backlog)
    const audit = auditBacklogText({ backlog, text, previousBytes: await this.backlogBytes() })
    if (!audit.ok) throw new TaskError(audit.code, audit.message)
    return text
  }

  async saveBacklog(backlog) {
    const text = await this.renderBacklogForSave(backlog)
    await writeText(this.backlogPath, text)
    return text
  }

  async readPlan() {
    return (await exists(this.planPath)) ? await readText(this.planPath) : ''
  }

  async writePlan(text) {
    await writeText(this.planPath, text)
  }

  async readProgress() {
    return (await exists(this.progressPath)) ? await readText(this.progressPath) : ''
  }

  async writeProgress(text) {
    await writeText(this.progressPath, text)
  }

  async archivedIds() {
    return completedIds(await this.readProgress())
  }

  async readCurrent() {
    if (!(await exists(this.currentPath))) return null
    try { return JSON.parse(await readText(this.currentPath)) } catch { return null }
  }

  async writeCurrent(current) {
    await writeText(this.currentPath, `${JSON.stringify(current, null, 2)}\n`)
  }

  async clearCurrent() {
    try { await rename(this.currentPath, join(this.autoDir, `current-${epoch()}.json.done`)) } catch {}
  }

  /**
   * 交付审计证据（开工提交 / 定义指纹 / 测试结论 / 输出尾部）：验收时写、归档时读，
   * 让 dev-progress 的归档记录与 `task_show timeline=true` 都能复盘「这次到底跑了什么」。
   */
  evidencePath(taskId) {
    return join(this.autoDir, 'evidence', `${taskId}.json`)
  }

  async writeEvidence(taskId, evidence) {
    const path = this.evidencePath(taskId)
    await mkdir(dirname(path), { recursive: true })
    await writeText(path, `${JSON.stringify(evidence, null, 2)}\n`)
    return path
  }

  async readEvidence(taskId) {
    const path = this.evidencePath(taskId)
    if (!(await exists(path))) return null
    try { return JSON.parse(await readText(path)) } catch { return null }
  }

  async removeEvidence(taskId) {
    try { await deleteFile(this.evidencePath(taskId)) } catch {}
  }

  async readSession() {
    if (!(await exists(this.sessionPath))) return null
    try { return JSON.parse(await readText(this.sessionPath)) } catch { return null }
  }

  async writeSession(session) {
    await writeText(this.sessionPath, `${JSON.stringify(session, null, 2)}\n`)
  }

  async log(line) {
    await appendText(this.runLogPath, `${new Date().toISOString()} | ${line}\n`)
    try {
      const event = telemetryEvent(line)
      if (event) void this.telemetry.record(event).catch(() => {})
    } catch {}
  }

  async logTail(count = 8) {
    return readTailLines(this.runLogPath, count)
  }

  async stopRequested() {
    return exists(this.stopPath)
  }

  async requestStop(reason = 'user') {
    await writeText(this.stopPath, `${new Date().toISOString()} ${reason}\n`)
  }

  async clearStop() {
    try { await deleteFile(this.stopPath) } catch {}
  }

  async readInbox() {
    const entries = []
    for (const entry of await listDir(this.inboxDir)) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      if (!entry.name.endsWith('.md')) continue
      const path = join(this.inboxDir, entry.name)
      const text = await readText(path)
      const meta = {}
      let body = text
      if (text.startsWith('---')) {
        const end = text.indexOf('\n---', 3)
        if (end >= 0) {
          for (const line of text.slice(3, end).split(/\r?\n/)) {
            const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim())
            if (m) meta[m[1]] = m[2].trim()
          }
          body = text.slice(end + 4).replace(/^\r?\n/, '')
        }
      }
      entries.push({
        file: entry.name,
        path,
        type: meta.type || 'task',
        ref: meta.ref || undefined,
        priority: meta.priority || undefined,
        module: meta.module || undefined,
        acceptance: meta.acceptance || undefined,
        externalCheck: meta.external_check || undefined,
        title: meta.title || undefined,
        body: body.trim(),
      })
    }
    entries.sort((a, b) => a.file.localeCompare(b.file))
    return entries
  }

  async writeInbox({ type = 'task', ref, priority, module, acceptance, externalCheck, title, body }) {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
    const rand = Math.random().toString(16).slice(2, 6)
    const name = `${stamp}-${rand}-${type}.md`
    const meta = ['---', `type: ${type}`, ...(ref ? [`ref: ${ref}`] : []), ...(priority ? [`priority: ${priority}`] : []), ...(module ? [`module: ${module}`] : []), ...(acceptance ? [`acceptance: ${acceptance}`] : []), ...(externalCheck ? [`external_check: ${externalCheck}`] : []), ...(title ? [`title: ${title}`] : []), '---', ''].join('\n')
    const path = join(this.inboxDir, name)
    await writeText(path, `${meta}${body}\n`)
    return { path, file: name }
  }

  async archiveInbox(entry) {
    await mkdir(this.mergedDir, { recursive: true })
    const target = join(this.mergedDir, entry.file)
    try { await move(entry.path, target) } catch {}
  }

  async load() {
    const backlog = await this.readBacklog()
    const [progress, plan, current, session] = await Promise.all([
      this.readProgress(), this.readPlan(), this.readCurrent(), this.readSession(),
    ])
    const archived = completedIds(progress)
    const counts = { P0: 0, P1: 0, P2: 0, P3: 0, verify: 0, blocked: 0, decision: 0, doing: 0 }
    for (const t of backlog.tasks) {
      counts[t.priority] = (counts[t.priority] || 0) + 1
      if (t.status === STATUS.VERIFY) counts.verify++
      else if (t.status === STATUS.BLOCKED) counts.blocked++
      else if (t.status === STATUS.DECISION) counts.decision++
      else if (t.status === STATUS.DOING) counts.doing++
    }
    return { backlog, progress, plan, current, session, archived, counts }
  }
}

async function deleteFile(path) {
  const { unlink } = await import('node:fs/promises')
  await unlink(path)
}

export function progressEntry({ task, date, priority, module, conclusion, commits, gate, leftover, derived, closeMethod = '需求方确认', evidence, proof }) {
  const lines = [
    `### ${task} ${conclusion.title}`,
    '',
    `**完成：** ${date} · **优先级：** ${priority} · **模块：** ${module}`,
    `**结论：** ${conclusion.text}`,
    `**关闭方式：** ${closeMethod}`,
    `**Commits：** ${commits}`,
  ]
  // 审计证据（T-023）：开工提交 / 定义指纹 / 测试结论 —— 让归档记录能复现「按哪版定义、跑了什么、结论如何」。
  if (proof) {
    lines.push(`**开工提交：** ${proof.mode === 'file' || !proof.startSha ? '—（文件快照模式）' : `\`${proof.startSha}\``}`)
    lines.push(`**定义指纹：** ${proof.definitionHash ? `\`${proof.definitionHash}\`` : '—'} · **测试结论：** ${proof.testVerdict || '—'}`)
  }
  lines.push(`**门禁：** ${gate}`)
  if (proof?.testTail) {
    // 测试输出是外部内容：转义行首的 # 序列，避免它被当成 dev-progress 的 `### T-0NN` 归档标题
    // 或 `## 月份` 分节（parser 不认代码围栏），把审计记录截断 / 伪造出一条归档。
    const tail = String(proof.testTail).split(/\r?\n/).map(line => (/^#{1,6}\s/.test(line) ? `\\${line}` : line)).join('\n')
    lines.push('', '**测试输出尾部（最后 15 行）：**', '', '```', tail, '```', '')
  }
  lines.push(`**遗留：** ${leftover || '无'}`)
  if (derived) lines.push(`**衍生：** ${derived}`)
  if (evidence) lines.push(`**证据：** ${evidence}`)
  return lines.join('\n')
}

export { appendProgress }
