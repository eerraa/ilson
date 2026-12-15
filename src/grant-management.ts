// Local owner UI. Only a reviewed, revalidated plan may change a grant.
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { planGrant } from './cli.ts'
import { agentPattern, expired, grantRows, renewalBlock } from './grants.ts'
import { display } from './inventory.ts'
import { hash, homePath, routerStatus, stopped, transaction, type Ceiling } from './state.ts'
import { connectionTasks } from './task-monitor.ts'
import { grantedRoutes } from './worker/catalog-binding.ts'
import { catalogLabel, isCatalogProgram } from './worker/catalog-program.ts'
import { redact } from './worker/protocol.ts'

const agentId = z.string().regex(agentPattern).refine(s => display(s) === s)
const base = {
  key: z.string().regex(/^[A-Za-z0-9_-]{12}$/),
  agent: agentId,
  revision: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
}
const hours = z.number().positive().max(8760)
const rights = {
  hours, folder: z.string().regex(/^[a-z]:[\\/][^:\x00-\x1f]+$/i), write: z.boolean(),
  commands: z.enum(['none', 'named', 'all']),
  catalogs: z.array(z.string().regex(catalogLabel)).max(1024),
  programs: z.array(z.string().min(1).max(40)).max(1024),
}
// The running tasks of `agent` that the owner saw in the review, returned unchanged with the apply step.
const tasks = z.array(z.string().regex(/^[A-Za-z0-9_-]{8}$/)).max(1024).nullable().optional()
const request = z.discriminatedUnion('action', [
  z.strictObject({ ...base, ...rights, action: z.literal('add') }),
  // Ends `agent` and issues `next` in one transaction. Never reuses an id.
  z.strictObject({ ...base, ...rights, action: z.literal('replace'), next: agentId, tasks }),
  z.strictObject({ ...base, action: z.literal('renew'), hours }),
  z.strictObject({ ...base, action: z.literal('end'), tasks }),
  z.strictObject({ ...base, action: z.literal('inspect') }),
])
type Request = z.infer<typeof request>
type Rights = Extract<Request, { action: 'add' | 'replace' }>
class Refused extends Error {}
function refuse(reason: string): never { throw new Refused(reason) }

function addArgs(id: string, agent: string, input: Rights, ceiling: Ceiling) {
  const args = ['add', id, agent, '--hours', String(input.hours), '--folder', input.folder, '--commands', input.commands]
  if (input.write) args.push('--write')
  for (const name of input.programs) {
    const item = ceiling.programs.find(p => p.name === name)
    if (!item || isCatalogProgram(item) || display(name) !== name) refuse('selection')
    args.push('--program=' + name)
  }
  for (const label of input.catalogs) {
    if (display(label) !== label) refuse('selection')
    args.push('--catalog=' + label)
  }
  return args
}

type Row = { root: string, write: number, commands: string, programs: string }
// Names and the reviewed tool list only. Never paths of programs, arguments or manifests.
function describe(row: Row, ceiling: Ceiling, tools: boolean, strict: boolean) {
  const names: string[] = JSON.parse(row.programs)
  const selected = names.map(name => ceiling.programs.find(p => p.name === name))
  const catalogs: string[] = [], programs: string[] = []
  selected.forEach((p, i) => {
    if (p && isCatalogProgram(p)) catalogs.push(display(p.name.slice(8)))
    else programs.push(display(names[i]!))
  })
  const list: string[] = []
  let catalogInvalid = false
  const masked = catalogs.includes('—') || programs.includes('—')
  if (tools) {
    if (masked && strict) refuse('selection')
    try {
      for (const { program, entry } of grantedRoutes({ commands:row.commands as Ceiling['commands'], programs:selected.map(p => p!) })) {
        const name = /^[\p{L}\p{N}_.-]{1,256}$/u.test(entry.name) ? redact(entry.name) : '—'
        list.push(display(program.slice(8)) + '  ·  ' + redact(entry.namespace) + '.' + name)
      }
    } catch {
      if (strict) refuse('catalog')
      catalogInvalid = true
    }
  }
  return { write:!!row.write, commands:row.commands, catalogs, programs, tools:list, masked, catalogInvalid }
}

// Running tasks of one unmasked agent of this connection, read in the same transaction as its grant.
// `refs` is null when the server is off or the task table cannot be read for the current router run.
function agentTasks(db: DatabaseSync, key: string, agent: string, time: number) {
  const { available, tasks, generation } = connectionTasks(db, key, time)
  return { generation, refs:available ? tasks.filter(task => task.agent === agent).map(task => String(task.ref)).sort() : null }
}

// Ending a grant stops its worker. A review binds the router run and the running tasks the owner saw.
// The apply step returns those tasks: one that ended since then does not block an urgent retirement,
// but any task not in the review, a restart, or a change in whether tasks can be checked asks for a new review.
function taskBinding(db: DatabaseSync, input: Extract<Request, { action:'end' | 'replace' }>, time: number) {
  const current = agentTasks(db, input.key, input.agent, time)
  const seen = input.revision ? input.tasks?.slice().sort() ?? null : current.refs
  return {
    seen, value:[current.generation, seen],
    check() {
      if ((seen === null) !== (current.refs === null) || current.refs?.some(ref => !seen!.includes(ref))) refuse('stale')
    },
  }
}

function review(db: DatabaseSync, input: Request, now: () => number) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) refuse('uninitialized')
  if (version !== 5) refuse('inactive')
  const { key, agent, action, revision } = input
  const matches = db.prepare('SELECT id,label,ceiling,activated,revoked FROM connections').all()
    .filter(row => hash(String(row.id)).slice(0, 12) === key)
  const [connection] = matches
  if (matches.length !== 1 || !connection?.activated || connection.revoked) refuse('inactive')
  const id = String(connection.id)
  const ceiling: Ceiling = JSON.parse(String(connection.ceiling))
  const installation = resolve(import.meta.dirname, '..')
  const time = now()
  const live = !!routerStatus(db, time)?.live
  const paused = stopped(db)
  if ((action === 'end' || action === 'replace') && input.tasks !== undefined && !revision) refuse('invalid')

  if (action === 'replace') {
    if (input.next === agent) refuse('duplicate')
    const ending = planGrant(db, ['end', id, agent], installation)
    const old = grantRows(db, id, agent)[0]!
    const wasExpired = expired(db, old, time, false)
    const before = describe(old, ceiling, false, false)
    const args = addArgs(id, input.next, input, ceiling)
    const issuing = planGrant(db, args, installation)
    const after = describe(issuing.row, ceiling, true, true)
    const { duration } = issuing
    const tasks = taskBinding(db, input, time)
    // The review also states whether the server is on and accepting requests.
    const token = hash(JSON.stringify(['replace', connection, agent, old, args, issuing.row, duration, wasExpired,
      live, paused, tasks.value]))
    if (revision) {
      if (token !== revision) refuse('stale')
      tasks.check()
      // Both succeed or the surrounding transaction rolls back and the old grant stays.
      ending.commit(time)
      issuing.commit(time)
      return { status:'ok', step:'apply' as const, expires:time + duration }
    }
    return { status:'ok', step:'preview' as const, revision:token, live, paused, tasks:tasks.seen,
      previous:{ agent, folder:old.root, current:old.expires, wasExpired, running:tasks.seen?.length ?? null, ...before },
      next:{ agent:input.next, folder:issuing.row.root, ...after }, expires:time + duration }
  }

  const args = [action, id, agent]
  if (action === 'add') args.splice(0, 3, ...addArgs(id, agent, input, ceiling))
  else if (action === 'renew') args.push('--hours', String(input.hours))
  const plan = action === 'inspect' ? undefined : planGrant(db, args, installation)
  const previous = plan ? plan.previous : grantRows(db, id, agent)[0]
  const row = plan?.row ?? previous
  if (!row) refuse('ended')
  const blocked = !plan && previous ? renewalBlock(db, previous, installation) : null
  const info = describe(row, ceiling, action !== 'end' && !blocked, !!plan)
  const { masked, catalogInvalid, ...shown } = info
  const wasExpired = !!previous && expired(db, previous, time, false)
  const tasks = action === 'end' ? taskBinding(db, input, time) : undefined
  const running = action === 'add' ? 0 : tasks ? tasks.seen?.length ?? null : agentTasks(db, key, agent, time).refs?.length ?? null
  const details = { wasExpired, current:previous?.expires ?? null, ...shown, folder:action === 'end' ? undefined : row.root,
    live, paused, running }
  if (!plan) return { status:'ok', step:'inspect' as const, ...details, blocked:!!blocked, catalogInvalid,
    renewable:!blocked && !masked && !catalogInvalid }
  const { duration } = plan
  // A retirement depends on the tasks it stops and the router run, not on blocked requests,
  // so the owner can block requests and still retire without a new review.
  const token = hash(JSON.stringify([connection, args, row, duration, wasExpired, tasks?.value ?? null]))
  if (revision) {
    if (token !== revision) refuse('stale')
    tasks?.check()
    plan.commit(time)
    return { status:'ok', step:'apply' as const, expires: duration ? time + duration : null }
  }
  return { status:'ok', step:'preview' as const, revision:token, ...details, ...(tasks ? { tasks:tasks.seen } : {}),
    expires: duration ? time + duration : null }
}

// checkedPath() rejects these. The owner sees one specific status, not a generic error.
const folderErrors = ['An absolute path is required', 'Expected an existing folder', 'Overlap with a protected folder',
  'Overlap with a named program folder']

// Replies are JSON for the manager. Callers check `status` before reading other fields.
export function manageGrant(step: string, value: unknown, now = Date.now): Record<string, any> {
  try {
    const input = request.parse(value)
    const apply = step === 'apply'
    if (input.action === 'inspect') {
      if (step !== 'inspect' || input.revision) refuse('invalid')
    } else if ((!apply && step !== 'preview') || apply !== !!input.revision) refuse('invalid')
    const path = join(homePath(), 'state.db')
    const file = lstatSync(path, { throwIfNoEntry:false })
    // A home where the server has never started has no state yet. Never create it from here.
    if (!file) refuse('uninitialized')
    if (!file.isFile()) refuse('inactive')
    const db = new DatabaseSync(path, { readOnly:!apply, timeout:5000 })
    try {
      if (apply) return transaction(db, () => review(db, input, now))
      db.exec('BEGIN')
      return review(db, input, now)
    } finally { db.close() }
  } catch (e) {
    if (e instanceof Refused) return { status:e.message }
    if (e instanceof Error) {
      if (e.message === 'Agent id already used in this connection') return { status:'duplicate' }
      if (e.message.startsWith('Cannot renew:')) return { status:'blocked' }
      if (e.message === 'No open grant' || e.message === 'Unknown grant') return { status:'ended' }
      if (e.message.startsWith('Expected positive hours')) return { status:'duration' }
      if (e.message === 'Outside ceiling') return { status:'ceiling' }
      const code = (e as NodeJS.ErrnoException).code
      if (folderErrors.includes(e.message) || code === 'ENOENT' || code === 'ENOTDIR') return { status:'folder' }
    }
    return { status:'invalid' }
  }
}

if (import.meta.main) {
  try {
    let text = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      text += chunk
      if (text.length > 256 * 1024) throw new Error()
    }
    console.log(JSON.stringify(manageGrant(process.argv[2] ?? '', JSON.parse(text))))
  } catch {
    console.error('Grant management failed')
    process.exitCode = 1
  }
}
