/**
 * `dsh-task --tick-check` 的只读判定（T-035）。
 *
 * 定时心跳（`schedule_create`）每轮都会让主会话加载 skill、读一堆状态，而绝大多数时候无事可做。
 * 这里只回答一个问题：「现在需不需要 tick？」——输出一行 `NOOP` 或 `ACT:<原因列表>`：
 *
 * - `NOOP`：worker 在跑且看门狗正常 / 任务池空 / 全部任务都在等人（待决策、阻塞、待验证未到期）；
 * - `ACT:<原因>`：有活要干，原因按调度顺序给出（停机条件 → inbox → 当前 worker → 待验证 → 挑任务）。
 *
 * 硬约束：
 * - **纯读**：只读 backlog / current / session / run.log / inbox，不写任何状态（看门狗用只读版本
 *   `inspectWatchdog`，不写 WATCHDOG 行）；
 * - **不依赖插件进程**：bin 独立跑，直接读项目下的 `.dsh/tasks/`；找不到任务池时由调用方输出 NOOP。
 *
 * 已知边界：bin 拿不到插件配置（`cordis.patch.yml` 的 config），看门狗阈值 / 硬超时按默认值判定；
 * 需要自定义告警口径时以 `task_status` / `task_loop tick` 的返回为准。
 */
import { STATUS } from './markdown.js'
import { nextTask, staleMs } from './tasks.js'
import { inspectWatchdog } from './loop.js'
import { timeoutDaysOf, verifyState } from './verifyflow.js'
import { normalizeConfig } from './store.js'
import { epoch, formatDuration } from './util.js'

export const TICK_NOOP = 'NOOP'
export const TICK_ACT = 'ACT'

// 超过这么久没有任何运行流水、也没有进行中任务，视为循环疑似中断（会话退出没走 stop）。
const LOOP_STALE_MS = 3 * 60 * 60 * 1000

/**
 * 自动循环是否在跑（只读，与 bin 的 -d / --pass 投递判定同一口径）：
 * session 存在且 active、未超出时长预算，并且有 current 或最近 3 小时内有流水。
 */
export async function loopRunning(store, nowMs = epoch()) {
  const session = await store.readSession()
  if (!session || session.active === false) return false
  const hours = Number(session.hours)
  if (Number(session.run_started) && Number.isFinite(hours) && hours > 0 && nowMs - Number(session.run_started) > hours * 3600000) return false
  if (await store.readCurrent()) return true
  return nowMs - await loopLastActivity(store, session) <= LOOP_STALE_MS
}

/**
 * 本轮循环最后一次活动的时间：session.run_started 与 run.log 的末几行取较晚者。
 * 只读；run.log 已按末尾行反向读取，长跑日志不会拖慢心跳。
 */
export async function loopLastActivity(store, session) {
  let lastAt = Number(session?.run_started) || 0
  for (const line of await store.logTail(20)) {
    const at = Date.parse((/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \|/.exec(line) || [])[1] || '')
    if (Number.isFinite(at) && at > lastAt) lastAt = at
  }
  return lastAt
}

/** 待验证任务里「该看一看了」的：到期前 1 天（tick 会写超时预告）、已预告、已到期；hold / 关闭的不算。 */
function dueVerifyReasons(backlog, nowMs) {
  const timeoutDays = timeoutDaysOf(backlog)
  const due = []
  for (const task of backlog.tasks.filter(t => t.status === STATUS.VERIFY)) {
    const st = verifyState(task, { timeoutDays, nowMs })
    if (st.disabled || st.hold) continue
    if (st.days == null) { due.push(`${task.id}（起始日未知，tick 会补）`); continue }
    if (st.dueSoon || st.announced || st.closable) due.push(`${task.id}（等待 ${st.days} 天，到期 ${st.due}）`)
  }
  return due
}

/**
 * 一行判定：`{ action: 'NOOP' | 'ACT', reasons: string[], text }`。
 * 只读；同样的输入（文件 + nowMs）永远给同样的输出。
 */
export async function tickCheck({ store, config = {}, nowMs = epoch() } = {}) {
  const cfg = normalizeConfig(config)
  const reasons = []
  const running = await loopRunning(store, nowMs)
  const data = await store.load()
  const { backlog, current, session } = data
  const inbox = await store.readInbox()

  // 1) 停机条件：命中后 tick 不再派发，主会话要按 task-loop 收尾。STOP 文件会留到下次 start，循环没跑时不看。
  if (running) {
    if (await store.stopRequested()) {
      reasons.push('已请求停机（STOP 待收尾）')
    } else {
      const max = Number(session?.max)
      const hours = Number(session?.hours)
      const noprog = Number(session?.noprog || 0)
      const elapsedH = session ? (nowMs - Number(session.run_started || nowMs)) / 3600000 : 0
      if (Number.isFinite(max) && max > 0 && Number(session?.done || 0) >= max) reasons.push(`循环该停机（已交付 ${session.done} / ${max}）`)
      else if (Number.isFinite(hours) && hours > 0 && elapsedH >= hours) reasons.push(`循环该停机（已跑满 ${hours} 小时）`)
      else if (Number.isFinite(noprog) && noprog >= cfg.maxNoprog) reasons.push(`循环该停机（连续 ${noprog} 次无进展）`)
    }
  }

  // 2) inbox 有未合并的投递：tick 会先合并。
  if (inbox.length) reasons.push(`inbox 有 ${inbox.length} 条未合并`)

  // 3) 当前 worker：交付待验收 / 已验收待收尾 / 被叫停待决定 / 看门狗告警 / 硬超时。
  if (current) {
    const phase = String(current.phase || '')
    if (phase === 'review_pending' || phase === 'accepting') {
      reasons.push(`${current.task} 已交付待验收（phase=${phase}）`)
    } else if (phase === 'accepted') {
      reasons.push(`${current.task} 已验收待收尾（accepted）`)
    } else if (phase === 'halted') {
      reasons.push(`${current.task} 被叫停待决定（halted）`)
    } else if (phase === 'running') {
      const watchdog = await inspectWatchdog({ store, config, nowMs })
      if (watchdog && watchdog.verdict !== 'OK') {
        reasons.push(`看门狗告警 ${current.task} ${watchdog.verdict}（${watchdog.advisory.suggestion}）`)
      }
      const elapsed = nowMs - Number(current.started || nowMs)
      if (Number.isFinite(elapsed) && elapsed > staleMs(cfg)) reasons.push(`worker 硬超时 ${current.task}（已跑 ${formatDuration(elapsed)}）`)
    }
  }

  // 4) 待验证到期：到期前 1 天（tick 写预告）、已预告、已到期。hold / 关闭的不催。
  const due = dueVerifyReasons(backlog, nowMs)
  if (due.length) reasons.push(`待验证到期：${due.join('、')}`)

  // 5) 挑任务：worker 在跑时不并行派发；循环没跑但还有可派发任务时提示启动。
  //    current.phase=running 说明确实有 worker 在跑（会话文件缺失也不该催主会话动手），一并算「忙」。
  const busy = running || (current && current.phase === 'running')
  const pick = nextTask(backlog, data.archived)
  if (busy) {
    if (!current && pick.task) reasons.push(`有待派发任务 ${pick.task.id}`)
  } else if (pick.task) {
    reasons.push(`循环未运行（还有可派发任务 ${pick.task.id}）`)
  } else if (current) {
    reasons.push(`循环未运行（${current.task} 未收尾）`)
  }

  // 6) 空闲停机：循环还在跑，但没有 current / inbox / 可派发任务 / 到期待验证，
  //    且距离本轮最后一次活动已超过 idleStopMin：让下一次心跳 ACT:stop，由调度员收尾。
  //    这条只在没有任何其它 ACT 原因时成立，避免把「有活要干」误判成「该停」。
  if (running && !reasons.length && cfg.idleStopMin > 0 && !current && !pick.task) {
    const lastAt = await loopLastActivity(store, session)
    const idleMin = Math.floor((nowMs - lastAt) / 60000)
    if (idleMin >= cfg.idleStopMin) reasons.push(`循环空闲 ${idleMin} 分钟（idleStop=${cfg.idleStopMin}）该停机`)
  }

  return {
    action: reasons.length ? TICK_ACT : TICK_NOOP,
    reasons,
    running,
    text: reasons.length ? `${TICK_ACT}:${reasons.join('；')}` : TICK_NOOP,
  }
}
