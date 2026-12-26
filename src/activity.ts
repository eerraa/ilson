// Local operator CLI. Only project display fields, never raw log entries or command arguments.
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { hash, homePath } from './state.ts'
import { codes, schemas } from './worker/protocol.ts'
import { display } from './inventory.ts'
import { requestStop, taskSnapshot } from './task-monitor.ts'

type Row = { time: string, agent: string, event: string, result: string, ms?: number, connection?: string, chat?: string, source?: string, ref?: string }
const allowed = new Set<string>(['ok', 'cancelled', ...codes])
const events = new Set([
  'Listening', 'Engine shut down', 'Router exited', 'Supervisor failed', 'Router startup failed',
  'Supervisor lost, restarting',
  'Router port already in use', 'Router port unavailable', 'Unsupported database format',
  'Missing public URL', 'Issuer mismatch', 'Invalid configuration',
  'Supervisor shutdown poll failed, retrying', 'Shutdown state unavailable, stopping engine',
  'Router shutdown poll failed, retrying', 'Router state unavailable, ending workers',
  'Could not write agent log', 'Could not write probe log', 'Agent log unavailable at shutdown',
])

function project(data: string, engine: boolean, details: boolean): Row | undefined {
  const r = JSON.parse(data)
  if (typeof r?.time !== 'string' || !Number.isFinite(Date.parse(r.time))) return
  const time = new Date(r.time).toISOString()
  const agent = engine ? 'ilson' : typeof r.agent === 'string' && /^[a-z0-9-]{1,40}$/.test(r.agent) ? display(r.agent) : '—'
  if (r.lostRows) return { time, agent, event: 'Log overflow', result: 'warning' }
  if (engine) {
    const event = events.has(r.event) ? r.event : 'Engine event'
    return { time, agent, event, result: event === 'Listening' || event === 'Engine shut down' ? 'ok' : 'notice' }
  }
  if (r.event === 'worker ended') return { time, agent, event: 'Worker ended', result: 'notice' }
  const event = typeof r.tool === 'string' && Object.hasOwn(schemas, r.tool) ? r.tool : 'Other call'
  const result = allowed.has(r.code) ? r.code : 'unknown'
  return { time, agent, event, result, ms: Number.isSafeInteger(r.durationMs) && r.durationMs >= 0 &&
    r.durationMs <= 2147483647 ? r.durationMs : undefined,
    ...(details && { connection: typeof r.connection === 'string' ? hash(r.connection).slice(0, 12) : '—',
      chat: typeof r.caller === 'string' && /^[0-9a-f]{12}$/.test(r.caller) ? r.caller.slice(0, 6) : undefined,
      ref: typeof r.ref === 'string' && /^[a-zA-Z0-9_-]{8}$/.test(r.ref) ? r.ref : undefined,
      source: r.fromScript === true ? 'inner' : 'call' }) }
}

export function activity(root: string, details = false) {
  const files: { path: string, modified: number, engine: boolean }[] = []
  const rows: Row[] = []
  let skipped = 0
  function generations(base: string, engine: boolean) {
    for (const suffix of ['', '.1', '.2']) {
      const path = base + suffix
      try {
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat?.isFile() && stat.size) files.push({ path, modified: stat.mtimeMs, engine })
      } catch { skipped++ }
    }
  }
  function directories(path: string) {
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return []
      return readdirSync(path, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(path, d.name))
    } catch { skipped++; return [] }
  }
  if (!details) {
    generations(join(root, 'engine.jsonl'), true)
    generations(join(root, 'engine-fallback.jsonl'), true)
  }
  for (const connection of directories(join(root, 'agents'))) {
    for (const agent of directories(connection)) generations(join(agent, 'log.jsonl'), false)
  }
  // Bound work even with years of retired agents. Ignore fragments at both ends.
  for (const { path, engine } of files.sort((a, b) => b.modified - a.modified).slice(0, 100)) {
    try {
      const file = openSync(path, 'r')
      try {
        const size = fstatSync(file).size
        const buffer = Buffer.alloc(Math.min(size, 65536))
        const bytes = readSync(file, buffer, 0, buffer.length, size - buffer.length)
        const lines = buffer.toString('utf8', 0, bytes).split('\n')
        lines.pop()
        if (size > buffer.length) lines.shift()
        for (const line of lines.slice(-100)) {
          try {
            const row = project(line, engine, details)
            if (!row || (details && row.event === 'Log overflow')) skipped++
            else if (!details || row.source) rows.push(row)
          } catch { skipped++ }
        }
      } finally { closeSync(file) }
    } catch { skipped++ }
  }
  return { rows: rows.sort((a, b) => b.time.localeCompare(a.time)).slice(0, details ? 500 : 100), skipped }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (!args.length) console.log(JSON.stringify(activity(homePath())))
  else if (args.length === 1 && args[0] === 'inspect') {
    console.log(JSON.stringify({ ...activity(homePath(), true), ...taskSnapshot() }))
  } else if (args.length === 1 && args[0] === 'stop') {
    const key = JSON.parse(readFileSync(0, 'utf8')).key
    console.log(JSON.stringify({ accepted: typeof key === 'string' && requestStop(key) }))
  } else process.exitCode = 1
}
