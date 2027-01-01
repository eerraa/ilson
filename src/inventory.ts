import type { DatabaseSync } from 'node:sqlite'
import { isHostVerifier } from './core/grant-life.ts'
import { damaged, readPolicy } from './core/policy-store.ts'
import { Refused, withManagement } from './management-state.ts'
import { expired, verified, type ClockRow } from './grants.ts'
import { StartupError } from './core/owner-error.ts'
import { hash, type Ceiling } from './state.ts'
import { isCatalogProgram } from './worker/catalog-program.ts'
import { redact } from './worker/protocol.ts'

// Labels can be arbitrary operator input. Never forward paths, free text or credentials.
export function display(name: string) {
  return /^[\p{L}\p{N}_-]{1,40}$/u.test(name) && redact(name) === name &&
    !/^[0-9a-f-]{32,40}$/i.test(name) ? name : '—'
}

// What a client calls itself may hold spaces, as in "Claude Code", unlike the names given on this PC.
export function clientName(name: string) {
  return /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,59}$/u.test(name) && redact(name) === name && !/^[0-9a-f-]{32,}$/i.test(name) ? name : '—'
}

type GrantInfo = ClockRow & { ended: number, reason: string | null, programs: string, journal: number }

export function inventoryRows(db: DatabaseSync, time: number, only?: string) {
  // The owner manager can still inspect and revoke a specific connection.
  // Never include host-only grants in inventory shared with other products.
  const query = 'SELECT id,label,ceiling,activated,revoked FROM connections'
    + (only === undefined ? ' WHERE NOT ' + isHostVerifier('connections.id') : '')
  const connections = only === undefined ? db.prepare(query + ' ORDER BY rowid').all() :
    db.prepare(query + ' WHERE id=?').all(only)
  const grants = db.prepare(`SELECT connection,agent,write,commands,programs,created,expires,ended,reason,journal
    FROM grants WHERE connection=? ORDER BY rowid`)
  return connections.map(row => {
    const id = String(row.id)
    const ceiling: Ceiling = JSON.parse(String(row.ceiling))
    const policy = readPolicy(db,id)
    if (!Array.isArray(ceiling.folders) || !['none', 'named', 'all'].includes(ceiling.commands) ||
        typeof ceiling.write !== 'boolean') throw new Error()
    const state = row.revoked ? 'revoked' : row.activated ? 'active' : 'inactive'
    const catalogs: { label: string, agents: string[] }[] = []
    const named: typeof catalogs = []
    const assignments = new Map<string, string[]>()
    for (const program of ceiling.programs) {
      const catalog = isCatalogProgram(program)
      const agents: string[] = []
      assignments.set(program.name, agents)
      const list = catalog ? catalogs : named
      list.push({ label: display(catalog ? program.name.slice(8) : program.name), agents })
    }
    const items = (grants.all(id) as GrantInfo[]).map(g => {
      const agent = display(g.agent)
      const names: string[] = JSON.parse(g.programs)
      if (!Array.isArray(names) || !names.every(name => typeof name === 'string')) throw new Error()
      const status = g.ended ? (g.reason === 'expired' ? 'expired' : 'ended') :
        expired(db, g, time, false) ? 'expired' :
        state !== 'active' || policy || g.journal < 0 || !verified(db, g, names, ceiling) ? 'blocked' : 'issued'
      // Ended grants can reference an earlier program with the same name.
      if (status === 'issued' && g.commands !== 'none') {
        for (const name of names) assignments.get(name)?.push(agent)
      }
      return { agent, status, write: !!g.write, commands: g.commands, programs: names.length, expires: g.expires }
    })
    return { key: hash(id).slice(0, 12), label: display(String(row.label)), state,
      sandbox: policy?.sandbox ?? null, damaged: damaged(policy),
      folders: ceiling.folders.length, write: ceiling.write, commands: ceiling.commands,
      programs: ceiling.programs.length, grants: items, catalogs, named }
  })
}

// The ordinary listings sweep stale connections and persist clock changes.
// Do not initialize an absent database, inspect project folders or open manifests here.
function readOnly<T>(read: (db: DatabaseSync) => T): T | 'uninitialized' {
  try {
    return withManagement(false, 'inactive', read)
  } catch (error) {
    if (error instanceof Refused && error.message === 'uninitialized') return 'uninitialized'
    throw error instanceof StartupError ? error : new Error('Cannot read ilson inventory')
  }
}

export function inventory(now: () => number) {
  const rows = readOnly(db => inventoryRows(db, now()))
  if (rows === 'uninitialized') {
    // Never let a missing database masquerade as a successful empty list.
    throw Object.assign(new Error('Cannot read ilson inventory'), { code: 'uninitialized' })
  }
  return rows
}

// Display names may be masked. Check exact names locally, including ordinary programs.
// A short display key is only for preflight, never authorization to modify a connection.
export function checkCatalogTarget(key: string, label: string, replacing = false) {
  return readOnly(db => {
    const matches = db.prepare(`SELECT id,activated,revoked,ceiling FROM connections
      WHERE NOT ${isHostVerifier('connections.id')}`).all()
      .filter(row => hash(String(row.id)).slice(0, 12) === key)
    const [row] = matches
    if (matches.length !== 1 || !row?.activated || row.revoked) return 'inactive'
    const ceiling: Ceiling = JSON.parse(String(row.ceiling))
    if (ceiling.commands !== 'named' && ceiling.commands !== 'all') return 'restricted'
    const existing = ceiling.programs.find(p => p.name === 'catalog-' + label)
    if (replacing) return existing && isCatalogProgram(existing) ? 'ok' : 'missing'
    return existing ? 'duplicate' : 'ok'
  })
}
