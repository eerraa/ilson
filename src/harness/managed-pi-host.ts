// Pinned owner process, one invocation per managed PC attempt. The external
// peer owns inference. Only the grant for this attempt's empty mailbox is spent.
import { z } from 'zod'
import { openIlsonTask } from './pi-task.ts'
import { checkManagement, openManagement } from '../management-state.ts'
import { requireLive } from './managed-store.ts'
import { checkPermission } from '../grants.ts'
import { grantStop } from '../core/grant-stop.ts'
import { snapshotAt, stopCount, hash } from '../state.ts'
import { efforts } from '../effort.ts'
import { managedRpc, readTools } from './managed-pi-rpc.ts'

const input = z.strictObject({
  runId: z.string().min(1), attemptId: z.string().min(1), grantDigest: z.string().length(64),
  connection: z.uuid(), agent: z.string(), generation: z.string(), cwd: z.string(), privateDir: z.string(),
  modelId: z.string().min(1), effort: z.enum(efforts), deadline: z.int().positive(),
  followUps: z.int().nonnegative(), prompt: z.string().min(1), proposals: z.boolean(),
  box: z.strictObject({ connection: z.uuid(), agent: z.string(), root: z.string(), generation: z.string() }),
})
const final = z.strictObject({
  state: z.enum(['DONE', 'QUESTION', 'BLOCKED']), body: z.string().trim().min(1).max(16384),
  operation: z.record(z.string(), z.unknown()).optional(),
})

export async function runManagedHost(raw: unknown, signal: AbortSignal, report: (note: string) => void) {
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
        'grant:' + exchange.edition !== box.generation) throw Error('Invalid exchange')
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
      if (!live || live.root !== box.root || 'grant:' + live.edition !== box.generation) throw Error('Exchange changed')
      const stopped = JSON.parse(await grantStop(db, [box.connection, box.agent, '--wait-ms', '5000', '--json'], Date.now))
      if (!stopped.ended || !stopped.drained || stopped.uncertain) throw Error('Unsettled exchange')
    }
    signal.throwIfAborted()
    snapshotAt(db, Date.now, now => requireLive(db, runId, attemptId, now))
    return { ok: true, runId, attemptId, acceptedModel: modelId, acceptedProfile: effort, result }
  } finally { db.close() }
}
