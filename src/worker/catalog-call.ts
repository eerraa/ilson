import type { CatalogEntry } from './catalog-types.ts'
import type { jobOutputs } from './job-outputs.ts'
import type { Failure } from './protocol.ts'

type Enqueue = (tool: string, args: unknown, signal: AbortSignal) => Promise<unknown> | undefined
type Page = typeof jobOutputs.pc_exec._output | { error: Failure }
const error = (code: string, message: string, job?: string) => ({ error: { code, message }, ...(job && { job }) })

// No independent command channel. A catalog invocation is one journaled pc_exec
// followed, if needed, by ordinary pc_job reads from the beginning of its log.
export async function invokeCatalog(entry: CatalogEntry, program: string, args: unknown,
                                    signal: AbortSignal, enqueue: Enqueue) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).length !== ('expectedSession' in args ? 3 : 2) ||
      !('op' in args) || typeof args.op !== 'string' || !args.op || !('input' in args) ||
      !args.input || typeof args.input !== 'object' || Array.isArray(args.input)) {
    return error('invalid', 'Expected {op, input: {...}}')
  }
  const expectedSession = 'expectedSession' in args ? args.expectedSession : undefined
  if ('expectedSession' in args && (!entry.reuse || typeof expectedSession !== 'string' || !expectedSession)) {
    return error('invalid', 'expectedSession requires a reusable MCP server and a previous session')
  }
  const request = JSON.stringify({ namespace: entry.namespace, name: entry.name, input: args.input, expectedSession })
  const exec = { op: args.op, program, args: [request], waitSeconds: 30 }
  let page = await enqueue('pc_exec', exec, signal) as Page | undefined
  if (!page || 'error' in page) return page
  const { job, code, totalBytes } = page
  if (page.status === 'running') return error('pending', 'Check pc_job with this job before continuing.', job)
  const incomplete = () => error('incomplete', 'Outcome uncertain. Inspect pc_job before another action.', job)
  if (typeof totalBytes !== 'number' || totalBytes > 1024 * 1024 + 256) return incomplete()
  let json = '', cursor = 0
  const pageBudget = 32
  for (let count = 1; ; count++) {
    if (signal.aborted || !page) return incomplete()
    if ('error' in page) return { error: page.error, job }
    if (page.job !== job || page.status !== 'exited' || page.code !== code || page.totalBytes !== totalBytes ||
        page.droppedRange || page.droppedBytes || page.outputTruncated || page.outputRemoved || page.outputError ||
        !page.output || page.nextCursor !== cursor + Buffer.byteLength(page.output) ||
        page.nextCursor > totalBytes) return incomplete()
    json += page.output
    cursor = page.nextCursor
    if (page.more === false && cursor === totalBytes) {
      try {
        const result = JSON.parse(json)
        if (code === 0 && Object.hasOwn(result, 'value')) {
          return { value: result.value, job, ...(entry.reuse && result.session && { session: result.session }),
            ...(entry.png && result.images && { images: result.images }) }
        }
        if (code === 1 && typeof result.error?.code === 'string' && typeof result.error.message === 'string') {
          return { error: result.error, job }
        }
      } catch { /* No valid bridge response. */ }
      return incomplete()
    }
    if (!page.more || cursor >= totalBytes) return incomplete()
    // Escaping the bridge JSON again for each log page can double its size on the wire.
    // Allow one more budget if at least half the bytes arrived. Keep tiny pages bounded.
    if (count === 2 * pageBudget || (count === pageBudget && cursor * 2 < totalBytes)) {
      return error('incomplete', 'The job output needs more pages. Read pc_job with this job from cursor 0, not a new tool call.', job)
    }
    page = await enqueue('pc_job', { job, cursor }, signal) as Page | undefined
  }
}
