// Local manager only. Read a reviewed file, never launch its server or grant access.
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { formatManifest, registration, serverSpec, sourceSpec } from './catalog.ts'
import { program } from './cli.ts'
import { hash as connectionHash, homePath, type Ceiling } from './state.ts'
import { entriesOf, readManifest, type Manifest } from './worker/catalog-binding.ts'
import { catalogLabel, isCatalogProgram } from './worker/catalog-program.ts'
import { hash, redact } from './worker/protocol.ts'
import { listSkillFolders, outsideSkillRoot, prepareSkills, reviewSkills } from './worker/skill-runtime.ts'

const sha = z.string().regex(/^[a-f0-9]{64}$/)
const request = z.strictObject({
  key: z.string().regex(/^[A-Za-z0-9_-]{12}$/), label: z.string().regex(catalogLabel),
  action: z.enum(['add', 'replace', 'remove']), revision: sha.optional(),
  file: z.string().regex(/^[a-z]:[\\/][^:\x00-\x1f]+\.json$/i).optional(), digest: sha.optional(),
})
type Request = z.infer<typeof request>
class Refused extends Error {}
function refuse(reason: string): never { throw new Refused(reason) }

function inspect(db: DatabaseSync, input: Request) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) refuse('uninitialized')
  if (version !== 5) refuse('inactive')
  const rows = db.prepare('SELECT id,label,activated,revoked,ceiling FROM connections').all()
    .filter(row => connectionHash(String(row.id)).slice(0, 12) === input.key)
  const [row] = rows
  if (!row?.activated || row.revoked || rows.length !== 1) refuse('inactive')
  const id = String(row.id)
  const ceiling: Ceiling = JSON.parse(String(row.ceiling))
  if (!['named', 'all'].includes(ceiling.commands)) refuse('restricted')
  const name = 'catalog-' + input.label
  const found = ceiling.programs.filter(p => p.name === name)
  const [old] = found
  if (input.action === 'add' && old) refuse('duplicate')
  if (input.action !== 'add' && (!old || found.length !== 1 || !isCatalogProgram(old))) refuse('missing')
  const grants = db.prepare("SELECT programs FROM grants WHERE connection=? AND (NOT ended OR reason='expired')").all(id)
  if (grants.some(g => (JSON.parse(String(g.programs)) as string[]).includes(name))) refuse('in-use')
  return { id, name, old, state: hash(JSON.stringify(row)) }
}

async function candidate(file: string, digest: string) {
  const manifest = readManifest(file, digest)
  if (lstatSync(file).nlink !== 1 || formatManifest(manifest).digest !== digest) refuse('invalid-file')
  if (manifest.format === 2 && manifest.bundles.length === 1) {
    const bundle = manifest.bundles[0]!
    const namespace = serverSpec.shape.namespace.parse(bundle.entries[0]?.namespace)
    const skills = bundle.skills.map(s => s.name)
    const names = new Set(listSkillFolders(bundle.root))
    if (!outsideSkillRoot(bundle.root, file) || skills.some(name => !names.has(name))) refuse('invalid-file')
    const fresh = await prepareSkills({ root: bundle.root, namespace, skills })
    reviewSkills(fresh, true)
    if (formatManifest({ format: 2, servers: [], bundles: [fresh] }).digest !== digest) refuse('skills-changed')
  } else if (manifest.format === 1 && !manifest.bundles.length && manifest.servers.length === 1) {
    const { source, entries } = manifest.servers[0]!
    sourceSpec.parse(source)
    if (!source.isolatedHome || ('command' in source &&
        (!/^[a-z]:[\\/].*\.exe$/i.test(source.command) || !/^[a-z]:[\\/]/i.test(source.cwd))) ||
        source.tools.length !== entries.length || entries.some((entry, i) => {
          const tool = source.tools[i]!
          return entry.name !== (typeof tool === 'string' ? tool : tool.name)
        })) refuse('invalid-file')
  } else refuse('invalid-file')
  return manifest
}

// Compare private definitions locally. Only safe identifiers and change categories leave this process.
// Each row keeps the Korean display text the CLI has always shown, plus codes the manager app translates.
type Kind = { code: 'mcp-general' | 'mcp-fixed' | 'skill-live' | 'skill-fixed', files?: number }
const fieldNames: Record<string, string> = {
  server: '서버 설정', declaration: '도구 선언', input: '입력 조건',
  folder: '폴더', document: '문서', data: '자료', dependency: '의존성',
}
function kindText(kind: Kind) {
  return kind.code === 'mcp-general' ? 'MCP · 일반 입력' : kind.code === 'mcp-fixed' ? 'MCP · 고정 입력' :
    kind.code === 'skill-fixed' ? '스킬 · 자료 ' + kind.files + '개 고정' : '스킬 · 실시간 자료'
}

function describe(manifest?: Manifest) {
  const rows = new Map<string, { fields: Record<string, string>, kind: Kind }>()
  if (!manifest) return rows
  entriesOf(manifest)
  for (const { source, entries } of manifest.servers) {
    const { tools, ...settings } = source
    const server = hash(JSON.stringify(settings))
    for (const entry of entries) {
      const spec = tools.find(tool => (typeof tool === 'string' ? tool : tool.name) === entry.name)
      rows.set(entry.namespace + '.' + entry.name, {
        fields: { server, declaration: hash(JSON.stringify(entry)), input: hash(JSON.stringify(spec)) },
        kind: { code: typeof spec === 'string' ? 'mcp-general' : 'mcp-fixed' },
      })
    }
  }
  for (const bundle of manifest.bundles) {
    for (const entry of bundle.entries) {
      const skill = bundle.skills.find(s => s.name === entry.name)!
      rows.set(entry.namespace + '.' + entry.name, {
        fields: {
          folder: hash(JSON.stringify([bundle.rootId, skill.id])),
          document: hash(JSON.stringify([entry, skill.document, skill.snapshot?.sha256])),
          data: hash(JSON.stringify(skill.snapshot?.files ?? null)),
          dependency: hash(JSON.stringify(skill.snapshot?.mcp ?? null)),
        },
        kind: skill.snapshot ? { code: 'skill-fixed', files: skill.snapshot.files.length } : { code: 'skill-live' },
      })
    }
  }
  return rows
}

function compare(before: ReturnType<typeof describe>, after: ReturnType<typeof describe>) {
  return [...new Set([...before.keys(), ...after.keys()])].map(key => {
    const old = before.get(key), next = after.get(key)
    const reasons = old && next ? Object.keys(next.fields).filter(k => old.fields[k] !== next.fields[k]) : []
    const changeCode = !old ? 'added' : !next ? 'removed' : reasons.length ? 'changed' : 'kept'
    const change = { added: '추가', removed: '제거', changed: '변경', kept: '유지' }[changeCode]
    const kinds = old && next && kindText(old.kind) !== kindText(next.kind) ? [old.kind, next.kind] : [(next ?? old)!.kind]
    const scope = kinds.map(kindText).join(' → ')
    const kind = reasons.length ? scope + '  ·  ' + reasons.map(r => fieldNames[r]).join('·') + ' 변경' : scope
    const name = /^[\p{L}\p{N}_.-]{1,305}$/u.test(key) ? redact(key) : '—'
    return { name, change, kind, changeCode, kinds, reasons }
  })
}

export async function manage(step: string, value: unknown) {
  try {
    const input = request.parse(value)
    const { key, label, action, file, digest, revision } = input
    const apply = step === 'apply'
    if ((!apply && step !== 'preview') || apply !== !!revision ||
        (action === 'remove' ? file || digest : !file || !digest)) refuse('invalid-file')
    const path = join(homePath(), 'state.db')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    // A home where the server has never started has no state yet. Never create it from here.
    if (!stat) refuse('uninitialized')
    if (!stat.isFile()) refuse('inactive')
    const db = new DatabaseSync(path, { readOnly: !apply, timeout: 5000 })
    try {
      const { id, old, state, name } = inspect(db, input)
      const previous = old?.args[2]
      if (old && file && resolve(old.args[1]!).toLowerCase() === resolve(file).toLowerCase()) refuse('same-file')
      if (old && digest === previous) refuse('same-file')
      const next = file && digest ? await candidate(file, digest) : undefined
      let before = describe(), unavailable = false
      if (old) {
        try { before = describe(readManifest(old.args[1]!, previous!)) }
        catch {
          if (action !== 'remove') refuse('old-file')
          unavailable = true
        }
      }
      const changes = compare(before, describe(next))
      const token = hash(JSON.stringify([key, label, state, action, file, digest, unavailable, changes]))
      if (!apply) return { status: 'ok', revision: token, previous, unavailable, changes }
      if (revision !== token) refuse('stale')
      const args = file && digest ? registration(id, label, file, digest).slice(1) : ['remove', id, name]
      program(db, args, resolve(import.meta.dirname, '..'), () => {
        // Runs under the CLI's BEGIN IMMEDIATE, including the last grant check.
        if (inspect(db, input).state !== state) refuse('stale')
        if (file && digest) readManifest(file, digest)
        if (old && !unavailable) readManifest(old.args[1]!, previous!)
      })
      return { status: 'ok' }
    } finally { db.close() }
  } catch (error) {
    return { status: error instanceof Refused ? error.message : 'invalid-file' }
  }
}

if (import.meta.main) {
  try {
    let body = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      body += chunk
      if (body.length > 65536) throw new Error()
    }
    console.log(JSON.stringify(await manage(process.argv[2] ?? '', JSON.parse(body))))
  } catch {
    console.error('Catalog management failed')
    process.exitCode = 1
  }
}
