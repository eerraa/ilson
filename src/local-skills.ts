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
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { homePath, replaceHomeFile } from './home.ts'
import { readManifest, validateFormat, type Manifest } from './worker/catalog-binding.ts'
import { parts } from './worker/paths.ts'
import { hash } from './worker/protocol.ts'
import { listSkillFolders, prepareSkills, reviewSkills, skillEntryId, validSkillName, type SkillBundle } from './worker/skill-runtime.ts'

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
const disabledDoc = z.strictObject({ version: z.literal(1), disabled: z.array(name).max(4096) })

// Fixed layout below the owner home. None of these paths come from the caller.
const skillsRoot = () => join(homePath(), 'skills')
const libraryRoot = () => join(homePath(), 'library')
const stateRoot = () => join(homePath(), 'skill-state')
const recordsRoot = () => join(stateRoot(), 'provenance')
const trashRoot = () => join(stateRoot(), 'trash')
const stagingRoot = () => join(stateRoot(), 'staging')
const disabledFile = () => join(stateRoot(), 'disabled.json')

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

function entryName(root: string, wanted: string) {
  return readdirSync(root).find(n => n.toLowerCase() === wanted.toLowerCase())
}

// What can be a skill, by name. Files beside the skills must not use up the limit.
function entryNames(root: string) {
  return readdirSync(root, { withFileTypes: true }).filter(e => !e.isFile() && !e.name.startsWith('.'))
    .map(e => e.name).sort().slice(0, 4096)
}

// ---------------------------------------------------------------------------
// Revisions and snapshots

// A cheap metadata digest of the whole folder, without following links.
// Any edit, rename, addition or removal inside the folder changes it.
function treeRevision(path: string) {
  const top = lstatSync(path, { bigint: true })
  const rows: string[][] = [[skillEntryId(top), top.isSymbolicLink() ? 'l' : top.isDirectory() ? 'd' : 'o']]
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
  return { revision: hash(JSON.stringify(rows)), complete, id: skillEntryId(top) }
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

async function inspectOnce(root: string, skill: string, path: string, tree: ReturnType<typeof treeRevision>, folder = true,
                           links?: ReadonlyMap<string, string>) {
  let checked = inspected.get(tree.revision)
  if (checked) return checked
  checked = { description: '' }
  if (folder && validSkillName(skill) && tree.complete) {
    try { checked = await inspect(root, skill, links) } catch (error) {
      // Another program can hold a file open, or a drive be away. When that ends, nothing in the folder has changed.
      if ((error as { code?: unknown }).code === 'refused_path') return checked
    }
  }
  if (inspected.size > 4096) inspected.clear()
  // Never cache a result if the folder changed while it was read.
  try { if (treeRevision(path).revision === tree.revision) inspected.set(tree.revision, checked) } catch {}
  return checked
}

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
  try { replaceHomeFile(temp, file) }
  catch (e) { rmSync(temp, { force: true }); throw e }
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
  if (!names.length || names.some(n => !validSkillName(n))) stop('library-changed')
  const replace = input.replace ?? {}
  if (Object.keys(replace).some(n => !names.includes(n))) stop('invalid')

  const skills = skillsRoot()
  ensureDir(skills)
  const added: string[] = [], skipped: string[] = []
  const plan: { name: string, existing?: string, revision?: string }[] = []
  for (const skill of names) {
    const existing = entryName(skills, skill), wanted = replace[skill]
    if (existing === undefined) {
      // Removed after the owner reviewed its replacement.
      if (wanted !== undefined) stop('stale')
      plan.push({ name: skill })
      continue
    }
    if (wanted === undefined || existing !== skill) { skipped.push(skill); continue }
    if (current(join(skills, existing), existing).revision !== wanted) stop('stale')
    plan.push({ name: skill, existing, revision: wanted })
  }
  if (!plan.length) return { status: 'ok', added, skipped }

  const staging = join(stagingRoot(), randomUUID())
  const records = new Map<string, string>()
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

    // A folder keeps its identity when it moves. Write every record before the first move: without its record a copy
    // cannot be updated again, so if one cannot be written, all copies in use stay.
    for (const { name } of plan) {
      const id = skillEntryId(lstatSync(join(staging, name), { bigint: true }))
      const record: Provenance = {
        version: 1, folder: id, name, libraryId: input.id, digest: input.digest,
        originalName: name, ...(input.origin && { origin: resolve(input.origin) }),
        snapshot: pinned.get(name)!, published: Date.now(),
      }
      records.set(name, recordFile(id))
      writeJson(recordFile(id), record)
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
        try { undo = toTrash(target, step.name, skillEntryId(old)) } catch (error) {
          // The answer has to name the copies that are already replaced.
          if (!added.length) throw error
          skipped.push(step.name)
          continue
        }
      } else if (entryName(skills, step.name) !== undefined) { skipped.push(step.name); continue }
      try { renameSync(join(staging, step.name), target) } catch {
        // If the final move fails, keep the previous item visible. Do not
        // replace a different folder created concurrently in Explorer.
        if (undo && entryName(skills,step.name) === undefined) undo()
        skipped.push(step.name)
        continue
      }
      added.push(step.name)
    }
  } finally {
    for (const [name, file] of records) if (!added.includes(name)) try { rmSync(file, { force: true }) } catch { /* It belongs to no folder. */ }
    rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
  }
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
// List, path, remove, compare with the original

async function list(): Promise<Result> {
  const root = skillsRoot()
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (!stat) return { status: 'ok', root, items: [] }
  realChain(root)
  const disabled = readDisabled()
  const items = []
  for (const entry of entryNames(root)) {
    const path = join(root, entry)
    const entryStat = lstatSync(path, { throwIfNoEntry: false })
    if (!entryStat || !(entryStat.isDirectory() || entryStat.isSymbolicLink())) continue
    let tree
    try { tree = treeRevision(path) } catch { continue }
    const enabled = !disabled.has(entry)
    const record = entryStat.isDirectory() ? readRecord(tree.id) : undefined
    const checked = await inspectOnce(root, entry, path, tree, entryStat.isDirectory())
    items.push({
      name: entry, description: checked.description, revision: bound(tree.revision, enabled), enabled,
      ...(record?.origin && { origin: record.origin }), ...(record && { libraryId: record.libraryId }),
      changed: !!(record && checked.snapshot && snapshotKey(checked.snapshot) !== snapshotKey(record.snapshot)),
      valid: !!checked.snapshot, ...(entryStat.isSymbolicLink() && { link: true }),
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
  const against = record!.origin ? 'origin' : 'installed'
  const original = record!.origin ? await readOrigin(record!.origin, record!.originalName) : record!.snapshot
  if (current(path, input.name).revision !== input.revision) stop('stale')
  return { status: 'ok', ...difference(local, original), against }
}

// The original as it is now, through the same top-level link resolution and
// reviewed-file limits as the wizard. Nothing in it is written or run.
// folders: the source folders already listed in this pass.
async function readOrigin(origin: string, skill: string, folders = new Map<string, Map<string, string> | Status>()): Promise<Snapshot> {
  let links = folders.get(origin)
  if (!links) {
    try {
      const found = new Map<string, string>()
      // Every name gets its folder: a link its target, an ordinary one itself.
      const names = listSkillFolders(origin, found)
      links = new Map(names.map(n => [n, found.get(n) ?? '']))
    } catch { links = new Status('origin-unavailable') }
    folders.set(origin, links)
  }
  if (links instanceof Status) throw links
  const linked = links.get(skill)
  if (linked === undefined) stop('origin-missing')
  const root = resolve(origin), path = linked || join(root, skill)
  const use = linked ? new Map([[skill, linked]]) : undefined
  try {
    const tree = treeRevision(path)
    // Too many files around the shared ones to notice a change cheaply: read it each time.
    if (!tree.complete) return (await inspect(root, skill, use)).snapshot
    const checked = await inspectOnce(root, skill, path, tree, true, use)
    if (checked.snapshot) return checked.snapshot
  } catch {}
  return stop('origin-unavailable')
}

// Seen from the copy on this PC: added is what only the copy has.
function difference(copy: Snapshot, original: Snapshot) {
  const now = fileMap(copy), then = fileMap(original)
  const added = [...now.keys()].filter(k => !then.has(k)).sort()
  const removed = [...then.keys()].filter(k => !now.has(k)).sort()
  const changed = [...now.keys()].filter(k => then.has(k) && then.get(k) !== now.get(k)).sort()
  return { same: !added.length && !removed.length && !changed.length, added, changed, removed }
}

// Each copy that has a recorded original, against that original as it is now.
// newer: the original changed since the import, and this copy does not have
// it. Kept out of the listing, so a slow or missing drive never holds it up.
async function origins(): Promise<Result> {
  const root = skillsRoot()
  if (!lstatSync(root, { throwIfNoEntry: false })) return { status: 'ok', items: [] }
  realChain(root)
  const disabled = readDisabled()
  const folders = new Map<string, Map<string, string> | Status>()
  const items = []
  for (const entry of entryNames(root)) {
    const path = join(root, entry)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue
    let tree
    try { tree = treeRevision(path) } catch { continue }
    const record = readRecord(tree.id)
    if (!record?.origin) continue
    const copy = (await inspectOnce(root, entry, path, tree)).snapshot
    if (!copy) continue
    const item = { name: entry, revision: bound(tree.revision, !disabled.has(entry)) }
    try {
      const original = await readOrigin(record.origin, record.originalName, folders)
      const diff = difference(copy, original)
      items.push({ ...item, state: 'read', ...diff, newer: !diff.same && !difference(record.snapshot, original).same })
    } catch (e) {
      items.push({ ...item, state: e instanceof Status && e.status === 'origin-missing' ? 'missing' : 'unavailable' })
    }
  }
  return { status: 'ok', items }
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
      case 'origins': z.strictObject({}).parse(input ?? {}); return await origins()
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
  for (const entry of entryNames(root).filter(validSkillName)) {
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
