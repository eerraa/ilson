import { Worker } from 'node:worker_threads'
import { fail } from './protocol.ts'
import type { Args, Call, Config, Failure, Result } from './protocol.ts'

// Every worker of a cloud connection searches through this one process. A search reads and matches without a pause that
// others could use, and one regular expression can run for ever. So each search has a thread of its own while it runs:
// searches do not wait for each other, and one that does not end is stopped alone.
type Search = Args<'pc_grep' | 'pc_glob'>
export type SearchJob = { args: Search, deadline: number, answerBytes?: number }
type Thread = { worker: Worker, busy: boolean, cursors: Set<string>, ended: boolean }
type Reply = { result: Result } | { error: Failure }
const most = 8
// A search looks at its deadline every 10 ms. One that is this late will not end by itself.
const grace = 250
const threads = new Set<Thread>()
const waiting = new Set<() => void>()

function wake() {
  for (const next of [...waiting]) next()
}

function open(config: Config) {
  const worker = new Worker(new URL('./search-thread.ts', import.meta.url), { workerData: config })
  worker.unref()
  const thread: Thread = { worker, busy: false, cursors: new Set(), ended: false }
  const gone = () => {
    thread.ended = true
    threads.delete(thread)
    wake()
  }
  // The search that runs there hears of it by its own listener.
  worker.on('error', gone)
  worker.on('exit', gone)
  threads.add(thread)
  return thread
}

function free(config: Config, cursor?: string) {
  if (cursor) {
    const owner = [...threads].find(t => t.cursors.has(cursor))
    if (!owner) fail('invalid', 'Cursor expired. Restart the search without a cursor', { reason: 'cursor_expired' })
    return owner.busy ? undefined : owner
  }
  const idle = [...threads].filter(t => !t.busy).sort((a, b) => a.cursors.size - b.cursors.size)[0]
  // Rather a new thread than one that keeps the cursors of others.
  return idle && (!idle.cursors.size || threads.size >= most) ? idle : threads.size < most ? open(config) : undefined
}

export async function search(config: Config, args: Search, call: Call): Promise<Result> {
  let thread
  while (!(thread = free(config, args.cursor))) {
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer)
        waiting.delete(done)
        call.controller.signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, call.left())
      waiting.add(done)
      call.controller.signal.addEventListener('abort', done, { once: true })
    })
    call.check()
  }
  const { worker, cursors } = thread
  thread.busy = true
  let timer: NodeJS.Timeout | undefined
  const stop = () => { void worker.terminate() }
  const cancel = () => {
    worker.postMessage('cancel')
    clearTimeout(timer)
    timer = setTimeout(stop, grace)
  }
  const done = Promise.withResolvers<Reply | undefined>()
  const ended = () => done.resolve(undefined)
  let reply: Reply | undefined
  try {
    worker.once('message', done.resolve)
    worker.once('exit', ended)
    call.controller.signal.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(stop, call.left() + grace)
    worker.postMessage({ args, deadline: call.end, answerBytes: call.answerBytes } satisfies SearchJob)
    reply = await done.promise
  } finally {
    clearTimeout(timer)
    call.controller.signal.removeEventListener('abort', cancel)
    worker.off('message', done.resolve)
    worker.off('exit', ended)
    thread.busy = false
    wake()
  }
  if (!reply) fail('deadline', 'The search did not end in time and was stopped. Use a simpler pattern or a smaller folder')
  if ('error' in reply) throw reply.error
  if (args.cursor) cursors.delete(args.cursor)
  const { nextCursor } = reply.result
  if (typeof nextCursor === 'string') cursors.add(nextCursor)
  // search.ts keeps the last 16 of a thread.
  if (cursors.size > 16) cursors.delete(cursors.values().next().value!)
  return reply.result
}
