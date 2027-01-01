import { runHostCommand } from './register-work.ts'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { agentPattern, ceilingFolder, connectionPattern, expired, GrantListing, grantRows, renewalBlock } from './grants.ts'
import { config, displayNumber, enrolling, enrollment, explained, openDatabase, requestId, routerStatus, startupReadiness, stopped, sweep, transaction } from './state.ts'
import type { Ceiling } from './state.ts'
import { lastCalls } from './core/last-calls.ts'
import { describePolicy, readPolicy } from './core/policy-store.ts'
import { check, ownerCode, routerBindError, StartupError } from './core/owner-error.ts'
import { composeHarness } from './effort.ts'
import { harnessEnabled, harnessRevision, harnessServed, setHarness } from './core/connection-guide.ts'
import { readJsonInput } from './management-input.ts'
import { managedCommands } from './managed-commands.ts'
import { engineLog } from './log.ts'
import { approveConnection, checkCommands, liveConnection, pendingAttempt, planCeiling, planGrant, planRelabel, program, revokeConnection } from './core/owner-access.ts'

// A CLI process serves one command. For embedded callers (and the install smoke check),
// keep the modules ready: up/recover and shutdown, or grant-stop and the next call,
// must still enter their synchronous sections in invocation order.
const [supervisor, registration, inspection, stops] = import.meta.main ? [] : await Promise.all([
  import('./supervisor.ts'), import('./logon.ts'), import('./inventory.ts'), import('./grant-stop.ts'),
])

function policy(db: DatabaseSync, args: string[], now: () => number, installation: string, update = false) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    label: { type: 'string' }, folder: { type: 'string', multiple: true },
    write: { type: 'boolean' }, commands: { type: 'string', default: 'none' }, replace: { type: 'boolean' },
  } })
  const { label, commands, write = false } = values
  if (update) check(positionals.length === 1 && !values.replace && label === undefined, 'Expected ceiling set <connection>')
  else check(positionals.length === 1 && label?.trim(), 'Expected a request ID and --label')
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
    const request = positionals[0]!
    pendingAttempt(db, request, time)
    // A label names one live connection. Replacing it ends the old one first.
    const old = db.prepare('SELECT id FROM connections WHERE label=? AND NOT revoked').all(label!)
    check(!old.length || values.replace, 'That label is in use. Add --replace to end the old connection.')
    for (const { id: previous } of old) revokeConnection(db, String(previous))
    const folders = makeFolders()
    return 'Approved ' + approveConnection(db, request, label!, { folders, write, commands, programs: [] }, time)
  })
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
        request: requestId(String(row.attempt_hash)), number: displayNumber(String(row.attempt_hash)), redirect: row.redirect, claimedName: row.name, remote: row.remote,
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
      check(args.length === 1, 'Expected deny <request>')
      return transaction(db, () => {
        const { attempt } = pendingAttempt(db, args[0]!, now())
        db.prepare("UPDATE attempts SET status='denied' WHERE attempt_hash=?").run(attempt)
        return 'Denied'
      })
    }
    case 'connections': {
      check(!args.length || asJson, 'Expected connections [--json]')
      sweep(db, now())
      const rows = db.prepare('SELECT id,label,ceiling,revoked,activated FROM connections ORDER BY rowid').all()
      return listing(rows.map(row => ({
        ...row, ceiling: JSON.parse(String(row.ceiling)), revoked: !!row.revoked, activated: !!row.activated,
        // Where there is a policy it decides, not the ceiling.
        policy: describePolicy(readPolicy(db, String(row.id))),
        ...lastCalls(db, String(row.id)),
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

// The manager's own rules for the port, reviewed and applied at once.
async function setPort(port: number) {
  openDatabase().close() // A new home may choose its port before the first start.
  const { manageConnection, reservedPort } = await import('./connection-management.ts')
  const change = { action:'port', port }, plan = manageConnection('preview', change)
  const { status } = 'revision' in plan ? manageConnection('apply', { ...change, revision:plan.revision }) : plan
  if (status === 'config') throw new StartupError('config_invalid')
  if (status === 'locked') throw new StartupError('config_locked')
  const refused: Record<string, string> = {
    running:'Shut down the server and stop accepting new connections before you change its port.',
    reserved:`Port ${reservedPort} belongs to the manager page. Choose another one.`,
    stale:'Another program changed config.json meanwhile. Try again.',
  }
  check(status === 'ok' || status === 'unchanged', (refused[status] ?? 'Choose a port from 1024 to 65535.') + ' No change was saved.')
  return `Configured. Point your tunnel or proxy to http://127.0.0.1:${port}, then run up.`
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
      local: { type: 'boolean' }, port: { type: 'string' },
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
    check(args.length === 3 && args[0] === 'set' && (args[1] === 'public-url' || args[1] === 'port'),
      'Expected config set public-url <url>, config set port <number> or config show')
    if (args[1] === 'port') return setPort(Number(args[2]))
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
  try { return await stateCommand(db, command, args, now, installation, startup) }
  catch (error) { throw explained(db, error) } finally { db.close() }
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

