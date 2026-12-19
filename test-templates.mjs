// task_templates tool tests (T-022): 10 templates, list/get, add into backlog.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEMPLATES, findTemplate, templateItem } from './lib/templates.js'
import { createTools } from './lib/tools.js'

assert.equal(TEMPLATES.length, 10, 'exactly 10 task templates')
const ids = new Set()
for (const template of TEMPLATES) {
  assert.match(template.id, /^[a-z0-9-]+$/, `bad template id: ${template.id}`)
  assert.ok(!ids.has(template.id), `duplicate template id: ${template.id}`)
  ids.add(template.id)
  assert.ok(template.title.length > 8, `template ${template.id} title too short`)
  assert.ok(template.module.length > 0, `template ${template.id} needs a module`)
  assert.match(template.priority, /^P[0-3]$/, `template ${template.id} priority`)
  assert.ok(template.acceptance.length > 10, `template ${template.id} needs acceptance criteria`)
  assert.ok(!template.acceptance.startsWith('验收：'), `template ${template.id} acceptance must not repeat the 验收： prefix`)
  assert.ok(template.note.length > 0, `template ${template.id} needs a note`)
  const item = templateItem(template)
  assert.equal(item.acceptanceAi, true)
  assert.match(item.note, new RegExp(`^模板 ${template.id}：`))
}
assert.equal(findTemplate('README-QUICKSTART')?.id, 'readme-quickstart')
assert.equal(findTemplate('  regression-test  ')?.id, 'regression-test')
assert.equal(findTemplate('nope'), undefined)
assert.equal(findTemplate(''), undefined)

let passed = 0
const test = async (name, fn) => { await fn(); passed += 1 }

const dir = await mkdtemp(join(tmpdir(), 'dsh-task-templates-'))
try {
  const tools = createTools({ workingDirectory: { ensure: async () => dir } }, {})
  const byName = name => tools.find(tool => tool.name === name)
  const templatesTool = byName('task_templates')
  assert.ok(templatesTool, 'task_templates tool must be registered')

  await test('list', async () => {
    const result = await templatesTool.execute({ action: 'list' }, {})
    assert.match(result.text, /可用任务模板（10 条）/)
    assert.equal(result.data.templates.length, 10)
    for (const template of TEMPLATES) assert.match(result.text, new RegExp(template.id))
  })

  await test('get', async () => {
    const result = await templatesTool.execute({ action: 'get', id: 'regression-test' }, {})
    assert.match(result.text, /模板 regression-test/)
    assert.match(result.text, /验收：新测试在修复前的提交上失败/)
    assert.match(result.text, /task_add items=/)
    assert.equal(result.data.item.title, TEMPLATES.find(t => t.id === 'regression-test').title)
  })

  await test('unknown id', async () => {
    const result = await templatesTool.execute({ action: 'get', id: 'no-such-template' }, {})
    assert.match(result.text, /没有 id 为 no-such-template 的模板/)
    assert.equal(result.data.error, 'unknown template')
  })

  await test('add into an initialized pool', async () => {
    await byName('task_init').execute({}, {})
    const added = await templatesTool.execute({ action: 'add', id: 'regression-test' }, {})
    assert.equal(added.data.added.length, 1)
    assert.equal(added.data.added[0].id, 'T-001')
    assert.equal(added.data.added[0].module, '测试')
    const backlog = await readFile(join(dir, '.dsh/tasks/backlog.md'), 'utf8')
    assert.match(backlog, /回归测试/)
    assert.match(backlog, /验收方式：红转绿/)
    assert.match(backlog, /模板 regression-test：/)

    const defaultAdd = await templatesTool.execute({ action: 'add' }, {})
    assert.equal(defaultAdd.data.added[0].id, 'T-002')
    assert.equal(defaultAdd.data.added[0].title, TEMPLATES[0].title)

    const again = await templatesTool.execute({ action: 'add', id: 'regression-test' }, {})
    assert.equal(again.data.added.length, 0)
    assert.equal(again.data.duplicates.length, 1, 'adding the same template twice merges into the existing task')
    assert.equal(again.data.duplicates[0].id, 'T-001')
  })
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`test-templates: ${passed}/4 PASS`)
