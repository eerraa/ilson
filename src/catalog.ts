// Owner-side only. Preparation starts the specified local servers to list tools.
// Registration is separate so the owner can inspect the actual catalog first.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { bridge, entriesOf, maxManifest, readManifest, type Manifest } from './worker/catalog-binding.ts'
import { buildCatalog } from './worker/catalog-discovery.ts'
import { catalogLabel } from './worker/catalog-program.ts'
import { hash } from './worker/protocol.ts'
import { prepareSkills } from './worker/skill-runtime.ts'
import { httpSpec } from './worker/mcp-http.ts'
import { prepareMcp } from './worker/mcp-runtime.ts'

const name = z.string().min(1).max(256)
const namespace = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/)
const fixedTool = z.strictObject({
  name, description: z.string().trim().min(1).max(1024),
  input: z.record(name, z.union([z.string(), z.boolean(), z.number()])),
  resultSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export const serverSpec = z.strictObject({
  namespace, summary: z.string().min(1).max(300).regex(/^[^\r\n]+$/),
  command: name, args: z.array(z.string()), cwd: name,
  isolatedEnv: z.strictObject({
    AGENT_DESKTOP_HOME: z.literal('ILSON_HOME_DIR').optional(), WB_DATA_DIR: z.literal('ILSON_HOME_DIR').optional(),
    WB_ANALYSIS: z.literal('1').optional(), WB_AUTHORITY: z.literal('connection').optional(),
    WB_ENGINE: z.enum(['camoufox','electron']).optional(),
  }).optional(),
  tools: z.array(z.union([name, fixedTool])).min(1),
  timeoutMs: z.int().min(1).max(90000).optional(), reuse: z.boolean().optional(), png: z.boolean().optional(),
  idleSeconds: z.int().min(1).max(600).optional(),
  pngMaxEdge: z.int().min(128).max(4096).optional(),
  assets: z.array(z.strictObject({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(32).optional(),
  isolatedHome: z.boolean().optional(),
})
export const httpServerSpec = serverSpec.omit({ command: true, args: true, cwd: true, isolatedEnv: true, assets: true })
  .extend({ http: httpSpec })
export const sourceSpec = z.union([serverSpec, httpServerSpec])
const spec = z.strictObject({
  mcp: z.array(sourceSpec).default([]),
  skills: z.array(z.strictObject({ namespace, root: name, skills: z.array(name).min(1) })).default([]),
})

export async function prepare(input: unknown) {
  const sources = spec.parse(input)
  const manifest: Manifest = { format: 1, servers: [], bundles: [] }
  for (const source of sources.skills) manifest.bundles.push(await prepareSkills(source))
  for (const source of sources.mcp) manifest.servers.push({ source, entries: await prepareMcp(source) })
  return formatManifest(manifest)
}

export function formatManifest(manifest: Manifest) {
  const entries = entriesOf(manifest)
  buildCatalog([], entries, '')
  const json = JSON.stringify(manifest, null, 2) + '\n'
  if (Buffer.byteLength(json) > maxManifest) throw new Error('Catalog exceeds 4 MiB')
  return { json, digest: hash(json), count: entries.length }
}

export function registration(connection: string, label: string, file: string, digest: string) {
  if (!catalogLabel.test(label)) throw new Error('Invalid catalog label')
  const path = resolve(file)
  buildCatalog([], entriesOf(readManifest(path, digest)), '')
  return ['program', 'set', connection, 'catalog-' + label, '--', process.execPath, bridge, path, digest]
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (command === 'prepare' && args.length === 2) {
      const result = await prepare(JSON.parse(readFileSync(args[0]!, 'utf8').replace(/^\uFEFF/, '')))
      writeFileSync(args[1]!, result.json, { flag: 'wx', mode: 0o600 })
      console.log(JSON.stringify({ count: result.count, sha256: result.digest }))
    } else if (command === 'register' && args.length === 4) {
      const { cli } = await import('./cli.ts')
      console.log(await cli(registration(args[0]!, args[1]!, args[2]!, args[3]!)))
    } else throw new Error('Expected prepare <source.json> <new-file> or register <connection> <label> <file> <sha256>')
  } catch (e) {
    console.error(e instanceof z.ZodError ? 'Invalid catalog source' : e instanceof Error ? e.message : 'Catalog operation failed')
    process.exitCode = 1
  }
}
