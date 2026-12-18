// Per-connection sync of this PC's global skills and MCP servers. Absence means
// 'default': the connection follows the PC, including items added later.
// 'custom' follows the PC except the excluded names, and 'off' offers none.
// A disabled global item is never offered, whatever the mode. The harness guide
// keeps its own per-connection preference in harness.ts.
// Never read a broken record as default: getSync() throws and callers must refuse.
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { harnessMode, setHarnessMode } from './harness.ts'

export type SyncMode = 'default' | 'custom' | 'off'
export type SyncSettings = { skillMode:SyncMode, mcpMode:SyncMode, excludeSkills:string[], excludeMcp:string[] }

export class SyncMalformed extends Error {
  constructor() { super('Malformed sync settings') }
}

export const syncMode = z.enum(['default', 'custom', 'off'])
// One item name, as listed by local-skills or local-mcp. Names only, never paths or targets.
export const syncName = z.string().min(1).max(256)
  .refine(name => name.isWellFormed() && !/[\x00-\x1f\x7f]/.test(name))
export const syncNames = z.array(syncName).max(4096).refine(names => new Set(names).size === names.length)

const saved = z.strictObject({ skillMode:syncMode, mcpMode:syncMode, excludeSkills:syncNames, excludeMcp:syncNames })
  .refine(s => (s.skillMode === 'custom' || !s.excludeSkills.length) && (s.mcpMode === 'custom' || !s.excludeMcp.length))

const table = 'connection_sync'
export const defaultSync = (): SyncSettings => ({ skillMode:'default', mcpMode:'default', excludeSkills:[], excludeMcp:[] })

function installed(db:DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
}

// Same order for equal sets, so a stored record and a review compare by value.
export function normalizeSync(settings:SyncSettings):SyncSettings {
  const parsed = saved.safeParse(settings)
  if (!parsed.success) throw new SyncMalformed()
  const sort = (names:string[]) => [...names].sort()
  return { skillMode:parsed.data.skillMode, mcpMode:parsed.data.mcpMode,
    excludeSkills:sort(parsed.data.excludeSkills), excludeMcp:sort(parsed.data.excludeMcp) }
}

const isDefault = (s:SyncSettings) =>
  s.skillMode === 'default' && s.mcpMode === 'default' && !s.excludeSkills.length && !s.excludeMcp.length

export function getSync(db:DatabaseSync, id:string):SyncSettings {
  if (!installed(db)) return defaultSync()
  const row = db.prepare(`SELECT settings FROM ${table} WHERE connection=?`).get(id)
  if (!row) return defaultSync()
  let value:unknown
  try { value = JSON.parse(String(row.settings)) } catch { throw new SyncMalformed() }
  return normalizeSync(value as SyncSettings)
}

// True when anything differs from following the PC, including the harness guide.
export function syncCustom(db:DatabaseSync, id:string):boolean {
  return !isDefault(getSync(db, id)) || harnessMode(db, id) !== 'default'
}

// Writes inside the caller's transaction. Creates the table only when a non-default record is stored.
export function setSync(db:DatabaseSync, id:string, settings:SyncSettings) {
  const next = normalizeSync(settings)
  if (isDefault(next)) {
    if (installed(db)) db.prepare(`DELETE FROM ${table} WHERE connection=?`).run(id)
    return
  }
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (connection TEXT PRIMARY KEY REFERENCES connections, ` +
    'settings TEXT NOT NULL) STRICT')
  db.prepare(`INSERT INTO ${table}(connection,settings) VALUES (?,?) ON CONFLICT(connection) ` +
    'DO UPDATE SET settings=excluded.settings').run(id, JSON.stringify(next))
}

// For reset and revoke: back to following the PC, harness guide included. Never creates the table.
export function clearSync(db:DatabaseSync, id:string) {
  if (installed(db)) db.prepare(`DELETE FROM ${table} WHERE connection=?`).run(id)
  setHarnessMode(db, id, 'default')
}

// Whether a globally enabled item is offered to the connection. Callers still check the global switch first.
export function syncIncludes(settings:SyncSettings, kind:'skills' | 'mcp', name:string) {
  const mode = kind === 'skills' ? settings.skillMode : settings.mcpMode
  const excluded = kind === 'skills' ? settings.excludeSkills : settings.excludeMcp
  return mode === 'default' || (mode === 'custom' && !excluded.includes(name))
}
