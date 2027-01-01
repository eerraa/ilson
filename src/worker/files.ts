import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { basename, join, toNamespacedPath } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedOpen, entries, folderTarget, identity, locate, parts, tempPrefix, walk, walkPlace } from './paths.ts'
import type { Found } from './paths.ts'
import type { Place } from './paths.ts'
import { fail, failure, fatal, hash, send, size } from './protocol.ts'
import { isPicture } from './images.ts'
import type { Args, Call, Config } from './protocol.ts'
import type { Journal } from './journal.ts'

const editLimit = 4 * 1024 * 1024
const readLimit = 64 * 1024 * 1024
export function loadBytes(file: Found, limit: number, ...expected: (string | undefined)[]) {
  if (!file.stat.isFile()) fail('invalid', 'Expected a regular file')
  if (file.stat.size > limit) fail('too_large', 'File exceeds ' + limit + ' bytes')
  const fd = checkedOpen(file.path, file.stat)
  try {
    const data = readFileSync(fd)
    if (data.length > limit) fail('too_large', 'File exceeds ' + limit + ' bytes')
    const version = hash(data)
    if (expected.some(v => v !== undefined && v !== version)) {
      fail('changed', 'Version changed. Reread with pc_read without cursor or version before retrying', { version })
    }
    return { version, data }
  } finally {
    closeSync(fd)
  }
}
export function load(...source: Parameters<typeof loadBytes>) {
  const { version, data } = loadBytes(...source)
  if (data.includes(0) || !isUtf8(data)) fail('not_text', isPicture(data) ? 'A picture. Look at it with pc_view' : 'Expected UTF-8 without NUL')
  return { get text() { return data.toString('utf8') }, version, data }
}

// Largest complete UTF-8 prefix whose JSON string (excluding quotes) fits.
export function prefix(data: Buffer, budget: number) {
  let i = 0
  while (i < data.length) {
    const b = data[i]!
    const width = b < 128 ? 1 : b < 224 ? 2 : b < 240 ? 3 : 4
    budget -= b === 34 || b === 92 ? 2 : b < 32 ? ([8, 9, 10, 12, 13].includes(b) ? 2 : 6) : width
    if (budget < 0 || i + width > data.length) break
    i += width
  }
  return data.toString('utf8', 0, i)
}

// Labels cost answer bytes, not source bytes. A continued line already got its label.
function numberedPrefix(data: Buffer, start: number, end: number, line: number, budget: number) {
  let offset = start, text = ''
  while (offset < end) {
    const label = !offset || data[offset - 1] === 10 ? line + ': ' : ''
    const available = budget - label.length
    if (available <= 0) break
    const bytes = data.subarray(offset, Math.min(end, offset + available))
    const lf = bytes.indexOf(10)
    const part = prefix(lf < 0 ? bytes : bytes.subarray(0, lf + 1), available)
    if (!part) break
    text += label + part
    offset += Buffer.byteLength(part)
    if (!part.endsWith('\n')) break
    budget -= label.length + size(part) - 2
    line++
  }
  return { text, offset }
}

// Only counts survive the call. The key is always the digest of freshly checked bytes.
const blockSize = 64 * 1024
const indexes = new Map<string, { lines: Uint32Array, totalLines: number }>()

function lineIndex(version: string, data: Buffer) {
  const cached = indexes.get(version)
  if (cached) return cached
  const lines = new Uint32Array(Math.floor(data.length / blockSize) + 1)
  let totalLines = 1
  for (let block = 0; block < lines.length; block++) {
    lines[block] = totalLines
    const end = Math.min(data.length, (block + 1) * blockSize)
    for (let i = block * blockSize; i < end; i++) if (data[i] === 10) totalLines++
  }
  if (indexes.size >= 16) indexes.delete(indexes.keys().next().value!)
  const index = { lines, totalLines }
  indexes.set(version, index)
  return index
}

// Link relative and absolute spellings across grants without logging a resolved
// path, a reusable version or a cursor. Compare revisions only within one file.
// Windows opens a file under any letter case.
function fileTag(name: string, version: string) {
  const path = name.toLowerCase()
  return { key: hash(path).slice(0, 16), revision: hash(path + '\0' + version).slice(0, 16) }
}

export function read(config: Config, args: Args<'pc_read'>, call: Call) {
  if (args.offset !== undefined && args.cursor) fail('invalid', 'offset and cursor cannot be combined')
  const named = folderTarget(args.path)
  const place = locate(config, named)
  const file = walkPlace(place)
  if (named !== args.path && !file.stat.isDirectory()) fail('refused_path', 'Expected a directory')
  const max = config.limits.answerBytes
  const limit = Math.min(2000, args.limit)
  if (file.stat.isDirectory()) {
    // Agents ask for a folder as for a file, from line 1. That is its beginning too.
    if (args.offset !== undefined && args.offset !== 1 || args.version) fail('invalid', 'offset and version require a file path')
    const names = entries(file.path)
    let i = Number(args.cursor ?? 0)
    if (!Number.isSafeInteger(i) || i < 0 || i > names.length) fail('invalid', 'Invalid directory cursor')
    const page = []
    // An agent whose rules name places on the PC can check where its relative paths lead.
    const folder = file.path
    // Only the current grant's modes. Do not expose program arguments, environments or other grants.
    // A small answer budget must still fit the same first entry as before.
    // Conditional approvals cannot be represented by the two settings.
    const access = !config.policyRoots && args.path === '.' && i === 0 ? { write: config.write, commands: config.commands } : undefined
    let bytes = size({ folder, entries: [], nextCursor: '20000' })
    for (; i < names.length && page.length < limit; i++) {
      if (call.left() < 10) break
      const name = names[i]!
      try {
        if (parts(name).length!==1) continue
        const { stat } = walkPlace({ ...place, names: [...place.names, name] })
        const entry = { name, kind: stat.isDirectory() ? 'directory' : 'file', size: Number(stat.size) }
        const next = bytes + size(entry) + 1
        if (next > max) {
          if (!page.length) fail('too_large', 'Entry exceeds answer size')
          break
        }
        bytes = next
        page.push(entry)
      } catch (e) {
        if (failure(e).code === 'too_large') throw e
        // Omit inaccessible entries, including links and private temporary names.
      }
    }
    const result = { folder, entries: page, nextCursor: i < names.length ? String(i) : null }
    call.fileAudit = { kind: 'folder' }
    if (access && bytes + size({ access }) <= max) return { ...result, access }
    return result
  }
  const match = args.cursor && /^([a-f0-9]{64}):(\d+):(\d+)$/.exec(args.cursor)
  if (args.cursor && !match) fail('invalid', 'cursor must be a file nextCursor')
  const { version, data } = load(file, readLimit, args.version, match?.[1])
  call.check()
  let line = args.offset ?? 1, start = 0
  if (match) {
    line = Number(match[2])
    start = Number(match[3])
    if (line < 1 || start > data.length || (data[start]! & 192) === 128) fail('invalid', 'cursor must point to a character')
  }
  // Like pi core/tools/read.ts, count LF-separated segments, including the final empty one.
  const { lines, totalLines } = lineIndex(version, data)
  call.check()
  if (args.cursor) {
    const block = Math.floor(start / blockSize)
    let cursorLine = lines[block]!
    for (let i = block * blockSize; i < start; i++) if (data[i] === 10) cursorLine++
    if (cursorLine !== line) fail('invalid', 'cursor line does not match its byte position')
  } else {
    if (line > totalLines) fail('invalid', 'offset beyond end of file (' + totalLines + ' lines total)', { totalLines })
    // A line may span blocks. Find the block containing its preceding LF.
    const block = Math.max(0, lines.findLastIndex(n => n < line))
    start = block * blockSize
    for (let n = lines[block]!; n < line; start++) if (data[start] === 10) n++
  }
  let end = start, endLine = line
  while (end < data.length) {
    const nl = data.indexOf(10, end)
    end = nl < 0 ? data.length : nl + 1
    if (end === data.length || endLine - line + 1 === limit) break
    endLine++
  }
  const page = { version, line, totalLines, endLine, partialLine: false, nextCursor: null, text: '' }
  // Source bytes, before line labels and JSON escaping. A cursor may resume
  // inside a line. The selected range [start, end) can itself be paged.
  function finish<T extends { endLine: number, partialLine: boolean }>(result: T, endByte: number) {
    call.fileAudit = { kind: 'page', ...fileTag(file.path, version), bytes: data.length, startByte: start, endByte,
      line, lines: endByte === start ? 0 : result.endLine - line + 1, totalLines, answerBytes: max,
      stop: endByte < end ? 'bytes' : endByte < data.length ? 'lines' : 'end',
      ...(result.partialLine && { partialLine: true }), ...(args.lineNumbers && { numbered: true }) }
    return result
  }
  if (end === data.length && end - start <= max) {
    if (args.lineNumbers) {
      const room = max - size(page)
      const tail = numberedPrefix(data, start, end, line, room)
      if (room >= 0 && tail.offset === end) return finish({ ...page, text: tail.text }, end)
    } else {
      const tail = { ...page, text: data.toString('utf8', start) }
      if (size(tail) <= max) return finish(tail, end)
    }
  }
  const overhead = size({ ...page, ...(args.lineNumbers && { partialLine: false, endLine: totalLines }),
    nextCursor: version + ':99999999:99999999' })
  const numbered = args.lineNumbers ? numberedPrefix(data, start, end, line, max - overhead) : undefined
  const text = numbered?.text ?? prefix(data.subarray(start, end), max - overhead)
  const offset = numbered?.offset ?? start + Buffer.byteLength(text)
  if (offset === start && start < data.length) fail('too_large', 'Page cannot hold a character')
  const nextLine = line + text.split('\n').length - 1
  const lf = text.endsWith('\n')
  const nextCursor = offset < data.length ? version + ':' + nextLine + ':' + offset : null
  return finish({ ...page, text, partialLine: nextCursor !== null && !lf, endLine: nextLine - Number(lf), nextCursor }, offset)
}

type Change = Args<'pc_write' | 'pc_edit'>

// Adapted from pi packages/coding-agent/src/core/tools/edit-diff.ts (LICENSE.pi).
// Keep the match view separate from the original for publication and diff offsets.
function normalizeToLF(text: string) {
  return text.replace(/\r\n?/g, '\n')
}

// Retain the endings of surviving lines, including interior context after insertions.
function localEndings(original: string, replacement: string, local: string) {
  const old = original.split(/(\r\n?|\n)/) // line, ending, line, ..., last line
  if (old.every((part, i) => !(i % 2) || part === local)) return replacement.replaceAll('\n', local)
  const lines = replacement.split('\n'), endings = new Array<string>(lines.length - 1)
  let first = 0, oldEnd = (old.length - 1) / 2, newEnd = endings.length
  while (first < oldEnd && first < newEnd && old[2 * first] === lines[first]) {
    endings[first] = old[2 * first + 1]!
    first++
  }
  // A line owns its following terminator, even when an insertion separates it from the suffix.
  while (oldEnd > first && newEnd > first && old[2 * (oldEnd - 1)] === lines[newEnd - 1]) {
    endings[--newEnd] = old[2 * --oldEnd + 1]!
  }
  // Consume equal interior lines in occurrence order per text. One inserted or moved
  // line must not discard the matches for unrelated, unchanged lines around it.
  const positions = new Map<string, number[]>()
  for (let i = oldEnd - 1; i >= first; i--) {
    const key = old[2 * i]!, found = positions.get(key)
    if (found) found.push(i)
    else positions.set(key, [i])
  }
  let from = first, to = first
  const fill = (until: number, oldUntil: number) => {
    // Changed lines inherit corresponding endings, new ones the nearest local ending.
    for (let i = 0; to < until; to++, i++) {
      const index = Math.min(from + i, Math.max(from, oldUntil - 1))
      endings[to] = old[2 * index + 1] ?? old[2 * index - 1] ?? local
    }
  }
  for (let i = first; i < newEnd; i++) {
    const at = positions.get(lines[i]!)?.pop()
    if (at === undefined) continue
    fill(i, at)
    endings[to++] = old[2 * at + 1]!
    from = at + 1
  }
  fill(newEnd, oldEnd)
  for (let i = 0; i < endings.length; i++) {
    // Adjacent CR and LF must remain two logical breaks, not fuse into one CRLF.
    if (!lines[i] && endings[i - 1] === '\r' && endings[i] === '\n') lines[i] = '\n'
    lines[i] = lines[i]! + endings[i]!
  }
  return lines.join('')
}

// Both paths validate the same base, matches, normalization and output limits.
// A later publication rereads the original under the ordinary folder lock.
function prepareEdit(config: Config, args: Args<'pc_edit'>, call: Call, file?: Place) {
  const { text } = load(file ? walkPlace(file) : walk(config, args.path), editLimit, args.base)
  const bom = !args.exact && text.startsWith('\uFEFF') ? 1 : 0
  const view = args.exact ? text : normalizeToLF(text)
  const ranges: { start: number, end: number, index: number, replacement: string }[] = []
  const counts: number[] = []
  for (const [index, pair] of args.edits.entries()) {
    call.check()
    const old = args.exact ? pair.old : normalizeToLF(pair.old)
    const replacement = args.exact ? pair.new : normalizeToLF(pair.new)
    const target = 'edits[' + index + '].old'
    let count = 0, end = 0, overlap = false
    for (let start = view.indexOf(old); start >= 0; start = view.indexOf(old, start + 1)) {
      count++
      overlap ||= start < end
      end = start + old.length
      if (!args.all && count > 1) continue
      if (ranges.length >= 100_000) fail('too_large', target + ' has at least ' + count +
        ' matches. Narrow targets to stay within 100000 replacements')
      // Text copied from the first line begins with the BOM. It is matched there, and it stays.
      if (start < bom) ranges.push({ start: bom, end: old.length, index, replacement: replacement.replace(/^\uFEFF/, '') })
      else ranges.push({ start, end: start + old.length, index, replacement })
    }
    counts.push(count)
    if (!count) fail('invalid', target + ' has 0 matches. Reread and copy the original text including whitespace')
    if (overlap) fail('invalid', target + ' has ' + count + ' matches that overlap. Add context')
    if (!args.all && count > 1) fail('invalid', target + ' has ' + count + ' matches. Add context or use all:true')
  }
  ranges.sort((a, b) => a.start - b.start)
  // Only CRLF changes length. Advance once through the original, in match order.
  let crlfBefore = 0, nextCrlf = args.exact ? -1 : text.indexOf('\r\n')
  const toOriginal = (offset: number) => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore++
      nextCrlf = text.indexOf('\r\n', nextCrlf + 2)
    }
    return offset + crlfBefore
  }
  const breaks = /\r\n?|\n/g
  let nextBreak = -1, ending = '\n'
  function getLineEndingAt(start: number) {
    if (nextBreak < start) {
      breaks.lastIndex = start
      const next = breaks.exec(text)
      nextBreak = next?.index ?? text.length
      if (next) ending = next[0]
      else {
        // Unterminated last line. A preceding LF may be the second byte of CRLF.
        const at = Math.max(text.lastIndexOf('\r'), text.lastIndexOf('\n'))
        if (at >= 0) ending = text[at] === '\n' && text[at - 1] === '\r' ? '\r\n' : text[at]!
      }
    }
    return ending
  }

  const info = { replacements: ranges.length, normalized: !args.exact, bomPreserved: !!bom }
  const budget = config.limits.answerBytes - size({ ...info, version: hash(''), firstChangedLine: editLimit + 1, diff: '', truncated: false, earlierRun: true })
  let last = 0, content = '', diff = '', diffBytes = 0, truncated = false
  let endsWithCr = false
  for (const [i, range] of ranges.entries()) {
    if (i % 1024 === 0) call.check()
    const previous = ranges[i - 1]
    const index = range.index
    if (previous && range.start < previous.end) {
      const describe = (i: number) => 'edits[' + i + '] (' + counts[i] + ' matches)'
      fail('invalid', describe(index) + ' overlaps ' + describe(previous.index) + '. Merge overlapping changes or narrow the targets')
    }
    const start = toOriginal(range.start), end = toOriginal(range.end)
    if (start > last) {
      content += text.slice(last, start)
      endsWithCr = text[start - 1] === '\r'
    }
    let replacement = range.replacement
    if (!args.exact && replacement.includes('\n')) {
      const raw = text.slice(start, end)
      replacement = replacement === view.slice(range.start, range.end) ? raw : localEndings(raw, replacement, getLineEndingAt(start))
    }
    // Own the extra LF at either seam in this hunk. For adjacent ranges the
    // next replacement handles its leading edge, even across empty deletions.
    if (!args.exact && endsWithCr && replacement.startsWith('\n')) replacement = '\n' + replacement
    if (replacement) endsWithCr = replacement.endsWith('\r')
    if (!args.exact && endsWithCr && text[end] === '\n' && ranges[i + 1]?.start !== range.end) {
      replacement += '\n'
      endsWithCr = false
    }
    content += replacement
    if (content.length > editLimit) fail('too_large', 'edits[' + index + '] (' + counts[index] + ' matches) exceeds 4 MiB. Reduce replacement size')
    if (!args.check && !truncated) {
      // Lines that only served to find the place are the same at both ends. One line stays on each side.
      const was = text.slice(start, end).split('\n'), now = replacement.split('\n')
      const spare = Math.min(was.length, now.length) - 1
      let head = 0, tail = 0, at = start
      while (head < spare && was[head] === now[head]) at += was[head++]!.length + 1
      while (head + tail < spare && was.at(-1 - tail) === now.at(-1 - tail)) tail++
      const hunk = '@@ offset ' + at + ' @@\n-' + was.slice(head, was.length - tail).join('\n-') +
        '\n+' + now.slice(head, now.length - tail).join('\n+') + '\n'
      diffBytes += size(hunk) - 2
      if (diffBytes > budget) {
        diff = prefix(Buffer.from(diff + hunk), budget)
        truncated = true
      } else diff += hunk
    }
    last = end
  }
  content += text.slice(last)
  if (Buffer.byteLength(content) > editLimit) {
    const index = ranges.at(-1)!.index
    fail('too_large', 'Batch through edits[' + index + '] (' + counts[index] + ' matches) exceeds 4 MiB. Reduce replacement size')
  }
  if (content === text || (!args.exact && normalizeToLF(content) === view)) {
    fail('invalid', 'No change after ' + ranges.length + ' matches across edits[0' +
      (counts.length > 1 ? '..' + (counts.length - 1) : '') + ']. Supply different replacement text or use exact:true for line endings')
  }
  let firstChangedLine = 1
  for (let i = 0; text[i] === content[i]; i++) {
    if (text[i] === '\n') firstChangedLine++
  }
  return { content, ...info, firstChangedLine, diff, truncated }
}

export function checkEdit(config: Config, args: Args<'pc_edit'>, call: Call) {
  const { replacements, firstChangedLine } = prepareEdit(config, args, call)
  return { checked: true, replacements, firstChangedLine }
}

// Of one operation only: what an ended worker left can be told from the file of an edit that goes on elsewhere.
const tempName = (config: Config, op: string) => tempPrefix + hash(JSON.stringify([config.stateDir, op])).slice(0, 36)

// An edit that was cut off leaves its temporary file in the project, where it would even be committed.
export function removeLeftovers(config: Config, journal: Journal) {
  for (const { op, path } of journal.openEdits()) try {
    const { box, names, absolute } = locate(config, path)
    rmSync(join(walkPlace({ box, names: names.slice(0, -1), absolute }).path, tempName(config, op)), { force: true })
  } catch { /* The folder is gone or not allowed any more. */ }
}

function nameOnDisk(path: string) {
  try { return realpathSync.native(path) } catch { return path }
}

async function launch(config: Config, ...args: string[]) {
  const child = spawn(config.launcher, args, { windowsHide: true, stdio: 'ignore' })
  const [status] = await once(child, 'close').catch(() => [])
  return status as number | null | undefined
}

async function attempt(config: Config, args: Change, parent: Place, name: string, call: Call, held: Config['rootId']) {
  const create = 'mode' in args && args.mode === 'create'
  const file: Place = { ...parent, names: [...parent.names, name] }
  const dir = walkPlace(parent)
  if (!dir.stat.isDirectory()) fail('refused_path', 'Parent must be a directory')
  if (String(dir.stat.dev) !== held.dev || String(dir.stat.ino) !== held.ino) fail('busy', 'Parent changed')
  // The file keeps the name it has on disk, however it was asked for.
  const asked = join(dir.path, name), target = create ? asked : join(dir.path, basename(nameOnDisk(asked)))
  let result, { base } = args
  if (create) {
    if (lstatSync(target, { throwIfNoEntry: false })) {
      walkPlace(file)
      fail('exists', 'File already exists')
    }
    result = { content: args.content }
  } else if ('edits' in args) {
    result = prepareEdit(config, args, call, file)
  } else {
    const original = load(walkPlace(file), editLimit, base)
    base = original.version
    result = { content: args.mode === 'append' ? original.text + args.content : args.content }
  }
  const { content, ...summary } = result
  if (Buffer.byteLength(content) > editLimit) fail('too_large', 'File exceeds 4 MiB')
  const version = hash(content)
  call.check()
  const temp = join(dir.path, tempName(config, args.op))
  rmSync(temp, { force: true })
  const fd = openSync(temp, 'wx')
  let owned = true
  try {
    try {
      const stat = fstatSync(fd, { bigint: true })
      const onDisk = lstatSync(temp, { bigint: true })
      if (!onDisk.isFile() || stat.nlink !== 1n || stat.dev !== onDisk.dev || stat.ino !== onDisk.ino) {
        owned = false
        fail('refused_path', 'Unexpected temporary file')
      }
      // Before anything is written: the text of a private file must not be open to others for a moment either.
      if (!create && await launch(config, '--copy-access', toNamespacedPath(target), toNamespacedPath(temp)) !== 0) {
        fail('in_use', 'Cannot keep the permissions of the file. Nothing was changed')
      }
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    await call.permit('publish')
    if (create) {
      // Other calls go on meanwhile. The folder lock is held, and the outcome of the move is always waited for.
      const status = await launch(config, '--move-new', toNamespacedPath(temp), toNamespacedPath(target))
      if (status === 17) fail('exists', 'File already exists')
      if (status === 125) fail('in_use', 'Cannot publish file')
      if (status !== 0) fatal('File move outcome unknown')
    } else {
      // The folder lock coordinates Ilson writers, not an editor saving while we await the permit.
      load(walkPlace(file), editLimit, base)
      call.check()
      renameSync(temp, target)
    }
    owned = false
    call.effect = true
    // Only the call that published the file gets this mark. Checks, joins and replays don't.
    call.fileAudit = { kind: 'write', ...fileTag(asked, version) }
    return { version, ...summary }
  } finally {
    if (owned) {
      try { unlinkSync(temp) } catch { /* A cleanup failure must not mask a committed publication. */ }
    }
  }
}

export async function publish(config: Config, args: Change, call: Call, reserve: () => void) {
  // An absolute path selects its authorized root once. Every later walk uses that root and its names.
  const { box, names: all, absolute } = locate(config, args.path)
  const names = all.slice()
  const name = names.pop()
  if (!name) fail('refused_path', 'File name required')
  if ('content' in args && Buffer.byteLength(args.content) > editLimit) fail('too_large', 'File exceeds 4 MiB')
  const mode = 'mode' in args ? args.mode : undefined, create = mode === 'create'
  if (!args.base && mode === 'replace') fail('invalid', 'base is required for replace')
  const parent: Place = { box, names, absolute, requestedDepth: all.length }
  const ancestor = walkPlace(parent, 'ancestor')
  const { stat } = ancestor
  const createdFolders = call.createdFolders
  try {
    await call.ask('lock', { op: 'acquire', ...identity(stat) })
    reserve()
    const mkdir = create && !ancestor.complete
    if (mkdir) await call.permit('publish')
    const dir = walkPlace(parent, mkdir ? 'mkdir' : 'existing', createdFolders)
    const held = identity(dir.stat)
    if (dir.stat.dev !== stat.dev || dir.stat.ino !== stat.ino) {
      await call.ask('lock', { op: 'acquire', ...held, createdFolders })
    }
    const until = performance.now() + 1000
    for (;;) {
      call.check()
      try {
        return await attempt(config, args, parent, name, call, held)
      } catch (e) {
        const { code } = failure(e)
        // An append without a base goes after whatever is there now.
        const again = code === 'in_use' || code === 'changed' && mode === 'append' && !args.base
        if (!again || performance.now() >= until) throw e
        await delay(Math.min(call.left(), 60))
      }
    }
  } finally {
    if (createdFolders.length) call.effect = true
    send({ t: 'lock', id: call.id, op: 'release' })
  }
}
