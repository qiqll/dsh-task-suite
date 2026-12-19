// 开箱即用的任务模板：task_templates 工具读取；add 动作直接录入待办池。
// acceptance 不带「验收：」前缀（addTasks 会统一补上）。
export const TEMPLATES = [
  {
    id: 'readme-quickstart',
    title: '校正 README 快速上手：从干净目录逐条跑通并修掉过时步骤',
    module: '文档',
    priority: 'P2',
    acceptance: '在干净目录（或新 profile）按 README 从安装到第一条命令逐条执行成功；过时步骤已修正；README 与脚本/配置无矛盾',
    note: '第一次用任务流水线可先跑这条，熟悉 init → add → loop → accept 的流程。',
  },
  {
    id: 'changelog-release',
    title: '补齐当前版本的 CHANGELOG 与发布说明',
    module: '发布',
    priority: 'P2',
    acceptance: 'CHANGELOG 顶部有当前版本条目且与 package.json 版本一致；README 的安装/用法同步；版本检查命令或 `git log <上一个 tag>..HEAD` 复核无遗漏',
    note: '发版前用；CHANGELOG 只写用户可感知的变化。',
  },
  {
    id: 'fix-failing-test',
    title: '修复一个已知失败的测试并保留复现用例',
    module: '测试',
    priority: 'P1',
    acceptance: '修复前可复现失败；修复后目标测试与全量测试均通过；没有用 skip/放宽断言绕过；连续运行 3 次结果稳定',
    note: '把失败命令和日志贴进任务备注，worker 可直接复现。',
  },
  {
    id: 'regression-test',
    title: '为最近修复的 bug 补一个回归测试',
    module: '测试',
    priority: 'P2',
    acceptance: '新测试在修复前的提交上失败、在当前提交上通过；全量测试通过',
    note: '验收方式：红转绿（新增测试必须先在修复前提交上失败）。',
  },
  {
    id: 'flaky-test',
    title: '定位并稳定一个 flaky 测试',
    module: '测试',
    priority: 'P2',
    acceptance: '记录失败日志或复现频率；修复后连续运行 20 次无失败；备注写明根因',
    note: '先给复现命令再改；不要靠 retry 掩盖。',
  },
  {
    id: 'small-feature',
    title: '实现一个边界清晰的小功能并带测试',
    module: '功能',
    priority: 'P2',
    acceptance: '功能按描述可用（给出可运行命令或 URL）；新增测试覆盖成功与失败路径；全量测试通过',
    note: '一次只做一个功能；超出一个提交能说清的请拆任务。',
  },
  {
    id: 'perf-hotspot',
    title: '优化一个性能热点并给出前后对比数据',
    module: '性能',
    priority: 'P2',
    acceptance: '基准命令在优化前后各跑一次并记录数字；目标指标提升或延迟下降 ≥20%；测试全绿',
    note: '备注里写清基准命令、样本量与机器环境。',
  },
  {
    id: 'error-message',
    title: '改进一个报错路径的提示信息，让用户知道下一步做什么',
    module: '体验',
    priority: 'P2',
    acceptance: '错误信息包含原因与下一步动作；有测试断言新提示；全量测试通过',
    note: '适合新用户反馈“报错看不懂”的场景。',
  },
  {
    id: 'ci-smoke',
    title: '给 CI 加一条冒烟检查（lint 或类型检查或单测）',
    module: 'CI',
    priority: 'P2',
    acceptance: 'CI 配置新增检查步骤；本地与 CI 均通过；失败输出能看出是哪一步与原因',
    note: '先在本地跑通同一命令，再写进 workflow。',
  },
  {
    id: 'dependency-upgrade',
    title: '升级一个陈旧依赖并验证兼容性',
    module: '依赖',
    priority: 'P2',
    acceptance: '升级前后各跑一遍测试，升级后全绿；`npm audit` 或 `pip-audit` 结果对比记录在备注；写明回滚方式',
    note: '一次只升一个主版本，避免无法归因。',
  },
]

export function findTemplate(id) {
  const wanted = String(id ?? '').trim().toLowerCase()
  if (!wanted) return undefined
  return TEMPLATES.find(t => t.id.toLowerCase() === wanted)
}

export function templateItem(template) {
  return {
    title: template.title,
    module: template.module,
    priority: template.priority,
    acceptance: template.acceptance,
    acceptanceAi: true,
    note: `模板 ${template.id}：${template.note}`,
  }
}
