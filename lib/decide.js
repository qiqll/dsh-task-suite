/**
 * 需求方答复的统一路由（inbox 合并 / task_answer / dsh-task -d 共用，口径对齐 claude-task VERIFY §5）。
 *
 * | 任务当前状态 | 答复 | 处理 |
 * |---|---|---|
 * | 待验证 | 通过类 | 归档，关闭方式「需求方确认」 |
 * | 待验证 | 「别默认通过 / 我要亲自看」 | 备注加 `默认通过：否`，删超时预告，状态不变 |
 * | 待验证 | 打回类 / 带修改意图 | 打回，重新排队 |
 * | 待验证 | 选项答复且有待决策行 | 清待决策行，仍在待验证 |
 * | 待验证 | 判断不了（提问、附带说明） | 只写备注，仍在待验证 |
 * | 已归档 | 打回类 | 重开（按 dev-progress 记录重建行） |
 * | 已归档 | 其他 | 跳过（多半是过期的批量确认） |
 * | 待决策 / 有待决策行 / 阻塞 | 任意 | 答复写备注，回到待开始 |
 * | 待开始 / 打回 / 进行中 | 通过类 | 跳过（过期的批量确认），不写备注 |
 * | 待开始 / 打回 / 进行中 | 其他 | 只写备注，状态不变 |
 */
import { STATUS } from './markdown.js'
import { taskById, answerTask, confirmTask, rejectTask, reopenArchivedTask, RESUME_DEFAULT_PASS_RE } from './tasks.js'
import { MANUAL_VERIFY_RE, setDefaultPassOff } from './verifyflow.js'
import { day, truncate } from './util.js'

// JS 的 \b 只认 ASCII 单词字符，「通过」后面接不上 \b，所以英文词边界用否定前瞻。
const PASS_WORD = '(?:通过|好的|没问题|没有问题|确认|可以|同意|验收通过|ok(?:ay)?|pass(?:ed)?|lgtm|approved?)'
export const PASS_RE = new RegExp(`^\\s*${PASS_WORD}(?![A-Za-z])`, 'i')
// 「通过」后面只允许这些附和语和标点；出现别的内容（追加要求、提问）就不算明确通过。
const PASS_TAIL_RE = new RegExp(`^(?:[\\s，,。.!！、~～]|${PASS_WORD}(?![A-Za-z])|(?:可以)?合入|(?:可以)?合并|没(?:有)?问题|谢谢|辛苦了?|赞|👍)*$`, 'i')
// 「没有问题」「无问题」不能被「有问题」误伤；英文 fail 只认独立单词。
export const REJECT_RE = /打回|不对|不行|不通过|没通过|通过不了|过不了|(?<![没无])有问题|重开|重做|(?<![A-Za-z])(?:fail(?:ed|s)?|reject(?:ed)?)(?![A-Za-z])/i
// 追加要求 / 转折 / 提问：说明还没验完或还要改。
const CAVEAT_RE = /但|不过|再|一下|吗|[？?]|改|优化|调整|还要|还有|however|but(?![A-Za-z])/i
// 修改意图：出现这些词视为打回（「不错」不算「错」）。
const CHANGE_RE = /改|优化|调整|修复|修一下|应该|不要|缺|(?<!不)错|漏|bug/i
// 待决策答复里「选 A / A（推荐）/ A 认可」也算明确答复。
export const CHOICE_RE = /^\s*(?:选\s*[A-Z](?![A-Za-z])|[A-Z](?:（推荐）|\s|$|[，,。.]))/

export function normalizeTaskId(raw) {
  const m = /^\s*T-?0*(\d{1,6})\s*$/i.exec(String(raw ?? ''))
  return m ? `T-${m[1].padStart(3, '0')}` : null
}

export function isPassAnswer(answer) {
  const text = String(answer ?? '').trim()
  if (!PASS_RE.test(text)) return false
  if (MANUAL_VERIFY_RE.test(text) || REJECT_RE.test(text) || CAVEAT_RE.test(text)) return false
  return PASS_TAIL_RE.test(text)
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
    // 顺序有意义：「别默认通过」先于通过类（「好的，先别默认通过」不能被当成确认）。
    // 外部验证核对完 / 想恢复超时默认通过：撤掉「默认通过：否」，外部验证子句保留作核对记录。
    if (RESUME_DEFAULT_PASS_RE.test(text) && /默认通过[:：]\s*否/.test(task.note || '')) {
      const parts = String(task.note || '').split('；').map(x => x.trim()).filter(x => x && !/^默认通过[:：]\s*否/.test(x))
      task.note = parts.join('；')
      await store.saveBacklog(backlog)
      await store.log(`${id} | DECIDED | 恢复默认通过 | ${truncate(text, 120)}`)
      return { action: 'resume-default-pass', task, event: 'DECIDED', text: `已撤掉 ${id} 的「默认通过：否」，重新按超时规则处理（外部验证记录保留）` }
    }
    if (MANUAL_VERIFY_RE.test(text)) {
      task.note = setDefaultPassOff(task.note)
      await store.saveBacklog(backlog)
      await store.log(`${id} | DEFAULT_PASS_OFF | 需求方要求亲自验证`)
      return { action: 'hold', task, event: 'DECIDED', text: `已记下：${id} 不默认通过，保留待验证（已撤掉超时预告）` }
    }
    const wantsChange = isRejectAnswer(text) || CHANGE_RE.test(text)
    // 验收时挂的待决策（如「高风险区域内的自选方案需确认：A 认可 / B 打回」）：选项答复只清该行，任务留在待验证。
    if (!isRejectAnswer(text) && hasDecisionRow && CHOICE_RE.test(text)) {
      await answerTask(store, backlog, id, text)
      return { action: 'answer', task, previous: task.status, event: 'DECIDED', text: `已记录 ${id} 的答复，待决策已清除，任务仍在待验证` }
    }
    if (!wantsChange) {
      if (isPassAnswer(text)) {
        await confirmTask(store, backlog, task, {
          conclusion: `需求方确认（${day()}）：${truncate(text, 120)}`,
          gate: '需求方确认',
          closeMethod: '需求方确认',
        })
        return { action: 'confirm', task, event: 'DECIDED', text: `已确认并归档 ${id}` }
      }
      // 判断不了（提问、附带说明的同意等）：不关也不打回，记进备注等需求方说清楚。
      task.note = `${task.note && task.note !== '—' ? `${task.note}；` : ''}需求方答复（${day()}${source === 'inbox' ? '，inbox' : ''}）：${text}`
      await store.saveBacklog(backlog)
      return { action: 'note', task, event: null, text: `${id} 的答复无法判定是通过还是打回，已写进备注、仍在待验证；要关就回「通过」，要改就回「打回：…」` }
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
