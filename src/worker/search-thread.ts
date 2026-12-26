import { parentPort, workerData } from 'node:worker_threads'
import { failure } from './protocol.ts'
import type { Call } from './protocol.ts'
import { find } from './search.ts'
import type { SearchJob } from './search-pool.ts'

// One search at a time. The cursors it hands out live in this thread (search-pool.ts).
let current: Pick<Call, 'cancelled' | 'answerBytes' | 'left'> | undefined
parentPort!.on('message', async (message: SearchJob | 'cancel') => {
  if (message === 'cancel') {
    if (current) current.cancelled = true
    return
  }
  const { args, deadline, answerBytes } = message
  const call = current = { cancelled: false, answerBytes, left: () => Math.max(0, deadline - Date.now()) }
  try { parentPort!.postMessage({ result: await find(workerData, args, call as unknown as Call) }) }
  catch (e) { parentPort!.postMessage({ error: failure(e) }) }
})
