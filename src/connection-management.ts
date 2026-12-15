// Local operator only. Approval codes enter via stdin and never appear in the response or argv.
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { approveConnection, planCeiling, planRelabel, revokeConnection } from './cli.ts'
import { ceilingFolder } from './grants.ts'
import { display, inventoryRows } from './inventory.ts'
import { config, enrollment, hash, homePath, routerStatus, stopped, transaction, type Ceiling } from './state.ts'
import { connectionTasks } from './task-monitor.ts'
import { isCatalogProgram } from './worker/catalog-program.ts'

const token = z.string().regex(/^[\w-]{43}$/)
const connectionKey = z.string().regex(/^[\w-]{12}$/)
const change = { revision: token.optional() }
const connectionLabel = z.string().refine(name => display(name) === name && name !== '—')
const folderList = z.array(z.string().regex(/^[a-z]:[\\/][^:\x00-\x1f]+$/i))
const limits = { write:z.boolean(), commands:z.enum(['none','named','all']) }
const request = z.discriminatedUnion('action', [
  z.strictObject({ action:z.literal('inspect') }),
  z.strictObject({ action:z.literal('details'), key:connectionKey }),
  z.strictObject({ ...change, action:z.literal('revoke'), key:connectionKey }),
  z.strictObject({ ...change, ...limits, action:z.literal('scope'), key:connectionKey, baseline:token, folders:folderList }),
  z.strictObject({ ...change, action:z.literal('relabel'), key:connectionKey, baseline:token, label:connectionLabel }),
  z.strictObject({ ...change, action:z.literal('address'), address:z.string().min(1).max(2048) }),
  z.strictObject({ ...change, action:z.literal('open') }),
  z.strictObject({ ...change, action:z.literal('close') }),
  z.strictObject({ ...change, action:z.literal('deny'), key:token }),
  z.strictObject({ ...change, action:z.literal('approve'), code:z.string().max(10),
    label:connectionLabel,
    folders:folderList.min(1), ...limits }),
])
type Input = z.infer<typeof request>
class Refused extends Error {}
function refuse(reason: string): never { throw new Refused(reason) }

function settings() {
  const path = join(homePath(), 'config.json')
  const file = lstatSync(path, { throwIfNoEntry:false })
  if (file && !file.isFile()) refuse('config')
  const original = file ? readFileSync(path, 'utf8') : undefined
  try {
    const parsed = config(undefined, false)
    return { path, original, ...parsed }
  } catch { return refuse('config') }
}

function saveAddress(previous: ReturnType<typeof settings>, publicUrl: string) {
  const { path, original } = previous
  const temp = path + '.' + randomUUID() + '.tmp'
  const values = { ...JSON.parse(original ?? '{}'), publicUrl }
  writeFileSync(temp, JSON.stringify(values, null, 2) + '\n', { flag:'wx', mode:0o600 })
  try {
    if (settings().original !== original) refuse('stale')
    renameSync(temp, path)
  } finally {
    if (lstatSync(temp, { throwIfNoEntry:false })) unlinkSync(temp)
  }
}

function scopeFolders(db: DatabaseSync, paths: string[], previous?: Ceiling) {
  const seen = new Set<string>()
  return paths.map(value => {
    let folder
    try { folder = ceilingFolder(db, value, resolve(import.meta.dirname, '..')) }
    catch { return refuse('folder') }
    const identity = folder.dev + '/' + folder.ino
    if (seen.has(identity)) refuse('duplicateFolder')
    seen.add(identity)
    const retained = previous?.folders.find(f => f.path === value || f.path === folder.path)
    if (retained && (retained.dev !== folder.dev || retained.ino !== folder.ino || retained.path !== folder.path))
      refuse('replaced')
    return folder
  })
}

// Fixed codes only. Stored reasons can be free text from older versions.
const reasons: Record<string, string> = {
  'ended by owner':'owner', 'expired':'expired', 'outside ceiling':'ceiling', 'connection revoked':'revoked',
  'named program changed':'program', 'unverified named program':'program', 'protected or unavailable folder':'folder',
}

type Connection = ReturnType<typeof inventoryRows>[number]
type Tasks = ReturnType<typeof connectionTasks>['tasks']
// Owner-only detail for this PC's screen, like the ceiling folders above. The inventory keeps omitting paths.
// Masked identities cannot be safely attributed to individual folders or tasks.
function grantDetails(db: DatabaseSync, id: string, ceiling: Ceiling, connection: Connection, available: boolean, tasks: Tasks) {
  // Same transaction and rowid order as inventoryRows().
  const rows = db.prepare('SELECT agent,root,programs,ended,reason FROM grants WHERE connection=? ORDER BY rowid').all(id)
  if (rows.length !== connection.grants.length) throw new Error()
  return connection.grants.map((grant, i) => {
    const row = rows[i]!
    if (display(String(row.agent)) !== grant.agent) throw new Error()
    const names: string[] = JSON.parse(String(row.programs))
    const catalogs: string[] = [], programs: string[] = []
    for (const name of names) {
      const program = ceiling.programs.find(p => p.name === name)
      if (program && isCatalogProgram(program)) catalogs.push(display(name.slice(8)))
      else programs.push(display(name))
    }
    const masked = grant.agent === '—'
    return { agent:grant.agent, status:grant.status, root:masked ? null : String(row.root), write:grant.write, commands:grant.commands,
      catalogs, programs, expires:grant.expires,
      reason:row.ended ? reasons[String(row.reason)] ?? 'other' : null,
      running:available && !masked ? tasks.filter(task => task.agent === grant.agent).length : null }
  })
}

function details(db: DatabaseSync, input: Extract<Input, { action:'details' | 'revoke' | 'scope' | 'relabel' }>, time: number) {
  const matches = db.prepare('SELECT id FROM connections').all()
    .filter(row => hash(String(row.id)).slice(0, 12) === input.key)
  if (matches.length !== 1) refuse('changed')
  const id = String(matches[0]!.id)
  const row = db.prepare('SELECT c.*,clients.name FROM connections c JOIN clients ON clients.id=c.client WHERE c.id=?').get(id)
  if (!row || (input.action === 'revoke' && row.revoked)) refuse('changed')
  const baseline = hash(JSON.stringify(row))
  if (input.action === 'relabel') {
    if (row.revoked || !row.activated || baseline !== input.baseline) refuse('changed')
    const commit = planRelabel(db, id, String(row.label), input.label)
    if (!commit) refuse('duplicate')
    const revision = hash(JSON.stringify(['relabel',baseline,input.label]))
    if (!input.revision) return { status:'ok', revision, previous:display(String(row.label)), label:input.label }
    if (revision !== input.revision) refuse('changed')
    commit()
    return { status:'ok', applied:true }
  }
  const connection = inventoryRows(db, time, id)[0]!
  const ceiling: Ceiling = JSON.parse(String(row.ceiling))
  const folders = ceiling.folders.map(folder => folder.path)
  const { available, tasks, revision: taskRevision } = connectionTasks(db, input.key, time)
  const summary = { status:'ok', connection, client:display(String(row.name)), folders, available, tasks }
  if (input.action === 'details') return { ...summary, baseline, grants:grantDetails(db, id, ceiling, connection, available, tasks) }

  // Bind the review to the full identity and definitions, including changes hidden by display masking.
  const grants = db.prepare('SELECT * FROM grants WHERE connection=? ORDER BY rowid').all(id)
  if (input.action === 'scope') {
    if (connection.state !== 'active' || input.baseline !== baseline) refuse('changed')
    const { write, commands } = input
    if (commands === 'all' && !write) refuse('write')
    const next = { ...ceiling, folders:scopeFolders(db, input.folders, ceiling), write, commands }
    const paths = next.folders.map(folder => folder.path)
    if (write === ceiling.write && commands === ceiling.commands && paths.length === folders.length &&
        paths.every(path => folders.includes(path))) refuse('unchanged')
    const plan = planCeiling(db, id, next)
    const revision = hash(JSON.stringify(['scope', baseline, next, grants, connection.grants, plan.affected, taskRevision]))
    if (input.revision) {
      if (revision !== input.revision) refuse('changed')
      plan.commit()
      return { status:'ok', applied:true }
    }
    const agents = new Set(plan.affected.map(item => item.agent))
    // The inventory and grants above share this transaction and the same rowid ordering.
    const affected = connection.grants.filter((_, i) => agents.has(String(grants[i]!.agent)))
    const names = new Set(affected.map(g => g.agent))
    // A masked task cannot be attributed to an individual masked grant.
    const known = available && !(names.has('—') && tasks.some(task => task.agent === '—'))
    return { status:'ok', revision, write, commands, folders:paths, affected, available:known,
      tasks:known ? tasks.filter(task => names.has(task.agent)) : [],
      added:paths.filter(path => !folders.includes(path)), removed:folders.filter(path => !paths.includes(path)) }
  }
  const revision = hash(JSON.stringify(['revoke', row, grants, connection.grants, taskRevision]))
  if (!input.revision) return { ...summary, revision }
  if (revision !== input.revision) refuse('changed')
  revokeConnection(db, id)
  return { status:'ok', applied:true }
}

function plan(db: DatabaseSync, input: Input, now: () => number) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) refuse('uninitialized')
  if (version !== 5) refuse('unavailable')
  const time = now()
  if (input.action === 'details' || input.action === 'revoke' || input.action === 'scope' || input.action === 'relabel')
    return details(db, input, time)
  const router = routerStatus(db, time)
  const live = !!router?.live
  const paused = stopped(db)
  const pin = db.prepare('SELECT origin FROM issuer WHERE id=1').get()?.origin
  const deadline = Number(db.prepare("SELECT value FROM numbers WHERE name='enroll_until'").get()?.value ?? 0)
  const until = deadline > time ? deadline : null
  const pending = until ? db.prepare(`SELECT attempt_hash,display_hash,client,redirect,created,expires,name
    FROM attempts JOIN clients ON client=clients.id WHERE status='pending' AND expires>? ORDER BY created`).all(time) : []
  const items = pending.map(row => {
    const redirect = new URL(String(row.redirect))
    return { key:hash(JSON.stringify(row)), client:display(String(row.name)), host:redirect.host,
      created:Number(row.created), expires:Math.min(Number(row.expires), until!) }
  })
  const epoch = [router?.boot, live, paused, pin, until]
  function review(values: unknown, summary: object, commit: () => void | { connection: string }) {
    const revision = hash(JSON.stringify([epoch, values]))
    if (!('revision' in input) || !input.revision) return { status:'ok', revision, ...summary }
    if (revision !== input.revision || (until && now() >= until)) refuse('stale')
    return { status:'ok', applied:true, ...commit() }
  }

  if (input.action === 'close') {
    if (!until) refuse('stale')
    return review(items, { count:items.length }, () => enrollment(db))
  }
  if (input.action === 'deny') {
    const match = items.findIndex(row => row.key === input.key)
    if (match < 0) refuse('stale')
    const target = items[match]!
    return review(target, { target }, () => {
      if (!db.prepare("UPDATE attempts SET status='denied' WHERE attempt_hash=? AND status='pending' AND expires>?")
        .run(pending[match]!.attempt_hash!, now()).changes) refuse('stale')
    })
  }

  let current
  try { current = settings() }
  catch {
    // The owner must still be able to deny or close an existing window after a settings error.
    if (input.action === 'inspect' && until) {
      return { status:'ok', live, paused, ready:false, until, items, invalid:true }
    }
    return refuse('config')
  }
  const { publicUrl, port } = current
  const ready = live && !paused && !!publicUrl && pin === publicUrl
  if (input.action === 'inspect') {
    return { status:'ok', live, paused, ready, port, until, items,
      pinned:!!pin, configured:!!publicUrl && (!pin || pin === publicUrl),
      endpoint:publicUrl && (!pin || pin === publicUrl) ? publicUrl + '/mcp' : undefined }
  }
  if (input.action === 'address') {
    if (live || until) refuse('running')
    const address = input.address.trim().replace(/\/$/, '')
    const url = URL.parse(address)
    if (!url || url.protocol !== 'https:' || url.origin !== address) refuse('address')
    if (pin && pin !== address) refuse('pinned')
    return review([input.action, address, current.original], { address, port }, () => saveAddress(current, address))
  }
  if (!ready) refuse('unavailable')
  if (input.action === 'open') {
    if (until) refuse('stale')
    return review([input.action, publicUrl], { minutes:5 }, () => enrollment(db, now() + 300_000))
  }
  if (!until) refuse('stale')
  const code = hash(input.code.toUpperCase())
  const index = pending.findIndex(row => row.display_hash === code)
  if (index < 0) refuse('code')
  const target = items[index]!
  const { label, write, commands } = input
  if (!current.redirectHosts.includes(target.host)) refuse('redirect')
  if (commands === 'all' && !write) refuse('write')
  if (db.prepare('SELECT 1 FROM connections WHERE (label=? OR id=?) AND NOT revoked').get(label,label)) refuse('duplicate')
  const ceiling = { folders:scopeFolders(db, input.folders), write, commands, programs:[] }
  return review([input.action, target, label, ceiling, items], {
    target, label, folders:ceiling.folders.map(folder => folder.path), write, commands, others:items.length - 1,
  }, () => {
    const applied = now()
    if (applied >= target.expires) refuse('stale')
    const id = approveConnection(db, code, label, ceiling, applied)
    return { connection:hash(id).slice(0, 12) }
  })
}

export function manageConnection(step: string, data: unknown, now = Date.now) {
  try {
    const input = request.parse(data)
    const apply = step === 'apply'
    if (input.action === 'inspect' || input.action === 'details' ? step !== 'inspect' :
        (!apply && step !== 'preview') || apply !== !!input.revision) refuse('invalid')
    const file = join(homePath(), 'state.db')
    const stat = lstatSync(file, { throwIfNoEntry:false })
    // A home where the server has never started has no state yet. Never create it from here.
    if (!stat) refuse('uninitialized')
    if (!stat.isFile()) refuse('unavailable')
    const db = new DatabaseSync(file, { readOnly:!apply, timeout:5000 })
    try {
      if (apply) return transaction(db, () => plan(db, input, now))
      db.exec('BEGIN')
      return plan(db, input, now)
    } finally { db.close() }
  } catch (e) {
    return { status:e instanceof Refused ? e.message : 'invalid' }
  }
}

if (import.meta.main) {
  try {
    let text = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      text += chunk
      if (text.length > 65536) throw new Error()
    }
    console.log(JSON.stringify(manageConnection(process.argv[2] ?? '', JSON.parse(text))))
  } catch { process.exitCode = 1 }
}
