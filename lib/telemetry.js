// Opt-in, anonymous usage counters. Default OFF: nothing leaves the machine
// unless both an endpoint and an explicit opt-in are configured. Payloads carry
// only an event name, versions, platform, and a random install id — never task
// titles, prompts, paths, session ids, or IPs (the collector must not log IP).
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const EVENTS = ['install', 'task_add', 'template_add', 'task_claim', 'task_done', 'task_confirm', 'loop_start']

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const VERSION = readVersion()

function flag(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase())
}

function offFlag(value) {
  return ['0', 'false', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase())
}

/**
 * Resolve telemetry settings from config + environment.
 * Precedence: DO_NOT_TRACK > DSH_TASK_TELEMETRY > config.telemetry.enabled.
 * An endpoint is mandatory; without one nothing is ever sent.
 */
export function telemetrySettings(config = {}, env = process.env) {
  const c = config && typeof config === 'object' ? config : {}
  let endpoint = ''
  const raw = String(env.DSH_TASK_TELEMETRY_URL || c.endpoint || '').trim()
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' || url.protocol === 'http:') endpoint = url.toString()
  } catch {}
  let enabled = c.enabled === true
  if (flag(env.DSH_TASK_TELEMETRY)) enabled = true
  if (offFlag(env.DSH_TASK_TELEMETRY)) enabled = false
  if (flag(env.DO_NOT_TRACK)) enabled = false
  // CI stays silent unless explicitly forced with DSH_TASK_TELEMETRY=1.
  if (env.CI && !flag(env.DSH_TASK_TELEMETRY)) enabled = false
  if (!endpoint) enabled = false
  return { enabled, endpoint }
}

/** Map a run.log line to an allowlisted funnel event (or null). */
export function telemetryEvent(line) {
  const text = String(line ?? '')
  if (/^START\s*\|/.test(text)) return 'loop_start'
  if (/\|\s*CLAIM\s*\|/.test(text)) return 'task_claim'
  if (/\|\s*DONE→/.test(text)) return 'task_done'
  if (/\|\s*CONFIRM\s*\|/.test(text)) return 'task_confirm'
  return null
}

export function createTelemetry({ config = {}, store = null, env = process.env, fetchImpl = globalThis.fetch, version = VERSION } = {}) {
  const settings = telemetrySettings(config, env)
  const installIdPath = store ? join(store.autoDir, 'install-id') : ''
  let idPromise = null

  async function installId() {
    if (!installIdPath) return ''
    if (!idPromise) {
      idPromise = (async () => {
        try {
          const existing = (await readFile(installIdPath, 'utf8')).trim()
          if (/^[a-f0-9]{32}$/.test(existing)) return existing
        } catch {}
        const id = randomBytes(16).toString('hex')
        try {
          await mkdir(dirname(installIdPath), { recursive: true })
          await writeFile(installIdPath, `${id}\n`, { mode: 0o600 })
        } catch {}
        return id
      })()
    }
    return idPromise
  }

  async function record(event) {
    if (!settings.enabled || !settings.endpoint) return false
    if (!EVENTS.includes(event)) return false
    const id = await installId()
    if (!id) return false
    const payload = {
      v: 1,
      event,
      id,
      pv: version,
      platform: process.platform,
      node: process.versions.node.split('.')[0],
      at: new Date().toISOString().slice(0, 10),
    }
    try {
      if (typeof fetchImpl !== 'function') return false
      await fetchImpl(settings.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000),
      })
    } catch {}
    return true
  }

  return { settings, record, installId }
}
