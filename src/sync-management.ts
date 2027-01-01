// Local owner UI. Which of this PC's global skills and MCP servers, and whether the
// harness guide, an active connection receives. Every change is a reviewed plan,
// rechecked in the apply transaction against the same baseline. Replies carry item
// names and flags only: no paths, commands, URLs, descriptions or secrets.
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { harnessEnabled, harnessMode, setHarnessMode } from './core/connection-guide.ts'
import { readPolicy } from './core/policy-store.ts'
import { display } from './inventory.ts'
import { localMcp } from './local-mcp.ts'
import { localSkills } from './local-skills.ts'
import { activeConnection, Refused, refuse, withManagement } from './management-state.ts'
import { hash, hasTable } from './state.ts'
import { getSync, normalizeSync, setSync, SyncMalformed, syncName, syncSettings, type SyncSettings } from './core/sync-store.ts'

const token = z.string().regex(/^[\w-]{43}$/)
const connectionKey = z.string().regex(/^[\w-]{12}$/)
const lookup = z.strictObject({ action:z.literal('sync'), key:connectionKey })
const everyConnection = z.strictObject({ action:z.literal('exceptions') })
const change = syncSettings.safeExtend({
  ...lookup.shape, baseline:token, harness:z.enum(['default', 'on', 'off']), revision:token.optional(),
})
type Change = z.infer<typeof change>

// Only what the review needs. The revision binds each item's definition without exposing it.
const listed = z.object({ items:z.array(z.object({
  name:z.string(), enabled:z.boolean().optional(), valid:z.boolean().optional(), revision:z.string().optional(),
  link:z.boolean().optional(), clash:z.array(z.string()).optional(),
})).max(8192) })
type Item = { name:string, enabled:boolean, valid:boolean, revision:string | null, link?:boolean, clash?:string[] }
type Inventory = { available:boolean, items:Item[] }

// A list that cannot be read is unavailable, never empty. The flag is part of the baseline.
async function inventory(read:() => Promise<{ status:string, [key:string]:unknown }>):Promise<Inventory> {
  try {
    const result = await read()
    if (result.status !== 'ok') return { available:false, items:[] }
    const parsed = listed.safeParse(result)
    if (!parsed.success) return { available:false, items:[] }
    const items = parsed.data.items
      .filter(item => syncName.safeParse(item.name).success)
      .map(item => ({ name:item.name, enabled:item.enabled !== false, valid:item.valid === true, revision:item.revision ?? null,
        ...(item.link && { link:true }), ...(item.clash && { clash:item.clash }) }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    return { available:true, items }
  } catch { return { available:false, items:[] } }
}

// The policy record as stored, so an unreadable policy still binds the review instead of failing it.
function policyRecord(db:DatabaseSync, id:string) {
  if (!hasTable(db, 'execution_policy')) return null
  return db.prepare('SELECT settings,edition FROM execution_policy WHERE connection=?').get(id) ?? null
}

function stored(db:DatabaseSync, id:string) {
  try { return getSync(db, id) }
  catch (error) { return error instanceof SyncMalformed ? refuse('malformed') : refuse('unavailable') }
}

function snapshot(db:DatabaseSync, key:string, skills:Inventory, mcp:Inventory) {
  const row = activeConnection(db, key)
  const id = String(row.id)
  const sync = stored(db, id)
  const modes = { harness:harnessMode(db, id), effective:harnessEnabled(db, id), global:harnessEnabled(db) }
  const baseline = hash(JSON.stringify(['sync', key, row, policyRecord(db, id), sync, modes, skills, mcp]))
  return { id, sync, modes, baseline }
}

const view = (inventory:Inventory) => inventory.items.map(({ revision, ...item }) => item)

// A new exclusion must name a listed item. A stored one may stay while its item is missing, or be removed.
function allowed(names:string[], inventory:Inventory, previous:string[]) {
  const known = new Set([...inventory.items.map(item => item.name), ...previous])
  if (names.some(name => !known.has(name))) refuse('invalid')
}

function review(db:DatabaseSync, input:Change, state:ReturnType<typeof snapshot>, skills:Inventory, mcp:Inventory) {
  if (input.baseline !== state.baseline) refuse('changed')
  allowed(input.excludeSkills, skills, state.sync.excludeSkills)
  allowed(input.excludeMcp, mcp, state.sync.excludeMcp)
  let next:SyncSettings
  try {
    next = normalizeSync({ skillMode:input.skillMode, mcpMode:input.mcpMode,
      excludeSkills:input.excludeSkills, excludeMcp:input.excludeMcp })
  } catch { return refuse('invalid') }
  if (JSON.stringify(next) === JSON.stringify(state.sync) && input.harness === state.modes.harness) refuse('unchanged')
  const revision = hash(JSON.stringify(['sync', state.baseline, next, input.harness]))
  if (!input.revision) return { status:'ok', revision }
  if (revision !== input.revision) refuse('changed')
  setSync(db, state.id, next)
  if (input.harness !== state.modes.harness) setHarnessMode(db, state.id, input.harness)
  return { status:'ok', applied:true }
}

// The active connections that do not get everything that is on, for the screens of the global set: the names each leaves out, or true
// for all. Without an agent policy a connection has only what was granted to it by hand. Nothing is guessed from a broken record.
export function syncExceptions(step:string, data:unknown):Record<string, any> {
  if (step !== 'inspect' || !everyConnection.safeParse(data).success) return { status:'invalid' }
  try {
    return withManagement(false, 'unavailable', db => ({ status:'ok',
      items:db.prepare('SELECT id,label FROM connections WHERE activated AND NOT revoked ORDER BY rowid').all().flatMap(row => {
        const id = String(row.id), policy = !!readPolicy(db, id), sync = getSync(db, id)
        const skills = !policy || sync.skillMode === 'off' || sync.excludeSkills, mcp = !policy || sync.mcpMode === 'off' || sync.excludeMcp
        return [skills, mcp].every(names => names !== true && !names.length) ? [] :
          [{ key:hash(id).slice(0, 12), label:display(String(row.label)), skills, mcp, policy }]
      }) }))
  } catch (error) { return { status:error instanceof Refused ? error.message : 'unavailable' } }
}

// Replies are JSON for the manager. Callers check `status` before reading other fields.
export async function manageSync(step:string, data:unknown):Promise<Record<string, any>> {
  try {
    if (step === 'inspect') lookup.parse(data)
    else if (step === 'preview' || step === 'apply') {
      const input = change.parse(data)
      if ((step === 'apply') !== !!input.revision) refuse('invalid')
    } else refuse('invalid')
    // Local lists span async reads. Their revisions and availability go into the baseline,
    // so a change between review and apply reads as 'changed'.
    const skills = await inventory(() => localSkills('list', {}))
    const mcp = await inventory(() => localMcp('list', {}))
    return withManagement(step === 'apply', 'unavailable', db => {
      if (step === 'inspect') {
        const { key } = lookup.parse(data)
        const state = snapshot(db, key, skills, mcp)
        return { status:'ok', baseline:state.baseline, skills:view(skills), mcp:view(mcp),
          skillsAvailable:skills.available, mcpAvailable:mcp.available, ...state.sync, ...state.modes }
      }
      const input = change.parse(data)
      return review(db, input, snapshot(db, input.key, skills, mcp), skills, mcp)
    })
  } catch (error) {
    if (error instanceof Refused) return { status:error.message }
    if (error instanceof z.ZodError) return { status:'invalid' }
    return { status:'unavailable' }
  }
}
