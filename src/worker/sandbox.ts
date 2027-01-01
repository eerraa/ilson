import { parentPort, workerData } from 'node:worker_threads'
import { setTimeout as delay } from 'node:timers/promises'
import { InlineCodemodeSandbox, loadQuickJSWasm } from '@earendil-works/pi-codemode'
import { DISCOVERY_GLOBALS, discover } from '@earendil-works/pi-codemode/discovery'
import type { DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import type { Failure } from './protocol.ts'
import type { jobOutputs } from './job-outputs.ts'
import type { Route } from './catalog-binding.ts'
import { buildCatalog } from './catalog-discovery.ts'
import { invokeCatalog } from './catalog-call.ts'
import { LOOKUP_GLOBALS, lookup, lookupNote } from './catalog-lookup.ts'
import { uiDiff } from './ui-diff.ts'

const port = parentPort!
const { script, store, maxCalls, requestBytes, unusable } = workerData
const core: DiscoveryTool[] = workerData.tools
const routes: Route[] = workerData.routes
const programs = new Map(routes.map(r => [r.entry.namespace, r.program]))
const { tools, namespaces, routes: entries, overview } = buildCatalog(core, routes.map(r => r.entry),
    'Call tools.pc_read({path:"."}) etc. without agent. Check result.error?.code before using fields. ' +
    'Use Promise.all for independent reads. Await changes before checking their results. ' +
    'Follow nextCursor and return only the evidence needed. Keep op and arguments stable on retry. ' +
    'For asynchronous MCP work, await sleep(1000) between status calls. Back off to 5 s. Use a fresh op per poll. ' +
    'For a truncated pc_code reply, await readResult(scriptOutput) for {output?,value} or {error}. Filter before returning.',
)
const catalog = { tools, namespaces }
const lookupCatalog = { tools, namespaces, routes: entries, unusable }
const pending = new Map<number, (value: unknown) => void>()
let issued = 0
let batch: { index: number, tool: string, json: string | null, op?: string }[] = []

port.on('message', ({ index, answer }) => {
  pending.get(index)?.(answer)
  pending.delete(index)
})

// Inline pi delivers a VM turn's calls as microtasks. Check the whole burst
// before handing any of it to the worker, including a leading write.
function enqueue(tool: string, args: unknown, signal: AbortSignal) {
  const index = issued++
  if (index >= maxCalls) {
    if (index === maxCalls) port.postMessage({ limit: true })
    return
  }
  const json = JSON.stringify(args ?? null)
  const op = args && typeof args === 'object' && 'op' in args && typeof args.op === 'string' &&
    args.op.length <= 256 ? args.op : undefined
  const reply = Promise.withResolvers<unknown>()
  pending.set(index, reply.resolve)
  if (!batch.length) queueMicrotask(() => {
    if (issued <= maxCalls && !signal.aborted) port.postMessage({ batch })
    batch = []
  })
  batch.push({ index, tool, op, json: Buffer.byteLength(json) > requestBytes ? null : json })
  return reply.promise
}

// Retrieve a clipped result inside the next VM turn. Each page still goes
// through ordinary pc_job admission, grant checks and receipt accounting.
type SavedPage = Extract<typeof jobOutputs.pc_job._output, { scriptOutput: string }>
async function readResult(scriptOutput: unknown, { signal }: { signal: AbortSignal }) {
  if (typeof scriptOutput !== 'string') return { error: { code: 'invalid', message: 'Expected a scriptOutput id' } }
  let json = '', cursor = 0
  for (let i = 0; i < 16; i++) {
    if (signal.aborted) return
    const page = await enqueue('pc_job', { scriptOutput, cursor }, signal) as SavedPage | { error: Failure } | undefined
    if (!page || 'error' in page) return page
    if ('outputRemoved' in page) return { error: { code: 'not_found', message: 'Saved output unavailable' } }
    if ('outputError' in page) return { error: { code: 'invalid', message: page.outputError } }
    if (page.nextCursor > 512 * 1024 || page.nextCursor <= cursor) break
    json += page.output
    if (!page.more) return JSON.parse(json)
    cursor = page.nextCursor
  }
  return { error: { code: 'too_large', message: 'Use pc_job pages from cursor 0 for this result' } }
}

// A single host wait consumes wall time but no job or receipt. The parent
// also terminates this isolate on cancellation and at the script deadline.
let sleeping = false
async function sleep(ms: unknown, { signal }: { signal: AbortSignal }) {
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > 10000 || sleeping) {
    throw new Error('Use one awaited sleep at a time, 1 to 10000 integer milliseconds')
  }
  sleeping = true
  try { await delay(ms, undefined, { signal }) } finally { sleeping = false }
  return null
}

// This thread is disposable. The parent measures active time and can
// terminate even a synchronous built-in that never polls for interrupts.
const sandbox = new InlineCodemodeSandbox({
  wasm: loadQuickJSWasm(), memoryLimitBytes: 256 * 1024 * 1024,
  timeoutMs: Infinity, interruptBudget: Infinity,
  tools: tools.map(tool => ({ ...tool, execute: (args, { signal }) => {
    const entry = entries.get(tool.name)
    return entry ? invokeCatalog(entry, programs.get(entry.namespace)!, args, signal, enqueue)
      : enqueue(tool.name, args, signal)
  } })),
  globals: [{ name: 'recovery', execute: () => workerData.recovery },
    { name: 'sleep', execute: sleep }, { name: 'readResult', execute: readResult }, {
    name: 'uiDiff', spread: true,
    execute(args: unknown) {
      if (!Array.isArray(args) || !args.length || args.length > 2) throw new Error('Expected uiDiff(current, previous?)')
      return uiDiff(args[0], args[1])
    },
  }, ...DISCOVERY_GLOBALS.map(name => ({
    name, spread: true,
    execute(args: unknown) {
      if (!Array.isArray(args)) throw new Error('Expected discovery arguments')
      if (name === 'api' && !args.length) return namespaces.length > 1 ? overview() + '\n\n' + lookupNote : overview()
      return discover(catalog, name, args)
    },
  })), ...LOOKUP_GLOBALS.map(name => ({
    name, spread: true,
    execute(args: unknown) {
      if (!Array.isArray(args)) throw new Error('Expected ' + name + ' arguments')
      return lookup(lookupCatalog, name, args)
    },
  }))],
})
// Pi copies store keys into ordinary objects by assignment in both directions.
// Disable the legacy setter only in this disposable Node isolate. QuickJS and
// the agent worker keep their own intrinsics.
if (!Reflect.deleteProperty(Object.prototype, '__proto__')) throw new Error('Cannot preserve store keys')
const result = await sandbox.execute(script, { store })
await sandbox.close()
port.postMessage({ result })
