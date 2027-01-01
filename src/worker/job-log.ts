import { existsSync, fstatSync, readFileSync, readSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { fail, size } from './protocol.ts'
import type { Result } from './protocol.ts'
import { verifyScript } from './script-output.ts'

// Zero means a valid prefix at the end of a running stream, -1 a single invalid byte.
function utf8Width(data: Buffer, i: number, n: number, running: boolean) {
  const b = data[i]!
  if (b < 0x80) return 1
  if (b < 0xc2 || b > 0xf4) return -1
  const width = b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4
  for (let j = 1; j < width; j++) {
    if (i + j >= n) return running ? 0 : -1
    const next = data[i + j]!
    if (next < 0x80 || next > 0xbf) return -1
    if (j === 1 && ((b === 0xe0 && next < 0xa0) || (b === 0xed && next >= 0xa0) ||
        (b === 0xf0 && next < 0x90) || (b === 0xf4 && next >= 0x90))) return -1
  }
  return width
}

// The head is fixed. Map original stream offsets into the circular rest, which starts
// with `from`, even when a chunk spans many laps. No copying the old log on overflow.
type Ring = { head: number, from: number, capacity: number }
function physical(offset: number, { head, from, capacity }: Ring) {
  return offset < head ? offset : head + (offset - from) % (capacity - head)
}

function read(fd: number, ring: Ring | undefined, offset: number, count: number) {
  const data = Buffer.alloc(count)
  for (let i = 0; i < count;) {
    const at = ring ? physical(offset + i, ring) : offset + i
    const length = ring ? Math.min(count - i, ring.capacity - at) : count - i
    const n = readSync(fd, data, i, length, at)
    if (!n) throw new Error('Incomplete log')
    i += n
  }
  return data
}

function skipContinuation(data: Buffer) {
  let i = 0
  while (i < data.length && i < 3 && (data[i]! & 192) === 128) i++
  return i
}

export function completeEnd(data: Buffer) {
  for (let i = Math.max(0, data.length - 3); i < data.length; i++) {
    if (!utf8Width(data, i, data.length, true)) return i
  }
  return data.length
}

export class JobLog {
  fd: number
  ms: number
  marker: string
  started = performance.now()
  total = 0
  capacity = 0
  head = 0
  from = 0
  rotating = false
  error?: string

  constructor(fd: number, ms: number, path: string) {
    this.fd = fd
    this.ms = ms
    this.marker = path + '.ring'
  }

  // A positioned write beyond a shortened file would silently fill the hole with zeros.
  checkLength() {
    if (this.error) return
    try {
      if (fstatSync(this.fd).size !== this.capacity) this.error = 'log size changed'
    } catch { this.error = 'log read failed' }
  }

  append(chunk: Buffer, growth: number) {
    const previous = this.total
    this.total += chunk.length
    this.checkLength()
    if (this.error) return
    try {
      let start = previous
      const oldest = previous - (this.capacity - this.head)
      if (growth && oldest > this.from) {
        // Room was freed after the ring had gone round. Put its oldest byte first, so that it grows at its end.
        chunk = Buffer.concat([read(this.fd, this, oldest, previous - oldest), chunk])
        start = this.from = oldest
      }
      this.capacity += growth
      if (this.total > this.capacity && !this.rotating) {
        this.head = this.from = Math.floor(this.capacity / 2)
        // A worker lost before journal.finish must never expose a scrambled ring, only its head.
        writeFileSync(this.marker, String(this.head), { flag: 'wx' })
        this.rotating = true
      }
      if (!this.capacity) return
      for (let offset = start; offset < this.total;) {
        if (offset >= this.head) offset = Math.max(offset, this.total - (this.capacity - this.head))
        const at = physical(offset, this)
        const end = offset < this.head ? this.head : this.capacity
        const count = Math.min(end - at, this.total - offset)
        const n = writeSync(this.fd, chunk, offset - start, count, at)
        if (!n) throw new Error('Short log write')
        offset += n
      }
    } catch { this.error = 'log write failed' }
  }

  facts() {
    this.checkLength()
    const totalBytes = this.total
    const timing = { elapsedSeconds: Math.round(performance.now() - this.started) / 1000, timeoutSeconds: this.ms / 1000 }
    if (!this.error && totalBytes === this.capacity) return { ...timing, totalBytes, keptBytes: totalBytes, droppedBytes: 0 }
    let start = this.head, end = totalBytes - (this.capacity - start)
    if (!this.error) try {
      const prefix = read(this.fd, this, Math.max(0, start - 3), Math.min(3, start))
      start -= prefix.length - completeEnd(prefix)
      end += skipContinuation(read(this.fd, this, end, Math.min(3, totalBytes - end)))
    } catch { this.error = 'log read failed' }
    if (this.error) { start = 0; end = totalBytes }
    const droppedBytes = end - start
    return { ...timing, totalBytes, keptBytes: totalBytes - droppedBytes, droppedBytes,
      ringBytes: this.from === this.head ? this.capacity : { head: this.head, from: this.from, capacity: this.capacity },
      droppedRange: { start, end }, outputTruncated: true, ...(this.error && { outputError: this.error }) }
  }

  finished() {
    if (this.rotating) {
      try { unlinkSync(this.marker) } catch { /* A recorded outcome takes precedence. */ }
    }
  }
}

// One byte both in the log and in the JSON string. Keep escapes and UTF-8 on the scalar path.
function plain(b: number) {
  return b >= 32 && b < 127 && b !== 34 && b !== 92
}

// JSON leaves valid multibyte scalars intact. Invalid bytes become U+FFFD.
// Count ASCII escapes as in files.prefix, without stringifying each scalar.
function jsonWidth(b: number, width: number) {
  if (width < 0) return 3
  if (b === 34 || b === 92) return 2
  if (b < 32) return b === 8 || b === 9 || b === 10 || b === 12 || b === 13 ? 2 : 6
  return width
}

function forward(data: Buffer, budget: number, running: boolean) {
  let i = 0, output = ''
  while (i < data.length && budget > 0) {
    if (plain(data[i]!)) {
      const start = i, stop = Math.min(data.length, i + budget)
      do { i++ } while (i < stop && plain(data[i]!))
      output += data.toString('ascii', start, i)
      budget -= i - start
      continue
    }
    const width = utf8Width(data, i, data.length, running)
    if (!width) break
    budget -= jsonWidth(data[i]!, width)
    if (budget < 0) break
    output += width < 0 ? '\uFFFD' : data.toString('utf8', i, i + width)
    i += Math.max(width, 1)
  }
  return { output, length: i }
}

// Like pi core/tools/truncate.ts, take a UTF-8 suffix. Account for JSON escapes
// and incomplete live writes, using the same invalid-byte convention as forward.
function suffix(data: Buffer, budget: number, running: boolean) {
  const end = running ? completeEnd(data) : data.length
  let start = end
  const chars = []
  while (start > 0 && budget > 0) {
    if (plain(data[start - 1]!)) {
      const right = start, stop = Math.max(0, start - budget)
      do { start-- } while (start > stop && plain(data[start - 1]!))
      chars.push(data.toString('ascii', start, right))
      budget -= right - start
      continue
    }
    let i = start - 1
    while (i > 0 && start - i < 4 && (data[i]! & 192) === 128) i--
    const width = utf8Width(data, i, start, false)
    const valid = width === start - i
    budget -= jsonWidth(data[i]!, valid ? width : -1)
    if (budget < 0) break
    chars.push(valid ? data.toString('utf8', i, start) : '\uFFFD')
    start = valid ? i : start - 1
  }
  return { tail: chars.reverse().join(''), start, end }
}

export function outputPage(fd: number, facts: Result, offset: number, max: number, path: string) {
  let { ringBytes, ...result } = facts
  const { size: length, mtimeMs } = fstatSync(fd)
  if (result.scriptOutput) verifyScript(fd, path, length, mtimeMs)
  if (result.outputError) return { ...result, truncated: true }
  const running = result.status === 'running'
  const gap = result.droppedRange as { start: number, end: number } | undefined
  // Retained UTF-8 ranges can be smaller than the ring. Never infer its modulus
  // from the current file or from keptBytes, even on replay of an old outcome.
  // The size alone means equal halves. A ring that grew later is recorded in full.
  const half = Math.floor(Number(ringBytes) / 2)
  const ring = !gap ? undefined : typeof ringBytes === 'number'
    ? { head: half, from: half, capacity: ringBytes } : ringBytes as Ring | undefined
  if (gap ? ring?.capacity !== length : result.totalBytes !== undefined && result.totalBytes !== length) {
    throw new Error('Unverified log length')
  }
  let total = Number(result.totalBytes ?? length)
  if (result.status === 'unknown' && result.totalBytes === undefined) {
    const rotating = existsSync(path + '.ring')
    if (rotating) total = Number(readFileSync(path + '.ring', 'utf8'))
    const last = read(fd, undefined, Math.max(0, total - 3), Math.min(total, 3))
    total -= last.length - completeEnd(last)
    if (rotating || total < length) {
      result = { ...result, outputTruncated: true, outputError: 'worker lost, only prefix available' }
    }
  }
  const skip = (at: number) => gap && at >= gap.start && at < gap.end ? gap.end : at
  const start = skip(Math.min(offset, total))
  const firstEnd = gap && start < gap.start ? gap.start : total
  const fromByte = Math.max(start - 3, gap && start >= gap.end ? gap.end : 0)
  if (fromByte < start && start < firstEnd) {
    const around = read(fd, ring, fromByte, Math.min(firstEnd, start + 3) - fromByte)
    for (let i = 0; i < start - fromByte; i++) {
      const width = utf8Width(around, i, around.length, running && firstEnd === total)
      if (!width || i + width > start - fromByte) {
        fail('invalid', 'cursor splits a UTF-8 character')
      }
    }
  }
  const base = { ...result, output: '', nextCursor: total, more: false }
  const budget = max - size(base)
  if (budget < 6 && result.job) return { ...result, truncated: true }
  const count = Math.max(0, budget + 4)
  let data = read(fd, ring, start, Math.min(count, firstEnd - start))
  if (gap && firstEnd === gap.start && data.length < count) {
    data = Buffer.concat([data, read(fd, ring, gap.end, Math.min(count - data.length, total - gap.end))])
  }
  function page(bytes: number) {
    const { output, length } = forward(data, bytes, running)
    if (!length && data.length && bytes < 6) fail('too_large', 'Cannot fit output page')
    let nextCursor = start + length
    if (gap && start < gap.start && nextCursor >= gap.start) nextCursor += gap.end - gap.start
    return { ...result, output, nextCursor, more: nextCursor < total }
  }
  const full = page(budget)
  if (!result.job || result.outputError) return full
  // A waiter may already have drained a large log when it learns the exit code.
  // Include its last lines even at EOF, without displacing a complete forward page.
  if (!full.more && (!start || Number(result.keptBytes ?? length) <= budget)) return full
  const space = max - size({ ...base, tail: '', tailStart: total, tailEnd: total })
  if (space < 12) return full
  const preview = Math.min(8192, full.more ? Math.floor(space / 2) : space - (size(full.output) - 2))
  if (preview < 6 || (!full.more && total - start >= preview)) return full
  const from = Math.max(gap?.end ?? 0, total - preview - 4)
  const tail = suffix(read(fd, ring, from, total - from), preview, running)
  if (!tail.tail) return full
  // A final page already reserved its complete output when sizing the preview.
  const body = full.more ? page(space - (size(tail.tail) - 2)) : full
  return { ...body, tail: tail.tail, tailStart: from + tail.start, tailEnd: from + tail.end }
}
