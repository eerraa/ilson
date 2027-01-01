import { DatabaseSync } from 'node:sqlite'
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync, truncateSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { config, home } from './state.ts'

export function appendRow(path: string, line: Buffer, limit: number) {
  appendRows(path, [{ line }], limit)
}

// The router owns its agent logs. Engine writers take the cross-process
// lock below. Repair an interrupted previous writer before even rotating.
function rotate(path: string) {
  if (statSync(path + '.1', { throwIfNoEntry: false })) renameSync(path + '.1', path + '.2')
  renameSync(path, path + '.1')
}

const pendingLosses = new Map<string, number>()

function completeLength(path: string) {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
  if (!size) return 0
  const file = openSync(path, 'r')
  let end = size
  try {
    const chunk = Buffer.allocUnsafe(4096)
    while (end) {
      const n = Math.min(end, chunk.length)
      if (readSync(file, chunk, 0, n, end - n) !== n) throw Error('Short log read')
      const last = chunk.subarray(0, n).lastIndexOf(10)
      end -= n
      if (last >= 0) {
        end += last + 1
        break
      }
    }
  } finally { closeSync(file) }
  if (end === size) return size
  truncateSync(path, end)
  pendingLosses.set(path, (pendingLosses.get(path) ?? 0) + 1)
  return end
}

function append(path: string, data: Buffer, before: number) {
  try {
    appendFileSync(path, data)
  } catch (error) {
    // Roll back a partial append before retrying the same rows or loss notice.
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > before) truncateSync(path, before)
    throw error
  }
}

// Write one generation at most. Dequeue whole rows only after the append succeeds.
export function appendRows(path: string, rows: { line: Buffer }[], limit: number) {
  mkdirSync(dirname(path), { recursive: true })
  let space = limit - completeLength(path)
  const lostRows = pendingLosses.get(path)
  if (lostRows) {
    const notice = Buffer.from(JSON.stringify({ time: new Date(), lostRows }) + '\n')
    if (notice.length > space) {
      rotate(path)
      space = limit
    }
    append(path, notice, limit - space)
    pendingLosses.delete(path)
    space -= notice.length
  }
  if (rows[0]!.line.length > space) {
    rotate(path)
    space = limit
  }
  const batch = []
  let bytes = 0
  for (const { line } of rows) {
    if (bytes + line.length > space) break
    batch.push(line)
    bytes += line.length
  }
  append(path, batch.length === 1 ? batch[0]! : Buffer.concat(batch, bytes), limit - space)
  rows.splice(0, batch.length)
  return bytes
}

type Queue = { limit: number, rows: { line: Buffer }[], lost: number, latest?: Buffer, retry?: NodeJS.Timeout }
const queues = new Map<string, Queue>()

function writeQueue(file: string, queue: Queue) {
  while (queue.rows.length) appendRows(file, queue.rows, queue.limit)
  if (queue.lost) {
    const notice = JSON.stringify({ time: new Date(), event: 'Engine log overflow', lostRows: queue.lost })
    appendRow(file, Buffer.from(notice + '\n'), queue.limit)
    queue.lost = 0
  }
  if (queue.latest) {
    appendRow(file, queue.latest, queue.limit)
    queue.latest = undefined
  }
}

function drain(path: string, queue: Queue, exiting = false) {
  try {
    // A separate empty SQLite file provides a crash-released writer lock.
    // A fault or transaction in the state DB must not disable diagnostics.
    const lock = new DatabaseSync(path + '.lock', { timeout: 100 })
    try {
      lock.exec('BEGIN EXCLUSIVE')
      writeQueue(path, queue)
    } finally { lock.close() }
    clearTimeout(queue.retry)
    queue.retry = undefined
    queues.delete(path)
  } catch {
    if (exiting) {
      // Even opening or acquiring the primary lock can fail at shutdown.
      const fallback = join(dirname(path), 'engine-fallback.jsonl')
      const lost = pendingLosses.get(path)
      if (lost) pendingLosses.set(fallback, lost)
      try {
        writeQueue(fallback, queue)
        pendingLosses.delete(path)
      } catch { /* Both destinations failed. */ }
    } else if (!queue.retry) {
      queue.retry = setTimeout(() => {
        queue.retry = undefined
        drain(path, queue)
      }, 500).unref()
    }
  }
}

process.on('exit', () => {
  for (const [path, queue] of queues) drain(path, queue, true)
})

// Only fixed events and numeric details. Never forward raw stderr, exceptions or request data.
export function engineLog(event: string, details: Record<string, number | null> = {}) {
  let limit = 4096
  try { limit = config().limits.logBytes } catch { /* Keep logging startup failures. */ }
  try {
    const path = join(home(), 'engine.jsonl')
    const queue: Queue = queues.get(path) ?? { limit, rows: [], lost: 0 }
    if (queue.rows.length >= 127 || queue.latest || queue.lost) drain(path, queue)
    queues.set(path, queue)
    const line = Buffer.from(JSON.stringify({ time: new Date(), event, ...details }) + '\n')
    // Keep the newest event (in particular shutdown) after the loss notice.
    if (line.length > queue.limit) queue.lost++
    else if (queue.rows.length >= 127 || queue.latest || queue.lost) {
      if (queue.latest) queue.lost++
      queue.latest = line
    } else queue.rows.push({ line })
    drain(path, queue)
  } catch { /* A blocked home must not defeat supervision. */ }
}
