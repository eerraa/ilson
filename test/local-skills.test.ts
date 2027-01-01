import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { formatManifest } from '../src/catalog.ts'
import { disabledSkills, localSkills, publishSkills, resetLocalSkillCache, skillRevisions } from '../src/local-skills.ts'
import { localResources } from '../src/local-resources.ts'
import { listSkillFolders, prepareSkills, reviewSkills } from '../src/worker/skill-runtime.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ilson-local-skills-'))
  const previous = process.env.ILSON_HOME
  const home = join(dir, 'home')
  process.env.ILSON_HOME = home
  resetLocalSkillCache()
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const skill = (root: string, name: string, body = 'Do the thing.', extra: Record<string, string> = {}) => {
    write(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`)
    for (const [file, text] of Object.entries(extra)) write(join(root, name, file), text)
  }
  // Same steps and layout as catalog-library install, without the database.
  async function install(root: string, skills: string[], options: { created?: number, links?: Map<string, string> } = {}) {
    const id = randomUUID()
    const item = join(home, 'library', id)
    const destination = join(item, 'skills')
    mkdirSync(item, { recursive: true })
    const source = await prepareSkills({ root, namespace: 'notes', skills }, options.links)
    reviewSkills(source, true, (name, relative, data) => {
      const path = join(destination, name, relative)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, data, { flag: 'wx' })
    }, options.links)
    const installed = await prepareSkills({ root: destination, namespace: 'notes', skills })
    reviewSkills(installed, true)
    const result = formatManifest({ format: 2, servers: [], bundles: [installed] })
    writeFileSync(join(item, 'manifest.json'), result.json)
    const info = { label: 'docs', kind: 'skills', created: options.created ?? Date.now(), count: result.count,
      digest: result.digest }
    writeFileSync(join(item, 'item.json'), JSON.stringify(info))
    return { id, digest: result.digest, dir: item, info }
  }
  const list = async () => {
    const result = await localSkills('list', {})
    assert.equal(result.status, 'ok')
    return result.items as { name: string, description: string, revision: string, origin?: string,
      libraryId?: string, changed: boolean, valid: boolean, enabled: boolean }[]
  }
  const find = async (name: string) => (await list()).find(i => i.name === name)!
  return { dir, home, write, skill, install, list, find, skills: join(home, 'skills') }
}

test('a fresh home lists nothing and creates nothing', async t => {
  const f = fixture(t)
  assert.deepEqual(await localSkills('list', {}), { status: 'ok', root: f.skills, items: [] })
  assert.equal(existsSync(f.home), false)
  assert.equal((await localSkills('path', { name: 'demo' })).status, 'not-found')
  assert.equal((await localSkills('unknown', {})).status, 'invalid')
  assert.equal((await localSkills('list', { extra: 1 })).status, 'invalid')
})

test('publish copies only the verified library snapshot and records provenance', async t => {
  const f = fixture(t)
  const origin = join(f.dir, 'source')
  f.skill(origin, 'demo', 'Original.', {
    'references/info.txt': 'reviewed', 'notes.txt': 'not reviewed', 'references/.hidden': 'x',
    'agents/openai.yaml': 'dependencies:\n  - type: mcp\n    value: docs\n    url: https://private.example/\n',
  })
  const item = await f.install(origin, ['demo'])
  const originBefore = readFileSync(join(origin, 'demo', 'SKILL.md'), 'utf8')

  assert.equal((await publishSkills({ id: item.id, digest: '0'.repeat(64) })).status, 'stale')
  assert.equal((await publishSkills({ id: randomUUID(), digest: item.digest })).status, 'not-found')
  assert.equal((await publishSkills({ id: '../library', digest: item.digest })).status, 'invalid')
  assert.equal((await publishSkills({ id: item.id, digest: item.digest, origin: 'relative\\path' })).status, 'invalid')

  const result = await publishSkills({ id: item.id, digest: item.digest, origin })
  assert.deepEqual(result, { status: 'ok', added: ['demo'], skipped: [] })
  const local = join(f.skills, 'demo')
  assert.equal(readFileSync(join(local, 'SKILL.md'), 'utf8'), originBefore)
  assert.equal(readFileSync(join(local, 'references/info.txt'), 'utf8'), 'reviewed')
  assert.equal(existsSync(join(local, 'notes.txt')), false)
  assert.equal(existsSync(join(local, 'references/.hidden')), false)
  assert.doesNotMatch(readFileSync(join(local, 'agents/openai.yaml'), 'utf8'), /private/)
  assert.equal(readFileSync(join(origin, 'demo', 'SKILL.md'), 'utf8'), originBefore)
  assert.deepEqual(readdirSync(join(f.home, 'skill-state', 'staging')), [])

  const listed = await f.find('demo')
  assert.equal(listed.description, 'About demo')
  assert.equal(listed.origin, origin)
  assert.equal(listed.libraryId, item.id)
  assert.equal(listed.valid, true)
  assert.equal(listed.changed, false)
  assert.match(listed.revision, /^[a-f0-9]{64}$/)

  // A second publish of the same item skips the existing name.
  assert.deepEqual(await publishSkills({ id: item.id, digest: item.digest }),
    { status: 'ok', added: [], skipped: ['demo'] })

  // Local edits change the revision and the changed flag, never the library.
  const libraryCopy = readFileSync(join(item.dir, 'skills', 'demo', 'SKILL.md'), 'utf8')
  writeFileSync(join(local, 'SKILL.md'), originBefore + 'Edited locally.\n')
  const edited = await f.find('demo')
  assert.notEqual(edited.revision, listed.revision)
  assert.equal(edited.changed, true)
  assert.equal(readFileSync(join(item.dir, 'skills', 'demo', 'SKILL.md'), 'utf8'), libraryCopy)

  // Compare reads the original only on request.
  assert.equal((await localSkills('compare', { name: 'demo', revision: listed.revision })).status, 'stale')
  f.write(join(origin, 'demo', 'references', 'new.txt'), 'new')
  rmSync(join(origin, 'demo', 'references', 'info.txt'))
  assert.deepEqual(await localSkills('compare', { name: 'demo', revision: edited.revision }), {
    // Reported from the local copy's side: present locally, absent in the original, is "added".
    status: 'ok', same: false, added: ['references/info.txt'], changed: ['SKILL.md'], removed: ['references/new.txt'],
    against: 'origin',
  })
  rmSync(origin, { recursive: true })
  assert.equal((await localSkills('compare', { name: 'demo', revision: edited.revision })).status, 'origin-unavailable')
})

test('replacing requires the reviewed local revision and keeps the old folder in trash', async t => {
  const f = fixture(t)
  const origin = join(f.dir, 'source')
  f.skill(origin, 'demo', 'Version one.')
  const first = await f.install(origin, ['demo'], { created: 1 })
  await publishSkills({ id: first.id, digest: first.digest })
  writeFileSync(join(f.skills, 'demo', 'mine.txt'), 'unknown file')
  const current = await f.find('demo')

  f.skill(origin, 'demo', 'Version two.')
  const second = await f.install(origin, ['demo'], { created: 2 })
  assert.deepEqual(await publishSkills({ id: second.id, digest: second.digest }),
    { status: 'ok', added: [], skipped: ['demo'] })
  assert.equal((await publishSkills({ id: second.id, digest: second.digest, replace: { demo: '1'.repeat(64) } })).status,
    'stale')
  assert.equal((await publishSkills({ id: second.id, digest: second.digest, replace: { other: current.revision } })).status,
    'invalid')
  assert.deepEqual(await publishSkills({ id: second.id, digest: second.digest, replace: { demo: current.revision } }),
    { status: 'ok', added: ['demo'], skipped: [] })
  assert.match(readFileSync(join(f.skills, 'demo', 'SKILL.md'), 'utf8'), /Version two/)
  assert.equal(existsSync(join(f.skills, 'demo', 'mine.txt')), false)
  const trash = join(f.home, 'skill-state', 'trash')
  const [bin] = readdirSync(trash)
  assert.equal(readFileSync(join(trash, bin!, 'demo', 'mine.txt'), 'utf8'), 'unknown file')
  assert.equal(existsSync(join(trash, bin!, 'provenance.json')), true)
  const updated = await f.find('demo')
  assert.equal(updated.libraryId, second.id)

  // Removed elsewhere after the review of another update: it does not come back.
  await localSkills('remove', { name: 'demo', revision: updated.revision })
  assert.deepEqual(await publishSkills({ id: first.id, digest: first.digest, replace: { demo: updated.revision } }), { status: 'stale' })
  assert.deepEqual(await f.list(), [])
})

test('an update that fails leaves the copies in use, and one that fails halfway tells which it replaced', async t => {
  const f = fixture(t), origin = join(f.dir, 'source'), names = ['a', 'b']
  const texts = () => names.map(name => /Version \w+/.exec(readFileSync(join(f.skills, name, 'SKILL.md'), 'utf8'))![0])
  const version = async (text: string) => {
    for (const name of names) f.skill(origin, name, 'Version ' + text)
    const { id, digest } = await f.install(origin, names)
    return { id, digest, origin }
  }
  const first = await version('one')
  await publishSkills(first)
  const before = await f.list(), second = await version('two')
  const update = async () => publishSkills({ ...second, replace: Object.fromEntries((await f.list()).map(s => [s.name, s.revision])) })

  // The records of where a copy came from cannot be written.
  const records = join(f.home, 'skill-state', 'provenance')
  execFileSync('icacls', [records, '/deny', '*S-1-1-0:(WD)'])
  const failed = await update()
  execFileSync('icacls', [records, '/remove:d', '*S-1-1-0'])
  assert.deepEqual([failed.status, texts()], ['busy', ['Version one', 'Version one']])
  assert.deepEqual(await f.list(), before)

  const held = openSync(join(f.skills, 'b', 'SKILL.md'), constants.O_RDONLY)
  try { assert.deepEqual(await update(), { status: 'ok', added: ['a'], skipped: ['b'] }) } finally { closeSync(held) }
  assert.deepEqual(texts(), ['Version two', 'Version one'])
  assert.deepEqual((await f.list()).map(s => s.libraryId), [second.id, first.id])
  assert.equal(readdirSync(records).length, 2)
})

test('manual folders, links and removal', async t => {
  const f = fixture(t)
  f.skill(f.skills, 'manual')
  f.write(join(f.skills, 'broken', 'readme.txt'), 'no skill document')
  f.write(join(f.skills, 'loose.txt'), 'not a folder')
  const outside = join(f.dir, 'outside')
  f.skill(outside, 'target')
  symlinkSync(join(outside, 'target'), join(f.skills, 'linked'), 'junction')

  const items = await f.list()
  assert.deepEqual(items.map(i => [i.name, i.valid, i.changed, i.libraryId]), [
    ['broken', false, false, undefined], ['linked', false, false, undefined], ['manual', true, false, undefined],
  ])
  assert.equal((await localSkills('compare', { name: 'manual', revision: items[2]!.revision })).status, 'no-origin')

  assert.deepEqual(await localSkills('path', { name: 'manual' }), { status: 'ok', path: join(f.skills, 'manual') })
  assert.equal((await localSkills('path', { name: 'MANUAL' })).status, 'not-found')
  assert.equal((await localSkills('path', { name: '..' })).status, 'not-found')
  assert.equal((await localSkills('path', { name: 'manual/../..' })).status, 'not-found')
  assert.equal((await localSkills('path', { name: 'linked' })).status, 'invalid')
  assert.equal((await localSkills('path', { name: 'loose.txt' })).status, 'not-found')

  const manual = items.find(i => i.name === 'manual')!
  writeFileSync(join(f.skills, 'manual', 'SKILL.md'), '---\ndescription: changed\n---\n')
  assert.equal((await localSkills('remove', { name: 'manual', revision: manual.revision })).status, 'stale')
  const fresh = await f.find('manual')
  assert.equal(fresh.description, 'changed')
  assert.deepEqual(await localSkills('remove', { name: 'manual', revision: fresh.revision }), { status: 'ok' })
  assert.equal(existsSync(join(f.skills, 'manual')), false)

  // Removing a link moves only the link. The target stays untouched.
  const linked = await f.find('linked')
  assert.deepEqual(await localSkills('remove', { name: 'linked', revision: linked.revision }), { status: 'ok' })
  assert.equal(existsSync(join(outside, 'target', 'SKILL.md')), true)
  assert.deepEqual((await f.list()).map(i => i.name), ['broken'])
  const trash = join(f.home, 'skill-state', 'trash')
  assert.equal(readdirSync(trash).length, 2)
})

test('originals that changed after the import are told apart from copies edited here', async t => {
  const f = fixture(t)
  const origin = join(f.dir, 'source')
  for (const name of ['both', 'edited', 'gone', 'newer', 'same']) f.skill(origin, name, 'One.')
  const item = await f.install(origin, ['both', 'edited', 'gone', 'newer', 'same'])
  assert.equal((await publishSkills({ id: item.id, digest: item.digest, origin })).status, 'ok')
  f.skill(f.skills, 'manual')
  const look = async () => {
    const result = await localSkills('origins', {})
    assert.equal(result.status, 'ok')
    return Object.fromEntries((result.items as { name: string, state: string, same?: boolean, newer?: boolean }[])
      .map(x => [x.name, x.state === 'read' ? { same: x.same, newer: x.newer } : x.state]))
  }
  const same = { same: true, newer: false }
  assert.deepEqual(await look(), { both: same, edited: same, gone: same, newer: same, same })

  f.skill(origin, 'newer', 'Two.', { 'references/new.txt': 'new' })
  f.skill(origin, 'both', 'Two.')
  f.skill(f.skills, 'both', 'Mine.')
  f.skill(f.skills, 'edited', 'Mine.')
  rmSync(join(origin, 'gone'), { recursive: true })
  const moved = { same: false, newer: true }
  assert.deepEqual(await look(), { both: moved, edited: { same: false, newer: false }, gone: 'missing', newer: moved, same })
  const found = ((await localSkills('origins', {})).items as { name: string }[]).find(x => x.name === 'newer')
  assert.deepEqual(found, { name: 'newer', revision: (await f.find('newer')).revision, state: 'read', same: false, newer: true,
    added: [], changed: ['SKILL.md'], removed: ['references/new.txt'] })

  // Edited into what the original is now: nothing is left to update.
  f.skill(f.skills, 'both', 'Two.')
  assert.deepEqual((await look()).both, same)
  // Looking writes nothing on either side, and an unreadable source is only said.
  rmSync(origin, { recursive: true })
  assert.deepEqual(new Set(Object.values(await look())), new Set(['unavailable']))
  assert.equal((await localSkills('origins', { extra: 1 })).status, 'invalid')
})

test('linked source skills publish from the library copy and compare through the link', async t => {
  const f = fixture(t)
  const root = join(f.dir, 'source')
  const elsewhere = join(f.dir, 'elsewhere')
  f.skill(elsewhere, 'real', 'Linked body.')
  mkdirSync(root)
  symlinkSync(join(elsewhere, 'real'), join(root, 'shared'), 'junction')
  const links = new Map([['shared', join(elsewhere, 'real')]])
  const item = await f.install(root, ['shared'], { links })
  assert.deepEqual(await publishSkills({ id: item.id, digest: item.digest, origin: root }),
    { status: 'ok', added: ['shared'], skipped: [] })
  const listed = await f.find('shared')
  assert.equal(listed.valid, true)
  assert.deepEqual(await localSkills('compare', { name: 'shared', revision: listed.revision }),
    { status: 'ok', same: true, added: [], changed: [], removed: [], against: 'origin' })
})

test('tampered library copies are refused without visible changes', async t => {
  const f = fixture(t)
  const origin = join(f.dir, 'source')
  f.skill(origin, 'demo', 'Body.', { 'references/a.txt': 'a' })
  const item = await f.install(origin, ['demo'])
  writeFileSync(join(item.dir, 'skills', 'demo', 'references', 'a.txt'), 'tampered')
  assert.equal((await publishSkills({ id: item.id, digest: item.digest })).status, 'library-changed')
  writeFileSync(join(item.dir, 'skills', 'demo', 'references', 'a.txt'), 'a')
  f.write(join(item.dir, 'skills', 'demo', 'references', 'extra.txt'), 'extra')
  assert.equal((await publishSkills({ id: item.id, digest: item.digest })).status, 'library-changed')
  assert.deepEqual(await f.list(), [])
  // A manifest pointing elsewhere is never followed.
  const manifest = JSON.parse(readFileSync(join(item.dir, 'manifest.json'), 'utf8'))
  manifest.bundles[0].root = origin
  const moved = formatManifest(manifest)
  writeFileSync(join(item.dir, 'manifest.json'), moved.json)
  writeFileSync(join(item.dir, 'item.json'), JSON.stringify({ ...item.info, digest: moved.digest }))
  assert.equal((await publishSkills({ id: item.id, digest: moved.digest })).status, 'library-changed')
  assert.deepEqual(await f.list(), [])
})

test('concurrent operations are serialized', async t => {
  const f = fixture(t)
  const origin = join(f.dir, 'source')
  f.skill(origin, 'demo')
  const item = await f.install(origin, ['demo'])
  const results = await Promise.all([
    publishSkills({ id: item.id, digest: item.digest }),
    publishSkills({ id: item.id, digest: item.digest }),
  ])
  const added = results.flatMap(r => (r.added as string[]) ?? [])
  assert.deepEqual(added, ['demo'])
  assert.equal(existsSync(join(f.home, 'skill-state', 'lock')), false)
})

test('skills are on by default and a toggle binds the revision', async t => {
  const f = fixture(t)
  assert.deepEqual(disabledSkills(), new Set())
  assert.deepEqual(skillRevisions(), [])
  assert.equal(existsSync(f.home), false)
  f.skill(f.skills, 'demo')
  f.skill(f.skills, 'other')
  const before = await f.find('demo')
  assert.equal(before.enabled, true)
  assert.equal((await f.find('other')).enabled, true)
  assert.equal(existsSync(join(f.home, 'skill-state', 'disabled.json')), false)
  const fingerprint = skillRevisions()
  assert.deepEqual(fingerprint.map(i => [i.name, i.enabled]), [['demo', true], ['other', true]])
  assert.equal(fingerprint[0]!.revision, before.revision)

  assert.equal((await localSkills('toggle', { name: 'demo', revision: '1'.repeat(64), enabled: false })).status, 'stale')
  assert.equal((await localSkills('toggle', { name: 'demo', revision: before.revision })).status, 'invalid')
  assert.equal((await localSkills('toggle', { name: 'demo', revision: before.revision, enabled: 'no' })).status, 'invalid')
  assert.equal((await localSkills('toggle', { name: 'missing', revision: before.revision, enabled: false })).status,
    'not-found')
  assert.equal((await localSkills('toggle', { name: 'DEMO', revision: before.revision, enabled: false })).status,
    'not-found')
  assert.deepEqual(await localSkills('toggle', { name: 'demo', revision: before.revision, enabled: false }),
    { status: 'ok' })

  const off = await f.find('demo')
  assert.equal(off.enabled, false)
  assert.notEqual(off.revision, before.revision)
  assert.deepEqual(disabledSkills(), new Set(['demo']))
  assert.deepEqual(skillRevisions().map(i => [i.name, i.enabled, i.revision]),
    [['demo', false, off.revision], ['other', true, (await f.find('other')).revision]])
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, 'skill-state', 'disabled.json'), 'utf8')),
    { version: 1, disabled: ['demo'] })
  assert.deepEqual(readdirSync(join(f.home, 'skill-state')).filter(n => n.endsWith('.tmp')), [])

  // Revisions read before the toggle are stale for every bound operation.
  assert.equal((await localSkills('toggle', { name: 'demo', revision: before.revision, enabled: true })).status, 'stale')
  assert.equal((await localSkills('remove', { name: 'demo', revision: before.revision })).status, 'stale')
  assert.equal((await localSkills('compare', { name: 'demo', revision: before.revision })).status, 'stale')
  assert.equal((await localSkills('compare', { name: 'demo', revision: off.revision })).status, 'no-origin')
  assert.equal(existsSync(join(f.skills, 'demo')), true)

  // Repeating the current state changes nothing.
  assert.deepEqual(await localSkills('toggle', { name: 'demo', revision: off.revision, enabled: false }), { status: 'ok' })
  assert.equal((await f.find('demo')).revision, off.revision)

  // Turning it back on restores the original revision.
  assert.deepEqual(await localSkills('toggle', { name: 'demo', revision: off.revision, enabled: true }), { status: 'ok' })
  assert.equal((await f.find('demo')).revision, before.revision)
  assert.deepEqual(disabledSkills(), new Set())
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, 'skill-state', 'disabled.json'), 'utf8')),
    { version: 1, disabled: [] })
})

test('a skill that another program held open is right again once it can be read', async t => {
  const f = fixture(t)
  f.skill(f.skills, 'held', undefined, { 'references/guide.md': 'Read me.' })
  // Shared with nobody.
  const held = openSync(join(f.skills, 'held', 'references', 'guide.md'), constants.O_RDONLY | 0x10000000)
  try { assert.equal((await f.find('held')).valid, false) } finally { closeSync(held) }
  assert.equal((await f.find('held')).valid, true)
})

test('files beside the skills push none out of any list', async t => {
  const f = fixture(t)
  f.skill(join(f.dir, 'source'), 'zeta')
  const { id, digest } = await f.install(join(f.dir, 'source'), ['zeta'])
  assert.equal((await publishSkills({ id, digest, origin: join(f.dir, 'source') })).status, 'ok')
  for (let i = 0; i < 4097; i++) writeFileSync(join(f.skills, 'a' + i), '')
  assert.deepEqual((await f.list()).map(s => s.name), ['zeta'])
  assert.deepEqual(skillRevisions().map(s => s.name), ['zeta'])
  assert.deepEqual(((await localSkills('origins')).items as { name: string }[]).map(s => s.name), ['zeta'])
  assert.deepEqual(listSkillFolders(f.skills), ['zeta'])
})

test('the owner resource handler routes toggles', async t => {
  const f = fixture(t)
  f.skill(f.skills, 'demo')
  const { handle } = localResources()
  const listed = await handle('skills', 'list', {})
  const item = (listed.items as { name: string, revision: string, enabled: boolean }[])[0]!
  assert.equal(item.enabled, true)
  assert.deepEqual(await handle('skills', 'toggle', { name: 'demo', revision: item.revision, enabled: false }),
    { status: 'ok' })
  assert.deepEqual(disabledSkills(), new Set(['demo']))
  await assert.rejects(handle('skills', 'unknown', {}))
})

test('the off state survives a reviewed replacement and is cleared on removal', async t => {
  const f = fixture(t)
  const origin = join(f.dir, 'source')
  f.skill(origin, 'demo', 'Version one.')
  const first = await f.install(origin, ['demo'], { created: 1 })
  await publishSkills({ id: first.id, digest: first.digest })
  const on = await f.find('demo')
  assert.deepEqual(await localSkills('toggle', { name: 'demo', revision: on.revision, enabled: false }), { status: 'ok' })
  const off = await f.find('demo')

  f.skill(origin, 'demo', 'Version two.')
  const second = await f.install(origin, ['demo'], { created: 2 })
  // The revision read while it was on no longer authorizes a replacement.
  assert.equal((await publishSkills({ id: second.id, digest: second.digest, replace: { demo: on.revision } })).status,
    'stale')
  assert.deepEqual(await publishSkills({ id: second.id, digest: second.digest, replace: { demo: off.revision } }),
    { status: 'ok', added: ['demo'], skipped: [] })
  assert.match(readFileSync(join(f.skills, 'demo', 'SKILL.md'), 'utf8'), /Version two/)
  const replaced = await f.find('demo')
  assert.equal(replaced.enabled, false)
  assert.equal(replaced.libraryId, second.id)
  assert.deepEqual(disabledSkills(), new Set(['demo']))

  assert.deepEqual(await localSkills('remove', { name: 'demo', revision: replaced.revision }), { status: 'ok' })
  assert.deepEqual(disabledSkills(), new Set())
  // A later skill with the same name starts on.
  f.skill(f.skills, 'demo')
  assert.equal((await f.find('demo')).enabled, true)
})

test('damaged on/off state is an error, never a silent "all on"', async t => {
  const f = fixture(t)
  f.skill(f.skills, 'demo')
  const on = await f.find('demo')
  assert.deepEqual(await localSkills('toggle', { name: 'demo', revision: on.revision, enabled: false }), { status: 'ok' })
  const off = await f.find('demo')
  const file = join(f.home, 'skill-state', 'disabled.json')
  for (const text of ['{', '[]', '{"version":2,"disabled":[]}', '{"version":1,"disabled":["demo"],"extra":1}',
    '{"version":1,"disabled":[""]}', '{"version":1}', '']) {
    writeFileSync(file, text)
    assert.throws(() => disabledSkills())
    assert.throws(() => skillRevisions())
    assert.equal((await localSkills('list', {})).status, 'damaged')
    assert.equal((await localSkills('toggle', { name: 'demo', revision: off.revision, enabled: true })).status, 'damaged')
    assert.equal((await localSkills('remove', { name: 'demo', revision: off.revision })).status, 'damaged')
    assert.equal((await localSkills('compare', { name: 'demo', revision: off.revision })).status, 'damaged')
    assert.equal(readFileSync(file, 'utf8'), text)
    assert.equal(existsSync(join(f.skills, 'demo')), true)
  }
  rmSync(file)
  mkdirSync(file)
  assert.throws(() => disabledSkills())
  assert.equal((await localSkills('list', {})).status, 'damaged')
  rmSync(file, { recursive: true })
  // Reached through a link, the state folder is refused as well.
  const state = join(f.home, 'skill-state')
  const elsewhere = join(f.dir, 'elsewhere')
  mkdirSync(elsewhere)
  rmSync(state, { recursive: true })
  symlinkSync(elsewhere, state, 'junction')
  assert.throws(() => disabledSkills())
  assert.throws(() => skillRevisions())
  assert.equal((await localSkills('list', {})).status, 'unavailable')
})

test('skill revisions list only ordinary folders and change with any edit', async t => {
  const f = fixture(t)
  f.skill(f.skills, 'manual')
  f.write(join(f.skills, 'broken', 'readme.txt'), 'no skill document')
  f.write(join(f.skills, 'loose.txt'), 'not a folder')
  f.skill(f.skills, '.hidden')
  f.skill(f.skills, 'has space')
  const outside = join(f.dir, 'outside')
  f.skill(outside, 'target')
  symlinkSync(join(outside, 'target'), join(f.skills, 'linked'), 'junction')
  const stateBefore = existsSync(join(f.home, 'skill-state'))

  const first = skillRevisions()
  assert.deepEqual(first.map(i => i.name), ['broken', 'has space', 'manual'])
  assert.ok(first.every(i => /^[a-f0-9]{64}$/.test(i.revision) && i.enabled))
  assert.equal(existsSync(join(f.home, 'skill-state')), stateBefore)
  assert.deepEqual(skillRevisions(), first)

  f.write(join(f.skills, 'manual', 'references', 'new.txt'), 'new')
  const second = skillRevisions()
  assert.notEqual(second.find(i => i.name === 'manual')!.revision, first.find(i => i.name === 'manual')!.revision)
  assert.equal(second.find(i => i.name === 'broken')!.revision, first.find(i => i.name === 'broken')!.revision)

  // A link is listed for the owner but cannot be toggled.
  const linked = await f.find('linked')
  assert.equal(linked.enabled, true)
  assert.equal((await localSkills('toggle', { name: 'linked', revision: linked.revision, enabled: false })).status,
    'invalid')
})
