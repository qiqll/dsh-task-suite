/**
 * 派发租约：同一份 worker prompt（同一 NONCE）只允许一个 subagent 真正启动。
 *
 * 背景：调度员拿到 `task_loop tick` / `task_pick` 返回的 worker_prompt 后，由模型自己调用
 * `subagent`。如果它在同一回合里重复调用（或重试时原样再发一遍），两个 worker 会同时写同一个
 * 工作区。任务状态里的 current 只能阻止「再 tick 一次」，拦不住重复的 `subagent` 调用；这里用
 * `ctx.tools.guard` 在工具执行前按 NONCE 挡住第二次。
 *
 * 租约只活在插件进程内：重启后没有租约就放行（此时 current 仍是 running，tick 会返回 waiting，
 * 不会主动重派）。worker 交付 / 失败 / halt / requeue 时由对应流程清除；如果第一次 subagent
 * 调用本身失败（没创建 child），`subagent/start` 没发生，超过重试窗口后允许再试一次。
 */

/** 第一次调用失败、且没有观察到 subagent/start 时，多久后允许重试。 */
export const LEASE_RETRY_MS = 60_000

/** 清理超过一天也没收尾的租约，避免手工清 current 后内存只增不减。 */
const LEASE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** nonce -> lease */
const leases = new Map()

function promptNonce(prompt) {
  const m = /报告口令（NONCE）[：:]\s*([A-Za-z0-9_-]+)/.exec(String(prompt ?? ''))
  return m ? m[1] : ''
}

/** 派发前登记租约；NONCE 是唯一键，跨工作区的任务 ID 不会互相清租约。 */
export function armDispatchLease({ task, nonce } = {}) {
  if (!task || !nonce) return
  const cutoff = Date.now() - LEASE_MAX_AGE_MS
  for (const [key, lease] of leases) {
    if (lease.armedAt < cutoff) leases.delete(key)
  }
  leases.set(nonce, {
    task,
    nonce,
    armedAt: Date.now(),
    claimedAt: 0,
    startedAt: 0,
  })
}

/** 交付 / 失败 / halt / requeue 后按 NONCE 清除租约。 */
export function clearDispatchLease({ nonce } = {}) {
  if (nonce) leases.delete(nonce)
}

/**
 * `subagent/start` 没有 prompt，只能把最近一次还没启动的租约标成已启动。
 * 同一时刻最多一个 worker 派发，这样足够区分「工具调用失败」和「孩子已经跑起来」。
 */
export function noteSubagentStarted() {
  let latest = null
  for (const lease of leases.values()) {
    if (lease.startedAt) continue
    if (!latest || lease.armedAt > latest.armedAt) latest = lease
  }
  if (latest) latest.startedAt = Date.now()
}

/**
 * `tools.guard` 的同步判定：返回字符串即拒绝本次工具调用。
 * 只认带 `报告口令（NONCE）：…` 的 worker prompt；review / 其它 subagent 调用没有这个字段，照常放行。
 */
export function dispatchLeaseReason(exec, now = Date.now()) {
  if (!exec || exec.name !== 'subagent') return undefined
  const prompt = exec.arguments?.prompt
  const nonce = promptNonce(prompt)
  if (!nonce) return undefined
  const lease = leases.get(nonce)
  if (!lease) return undefined
  if (!lease.claimedAt) {
    lease.claimedAt = now
    return undefined
  }
  // 第一次调用可能还没创建 child 就失败了；没有 start 事件、且过了重试窗口，允许再试一次。
  if (!lease.startedAt && now - lease.claimedAt >= LEASE_RETRY_MS) {
    lease.claimedAt = now
    return undefined
  }
  return `拒绝重复派发：${lease.task} 的 worker 已经派发过（报告口令 ${nonce}）。等它交付并用 task_accept 收尾；要重派先 task_loop action=halt / requeue，或 task_pick interrupt=true。`
}

/** 测试用：清空进程内租约。 */
export function _resetDispatchLeases() {
  leases.clear()
}
