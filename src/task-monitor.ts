// Local-only task control. No job IDs, command lines or worker IPC addresses in the table.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { explained, hash, hasTable, homePath, routerStatus, transaction } from './state.ts'
import { display } from './inventory.ts'

const keyPattern = /^[a-zA-Z0-9_-]{43}$/
const results = ['ok', 'failed', 'timed_out', 'cancelled', 'failed_to_start', 'unknown'] as const
export type TaskResult = typeof results[number]
type Owner = { incarnation: string, grant: { connection: string, agent: string } }
type Kind = 'pc_exec' | 'pc_code'
type Task = {
  key: string, ref: string, ownerId: string, connection: string, agent: string, tool: Kind, target: string, started: number,
  ended?: number, result?: TaskResult
}
type Live = { task: Task, owner: Owner, stop: () => void, sent: boolean, since: number }

// A replay can return the same job after a restart. This display value never selects a task.
export const taskRef = (id: string) => hash(id).slice(0, 8)

function label(value: string) {
  const parts = value.split('.')
  return parts.length === 2 && parts.every(p => display(p) !== '—') ? value : ''
}

// The rowid keeps the order of completion: the PC clock can be corrected, and then says nothing about it.
const last = '(SELECT max(rowid)+1 FROM manager_tasks)'

// Also used by managed admission to count jobs before the next monitor heartbeat.
export const taskKey = (boot: string, incarnation: string, tool: Kind, id: string) =>
  hash(JSON.stringify([boot, incarnation, tool, id]))

export function taskMonitor(db: DatabaseSync, boot: string, now: () => number) {
  const generation = hash(boot)
  const live = new Map<string, Live>()
  const changed = new Map<string, Task>()
  const keyOf = (owner: Owner, tool: Kind, id: string) => taskKey(boot, owner.incarnation, tool, id)
  let initialized = false

  function start(owner: Owner, tool: Kind, id: string, stop: () => void, target = '') {
    const key = keyOf(owner, tool, id)
    const task = { key, ref: taskRef(id), ownerId:owner.grant.connection, connection: hash(owner.grant.connection).slice(0, 12), agent: display(owner.grant.agent),
      tool, target: label(target), started: now() }
    live.set(key, { task, owner, stop, sent: false, since: performance.now() })
    changed.set(key, task)
  }
  function complete(key: string, result: TaskResult) {
    const item = live.get(key)
    if (!item) return
    live.delete(key)
    // The PC clock can be corrected meanwhile. Only the start then moves with it, never the measured time.
    const ended = now(), started = ended - Math.round(performance.now() - item.since)
    changed.delete(key) // to the end, for the order of completion
    changed.set(key, { ...item.task, started, ended, result: results.includes(result) ? result : 'unknown' })
  }
  function finish(owner: Owner, tool: Kind, id: string, result: TaskResult) {
    complete(keyOf(owner, tool, id), result)
  }
  // Returns how many running tasks ended with an unknown result.
  function lost(owner: Owner) {
    let count = 0
    for (const [key, item] of live) if (item.owner === owner) { complete(key, 'unknown'); count++ }
    return count
  }

  // Batch writes on the router heartbeat. Never dispatch a cancellation from a DB-supplied job ID.
  function sync() {
    try {
      if (!initialized || changed.size) {
        transaction(db, () => {
          if (!initialized) {
            db.exec(`CREATE TABLE IF NOT EXISTS manager_tasks (
              key TEXT PRIMARY KEY, ref TEXT, generation TEXT, connection TEXT, agent TEXT, tool TEXT, target TEXT,
              started INTEGER, ended INTEGER, result TEXT, requested INTEGER DEFAULT 0
            ) STRICT`)
            db.exec('CREATE TABLE IF NOT EXISTS manager_epoch (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT) STRICT')
            db.prepare('INSERT OR REPLACE INTO manager_epoch VALUES (1,?)').run(generation)
            // Also repair orphaned rows if an extended outage forced us to drop buffered completions. Nobody measured their time.
            const orphan = db.prepare(`UPDATE manager_tasks SET result='unknown',started=NULL,ended=?,rowid=${last} WHERE key=?`)
            for (const row of db.prepare('SELECT key FROM manager_tasks WHERE ended IS NULL').all()) {
              if (!live.has(String(row.key))) orphan.run(now(), row.key!)
            }
          }
          const write = db.prepare(`INSERT INTO manager_tasks
            (key,ref,generation,connection,agent,tool,target,started,ended,result) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(key) DO UPDATE SET started=excluded.started,ended=excluded.ended,result=excluded.result,rowid=${last}`)
          // Buffered finishes can arrive after deletion. Never recreate deleted history.
          const exists = db.prepare('SELECT 1 FROM connections WHERE id=?')
          for (const task of changed.values()) {
            if (!exists.get(task.ownerId)) continue
            write.run(task.key, task.ref, generation, task.connection, task.agent, task.tool, task.target,
              task.started, task.ended ?? null, task.result ?? null)
          }
          db.exec(`DELETE FROM manager_tasks WHERE key IN
            (SELECT key FROM manager_tasks WHERE ended IS NOT NULL ORDER BY rowid DESC LIMIT -1 OFFSET 500)`)
        })
        initialized = true
        changed.clear()
      }
      if (!live.size) return
      for (const row of db.prepare('SELECT key FROM manager_tasks WHERE generation=? AND ended IS NULL AND requested=1').all(generation)) {
        const item = live.get(String(row.key))
        if (!item || item.sent) continue
        item.stop()
        item.sent = true
      }
    } catch {
      initialized = false
      // Monitoring must never terminate workers. Bound the backlog even during a prolonged write failure.
      if (changed.size > live.size + 500) {
        for (const [key, task] of changed) {
          if (task.ended !== undefined) changed.delete(key)
          if (changed.size <= live.size + 500) break
        }
      }
    }
  }
  // In-memory starts and finishes also cover the interval before the next database heartbeat.
  function active(owner: Owner) {
    for (const item of live.values()) if (item.owner === owner) return true
    return false
  }
  return { start, finish, lost, sync, active }
}

function activeGeneration(db: DatabaseSync, time = Date.now()) {
  const router = routerStatus(db, time)
  if (!router?.live || !hasTable(db, 'manager_epoch'))
    return null
  const generation = hash(router.boot)
  return db.prepare('SELECT generation FROM manager_epoch WHERE id=1').get()?.generation === generation ? generation : null
}

// Read within the same transaction as the connection and grants being reviewed.
export function connectionTasks(db: DatabaseSync, connection: string, time: number) {
  const generation = activeGeneration(db, time)
  if (!generation || !hasTable(db, 'manager_tasks'))
    return { available:false, tasks:[], revision:null, generation:null }
  const rows = db.prepare(`SELECT key,ref,agent,tool,started,requested FROM manager_tasks
    WHERE generation=? AND connection=? AND ended IS NULL ORDER BY started,key`).all(generation, connection)
  const tasks = rows.map(row => {
    if (!/^[a-zA-Z0-9_-]{8}$/.test(String(row.ref)) || !['pc_exec','pc_code'].includes(String(row.tool)))
      throw new Error()
    return { ref:row.ref, agent:display(String(row.agent)), tool:row.tool, started:row.started, requested:!!row.requested }
  })
  // The router writes task rows on its one-second heartbeat, so a task that has just started can be missing here.
  return { available:true, tasks, revision:hash(JSON.stringify([generation, rows])), generation }
}

export function taskSnapshot() {
  const file = join(homePath(), 'state.db')
  if (!existsSync(file)) return { available: false, tasks: [] }
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 })
  try {
    db.exec('BEGIN')
    if (!hasTable(db, 'manager_tasks'))
      return { available: false, tasks: [] }
    const generation = activeGeneration(db)
    const tasks = db.prepare('SELECT * FROM manager_tasks ORDER BY coalesce(ended,started) DESC,rowid DESC').all().map(r => {
      if (!keyPattern.test(String(r.key)) || !/^[a-zA-Z0-9_-]{8}$/.test(String(r.ref)) || !/^[a-zA-Z0-9_-]{12}$/.test(String(r.connection)) ||
          !['pc_exec', 'pc_code'].includes(String(r.tool))) throw new Error()
      const running = r.ended === null && r.generation === generation && generation !== null
      const result = running ? (r.requested ? 'requested' : 'running') :
        r.ended !== null && results.includes(r.result as TaskResult) ? r.result : 'unknown'
      return { time: new Date(Number(r.ended ?? r.started)).toISOString(), connection: String(r.connection),
        agent: display(String(r.agent)), event: String(r.tool), target: label(String(r.target)), result,
        source: 'task', ref: String(r.ref), key: running ? String(r.key) : undefined,
        requested: !!r.requested, ms: r.ended === null || r.started === null ? undefined : Math.max(0, Number(r.ended) - Number(r.started)) }
    })
    return { available: generation !== null, tasks }
  } catch (error) { throw explained(db, error) } finally { db.close() }
}

export function requestStop(key: string) {
  const file = join(homePath(), 'state.db')
  if (!keyPattern.test(key) || !existsSync(file)) return false
  const db = new DatabaseSync(file, { timeout: 2000 })
  try {
    return transaction(db, () => {
      const generation = activeGeneration(db)
      if (!generation) return false
      return db.prepare(`UPDATE manager_tasks SET requested=1 WHERE key=? AND generation=?
        AND ended IS NULL AND requested=0`).run(key, generation).changes === 1
    })
  } finally { db.close() }
}
