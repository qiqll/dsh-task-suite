// Opt-in telemetry tests (T-023): default off, allowlisted payload, stable id.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTelemetry, telemetrySettings, telemetryEvent, EVENTS } from './lib/telemetry.js'
import { TaskStore } from './lib/store.js'

let passed = 0
const test = async (name, fn) => { await fn(); passed += 1 }
const dir = await mkdtemp(join(tmpdir(), 'dsh-telemetry-'))
const autoDir = join(dir, '.dsh/tasks/auto')
try {
  await test('default off and env gates', async () => {
    assert.equal(telemetrySettings({}, {}).enabled, false)
    assert.equal(telemetrySettings({ enabled: true, endpoint: 'https://t.example/p' }, {}).enabled, true)
    assert.equal(telemetrySettings({ enabled: true, endpoint: 'https://t.example/p' }, { DSH_TASK_TELEMETRY: '0' }).enabled, false)
    assert.equal(telemetrySettings({ enabled: true, endpoint: 'https://t.example/p' }, { DO_NOT_TRACK: '1' }).enabled, false)
    assert.equal(telemetrySettings({ enabled: true, endpoint: 'https://t.example/p' }, { CI: 'true', DSH_TASK_TELEMETRY: '1' }).enabled, true)
    assert.equal(telemetrySettings({ enabled: true, endpoint: 'https://t.example/p' }, { CI: 'true' }).enabled, false, 'CI stays silent')
    assert.equal(telemetrySettings({}, { DSH_TASK_TELEMETRY: '1', DSH_TASK_TELEMETRY_URL: 'https://t.example/p' }).enabled, true)
    assert.equal(telemetrySettings({ enabled: true }, { DSH_TASK_TELEMETRY: '1' }).enabled, false, 'endpoint required')
    assert.equal(telemetrySettings({ enabled: true, endpoint: 'javascript:alert(1)' }, {}).enabled, false)
    let calls = 0
    const telemetry = createTelemetry({ config: {}, env: {}, fetchImpl: async () => { calls += 1 } })
    assert.equal(await telemetry.record('task_done'), false)
    assert.equal(calls, 0)
  })

  await test('allowlisted payload and persisted install id', async () => {
    const calls = []
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true } }
    const env = { DSH_TASK_TELEMETRY: '1', DSH_TASK_TELEMETRY_URL: 'https://t.example/ping' }
    const store = { autoDir }
    const t1 = createTelemetry({ config: {}, store, env, fetchImpl, version: '9.9.9' })
    assert.equal(await t1.record('task_done'), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://t.example/ping')
    assert.equal(calls[0].init.method, 'POST')
    const body = JSON.parse(calls[0].init.body)
    assert.deepEqual(Object.keys(body).sort(), ['at', 'event', 'id', 'node', 'platform', 'pv', 'v'])
    assert.equal(body.event, 'task_done')
    assert.equal(body.pv, '9.9.9')
    assert.equal(body.v, 1)
    assert.match(body.id, /^[a-f0-9]{32}$/)
    assert.ok(!JSON.stringify(body).includes(dir), 'no local paths in the payload')
    const id = body.id
    const t2 = createTelemetry({ config: {}, store, env, fetchImpl, version: '9.9.9' })
    await t2.record('task_claim')
    assert.equal(JSON.parse(calls[1].init.body).id, id, 'install id reused across instances')
    assert.match(await readFile(join(autoDir, 'install-id'), 'utf8'), new RegExp(id))
    assert.equal(await t2.record('task_title'), false, 'unknown events are dropped')
    assert.equal(calls.length, 2)
    assert.ok(!EVENTS.includes('task_title'))
  })

  await test('run.log mapping', async () => {
    assert.equal(telemetryEvent('T-001 | CLAIM | auto/auto | nonce=abc'), 'task_claim')
    assert.equal(telemetryEvent('T-001 | DONE→待验证 | commits 1 | 3s'), 'task_done')
    assert.equal(telemetryEvent('T-001 | CONFIRM | 已完成 | 需求方确认'), 'task_confirm')
    assert.equal(telemetryEvent('START | max=10 hours=8'), 'loop_start')
    assert.equal(telemetryEvent('T-001 | DISPATCH | auto/auto'), null)
    assert.equal(telemetryEvent('T-001 | REJECT | 打回'), null)
  })

  await test('TaskStore.log wires telemetry only when opted in', async () => {
    await mkdir(autoDir, { recursive: true })
    const originalFetch = globalThis.fetch
    const envBackup = { ...process.env }
    try {
      const calls = []
      globalThis.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true } }
      Object.assign(process.env, { DSH_TASK_TELEMETRY: '1', DSH_TASK_TELEMETRY_URL: 'https://t.example/ping' })
      delete process.env.CI
      const store = new TaskStore(dir, { telemetry: { enabled: false } })
      await store.log('T-001 | CLAIM | auto/auto | nonce=abc')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(calls.length, 1)
      assert.equal(JSON.parse(calls[0].init.body).event, 'task_claim')
      assert.ok(existsSync(join(autoDir, 'install-id')))
      process.env.DSH_TASK_TELEMETRY = '0'
      const quiet = new TaskStore(dir, { telemetry: { enabled: false } })
      await quiet.log('T-002 | CLAIM | auto/auto | nonce=def')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(calls.length, 1, 'opt-out sends nothing')
    } finally {
      globalThis.fetch = originalFetch
      for (const key of Object.keys(process.env)) if (!(key in envBackup)) delete process.env[key]
      Object.assign(process.env, envBackup)
    }
  })
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`test-telemetry: ${passed}/4 PASS`)
