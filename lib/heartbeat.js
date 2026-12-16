/**
 * 心跳闸门（1.6.0）。
 *
 * 灵感来自 claude-task 的 `prompt.submit` 钩子：定时心跳 majority 是 NOOP，却每次都要把
 * 整篇调度上下文送进模型。DSH 没有 prompt.submit 钩子，但 `agent/pre-step` 是模型请求前的
 * 瀑布事件，返回 `{ kind: 'reject' }` 就能丢弃这一批输入、不产生模型请求。
 *
 * 只拦「整批都是带标记的定时消息」：
 * - 人打的心跳（composer）不拦，其它 schedule 不带标记也不拦；
 * - 同一批里混了 worker 通知 / 用户消息时不拦，避免把正经输入一起丢掉；
 * - `step > 1` 不拦，心跳排在正在跑的回合后面时不能把那个回合打断；
 * - 任务池不存在、tick-check 失败或超时都放行（fail-open，不影响原有调度）。
 *
 * NOOP 丢弃；ACT 放行；worker 正在跑且看门狗正常时放行一次 WARM，让调度员的上下文缓存
 * 保持热着（一次 `·` 的 cache read 比 worker 完成后冷启动整篇便宜）。
 */
import { isAbsolute } from 'node:path'
import { TaskStore, normalizeConfig } from './store.js'
import { TICK_NOOP, tickCheck } from './tickcheck.js'
import { appendText, readTailLines } from './util.js'

export const HEARTBEAT_MARKER = '[[dsh-task-suite:heartbeat]]'
const GATE_TIMEOUT_MS = 10000
const LOG_ACTIONS = new Set(['DROP', 'WARM', 'ACT', 'ERROR'])

/**
 * 闸门日志：只记判定结果，不记 prompt 正文。
 * `auto/heartbeat.log` 一行一条，供 `task_status` 做 24h 统计；写日志失败不影响放行/丢弃。
 */
export async function recordHeartbeat(store, decision, { nowMs = Date.now() } = {}) {
  let action = ''
  if (decision?.action === 'drop') action = 'DROP'
  else if (decision?.action === 'warm') action = 'WARM'
  else if (decision?.action === 'error') action = 'ERROR'
  else if (decision?.action === 'pass' && decision.reason === 'act') action = 'ACT'
  else if (decision?.action === 'pass' && decision.reason === 'tick-check-failed') action = 'ERROR'
  if (!LOG_ACTIONS.has(action)) return null
  const detail = String(decision.detail || decision.reason || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
  const at = new Date(nowMs).toISOString()
  await appendText(store.heartbeatLogPath, `${at} | ${action} | ${detail}\n`)
  return { at, action, detail }
}

/** 最近 `hours` 小时的心跳判定计数；最后一条附带时间与原因。 */
export async function heartbeatStats(store, { nowMs = Date.now(), hours = 24 } = {}) {
  const span = Math.max(1, Math.min(24 * 7, Number(hours) || 24))
  const since = nowMs - span * 3600000
  const counts = { drop: 0, warm: 0, act: 0, error: 0 }
  let total = 0
  let last = null
  for (const line of await readTailLines(store.heartbeatLogPath, 10000)) {
    const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \| (DROP|WARM|ACT|ERROR) \| (.*)$/.exec(line)
    if (!m) continue
    const at = Date.parse(m[1])
    if (!Number.isFinite(at) || at < since) continue
    total += 1
    counts[m[2].toLowerCase()] += 1
    last = { at: m[1], action: m[2], reason: m[3] }
  }
  return { hours: span, since: new Date(since).toISOString(), total, ...counts, last }
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}

/** 整批都是本插件的心跳消息：来源是 schedule，且每条都带标记。 */
export function isTaskHeartbeat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  return messages.every(message => message?.source?.kind === 'schedule' && messageText(message).includes(HEARTBEAT_MARKER))
}

/**
 * 从标记行读取本轮心跳的上下文：
 * `[[dsh-task-suite:heartbeat]] {"cwd":"/abs/project","owner":"sess-..."}`
 *
 * `agent/pre-step` 的 payload 没有 agent / cwd（瀑布里只有 messages、turn、step、signal），
 * 所以 cwd 必须由 `task_loop start` 生成进 prompt；没有 cwd 的旧心跳只能 fail-open。
 */
export function heartbeatContext(messages) {
  if (!Array.isArray(messages)) return null
  for (const message of messages) {
    for (const line of messageText(message).split(/\r?\n/)) {
      const at = line.indexOf(HEARTBEAT_MARKER)
      if (at < 0) continue
      const rest = line.slice(at + HEARTBEAT_MARKER.length).trim()
      if (!rest) continue
      try {
        const meta = JSON.parse(rest)
        if (!meta || typeof meta !== 'object') continue
        const cwd = typeof meta.cwd === 'string' ? meta.cwd.trim() : ''
        if (!cwd || !isAbsolute(cwd)) continue
        return { cwd, owner: typeof meta.owner === 'string' ? meta.owner.trim() : '' }
      } catch {}
    }
  }
  return null
}

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('heartbeat gate timeout')), ms)
      if (typeof timer.unref === 'function') timer.unref()
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * 已判定时，把原始心跳 prompt 换成模型真正需要看的结论。
 * 这样模型不必为了 WARM / ACT 再跑一遍 tick-check；DROP 仍然不进模型。
 */
function heartbeatVerdictText(decision) {
  if (decision?.action === 'warm') {
    return '心跳：NOOP（WARM 保温）。本轮不要调用工具，只回一个点 ·'
  }
  if (decision?.action === 'pass' && decision.reason === 'act') {
    return `心跳判定：${decision.detail || 'ACT'}\n加载 skill \`task-loop\` 继续；本轮不要重跑 tick-check。`
  }
  return ''
}

function rewriteHeartbeatMessages(messages, text) {
  let replaced = false
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind === 'schedule' && messageText(message).includes(HEARTBEAT_MARKER)) {
      if (replaced) continue
      replaced = true
      out.push({ ...message, content: [{ type: 'text', text }] })
    } else out.push(message)
  }
  return replaced ? out : messages
}

/**
 * 纯判定：`drop` / `warm` / `pass`。
 * `store` 必填；`config` 用插件配置；`nowMs` 可注入，测试不必等真实时间。
 */
export async function heartbeatDecision({ store, config = {}, messages, step = 1, nowMs = Date.now() }) {
  const cfg = normalizeConfig(config)
  if (cfg.heartbeatGate === false) return { action: 'pass', reason: 'disabled' }
  if (!isTaskHeartbeat(messages)) return { action: 'pass', reason: 'not-task-heartbeat' }
  // 心跳排在当前回合后面：这一批是同一回合的下一步，不能 reject 掉整个回合。
  if (Number(step) > 1) return { action: 'pass', reason: 'in-turn' }
  if (!(await store.initialized())) return { action: 'pass', reason: 'no-task-pool' }

  let tick
  try {
    tick = await withTimeout(tickCheck({ store, config: cfg, nowMs }), GATE_TIMEOUT_MS)
  } catch (error) {
    // 判定失败不改变原有行为：让心跳照常进模型，由 skill 自己处理。
    return { action: 'pass', reason: 'tick-check-failed', detail: String(error?.message ?? error) }
  }
  if (tick.action !== TICK_NOOP) return { action: 'pass', reason: 'act', detail: tick.text }

  // worker 正在跑且 tick-check 没报看门狗：开工后的保温窗口内放行一次，刷新缓存。
  const warmMin = Number(cfg.heartbeatWarmMin)
  if (warmMin > 0) {
    const current = await store.readCurrent()
    const started = Number(current?.started)
    if (current?.phase === 'running' && Number.isFinite(started) && nowMs - started < warmMin * 60000) {
      return { action: 'warm', reason: 'worker', detail: 'worker' }
    }
  }
  return { action: 'drop', reason: tick.text, detail: tick.text }
}

/**
 * 在插件上下文注册闸门。只有带标记的定时心跳会被判定；其它输入原样交给下一个监听器。
 */
export function registerHeartbeatGate(ctx, config = {}) {
  if (typeof ctx?.on !== 'function') return
  const cfg = normalizeConfig(config)
  if (cfg.heartbeatGate === false) return
  const register = () => ctx.on('agent/pre-step', async (payload, next) => {
    let store
    let base
    try {
      const messages = payload?.messages
      if (!isTaskHeartbeat(messages) || Number(payload?.step) > 1) return next()
      const context = heartbeatContext(messages)
      if (!context) return next()
      const nowMs = Date.now()
      store = new TaskStore(context.cwd, cfg)
      if (!(await store.initialized())) return next()
      // 其它调度员会话的旧日程：不替它判定，避免 cwd / owner 对不上时误丢。
      const session = await store.readSession()
      if (context.owner && session?.active !== false && session?.owner_session && context.owner !== session.owner_session) return next()
      const decision = await heartbeatDecision({ store, config: cfg, messages, step: payload?.step, nowMs })
      try { await recordHeartbeat(store, decision, { nowMs }) } catch {}
      if (decision.action === 'drop') return { kind: 'reject' }
      const verdict = heartbeatVerdictText(decision)
      if (!verdict) return next()
      // 先跑默认的上下文装配，再只替换心跳消息，保留本轮 context。
      base = await next()
      if (base?.kind !== 'enter') return base
      return { ...base, messages: rewriteHeartbeatMessages(base.messages, verdict) }
    } catch (error) {
      // fail-open：插件自身的异常不能吞掉用户/调度输入。
      try { if (store) await recordHeartbeat(store, { action: 'error', reason: 'gate-exception', detail: String(error?.message ?? error) }) } catch {}
    }
    return base ?? next()
  })
  if (typeof ctx.effect === 'function') ctx.effect(register, 'dsh-task-suite: heartbeat gate')
  else register()
}
