// Collector tests (T-023): allowlist, no-IP storage, rate limits, stats auth.
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTelemetryServer, EVENTS } from './server.mjs'

let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    console.log(`FAIL  ${name} :: ${error?.message ?? error}`)
    process.exitCode = 1
  }
}

const dir = await mkdtemp(join(tmpdir(), 'dsh-telemetry-server-'))
const base = '2026-12-20T10:00:00.000Z'
let clock = Date.parse(base)
const now = () => clock

const app = createTelemetryServer({ dir, statsToken: 'secret-token', retentionDays: 30, now })
const address = await app.listen(0, '127.0.0.1')
const root = `http://127.0.0.1:${address.port}`

const payload = (over = {}) => ({
  v: 1,
  event: 'task_done',
  id: 'a'.repeat(32),
  pv: '1.11.0',
  platform: 'darwin',
  node: '24',
  at: '2026-12-20',
  ...over,
})

const post = (body, headers = {}) => fetch(`${root}/v1/ping`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

try {
  await test('healthz is open, unknown route is 404, wrong method 405', async () => {
    const health = await fetch(`${root}/healthz`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { ok: true })
    assert.equal((await fetch(`${root}/nope`)).status, 404)
    assert.equal((await fetch(`${root}/v1/ping`)).status, 405)
  })

  await test('accepts an allowlisted event and returns 204', async () => {
    const res = await post(payload())
    assert.equal(res.status, 204)
    assert.equal(await res.text(), '')
  })

  await test('rejects off-allowlist events and malformed bodies', async () => {
    assert.equal((await post(payload({ event: 'task_title' }))).status, 400)
    assert.equal((await post(payload({ v: 2 }))).status, 400)
    assert.equal((await post(payload({ id: 'not-a-hex-id' }))).status, 400)
    assert.equal((await post(payload({ pv: 'latest' }))).status, 400)
    assert.equal((await post(payload({ platform: 'Darwin 24.0' }))).status, 400)
    assert.equal((await post(payload({ node: '24.9' }))).status, 400)
    assert.equal((await post(payload({ at: '2026/12/20' }))).status, 400)
    assert.equal((await post('not json')).status, 400)
    assert.equal((await post(JSON.stringify([]))).status, 400)
    assert.equal((await post('x'.repeat(4096))).status, 413)
    for (const event of EVENTS) assert.equal((await post(payload({ event, id: 'b'.repeat(32) }))).status, 204, event)
  })

  await test('stored rows carry no IP, headers, paths or task data', async () => {
    const text = await readFile(join(dir, '2026-12-20.jsonl'), 'utf8')
    const rows = text.trim().split('\n').map(line => JSON.parse(line))
    assert.ok(rows.length >= 1)
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['at', 'e', 'id', 'node', 'os', 'pv', 't'])
      assert.ok(!JSON.stringify(row).includes('127.0.0.1'), 'no client address')
      assert.ok(!JSON.stringify(row).includes(dir), 'no local paths')
      assert.ok(!('ip' in row) && !('ua' in row))
    }
    const install = rows.find(row => row.e === 'install')
    assert.ok(install, 'the allowlist sweep posted one install event')
    assert.deepEqual(Object.keys(install).sort(), ['at', 'e', 'id', 'node', 'os', 'pv', 't'])
  })

  await test('per-IP limiter rejects bursts across ids', async () => {
    clock += 60 * 1000 // fresh minute window, otherwise earlier posts count
    const results = []
    for (let i = 0; i < 130; i += 1) {
      results.push((await post(payload({ id: i.toString(16).padStart(32, '0') }))).status)
    }
    assert.ok(results.includes(429), 'burst must be limited')
    assert.equal(results.filter(status => status === 204).length, 120)
  })

  await test('per-install-id limiter is independent of IP', async () => {
    clock += 60 * 1000 // new minute window for the IP limiter
    const id = 'c'.repeat(32)
    const results = []
    for (let i = 0; i < 65; i += 1) results.push((await post(payload({ id }))).status)
    assert.equal(results.filter(status => status === 204).length, 60)
    assert.equal(results.at(-1), 429)
  })

  await test('stats needs the bearer token and aggregates without ids', async () => {
    assert.equal((await fetch(`${root}/stats`)).status, 401)
    const wrong = await fetch(`${root}/stats`, { headers: { authorization: 'Bearer nope' } })
    assert.equal(wrong.status, 401)
    const ok = await fetch(`${root}/stats?days=7`, { headers: { authorization: 'Bearer secret-token' } })
    assert.equal(ok.status, 200)
    const body = await ok.json()
    // days=7 → window starts six days before the current UTC day.
    assert.equal(body.from, '2026-12-14')
    assert.equal(body.to, '2026-12-20')
    assert.ok(body.total > 0)
    assert.ok(body.events.task_done >= 1)
    assert.ok(body.versions['1.11.0'] >= 1)
    assert.ok(!JSON.stringify(body).includes('a'.repeat(32)), 'aggregates never expose install ids')
  })

  await test('stats without a configured token is closed', async () => {
    const open = createTelemetryServer({ dir: join(dir, 'other'), now })
    const addr = await open.listen(0, '127.0.0.1')
    const res = await fetch(`http://127.0.0.1:${addr.port}/stats`)
    assert.equal(res.status, 403)
    await open.close()
  })

  await test('retention prunes only expired day files', async () => {
    await writeFile(join(dir, '2026-01-01.jsonl'), '{"e":"install"}\n')
    await writeFile(join(dir, 'notes.txt'), 'keep me\n')
    await app.prune(Date.parse(base))
    const files = await readdir(dir)
    assert.ok(!files.includes('2026-01-01.jsonl'), 'old day file removed')
    assert.ok(files.includes('2026-12-20.jsonl'), 'current day kept')
    assert.ok(files.includes('notes.txt'), 'non-day files untouched')
  })
  await test('the real plugin client posts to this collector end to end', async () => {
    // Guards the client/server contract: if either side changes a field name or the
    // allowlist, this breaks instead of silently dropping every event in production.
    const { createTelemetry } = await import('../../lib/telemetry.js')
    const autoDir = join(dir, 'auto')
    clock += 60 * 1000
    const telemetry = createTelemetry({
      config: {},
      store: { autoDir },
      env: { DSH_TASK_TELEMETRY: '1', DSH_TASK_TELEMETRY_URL: `${root}/v1/ping` },
      version: '1.11.0',
    })
    assert.equal(telemetry.settings.enabled, true)
    const before = await (await fetch(`${root}/stats?days=1`, { headers: { authorization: 'Bearer secret-token' } })).json()
    for (const event of EVENTS) assert.equal(await telemetry.record(event), true, event)
    const after = await (await fetch(`${root}/stats?days=1`, { headers: { authorization: 'Bearer secret-token' } })).json()
    assert.equal(after.total - before.total, EVENTS.length, 'every allowlisted event landed')
    for (const event of EVENTS) {
      assert.equal(after.events[event] - (before.events[event] || 0), 1, `missing ${event}`)
    }
  })
  await test('deploy kit keeps the privacy promise (no access log, localhost only)', async () => {
    const here = new URL('.', import.meta.url)
    const read = name => readFile(new URL(name, here), 'utf8')
    // Caddy: strip comments, then assert no `log` directive at all — a default access
    // log would write the client address to disk and falsify the README.
    const caddy = (await read('Caddyfile'))
      .split('\n')
      .filter(line => !/^\s*#/.test(line))
      .join('\n')
    assert.doesNotMatch(caddy, /^\s*log\b/m, 'Caddyfile must not enable an access log')
    assert.doesNotMatch(caddy, /\blog\s+output\b/, 'no access-log output directive')
    assert.match(caddy, /127\.0\.0\.1:8787/, 'proxies to the loopback collector')
    assert.match(caddy, /Strict-Transport-Security/, 'HTTPS only')
    // systemd: the unit must never bind a public interface.
    const unit = await read('dsh-task-telemetry.service')
    assert.match(unit, /--host 127\.0\.0\.1/)
    assert.doesNotMatch(unit, /--host 0\.0\.0\.0/)
    assert.match(unit, /EnvironmentFile=\/etc\/dsh-task-telemetry\.env/)
    assert.match(unit, /^NoNewPrivileges=yes$/m)
    assert.match(unit, /^ProtectSystem=strict$/m)
    assert.match(unit, /^ReadWritePaths=\/var\/lib\/dsh-task-telemetry$/m)
    // Env template must not ship a real token.
    assert.match(await read('telemetry.env.example'), /^STATS_TOKEN=$/m)
    // Deploy script: must generate a token, keep an existing one, and validate Caddy first.
    const deploy = await read('deploy.sh')
    assert.match(deploy, /openssl rand -hex 32/)
    assert.match(deploy, /保留现有 STATS_TOKEN/)
    assert.match(deploy, /caddy validate/)
    // README ships the nginx variant; it must disable access logging too.
    assert.match(await read('README.md'), /access_log off;/, 'nginx example must disable access logging')
  })
} finally {
  await app.close()
  await rm(dir, { recursive: true, force: true })
}

console.log(`test-telemetry-server: ${passed}/11 PASS`)
