import { TaskStore, TaskError, normalizeConfig } from './store.js'
import { TEMPLATES, findTemplate, templateItem } from './templates.js'
import {
  addTasks, addDecision, parseWorkerReport, taskById, buildTaskBrief, buildWorkerPrompt,
  claimTask, currentWork, buildStatusReport, countsOf, writePlan, nextTask, answerTask,
  confirmTask, rejectTask, addDerivedTasks, materialize, reopenArchivedTask, acceptanceClause,
  definitionDrift, handleDefinitionDrift, forgetDefinition, frozenRedGreen, frozenDefinitionHash, claimRecordedDefinitionHash,
} from './tasks.js'
import { STATUS, PRIORITIES } from './markdown.js'
import { acceptReport } from './accept.js'
import { checkVerifyTimeout, describeVerifyRows, verifyQueue } from './verifyflow.js'
import { mergeInbox, startLoop, loopTick, stopLoop, haltLoop, resumeHalted, requeueHalted, loopSummary, timeoutSummary, inspectWatchdog, watchdogSummary, ownerTag } from './loop.js'
import { verifyTests, checkTestWeakening, commitsInRange, changedPaths, riskyPaths, gitPairReader, snapshotPairReader } from './verify.js'
import { day, epoch, formatDuration, gitText, truncate } from './util.js'
import { join } from 'node:path'
import { diffAgainstSnapshot } from './filesnapshot.js'
import { routeDecision, normalizeTaskId } from './decide.js'
import { buildTimeline } from './timeline.js'
import { clearDispatchLease } from './dispatchlock.js'
import { HEARTBEAT_MARKER, heartbeatStats } from './heartbeat.js'

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' }, data: { type: 'object' } },
    required: ['text'],
    additionalProperties: true,
  },
  render(_args, value) {
    return [{ type: 'text', text: String(value?.text ?? '') }]
  },
}

function tool(def) {
  return {
    output: TEXT_OUTPUT,
    timeoutMs: 120000,
    isConcurrencySafe: false,
    ...def,
  }
}

function ok(text, data) {
  return { text, data: data && JSON.parse(JSON.stringify(data)) }
}

const HEARTBEAT_INSTRUCTION = '运行 `dsh-task --tick-check`；输出 `ACT` 才加载 skill `task-loop` 继续，否则只回一个点。'

/**
 * 心跳 prompt 的第一行必须带任务池根和发起会话：
 * agent/pre-step 的 payload 没有 cwd，闸门只能从这里读；owner 用来避免替别的调度员误判。
 */
function heartbeatPrompt(cwd, owner = '') {
  const meta = { cwd }
  if (owner) meta.owner = owner
  return `${HEARTBEAT_MARKER} ${JSON.stringify(meta)}\n${HEARTBEAT_INSTRUCTION}`
}

/** `task_loop start` 的下一步：把心跳日程的创建参数直接摊开，少一次翻文档。 */
function heartbeatCreateBlock(cwd, owner) {
  const prompt = heartbeatPrompt(cwd, owner)
  const spec = { title: '任务循环心跳', every_seconds: 240, prompt }
  return `\n\n### 心跳日程\n\n循环运行期间用 \`schedule_create\` 每 240 秒投一条带标记的提醒；停机时用 \`schedule_delete\`。\n\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n\n没有心跳时，worker 长跑不会自动醒；同一循环只建一个，别重复。第一行的 \`cwd\` 是任务池根，不要手改成别的目录。`
}

/** `task_loop stop` 的收尾：心跳不删会继续唤醒一个已经停掉的循环。 */
function heartbeatCleanupBlock() {
  return `\n\n### 停机收尾\n\n如有本循环的心跳日程，调用 \`schedule_delete\` 删除（id 见创建时返回）；否则停机后仍会被定时唤醒。`
}

function heartbeatStatusLine(stats) {
  if (!stats?.total) return ''
  const last = stats.last
    ? `；最后 ${stats.last.action} @ ${new Date(stats.last.at).toLocaleString('zh-CN', { hour12: false })}`
    : ''
  return `\n\n**心跳闸门（${stats.hours}h）**：DROP ${stats.drop} / WARM ${stats.warm} / ACT ${stats.act} / ERROR ${stats.error}${last}`
}

export function createTools(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const rootOf = async exec => {
    try {
      const dir = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      if (dir) return dir
    } catch {}
    return process.cwd()
  }
  const storeOf = async exec => new TaskStore(await rootOf(exec), config)
  const sessionIdOf = exec => String(exec?.agent?.id || exec?.agent?.session?.id || '').trim()
  const ownerBlock = async (store, exec) => {
    const owner = sessionIdOf(exec)
    if (!owner) return null
    const session = await store.readSession()
    if (!session || session.active === false) return null
    const recorded = String(session.owner_session || '').trim()
    if (!recorded || recorded === owner) return null
    return {
      blocked: true,
      owner: recorded,
      owner_tag: ownerTag(recorded),
      text: `当前循环由另一个调度员会话（${ownerTag(recorded)}）持有，本会话不是 owner，本次未执行。\n先让那个会话执行 \`task_loop action=stop\`（或等它的预算结束后由本会话 start 接管），再继续。`,
    }
  }

  const tools = [
    tool({
      name: 'task_init',
      description: '初始化任务待办池（.dsh/tasks/backlog.md、dev-plan.md、dev-progress.md、inbox/、auto/）。已存在的文件不动，运行时状态加入 .gitignore。之后用 task_add 录需求、task_pick 认领、skill task-loop 自动循环。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, exec) {
        const store = await storeOf(exec)
        const res = await store.init()
        void store.telemetry.record('install').catch(() => {})
        return ok(`任务池已就绪：${res.dir}\n创建：${res.created.join(', ') || '无'}\n跳过：${res.skipped.join(', ') || '无'}\n\n下一步：task_add 录入需求（或 skill task-admin）。`, res)
      },
    }),

    tool({
      name: 'task_add',
      description: '把需求录入待办池：自动分配 T-NNN、判优先级、识别依赖、写验收标准；只录入不实施。可一次录多条。若与已有任务语义重复，会并入已有条目备注而不是新建。验收证据在本仓库之外（线上服务 / 另一个仓库 / 人工界面）的任务，填 externalCheck：会写「外部验证：…」并自动标「默认通过：否」——四道门禁只证明本仓库就绪，证明不了消费端。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: '任务列表；每条可独立提交、独立验证。',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '动宾结构的一句话，说清改什么、达到什么效果。' },
                module: { type: 'string', description: '模块名；沿用待办池已有模块名。' },
                priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'], description: '按后果定级，不按语气。' },
                acceptance: { type: 'string', description: '可用命令或操作判定的完成标准（验收）。' },
                acceptanceAi: { type: 'boolean', description: '验收标准是否由 AI 拟定。' },
                externalCheck: { type: 'string', description: '可选：真正的证据在本仓库之外（线上服务 / 另一个仓库 / 人工界面）。写入「外部验证：…」并自动标记不默认通过——四道门禁证明不了消费端。' },
                deps: { type: 'string', description: '依赖的任务 ID（T-0NN）或人工事项（H-0NN），多个用逗号分隔。' },
                parent: { type: 'string', description: '父任务 ID（用于衍生任务分层）。' },
                note: { type: 'string', description: '原始诉求要点、相关文件路径或补充说明。' },
                status: { type: 'string', description: '默认 待开始；前置未满足可填 阻塞。' },
              },
              required: ['title'],
              additionalProperties: false,
            },
          },
          source: { type: 'string', description: '来源说明（可选）。' },
        },
        required: ['items'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        const backlog = data.backlog
        const res = addTasks(backlog, args.items ?? [], { source: args.source })
        await store.saveBacklog(backlog)
        await writePlan(store, backlog, data.archived, await currentWork(store))
        void store.telemetry.record('task_add').catch(() => {})
        const counts = countsOf(backlog).counts
        const lines = []
        if (res.added.length) lines.push(`已录入 ${res.added.length} 条：`)
        for (const t of res.added) lines.push(`- ${t.id} [${t.priority}/${t.module}] ${t.title}${/依赖/.test(t.deps) ? '' : ''}${t.deps !== '—' ? `（依赖 ${t.deps}）` : ''}`)
        for (const d of res.duplicates) lines.push(`- 重复：${d.title} → 并入 ${d.id} 的备注`)
        for (const s of res.skipped) lines.push(`- 跳过：${s.title || '（空）'}（${s.reason}）`)
        lines.push('')
        lines.push(`待办池：P0×${counts.P0} P1×${counts.P1} P2×${counts.P2} P3×${counts.P3}`)
        return ok(lines.join('\n'), { added: res.added, duplicates: res.duplicates, skipped: res.skipped, counts })
      },
    }),

    tool({
      name: 'task_templates',
      description: '开箱即用的任务模板（10 条）：action=list 列出；get 看详情与 task_add 参数；add 把模板直接录入待办池（id 省略时用第一条）。只读或录入，不实施。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'add'], description: '默认 list' },
          id: { type: 'string', description: '模板 id（get/add 时指定；add 省略时用第一条）' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const action = String(args?.action || 'list').toLowerCase()
        if (action === 'list') {
          const lines = [`可用任务模板（${TEMPLATES.length} 条）：`]
          for (const t of TEMPLATES) lines.push(`- ${t.id} [${t.priority}/${t.module}] ${t.title}`)
          lines.push('', '下一步：task_templates action=get id=<id> 查看详情；task_templates action=add id=<id> 直接录入待办池。')
          return ok(lines.join('\n'), { templates: TEMPLATES.map(({ id, title, module, priority }) => ({ id, title, module, priority })) })
        }
        const wanted = String(args?.id || (action === 'add' ? TEMPLATES[0].id : '')).trim()
        if (!wanted) return ok('缺少模板 id。先 task_templates action=list 看可用模板。', { error: 'missing id' })
        const template = findTemplate(wanted)
        if (!template) return ok(`没有 id 为 ${wanted} 的模板。可用：${TEMPLATES.map(t => t.id).join(' / ')}`, { error: 'unknown template' })
        if (action === 'get') {
          const item = templateItem(template)
          const lines = [
            `模板 ${template.id}：${template.title}`,
            `优先级：${template.priority} · 模块：${template.module}`,
            `验收：${template.acceptance}`,
            `说明：${template.note}`,
            '',
            `录入：task_add items=[${JSON.stringify(item)}]`,
            `或直接：task_templates action=add id=${template.id}`,
          ]
          return ok(lines.join('\n'), { template, item })
        }
        if (action !== 'add') return ok(`不支持 action=${action}；用 list / get / add。`, { error: 'bad action' })
        const store = await storeOf(exec)
        const data = await store.load()
        const backlog = data.backlog
        const res = addTasks(backlog, [templateItem(template)], { source: `task_templates:${template.id}` })
        await store.saveBacklog(backlog)
        await writePlan(store, backlog, data.archived, await currentWork(store))
        void store.telemetry.record('template_add').catch(() => {})
        const lines = []
        if (res.added.length) lines.push(`已录入模板 ${template.id}：${res.added[0].id} [${res.added[0].priority}/${res.added[0].module}] ${res.added[0].title}`)
        for (const d of res.duplicates) lines.push(`- 重复：${d.title} → 并入 ${d.id} 的备注`)
        for (const s of res.skipped) lines.push(`- 跳过：${s.title || '（空）'}（${s.reason}）`)
        const counts = countsOf(backlog).counts
        lines.push(`待办池：P0×${counts.P0} P1×${counts.P1} P2×${counts.P2} P3×${counts.P3}`)
        return ok(lines.join('\n'), { added: res.added, duplicates: res.duplicates, skipped: res.skipped, counts })
      },
    }),

    tool({
      name: 'task_status',
      description: '任务池全局视图：进行中/待验证/待决策/阻塞计数、需你拍板的问题（最优先）、过期阻塞提示、inbox 待合并数、运行流水、下一步建议。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      isConcurrencySafe: true,
      async execute(_args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        const inbox = await store.readInbox()
        const current = await currentWork(store)
        const session = data.session
        const logTail = await store.logTail(8)
        const watchdog = await inspectWatchdog({ store, config })
        const heartbeat = await heartbeatStats(store)
        const text = buildStatusReport({ ...data, current, session }, { inboxCount: inbox.length, logTail, plan: store.rel(store.planPath), autoDir: store.rel(store.autoDir), verifyRows: describeVerifyRows(data.backlog), verifySummary: verifyQueue(data.backlog) }) + watchdogSummary(watchdog) + heartbeatStatusLine(heartbeat)
        return ok(text, { counts: data.counts, current, decisions: data.backlog.decisions, inbox: inbox.length, session, verifyRows: describeVerifyRows(data.backlog), watchdog, heartbeat })
      },
    }),

    tool({
      name: 'task_list',
      description: '按优先级/状态筛选任务，列出 ID、状态、模块、依赖、标题。只读。',
      parameters: {
        type: 'object',
        properties: {
          priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          status: { type: 'string', description: '精确状态名，如 待开始 / 进行中 / 待验证 / 阻塞 / 待决策 / 打回。' },
          query: { type: 'string', description: '标题/备注关键词。' },
        },
        additionalProperties: false,
      },
      isConcurrencySafe: true,
      async execute(args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        let tasks = data.backlog.tasks
        if (args.priority) tasks = tasks.filter(t => t.priority === args.priority)
        if (args.status) tasks = tasks.filter(t => t.status === args.status)
        if (args.query) {
          const q = String(args.query).toLowerCase()
          tasks = tasks.filter(t => `${t.title} ${t.note}`.toLowerCase().includes(q))
        }
        if (!tasks.length) return ok('没有匹配的任务。', { tasks: [] })
        const lines = ['| ID | 优先级 | 状态 | 模块 | 任务 | 依赖 |', '|----|-------|------|------|------|------|']
        for (const t of tasks) lines.push(`| ${t.id} | ${t.priority} | ${t.status} | ${t.module} | ${t.title.replace(/\|/g, '\\|')} | ${t.deps} |`)
        return ok(lines.join('\n'), { tasks })
      },
    }),

    tool({
      name: 'task_show',
      description: '查看单个任务：默认给完整简报（验收标准、备注、依赖、待决策、衍生来源），worker 开工前用它定向；timeline=true 时按时间串起该任务的 run.log 事件、提交、失败留存、决策 / 打回 / 未合并答复、归档与重开、父任务与衍生任务（已归档任务也能查）。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          timeline: { type: 'boolean', description: '输出单任务时间线（复盘 / 排查用）。' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
      isConcurrencySafe: true,
      async execute(args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        const id = normalizeTaskId(args.task_id)
        if (!id) throw new Error(`任务 ID 格式不对：${args.task_id}（应为 T-0NN）`)
        const task = taskById(data.backlog, id)
        if (args.timeline || !task) {
          const text = await buildTimeline(store, id, { backlog: data.backlog, archived: data.archived })
          if (!text) {
            const ids = [...data.backlog.tasks.map(t => t.id), ...data.archived].sort()
            throw new Error(`找不到任务 ${id}（现有 ID 范围：${ids.length ? `${ids[0]} – ${ids.at(-1)}` : '无'}）`)
          }
          return ok(text, { task: task || null, timeline: true })
        }
        return ok(buildTaskBrief(task, data.backlog), { task })
      },
    }),

    tool({
      name: 'task_pick',
      description: '认领下一个任务（可指定 ID）。auto 模式会写 current.json、捕获 START_SHA/脏文件/nonce 并返回 worker_prompt，供你用 subagent 后台派发；manual 模式只返回任务简报，由你自己实施。同时在 dev-plan 登记开工。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '指定任务 ID；留空按 P0→P1→P2→P3 与依赖顺位挑。' },
          mode: { type: 'string', enum: ['auto', 'manual'], description: 'auto=派后台 worker（默认）；manual=主 agent 自己做。' },
          interrupt: { type: 'boolean', description: 'P0 插入：把当前进行中任务标 halted（不回滚）后再认领。' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        const mode = args.mode === 'manual' ? 'manual' : 'auto'
        const session = await store.readSession()
        let timeout = null
        if (!session || session.active === false) {
          // 循环不在跑：手动单步也跑一次到期检查（与 `/task:next` 同口径）。
          timeout = await checkVerifyTimeout({ store })
        }
        const due = timeoutSummary(timeout)
        const current = await store.readCurrent()
        if (current && !args.interrupt) {
          return ok(`当前有任务在跑：${current.task}（${current.phase}）。等它交付并验收后再挑下一个；P0 插队请传 interrupt=true。${due}`, { blocked: true, current, timeout })
        }
        if (current && args.interrupt) {
          const pre = await store.load()
          const interrupted = taskById(pre.backlog, current.task)
          const drift = interrupted ? definitionDrift(current, interrupted, { root: store.root, recordedHash: await claimRecordedDefinitionHash(store, current) }) : null
          if (drift) {
            await handleDefinitionDrift({ store, backlog: pre.backlog, task: interrupted, drift, kind: 'other' })
            await store.saveBacklog(pre.backlog)
          }
          forgetDefinition(store.root, current.nonce)
          await store.writeCurrent({ ...current, phase: 'halted', halt_note: 'P0 插队，被新任务中断' })
          clearDispatchLease({ nonce: current.nonce })
          await store.log(`${current.task} | HALTED | P0 interrupt`)
        }
        const data = await store.load()
        const backlog = data.backlog
        let task
        if (args.task_id) {
          task = taskById(backlog, args.task_id)
          if (!task) throw new Error(`找不到任务 ${args.task_id}`)
          if (![STATUS.TODO, STATUS.REWORK].includes(task.status)) throw new Error(`任务 ${task.id} 当前状态是「${task.status}」，不能认领。先解除阻塞/答复决策。`)
        } else {
          task = nextTask(backlog, data.archived).task
          if (!task) return ok(`没有可派发的任务（全部待决策/阻塞/待验证，或待办池为空）。不要自己发明需求。${due}`, { idle: true, timeout })
        }
        const dirty = await (await import('./verify.js')).dirtyPaths(store.root)
        const retryMatch = /打回（[^）]*）：(.+)$/.exec(task.note || '')
        const claimed = await claimTask({ store, backlog, task, mode, dirtyPaths: dirty, retryNote: retryMatch ? `上次被打回：${retryMatch[1]}` : '' })
        const baseline = claimed.mode === 'file'
          ? `- 基线模式：文件快照（非 git）\n- 快照：${claimed.current.snapshot}（${claimed.current.snapshot_count} 个文件）`
          : `- START_SHA：${claimed.startSha.slice(0, 10)}`
        const head = `## ${task.id} ${task.title}\n\n- 优先级：${task.priority} · 模块：${task.module} · 状态：进行中\n- 验收：${acceptanceClause(task.note) || '（未提供）'}\n${baseline}\n- 报告口令：${claimed.nonce}\n- 派发时定义指纹：\`${claimed.current.definition_hash}\`（验收时作为 task_accept 的 definition_hash 传回）\n- 开工脏文件：${dirty.join(', ') || '无'}\n`
        if (mode === 'auto') {
          await store.log(`${task.id} | DISPATCH | pick/${claimed.mode} | worker=${claimed.current.worker} | nonce=${claimed.nonce} | def=${claimed.current.definition_hash}`)
          return ok(`${head}\n### 后台派发\n调用 \`subagent\` 工具，prompt 原样传下面内容，description 用「${task.id} worker」：\n\n\`\`\`text\n${claimed.prompt}\n\`\`\`\n\n派发后结束本回合，等完成通知；收到报告后调用 task_accept。${due}`, { mode, task, current: claimed.current, worker_prompt: claimed.prompt, start_sha: claimed.startSha, nonce: claimed.nonce, definition_hash: claimed.current.definition_hash, timeout })
        }
        return ok(`${head}\n### 手动实施\n加载 skill \`task-worker\`，按它实施；完成后用同样的报告块调用 \`task_accept\`（手动单步不自动验收，交付会进待验证）。\n\n${claimed.brief}${due}`, { mode, task, current: claimed.current, start_sha: claimed.startSha, nonce: claimed.nonce, definition_hash: claimed.current.definition_hash, timeout })
      },
    }),

    tool({
      name: 'task_accept',
      description: '验收 worker 交付的报告：核对 nonce、提交归属、越界/遗留文件、机器重跑 TEST_CMD（基线 worktree 比对）、测试改弱审计、高风险路径。判出新失败后会在交付与基线各重跑 flakyProbe 次（默认 2，0 关闭），结果来回变的用例标 FLAKY：不计自动失败、不涨 noprog，但交付运行确实红过 —— 进「待验证」时标「⚠ flaky 测试」hold，到期不会自动归档，需人工确认后 task_confirm；两边都稳定仍按 FAIL_NEW。测试改弱审计发现告警时，报告 TEST_CHANGES 没逐条说明受影响文件就记验收失败（与歧义等其它失败合并成一条，不另挂待决策），说明过则只打「⚠ 测试有改动」标记。note 标了「验收方式：红转绿」时还会把新增测试盖到开工提交上重跑，天然就会通过的测试判先红后绿不通过（FAIL_NOT_RED），基线失败归属不到新增测试也判不通过，解析不出失败 id / 导入收集错误判 FAIL_UNPARSED；格式确实对不上时转「待决策」（计一次自动失败与一次无进展，同一任务只给一次机会；第二次按 FAIL_NOT_RED 记失败、累计两次转「阻塞」）。 TEST_CMD 的 cd 越出工作区判 UNVERIFIABLE（不可验证：交付运行通过 → 待验证并标「不默认通过」；交付运行有失败 → 待决策），不计自动失败、不占歧义额度。传 definition_hash（派发时 task_loop tick / task_pick 返回的 current.definition_hash）：任务定义指纹不能从 worker 能改的文件里取；忘了传时按插件进程内派发时冻结的副本兜底，进程重启后没有副本就拒绝验收。全过时：自动派发的任务若只改测试（规则 a）或 P2/P3 且 note 标了「验收方式：自动」（规则 b），直接归档「已完成」；否则到「待验证」并写 待验证起 / 怎么验。失败则待决策/阻塞/打回，并录入衍生任务。rollback=true 时失败可回滚（先存 refs/task-failed/*）。',
      parameters: {
        type: 'object',
        properties: {
          report: { type: 'string', description: 'worker 最后一条消息中的完整报告块（=== TASK-AUTO REPORT === … === END REPORT ===）。' },
          rollback: { type: 'boolean', description: '失败时是否回滚到 START_SHA（默认 false，先存 ref）。' },
          review: { type: 'string', description: '调度员复审结论：仅 GATE_PENDING_REVIEW 时用。以 pass/通过/ok 开头表示复审通过，直接继续验收；否则内容作为打回给 worker 的修改意见，不改状态。' },
          timeout_sec: { type: 'number', description: '测试命令超时，默认取插件配置 900 秒。' },
          definition_hash: { type: 'string', description: '派发时 task_loop tick / task_pick 返回的 definition_hash（调度员在派发时记下，不经 worker）。缺省时按插件进程内派发时冻结的副本兜底（worker 改不到）；进程重启后没有副本就拒绝验收，需重新派发。' },
        },
        required: ['report'],
        additionalProperties: false,
      },
      timeoutMs: 25 * 60 * 1000,
      async execute(args, exec) {
        const store = await storeOf(exec)
        const cur = await store.readCurrent()
        // 指纹来源优先级：调度员传入 > 插件进程内派发时冻结的副本（worker 只能读写文件，改不到内存）。
        // 两者都没有时才拒绝 —— 不能现从 current.json 取：worker 把记录降级成旧版定义就能绕开门禁。
        let expectedHash = String(args.definition_hash || '')
        let hashSource = expectedHash ? 'dispatcher' : ''
        if (!expectedHash && cur?.nonce) {
          const remembered = frozenDefinitionHash(store.root, cur.nonce)
          if (remembered) {
            expectedHash = remembered
            hashSource = 'memory'
          }
        }
        if (!expectedHash && cur?.definition_hash) {
          return ok(`拒绝验收：缺少 definition_hash，且插件进程内没有派发时的冻结副本（多半是中途重启过）。\n请用派发时 task_loop tick / task_pick 返回的 current.definition_hash（调度员在派发那一刻记下，不经 worker），作为 task_accept 的 definition_hash 参数传入。不能现从 current.json 取：worker 把记录降级成旧版定义就能绕开先红后绿门禁。\n本次未改任务状态（current 仍在，nonce ${cur.nonce}）；若派发时的指纹已丢，请重新派发本任务再验收。`, { code: 'DEFINITION_HASH_REQUIRED', task: cur.task, nonce: cur.nonce })
        }
        const res = await acceptReport({ store, reportText: args.report, rollback: !!args.rollback, review: args.review, timeoutSec: args.timeout_sec, expectedHash: expectedHash || undefined, config })
        const sourceHint = hashSource === 'memory'
          ? '\n\n（本次未传 definition_hash，已按派发时冻结在插件进程内的指纹验收；插件重启后没有该副本，必须显式传入。）'
          : ''
        const hint = res.code === 'REVIEW_PENDING'
          ? '\n\n请调度员自行审查该提交范围；通过后调用 task_accept 同一报告并传 review="pass: ..."；有发现则发回 worker 修复后重交。'
          : res.code === 'REVIEW_FIX'
            ? '\n\n把上面的发现用 send_message 发回 worker，让其修复并重新交付报告；本次不改任务状态。'
            : res.action ? `\n\n调度动作：${actionHint(res.action, res)}` : ''
        return ok(res.text + hint + sourceHint + `\n\n下一步：调用 \`task_loop action=tick\` 继续循环，或按 action 与需求方交互。`, { ...res, definition_hash_source: hashSource || 'none' })
      },
    }),

    tool({
      name: 'task_confirm',
      description: '需求方确认任务可用后归档到 dev-progress.md（从 backlog 删除），并清理 current。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          conclusion: { type: 'string', description: '一句话结论：做了什么、现在能用了吗。' },
          gate: { type: 'string', description: '门禁结果摘要。' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        const current = await store.readCurrent()
        const task = taskById(data.backlog, args.task_id)
        if (!task) throw new Error(`找不到任务 ${args.task_id}`)
        const entry = await confirmTask(store, data.backlog, task, { conclusion: args.conclusion, gate: args.gate })
        if (current?.task === task.id) clearDispatchLease({ nonce: current.nonce })
        await writePlan(store, data.backlog, await store.archivedIds(), null)
        return ok(`已归档 ${task.id} 到 dev-progress.md。`, { entry })
      },
    }),

    tool({
      name: 'task_reject',
      description: '需求方验证不通过：任务状态改「打回」，记录问题，重新排队；同时清理 current。',
      parameters: {
        type: 'object',
        properties: { task_id: { type: 'string' }, reason: { type: 'string', description: '具体哪里不对、期望是什么。' } },
        required: ['task_id', 'reason'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        const current = await store.readCurrent()
        const task = taskById(data.backlog, args.task_id)
        if (!task) {
          // 已归档任务的打回 = 重开（按 dev-progress 记录重建 backlog 行）。
          const reopened = await reopenArchivedTask(store, data.backlog, args.task_id, args.reason)
          if (!reopened) throw new Error(`找不到任务 ${args.task_id}（backlog 与 dev-progress.md 都没有）`)
          if (current?.task === reopened.id) clearDispatchLease({ nonce: current.nonce })
          await store.log(`${reopened.id} | REJECTED | 重开 | ${truncate(args.reason, 120)}`)
          await writePlan(store, data.backlog, await store.archivedIds(), null)
          return ok(`已重开 ${reopened.id}（原关闭方式见 dev-progress.md），状态「打回」，重新排队。下次派发会带上打回意见。`, { task: reopened, reopened: true })
        }
        await rejectTask(store, data.backlog, task, args.reason)
        if (current?.task === task.id) clearDispatchLease({ nonce: current.nonce })
        await store.log(`${task.id} | REJECTED | ${truncate(args.reason, 120)}`)
        await writePlan(store, data.backlog, await store.archivedIds(), null)
        return ok(`已打回 ${task.id}，重新排队。下次派发会带上打回意见。`, { task })
      },
    }),

    tool({
      name: 'task_answer',
      description: '答复任务：待决策 / 阻塞 → 写备注并回到待开始；待验证 → 通过类归档、「别默认通过」保留并标记、其余按打回重新排队；已归档 + 打回类 → 重开；其他状态收到过期的「通过」直接跳过。',
      parameters: {
        type: 'object',
        properties: { task_id: { type: 'string' }, answer: { type: 'string', description: '选项或决策原文；打回时写清问题。' } },
        required: ['task_id', 'answer'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        const data = await store.load()
        const current = await store.readCurrent()
        const id = normalizeTaskId(args.task_id)
        if (!id) throw new Error(`任务 ID 格式不对：${args.task_id}（应为 T-0NN）`)
        const routed = await routeDecision(store, data.backlog, id, args.answer)
        if (routed.action === 'unknown') throw new Error(routed.text)
        // 只有答复真的关闭 / 放回队列时才释放租约；进行中的备注答复不能放行重复派发。
        const closes = ['confirm', 'reject', 'reopen', 'hold', 'resume-default-pass'].includes(routed.action)
          || (routed.action === 'answer' && routed.task?.status !== STATUS.DOING)
        if (closes && current?.task === id) clearDispatchLease({ nonce: current.nonce })
        if (routed.event) await store.log(`${id} | ${routed.event} | ${truncate(args.answer, 120)}`)
        await writePlan(store, data.backlog, await store.archivedIds(), await currentWork(store))
        return ok(`${routed.text}。`, { action: routed.action, task: routed.task })
      },
    }),

    tool({
      name: 'task_inbox',
      description: '向任务池投递新需求或决策答复（worker 在跑时用；下次 tick 或 merge 时单点合并，避免与 worker 的提交交错）。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['task', 'decision'], description: 'task=新需求；decision=对某任务的答复。' },
          text: { type: 'string', description: '需求描述 / 决策原文。' },
          ref: { type: 'string', description: 'decision 时必填：任务 ID。' },
          priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          module: { type: 'string' },
          acceptance: { type: 'string' },
          external_check: { type: 'string', description: '可选：证据在本仓库之外时要核对的事（命令或 URL）；会写入「外部验证：…」并标不默认通过。' },
          title: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        if (args.type === 'decision' && !args.ref) throw new Error('decision 投递必须给 ref（任务 ID）')
        const res = await store.writeInbox({ type: args.type || 'task', ref: args.ref, priority: args.priority, module: args.module, acceptance: args.acceptance, externalCheck: args.external_check, title: args.title, body: args.text })
        return ok(`已投递到 ${store.rel(res.path)}；下次 tick/merge 会合并。`, res)
      },
    }),

    tool({
      name: 'task_merge',
      description: '立即合并 inbox 投递：task 录入待办池，decision 写回任务（待验证通过则归档、打回则重排队）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, exec) {
        const store = await storeOf(exec)
        const res = await mergeInbox({ store, config })
        const lines = []
        lines.push(`合并 ${res.merged.length} 个投递：`)
        for (const t of res.tasks) lines.push(`- 录入 ${t.id} [${t.priority}/${t.module}] ${t.title}`)
        for (const d of res.decisions) lines.push(`- ${d.task}：${d.action}${d.answer ? `（${truncate(d.answer, 80)}）` : ''}`)
        for (const e of res.errors) lines.push(`- 错误：${e}`)
        return ok(lines.join('\n'), res)
      },
    }),

    tool({
      name: 'task_loop',
      description: '自动循环状态机。start=重置会话并清 STOP（记录当前调度员；别的会话在跑时返回 pending）；tick=合并 inbox→停机检查→挑任务→认领并返回派发指令（无活则 idle）；stop=写 STOP 并收尾；halt=立刻叫停当前 worker（保留提交，不回滚）；resume=从 halted 断点重新派发同一任务；requeue=把 halted 任务放回待开始；status=只读状态。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'tick', 'stop', 'halt', 'resume', 'requeue', 'status'] },
          max: { type: 'number', description: 'start：本次最多交付任务数（默认 10）。' },
          hours: { type: 'number', description: 'start：本次最长时长（默认 8）。' },
          force: { type: 'boolean', description: 'start：确认原调度员会话已经失联时，强制接管它的循环；默认拒绝，避免两个会话并行写同一工作区。' },
          reason: { type: 'string', description: 'stop 的原因说明。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const store = await storeOf(exec)
        const action = args.action
        const owner = sessionIdOf(exec)
        if (action === 'start') {
          const res = await startLoop({ store, config, max: args.max, hours: args.hours, owner, force: args.force === true })
          if (res.pending) {
            return ok(`另一个调度员会话（${ownerTag(res.owner)}）的循环仍在预算内运行，本次未启动。\n先让该会话执行 \`task_loop action=stop\`；若它已经失联，确认后用 \`task_loop action=start force=true\` 接管（会改写 owner，可能两个会话同时写同一工作区，别在对方还活着时用）。本次没有改写 session、没有创建心跳。`, { ...res, pending: true })
          }
          const where = res.branch ? `分支 ${res.branch}` : '文件快照模式（非 git）'
          const heartbeat = { every_seconds: 240, prompt: heartbeatPrompt(store.root, owner) }
          // 循环停过一段时间时，start 也跑一次到期检查，避免错过预告的任务再等一天。
          const timeout = await checkVerifyTimeout({ store })
          const due = timeoutSummary(timeout)
          return ok(`自动循环已启动：max=${res.session.max} hours=${res.session.hours}，${where}，调度员 ${ownerTag(owner)}${res.onMain ? '\n⚠ 当前在主分支，自动循环可能污染主干。建议先切到工作分支。' : ''}${res.current ? `\n⚠ 仍有未收尾任务 ${res.current.task}（phase=${res.current.phase}），先处理它。` : ''}${due}\n\n下一步：调用 \`task_loop action=tick\`。${heartbeatCreateBlock(store.root, owner)}`, { ...res, heartbeat, timeout })
        }
        if (action !== 'status') {
          const blocked = await ownerBlock(store, exec)
          if (blocked) return ok(blocked.text, blocked)
        }
        if (action === 'tick') {
          const res = await loopTick({ store, config })
          if (res.action === 'dispatch') {
            const dispatch = `\n\n### 后台 worker prompt（原样作为 subagent 的 prompt）\n\n\`\`\`text\n${res.worker_prompt}\n\`\`\`\n\n派发后结束本回合，等 worker 完成通知；收到报告后调用 task_accept。`
            return ok(res.text + dispatch, res)
          }
          return ok(res.text, res)
        }
        if (action === 'stop') {
          const res = await stopLoop({ store, reason: args.reason || 'user' })
          const data = await store.load()
          return ok(`${res.logTail?.at(-1) || '已停机。'}\n\n${loopSummary({ store, data })}${heartbeatCleanupBlock()}`, { ...res, data })
        }
        if (action === 'halt') {
          const res = await haltLoop({ store })
          return ok(res.text, res)
        }
        if (action === 'resume' || action === 'requeue') {
          const res = action === 'resume' ? await resumeHalted({ store, config, owner }) : await requeueHalted({ store })
          if (action === 'resume') {
            const dispatch = `\n\n### 后台 worker prompt（原样作为 subagent 的 prompt）\n\n\`\`\`text\n${res.worker_prompt}\n\`\`\`\n\n派发后结束本回合，等 worker 完成通知；收到报告后调用 task_accept。`
            return ok(res.text + dispatch, res)
          }
          return ok(res.text, res)
        }
        const data = await store.load()
        const current = await currentWork(store)
        const watchdog = await inspectWatchdog({ store, config })
        const text = buildStatusReport({ ...data, current }, { logTail: await store.logTail(8), autoDir: store.rel(store.autoDir), verifyRows: describeVerifyRows(data.backlog), verifySummary: verifyQueue(data.backlog) }) + watchdogSummary(watchdog)
        return ok(text, { current, session: data.session, verifyRows: describeVerifyRows(data.backlog), watchdog })
      },
    }),

    tool({
      name: 'task_verify',
      description: '机器验收测试命令：校验命令合规（不得缩小范围/吞退出码/漏测改动的测试文件），在基线 worktree 重跑并比对失败用例；同时审计测试是否被改弱。只读。注意：基线比对只覆盖本仓库的开工提交；如果测试打的是共享 staging / 另一个仓库 / 已部署服务，这些环境不会回滚到基线，比对结论不可信——这类任务请在 task_add 时填 externalCheck。',
      parameters: {
        type: 'object',
        properties: {
          test_cmd: { type: 'string', description: '形如 [cd dir &&] <单条测试命令> <路径…>。' },
          start_sha: { type: 'string', description: '基线提交；缺省用当前任务的 START_SHA。非 git 任务忽略此参数，自动用当前任务的快照。' },
          timeout_sec: { type: 'number' },
        },
        required: ['test_cmd'],
        additionalProperties: false,
      },
      timeoutMs: 20 * 60 * 1000,
      isConcurrencySafe: false,
      async execute(args, exec) {
        const store = await storeOf(exec)
        const current = await store.readCurrent()
        const fileMode = current?.mode === 'file' && !!current.snapshot
        const startSha = args.start_sha || current?.start_sha
        if (!startSha) throw new Error('缺少 start_sha（当前也没有进行中的任务）。')
        const snapshot = fileMode ? current.snapshot : undefined
        let redGreen = false
        try {
          const data = await store.load()
          redGreen = frozenRedGreen(current, current?.task ? taskById(data.backlog, current.task)?.note : '', { root: store.root })
        } catch { /* 没有任务池时按普通验收跑 */ }
        const test = await verifyTests({
          root: store.root, startSha, testCmd: args.test_cmd, timeoutSec: args.timeout_sec || config.testTimeoutSec,
          mode: fileMode ? 'file' : 'git', snapshot,
          stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore,
          redGreen, flakyProbe: store.config.flakyProbe,
        })
        const weaken = await checkTestWeakening({
          root: store.root, startSha, mode: fileMode ? 'file' : 'git', snapshot,
          stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore,
        })
        const lines = [`VERDICT: ${test.verdict}`]
        if (redGreen) lines.push(`先红后绿：${test.redgreen?.ok ? `已核对，新增测试 ${test.redgreen.files.join(', ')} 在基线上是红的` : '未通过（新增测试必须在开工提交上失败）'}`)
        if (test.reason) lines.push(`原因：${test.reason}`)
        if (test.failures?.length) lines.push(`失败用例：${test.failures.join(', ')}`)
        if (test.flaky?.length) lines.push(`flaky 用例（交付 / 基线重跑不一致，不计自动失败）：${test.flaky.join(', ')}`)
        if (test.preexisting?.length) lines.push(`基线既有失败：${test.preexisting.join(', ')}`)
        if (test.tail) lines.push('', '测试输出尾部：', '```', test.tail, '```')
        lines.push(`测试改弱审计：${weaken.verdict}${weaken.warnings.length ? '\n- ' + weaken.warnings.join('\n- ') : ''}`)
        return ok(lines.join('\n'), { test, weaken })
      },
    }),

    tool({
      name: 'task_audit',
      description: '只读审计某区间的提交与改动：提交归属、改动文件、高风险路径、遗留脏文件、测试改弱。用于验收前的独立核查。',
      parameters: {
        type: 'object',
        properties: {
          start_sha: { type: 'string', description: 'git 任务的基线提交；非 git 任务可省略。' },
          task_id: { type: 'string', description: '若给出，检查每个提交 message 是否含该任务 ID。' },
        },
        required: [],
        additionalProperties: false,
      },
      isConcurrencySafe: true,
      async execute(args, exec) {
        const store = await storeOf(exec)
        const current = await store.readCurrent()
        if (current?.mode === 'file' && current.snapshot) {
          const snapshot = current.snapshot
          const diff = await diffAgainstSnapshot({ root: store.root, snapshot, stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore })
          const risky = await riskyPaths(diff.changed, snapshotPairReader(store.root, snapshot))
          const weaken = await checkTestWeakening({ root: store.root, mode: 'file', snapshot, stateRel: store.rel(store.dir), ignore: store.config.snapshotIgnore })
          const lines = [`文件快照模式：${current.task}（快照 ${current.snapshot}）`, `改动 ${diff.count} 个文件：新增 ${diff.added.length} / 修改 ${diff.modified.length} / 删除 ${diff.deleted.length}`]
          for (const f of diff.changed.slice(0, 60)) lines.push(`- ${f}`)
          if (risky.length) lines.push('', `⚠ 高风险区域：${risky.join(', ')}`)
          lines.push('', `测试改弱审计：${weaken.verdict}${weaken.warnings.length ? '\n- ' + weaken.warnings.join('\n- ') : ''}`)
          lines.push('', '说明：非 git 模式没有 commit 归属可审计；归属以开工快照与当前工作区的文件差异为准。')
          return ok(lines.join('\n'), { mode: 'file', changed: diff.changed, risky, weaken, diff })
        }
        if (!args.start_sha) throw new Error('缺少 start_sha（当前也没有进行中的 git 任务）。')
        const commits = await commitsInRange(store.root, args.start_sha)
        const changed = await changedPaths(store.root, args.start_sha)
        const risky = await riskyPaths(changed, gitPairReader(store.root, args.start_sha))
        const weaken = await checkTestWeakening({ root: store.root, startSha: args.start_sha })
        const branch = await gitText(store.root, ['branch', '--show-current'])
        const lines = [`区间：${args.start_sha.slice(0, 8)}..HEAD（分支 ${branch || 'detached'}）`, `提交 ${commits.length} 个：`]
        for (const c of commits) lines.push(`- ${c.sha.slice(0, 8)} ${c.subject}`)
        if (args.task_id) {
          const bad = commits.filter(c => !c.subject.includes(args.task_id))
          if (bad.length) lines.push(`⚠ 不属于 ${args.task_id} 的提交：${bad.map(c => c.sha.slice(0, 8)).join(', ')}`)
        }
        lines.push('', `改动 ${changed.length} 个文件：`)
        for (const f of changed.slice(0, 60)) lines.push(`- ${f}`)
        if (risky.length) lines.push('', `⚠ 高风险区域：${risky.join(', ')}`)
        lines.push('', `测试改弱审计：${weaken.verdict}${weaken.warnings.length ? '\n- ' + weaken.warnings.join('\n- ') : ''}`)
        return ok(lines.join('\n'), { commits, changed, risky, weaken })
      },
    }),
  ]
  return tools
}

function actionHint(action, res) {
  switch (action) {
    case 'review': return '调度员代为审查，把发现发回同一 worker（同一 nonce）。'
    case 'fix_test_cmd': return '把 TEST_CMD 不合规意见发回同一 worker，重给合规命令。'
    case 'ask_user': return '把问题与选项直接贴给需求方，等 task_answer / inbox decision。'
    case 'report_blocker': return '把阻塞原因与人工事项编号报给需求方，然后 tick 继续别的任务。'
    case 'retry_or_stop': return '失败已记录；可重派同一任务（会带失败原因），或停机等人工。'
    case 'await_user': return res?.hold
      ? '把简报与「怎么验」给需求方，并说明带不默认通过的 hold 标记（flaky / 高风险 / 改测试 / 机器无法核对等）：到期不会自动归档，必须等 task_confirm 或 task_reject。'
      : '把简报与「怎么验」给需求方，等确认（task_confirm）或打回（task_reject）；到期无人打回会默认通过。'
    case 'auto_accept': return '机器验收全过且满足免验规则，已直接归档「已完成」（简报照发，可随时 task_reject 打回重开）。'
    case 'halt': return '工作区独占被打破，停止派发，等人工处理。'
    default: return '按任务池状态与需求方交互。'
  }
}
