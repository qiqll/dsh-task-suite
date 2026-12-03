/**
 * 需求方答复的统一路由（inbox 合并 / task_answer / dsh-task -d 共用，口径对齐 claude-task VERIFY §5）。
 *
 * | 任务当前状态 | 答复 | 处理 |
 * |---|---|---|
 * | 待验证 | 通过类 | 归档，关闭方式「需求方确认」 |
 * | 待验证 | 「别默认通过 / 我要亲自看」 | 备注加 `默认通过：否`，删超时预告，状态不变 |
 * | 待验证 | 其他（打回类） | 打回，重新排队 |
 * | 已归档 | 打回类 | 重开（按 dev-progress 记录重建行） |
 * | 已归档 | 其他 | 跳过（多半是过期的批量确认） |
 * | 待决策 / 有待决策行 / 阻塞 | 任意 | 答复写备注，回到待开始 |
 * | 待开始 / 打回 / 进行中 | 通过类 | 跳过（过期的批量确认），不写备注 |
 * | 待开始 / 打回 / 进行中 | 其他 | 只写备注，状态不变 |
 */
import { STATUS } from './markdown.js'
import { taskById, answerTask, confirmTask, rejectTask, reopenArchivedTask } from './tasks.js'
import { MANUAL_VERIFY_RE, setDefaultPassOff } from './verifyflow.js'
import { day, truncate } from './util.js'

// JS 的 \b 只认 ASCII 单词字符，「通过」后面接不上 \b，所以用否定前瞻判断英文词边界。
export const PASS_RE = /^\s*(通过|好的|没问题|确认|可以|同意|验收通过|ok(?:ay)?|pass(?:ed)?|lgtm|approved?)(?![A-Za-z])/i
export const REJECT_RE = /打回|不对|不行|不通过|没通过|通过不了|过不了|有问题|重开|重做|fail|reject/i
// 待决策答复里「选 A / A（推荐）」也算明确答复。
export const CHOICE_RE = /^\s*(选\s*[A-Z]|[A-Z]（推荐）)/

export function isPassAnswer(answer) {
  const text = String(answer ?? '')
  return PASS_RE.test(text) && !REJECT_RE.test(text)
}

export function isRejectAnswer(answer) {
  return REJECT_RE.test(String(answer ?? ''))
}

/**
 * 处理一条答复。返回 { action, task, event, text }：
 * action ∈ confirm | hold | reject | reopen | answer | note | stale | unknown
 * event 是要写进 run.log 的事件名（DECIDED / REJECTED），null 表示不记。
 * 本函数会落盘 backlog / dev-progress，但不写 run.log 的 DECIDED / REJECTED 行（由调用方统一写）。
 */
export async function routeDecision(store, backlog, id, answer, { source = 'answer' } = {}) {
  const text = String(answer ?? '').trim()
  const task = taskById(backlog, id)
  const hasDecisionRow = backlog.decisions.some(d => d.task === id)

  if (!task) {
    if (hasDecisionRow) {
      await answerTask(store, backlog, id, text)
      await store.saveBacklog(backlog)
      return { action: 'answer', task: null, event: 'DECIDED', text: `${id} 已答复（已清除「待决策」行）` }
    }
    if (!(await store.archivedIds()).has(id)) return { action: 'unknown', task: null, event: null, text: `找不到任务 ${id}` }
    if (!isRejectAnswer(text)) {
      return { action: 'stale', task: null, event: null, text: `${id} 已归档，答复不是打回类，已跳过` }
    }
    const reopened = await reopenArchivedTask(store, backlog, id, text)
    if (!reopened) return { action: 'unknown', task: null, event: null, text: `${id} 已归档但 dev-progress.md 里没有记录` }
    return { action: 'reopen', task: reopened, event: 'REJECTED', text: `已重开 ${id}（原关闭方式见 dev-progress.md），状态「打回」，重新排队` }
  }

  if (task.status === STATUS.VERIFY) {
    if (isPassAnswer(text)) {
      await confirmTask(store, backlog, task, {
        conclusion: `需求方确认（${day()}）：${truncate(text, 120)}`,
        gate: '需求方确认',
        closeMethod: '需求方确认',
      })
      return { action: 'confirm', task, event: 'DECIDED', text: `已确认并归档 ${id}` }
    }
    if (MANUAL_VERIFY_RE.test(text)) {
      task.note = setDefaultPassOff(task.note)
      await store.saveBacklog(backlog)
      await store.log(`${id} | DEFAULT_PASS_OFF | 需求方要求亲自验证`)
      return { action: 'hold', task, event: 'DECIDED', text: `已记下：${id} 不默认通过，保留待验证（已撤掉超时预告）` }
    }
    await rejectTask(store, backlog, task, text)
    return { action: 'reject', task, event: 'REJECTED', text: `已打回 ${id}，重新排队` }
  }

  if (task.status === STATUS.DECISION || task.status === STATUS.BLOCKED || hasDecisionRow) {
    const previous = task.status
    await answerTask(store, backlog, id, text)
    return { action: 'answer', task, previous, event: 'DECIDED', text: `已记录 ${id} 的答复${previous !== task.status ? `；状态 ${previous} → ${task.status}` : ''}` }
  }

  // 待开始 / 打回 / 进行中 等：过期的「通过」直接跳过，其他答复只记备注，不动状态
  // （进行中的任务由 worker 在做，不能在这里打回清掉 current）。
  if (isPassAnswer(text)) {
    return { action: 'stale', task, event: null, text: `${id} 已不在待验证（当前「${task.status}」），通过类答复已跳过` }
  }
  task.note = `${task.note && task.note !== '—' ? `${task.note}；` : ''}需求方答复（${day()}${source === 'inbox' ? '，inbox' : ''}）：${text}`
  await store.saveBacklog(backlog)
  return { action: 'note', task, event: null, text: `${id} 当前「${task.status}」，答复已写进备注，状态不变` }
}
