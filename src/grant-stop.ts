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
import { agentPattern } from './grants.ts'
import { routerStatus, transaction } from './state.ts'

export const stopReason = 'stopped by owner'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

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

function result(db: DatabaseSync, connection: string, agent: string, time: number, settledOnly = false): Result | undefined {
  const row = db.prepare('SELECT * FROM grant_stops WHERE connection=? AND agent=?').get(connection, agent) as StopRow | undefined
  const grant = db.prepare('SELECT ended FROM grants WHERE connection=? AND agent=?').get(connection, agent)
  const router = routerStatus(db, time)
  const confirmed = !!row && !!router && router.live && row.acked === row.requested && !!row.drained && row.ack_boot === router.boot
  if (settledOnly && !confirmed) return
  // Until confirmed, work accepted under a router run may still be running or may have run.
  const uncertain = !!row?.uncertain || (!confirmed && row?.boot != null)
  return { connection, agent, ended: !!grant?.ended, drained: confirmed, uncertain }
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
  if (!connection || !uuid.test(connection) || !agent || !agentPattern.test(agent) || rest.length !== 1 || rest[0] !== '--json' ||
      !Number.isInteger(wait) || wait < 0 || wait > 10000) {
    throw new Error('Expected grant-stop <connection UUID> <agent> [--wait-ms 0..10000] --json')
  }
  const settled = request(db, connection, agent, now())
  if (settled) return JSON.stringify(settled)
  const until = performance.now() + wait
  for (;;) {
    const current = result(db, connection, agent, now())!
    if (current.drained || performance.now() >= until || !routerStatus(db, now())?.live) return JSON.stringify(current)
    await delay(50)
  }
}
