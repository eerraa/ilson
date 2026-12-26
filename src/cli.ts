import { runHostCommand } from './register-work.ts'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { agentPattern, allowed, binding, ceilingFolder, checkedPath, connectionPattern, expired, GrantListing, grantRows, isInterpreter, recordClock, renewalBlock, planRetirements } from './grants.ts'
import { config, displayCode, enrolling, enrollment, hash, openDatabase, routerStatus, startupReadiness, stopped, sweep, transaction } from './state.ts'
import type { Ceiling } from './state.ts'
import { clearSync } from './core/sync-store.ts'
import { readPolicy, resetPolicy } from './core/policy-store.ts'
import { rotateGrant, setLasting, untilRevoked } from './core/grant-life.ts'
import { check, ownerCode, routerBindError, StartupError } from './core/owner-error.ts'
import { composeHarness } from './effort.ts'
import { harnessEnabled, harnessRevision, harnessServed, setHarness } from './core/connection-guide.ts'
import { readJsonInput } from './management-input.ts'
import { managedCommands } from './managed-commands.ts'
import { engineLog } from './log.ts'
import { catalogLabel, isCatalogProgram } from './worker/catalog-program.ts'

// A CLI process serves one command. For embedded callers (and the install smoke check),
// keep the modules ready: up/recover and shutdown, or grant-stop and the next call,
// must still enter their synchronous sections in invocation order.
const [supervisor, registration, inspection, stops] = import.meta.main ? [] : await Promise.all([
  import('./supervisor.ts'), import('./logon.ts'), import('./inventory.ts'), import('./grant-stop.ts'),
])

function checkCommands(commands: unknown, write: boolean): asserts commands is Ceiling['commands'] {
  check(commands === 'none' || commands === 'named' || commands === 'all', 'Unknown commands setting')
  check(commands !== 'all' || write, '--commands all requires --write')
}

function liveConnection(db: DatabaseSync, key: string) {
  const rows = db.prepare('SELECT id,ceiling FROM connections WHERE (id=? OR label=?) AND activated AND NOT revoked')
    .all(key, key)
  check(rows.length === 1, 'Expected one live, activated connection')
  return rows[0]!
}

function pendingClient(db: DatabaseSync, codeHash: string, time: number) {
  const row = db.prepare("SELECT client FROM attempts WHERE display_hash=? AND status='pending' AND expires>?")
    .get(codeHash, time)
  check(row, 'No open attempt with that code. Run approvals with this CLI and compare the code with the sign-in page. If the request expired, open enrollment again and restart sign-in.')
  return row.client!
}

function policy(db: DatabaseSync, args: string[], now: () => number, installation: string, update = false) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    label: { type: 'string' }, folder: { type: 'string', multiple: true },
    write: { type: 'boolean' }, commands: { type: 'string', default: 'none' }, replace: { type: 'boolean' },
  } })
  const { label, commands, write = false } = values
  if (update) check(positionals.length === 1 && !values.replace && label === undefined, 'Expected ceiling set <connection>')
  else check(positionals.length === 1 && label?.trim(), 'Expected a code and --label')
  checkCommands(commands, write)
  return transaction(db, () => {
    const time = now()
    sweep(db, time)
    const makeFolders = () => (values.folder ?? []).map(value => ceilingFolder(db, value, installation))
    if (update) {
      const row = liveConnection(db, positionals[0]!)
      const connection = String(row.id)
      const { programs }: Ceiling = JSON.parse(String(row.ceiling))
      const ceiling: Ceiling = { folders: makeFolders(), write, commands, programs }
      planCeiling(db, connection, ceiling).commit()
      return 'Ceiling set'
    }
    check(enrolling(db, time), 'No open enrollment window. Run enroll --minutes 5 with this CLI, then restart sign-in.')
    const code = hash(positionals[0]!.toUpperCase())
    pendingClient(db, code, time)
    // A label names one live connection. Replacing it ends the old one first.
    const old = db.prepare('SELECT id FROM connections WHERE label=? AND NOT revoked').all(label!)
    check(!old.length || values.replace, 'That label is in use. Add --replace to end the old connection.')
    for (const { id: previous } of old) revokeConnection(db, String(previous))
    const folders = makeFolders()
    return 'Approved ' + approveConnection(db, code, label!, { folders, write, commands, programs: [] }, time)
  })
}

// Compute once per transaction so the manager can check the exact list before any write.
export function planCeiling(db: DatabaseSync, connection: string, ceiling: Ceiling) {
  check(!readPolicy(db,connection),'Disable the connection policy before changing legacy scope')
  const retirements = planRetirements(db, connection, ceiling)
  return {
    affected:retirements.affected,
    commit() {
      const result = db.prepare('UPDATE connections SET ceiling=? WHERE id=? AND activated AND NOT revoked')
        .run(JSON.stringify(ceiling), connection)
      check(result.changes === 1, 'Expected one live, activated connection')
      retirements.commit()
    },
  }
}

export function planRelabel(db: DatabaseSync, id: string, previous: string, label: string) {
  if (db.prepare('SELECT 1 FROM connections WHERE (label=? OR id=?) AND NOT revoked').get(label, label)) return null
  return () => {
    const result = db.prepare('UPDATE connections SET label=? WHERE id=? AND label=? AND activated AND NOT revoked')
      .run(label, id, previous)
    check(result.changes === 1, 'Expected one live connection with the current label')
    return 'Connection relabeled'
  }
}

// Called in the owner's write transaction. The revoke_grants trigger ends outstanding grants.
export function revokeConnection(db: DatabaseSync, id: string) {
  const result = db.prepare('UPDATE connections SET revoked=1 WHERE id=? AND NOT revoked').run(id)
  check(result.changes === 1, 'Unknown or revoked connection')
  resetPolicy(db,id)
  clearSync(db,id)
  db.prepare('DELETE FROM tokens WHERE connection=?').run(id)
}

// Called inside the owner's transaction after checking the label and canonical folders.
export function approveConnection(db: DatabaseSync, codeHash: string, label: string, ceiling: Ceiling, time: number) {
  check(enrolling(db, time), 'No open enrollment window')
  const client = pendingClient(db, codeHash, time)
  const id = randomUUID()
  db.prepare('INSERT INTO connections (id,client,label,ceiling) VALUES (?,?,?,?)')
    .run(id, client, label, JSON.stringify(ceiling))
  db.prepare("UPDATE attempts SET status='approved', connection=? WHERE display_hash=?").run(id, codeHash)
  enrollment(db)
  return id
}

// The manager uses the same program checks but must never implicitly retire a grant.
export function program(db: DatabaseSync, args: string[], installation: string, guard?: () => void) {
  const [action, id, name, ...rest] = args
  const separator = rest.indexOf('--')
  const [file, ...fixed] = rest.slice(separator + 1)
  check(id && name && ((action === 'set' && separator >= 0 && file) ||
    (action === 'remove' && !rest.length)), 'Expected program set <id> <name> [--env NAME=VALUE] -- <path> [args...] or program remove <id> <name>')
  const { values } = parseArgs({ args: rest.slice(0, separator), options: { env: { type: 'string', multiple: true } } })
  const env = values.env && Object.fromEntries(values.env.map(pair => {
    const at = pair.indexOf('=')
    check(at > 0 && !pair.includes('\0') && pair.isWellFormed(), 'Expected --env NAME=VALUE')
    return [pair.slice(0, at), pair.slice(at + 1)]
  }))
  return transaction(db, () => {
    guard?.()
    const row = db.prepare('SELECT ceiling FROM connections WHERE id=? AND NOT revoked').get(id)
    check(row, 'Unknown or revoked connection')
    const ceiling: Ceiling = JSON.parse(String(row.ceiling))
    const programs = ceiling.programs.filter(p => p.name !== name)
    if (action === 'set') {
      const path = checkedPath(db, file!, 'program', installation)
      check(!isInterpreter(path) || fixed.some(arg => arg.trim()), 'An interpreter requires fixed arguments')
      const entry = { name, path, args: fixed, env }
      if (guard) check(isCatalogProgram(entry), 'Expected a local catalog binding')
      programs.push(entry)
    } else check(programs.length < ceiling.programs.length, 'No such program')
    const old = ceiling.programs.find(p => p.name === name)
    const changed = old && JSON.stringify(old) !== JSON.stringify(programs.find(p => p.name === name))
    ceiling.programs = programs
    db.prepare('UPDATE connections SET ceiling=? WHERE id=?').run(JSON.stringify(ceiling), id)
    if (changed && !guard) planRetirements(db, id, ceiling, name).commit()
    return 'Program ' + (action === 'set' ? 'set' : 'removed')
  })
}

function lifetime(value: string | undefined, write: boolean, commands: string) {
  const hours = Number(value ?? 12)
  const longest = write || commands !== 'none' ? 72 : 8760
  check(hours > 0 && hours <= longest && hours * 3600000 >= 1,
    'Expected positive hours up to 72, or up to 8760 without write and commands', 'grant_hours')
  return Math.floor(hours * 3600000)
}

// Preview and apply share all checks. Commit only the freshly computed plan inside a write transaction.
export function planGrant(db: DatabaseSync, [action, key, agent, ...args]: string[], installation: string,
                          options:{edit?:boolean, keepUntil?:number, persistent?:boolean} = {}) {
  const { values } = parseArgs({ args, options: {
    folder: { type: 'string' }, write: { type: 'boolean' }, commands: { type: 'string' },
    program: { type: 'string', multiple: true }, catalog: { type: 'string', multiple: true }, hours: { type: 'string' },
  } })
  check(key && agent && agentPattern.test(agent),
    'Expected a connection and an agent id of 1 to 40 lower-case letters, digits or hyphens')
  const live = liveConnection(db, key)
  const connection = String(live.id)
  if (action !== 'end') check(!readPolicy(db,connection),'Disable the connection policy before changing legacy grants')
  if (action === 'end') {
    check(!Object.keys(values).length, 'Expected grant end <connection> <agent>')
    const [row] = grantRows(db, connection, agent)
    check(row && (!row.ended || row.reason === 'expired'), 'No open grant', 'grant_missing')
    return { row, previous: row, duration: 0, commit() {
      db.prepare("UPDATE grants SET ended=1, reason='ended by owner' WHERE connection=? AND agent=?")
        .run(connection, agent)
      return 'Grant ended'
    } }
  }
  if (action === 'renew') {
    check(Object.keys(values).every(k => k === 'hours'), 'Expected grant renew <connection> <agent> [--hours N]')
    const [row] = grantRows(db, connection, agent)
    check(row, 'Unknown grant', 'grant_missing')
    const blocked = renewalBlock(db, row, installation)
    check(!blocked, 'Cannot renew: ' + blocked, 'grant_not_renewable')
    const duration = lifetime(values.hours, !!row.write, row.commands)
    return { row, previous: row, duration, commit(time: number) {
      const expires = time + duration
      setLasting(db,connection,agent,false)
      recordClock(db, connection, agent, time, expires)
      db.prepare('UPDATE grants SET expires=?, ended=0, reason=NULL WHERE connection=? AND agent=?')
        .run(expires, connection, agent)
      return 'Renewed ' + connection + '/' + agent + ' until ' + new Date(expires).toISOString()
    } }
  }
  const { folder, write = false, program = [], catalog = [] } = values
  const commands = values.commands ?? (catalog.length ? 'named' : 'none')
  const programs = [...program, ...catalog.map(label => 'catalog-' + label)]
  check(action === 'add' && folder, 'Expected grant add <connection> <agent> --folder <path>')
  const existing = db.prepare('SELECT ended,expires FROM grants WHERE connection=? AND agent=?').get(connection,agent)
  if (options.edit) {
    check(existing && !existing.ended && (options.keepUntil === undefined || options.keepUntil === existing.expires),
      'No open grant', 'grant_missing')
  } else check(!existing && options.keepUntil === undefined, 'Agent id already used in this connection', 'grant_exists')
  checkCommands(commands, write)
  check(!program.length || commands === 'named', 'Use --program with --commands named')
  check(commands !== 'named' || programs.length, 'Use --program or --catalog with --commands named')
  check(!catalog.length || commands !== 'none', 'Catalogs require named or all commands')
  check(new Set(programs).size === programs.length, 'Duplicate program or catalog')
  const duration = lifetime(values.hours, write, commands)
  const root = checkedPath(db, folder, 'folder', installation)
  const ceiling: Ceiling = JSON.parse(String(live.ceiling))
  for (const label of catalog) {
    const entry = ceiling.programs.find(p => p.name === 'catalog-' + label)
    check(catalogLabel.test(label) && entry && isCatalogProgram(entry), 'Expected a registered catalog label')
  }
  check(allowed(ceiling, { root, write, commands, programs }), 'Outside ceiling', 'outside_ceiling')
  const { dev, ino } = statSync(root, { bigint: true })
  const row = { root, dev: String(dev), ino: String(ino), write: +write, commands, programs: JSON.stringify(programs) } as const
  return { row, duration, commit(time: number) {
    const expires = options.keepUntil ?? (options.persistent ? untilRevoked : time + duration)
    const lasting = expires === untilRevoked
    if (options.edit) {
      rotateGrant(db,connection,agent,!lasting || !write ? undefined : commands==='all' ? 'full' : commands==='none' ? 'trust' : undefined)
      const changed=db.prepare('UPDATE grants SET root=?,dev=?,ino=?,write=?,commands=?,programs=?,created=?,expires=?,journal=0 ' +
        'WHERE connection=? AND agent=? AND NOT ended')
        .run(root,row.dev,row.ino,+write,commands,row.programs,time,expires,connection,agent)
      check(changed.changes===1,'No open grant','grant_missing')
    } else {
      db.prepare('INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(connection,agent,root,row.dev,row.ino,+write,commands,row.programs,time,expires)
    }
    if (programs.length) db.prepare('INSERT INTO flags VALUES (?)').run(binding(connection, agent, programs, ceiling))
    if (lasting || options.edit) setLasting(db,connection,agent,lasting)
    if (!lasting && options.keepUntil === undefined) recordClock(db,connection,agent,time,expires)
    return 'Granted ' + connection + '/' + agent
  } }
}

async function stop(db: DatabaseSync, now: () => number) {
  const count = transaction(db, () => {
    db.exec("INSERT OR IGNORE INTO flags VALUES ('stop')")
    return Number(db.prepare("UPDATE numbers SET value=value+1 WHERE name='stop' RETURNING value").get()!.value)
  })
  const until = performance.now() + 10000
  const requested = 'requested: ' + count
  for (;;) {
    const row = routerStatus(db, now())
    const seen = row && row.seen >= count
    if (seen && row.completed === count) {
      return requested + '\nseen: yes\ndone: ' + row.ended + ' workers ended' + (row.confirmed ? '' : ' but not confirmed')
    }
    if (!row?.live) return requested + (seen ? '\nseen: yes' : '\nseen: no live router') + '\ndone: unconfirmed'
    if (row.completed > count) return requested + '\nseen: yes\ndone: superseded by a later stop'
    if (performance.now() >= until) return requested + '\nseen: ' + (seen ? 'yes' : 'no') + '\ndone: timed out'
    await delay(50)
  }
}

const grantsUsage = 'Expected grants [--connection <connection UUID> [--agent <agent>]] [--json]'

// No option lists every grant. --connection lists only that connection's grants in issue order,
// and --agent only that one grant. The rows and the expiry handling are the same for any scope.
function grantScope(args: string[]) {
  let parsed
  try {
    parsed = parseArgs({ args, options: { json: { type: 'boolean', multiple: true },
      connection: { type: 'string', multiple: true }, agent: { type: 'string', multiple: true } } })
  } catch { throw new Error(grantsUsage) }
  const { json = [], connection = [], agent = [] } = parsed.values
  check(json.length <= 1 && connection.length <= 1 && agent.length <= connection.length &&
    connection.every(id => connectionPattern.test(id)) && agent.every(id => agentPattern.test(id)), grantsUsage)
  return { json: json.length === 1, connection: connection[0], agent: agent[0] }
}

function listing(data: object | object[], json: boolean) {
  if (json) return JSON.stringify(data)
  const rows = Array.isArray(data) ? data : [data]
  return rows.map(row => Object.entries(row).map(([key, value]) =>
    key + '=' + JSON.stringify(value)).join('  ')).join('\n') || 'None'
}

async function stateCommand(db: DatabaseSync, command: string, args: string[], now: () => number, installation: string,
                      startup?: string) {
  const asJson = args.length === 1 && args[0] === '--json'
  switch (command) {
    case 'approvals': {
      check(!args.length || asJson, 'Expected approvals [--json]')
      const time = now()
      if (!enrolling(db, time)) return listing([], asJson)
      const rows = db.prepare(`SELECT attempt_hash,name,redirect,remote,created FROM attempts
        JOIN clients ON clients.id=attempts.client WHERE status='pending' AND expires>? ORDER BY created`).all(time)
      // The redirect is checked by the router; the name is whatever the client called itself.
      return listing(rows.map(row => ({
        code: displayCode(String(row.attempt_hash)), redirect: row.redirect, claimedName: row.name, remote: row.remote,
        ageSeconds: Math.floor((time - Number(row.created)) / 1000),
      })), asJson)
    }
    case 'enroll': {
      if (args.length === 1 && args[0] === 'close') {
        transaction(db, () => enrollment(db))
        return 'Enrollment closed'
      }
      const { values } = parseArgs({ args, options: { minutes: { type: 'string', default: '10' } } })
      const minutes = Number(values.minutes)
      check(Number.isInteger(minutes) && minutes >= 1 && minutes <= 30, 'Expected enroll [--minutes 1..30] or enroll close')
      const live = transaction(db, () => {
        const time = now()
        enrollment(db, time + minutes * 60_000)
        return routerStatus(db, time)?.live
      })
      const window = `Enrollment open for ${minutes} minutes, or until one approval`
      return live ? window : window +
        '. The server is offline. Run up with this CLI before signing in. If you need to change Manager settings, ' +
        'run enroll close first. Reopen enrollment after setup or if this window expires.'
    }
    case 'approve': return policy(db, args, now, installation)
    case 'ceiling':
      check(args[0] === 'set', 'Expected ceiling set <connection>')
      return policy(db, args.slice(1), now, installation, true)
    case 'deny': {
      check(args.length === 1, 'Expected deny <code>')
      const result = db.prepare("UPDATE attempts SET status='denied' WHERE display_hash=? AND status='pending' AND expires>?")
        .run(hash(args[0]!.toUpperCase()), now())
      check(result.changes, 'No open attempt with that code')
      return 'Denied'
    }
    case 'connections': {
      check(!args.length || asJson, 'Expected connections [--json]')
      sweep(db, now())
      const rows = db.prepare('SELECT id,label,ceiling,revoked,activated FROM connections ORDER BY rowid').all()
      return listing(rows.map(row => ({
        ...row, ceiling: JSON.parse(String(row.ceiling)), revoked: !!row.revoked, activated: !!row.activated,
      })), asJson)
    }
    case 'relabel': {
      const [id, previous, label] = args
      check(args.length === 3 && id && previous && label && agentPattern.test(label),
        'Expected relabel <connection id> <current label> <new label>')
      return transaction(db, () => {
        const commit = planRelabel(db, id, previous, label)
        check(commit, 'That label is in use')
        return commit()
      })
    }
    case 'program': return program(db, args, installation)
    case 'revoke':
      check(args.length === 1, 'Expected revoke <id>')
      return transaction(db, () => {
        revokeConnection(db, args[0]!)
        return 'Revoked'
      })
    case 'grant': return transaction(db, () => planGrant(db, args, installation).commit(now()))
    // Permanently ends one participant and reports whether the live router confirmed the drain.
    case 'grant-stop': return (stops ?? await import('./grant-stop.ts')).grantStop(db, args, now)
    // Read-only: the stored outcome of earlier grant-stop requests for several participants.
    case 'grant-stops': return (stops ?? await import('./grant-stop.ts')).grantStops(db, args, now)
    case 'grants': {
      const scope = grantScope(args)
      const { rows, checks } = transaction(db, () => {
        const time = now()
        const rows = grantRows(db, scope.connection, scope.agent)
        // A single grant won't repeat its SQL. Keep its live-ceiling scan streaming.
        const checks = rows.length > 1 ? new GrantListing(db) : db
        for (const row of rows) {
          if (row.ended || !expired(checks, row, time)) continue
          checks.prepare("UPDATE grants SET ended=1, reason='expired' WHERE connection=? AND agent=?")
            .run(row.connection, row.agent)
          row.ended = 1
          row.reason = 'expired'
        }
        return { rows, checks }
      })
      return listing(rows.map(grant => {
        const { ceiling, activated, revoked, ...row } = grant
        const renewalBlocked = renewalBlock(checks, grant, installation)
        const programs = GrantListing.decode<string[]>(checks, row.programs)
        return { ...row, write: !!row.write, ended: !!row.ended, programs,
          renewable: !renewalBlocked, renewalBlocked }
      }), scope.json)
    }
    case 'stop':
      check(!args.length, 'Unexpected arguments')
      return stop(db, now)
    case 'resume':
      check(!args.length, 'Unexpected arguments')
      db.exec("DELETE FROM flags WHERE name='stop'")
      return 'Resumed'
    case 'up':
      check(!args.length, 'Expected up')
      return (supervisor ?? await import('./supervisor.ts')).up(db, installation)
    case 'observe':
      check(asJson, 'Expected observe --json')
      return JSON.stringify((supervisor ?? await import('./supervisor.ts')).observe(db, installation))
    case 'recover':
      check(args.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(args[0]!), 'Expected recover <observed run>')
      return (supervisor ?? await import('./supervisor.ts')).up(db, installation, args[0])
    case 'shutdown':
      check(!args.length, 'Expected shutdown')
      return (supervisor ?? await import('./supervisor.ts')).shutdown(db)
    case 'harness': {
      const [mode, format] = args
      check(args.length === 2 && format === '--json' && (mode === 'on' || mode === 'off' || mode === 'status'),
        'Expected harness on|off|status --json')
      if (mode !== 'status') setHarness(db, mode === 'on')
      return JSON.stringify({ harnessEnabled: harnessEnabled(db) })
    }
    case 'status': {
      if (args.length === 2 && args[0] === '--manager' && args[1] === '--json') {
        const router = routerStatus(db, now())
        // harnessSupported is reported only for a live router: whether that run serves the guide.
        return JSON.stringify({ setup: startupReadiness(db), harnessEnabled: harnessEnabled(db),
          ...router?.live ? { harnessSupported: harnessServed(db, router.boot) } : {}, stopped: stopped(db), enrolling: enrolling(db, now()),
          router: router?.live ? { live: true, workers: router.workers, started: router.started } : { live: false } })
      }
      check(!args.length || asJson, 'Expected status [--json]')
      const { logon } = registration ?? await import('./logon.ts')
      const router = routerStatus(db, now())
      return listing({ logon: logon('status', installation, startup), setup: startupReadiness(db), stopped: stopped(db),
        enrolling: enrolling(db, now()), router: router?.live ?
          { ...router, harnessRevision: harnessRevision(db, router.boot) } : router ?? { live: false } }, asJson)
    }
    default: throw new Error('Expected start, up, shutdown, observe, recover, logon, config, harness, enroll, approvals, approve, deny, connections, relabel, ceiling, program, grant, grant-stop, grant-stops, grants, inventory, revoke, stop, resume or status')
  }
}

export async function cli([command = '', ...args]: string[], now = Date.now, installation = resolve(import.meta.dirname, '..'),
                          startup?: string) {
  if (command === 'harness' && args[0] === 'compose') {
    check(args.length === 2 && args[1] === '--json', 'Expected harness compose --json')
    const input = await readJsonInput(8192).catch(() => { throw new Error('Invalid harness settings') })
    const db = openDatabase()
    try { return JSON.stringify(composeHarness(input, harnessEnabled(db), now())) } finally { db.close() }
  }
  if (command === 'harness' && args[0] === 'guide') {
    const [, action, format] = args
    check(args.length === 3 && format === '--json' && ['show', 'set', 'reset'].includes(action!), 'Expected harness guide show|set|reset --json')
    const { manageHarnessGuide } = await import('./harness-guide.ts')
    const before = manageHarnessGuide('inspect')
    if (action === 'show' || before.status !== 'ok') return JSON.stringify(before)
    const input = action === 'reset' ? { text: null } : await readJsonInput(65536).catch(() => null)
    check(input && typeof input === 'object' && !Array.isArray(input), 'Expected {"text":"..."} on standard input')
    return JSON.stringify(manageHarnessGuide('apply', { ...input, baseline: before.baseline }))
  }
  if (command === 'logon') {
    const [action, flag] = args
    check(action && ['on', 'off', 'status'].includes(action) && (args.length === 1 ||
      (args.length === 2 && flag === '--json')), 'Expected logon on|off|status [--json]')
    const { logon } = registration ?? await import('./logon.ts')
    return listing(logon(action, installation, startup), !!flag)
  }
  if (command === 'start') {
    const { values } = parseArgs({ args, options: {
      probe: { type: 'boolean' }, local: { type: 'boolean' }, port: { type: 'string' },
    } })
    check(values.port === undefined || /^\d+$/.test(values.port), 'Invalid port')
    const port = values.port === undefined ? undefined : Number(values.port)
    check(port === undefined || (Number.isInteger(port) && port >= 0 && port <= 65535), 'Invalid port')
    const { startRouter } = await import('./router.ts')
    const generation = process.env.ILSON_GENERATION === undefined ? undefined : Number(process.env.ILSON_GENERATION)
    delete process.env.ILSON_GENERATION
    const { url } = await startRouter({ ...values, port, now, generation }).catch(error => {
      // Keep native listener errors for programmatic callers; explain them at the operator's entry point.
      if (error.syscall === 'listen' && error.address === '127.0.0.1' && Number.isInteger(error.port)) {
        throw routerBindError(error, error.port)
      }
      const code = ownerCode(error)
      if (code === 'public_url_missing' || code === 'issuer_mismatch') throw new StartupError(code)
      throw error
    })
    engineLog('Listening', { port: Number(new URL(url).port), pid: process.pid })
    return 'Listening on ' + url
  }
  if (command === 'config') {
    if (args[0] === 'show' && (args.length === 1 || (args.length === 2 && args[1] === '--json'))) {
      return listing(config(), args[1] === '--json')
    }
    check(args.length === 3 && args[0] === 'set' && args[1] === 'public-url', 'Expected config set public-url <url> or config show')
    config(args[2])
    return 'Configured'
  }
  if (command === 'inventory') {
    check(args.length === 1 && args[0] === '--json', 'Expected inventory --json')
    const { inventory } = inspection ?? await import('./inventory.ts')
    return JSON.stringify(inventory(now))
  }
  // Host commands: JSON on stdin, JSON on stdout or stderr. They never initialize a home.
  if (managedCommands.has(command)) return runHostCommand(command, args, readJsonInput, now)
  const db = openDatabase()
  try { return await stateCommand(db, command, args, now, installation, startup) } finally { db.close() }
}

if (import.meta.main) {
  const outer = process.argv[2] === 'start' && !process.env.ILSON_LAUNCHED
  delete process.env.ILSON_LAUNCHED
  const result = outer
    ? import('./supervisor.ts').then(({ runEngine }) => runEngine(process.argv.slice(3), false))
    : cli(process.argv.slice(2))
  result.then(message => { if (message) console.log(message) }, error => {
    if (process.argv[2] === 'start') {
      engineLog(ownerCode(error) === 'router_port_in_use' || error.code === 'EADDRINUSE' ? 'Router port already in use' :
        ownerCode(error) === 'router_port_unavailable' ? 'Router port unavailable' :
        ownerCode(error) === 'public_url_missing' ? 'Missing public URL' :
        ownerCode(error) === 'issuer_mismatch' ? 'Issuer mismatch' :
        ownerCode(error) === 'database_incompatible' ? 'Unsupported database format' :
        ownerCode(error) === 'config_invalid' || error instanceof SyntaxError || error.name === 'ZodError' ? 'Invalid configuration' : 'Router startup failed')
    }
    if (process.argv[2] === 'inventory' && error.code === 'uninitialized') {
      console.error('[uninitialized] Cannot read ilson inventory. Initialize this Ilson home first.')
    } else console.error(error.message)
    process.exitCode = 1
  })
}

