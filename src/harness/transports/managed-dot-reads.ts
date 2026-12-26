// Read-only file access for a managed model peer (Dot over the PC host's Node IPC).
// The owner approves an explicit list of text files in a dedicated folder. Only that
// folder's worker grant is used, through the router, the engine and one worker, with
// a trusted publication cap per tool call ID. The model sees a public projection with
// relative paths and Ilson-issued cursors. Folder paths, grant modes, raw diagnostics
// and unlisted names never leave this module.
import { isUtf8 } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { dotAuthority, dotRequest, dotTables, readTools, toolCallId as callId } from '../managed-pi-rpc.ts'
import { pruneDotReads } from '../managed-records.ts'
import { config, transaction } from '../../state.ts'
import { tools } from '../../tools.ts'
import { parts } from '../../worker/paths.ts'
import { requestBytes, schemas, size } from '../../worker/protocol.ts'

type ReadTool = typeof readTools[number]
export type DotFile = { path: string, bytes: number, sha256: string }
export type DotCall = { toolCallId: string, name: string, arguments: Record<string, unknown>, answerBytes: number }
export type DotAction = 'execute' | 'not_executed'

const maxFiles = 2000
const maxFileBytes = 16 * 1024 * 1024
const maxTotalBytes = 32 * 1024 * 1024
const maxBatch = 4
// The worker splits a line longer than this into a skipped-line notice.
const lineLimit = 1024 * 1024
// The worker keeps at most 16 open search pages. Mirror it so a reference never outlives its page.
const searchRefs = 16
const otherRefs = 256
const refLength = 25
const scanBytes = 4 * 1024 * 1024
// A worker read cursor is a version, a line and a byte offset. Its page reserves this length.
const workerFileCursor = 64 + 2 + 8 + 8
const workerSearchCursor = 36
const maxChar = 6 // `\u001f`

// Every failure a model can see. Nothing carries a message, a path or a count.
const publicCodes = ['invalid', 'too_large', 'cursor_expired', 'unavailable'] as const
type PublicCode = typeof publicCodes[number]
const errorText = (code: PublicCode) => JSON.stringify({ error: { code } })
export const maxErrorBytes = Math.max(...publicCodes.map(code => Buffer.byteLength(errorText(code))))
export const notExecutedText = JSON.stringify({ notExecuted: 'budget_exhausted' })

const manifestSchema = z.array(z.strictObject({
  path: z.string().min(1).max(512),
  bytes: z.int().min(0).max(maxFileBytes),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})).min(1).max(maxFiles)
const batchSchema = z.array(z.strictObject({
  toolCallId: callId, name: z.string(), arguments: z.record(z.string(), z.unknown()), answerBytes: z.int().nonnegative(),
})).min(1).max(maxBatch)

function canon(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canon((value as Record<string, unknown>)[key])).join(',') + '}'
  return JSON.stringify(value)
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// Plain relative names that the worker resolves to exactly one place.
function validName(path: string) {
  if (!path.isWellFormed() || /[\\:\x00-\x1f]/.test(path) || path.startsWith('/') || path.endsWith('/')) return false
  const names = path.split('/')
  if (names.some(name => !name || name === '.' || name === '..' || name.toLowerCase() === '.git')) return false
  try { return parts(path).length === names.length } catch { return false }
}

type Kind = 'file' | 'directory'
type Target = { path: string, kind: Kind }
type Info = { bytes: number, sha256: string, lines: number, longLine: boolean }
type Ref = { tool: ReadTool, kind: Kind | 'search', path: string, query?: string, worker: string, pendingBytes?: number }
type Plan = { toolCallId: string, name: ReadTool, canonical: string, args: Record<string, unknown>, target: Target,
  cursor?: string, ref?: Ref, cap: number, action: DotAction }

class Revoked extends Error {}

export function createDotReads(db: DatabaseSync, runId: string, attemptId: string, signal: AbortSignal, cwd: string,
                               files: DotFile[]) {
  if (signal.aborted) throw Error('dot_reads_revoked')
  if (typeof runId !== 'string' || typeof attemptId !== 'string' || typeof cwd !== 'string') throw Error('invalid_manifest')
  const listed = manifestSchema.safeParse(files)
  if (!listed.success) throw Error('invalid_manifest')
  // The worker root itself. Its final spelling must already be canonical.
  if (!isAbsolute(cwd) || resolve(cwd) !== cwd) throw Error('invalid_manifest')
  try { if (realpathSync.native(cwd) !== cwd) throw Error('invalid_manifest') } catch { throw Error('invalid_manifest') }

  // Approved files, the folders they imply and each folder's exact children.
  const manifest = new Map<string, { bytes: number, sha256: string }>()
  const tree = new Map<string, Map<string, Kind>>([['.', new Map()]])
  const folded = new Map<string, string>()
  let total = 0
  for (const { path, bytes, sha256 } of listed.data) {
    if (!validName(path) || manifest.has(path)) throw Error('invalid_manifest')
    manifest.set(path, { bytes, sha256 })
    total += bytes
    const names = path.split('/')
    for (let i = 0; i < names.length; i++) {
      const parent = names.slice(0, i).join('/') || '.'
      const here = names.slice(0, i + 1).join('/')
      const kind: Kind = i === names.length - 1 ? 'file' : 'directory'
      // One spelling per name on a case-insensitive volume, and no name both a file and a folder.
      const key = here.toLowerCase()
      if (folded.has(key) && (folded.get(key) !== here || kind === 'file' || tree.get(parent)!.get(names[i]!) !== kind))
        throw Error('invalid_manifest')
      folded.set(key, here)
      tree.get(parent)!.set(names[i]!, kind)
      if (kind === 'directory' && !tree.has(here)) tree.set(here, new Map())
    }
  }
  if (total > maxTotalBytes) throw Error('invalid_manifest')
  const manifestHash = digest(canon([...manifest].sort(([a], [b]) => a < b ? -1 : 1)))

  const top = lstatSync(cwd, { bigint: true })
  if (!top.isDirectory() || top.isSymbolicLink()) throw Error('invalid_manifest')
  const rootId = { dev: String(top.dev), ino: String(top.ino) }
  const ilsonCap = config(undefined, false).limits.answerBytes
  const nonce = randomBytes(16).toString('hex')
  const inner = new AbortController()
  let stats = new Map<string, Info>()
  let dirSizes = new Map<string, number>()
  let closed = false
  let broken: Revoked | undefined
  let pending: Map<string, Plan> | undefined
  const ready = new Map<string, Plan>()
  // Call IDs already handed to the executor. The router keeps the durable copy.
  const used = new Set<string>()
  const refs = new Map<string, Ref>()
  let queue: Promise<unknown> = Promise.resolve()
  let workerAgent = ''

  // Every approved file, unchanged, and nothing else: no extra names, links, hard links or binary.
  function scan() {
    const fresh = new Map<string, Info>(), sizes = new Map<string, number>()
    const root = lstatSync(cwd, { bigint: true })
    if (!root.isDirectory() || root.isSymbolicLink() || String(root.dev) !== rootId.dev || String(root.ino) !== rootId.ino ||
        realpathSync.native(cwd) !== cwd) throw new Revoked('dot_files_changed')
    for (const [dir, children] of tree) {
      const full = dir === '.' ? cwd : join(cwd, ...dir.split('/'))
      const stat = lstatSync(full, { bigint: true })
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Revoked('dot_files_changed')
      sizes.set(dir, Number(stat.size))
      const handle = opendirSync(full)
      let count = 0
      try {
        for (let entry; (entry = handle.readSync());) {
          if (++count > children.size || !children.has(entry.name)) throw new Revoked('dot_files_changed')
        }
      } finally { handle.closeSync() }
      if (count !== children.size) throw new Revoked('dot_files_changed')
    }
    for (const [path, want] of manifest) {
      const full = join(cwd, ...path.split('/'))
      const stat = lstatSync(full, { bigint: true })
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size !== BigInt(want.bytes))
        throw new Revoked('dot_files_changed')
      const fd = openSync(full, 'r')
      let data: Buffer
      try {
        const open = fstatSync(fd, { bigint: true })
        if (open.dev !== stat.dev || open.ino !== stat.ino || open.size !== stat.size || open.nlink !== 1n)
          throw new Revoked('dot_files_changed')
        data = Buffer.alloc(want.bytes)
        for (let at = 0; at < want.bytes;) {
          const n = readSync(fd, data, at, want.bytes - at, at)
          if (!n) throw new Revoked('dot_files_changed')
          at += n
        }
        if (readSync(fd, Buffer.alloc(1), 0, 1, want.bytes)) throw new Revoked('dot_files_changed')
      } finally { closeSync(fd) }
      if (digest0(data) !== want.sha256 || data.includes(0) || !isUtf8(data)) throw new Revoked('dot_files_changed')
      let lines = 1, longLine = false
      for (let at = 0; ;) {
        const nl = data.indexOf(10, at)
        if ((nl < 0 ? data.length : nl) - at >= lineLimit) longLine = true
        if (nl < 0) break
        lines++
        at = nl + 1
      }
      fresh.set(path, { ...want, lines, longLine })
    }
    stats = fresh
    dirSizes = sizes
  }
  function digest0(data: Buffer) { return createHash('sha256').update(data).digest('hex') }

  function authority(running: boolean) {
    const { binding } = dotAuthority(db, runId, attemptId, nonce, boot, Date.now, running)
    if (workerAgent && binding.worker_agent !== workerAgent) throw new Revoked('dot_reads_revoked')
    workerAgent = binding.worker_agent
  }
  function fail(error: unknown): never {
    broken ??= error instanceof Revoked ? error :
      new Revoked(error instanceof Error && error.message === 'dot_files_changed' ? 'dot_files_changed' : 'dot_reads_revoked')
    pending = undefined
    ready.clear()
    refs.clear()
    inner.abort()
    throw new Error(broken.message)
  }
  function live() {
    if (broken) throw new Error(broken.message)
    if (closed || signal.aborted) throw new Error('dot_reads_revoked')
  }
  // Authority first, then the approved bytes. Any failure is final for this reader.
  function check(running: boolean) {
    live()
    try {
      authority(running)
      scan()
    } catch (error) {
      if (error instanceof Revoked) fail(error)
      fail(error instanceof Error && error.message === 'dot_reads_revoked' ? error : new Revoked('dot_files_changed'))
    }
  }

  // Register once per attempt, after the files check and while the binding allows it.
  dotTables(db)
  const router = db.prepare('SELECT boot, heartbeat FROM router WHERE id=1').get()
  if (typeof router?.boot !== 'string' || !(Number(router.heartbeat) > 0)) throw Error('dot_reads_revoked')
  const boot = router.boot
  try { scan() } catch { throw Error('dot_files_changed') }
  try {
    transaction(db, () => {
      const now = Date.now()
      pruneDotReads(db, now)
      db.prepare('INSERT INTO managed_dot_reads VALUES (?,?,?,?,?,?,?,?,0,?)')
        .run(attemptId, runId, boot, nonce, cwd, rootId.dev, rootId.ino, manifestHash, now)
      authority(false)
    })
  } catch { throw Error('dot_reads_revoked') }
  signal.addEventListener('abort', () => {
    pending = undefined
    ready.clear()
    inner.abort()
  }, { once: true })

  // --- Planning: what each call may touch and the smallest public page it needs.

  function approve(raw: unknown, tool: ReadTool): Target | undefined {
    if (typeof raw !== 'string') return
    let path = raw.replaceAll('\\', '/')
    let folderOnly = false
    if (tool !== 'pc_read' && path.length > 1 && path.endsWith('/')) {
      path = path.slice(0, -1)
      folderOnly = true
    }
    if (path === '.') return folderOnly ? undefined : { path, kind: 'directory' }
    if (manifest.has(path)) return folderOnly ? undefined : { path, kind: 'file' }
    if (tree.has(path)) return { path, kind: 'directory' }
  }
  function within(target: Target) {
    if (target.kind === 'file') return [target.path]
    const prefix = target.path === '.' ? '' : target.path + '/'
    return [...manifest.keys()].filter(path => path.startsWith(prefix))
  }
  const queryOf = (args: Record<string, unknown>) => {
    const { cursor: _, ...query } = args
    return canon(query)
  }
  const refJson = size('c'.repeat(refLength))

  // Bytes the worker needs for one nonempty page, and what the projection adds to the worker's answer.
  function measure(plan: Omit<Plan, 'cap' | 'action'>) {
    const { name, target, ref, args } = plan
    if (name === 'pc_read' && target.kind === 'file') {
      const { lines } = stats.get(target.path)!
      const worker = size({ version: '0'.repeat(64), line: lines, totalLines: lines, endLine: lines, partialLine: true,
        nextCursor: '0'.repeat(workerFileCursor), text: '' }) + maxChar
      return { worker, overhead: size(target.path) + 8 }
    }
    if (name === 'pc_read') {
      let entry = 0
      for (const [child, kind] of tree.get(target.path)!) {
        const path = target.path === '.' ? child : target.path + '/' + child
        entry = Math.max(entry, size({ name: child, kind, size: kind === 'file' ? manifest.get(path)!.bytes : dirSizes.get(path) ?? 0 }))
      }
      // The worker counts a separator before every entry, the first one too.
      return { worker: size({ entries: [], nextCursor: '20000' }) + entry + 1, overhead: size(target.path) + 8 + refJson - size('20000') }
    }
    const grep = name === 'pc_grep'
    const empty = size({ [grep ? 'matches' : 'files']: [], nextCursor: '0'.repeat(workerSearchCursor), stopReason: 'scanBudget' })
    // The item already taken for this page was sized under the previous cap. Every later hit is sized
    // under this one, and the worker fails the page if even one character of it cannot fit.
    const pending = ref?.pendingBytes ?? 0
    const paths = within(target)
    if (!paths.length) return { worker: Math.max(empty, pending), overhead: 0 }
    const longest = paths.reduce((a, b) => size(a) >= size(b) ? a : b)
    if (!grep) return { worker: Math.max(empty + size(longest), pending), overhead: 0 }
    const context = Number(args.context ?? 0)
    const line = Math.max(...paths.map(path => stats.get(path)!.lines))
    const hit = size({ path: longest, line, text: '', truncated: true, contextTruncated: true,
      ...(context && { before: Array(context).fill(''), after: Array(context).fill('') }) }) + maxChar * (2 * context + 1)
    const cut = paths.some(path => stats.get(path)!.longLine)
      ? size({ incomplete: true, linesCut: scanBytes, skippedLines: [] }) + size({ path: longest, line }) + 1 : 0
    return { worker: Math.max(empty + Math.max(hit, cut), pending), overhead: 0 }
  }

  return {
    // Before the first request and at every boundary: live authority (bound or running) and the approved bytes.
    guard() { check(false) },

    // Synchronous and side-effect free on failure. Checks the whole batch before any call may run.
    prepare(calls: DotCall[], action: DotAction) {
      if (broken || closed || signal.aborted) throw Error('permission_denied')
      if (pending) throw Error('invalid_call')
      // Unused entries from an earlier answer can never run.
      ready.clear()
      const batch = batchSchema.safeParse(calls)
      if (!batch.success || (action !== 'execute' && action !== 'not_executed')) throw Error('invalid_call')
      const seen = new Set<string>(), cursors = new Set<string>()
      const drafts: Omit<Plan, 'cap' | 'action'>[] = []
      for (const call of batch.data) {
        if (seen.has(call.toolCallId) || used.has(call.toolCallId) || !(readTools as readonly string[]).includes(call.name) ||
            Object.hasOwn(call.arguments, 'agent')) throw Error('invalid_call')
        seen.add(call.toolCallId)
        const name = call.name as ReadTool
        const parsed = schemas[name].safeParse(call.arguments)
        if (!parsed.success) throw Error('invalid_call')
        if (action === 'not_executed' ? call.answerBytes !== 0 : call.answerBytes < 1) throw Error('invalid_call')
        const args = parsed.data as Record<string, unknown>
        const cursor = typeof args.cursor === 'string' ? args.cursor : undefined
        let ref: Ref | undefined
        if (cursor) {
          // One use per batch. A known reference continues only the page that issued it.
          if (cursors.has(cursor)) throw Error('invalid_call')
          cursors.add(cursor)
          ref = refs.get(cursor)
          const path = String(args.path).replaceAll('\\', '/').replace(/(.)\/$/, '$1')
          if (ref && (ref.tool !== name || ref.path !== path || (ref.kind === 'search' && ref.query !== queryOf(args))))
            throw Error('invalid_call')
        }
        drafts.push({ toolCallId: call.toolCallId, name, canonical: canon(call.arguments), args, cursor, ref,
          target: undefined as unknown as Target })
      }
      for (const draft of drafts) {
        const target = approve(draft.args.path, draft.name)
        if (!target) throw Error('permission_denied')
        draft.target = target
      }
      try { authority(false) } catch { throw Error('permission_denied') }
      const plans = new Map<string, Plan>()
      for (const [index, draft] of drafts.entries()) {
        const cap = action === 'execute' ? Math.min(batch.data[index]!.answerBytes, ilsonCap) : 0
        if (action === 'execute') {
          const { worker, overhead } = measure(draft)
          if (Math.max(worker + overhead, maxErrorBytes) > cap) throw Error('read_caps_unfit')
        }
        plans.set(draft.toolCallId, { ...draft, cap, action })
      }
      pending = plans
    },

    // The answer was consumed and released: recheck everything, then arm each call once.
    release() {
      if (!pending) throw Error('invalid_call')
      const plans = pending
      try { check(false) } catch (error) {
        pending = undefined
        throw error
      }
      pending = undefined
      for (const [id, plan] of plans) ready.set(id, plan)
    },

    discard() {
      pending = undefined
      ready.clear()
    },

    async rpc(method: string, params: object, abort?: AbortSignal, toolCallId?: string) {
      live()
      if (method === 'tools/list') return { tools: tools.filter(t => (readTools as readonly string[]).includes(t.name)) }
      if (method !== 'tools/call' || typeof toolCallId !== 'string') fail(new Revoked('dot_reads_revoked'))
      const plan = ready.get(toolCallId!)
      if (!plan) fail(new Revoked('dot_reads_revoked'))
      ready.delete(toolCallId!)
      used.add(toolCallId!)
      const request = z.strictObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }).safeParse(params)
      if (!request.success) fail(new Revoked('dot_reads_revoked'))
      const { agent, ...args } = request.data!.arguments
      // The executor must run exactly the call that was checked.
      if (request.data!.name !== plan!.name || canon(args) !== plan!.canonical ||
          (agent !== undefined && agent !== workerAgent)) fail(new Revoked('dot_reads_revoked'))
      if (plan!.action === 'not_executed') return { isError: true, content: [{ type: 'text', text: notExecutedText }] }
      const run = queue.then(() => execute(plan!, abort))
      queue = run.catch(() => {})
      return run
    },

    close() {
      if (closed) return
      closed = true
      pending = undefined
      ready.clear()
      refs.clear()
      inner.abort()
      try { db.prepare('UPDATE managed_dot_reads SET closed=1 WHERE attempt_id=? AND nonce=?').run(attemptId, nonce) }
      catch { /* The registration stays bound to this router boot and nonce. */ }
    },
  }

  // --- Execution

  function publicError(code: PublicCode) {
    return { isError: true, content: [{ type: 'text' as const, text: errorText(code) }] }
  }

  function issue(ref: Ref) {
    const search = ref.kind === 'search'
    const same = [...refs].filter(([, r]) => (r.kind === 'search') === search)
    if (same.length >= (search ? searchRefs : otherRefs)) refs.delete(same[0]![0])
    const id = 'c' + randomBytes((refLength - 1) / 2).toString('hex')
    refs.set(id, ref)
    return id
  }

  async function submit(body: string, abort?: AbortSignal) {
    const stop = AbortSignal.any([signal, inner.signal, ...(abort ? [abort] : [])])
    stop.throwIfAborted()
    const id = randomUUID(), end = Date.now() + 60000
    db.prepare('INSERT INTO managed_dot_rpc VALUES (?,?,?,?,?,?,NULL)').run(id, boot, runId, attemptId, end, body)
    try {
      const poll = db.prepare('SELECT answer FROM managed_dot_rpc WHERE id=? AND boot=(SELECT boot FROM router WHERE id=1)')
      while (Date.now() < end) {
        await delay(40, undefined, { signal: stop })
        const row = poll.get(id)
        if (!row) return null
        if (typeof row.answer === 'string') return row.answer === 'null' ? null : JSON.parse(row.answer) as unknown
      }
      return null
    } finally { db.prepare('DELETE FROM managed_dot_rpc WHERE id=?').run(id) }
  }

  async function execute(plan: Plan, abort?: AbortSignal) {
    live()
    if (abort?.aborted) throw Error('read_aborted')
    check(true)
    const { name, target, args, cap } = plan
    if (plan.cursor) {
      const ref = refs.get(plan.cursor)
      // Each reference is used once. An evicted or unknown one never restarts a search.
      if (!ref) return publicError('cursor_expired')
      refs.delete(plan.cursor)
      plan = { ...plan, ref }
    }
    if (name === 'pc_read' && target.kind === 'file' && args.version !== undefined &&
        args.version !== manifest.get(target.path)!.sha256) return publicError('invalid')
    const { overhead } = measure(plan)
    const workerBytes = Math.min(cap - overhead, ilsonCap)
    if (workerBytes < 1) return publicError('too_large')
    const workerArgs = plan.ref ? { ...args, cursor: plan.ref.worker } : args
    const body = JSON.stringify(dotRequest.parse({ nonce, toolCallId: plan.toolCallId, name, arguments: workerArgs, workerBytes }))
    if (Buffer.byteLength(body) > requestBytes) return publicError('too_large')
    let reply: unknown
    try { reply = await submit(body, abort) } catch {
      if (broken) throw new Error(broken.message)
      throw Error('read_aborted')
    }
    const answer = z.union([
      z.strictObject({ ok: z.literal(true), result: z.record(z.string(), z.unknown()) }),
      z.strictObject({ ok: z.literal(false), code: z.string() }),
    ]).safeParse(reply)
    if (!answer.success) fail(new Revoked('dot_reads_revoked'))
    const value = answer.data!
    if (!value.ok) {
      const code = value.code
      if (code === 'cursor_expired' || code === 'invalid' || code === 'too_large') { check(true); return publicError(code) }
      if (['deadline', 'busy', 'worker_lost', 'unknown_outcome', 'in_use', 'call_limit', 'memory_limit'].includes(code)) {
        check(true)
        return publicError('unavailable')
      }
      // A refused, missing, changed or non-text approved file is drift or lost authority.
      fail(new Revoked(['denied', 'withheld'].includes(code) ? 'dot_reads_revoked' : 'dot_files_changed'))
    }
    const projected = project(plan, value.result as Record<string, unknown>)
    // The approved bytes and authority must still hold when the page is published.
    check(true)
    const { page, next } = projected
    if (next) page.nextCursor = issue(next)
    const text = JSON.stringify(page)
    if (Buffer.byteLength(text) > cap) {
      if (typeof page.nextCursor === 'string') refs.delete(page.nextCursor)
      return publicError('too_large')
    }
    return { isError: false, content: [{ type: 'text' as const, text }] }
  }

  // Rebuild each answer from allowed fields. Anything outside the approved list is drift.
  function project(plan: Plan, result: Record<string, unknown>): { page: Record<string, unknown>, next?: Ref } {
    const { name, target, args } = plan
    const drift = () => fail(new Revoked('dot_files_changed'))
    const cursor = z.string().min(1).max(256).nullable()
    if (name === 'pc_read' && target.kind === 'file') {
      const parsed = z.strictObject({ version: z.string(), line: z.int().positive(), totalLines: z.int().positive(),
        endLine: z.int().nonnegative(), partialLine: z.boolean(), nextCursor: cursor, text: z.string() }).safeParse(result)
      const info = stats.get(target.path)!
      if (!parsed.success || parsed.data.version !== info.sha256 || parsed.data.totalLines !== info.lines) return drift()
      const { nextCursor, ...rest } = parsed.data
      return { page: { path: target.path, ...rest, nextCursor: null },
        next: nextCursor === null ? undefined : { tool: name, kind: 'file', path: target.path, worker: nextCursor } }
    }
    if (name === 'pc_read') {
      const parsed = z.strictObject({ entries: z.array(z.strictObject({ name: z.string(), kind: z.enum(['file', 'directory']),
        size: z.number() })), nextCursor: cursor }).safeParse(result)
      if (!parsed.success) return drift()
      const children = tree.get(target.path)!
      const entries = parsed.data.entries.map(entry => {
        const path = target.path === '.' ? entry.name : target.path + '/' + entry.name
        if (children.get(entry.name) !== entry.kind) return drift()
        if (entry.kind === 'directory') return { name: entry.name, kind: entry.kind }
        if (entry.size !== manifest.get(path)!.bytes) return drift()
        return { name: entry.name, kind: entry.kind, size: entry.size }
      })
      const { nextCursor } = parsed.data
      return { page: { path: target.path, entries, nextCursor: null },
        next: nextCursor === null ? undefined : { tool: name, kind: 'directory', path: target.path, worker: nextCursor } }
    }
    const allowed = new Set(within(target))
    const listedFile = z.string().refine(path => allowed.has(path))
    const line = z.int().positive()
    const common = { nextCursor: cursor, stopReason: z.enum(['end', 'limit', 'scanBudget', 'time', 'bytes']),
      incomplete: z.literal(true).optional(), linesCut: z.int().positive().optional(),
      skippedLines: z.array(z.strictObject({ path: listedFile, line })).optional(),
      pendingBytes: z.int().positive().optional() }
    const parsed = (name === 'pc_glob'
      ? z.strictObject({ files: z.array(listedFile), ...common })
      : z.strictObject({ matches: z.array(z.strictObject({ path: listedFile, line, text: z.string(),
          truncated: z.literal(true).optional(), contextTruncated: z.literal(true).optional(),
          before: z.array(z.string()).optional(), after: z.array(z.string()).optional() })), ...common })).safeParse(result)
    if (!parsed.success) return drift()
    const { pendingBytes, nextCursor, ...rest } = parsed.data as Record<string, unknown> & { pendingBytes?: number, nextCursor: string | null }
    if ('matches' in rest && (rest.matches as { path: string, line: number }[]).some(m => m.line > stats.get(m.path)!.lines))
      return drift()
    const path = String(args.path).replaceAll('\\', '/').replace(/(.)\/$/, '$1')
    return { page: { ...rest, nextCursor: null },
      next: nextCursor === null ? undefined : { tool: name, kind: 'search', path, query: queryOf(args), worker: nextCursor, pendingBytes } }
  }
}
export type DotReads = ReturnType<typeof createDotReads>
