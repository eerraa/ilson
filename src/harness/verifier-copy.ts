import { isUtf8 } from 'node:buffer'
import { closeSync, fstatSync, lstatSync, readSync, realpathSync } from 'node:fs'
import { dirname, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { digest, hexDigest, ManagedError, ref, reject } from './managed-records.ts'
import { checkedOpen, parts } from '../worker/paths.ts'
import { hash } from '../worker/protocol.ts'

const fileLimit = 16 * 1024 * 1024
const corrupt = 'submission_copy_corrupted'
const exceeded = 'submission_copy_limit_exceeded'
const name = z.string().min(1).max(32767)
const item = z.strictObject({ path: name, copyRelPath: name, sha256: hexDigest, size: z.int().nonnegative(), kind: z.literal('file') })
const schema = z.strictObject({
  v: z.literal(1), runId: ref, attemptId: ref, resultId: ref, submissionId: ref,
  rootDigest: hexDigest, createdAt: z.int().nonnegative(), files: z.array(item),
})
type Entry = Omit<z.infer<typeof item>, 'copyRelPath'>
type Target = { runId: string, attemptId: string, submissionId: string, resultId?: string, snapshotHash?: string }

// Keep the on-disk spelling when opening a file. Only the logical path in
// the manifest is normalized (NTFS need not store names in NFC).
export function logicalPath(path: string) {
  if (!path.isWellFormed() || path === '.' || /(?:^|[\\/])clock\$ *(?:\.|[\\/]|$)/i.test(path)) reject(corrupt)
  try { return parts(path).join('/').normalize('NFC') } catch { reject(corrupt) }
}

export function snapshotHash(files: Entry[]) {
  if (!files.length || files.length > 256) reject(exceeded)
  const keys = new Set<string>()
  const entries = files.map(({ path, sha256, size, kind }) => {
    if (kind !== 'file' || !hexDigest.safeParse(sha256).success || !Number.isSafeInteger(size) || size < 0) reject(corrupt)
    path = logicalPath(path)
    const key = path.toUpperCase()
    if (keys.has(key)) reject(corrupt)
    keys.add(key)
    return { path, sha256, size, kind }
  })
  return digest(entries.sort((a,b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))))
}

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || /^[A-Za-z]:|^\\/.test(rel))
}

export function checkCopyLocation(folder: string, roots: string[]) {
  const real = realpathSync.native(folder)
  for (const root of roots) if (inside(root, real) || inside(real, root)) reject(corrupt)
}

function read(path: string, limit: number, copy: boolean) {
  // Check the entire chain, including intermediate junctions. Never resolve
  // a caller-supplied UNC/device name or an NTFS alternate data stream.
  const root = parsePath(path).root
  if (!/^[A-Za-z]:\\$/.test(root)) reject(corrupt)
  const names = parts(path.slice(root.length))
  let parent = root
  for (const part of names.slice(0,-1)) {
    parent = join(parent, part)
    if (!lstatSync(parent).isDirectory()) reject(corrupt)
  }
  const stat = lstatSync(path, { bigint: true })
  if (stat.size > limit) reject(exceeded)
  if (!stat.isFile() || stat.nlink !== 1n || (copy && (stat.mode & 0o222n))) reject(corrupt)
  const fd = checkedOpen(path, stat)
  try {
    const bytes = Buffer.alloc(Number(stat.size))
    for (let pos = 0; pos < bytes.length;) {
      const count = readSync(fd, bytes, pos, bytes.length - pos, pos)
      if (!count) reject(corrupt)
      pos += count
    }
    const after = fstatSync(fd, { bigint: true })
    if (after.size !== stat.size || after.ctimeNs !== stat.ctimeNs || after.mtimeNs !== stat.mtimeNs || after.nlink !== 1n)
      reject(corrupt)
    return { bytes, identity: stat.dev + ':' + stat.ino }
  } finally { closeSync(fd) }
}

export function loadAndVerifySubmissionCopy(path: string, target: Target, roots: string[], createdAt: number, now: number) {
  try {
    if (!/^[A-Za-z]:[\\/]/.test(path) || !path.isWellFormed()) reject(corrupt)
    parts(path.slice(3))
    const manifest = resolve(path)
    const raw = read(manifest, 524288, false)
    const parsed = schema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes)))
    if (!parsed.success) reject(corrupt)
    const m = parsed.data
    const { resultId } = m
    if (m.runId !== target.runId || m.attemptId !== target.attemptId || m.submissionId !== target.submissionId ||
        (target.resultId && target.resultId !== resultId) || (target.snapshotHash && target.snapshotHash !== m.rootDigest))
      reject('submission_mismatch')
    if (!m.files.length || m.files.length > 256) reject(exceeded)
    if (m.createdAt < createdAt - 60_000 || m.createdAt > now + 60_000) reject(corrupt)
    const folder = realpathSync.native(dirname(manifest))
    checkCopyLocation(folder, roots)
    const files = new Map<string, { version: string, binary: boolean }>()
    const ids = new Set([raw.identity])
    const copies = new Set<string>()
    let total = 0
    for (const f of m.files) {
      total += f.size
      if (f.size > fileLimit || total > 4 * fileLimit) reject(exceeded)
      const key = logicalPath(f.copyRelPath).toUpperCase()
      if (copies.has(key)) reject(corrupt)
      copies.add(key)
      const file = read(join(folder, f.copyRelPath), fileLimit, true)
      if (ids.has(file.identity) || file.bytes.length !== f.size || hash(file.bytes) !== f.sha256) reject(corrupt)
      ids.add(file.identity)
      files.set(logicalPath(f.path), { version: f.sha256, binary: !isUtf8(file.bytes) || file.bytes.includes(0) })
    }
    if (snapshotHash(m.files) !== m.rootDigest) reject(corrupt)
    return { resultId, snapshotHash: m.rootDigest, files }
  } catch (e) {
    if (e instanceof ManagedError) throw e
    reject((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'submission_copy_expired_or_missing' : corrupt)
  }
}
export type Submission = ReturnType<typeof loadAndVerifySubmissionCopy>
