import { closeSync, fstatSync, lstatSync, opendirSync, readlinkSync, readSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import { z } from 'zod'
import type { CatalogEntry, SkillSource } from './catalog-types.ts'
import { checkedOpen, parts } from './paths.ts'
import { prefix } from './files.ts'
import { fail, hash, size } from './protocol.ts'

const main = 'SKILL.md'
const sections = ['references', 'scripts', 'assets']
const pageBytes = 24 * 1024
const headerBytes = 16 * 1024
const summary = 'Read approved skill instructions and resources as data. No scripts are executed.'
const version = z.string().regex(/^[a-f0-9]{64}$/)
const input = z.strictObject({
  path: z.string().min(1).max(1024).optional().describe('SKILL.md by default, or an exact path listed by the skill.'),
  list: z.boolean().optional().describe('List resources only. Continue nextListCursor with list:true.'),
  cursor: z.string().max(90).optional().describe('Pass nextCursor with the same path or list option until null.'),
  version: version.optional().describe('Require this version of the selected file or list.'),
})
const files = z.array(z.strictObject({ path: z.string(), version, size: z.int().nonnegative() }))
const nextCursor = z.string().nullable()
const output = z.union([
  z.strictObject({ path: z.string(), text: z.string(), version, nextCursor, files: files.optional(),
    nextListCursor: nextCursor.optional(), mcp: z.array(z.string()).optional() }),
  z.strictObject({ files, version, nextCursor }),
])
const inputSchema = z.toJSONSchema(input, { io: 'input' })
const outputSchema = z.toJSONSchema(output)
type FileEntry = z.infer<typeof files>[number]
type Snapshot = { sha256: string, files: FileEntry[], mcp: string[] }
type Skill = { name: string, id: string, document: string, snapshot?: Snapshot }
export type SkillBundle = { entries: CatalogEntry[], root: string, rootId: string, skills: Skill[] }

function changed(): never {
  fail('changed', 'Skill changed. Refresh the catalog and restart the read.')
}

function denied(): never {
  fail('refused_path', 'Expected an approved skill file')
}

// Never surface fs exception text or absolute host paths to the caller.
function guard<T>(read: () => T): T {
  try { return read() } catch (error) {
    if (error instanceof Error) denied()
    throw error
  }
}

export const skillEntryId = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(':')
const revision = (stat: BigIntStats) => [skillEntryId(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
const fileVersion = (scope: string, path: string, stat: BigIntStats) => hash(scope + path + ':' + revision(stat))
function directory(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory()) denied()
  return skillEntryId(stat)
}

function rootId(root: string) {
  // Check ancestors from the local drive down, including any junction above the configured root.
  const chain = [root]
  for (let path = root; dirname(path) !== path; path = dirname(path)) chain.push(dirname(path))
  return hash(chain.reverse().map(directory).join('/'))
}

function checkedFile(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) denied()
  return stat
}

function checkedDocument(folder: string, skill: Skill) {
  if (directory(folder) !== skill.id) changed()
  const path = join(folder, main)
  const stat = checkedFile(path)
  if (revision(stat) !== skill.document) changed()
  return { path, stat }
}

function readBytes(path: string, stat: BigIntStats, offset: number, length: number) {
  const fd = checkedOpen(path, stat)
  try {
    const bytes = Buffer.alloc(length)
    if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length ||
        revision(fstatSync(fd, { bigint: true })) !== revision(stat)) changed()
    return bytes
  } finally { closeSync(fd) }
}

// Read a bounded UTF-8 prefix, dropping only a partial final scalar on a non-final page.
function chunk(path: string, stat: BigIntStats, offset: number, limit: number, digest?: string) {
  if (digest !== undefined) {
    const data = pinnedBytes(path, stat)
    if (hash(data) !== digest) changed()
    return decode(data.subarray(offset, offset + limit), offset, stat)
  }
  const length = Math.min(Number(stat.size) - offset, limit)
  return decode(readBytes(path, stat, offset, length), offset, stat)
}

function decode(bytes: Buffer, offset: number, stat: BigIntStats) {
  if (bytes.includes(0)) fail('not_text', 'Expected UTF-8 text without NUL')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes,
      { stream: offset + bytes.length < Number(stat.size) })
  } catch { fail('not_text', 'Expected UTF-8 text at a character boundary') }
}

// Verify and serve the same bytes, even when a page starts in the middle of a file.
function pinnedBytes(path: string, stat: BigIntStats) {
  if (stat.size > 16 * 1024 * 1024) fail('too_large', 'Skill file too large')
  return readBytes(path, stat, 0, Number(stat.size))
}

// Only extract a description scalar. Do not evaluate YAML tags, aliases or templates.
function describe(header: string) {
  const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?$/m.exec(header)
  if (front?.index !== 0) return undefined
  const field = /^description:[ \t]*(.*)((?:\r?\n[ \t]+[^\r\n]*)*)/m.exec(front[1]!)
  if (!field) return undefined
  const first = field[1]!.trim()
  const raw = (/^[>|][-+]?$/u.test(first) ? '' : first) + field[2]
  return raw.trim().replace(/^(['"])(.*)\1$/s, '$2').replace(/\s+/g, ' ').slice(0, 1024).toWellFormed()
}

function skillRoot(path: string) {
  if (!/^[a-z]:[\\/]/i.test(path) || !path.isWellFormed()) denied()
  parts(path.slice(3).replace(/[\\/]$/, ''))
  const root = resolve(path)
  if (root === parse(root).root) denied()
  return { root, identity: rootId(root) }
}

// Only the local import wizard may resolve one top-level link. The worker
// still reads ordinary, reviewed copies and never follows a link from a manifest.
function linkedFolder(path: string) {
  const target = readlinkSync(path)
  if (!/^[a-z]:[\\/]/i.test(target)) denied()
  return skillRoot(realpathSync.native(target)).root
}
function importFolder(root: string, name: string, links?: ReadonlyMap<string,string>) {
  const folder = join(root, name)
  const shown = links?.get(name)
  if (!shown) return folder
  if (linkedFolder(folder) !== shown) changed()
  return shown
}

// One ordinary folder name, in any language. Only spaces inside it, no other white space or invisible characters.
export function validSkillName(name: string) {
  if (name.startsWith('.') || /~\d/.test(name) || /[^\S ]|\p{Cf}/u.test(name) || !name.isWellFormed()) return false
  try { return parts(name).length === 1 } catch { return false }
}

// The operator selects a parent directory. Do not open documents to populate the list.
export function listSkillFolders(path: string, links?: Map<string,string>) {
  return guard(() => {
    const { root } = skillRoot(path)
    const names: string[] = []
    const dir = opendirSync(root)
    let scanned = 0
    try {
      for (let entry; (entry = dir.readSync());) {
        if (!validSkillName(entry.name)) continue
        const link = entry.isSymbolicLink()
        if (!(link && links) && !entry.isDirectory()) continue
        if (++scanned > 4096) fail('too_large', 'Too many folders')
        const path = join(root, entry.name)
        let folder = path
        if (link) {
          try { folder = linkedFolder(path) } catch { continue }
        }
        if (!lstatSync(folder).isDirectory()) continue
        const stat = lstatSync(join(folder, main), { throwIfNoEntry: false })
        if (stat?.isFile() && stat.nlink === 1) {
          names.push(entry.name)
          if (link) links?.set(entry.name, folder)
        }
      }
    } finally { dir.closeSync() }
    return names.sort()
  })
}

export async function prepareSkills(source: SkillSource, links?: ReadonlyMap<string,string>): Promise<SkillBundle> {
  return guard(() => {
    const { root, identity } = skillRoot(source.root)
    const entries: CatalogEntry[] = [], skills: Skill[] = []
    const seen = new Set<string>()
    for (const name of source.skills) {
      if (parts(name).length !== 1 || name.startsWith('.') || /~\d/.test(name) || !name.isWellFormed()) denied()
      if (seen.has(name.toLowerCase())) fail('invalid', 'Duplicate skill folder')
      seen.add(name.toLowerCase())
      const folder = importFolder(root, name, links)
      const folderId = directory(folder)
      const path = join(folder, main)
      const stat = checkedFile(path)
      const description = describe(chunk(path, stat, 0, headerBytes))
      skills.push({ name, id: folderId, document: revision(stat) })
      entries.push({ namespace: source.namespace, summary, name, description: description || 'Read ' + name + ' instructions.',
        inputSchema, outputSchema })
    }
    return { root, rootId: identity, entries, skills }
  })
}

// A filename policy cannot detect secrets embedded in otherwise ordinary documents.
function visible(name: string) {
  if (name.startsWith('.') || /~\d/.test(name) || !name.isWellFormed()) return false
  if (/^(?:node_modules|__pycache__|venv|id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(name)) return false
  if (/(?:^|[._ -])(?:secrets?|credentials?|tokens?|passwords?|passwd|private|keys?|auth|cookies?|env|api[_-]?key|privatekey|access[_-]?token|client[_-]?secret|service[_-]?account)(?:[._ -]|$)/i.test(name)) return false
  if (/\.(?:pem|pfx|p12|kdbx|jks|der|crt|keystore|sqlite3?|db|log|bak)$/i.test(name)) return false
  try { return parts(name).length === 1 } catch { return false }
}

function resources(folder: string, scope: string) {
  const result: FileEntry[] = []
  let count = 0
  function visit(relative: string, depth: number) {
    if (relative.length > 1024) return
    const path = join(folder, relative)
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) return
    if (depth && stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(Number.MAX_SAFE_INTEGER)) {
      result.push({ path: relative, version: fileVersion(scope, relative, stat), size: Number(stat.size) })
    } else if (stat.isDirectory()) {
      if (depth >= 32) fail('too_large', 'Skill tree exceeds 32 levels')
      const dir = opendirSync(path)
      try {
        for (let entry; (entry = dir.readSync());) {
          if (++count > 4096) fail('too_large', 'Skill tree exceeds 4096 entries')
          if (visible(entry.name)) visit(relative + '/' + entry.name, depth + 1)
        }
      } finally { dir.closeSync() }
    }
  }
  for (const section of sections) visit(section, 0)
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

// Optional static OpenAI skill dependencies. Return identifiers only, never URLs or command lines.
function mcpHints(folder: string) {
  const dir = join(folder, 'agents')
  const path = join(dir, 'openai.yaml')
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1n) return []
  let header
  try { header = chunk(path, stat, 0, headerBytes) } catch { return [] }
  const block = /^dependencies:[ \t]*\r?\n((?:[ \t]+[^\n]*\n?)+)/m.exec(header)?.[1]
  const names = new Set<string>()
  for (const item of block?.split(/^[ \t]*-[ \t]+/m).slice(1) ?? []) {
    if (!/^[ \t]*type:[ \t]*["']?mcp["']?[ \t]*\r?$/m.test(item)) continue
    const name = /^[ \t]*value:[ \t]*["']?([\w.-]{1,80})["']?[ \t]*\r?$/m.exec(item)?.[1]
    if (name) names.add(name)
    if (names.size === 16) break
  }
  return [...names]
}

// Never put a manifest (including its local paths) into a shared resource tree.
export function outsideSkillRoot(root: string, output: string) {
  return guard(() => {
    const source = directory(root)
    for (let path = dirname(resolve(output)); ; path = dirname(path)) {
      if (directory(path) === source) return false
      if (dirname(path) === path) return true
    }
  })
}

// A format-2 manifest stores the reviewed names and hashes, never file bodies.
export function reviewSkills(bundle: SkillBundle, freeze = false,
                             copy?: (name:string, path:string, data:Buffer) => void, links?: ReadonlyMap<string,string>) {
  return guard(() => {
    if (rootId(bundle.root) !== bundle.rootId) changed()
    let budget = 4 * 1024 * 1024
    let remaining = 64 * 1024 * 1024
    return bundle.skills.map(skill => {
      const folder = importFolder(bundle.root, skill.name, links)
      const { path, stat } = checkedDocument(folder, skill)
      if (stat.size > budget) fail('too_large', 'Skill preview too large')
      const text = chunk(path, stat, 0, budget)
      const files = resources(folder, bundle.rootId)
      const preview = { name: skill.name, text, mcp: mcpHints(folder),
        files: files.map(file => file.path), revision: hash(JSON.stringify(files)) }
      if (freeze) {
        const pinned = files.map(file => {
          remaining -= file.size
          if (remaining < 0) fail('too_large', 'Too many skill bytes')
          const path = join(folder, file.path)
          const stat = checkedFile(path)
          if (fileVersion(bundle.rootId, file.path, stat) !== file.version) changed()
          const data = pinnedBytes(path, stat)
          copy?.(skill.name, file.path, data)
          return { ...file, version: hash(data) }
        })
        copy?.(skill.name, main, Buffer.from(text))
        if (copy && preview.mcp.length) {
          // Only carry the reviewed dependency identifiers, never private URLs or raw agent configuration.
          const hints = preview.mcp.map(name => '  - type: mcp\n    value: ' + name).join('\n')
          copy(skill.name, 'agents/openai.yaml', Buffer.from('dependencies:\n' + hints + '\n'))
        }
        skill.snapshot = { sha256: hash(text), files: pinned, mcp: preview.mcp }
      }
      budget -= size(preview)
      if (budget < 0) fail('too_large', 'Skill preview too large')
      return preview
    })
  })
}

function offset(args: z.infer<typeof input>, current: string, length: number) {
  if (args.version && args.version !== current) changed()
  if (args.cursor === undefined) return 0
  const match = /^([a-f0-9]{64}):([1-9]\d*)$/.exec(args.cursor)
  if (!match) fail('invalid', 'Invalid skill cursor')
  if (match[1] !== current) changed()
  const start = Number(match[2])
  if (!Number.isSafeInteger(start) || start >= length) fail('invalid', 'Invalid skill cursor')
  return start
}

function listPage(items: FileEntry[], scope: string, args: z.infer<typeof input>, budget: number) {
  const version = hash(scope + JSON.stringify(items))
  const start = offset(args, version, items.length)
  let end = start
  while (end < items.length && (budget -= size(items[end]) + 1) >= 0) end++
  if (end === start && end < items.length) fail('too_large', 'Skill resource name too large')
  return { files: items.slice(start, end), version, nextCursor: end < items.length ? version + ':' + end : null }
}

export async function readSkill(bundle: SkillBundle, entry: CatalogEntry, request: Record<string, unknown>): Promise<unknown> {
  return guard(() => {
    const parsed = input.safeParse(request)
    if (!parsed.success || (parsed.data.list && parsed.data.path)) fail('invalid', 'Expected a file path or list:true')
    const args = parsed.data
    const skill = bundle.skills.find(s => s.name === entry.name)
    if (!skill || !bundle.entries.some(e => e.namespace === entry.namespace && e.name === skill.name)) denied()
    const folder = join(bundle.root, skill.name)
    if (rootId(bundle.root) !== bundle.rootId) changed()
    const { stat: document } = checkedDocument(folder, skill)
    const scope = hash(JSON.stringify([bundle.rootId, entry.namespace, skill]))
    const path = args.path ?? main
    const snapshot = skill.snapshot
    const approved = () => snapshot ? snapshot.files : resources(folder, scope)
    if (args.list) return listPage(approved(), scope, args, pageBytes - 256)

    let stat = document
    let digest = snapshot?.sha256
    if (path !== main) {
      if (snapshot) {
        const approvedFile = snapshot.files.find(file => file.path === path)
        if (!approvedFile) denied()
        digest = approvedFile.version
      }
      const names = parts(path)
      if (names.length < 2 || names.length > 33 || !sections.includes(names[0]!) || !names.every(visible)) denied()
      let parent = folder
      for (const name of names.slice(0, -1)) {
        parent = join(parent, name)
        directory(parent)
      }
      stat = checkedFile(join(folder, path))
    }
    const version = digest ?? fileVersion(scope, path, stat)
    const start = offset(args, version, Number(stat.size))
    const info: { files?: FileEntry[], nextListCursor?: string | null, mcp?: string[] } = {}
    if (path === main && !start) {
      const list = listPage(approved(), scope, {}, 8192)
      info.files = list.files
      info.nextListCursor = list.nextCursor
      info.mcp = snapshot ? snapshot.mcp : mcpHints(folder)
    }
    const page = { path, version, ...info }
    const budget = pageBytes - size(page) - 128
    const data = chunk(join(folder, path), stat, start, budget, digest)
    const text = prefix(Buffer.from(data), budget)
    const end = start + Buffer.byteLength(text)
    if (end === start && end < stat.size) fail('too_large', 'Skill page made no progress')
    return { ...page, text, nextCursor: end < stat.size ? version + ':' + end : null }
  })
}
