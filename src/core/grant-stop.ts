// Owner command that permanently ends one participant and waits briefly for the
// live router to confirm that no worker or active call of that grant remains.
//
// Request and acknowledgement meet in grant_stops. The CLI ends the grant and
// raises `requested` in one write transaction, so permission() refuses new work
// from that commit on. The router ends the worker and writes `acked` with
// `drained` only for its own run. `boot` names the router run that was live at the
// first unsettled request; a different run cannot account for that run's work.
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { agentPattern, connectionPattern } from '../grants.ts'
import { workHooks } from './work.ts'
import { engineLog } from '../log.ts'
import { hasTable, routerStatus, transaction } from '../state.ts'

export const stopReason = 'stopped by owner'

export type StopRow = {
  connection: string, agent: string, requested: number, since: number, boot: string | null,
  acked: number, ack_boot: string | null, drained: number, uncertain: number
}

export function grantStopTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS grant_stops (
    connection TEXT NOT NULL, agent TEXT NOT NULL, requested INTEGER NOT NULL, since INTEGER NOT NULL,
    boot TEXT, acked INTEGER NOT NULL DEFAULT 0, ack_boot TEXT, drained INTEGER NOT NULL DEFAULT 0,
    uncertain INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(connection, agent)) STRICT`)
}

// Router side. Rows that a live router has not yet confirmed as drained for the current request.
export function openStops(db: DatabaseSync) {
  return db.prepare('SELECT * FROM grant_stops WHERE NOT drained OR acked<requested').all() as StopRow[]
}

// A row written for a newer request is left for the next acknowledgement.
// `uncertain` never clears. `boot` clears once a run confirms the drain.
export function acknowledge(db: DatabaseSync, row: StopRow, boot: string, drained: boolean, uncertain: boolean) {
  db.prepare(`UPDATE grant_stops SET acked=?, ack_boot=?, drained=?, uncertain=(uncertain OR ?),
    boot=CASE WHEN ? THEN NULL ELSE boot END WHERE connection=? AND agent=? AND requested=?`)
    .run(row.requested, boot, +drained, +uncertain, +drained, row.connection, row.agent, row.requested)
}

type Result = { connection: string, agent: string, ended: boolean, drained: boolean, uncertain: boolean }

// Only an end for good counts. A grant ended by expiry alone can still be renewed.
const endedForGood = (grant: Record<string, unknown> | undefined) => !!grant?.ended && grant.reason !== 'expired'

// The one rule for grant-stop and grant-stops. Drained only once the live router confirmed
// the latest request for its own run. Until then, work accepted under a router run may still
// be running or may have run. No command is presumed harmless, not even a read-only wait.
function outcome(row: StopRow | undefined, router: ReturnType<typeof routerStatus>) {
  const drained = !!row && !!router && router.live && row.acked === row.requested && !!row.drained && row.ack_boot === router.boot
  return { drained, uncertain: !!row?.uncertain || (!drained && row?.boot != null) }
}

function result(db: DatabaseSync, connection: string, agent: string, time: number, settledOnly = false): Result | undefined {
  const row = db.prepare('SELECT * FROM grant_stops WHERE connection=? AND agent=?').get(connection, agent) as StopRow | undefined
  const grant = db.prepare('SELECT ended, reason FROM grants WHERE connection=? AND agent=?').get(connection, agent)
  const { drained, uncertain } = outcome(row, routerStatus(db, time))
  if (settledOnly && !drained) return
  return { connection, agent, ended: endedForGood(grant), drained, uncertain }
}

export function readGrantStopStatus(db: DatabaseSync, connection: string, agent: string, time: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='grant_stops'").get() ||
      !db.prepare('SELECT 1 FROM grant_stops WHERE connection=? AND agent=? AND requested>0').get(connection, agent)) return null
  return result(db, connection, agent, time)!
}

// The commit. Ends the grant for good unless it already ended for a non-renewable reason.
// A grant ended only by expiry stays renewable, so it is ended again here.
function request(db: DatabaseSync, connection: string, agent: string, time: number) {
  return transaction(db, () => {
    grantStopTable(db)
    const grant = db.prepare('SELECT ended, reason FROM grants WHERE connection=? AND agent=?').get(connection, agent)
    if (!grant) throw new Error('Unknown grant')
    // Repeated stop after a confirmed drain under the same live run: nothing can start again.
    const settled = result(db, connection, agent, time, true)
    if (settled && grant.ended && grant.reason !== 'expired') return settled
    if (!grant.ended || grant.reason === 'expired') {
      db.prepare('UPDATE grants SET ended=1, reason=? WHERE connection=? AND agent=?').run(stopReason, connection, agent)
    }
    const router = db.prepare('SELECT boot, heartbeat FROM router').get() as { boot: string, heartbeat: number } | undefined
    // A run that has not shut down cleanly may still hold workers, even if its heartbeat is stale.
    const running = router && router.heartbeat > 0 ? router.boot : null
    const wall = Date.now()
    db.prepare(`INSERT INTO grant_stops (connection, agent, requested, since, boot) VALUES (?,?,1,?,?)
      ON CONFLICT(connection, agent) DO UPDATE SET requested=requested+1,
        since=CASE WHEN drained AND acked=requested THEN excluded.since ELSE since END,
        boot=CASE WHEN drained AND acked=requested THEN excluded.boot ELSE boot END`)
      .run(connection, agent, wall, running)
    return undefined
  })
}

export async function grantStop(db: DatabaseSync, args: string[], now: () => number, waitMs = 2000) {
  const [connection, agent, ...rest] = args
  let wait = waitMs
  if (rest[0] === '--wait-ms') {
    wait = Number(rest[1])
    rest.splice(0, 2)
  }
  if (!connection || !connectionPattern.test(connection) || !agent || !agentPattern.test(agent) || rest.length !== 1 || rest[0] !== '--json' ||
      !Number.isInteger(wait) || wait < 0 || wait > 10000) {
    throw new Error('Expected grant-stop <connection UUID> <agent> [--wait-ms 0..10000] --json')
  }
  const settled = request(db, connection, agent, now())
  // The owner stop has already committed. An unavailable outbox cannot undo it.
  try {
    transaction(db, () => {
      const time = now()
      if (hasTable(db, 'managed_bindings')) workHooks().reconcile(db, time)
    })
  } catch { engineLog('Managed grant stop reconciliation deferred') }
  if (settled) return JSON.stringify(settled)
  const until = performance.now() + wait
  for (;;) {
    const current = result(db, connection, agent, now())!
    if (current.drained || performance.now() >= until || !routerStatus(db, now())?.live) return JSON.stringify(current)
    await delay(50)
  }
}

// A consistent snapshot without the write lock. SQLite refuses any write while it is open.
function snapshot<T>(db: DatabaseSync, read: () => T): T {
  db.exec('PRAGMA query_only=ON')
  try {
    db.exec('BEGIN')
    try { return read() } finally { if (db.isTransaction) db.exec('COMMIT') }
  } finally { db.exec('PRAGMA query_only=OFF') }
}

// Owner command that rereads earlier grant-stop requests of several participants of one
// connection, in argument order. It writes nothing: no new request, no grant change, no table.
// Each answer is what grant-stop would report for that already stopped grant now. The whole
// batch is refused unless every listed agent has a grant and a stored stop request on exactly
// this connection, so a participant that was never stopped is never reported as settled.
export function grantStops(db: DatabaseSync, args: string[], now: () => number) {
  const [connection, ...rest] = args
  const agents = rest.slice(0, -1)
  if (!connection || !connectionPattern.test(connection) || rest.at(-1) !== '--json' || !agents.length ||
      !agents.every(agent => agentPattern.test(agent)) || new Set(agents).size !== agents.length) {
    throw new Error('Expected grant-stops <connection UUID> <agent> [<agent> ...] --json')
  }
  return JSON.stringify(snapshot(db, () => {
    // A home where no stop was ever requested has no table. Creating it would be a write.
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='grant_stops'").get()
    const stops = table ? db.prepare('SELECT * FROM grant_stops WHERE connection=? AND agent=?') : undefined
    const grants = db.prepare('SELECT ended, reason FROM grants WHERE connection=? AND agent=?')
    const router = routerStatus(db, now())
    return agents.map((agent): Result => {
      const grant = grants.get(connection, agent)
      if (!grant) throw new Error('Unknown grant: ' + agent)
      const row = stops?.get(connection, agent) as StopRow | undefined
      if (!row || row.requested < 1) throw new Error('No stop request: ' + agent)
      return { connection, agent, ended: endedForGood(grant), ...outcome(row, router) }
    })
  }))
}
