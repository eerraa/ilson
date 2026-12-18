// Local owner only. Install exactly one reviewed selection. Never accept a
// destination, raw manifest, or deletion path from the browser.
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { publishSkills } from './local-skills.ts'
import { publishMcp } from './local-mcp.ts'
import { formatManifest } from './catalog.ts'
import { wizard, type WizardSession } from './catalog-wizard.ts'
import { withManagement } from './management-state.ts'
import { homePath, openDatabase, type Ceiling } from './state.ts'
import { readManifest, type Manifest } from './worker/catalog-binding.ts'
import { catalogLabel } from './worker/catalog-program.ts'
import { prepareSkills, reviewSkills } from './worker/skill-runtime.ts'

const uuid = z.uuid()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const entry = z.strictObject({
  label:z.string().regex(catalogLabel), kind:z.enum(['skills','mcp']), created:z.int().positive(),
  count:z.int().positive(), digest,
})
const stale = { status:'stale' }
const invalid = { status:'invalid' }

function libraryPath(create = false) {
  const path = join(homePath(), 'library')
  if (create) mkdirSync(path, { recursive:true })
  const stat = lstatSync(path, { throwIfNoEntry:false })
  if (stat && !stat.isDirectory()) throw new Error('Unexpected library path')
  return stat ? path : undefined
}

// Match the fixed argument even for programs registered by an older installation.
function inventory(remove?: { id:string, digest:string }) {
  if (!remove && !libraryPath()) return { status:'ok', items:[] }
  return withManagement(!!remove, 'unavailable', db => {
    const root = libraryPath()
    if (!root) return remove ? stale : { status:'ok', items:[] }
    const bindings = new Set<string>()
    for (const row of db.prepare('SELECT ceiling FROM connections WHERE NOT revoked').iterate()) {
      const ceiling: Ceiling = JSON.parse(String(row.ceiling))
      for (const p of ceiling.programs) {
        if (p.name.startsWith('catalog-') && p.args[1]) bindings.add(resolve(p.args[1]).toLowerCase())
      }
    }
    const items = []
    for (const id of remove ? [remove.id] : readdirSync(root)) {
      if (!uuid.safeParse(id).success) continue
      const dir = join(root, id)
      const info = join(dir, 'item.json')
      if (!lstatSync(dir, { throwIfNoEntry:false })?.isDirectory() ||
          !lstatSync(info, { throwIfNoEntry:false })?.isFile()) continue
      const item = entry.parse(JSON.parse(readFileSync(info, 'utf8')))
      const file = join(dir, 'manifest.json')
      const inUse = bindings.has(file.toLowerCase())
      if (remove) {
        if (inUse) return { status:'in-use' }
        if (item.digest !== remove.digest) return stale
        readManifest(file, item.digest)
        // The registration guard re-opens this file under the same database
        // write lock. Detach it before releasing the lock.
        const retired = join(root, '.removed-' + randomUUID())
        renameSync(dir, retired)
        rmSync(retired, { recursive:true, force:true, maxRetries:3 })
        return { status:'ok' }
      }
      items.push({ ...item, id, file, inUse })
    }
    return remove ? stale : { status:'ok', items:items.sort((a,b) => b.created - a.created) }
  })
}

type LocalInstall = { localReview:boolean, replace?:Record<string,string> }

async function install(label: string, json: string, reviewed: string, options:LocalInstall, links?: ReadonlyMap<string,string>) {
  const root = libraryPath(true)!
  const dir = join(root, randomUUID())
  const file = join(dir, 'manifest.json')
  const manifest: Manifest = JSON.parse(json)
  const origin = manifest.bundles[0]?.root
  const localReview = options.localReview || !!origin &&
    resolve(origin).toLowerCase() === join(homePath(),'skills').toLowerCase()
  if (options.replace && (localReview || !origin ||
      Object.keys(options.replace).some(name=>!manifest.bundles[0]?.skills.some(s=>s.name===name)))) return invalid
  let complete = false
  mkdirSync(dir)
  try {
    if (manifest.format === 2) {
      const source = manifest.bundles[0]!
      const destination = join(dir, 'skills')
      const namespace = source.entries[0]!.namespace
      const skills = source.skills.map(s => s.name)
      // Reopen through the normal link and identity checks. Copy only the
      // bytes that contributed to the digest, with no installation scripts.
      try {
        const fresh = await prepareSkills({ root:source.root, namespace, skills }, links)
        reviewSkills(fresh, true, (name, relative, data) => {
          const path = join(destination, name, relative)
          mkdirSync(dirname(path), { recursive:true })
          writeFileSync(path, data, { flag:'wx' })
        }, links)
        if (formatManifest({ ...manifest, bundles:[fresh] }).digest !== reviewed) return { status:'skills-changed' }
      } catch { return { status:'skills-changed' } }
      // The installed folder has its own file identities. Verify byte hashes
      // and resource names again, and bind the final manifest to this copy.
      const installed = await prepareSkills({ root:destination, namespace, skills })
      reviewSkills(installed, true)
      const snapshots = (b:typeof source) => JSON.stringify(b.skills.map(s => s.snapshot))
      if (snapshots(source) !== snapshots(installed)) return { status:'skills-changed' }
      manifest.bundles = [installed]
    }
    const result = formatManifest(manifest)
    const item = entry.parse({ label, kind:manifest.format === 2 ? 'skills' : 'mcp',
      created:Date.now(), digest:result.digest, count:result.count })
    // CLI installation can be the very first operation in a fresh portable home.
    // Initialize binding storage before making this item visible to list and remove.
    if (!lstatSync(join(homePath(), 'state.db'), {throwIfNoEntry:false})) openDatabase().close()
    writeFileSync(file, result.json, { flag:'wx' })
    // Reviewing a local item for sharing must never overwrite that item or
    // cause it to be re-created by a later migration.
    if (localReview) writeFileSync(join(dir, 'local-review'), '', {flag:'wx'})
    writeFileSync(join(dir, 'item.json'), JSON.stringify(item), { flag:'wx' })
    complete = true
    const saved = { status:'ok', file, digest:item.digest, count:item.count }
    if (localReview) return saved
    const ref = {id:basename(dir), digest:item.digest, replace:options.replace}
    // Saving the immutable copy succeeded, even if publication is blocked by
    // a name conflict or a concurrent edit. Report both outcomes to the owner.
    try {
      const local = origin ? await publishSkills({...ref,origin}) : await publishMcp(ref)
      return {...saved,local}
    } catch { return {...saved,local:{status:'unavailable'}} }
  } finally {
    if (!complete) rmSync(dir, { recursive:true, force:true, maxRetries:3 })
  }
}

export function catalogLibrary() {
  const listing: WizardSession = { root:'', links:new Map() }
  let pending: { ticket:string, label:string, json:string, digest:string, until:number, localReview:boolean, links?:Map<string,string> } | undefined
  async function review(step:string, input:unknown) {
    const result = await wizard(step, input, (input as {key?:unknown})?.key === null, listing)
    if (result.status !== 'ok' || !('json' in result)) return result
    const { label } = z.object({ label:z.string().regex(catalogLabel) }).parse(input)
    const pack = z.object({ json:z.string(), digest }).parse(result)
    const links = step === 'skills-review' && (input as {source:{root:string}}).source.root === listing.root
      ? listing.links : undefined
    const localReview = step === 'review' && z.object({source:z.object({localName:z.string()})}).safeParse(input).success
    pending = { ticket:randomUUID(), label, ...pack, until:Date.now()+600_000, links, localReview }
    return { ...result, ticket:pending.ticket }
  }
  async function handle(step:string, input:unknown) {
    if (step === 'list') return inventory()
    if (step === 'remove') return inventory(z.strictObject({ id:uuid, digest }).parse(input))
    if (step !== 'install') return invalid
    const { ticket, replace } = z.strictObject({
      ticket:uuid, replace:z.record(z.string().min(1).max(256),digest).optional(),
    }).parse(input)
    const plan = pending
    if (!plan || plan.ticket !== ticket || Date.now() >= plan.until) return stale
    pending = undefined
    return install(plan.label, plan.json, plan.digest, {localReview:plan.localReview,replace}, plan.links)
  }
  return { review, handle }
}
