// Pinned owner process, one invocation per managed PC attempt. The external
// peer owns inference. Only the grant for this attempt's empty mailbox is spent.
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { z } from 'zod'
import { openIlsonTask } from './pi-task.ts'
import { checkManagement, openManagement } from '../management-state.ts'
import { requireLive } from './managed-store.ts'
import { checkPermission } from '../grants.ts'
import { grantStop } from '../core/grant-stop.ts'
import { snapshotAt, stopCount, hash } from '../state.ts'
import { efforts } from '../effort.ts'
import { managedRpc, readTools } from './managed-pi-rpc.ts'
import { DotSetupStopped, DotStopped, dotInput, type DotChannel, type DotReads } from './transports/managed-pi-dot.ts'
import { ManagedError, bindingFor, digest } from './managed-records.ts'
import { recoverDotSession } from './managed-pi.ts'

const common = {
  runId: z.string().min(1), attemptId: z.string().min(1), grantDigest: z.string().length(64),
  connection: z.uuid(), agent: z.string(), generation: z.string(), cwd: z.string(), privateDir: z.string(),
  modelId: z.string().min(1), effort: z.enum(efforts), deadline: z.int().positive(),
  followUps: z.int().nonnegative(), prompt: z.string().min(1),
}
const input = z.strictObject({
  ...common, proposals: z.boolean(), box: z.strictObject({ connection: z.uuid(), agent: z.string(), root: z.string(), generation: z.string() }),
})
// The automatic transport: no exchange folder or grant. Read-only, no proposals.
const dotTask = z.strictObject({ ...common, proposals: z.literal(false).optional(), dot: dotInput })
const final = z.strictObject({
  state: z.enum(['DONE', 'QUESTION', 'BLOCKED']), body: z.string().trim().min(1).max(16384),
  operation: z.record(z.string(), z.unknown()).optional(),
})

// b is a, or lies inside a.
const within = (a: string, b: string) => { const r = relative(a, b); return !r || !r.startsWith('..') && !isAbsolute(r) }

// A stop before any turn left. Only codes, never a message, path or token, go out.
const setupCodes = new Set(['dot_files_changed', 'invalid_manifest', 'dot_reads_revoked', 'private_dir_mismatch'])
function setupCode(error: unknown, signal: AbortSignal, deadline: number) {
  if (signal.aborted) return Date.now() >= deadline ? 'deadline_reached' : 'cancelled'
  const message = error instanceof Error ? error.message : ''
  if (setupCodes.has(message)) return message
  if (message === 'budget_exhausted') return 'deadline_reached'
  if (error instanceof ManagedError || message === 'authority_lost') return 'authority_lost'
  return 'setup_failed'
}

type Report = (note: string, meta?: { step: number, packetId: string }) => void
type ReadsFactory = (db: Parameters<typeof managedRpc>[0], runId: string, attemptId: string, signal: AbortSignal,
  cwd: string, files: Array<{ path: string, bytes: number, sha256: string }>) => DotReads

export async function runManagedHost(raw: unknown, signal: AbortSignal, report: Report, channel?: DotChannel,
    reads?: ReadsFactory) {
  if (raw && typeof raw === 'object' && 'dot' in raw) {
    try {
      const parsed = dotTask.safeParse(raw)
      if (!parsed.success) throw new DotStopped('invalid_input')
      return await runDotHost(parsed.data, signal, report, channel, reads)
    } finally { channel?.close?.() }
  }
  const data = input.parse(raw)
  const { runId, attemptId, connection, agent, generation, cwd, privateDir, box, modelId, effort, deadline, followUps } = data
  const db = openManagement(true, 'unavailable')
  try {
    checkManagement(db, 'unavailable')
    signal.throwIfAborted()
    const binding = snapshotAt(db, Date.now, now => requireLive(db, runId, attemptId, now))
    if (binding.mode !== 'pi_bridge' || binding.connection !== connection || binding.worker_agent !== agent ||
        binding.generation !== generation || binding.grant_digest !== data.grantDigest ||
        binding.session_attempt === attemptId || connection === box.connection)
      throw Error('Invalid task binding')
    const worker = snapshotAt(db, Date.now, now => checkPermission(db, connection, agent, now, stopCount(db), true))
    if (!worker || worker.write || worker.commands !== 'none') throw Error('Expected a read-only worker grant')
    const grant = () => snapshotAt(db, Date.now, now => checkPermission(db, box.connection, box.agent, now, stopCount(db), true))
    const exchange = grant()
    if (!exchange?.write || exchange.root !== box.root || exchange.commands !== 'none' ||
        'legacy:' + exchange.edition !== box.generation) throw Error('Invalid exchange')
    let result: z.infer<typeof final> | undefined
    const rpc = managedRpc(db, runId, attemptId, signal)
    let lost = false
    const flow = await openIlsonTask({
      task: runId, agent, generation, cwd, privateDir, exchangeDir: box.root,
      managed: { runId, attemptId, connection, exchangeConnection: box.connection,
        exchangeAgent: box.agent, exchangeGeneration: box.generation },
      modelId, effort, followUps, deadline, authorized: () => !signal.aborted && !lost, requireProfileAck: true,
      allow: readTools, onProgress: note => report(note),
      async rpc(method, params, abort) {
        try { return await rpc(method, params, abort) }
        catch (error) { lost = true; throw error }
      },
      ...(binding.session_file && { resume: binding.session_file }),
      async evidence(text) {
        result = undefined
        try {
          const parsed = final.parse(JSON.parse(text))
          if (parsed.operation && (!data.proposals || parsed.state !== 'DONE')) throw Error()
          result = parsed
        } catch { return { revision: '', status: 'missing', op: 'invalid_final_json' } }
        // This digest identifies only the proposed reply, never a checked file.
        return { status: 'candidate', revision: hash(text) }
      },
    })
    const abort = () => { void flow.abort().catch(() => {}) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const outcome = await flow.run(data.prompt)
      if (outcome.status !== 'candidate' || !result) throw Error('No submission candidate')
    } finally {
      signal.removeEventListener('abort', abort)
      flow.dispose()
      const live = grant()
      // Retire only the dedicated, explicitly registered exchange grant.
      if (!live || live.root !== box.root || 'legacy:' + live.edition !== box.generation) throw Error('Exchange changed')
      const stopped = JSON.parse(await grantStop(db, [box.connection, box.agent, '--wait-ms', '5000', '--json'], Date.now))
      if (!stopped.ended || !stopped.drained || stopped.uncertain) throw Error('Unsettled exchange')
    }
    signal.throwIfAborted()
    snapshotAt(db, Date.now, now => requireLive(db, runId, attemptId, now))
    return { ok: true, runId, attemptId, acceptedModel: modelId, acceptedProfile: effort, result }
  } finally { db.close() }
}

async function runDotHost(data: z.infer<typeof dotTask>, signal: AbortSignal, report: Report, channel?: DotChannel,
    reads?: ReadsFactory) {
  const { runId, attemptId, connection, agent, generation, cwd, privateDir, modelId, effort, deadline, followUps, dot } = data
  if (!channel) throw new DotStopped('setup_failed')
  const db = openManagement(true, 'unavailable')
  try {
    checkManagement(db, 'unavailable')
    // An attempt opens one SDK session. A relaunch only recovers a session left behind.
    const known = bindingFor(db, runId)
    if (known?.attempt_id === attemptId && known.session_attempt === attemptId) {
      if (await recoverDotSession(runId, attemptId)) throw Error('crash_recovered_uncertain')
      throw Error('Invalid task binding')
    }
    const files = dot.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))
    let view: DotReads | undefined
    let result: z.infer<typeof final> | undefined
    let lost = false
    let flow: Awaited<ReturnType<typeof openIlsonTask>>
    try {
      signal.throwIfAborted()
      const binding = snapshotAt(db, Date.now, now => requireLive(db, runId, attemptId, now))
      if (binding.mode !== 'pi_bridge' || binding.connection !== connection || binding.worker_agent !== agent ||
          binding.generation !== generation || binding.grant_digest !== data.grantDigest ||
          binding.session_attempt === attemptId) throw Error('authority_lost')
      const worker = snapshotAt(db, Date.now, now => checkPermission(db, connection, agent, now, stopCount(db), true))
      if (!worker || worker.write || worker.commands !== 'none' || worker.root !== cwd) throw Error('authority_lost')
      // Every attempt gets a new private folder of its own: a real directory, apart from the
      // project, holding no session history. The previous attempt's folder is refused.
      if (!isAbsolute(privateDir) || realpathSync.native(privateDir) !== privateDir ||
          !lstatSync(privateDir).isDirectory() || privateDir === binding.session_dir_real ||
          within(cwd, privateDir) || within(privateDir, cwd) ||
          readdirSync(privateDir).some(name => name.toLowerCase().endsWith('.jsonl')))
        throw Error('private_dir_mismatch')
      // Loaded only for the dot transport, so the file exchange never depends on it.
      const create: ReadsFactory = reads ?? (await import('./transports/managed-dot-reads.ts')).createDotReads
      flow = await openIlsonTask({
        task: runId, agent, generation, cwd, privateDir,
        // Created once the managed session is open; the task closes it.
        dot: { channel, conn: dot.conn, peerRef: dot.peerRef, files,
          reads: () => view = create(db, runId, attemptId, signal, cwd, files) },
        managed: { runId, attemptId, connection, dot: { conn: dot.conn, peerRef: dot.peerRef, filesDigest: digest(files) } },
        modelId, effort, followUps, deadline, authorized: () => !signal.aborted && !lost, requireProfileAck: true,
        allow: readTools, onProgress: (note, o) => report(note, o.step === undefined || o.packetId === undefined
          ? undefined : { step: o.step, packetId: o.packetId }),
        async rpc(method, params, abort, toolCallId) {
          if (!view) throw Error('Reads unavailable')
          try { return await view.rpc(method, params, abort, toolCallId) }
          catch (error) { lost = true; throw error }
        },
        async evidence(text) {
          result = undefined
          try {
            const parsed = final.parse(JSON.parse(text))
            if (parsed.operation) throw Error()
            result = parsed
          } catch { return { revision: '', status: 'missing', op: 'invalid_final_json' } }
          return { status: 'candidate', revision: hash(text) }
        },
      })
    } catch (error) {
      // Before any turn: known only when Ilson closed the opened session itself, or
      // when this attempt never opened one. A recovered crash stays uncertain.
      if (error instanceof DotSetupStopped) throw new DotStopped(setupCode(error.cause, signal, deadline))
      const after = bindingFor(db, runId)
      if (!(error instanceof Error && error.message === 'crash_recovered_uncertain') &&
          after?.attempt_id === attemptId && after.session_attempt !== attemptId && after.status !== 'uncertain')
        throw new DotStopped(setupCode(error, signal, deadline))
      throw error
    }
    const abort = () => { void flow.abort().catch(() => {}) }
    signal.addEventListener('abort', abort, { once: true })
    let reason: string | undefined, failure: unknown = Error('No submission candidate'), recorded
    try {
      signal.throwIfAborted()
      const outcome = await flow.run(data.prompt)
      reason = outcome.status === 'candidate' && result ? 'done'
        : flow.ended() ?? (signal.aborted ? 'aborted' : 'final_invalid')
    } catch (error) {
      failure = error
      reason = flow.ended()
    } finally {
      signal.removeEventListener('abort', abort)
      // Closes the SDK session, the transport and the reads before the record and the lock.
      recorded = flow.dispose(reason ?? (signal.aborted ? 'aborted' : undefined))
    }
    if (reason !== 'done' || !result) {
      // {ok:false,reasonCode} only when Ilson recorded a known stop and closed the session row.
      // Anything else leaves the caller to treat the attempt as uncertain.
      if (reason && flow.stopped() === 'clean' && recorded === 'aborted')
        throw new DotStopped(reason === 'aborted' ? Date.now() >= deadline ? 'deadline_reached' : 'cancelled' : reason)
      throw failure
    }
    signal.throwIfAborted()
    snapshotAt(db, Date.now, now => requireLive(db, runId, attemptId, now))
    return { ok: true, runId, attemptId, acceptedModel: modelId, acceptedProfile: effort, result }
  } finally { db.close() }
}
