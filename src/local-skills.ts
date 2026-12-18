// Local owner only. Editable skills live in <home>/skills/<name>/SKILL.md,
// independent of the immutable reviewed snapshots in <home>/library.
// Copies come only from a verified format-2 library item, through the same
// reviewed-file rules as an install. Nothing here writes into an original
// source folder, deletes a user folder, or overwrites an existing folder:
// a reviewed replacement first moves the old folder into a private trash.
import { randomUUID } from 'node:crypto'
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync,
} from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { homePath } from './home.ts'
import { readManifest, validateFormat, type Manifest } from './worker/catalog-binding.ts'
import { parts } from './worker/paths.ts'
import { hash } from './worker/protocol.ts'
import { listSkillFolders, prepareSkills, reviewSkills, type SkillBundle } from './worker/skill-runtime.ts'

type Snapshot = NonNullable<SkillBundle['skills'][number]['snapshot']>
type Result = { status: string, [key: string]: unknown }

class Status extends Error {
  readonly status: string
  constructor(status: string) { super(status); this.status = status }
}
function stop(status: string): never { throw new Status(status) }

const uuid = z.uuid()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const name = z.string().min(1).max(255)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const localPath = z.string().min(4).max(1024).refine(path => {
  if (!/^[a-z]:[\\/]/i.test(path) || !path.isWellFormed()) return false
  try {
    const rest = resolve(path).slice(3).replace(/[\\/]$/, '')
    return !!rest && parts(rest).length > 0
  } catch { return false }
})
const libraryItem = z.object({
  kind: z.enum(['skills', 'mcp']), created: z.int().positive(), digest, count: z.int().positive(),
})
const snapshot = z.strictObject({
  sha256: digest, mcp: z.array(z.string()),
  files: z.array(z.strictObject({ path: z.string(), version: digest, size: z.int().nonnegative() })),
})
const provenance = z.strictObject({
  version: z.literal(1), folder: z.string(), name, libraryId: uuid, digest, originalName: name,
  origin: localPath.optional(), snapshot, published: z.int().positive(),
})
type Provenance = z.infer<typeof provenance>
const progress = z.strictObject({ version: z.literal(1), processed: z.array(uuid) })
const disabledDoc = z.strictObject({ version: z.literal(1), disabled: z.array(name).max(4096) })

// Fixed layout below the owner home. None of these paths come from the caller.
const skillsRoot = () => join(homePath(), 'skills')
const libraryRoot = () => join(homePath(), 'library')
const stateRoot = () => join(homePath(), 'skill-state')
const recordsRoot = () => join(stateRoot(), 'provenance')
const trashRoot = () => join(stateRoot(), 'trash')
const stagingRoot = () => join(stateRoot(), 'staging')
const progressFile = () => join(stateRoot(), 'published.json')
const disabledFile = () => join(stateRoot(), 'disabled.json')
const reviewMarker = 'local-review'

// ---------------------------------------------------------------------------
// Path checks

// Every ancestor must be an ordinary directory, never a junction or link.
function realChain(path: string) {
  for (let p = resolve(path); ; p = dirname(p)) {
    const stat = lstatSync(p, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) stop('unavailable')
    if (dirname(p) === p) return
  }
}

function ensureDir(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) mkdirSync(path, { recursive: true })
  realChain(path)
}

// A local skill name is one ordinary path component, matched case-exactly.
function validName(value: string) {
  if (value.startsWith('.') || /~\d/.test(value) || /[\s\p{Cf}]/u.test(value) || !value.isWellFormed()) return false
  try { return parts(value).length === 1 } catch { return false }
}

function entryName(root: string, wanted: string) {
  return readdirSync(root).find(n => n.toLowerCase() === wanted.toLowerCase())
}

// ---------------------------------------------------------------------------
// Revisions and snapshots

const folderId = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(':')

// A cheap metadata digest of the whole folder, without following links.
// Any edit, rename, addition or removal inside the folder changes it.
function treeRevision(path: string) {
  const top = lstatSync(path, { bigint: true })
  const rows: string[][] = [[folderId(top), top.isSymbolicLink() ? 'l' : top.isDirectory() ? 'd' : 'o']]
  let count = 0
  let complete = true
  function visit(relative: string, depth: number) {
    const dir = join(path, relative)
    let names: string[]
    try { names = readdirSync(dir).sort() } catch { rows.push([relative, 'unreadable']); return }
    for (const entry of names) {
      if (++count > 8192 || depth > 32) { complete = false; return }
      const rel = relative ? relative + '/' + entry : entry
      const stat = lstatSync(join(path, rel), { bigint: true, throwIfNoEntry: false })
      if (!stat) { rows.push([rel, 'gone']); continue }
      const type = stat.isSymbolicLink() ? 'l' : stat.isDirectory() ? 'd' : stat.isFile() ? 'f' : 'o'
      rows.push([rel, type, String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs),
        String(stat.nlink)])
      if (type === 'd') visit(rel, depth + 1)
    }
  }
  if (top.isDirectory()) {
    rows[0]!.push(String(top.mtimeNs), String(top.ctimeNs))
    visit('', 0)
  }
  return { revision: hash(JSON.stringify(rows)), complete, id: folderId(top) }
}

// Read a skill through the reviewed-file rules, the same as a wizard import.
async function inspect(root: string, skill: string, links?: ReadonlyMap<string, string>) {
  const bundle = await prepareSkills({ root, namespace: 'local', skills: [skill] }, links)
  reviewSkills(bundle, true, undefined, links)
  const item = bundle.skills[0]!
  return { description: bundle.entries[0]!.description, snapshot: item.snapshot! }
}

const snapshotKey = (s: Snapshot) => JSON.stringify([s.sha256, s.files, s.mcp])

function fileMap(s: Snapshot) {
  const map = new Map<string, string>([['SKILL.md', s.sha256]])
  for (const f of s.files) map.set(f.path, f.version)
  if (s.mcp.length) map.set('agents/openai.yaml', hash(JSON.stringify(s.mcp)))
  return map
}

// Content checks are the slow part of a listing. Reuse them while the
// folder's metadata revision is unchanged.
const inspected = new Map<string, { description: string, snapshot?: Snapshot }>()

// ---------------------------------------------------------------------------
// Provenance, kept outside the editable folder and keyed by folder identity,
// so a rename in Explorer keeps it and a new folder with an old name does not.

const recordFile = (id: string) => join(recordsRoot(), hash(id) + '.json')

function readRecord(id: string): Provenance | undefined {
  const file = recordFile(id)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > 1024 * 1024) return undefined
  try {
    const record = provenance.parse(JSON.parse(readFileSync(file, 'utf8')))
    return record.folder === id ? record : undefined
  } catch { return undefined }
}

function writeJson(file: string, value: unknown, mode?: number) {
  ensureDir(dirname(file))
  const temp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', ...(mode !== undefined && { mode }) })
  try {
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temp, file); return } catch (e) {
        // A concurrent reader can briefly hold the target open on Windows.
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
      }
    }
  } catch (e) { rmSync(temp, { force: true }); throw e }
}

function readProgress(): Set<string> {
  const stat = lstatSync(progressFile(), { throwIfNoEntry: false })
  if (!stat) return new Set()
  if (!stat.isFile()) stop('unavailable')
  return new Set(progress.parse(JSON.parse(readFileSync(progressFile(), 'utf8'))).processed)
}

// ---------------------------------------------------------------------------
// On/off state. Every installed skill is on unless its exact folder name is
// listed here. A damaged or unexpected file is an error, never "all on".

const maxDisabledBytes = 1024 * 1024

function readDisabled(): Set<string> {
  const state = stateRoot()
  const stateStat = lstatSync(state, { throwIfNoEntry: false })
  if (!stateStat) return new Set()
  realChain(state)
  const file = disabledFile()
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return new Set()
  if (!stat.isFile() || stat.size > maxDisabledBytes) stop('damaged')
  try {
    return new Set(disabledDoc.parse(JSON.parse(readFileSync(file, 'utf8'))).disabled)
  } catch { return stop('damaged') }
}

function writeDisabled(names: Set<string>) {
  const disabled = [...names].sort()
  if (disabled.length > 4096) stop('limit')
  writeJson(disabledFile(), { version: 1, disabled }, 0o600)
}

// The revision every caller sees binds the folder's metadata revision to its
// on/off state, so a toggle invalidates an earlier remove, compare or replace.
const bound = (tree: string, enabled: boolean) => hash(JSON.stringify([tree, enabled]))

function current(path: string, skill: string, disabled = readDisabled()) {
  const tree = treeRevision(path)
  const enabled = !disabled.has(skill)
  return { tree, enabled, revision: bound(tree.revision, enabled) }
}

function markProcessed(ids: string[]) {
  const done = readProgress()
  const before = done.size
  for (const id of ids) done.add(id)
  if (done.size !== before) writeJson(progressFile(), { version: 1, processed: [...done].sort() })
}

// ---------------------------------------------------------------------------
// Serialization: one operation at a time in this process, and a lock folder
// shared with other manager processes. Listing takes no lock.

let queue: Promise<unknown> = Promise.resolve()
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    ensureDir(stateRoot())
    const lock = join(stateRoot(), 'lock')
    for (let tries = 0; ; tries++) {
      try { mkdirSync(lock); break } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
        if (age > 10 * 60_000) { try { rmdirSync(lock) } catch {} continue }
        if (tries > 200) stop('busy')
        await pause(50)
      }
    }
    try { return await action() } finally { try { rmdirSync(lock) } catch {} }
  })
  queue = run.catch(() => {})
  return run
}

function outcome(error: unknown): Result {
  if (error instanceof Status) return { status: error.status }
  if (error instanceof z.ZodError) return { status: 'invalid' }
  const code = (error as { code?: unknown })?.code
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return { status: 'busy' }
  if (code === 'changed') return { status: 'stale' }
  return { status: 'unavailable' }
}

// ---------------------------------------------------------------------------
// Library items

function libraryManifest(id: string, wanted?: string) {
  const dir = join(libraryRoot(), id)
  realChain(libraryRoot())
  const dirStat = lstatSync(dir, { throwIfNoEntry: false })
  const info = join(dir, 'item.json')
  const infoStat = lstatSync(info, { throwIfNoEntry: false })
  if (!dirStat?.isDirectory() || !infoStat?.isFile()) stop('not-found')
  let item
  try { item = libraryItem.parse(JSON.parse(readFileSync(info, 'utf8'))) } catch { return stop('not-found') }
  if (item.kind !== 'skills') stop('invalid')
  if (wanted !== undefined && item.digest !== wanted) stop('stale')
  let manifest: Manifest
  try {
    manifest = readManifest(join(dir, 'manifest.json'), item.digest)
    validateFormat(manifest)
  } catch { return stop('library-changed') }
  const bundle = manifest.bundles[0]
  const root = join(dir, 'skills')
  // Accept only the item's own copy. Never follow a manifest to another folder.
  if (manifest.format !== 2 || manifest.bundles.length !== 1 || !bundle ||
      resolve(bundle.root).toLowerCase() !== root.toLowerCase()) stop('library-changed')
  return { item, bundle, root, namespace: bundle.entries[0]!.namespace }
}

// ---------------------------------------------------------------------------
// Publish

const publishInput = z.strictObject({
  id: uuid, digest, origin: localPath.optional(), replace: z.record(name, revision).optional(),
})
type PublishInput = z.infer<typeof publishInput>

async function publish(input: PublishInput): Promise<Result> {
  const { bundle, root, namespace } = libraryManifest(input.id, input.digest)
  const names = bundle.skills.map(s => s.name)
  if (!names.length || names.some(n => !validName(n))) stop('library-changed')
  const replace = input.replace ?? {}
  if (Object.keys(replace).some(n => !names.includes(n))) stop('invalid')

  const skills = skillsRoot()
  ensureDir(skills)
  const added: string[] = [], skipped: string[] = []
  const plan: { name: string, existing?: string, revision?: string }[] = []
  for (const skill of names) {
    const existing = entryName(skills, skill)
    if (existing === undefined) { plan.push({ name: skill }); continue }
    const wanted = replace[skill]
    if (wanted === undefined || existing !== skill) { skipped.push(skill); continue }
    if (current(join(skills, existing), existing).revision !== wanted) stop('stale')
    plan.push({ name: skill, existing, revision: wanted })
  }
  if (!plan.length) {
    // A fully skipped import is also final. Removing the item that won
    // the name conflict must not resurrect this older library snapshot.
    markProcessed([input.id])
    return { status: 'ok', added, skipped }
  }

  const staging = join(stagingRoot(), randomUUID())
  ensureDir(stagingRoot())
  mkdirSync(staging)
  try {
    const wanted = plan.map(p => p.name)
    const pinned = new Map(bundle.skills.map(s => [s.name, s.snapshot!]))
    // Reopen the library copy through the reviewed-file checks and copy only
    // the bytes whose hashes the manifest pins.
    let fresh: SkillBundle
    try {
      fresh = await prepareSkills({ root, namespace, skills: wanted })
      reviewSkills(fresh, true, (skill, relative, data) => {
        const path = join(staging, skill, relative)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, data, { flag: 'wx' })
      })
    } catch { return stop('library-changed') }
    for (const s of fresh.skills) {
      if (snapshotKey(s.snapshot!) !== snapshotKey(pinned.get(s.name)!)) stop('library-changed')
    }
    // Verify the staged copy again before it becomes visible.
    const copy = await prepareSkills({ root: staging, namespace, skills: wanted })
    reviewSkills(copy, true)
    for (const s of copy.skills) {
      if (snapshotKey(s.snapshot!) !== snapshotKey(pinned.get(s.name)!)) stop('library-changed')
    }

    for (const step of plan) {
      const target = join(skills, step.name)
      let undo: (() => void) | undefined
      if (step.existing !== undefined) {
        // Recheck immediately before moving the reviewed folder away.
        // The on/off choice is kept by name, so the replacement inherits it.
        if (entryName(skills, step.name) !== step.existing ||
            current(target, step.name).revision !== step.revision) { skipped.push(step.name); continue }
        const old = lstatSync(target, { bigint: true })
        undo = toTrash(target, step.name, folderId(old))
      } else if (entryName(skills, step.name) !== undefined) { skipped.push(step.name); continue }
      try { renameSync(join(staging, step.name), target) } catch {
        // If the final move fails, keep the previous item visible. Do not
        // replace a different folder created concurrently in Explorer.
        if (undo && entryName(skills,step.name) === undefined) undo()
        skipped.push(step.name)
        continue
      }
      const id = folderId(lstatSync(target, { bigint: true }))
      const record: Provenance = {
        version: 1, folder: id, name: step.name, libraryId: input.id, digest: input.digest,
        originalName: step.name, ...(input.origin && { origin: resolve(input.origin) }),
        snapshot: pinned.get(step.name)!, published: Date.now(),
      }
      writeJson(recordFile(id), record)
      added.push(step.name)
    }
  } finally { rmSync(staging, { recursive: true, force: true, maxRetries: 3 }) }
  markProcessed([input.id])
  return { status: 'ok', added, skipped }
}

// Move a folder (or a link entry itself) into a private trash. Never delete it.
function toTrash(path: string, label: string, id?: string) {
  ensureDir(trashRoot())
  const bin = join(trashRoot(), new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID())
  mkdirSync(bin)
  renameSync(path, join(bin, label))
  const record = id === undefined ? undefined : recordFile(id)
  const backup = join(bin,'provenance.json')
  let moved = false
  if (record && lstatSync(record, { throwIfNoEntry: false })?.isFile()) {
    try { renameSync(record, backup); moved = true } catch {}
  }
  return () => {
    renameSync(join(bin,label),path)
    if (moved && record) renameSync(backup,record)
    rmdirSync(bin)
  }
}

// ---------------------------------------------------------------------------
// List, path, remove, compare

async function list(): Promise<Result> {
  const root = skillsRoot()
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (!stat) return { status: 'ok', root, items: [] }
  realChain(root)
  const disabled = readDisabled()
  const items = []
  const names = readdirSync(root).filter(n => !n.startsWith('.')).sort()
  for (const entry of names.slice(0, 4096)) {
    const path = join(root, entry)
    const entryStat = lstatSync(path, { throwIfNoEntry: false })
    if (!entryStat || !(entryStat.isDirectory() || entryStat.isSymbolicLink())) continue
    let tree
    try { tree = treeRevision(path) } catch { continue }
    const enabled = !disabled.has(entry)
    const record = entryStat.isDirectory() ? readRecord(tree.id) : undefined
    let checked = inspected.get(tree.revision)
    if (!checked) {
      checked = { description: '' }
      if (entryStat.isDirectory() && validName(entry) && tree.complete) {
        try { checked = await inspect(root, entry) } catch {}
      }
      // Never cache a result if the folder changed while it was read.
      try { if (treeRevision(path).revision === tree.revision) inspected.set(tree.revision, checked) } catch {}
    }
    if (inspected.size > 4096) inspected.clear()
    items.push({
      name: entry, description: checked.description, revision: bound(tree.revision, enabled), enabled,
      ...(record?.origin && { origin: record.origin }), ...(record && { libraryId: record.libraryId }),
      changed: !!(record && checked.snapshot && snapshotKey(checked.snapshot) !== snapshotKey(record.snapshot)),
      valid: !!checked.snapshot,
    })
  }
  return { status: 'ok', root, items }
}

const named = z.strictObject({ name })
const target = z.strictObject({ name, revision })

function locate(skill: string, allowLink = false) {
  if (skill.startsWith('.') || !skill.isWellFormed()) stop('not-found')
  try { if (parts(skill).length !== 1) stop('not-found') } catch { stop('not-found') }
  const root = skillsRoot()
  if (!lstatSync(root, { throwIfNoEntry: false })) stop('not-found')
  realChain(root)
  if (entryName(root, skill) !== skill) stop('not-found')
  const path = join(root, skill)
  const stat = lstatSync(path)
  if (!(stat.isDirectory() || (allowLink && stat.isSymbolicLink()))) stop(stat.isSymbolicLink() ? 'invalid' : 'not-found')
  return path
}

async function path(input: z.infer<typeof named>): Promise<Result> {
  return { status: 'ok', path: locate(input.name) }
}

async function remove(input: z.infer<typeof target>): Promise<Result> {
  const path = locate(input.name, true)
  const disabled = readDisabled()
  const { tree, revision } = current(path, input.name, disabled)
  if (revision !== input.revision) stop('stale')
  const isDir = lstatSync(path).isDirectory()
  toTrash(path, input.name, isDir ? tree.id : undefined)
  // A later skill with the same name starts on again. If this cleanup fails
  // the name merely stays off, which is the safe side.
  if (disabled.delete(input.name)) { try { writeDisabled(disabled) } catch {} }
  return { status: 'ok' }
}

const toggleInput = z.strictObject({ name, revision, enabled: z.boolean() })

async function toggle(input: z.infer<typeof toggleInput>): Promise<Result> {
  const path = locate(input.name)
  const disabled = readDisabled()
  if (current(path, input.name, disabled).revision !== input.revision) stop('stale')
  const before = disabled.size
  if (input.enabled) disabled.delete(input.name)
  else disabled.add(input.name)
  if (disabled.size !== before) writeDisabled(disabled)
  return { status: 'ok' }
}

async function compare(input: z.infer<typeof target>): Promise<Result> {
  const path = locate(input.name)
  const root = skillsRoot()
  const before = current(path, input.name)
  if (before.revision !== input.revision) stop('stale')
  const record = readRecord(before.tree.id)
  if (!record) stop('no-origin')
  let local: Snapshot
  try { local = (await inspect(root, input.name)).snapshot } catch { return stop('invalid-skill') }
  let original: Snapshot, against: 'origin' | 'installed'
  if (record!.origin) {
    // Read the original only on an explicit compare, through the same
    // top-level link resolution and reviewed-file limits as the wizard.
    try {
      const links = new Map<string, string>()
      const found = listSkillFolders(record!.origin, links)
      if (!found.includes(record!.originalName)) return stop('origin-missing')
      const use = links.has(record!.originalName) ? links : undefined
      original = (await inspect(resolve(record!.origin), record!.originalName, use)).snapshot
    } catch (e) {
      if (e instanceof Status) throw e
      return stop('origin-unavailable')
    }
    against = 'origin'
  } else {
    original = record!.snapshot
    against = 'installed'
  }
  if (current(path, input.name).revision !== input.revision) stop('stale')
  const now = fileMap(local), then = fileMap(original)
  const added = [...now.keys()].filter(k => !then.has(k)).sort()
  const removed = [...then.keys()].filter(k => !now.has(k)).sort()
  const changed = [...now.keys()].filter(k => then.has(k) && then.get(k) !== now.get(k)).sort()
  return { status: 'ok', same: !added.length && !removed.length && !changed.length, added, changed, removed, against }
}

// Publish each existing library skill item once, most recent first, so the
// newest copy wins a name. Items reviewed for an already-local skill carry a
// marker and are never published here. Incomplete items are retried later.
async function migrate(): Promise<Result> {
  const library = libraryRoot()
  const added: string[] = [], skipped: string[] = [], failed: string[] = []
  if (!lstatSync(library, { throwIfNoEntry: false })?.isDirectory()) return { status: 'ok', added, skipped, failed }
  realChain(library)
  const done = readProgress()
  const pending: { id: string, created: number, digest: string }[] = []
  const marked: string[] = []
  for (const id of readdirSync(library)) {
    if (!uuid.safeParse(id).success || done.has(id)) continue
    const dir = join(library, id)
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
    if (lstatSync(join(dir, reviewMarker), { throwIfNoEntry: false })) { marked.push(id); continue }
    const info = join(dir, 'item.json')
    if (!lstatSync(info, { throwIfNoEntry: false })?.isFile()) continue
    try {
      const item = libraryItem.parse(JSON.parse(readFileSync(info, 'utf8')))
      // The marker is written before item.json. Check again after reading it.
      if (lstatSync(join(dir, reviewMarker), { throwIfNoEntry: false })) { marked.push(id); continue }
      if (item.kind === 'skills') pending.push({ id, created: item.created, digest: item.digest })
      else marked.push(id)
    } catch { failed.push(id) }
  }
  if (marked.length) markProcessed(marked)
  for (const item of pending.sort((a, b) => b.created - a.created)) {
    try {
      const result = await publish({ id: item.id, digest: item.digest })
      if (result.status !== 'ok') { failed.push(item.id); continue }
      added.push(...(result.added as string[]))
      skipped.push(...(result.skipped as string[]))
    } catch { failed.push(item.id) }
  }
  return { status: 'ok', added, skipped, failed }
}

// ---------------------------------------------------------------------------
// Entry points

export async function publishSkills(input: { id: string, digest: string, origin?: string,
                                             replace?: Record<string, string> }): Promise<Result> {
  try {
    const parsed = publishInput.parse(input)
    return await exclusive(() => publish(parsed))
  } catch (error) { return outcome(error) }
}

export async function localSkills(step: string, input: unknown = {}): Promise<Result> {
  try {
    switch (step) {
      case 'list': z.strictObject({}).parse(input ?? {}); return await list()
      case 'path': return await path(named.parse(input))
      case 'remove': { const args = target.parse(input); return await exclusive(() => remove(args)) }
      case 'toggle': { const args = toggleInput.parse(input); return await exclusive(() => toggle(args)) }
      case 'compare': return await compare(target.parse(input))
      case 'migrate': {
        z.strictObject({}).parse(input ?? {})
        // A fresh home has no library. Create nothing in that case.
        if (!lstatSync(libraryRoot(), { throwIfNoEntry: false })) return { status: 'ok', added: [], skipped: [], failed: [] }
        return await exclusive(migrate)
      }
      default: return { status: 'invalid' }
    }
  } catch (error) { return outcome(error) }
}

// Names of installed skills the owner turned off, read from the current home.
// Throws when the stored state is damaged or reached through a link; callers
// must then treat skills as unavailable, never as on.
export function disabledSkills(): Set<string> {
  return readDisabled()
}

// A cheap fingerprint source for the worker policy catalog. Lists ordinary
// skill directories with the same bound revision as a listing, disabled ones
// included, so edits and toggles both change it. Reads metadata only; never
// writes, never follows links, never opens SKILL.md. Throws on an unsafe root
// or damaged on/off state.
export function skillRevisions(): { name: string, revision: string, enabled: boolean }[] {
  const root = skillsRoot()
  if (!lstatSync(root, { throwIfNoEntry: false })) return []
  realChain(root)
  const disabled = readDisabled()
  const result = []
  const names = readdirSync(root).filter(n => !n.startsWith('.') && validName(n)).sort()
  for (const entry of names.slice(0, 4096)) {
    const path = join(root, entry)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue
    let tree
    try { tree = treeRevision(path) } catch { continue }
    // A tree too large to fingerprint completely can never be a valid skill.
    if (!tree.complete) continue
    const enabled = !disabled.has(entry)
    result.push({ name: entry, revision: bound(tree.revision, enabled), enabled })
  }
  return result
}

// Test hook only: forget cached listing checks.
export function resetLocalSkillCache() { inspected.clear() }
