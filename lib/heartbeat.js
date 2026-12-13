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
import { TaskStore, normalizeConfig } from './store.js'
import { TICK_NOOP, tickCheck } from './tickcheck.js'

export const HEARTBEAT_MARKER = '[[dsh-task-suite:heartbeat]]'
const GATE_TIMEOUT_MS = 10000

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

function agentCwd(agent) {
  return agent?.session?.header?.cwd || agent?.session?.meta?.cwd || process.cwd()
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
  } catch {
    // 判定失败不改变原有行为：让心跳照常进模型，由 skill 自己处理。
    return { action: 'pass', reason: 'tick-check-failed' }
  }
  if (tick.action !== TICK_NOOP) return { action: 'pass', reason: 'act' }

  // worker 正在跑且 tick-check 没报看门狗：开工后的保温窗口内放行一次，刷新缓存。
  const warmMin = Number(cfg.heartbeatWarmMin)
  if (warmMin > 0) {
    const current = await store.readCurrent()
    const started = Number(current?.started)
    if (current?.phase === 'running' && Number.isFinite(started) && nowMs - started < warmMin * 60000) {
      return { action: 'warm', reason: 'worker' }
    }
  }
  return { action: 'drop', reason: tick.text }
}

/**
 * 在插件上下文注册闸门。只有带标记的定时心跳会被判定；其它输入原样交给下一个监听器。
 */
export function registerHeartbeatGate(ctx, config = {}) {
  if (typeof ctx?.on !== 'function') return
  const cfg = normalizeConfig(config)
  if (cfg.heartbeatGate === false) return
  const register = () => ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const messages = payload?.messages
      if (!isTaskHeartbeat(messages) || Number(payload?.step) > 1) return next()
      const store = new TaskStore(agentCwd(payload?.agent), cfg)
      const decision = await heartbeatDecision({ store, config: cfg, messages, step: payload?.step })
      if (decision.action === 'drop') return { kind: 'reject' }
    } catch {
      // fail-open：插件自身的异常不能吞掉用户/调度输入。
    }
    return next()
  })
  if (typeof ctx.effect === 'function') ctx.effect(register, 'dsh-task-suite: heartbeat gate')
  else register()
}
