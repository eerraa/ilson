// Local commands for the trusted PC host. Short (<1 s), no network, no credentials held here.
//
// Contract for every command below:
// - Arguments carry only flags. Data for writes comes as one JSON value on stdin, at most
//   64 KiB (UTF-16 units). Nothing else is read from the command line.
// - Success: exit 0, one JSON line on stdout, always with ok: true.
// - Refusal or failure: exit 1, one JSON line on stderr {ok:false, code, ...}. Messages from
//   SQLite, the file system or the request are never echoed.
// - Reads (host-state, host-events, host-registration) open state.db read-only and never
//   create the home, the database or the managed tables.
// - Writes go through the ledger's managed command receipts: the same requestId with the same
//   input replays the stored answer with executionAllowed: false and never starts new work.
import type { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { checkManagement, openManagement, Refused, withManagement } from '../management-state.ts'
import { snapshotAt, type Clock } from '../state.ts'
import { ManagedError } from './managed-records.ts'
import { bindManagedRun, reportManagedDecision, resumeManagedRun, SettlementIncomplete, unbindManagedRun } from './managed-store.ts'
import { ackHostEvent, discardHostEvents, listHostEvents } from './host-events.ts'
import { cancelAcceptance, lockAcceptance, readHostState, readRegistration } from './host-state.ts'

export const inputLimit = 65536

export class ManagedCliFailure extends Error {
  readonly body: Record<string, unknown>
  constructor(body: Record<string, unknown>) {
    super(JSON.stringify(body))
    this.body = body
  }
}
const fail = (code: string, extra: Record<string, unknown> = {}): never => {
  throw new ManagedCliFailure({ ok: false, code, ...extra })
}

// Supplied by the verifier owner in src/verifier.ts: (db, data, clock?) for each of these. The clock
// is forwarded, not a time, so each command reads the time once it holds the write lock.
// Load only on a verifier command and refuse cleanly if unavailable.
const verifierExports = ['initHostVerifier', 'inspectHostVerifier', 'prepareManagedCheck', 'finalizeManagedCheck'] as const
type VerifierExport = typeof verifierExports[number]
type VerifierCommand = (db: DatabaseSync, data: unknown, now?: Clock) => unknown
export type ManagedCliOptions = { loadVerifier?: () => Promise<unknown> }

async function verifier(name: VerifierExport, options: ManagedCliOptions): Promise<VerifierCommand> {
  let module: unknown
  try {
    module = await (options.loadVerifier ? options.loadVerifier() : import('./verifier.ts'))
  } catch { return fail('verifier_unavailable') }
  const command = typeof module === 'object' && module !== null ? (module as Record<string, unknown>)[name] : undefined
  if (typeof command !== 'function') return fail('verifier_unavailable')
  return command as VerifierCommand
}

// Writes get the clock, not a time: each reads it once it holds the write lock.
type Write = (db: DatabaseSync, input: unknown, now: () => number, verify?: VerifierCommand) => unknown
const verify: Write = (db, input, now, command) => command!(db, input, now)

// managed-unbind completed after the server confirmed an acceptance. If the ledger refuses (for
// example the verifier detached first), the server's acceptance stands and this PC records the run
// as not settled locally. Only an exact, committed decision releases the lock.
const unbind: Write = (db, input, now) => {
  try { return unbindManagedRun(db, input, now) } catch (error) {
    const queryId = typeof input === 'object' && input !== null && (input as Record<string, unknown>).status === 'completed'
      ? (input as Record<string, unknown>).queryId : undefined
    if (error instanceof SettlementIncomplete) fail(error.message, { settlement: 'incomplete', queryId })
    throw error
  }
}

type Entry = { args: string[], run: Write, verifier?: VerifierExport, readOnly?: true }
const writes: Record<string, Entry> = {
  'managed-bind': { args: ['--json'], run: (db, input, now) => bindManagedRun(db, input, now) },
  'managed-resume': { args: ['--json'], run: (db, input, now) => resumeManagedRun(db, input, now) },
  'managed-unbind': { args: ['--json'], run: unbind },
  'managed-decision': { args: ['--json'], run: (db, input, now) => reportManagedDecision(db, input, now) },
  'acceptance-lock': { args: ['--json'], run: (db, input, now) => lockAcceptance(db, input, now) },
  'acceptance-cancel': { args: ['--json'], run: (db, input) => cancelAcceptance(db, input) },
  'host-events ack': { args: ['ack', '--json'], run: (db, input, now) => ackHostEvent(db, input, now()) },
  'host-events discard': { args: ['discard', '--json'], run: (db, input, now) => discardHostEvents(db, input, now()) },
  'verify-prepare': { args: ['--json'], run: verify, verifier: 'prepareManagedCheck' },
  'verify-finalize': { args: ['--json'], run: verify, verifier: 'finalizeManagedCheck' },
  'host-verifier init': { args: ['init', '--json'], run: verify, verifier: 'initHostVerifier' },
  // Owner registration lookup: activation and generations, on a read-only connection.
  'host-verifier inspect': { args: ['inspect', '--json'], run: verify, verifier: 'inspectHostVerifier', readOnly: true },
}

const reads = {
  'host-state': { options: { run: { type: 'string' }, json: { type: 'boolean' } } },
  'host-events': { options: { run: { type: 'string' }, attempt: { type: 'string' }, 'after-seq': { type: 'string' },
    limit: { type: 'string' }, json: { type: 'boolean' } } },
  'host-registration': { options: { json: { type: 'boolean' } } },
} as const

export { managedCommands } from '../managed-commands.ts'

function sqliteBusy(error: unknown) {
  const code = (error as { errcode?: number } | null)?.errcode
  return code !== undefined && [5, 6].includes(code & 0xff)
}

function failure(error: unknown): ManagedCliFailure {
  if (error instanceof ManagedCliFailure) return error
  if (error instanceof ManagedError) return new ManagedCliFailure({ ok: false, code: error.message })
  if (error instanceof Refused) return new ManagedCliFailure({ ok: false, code: error.message })
  if (sqliteBusy(error)) return new ManagedCliFailure({ ok: false, code: 'busy', retryable: true })
  return new ManagedCliFailure({ ok: false, code: 'internal_error' })
}

function answer(result: unknown) {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) fail('internal_error')
  const body = result as Record<string, unknown>
  if (body.ok !== true) {
    const { ok: _, code, ...rest } = body
    fail(typeof code === 'string' ? code : 'refused', rest)
  }
  return JSON.stringify(body)
}

function count(value: string | undefined, name: string) {
  if (value === undefined) return undefined
  if (!/^(0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value))) fail('invalid_arguments', { name })
  return Number(value)
}

async function read(command: keyof typeof reads, args: string[], now: () => number) {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({ args, options: reads[command].options, strict: true, allowPositionals: false })
      .values as unknown as Record<string, string | boolean | undefined>
  } catch { return fail('invalid_arguments') }
  if (values.json !== true) fail('invalid_arguments')
  const filter = {
    runId: values.run as string | undefined, attemptId: values.attempt as string | undefined,
    afterSeq: count(values['after-seq'] as string | undefined, 'after-seq'),
    limit: count(values.limit as string | undefined, 'limit'),
  }
  return withManagement(false, 'unavailable', db => {
    // One read snapshot, with the time read inside it (see snapshotAt).
    if (command === 'host-registration') return snapshotAt(db, now, time => readRegistration(db, time))
    if (command === 'host-state') return snapshotAt(db, now, time => readHostState(db, filter.runId, time))
    return listHostEvents(db, Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== undefined)))
  })
}

async function write(name: string, args: string[], input: (limit: number) => Promise<unknown>, now: () => number,
                     options: ManagedCliOptions) {
  const command = writes[name]
  if (!command || args.length !== command.args.length || args.some((arg, i) => arg !== command.args[i]))
    return fail('invalid_arguments')
  let data: unknown
  try { data = await input(inputLimit) } catch { return fail('invalid_input') }
  const loaded = command.verifier && await verifier(command.verifier, options)
  const run = (db: DatabaseSync) => command.run(db, data, now, loaded)
  if (command.readOnly) return withManagement(false, 'unavailable', run)
  // Never initialize a home here. An absent or foreign database is refused before any write.
  const db = openManagement(true, 'unavailable')
  try {
    db.exec('PRAGMA foreign_keys=ON')
    checkManagement(db, 'unavailable')
    return await run(db)
  } finally { db.close() }
}

export async function managedCli(command: string, args: string[], input: (limit: number) => Promise<unknown>,
                                 now: () => number = Date.now, options: ManagedCliOptions = {}): Promise<string> {
  try {
    if (command === 'host-events' && (args[0] === 'ack' || args[0] === 'discard'))
      return answer(await write('host-events ' + args[0], args, input, now, options))
    if (command === 'host-verifier') return answer(await write('host-verifier ' + args[0], args, input, now, options))
    if (Object.hasOwn(reads, command)) return answer(await read(command as keyof typeof reads, args, now))
    if (Object.hasOwn(writes, command)) return answer(await write(command, args, input, now, options))
    return fail('unknown_command')
  } catch (error) { throw failure(error) }
}
