#!/usr/bin/env node
/**
 * Opt-in telemetry collector for dsh-task-suite (T-023).
 *
 * Privacy contract (README → Privacy, and lib/telemetry.js): the payload carries
 * only `v / event / id / pv / platform / node / at`. This service stores exactly
 * that plus a server-received timestamp. It never stores or logs IP addresses,
 * headers, user agents, task titles, paths or session ids. Keep the reverse
 * proxy's access log off for this site (see Caddyfile / README).
 *
 * Routes
 *   POST /v1/ping   accept one allowlisted event → 204
 *   GET  /healthz   → 200 {"ok":true}
 *   GET  /stats     aggregates, requires `Authorization: Bearer $STATS_TOKEN`
 *
 * Storage: one JSONL file per UTC day under --dir, append-only.
 */
import { createServer } from 'node:http'
import { appendFile, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export const EVENTS = Object.freeze([
  'install', 'task_add', 'template_add', 'task_claim', 'task_done', 'task_confirm', 'loop_start',
])

const MAX_BODY = 2048
const DAY_MS = 24 * 60 * 60 * 1000

const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10)

function validPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'not an object'
  if (body.v !== 1) return 'unsupported v'
  if (!EVENTS.includes(body.event)) return 'event not allowlisted'
  if (typeof body.id !== 'string' || !/^[a-f0-9]{32}$/.test(body.id)) return 'bad install id'
  if (typeof body.pv !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,16})?$/.test(body.pv)) return 'bad plugin version'
  if (typeof body.platform !== 'string' || !/^[a-z0-9]{3,16}$/.test(body.platform)) return 'bad platform'
  if (typeof body.node !== 'string' || !/^\d{1,2}$/.test(body.node)) return 'bad node version'
  if (typeof body.at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.at)) return 'bad date'
  return ''
}

function send(res, status, body = '') {
  res.writeHead(status, {
    'content-type': body ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function readBody(req) {
  // Oversized bodies are drained, not destroyed: a killed socket turns a clean
  // 413 into a client-side network error.
  return new Promise((resolve, reject) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) { tooLarge = true; chunks.length = 0; return }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('too large'), { code: 413 }))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

/** Fixed-window counter; keys are kept in memory only and never persisted. */
function makeLimiter({ limit, windowMs }) {
  const hits = new Map()
  return function hit(key, nowMs) {
    const entry = hits.get(key)
    if (!entry || nowMs - entry.start >= windowMs) {
      hits.set(key, { start: nowMs, n: 1 })
      return true
    }
    entry.n += 1
    return entry.n <= limit
  }
}

/**
 * @param {object} opts
 * @param {string} opts.dir        data directory for daily JSONL
 * @param {string} [opts.statsToken] bearer token for /stats; empty disables it
 * @param {number} [opts.retentionDays] delete day files older than this (0 = keep)
 * @param {number} [opts.ipLimit]   requests per minute per client address
 * @param {number} [opts.idLimit]   requests per hour per install id
 * @param {() => number} [opts.now]
 */
export function createTelemetryServer({
  dir,
  statsToken = '',
  retentionDays = 180,
  ipLimit = 120,
  idLimit = 60,
  now = Date.now,
} = {}) {
  if (!dir) throw new Error('createTelemetryServer requires dir')
  const ipHit = makeLimiter({ limit: ipLimit, windowMs: 60 * 1000 })
  const idHit = makeLimiter({ limit: idLimit, windowMs: 60 * 60 * 1000 })
  let ready = null
  const ensureDir = () => {
    if (!ready) ready = mkdir(dir, { recursive: true })
    return ready
  }

  /** Only the first X-Forwarded-For hop, only in memory: never logged or stored. */
  function clientKey(req) {
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim()
    return req.socket.remoteAddress || 'unknown'
  }

  async function prune(nowMs) {
    if (!retentionDays) return
    const cutoff = utcDay(nowMs - retentionDays * DAY_MS)
    let files = []
    try { files = await readdir(dir) } catch { return }
    for (const name of files) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
      if (name.slice(0, 10) >= cutoff) continue
      try { await unlink(join(dir, name)) } catch {}
    }
  }

  async function stats(days, nowMs) {
    const from = utcDay(nowMs - (days - 1) * DAY_MS)
    const to = utcDay(nowMs)
    let files = []
    try { files = await readdir(dir) } catch {}
    const out = {
      from, to, total: 0,
      events: {}, byDay: {}, versions: {}, platforms: {}, nodes: {},
      installs: { total: 0, byDay: {} },
    }
    const installIds = new Set()
    for (const name of files.sort()) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
      const day = name.slice(0, 10)
      if (day < from || day > to) continue
      let text = ''
      try { text = await readFile(join(dir, name), 'utf8') } catch { continue }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { continue }
        out.total += 1
        out.events[row.e] = (out.events[row.e] || 0) + 1
        out.byDay[day] = out.byDay[day] || {}
        out.byDay[day][row.e] = (out.byDay[day][row.e] || 0) + 1
        out.versions[row.pv] = (out.versions[row.pv] || 0) + 1
        out.platforms[row.os] = (out.platforms[row.os] || 0) + 1
        out.nodes[row.node] = (out.nodes[row.node] || 0) + 1
        if (row.e === 'install' && typeof row.id === 'string') installIds.add(row.id)
      }
    }
    out.installs.total = installIds.size
    out.installs.byDay = Object.fromEntries(
      Object.entries(out.byDay).map(([day, counts]) => [day, counts.install || 0]),
    )
    return out
  }

  async function handlePing(req, res) {
    const nowMs = now()
    if (!ipHit(clientKey(req), nowMs)) return send(res, 429)
    let raw
    try {
      raw = await readBody(req)
    } catch (error) {
      return send(res, error?.code === 413 ? 413 : 400)
    }
    let body
    try { body = JSON.parse(raw) } catch { return send(res, 400) }
    const bad = validPayload(body)
    if (bad) return send(res, 400)
    if (!idHit(body.id, nowMs)) return send(res, 429)
    const row = {
      t: new Date(nowMs).toISOString(),
      e: body.event,
      id: body.id,
      pv: body.pv,
      os: body.platform,
      node: body.node,
      at: body.at,
    }
    try {
      await ensureDir()
      await appendFile(join(dir, `${utcDay(nowMs)}.jsonl`), `${JSON.stringify(row)}\n`)
    } catch {
      return send(res, 503)
    }
    return send(res, 204)
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    if (path === '/healthz') {
      if (req.method !== 'GET') return send(res, 405)
      return send(res, 200, JSON.stringify({ ok: true }))
    }
    if (path === '/v1/ping') {
      if (req.method !== 'POST') return send(res, 405)
      handlePing(req, res).catch(() => { try { send(res, 500) } catch {} })
      return
    }
    if (path === '/stats') {
      if (req.method !== 'GET') return send(res, 405)
      if (!statsToken) return send(res, 403)
      const auth = String(req.headers.authorization || '')
      if (auth !== `Bearer ${statsToken}`) return send(res, 401)
      const days = Math.min(180, Math.max(1, Number(url.searchParams.get('days')) || 7))
      stats(days, now()).then(out => send(res, 200, JSON.stringify(out, null, 2))).catch(() => send(res, 500))
      return
    }
    return send(res, 404)
  })

  return {
    server,
    async listen(port = 0, host = '127.0.0.1') {
      await ensureDir()
      await prune(now())
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, resolve)
      })
      return server.address()
    },
    async close() {
      await new Promise(resolve => server.close(resolve))
    },
    prune,
    stats,
  }
}

/** CLI: node server.mjs --dir /var/lib/dsh-task-telemetry --port 8787 */
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const arg = (name, fallback) => {
    const at = args.indexOf(`--${name}`)
    return at >= 0 && args[at + 1] ? args[at + 1] : fallback
  }
  const dir = arg('dir', process.env.TELEMETRY_DIR || join(process.cwd(), 'data'))
  const port = Number(arg('port', process.env.PORT || 8787))
  const host = arg('host', process.env.HOST || '127.0.0.1')
  const statsToken = process.env.STATS_TOKEN || ''
  const retentionDays = Number(arg('retention-days', process.env.RETENTION_DAYS || 180))
  const app = createTelemetryServer({ dir, statsToken, retentionDays })
  const address = await app.listen(port, host)
  console.log(`telemetry collector listening on http://${address.address}:${address.port} (dir=${dir})`)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => { await app.close(); process.exit(0) })
  }
  setInterval(() => { app.prune(Date.now()).catch(() => {}) }, 6 * 60 * 60 * 1000).unref()
}
