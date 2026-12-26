import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join, toNamespacedPath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedOpen, entries, identity, locate, parts, tempPrefix, walk, walkPlace } from './paths.ts'
import type { Found } from './paths.ts'
import type { Place } from './paths.ts'
import { answerCap, fail, failure, fatal, hash, send, size } from './protocol.ts'
import { isPicture } from './images.ts'
import type { Args, Call, Config } from './protocol.ts'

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

export function read(config: Config, args: Args<'pc_read'>, call: Call) {
  if (args.offset !== undefined && args.cursor) fail('invalid', 'offset and cursor cannot be combined')
  const place = locate(config, args.path)
  const file = walkPlace(place)
  const max = answerCap(config, call)
  // A capped model-peer read names no local folder or grant mode. Its caller adds the relative path.
  const bare = call.answerBytes !== undefined
  const limit = Math.min(2000, args.limit)
  if (file.stat.isDirectory()) {
    if (args.offset !== undefined || args.version) fail('invalid', 'offset and version require a file path')
    const names = entries(file.path)
    let i = Number(args.cursor ?? 0)
    if (!Number.isSafeInteger(i) || i < 0 || i > names.length) fail('invalid', 'Invalid directory cursor')
    const page = []
    // An agent whose rules name places on the PC can check where its relative paths lead.
    const folder = file.path
    // Only the current grant's modes. Do not expose program arguments, environments or other grants.
    // A small answer budget must still fit the same first entry as before.
    // Conditional approvals cannot be represented by the legacy pair of booleans.
    const access = !bare && !config.policyRoots && args.path === '.' && i === 0 ? { write: config.write, commands: config.commands } : undefined
    let bytes = size({ ...(!bare && { folder }), entries: [], nextCursor: '20000' })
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
    const result = { ...(!bare && { folder }), entries: page, nextCursor: i < names.length ? String(i) : null }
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
  if (end === data.length && end - start <= max) {
    const tail = { ...page, text: data.toString('utf8', start) }
    if (size(tail) <= max) return tail
  }
  // A capped page reserves its final flag and last line number too, so it never exceeds its cap.
  const overhead = size({ ...page, ...(bare && { partialLine: true, endLine: totalLines }), nextCursor: version + ':99999999:99999999' })
  const text = prefix(data.subarray(start, end), max - overhead)
  const offset = start + Buffer.byteLength(text)
  if (offset === start && start < data.length) fail('too_large', 'Page cannot hold a character')
  const nextLine = line + text.split('\n').length - 1
  const lf = text.endsWith('\n')
  const nextCursor = offset < data.length ? version + ':' + nextLine + ':' + offset : null
  return { ...page, text, partialLine: nextCursor !== null && !lf, endLine: nextLine - Number(lf), nextCursor }
}

type Change = Args<'pc_write' | 'pc_edit'>

// Adapted from pi packages/coding-agent/src/core/tools/edit-diff.ts (LICENSE.pi).
// Keep the match view separate from the original for publication and diff offsets.
function normalizeToLF(text: string) {
  return text.replace(/\r\n?/g, '\n')
}

// Both paths validate the same base, matches, normalization and output limits.
// A later publication rereads the original under the ordinary folder lock.
function prepareEdit(config: Config, args: Args<'pc_edit'>, call: Call, file?: Place) {
  const { text } = load(file ? walkPlace(file) : walk(config, args.path), editLimit, args.base)
  const bom = !args.exact && text.startsWith('\uFEFF') ? 1 : 0
  const view = args.exact ? text : normalizeToLF(text.slice(bom))
  const ranges: { start: number, end: number, index: number, replacement: string }[] = []
  const counts: number[] = []
  for (const [index, pair] of args.edits.entries()) {
    call.check()
    const old = args.exact ? pair.old : normalizeToLF(pair.old)
    const replacement = args.exact ? pair.new : normalizeToLF(pair.new)
    const target = 'edits[' + index + '].old'
    let count = 0
    for (let start = view.indexOf(old); start >= 0; start = view.indexOf(old, start + 1)) {
      count++
      if (!args.all && count > 1) continue
      if (ranges.length >= 100_000) fail('too_large', target + ' has at least ' + count +
        ' matches. Narrow targets to stay within 100000 replacements')
      ranges.push({ start, end: start + old.length, index, replacement })
    }
    counts.push(count)
    if (!count) fail('invalid', target + ' has 0 matches. Reread and copy the original text including whitespace')
    if (!args.all && count > 1) fail('invalid', target + ' has ' + count + ' matches. Add context or use all:true')
  }
  ranges.sort((a, b) => a.start - b.start)
  // Only CRLF changes length. Advance once through the original, in match order.
  let crlfBefore = 0, nextCrlf = args.exact ? -1 : text.indexOf('\r\n')
  const toOriginal = (offset: number) => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset + bom) {
      crlfBefore++
      nextCrlf = text.indexOf('\r\n', nextCrlf + 2)
    }
    return offset + crlfBefore + bom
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
  const budget = config.limits.answerBytes - size({ ...info, version: hash(''), firstChangedLine: editLimit + 1, diff: '', truncated: false })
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
    let replacement = args.exact || !range.replacement.includes('\n') ? range.replacement :
      range.replacement.replaceAll('\n', getLineEndingAt(start))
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
      const hunk = '@@ offset ' + start + ' @@\n-' + text.slice(start, end).replaceAll('\n', '\n-') +
        '\n+' + replacement.replaceAll('\n', '\n+') + '\n'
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
  if (content === text || (!args.exact && normalizeToLF(content.slice(bom)) === view)) {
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

async function attempt(config: Config, args: Change, parent: Place, name: string, call: Call, held: Config['rootId']) {
  const create = 'mode' in args && args.mode === 'create'
  const file: Place = { ...parent, names: [...parent.names, name] }
  const dir = walkPlace(parent)
  if (!dir.stat.isDirectory()) fail('refused_path', 'Parent must be a directory')
  if (String(dir.stat.dev) !== held.dev || String(dir.stat.ino) !== held.ino) fail('busy', 'Parent changed')
  const target = join(dir.path, name)
  let result
  if (create) {
    if (lstatSync(target, { throwIfNoEntry: false })) {
      walkPlace(file)
      fail('exists', 'File already exists')
    }
    result = { content: args.content }
  } else if ('edits' in args) {
    result = prepareEdit(config, args, call, file)
  } else {
    const original = load(walkPlace(file), editLimit, args.base)
    result = { content: args.mode === 'append' ? original.text + args.content : args.content }
  }
  const { content, ...summary } = result
  if (Buffer.byteLength(content) > editLimit) fail('too_large', 'File exceeds 4 MiB')
  const version = hash(content)
  call.check()
  const temp = join(dir.path, tempPrefix + randomUUID())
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
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    await call.permit('publish')
    if (create) {
      // Other calls go on meanwhile. The folder lock is held, and the outcome of the move is always waited for.
      const move = spawn(config.launcher, ['--move-new', toNamespacedPath(temp), toNamespacedPath(target)],
        { windowsHide: true, stdio: 'ignore' })
      const [status] = await once(move, 'close').catch(() => [])
      if (status === 17) fail('exists', 'File already exists')
      if (status === 125) fail('in_use', 'Cannot publish file')
      if (status !== 0) fatal('File move outcome unknown')
    } else {
      // The folder lock coordinates Ilson writers, not an editor saving while we await the permit.
      load(walkPlace(file), editLimit, args.base)
      call.check()
      renameSync(temp, target)
    }
    owned = false
    call.effect = true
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
  const create = 'mode' in args && args.mode === 'create'
  if (!args.base && !create) fail('invalid', 'base is required for replace and append')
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
        if (code !== 'in_use' || performance.now() >= until) throw e
        await delay(Math.min(call.left(), 60))
      }
    }
  } finally {
    if (createdFolders.length) call.effect = true
    send({ t: 'lock', id: call.id, op: 'release' })
  }
}
