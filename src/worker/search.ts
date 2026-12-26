import { closeSync, fstatSync, opendirSync, readSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { fileGlob, ignoreGlob } from './glob.ts'
import { load, prefix } from './files.ts'
import { absoluteName, checkedOpen, directoryLimit, entry, locate, searchTarget, walk, walkPlace } from './paths.ts'
import type { Found } from './paths.ts'
import { answerCap, fail, failure, hash, size } from './protocol.ts'
import type { Args, Call, Config, Result } from './protocol.ts'

// One page. The call deadline and cancellation, checked every 10 ms, bound the time.
const scanBytes = 64 * 1024 * 1024
const scanEntries = 16_000
const lineLimit = 1024 * 1024
const blockSize = 64 * 1024
type Search = Args<'pc_grep' | 'pc_glob'>
// `cap` is the answer size of the current page. A cursor may continue under a different per-call cap.
type Progress = { verify?: (checkBytes: boolean) => number, release?: (waiting?: Item) => void, cap?: number }
type Item = { nonText?: string, cut?: { path: string, line: number }, bytes?: number, visited?: number, value?: string | Result, last?: boolean }
// Finds the file or folder again under the path guard, each time it is about to be opened.
type Locate = () => Found
type Rule = { base: string, include: boolean, dir: boolean, test: RegExp }

function child(base: string, name: string) {
  return base === '.' ? name : base + '/' + name
}

function rules(ignoreFile: Locate, folder: string, inherited: Rule[]) {
  let source
  try {
    source = load(ignoreFile(), blockSize)
  } catch (e) {
    if (['not_found', 'refused_path'].includes(failure(e).code)) return { list: inherited, bytes: 0 }
    throw e
  }
  const list = inherited.slice()
  for (let line of source.text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    const include = line.startsWith('!')
    if (include) line = line.slice(1)
    const dir = line.endsWith('/')
    if (dir) line = line.slice(0, -1)
    if (line) list.push({ base: folder, include, dir, test: ignoreGlob(line) })
    if (list.length > 4096) fail('too_large', 'Too many ignore rules')
  }
  return { list, bytes: source.data.length }
}

function ignored(path: string, dir: boolean, list: Rule[]) {
  if (path.split('/').at(-1)?.toLowerCase() === '.git') return true
  let skip = false
  for (const rule of list) {
    if (rule.dir && !dir) continue
    const relative = rule.base === '.' ? path : path.slice(rule.base.length + 1)
    if (rule.test.test(relative)) skip = !rule.include
  }
  return skip
}

// Match the complete line first. Reserve space for the hit before adding left context.
function window(data: Buffer, at: number, hitBytes: number, max: number) {
  const available = Math.max(0, max - hitBytes)
  let start = at, left = Math.floor(available / 2)
  while (start > 0 && left > 0) {
    let prev = start - 1
    while ((data[prev]! & 192) === 128) prev--
    left -= size(data.toString('utf8', prev, start)) - 2
    if (left >= 0) start = prev
  }
  return { text: prefix(data.subarray(start), max), at: at - start }
}

// V8 may reject a pattern either at construction or on the first exec.
// Its diagnostic repeats the expression before the useful part.
function invalidPattern(error: unknown): never {
  fail('invalid', 'pattern — ' + (error as Error).message.slice(-256).toWellFormed())
}

function matcher(args: Args<'pc_grep'>) {
  try {
    return new RegExp(args.literal ? args.pattern.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') :
      args.pattern, args.ignoreCase ? 'iu' : 'u')
  } catch (e) { invalidPattern(e) }
}

// Leaves out what Windows does not let us open. A refusal by the path guard still ends the search.
function openable(locate: Locate) {
  const found = locate()
  try { closeSync(checkedOpen(found.path, found.stat)) } catch (e) {
    if (e instanceof Error) return
    throw e
  }
  return found
}

function changed(): never {
  fail('invalid', 'File changed or unavailable. Restart the search', { reason: 'file_changed' })
}

// Each open still goes through the path guard. Bind all opens for this file to
// the first handle and check both sides of each read, including cursor checks.
function readBlock(locate: Locate, revision: BigIntStats | undefined, offset: number, count: number) {
  try {
    const file = locate()
    const fd = checkedOpen(file.path, file.stat)
    try {
      const expected = revision ?? file.stat
      function verify() {
        const stat = fstatSync(fd, { bigint: true })
        if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size !== expected.size ||
            stat.mtimeNs !== expected.mtimeNs || stat.ctimeNs !== expected.ctimeNs || stat.nlink !== 1n) changed()
      }
      verify()
      const length = Math.min(count, Number(expected.size) - offset)
      const data = Buffer.allocUnsafe(length)
      if (length && readSync(fd, data, 0, length, offset) !== length) changed()
      verify()
      return { data, stat: expected }
    } finally { closeSync(fd) }
  } catch (e) {
    if (revision) changed()
    throw e
  }
}

// Defer at most one UTF-8 scalar across blocks. Validate even the discarded
// part of an oversized line. Only a bad block needs a line-by-line fallback.
function textBlock(data: Buffer, eof: boolean) {
  let end = data.length
  if (!eof && data[end - 1]! >= 128) {
    let start = end - 1
    while (start > 0 && end - start < 4 && (data[start]! & 192) === 128) start--
    if (end - start < 4) end = start
  }
  const block = data.subarray(0, end)
  const valid = (part: Buffer) => !part.includes(0) && isUtf8(part)
  if (valid(block)) return { block, rest: data.subarray(end), invalid: false }
  let i = 0
  for (;;) {
    const nl = block.indexOf(10, i)
    if (nl < 0 || !valid(block.subarray(i, nl))) break
    i = nl + 1
  }
  return { block: block.subarray(0, i), rest: Buffer.alloc(0), invalid: true }
}

function* lines(config: Config, locate: Locate, shown: string, match: RegExp, context: number, lastFile: boolean, progress: Progress): Generator<Item> {
  let offset = 0, number = 0, carry: Buffer = Buffer.alloc(0), cut = false
  type Context = { text: string, clipped: boolean }
  const before: Context[] = []
  const pending: { line: number, text: string, at: number, hitBytes: number, truncated: boolean,
    before: Context[], after: Context[] }[] = []
  const cap = () => progress.cap ?? config.limits.answerBytes
  const max = () => Math.min(4096, cap())
  function take(atEnd: boolean): Item {
    const { line, text, at, hitBytes, truncated, before, after } = pending.shift()!
    const last = lastFile && atEnd && !pending.length
    const value: Result = { path: shown, line, text, ...(truncated && { truncated }) }
    const full = max()
    function contexts(limit: number) {
      delete value.contextTruncated
      function show(part: Context) {
        const shown = limit === full ? part.text : prefix(Buffer.from(part.text), limit)
        if (part.clipped || shown !== part.text) value.contextTruncated = true
        return shown
      }
      if (before.length) value.before = before.map(show)
      if (after.length) value.after = after.map(show)
    }
    contexts(full)
    // Budget a single hit with the actual context and JSON escaping. A final page needs no UUID.
    const space = () => cap() - size({ matches: [value],
      nextCursor: last ? null : '0'.repeat(36), stopReason: last ? 'end' : 'scanBudget' })
    if (space() < 0) {
      const count = before.length + after.length
      value.text = ''
      if (count) {
        // Measure even the array delimiters and clipping flags before dividing the text budget.
        contexts(0)
        const room = space() - (truncated ? 0 : size({ truncated: true }) - 1)
        contexts(Math.max(0, Math.floor(room / (count + 1))))
      }
      if (size(text) - 2 > space()) {
        value.truncated = true
        value.text = window(Buffer.from(text), at, hitBytes, space()).text
        if (text && !value.text) fail('too_large', 'Match exceeds answer size')
      } else value.text = text
    }
    return { value, last }
  }
  function consume(lf: boolean) {
    number++
    const data = lf && carry.at(-1) === 13 ? carry.subarray(0, -1) : carry
    const text = cut ? '' : data.toString('utf8')
    let hit
    try { hit = !cut && match.exec(text) } catch (e) { invalidPattern(e) }
    if (context || hit) {
      const shown = cut ? '[not searched]' : prefix(data, max())
      const part = { text: shown, clipped: !cut && shown !== text }
      for (const prior of pending) prior.after.push(part)
      if (hit) {
        const at = Buffer.byteLength(text.slice(0, hit.index))
        const hitBytes = size(hit[0]) - 2
        const display = shown === text ? { text: shown, at } : window(data, at, hitBytes, max())
        pending.push({ line: number, ...display, hitBytes, truncated: display.text !== text,
          before: before.slice(), after: [] })
      }
      if (context) {
        before.push(part)
        if (before.length > context) before.shift()
      }
    }
    carry = Buffer.alloc(0)
  }
  let revision: BigIntStats | undefined
  let partial: Buffer = Buffer.alloc(0)
  for (;;) {
    let read
    try { read = readBlock(locate, revision, offset, blockSize) } catch (e) {
      // Windows does not let us open this file. A refusal by the path guard is not an Error and still ends the search.
      if (!revision && e instanceof Error) return
      throw e
    }
    const { data, stat } = read
    revision = stat
    const from = offset
    const firstLine = number + 1
    let prior = cut ? Buffer.alloc(0) : carry
    const split = partial
    // At suspension a yielded hit may still be waiting for room on the next page.
    progress.release = prior.length ? waiting => {
      const lastDependent = firstLine + context
      if (number < lastDependent || (pending.length && pending[0]!.line <= lastDependent)) return
      if (typeof waiting?.value === 'object' && Number(waiting.value.line) <= lastDependent) return
      prior = Buffer.alloc(0)
    } : undefined
    // A cursor can stop inside a block, or with a pending hit outside the generator.
    // Recheck the actual unfinished line and block too, even on a timestamp tie.
    progress.verify = checkBytes => {
      const length = checkBytes ? prior.length + split.length + data.length : 0
      const { data: saved } = readBlock(locate, stat, from + data.length - length, length)
      if (checkBytes && (!saved.subarray(0, prior.length).equals(prior) ||
          !saved.subarray(prior.length, prior.length + split.length).equals(split) ||
          !saved.subarray(prior.length + split.length).equals(data))) changed()
      return length
    }
    offset += data.length
    const eof = BigInt(offset) === stat.size
    yield { bytes: data.length }
    const { block, rest, invalid } = textBlock(partial.length ? Buffer.concat([partial, data]) : data, eof)
    partial = rest
    // Report the stop as soon as it is known, even if an earlier hit fills the page.
    if (invalid) yield { nonText: shown }
    const length = block.length
    for (let i = 0; i < length;) {
      const nl = block.indexOf(10, i)
      const end = nl < 0 ? length : nl
      const keep = Math.min(end - i, lineLimit - carry.length)
      if (keep) carry = carry.length ? Buffer.concat([carry, block.subarray(i, i + keep)]) : block.subarray(i, i + keep)
      cut ||= keep < end - i
      if (nl < 0) break
      consume(true)
      if (cut) yield { cut: { path: shown, line: number } }
      cut = false
      if (pending[0]?.after.length === context) {
        yield take(nl + 1 === length && (eof || invalid))
      }
      if (number % 256 === 0) yield {}
      i = end + 1
    }
    if (invalid) break
    if (eof) {
      if (carry.length) {
        consume(false)
        if (cut) yield { cut: { path: shown, line: number } }
      }
      break
    }
  }
  while (pending.length) yield take(true)
  progress.verify = undefined
  progress.release = undefined
}

function* search(scope: Config, args: Search, progress: Progress): Generator<Item> {
  const grep = 'literal' in args
  const filter = grep ? fileGlob(args.glob ?? '**', 'glob') : fileGlob(args.pattern, 'pattern')
  const match = grep ? matcher(args) : undefined
  const named = searchTarget(args.path)
  const directoryOnly = named !== args.path
  // An absolute start selects one authorized root. The whole search, ignore files included, then runs
  // from that root as if it were the assigned folder, and reports absolute names.
  const place = locate(scope, named)
  const start = place.names
  const { policyRoots: _, ...plain } = scope
  const config: Config = { ...plain, root: place.box.root, rootId: place.box.rootId, exclusions: place.box.exclusions }
  const shown = (path: string) => place.absolute ? absoluteName(place.box, path === '.' ? [] : path.split('/')) : path
  const base = start.join('/') || '.'
  const findRoot = () => walkPlace(place)
  const root = findRoot()
  if (directoryOnly && !root.stat.isDirectory()) fail('refused_path', 'Expected a directory')
  let folder = '.', list: Rule[] = []
  for (const name of start) {
    const ignoreFile = child(folder, '.gitignore')
    const ignore = rules(() => walk(config, ignoreFile), folder, list)
    list = ignore.list
    yield { bytes: ignore.bytes, visited: 1 }
    folder = child(folder, name)
    if (ignored(folder, folder !== base || root.stat.isDirectory(), list)) return
  }

  let retained = 0
  function* visit(path: string, local: string, find: Locate, dir: boolean, inherited: Rule[]): Generator<Item> {
    if (!dir) {
      // All ancestors have already enumerated their children. No lookahead on a full page.
      if (match && 'context' in args) yield* lines(config, find, shown(path), match, args.context, retained === 0, progress)
      else if (openable(find)) yield { value: shown(path), last: retained === 0 }
      return
    }
    const folder = openable(find)
    if (!folder) return
    const ignore = rules(() => entry(config, folder, '.gitignore'), path, inherited)
    yield { bytes: ignore.bytes }
    const directory = opendirSync(folder.path)
    const children = []
    let count = 0
    try {
      for (let item; (item = directory.readSync());) {
        if (++count > directoryLimit) fail('too_large', 'Directory exceeds 20000 entries')
        const name = item.name
        yield { visited: 1 }
        // A known regular file whose name can't match is neither an open nor a pending result.
        // Never prune directories by their names; unknown types still use the guarded stat.
        const file = item.isFile()
        if (file && !filter(child(local, name))) continue
        const next = child(path, name)
        let stat
        try { stat = entry(config, folder, name).stat } catch { continue }
        const dir = stat.isDirectory()
        if ((dir || file || filter(child(local, name))) && !ignored(next, dir, ignore.list)) {
          if (++retained > directoryLimit) fail('too_large', 'Search exceeds 20000 pending entries')
          children.push({ name, key: name + (dir ? '/' : ''), dir })
        }
      }
    } finally {
      directory.closeSync()
    }
    children.sort((a, b) => a.key < b.key ? 1 : a.key > b.key ? -1 : 0)
    while (children.length) {
      const { name, dir } = children.pop()!
      retained--
      yield* visit(child(path, name), child(local, name), () => entry(config, folder, name), dir, ignore.list)
    }
  }
  const dir = root.stat.isDirectory(), local = dir ? '.' : start.at(-1)!
  if (dir || filter(local)) yield* visit(base, local, findRoot, dir, list)
}

type Page = { key: string, progress: Progress, iterator: Generator<Item>, pending?: Item }
const pages = new Map<string, Page>()

export async function find(config: Config, args: Search, call: Call) {
  const { cursor, ...query } = args
  const key = hash(JSON.stringify(query))
  const progress: Progress = {}
  const page: Page | undefined = cursor ? pages.get(cursor) : { key, progress, iterator: search(config, args, progress) }
  if (!page) fail('invalid', 'Cursor expired. Restart the search without a cursor', { reason: 'cursor_expired' })
  if (page.key !== key) fail('invalid', 'Different query. Resume with the original query arguments or omit the cursor to start over',
    { reason: 'cursor_expired' })
  if (cursor) pages.delete(cursor)
  const limit = answerCap(config, call)
  page.progress.cap = limit
  const grep = 'literal' in args
  const items: (string | Result)[] = []
  const skippedLines: NonNullable<Item['cut']>[] = []
  const nonText: string[] = []
  const nextCursor: string = randomUUID()
  let visited = 0, scanned = page.progress.verify?.(true) ?? 0
  const answer = (stopReason: string) => ({
    [grep ? 'matches' : 'files']: items, nextCursor: stopReason === 'end' ? null : nextCursor, stopReason,
    ...(nonText.length && { incomplete: true, nonText }),
    ...(skippedLines.length && { incomplete: true, linesCut: skippedLines.length, skippedLines }),
  })
  let total = size(answer('scanBudget'))
  let stopReason = 'time'
  let turn = performance.now()
  // Leave room for a whole block or ignore file on every step.
  while (call.left() > 10) {
    if (items.length >= args.limit) { stopReason = 'limit'; break }
    if (visited >= scanEntries || scanned > scanBytes - blockSize) { stopReason = 'scanBudget'; break }
    if (performance.now() - turn >= 10) {
      await yieldTurn()
      turn = performance.now()
      if (call.cancelled) {
        page.iterator.return(undefined)
        fail('deadline', 'Cancelled search')
      }
      if (call.left() <= 10) break
      page.progress.verify?.(false)
    }
    if (!page.pending) {
      const step = page.iterator.next()
      if (step.done) return answer('end')
      scanned += step.value.bytes ?? 0
      visited += step.value.visited ?? 0
      if (!step.value.cut && !step.value.nonText && step.value.value === undefined) continue
      page.pending = step.value
    }
    const { cut, value, nonText: stopped } = page.pending
    if (cut && !skippedLines.length) total += size({ incomplete: true, linesCut: scanBytes, skippedLines: [] })
    if (stopped && !nonText.length) total += size({ incomplete: true, nonText: [] })
    if (page.pending.last) {
      items.push(value!)
      const final = answer('end')
      if (size(final) <= limit) {
        page.iterator.return(undefined)
        return final
      }
      items.pop()
    }
    total += size(cut ?? stopped ?? value) + Number(!!(cut || stopped || items.length))
    if (total > limit) {
      if (!items.length && !skippedLines.length && !nonText.length) fail('too_large', 'Match exceeds answer size')
      stopReason = 'bytes'
      break
    }
    if (cut) skippedLines.push(cut)
    else if (stopped) nonText.push(stopped)
    else items.push(value!)
    page.pending = undefined
  }
  if (pages.size >= 16) {
    const oldest = pages.keys().next().value!
    pages.get(oldest)!.iterator.return(undefined)
    pages.delete(oldest)
  }
  page.progress.release?.(page.pending)
  pages.set(nextCursor, page)
  const result = answer(stopReason)
  // A capped caller learns the smallest answer that holds the item already taken for the next page.
  // Each later item is sized under that page's own cap.
  if (call.answerBytes !== undefined && page.pending) {
    const { cut, value, nonText: stopped } = page.pending
    const empty = { [grep ? 'matches' : 'files']: [], nextCursor, stopReason: 'scanBudget' }
    return { ...result, pendingBytes: size(empty) + (cut ? size({ incomplete: true, linesCut: scanBytes, skippedLines: [] }) : 0) +
      (stopped ? size({ incomplete: true, nonText: [] }) : 0) + size(cut ?? stopped ?? value) + Number(!!(cut || stopped)) }
  }
  return result
}
