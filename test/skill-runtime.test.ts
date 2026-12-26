import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { discover } from '@earendil-works/pi-codemode/discovery'
import { listSkillFolders, outsideSkillRoot, prepareSkills, readSkill, reviewSkills } from '../src/worker/skill-runtime.ts'
import type { SkillBundle } from '../src/worker/skill-runtime.ts'

const name = 'notes-tool'
const doc = '\uFEFF---\r\nname: metadata-alias\r\ndescription: >-\r\n  Find notes\r\n  and review them.\r\n---\r\nPrivate body'
function fixture(t: TestContext) {
  const base = mkdtempSync(join(import.meta.dirname, 'mock-skill-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'approved')
  const path = join(root, name)
  function file(relative: string, data: string | Buffer) {
    const target = join(path, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data)
    return target
  }
  file('SKILL.md', doc)
  file('../other/SKILL.md', '---\ndescription: Other skill\n---\nOther private body')
  const source = { root, namespace: 'knowledge', skills: [name] }
  async function prepare() {
    const bundle: SkillBundle = JSON.parse(JSON.stringify(await prepareSkills(source)))
    const entry = bundle.entries[0]!
    async function read(args: Record<string, unknown> = {}) {
      const result = await readSkill(bundle, entry, args)
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 24576)
      return result as Record<string, any>
    }
    return { entry, bundle, read }
  }
  return { base, root, path, source, file, prepare }
}

test('skill wizard lists direct, non-linked documents and keeps its output outside the resource tree', async t => {
  const f = fixture(t)
  f.file('../.hidden/SKILL.md', 'excluded')
  f.file('../nested/sub/SKILL.md', 'excluded')
  const outside = f.file('../../outside/SKILL.md', 'excluded')
  const linked = join(f.root, 'linked')
  mkdirSync(linked)
  linkSync(outside, join(linked, 'SKILL.md'))
  symlinkSync(dirname(outside), join(f.root, 'junction'), 'junction')
  assert.deepEqual(listSkillFolders(f.root), [name, 'other'])
  const alias = join(f.base, 'alias')
  symlinkSync(f.root, alias, 'junction')
  assert.throws(() => listSkillFolders(alias), { code: 'refused_path' })
  assert.throws(() => listSkillFolders('.'), { code: 'refused_path' })
  assert.equal(outsideSkillRoot(f.root, join(f.base, 'out.json')), true)
  assert.equal(outsideSkillRoot(f.root, join(f.path, 'out.json')), false)
  assert.throws(() => outsideSkillRoot(f.root, join(alias, name, 'out.json')), { code: 'refused_path' })
})

test('pinned skills enforce the reviewed list, hints and file hashes for every page', async t => {
  const f = fixture(t)
  const path = 'references/guide.md'
  f.file(path, '가'.repeat(30000))
  const { bundle, read } = await f.prepare()
  reviewSkills(bundle, true)
  f.file('references/new.md', 'added')
  f.file('agents/openai.yaml', 'dependencies:\n  tools:\n    - type: mcp\n      value: later\n')
  const main = await read()
  assert.deepEqual(main.mcp, [])
  assert.deepEqual(main.files.map((file: any) => file.path), [path])
  assert.deepEqual((await read({ list: true })).files, main.files)
  await assert.rejects(read({ path: 'references/new.md' }), { code: 'refused_path' })
  await assert.rejects(read({ path: 'references\\new.md' }), { code: 'refused_path' })
  const page = await read({ path, version: main.files[0].version })
  assert.ok(page.nextCursor)
  assert.ok((await read({ path, cursor: page.nextCursor })).text.length)
  f.file(path, '나'.repeat(30000))
  await assert.rejects(read({ path, cursor: page.nextCursor }), { code: 'changed' })
  await assert.rejects(read({ path }), { code: 'changed' })
})

test('skill review tracks metadata without copying resources and rejects stale documents', async t => {
  const f = fixture(t)
  f.file('references/guide.md', 'original-resource')
  f.file('references/secret.txt', 'excluded')
  f.file('agents/openai.yaml', 'dependencies:\n  tools:\n    - type: mcp\n      value: demo\n      url: excluded\n')
  const { bundle } = await f.prepare()
  const [first] = reviewSkills(bundle)
  assert.equal(first!.text, doc)
  assert.deepEqual(first!.mcp, ['demo'])
  assert.deepEqual(first!.files, ['references/guide.md'])
  assert.doesNotMatch(JSON.stringify(first), /original-resource|excluded|secret.txt|mock-skill-/)
  f.file('references/guide.md', 'modified')
  assert.notEqual(reviewSkills(bundle)[0]!.revision, first!.revision)
  f.file('SKILL.md', 'changed')
  assert.throws(() => reviewSkills(bundle), { code: 'changed' })
  f.file('SKILL.md', 'x'.repeat(4 * 1024 * 1024 + 1))
  const oversized = await f.prepare()
  assert.throws(() => reviewSkills(oversized.bundle), { code: 'too_large' })
})

test('catalog exposes descriptions only, names come from folders and references are read on demand', async t => {
  const f = fixture(t)
  const catalog = await prepareSkills({ ...f.source, skills: [name, 'other'] })
  assert.deepEqual(catalog.entries.map(e => e.name), [name, 'other'])
  assert.equal(new Set(catalog.entries.map(e => e.summary)).size, 1)
  assert.equal(catalog.entries[0]!.description, 'Find notes and review them.')
  const index = JSON.stringify(catalog.entries)
  assert.doesNotMatch(index, /mock-skill-|Private body|metadata-alias/)
  assert.match(String(discover({ tools: catalog.entries, namespaces: [] }, 'api', [{ query: 'review' }])), /notes_tool/)
  const { read } = await f.prepare()
  f.file('references/guide.md', '참고')
  f.file('scripts/demo.js', 'throw Error("must not execute")')
  f.file('assets/data.bin', Buffer.from([0, 255]))
  f.file('agents/openai.yaml', 'dependencies:\n  tools:\n    - type: "mcp"\n      value: "local-helper"\n      url: "opaque"\n')
  const page = await read()
  assert.equal(page.text, doc)
  assert.equal(page.nextCursor, null)
  assert.deepEqual(page.mcp, ['local-helper'])
  assert.deepEqual(page.files.map((x: any) => x.path), ['assets/data.bin', 'references/guide.md', 'scripts/demo.js'])
  assert.doesNotMatch(JSON.stringify(page), /must not execute|opaque|참고/)
  const { path, version } = page.files[1]
  assert.equal((await read({ path, version })).text, '참고')
  assert.match((await read({ path: 'scripts/demo.js' })).text, /^throw/)
  await assert.rejects(read({ path: 'assets/data.bin' }), { code: 'not_text' })
  await assert.rejects(read({ execute: true }), { code: 'invalid' })
})

test('denies unapproved folders, links, non-resource names, hidden and sensitive files', async t => {
  const f = fixture(t)
  const outside = f.file('../../outside/report.md', 'outside')
  const secret = ['.env', 'credentials.json', 'foo.key', 'my-token.txt', 'id_ed25519', '.git/config', 'private/x']
  for (const path of secret) f.file('references/' + path, 'excluded')
  f.file('references/safe.md', 'allowed')
  f.file('misc.md', 'other')
  symlinkSync(dirname(outside), join(f.path, 'references', 'alias'), 'junction')
  linkSync(outside, join(f.path, 'references', 'hard.md'))
  const { read, bundle, entry } = await f.prepare()
  assert.deepEqual((await read({ list: true })).files.map((x: any) => x.path), ['references/safe.md'])
  for (const path of [...secret.map(s => 'references/' + s), '../other/SKILL.md', 'misc.md', outside, 'C:/foo',
    'references/hard.md', 'references/alias/report.md', 'references/../misc.md', 'references//safe.md', 'references/safe.md:alt']) {
    await assert.rejects(read({ path }), { code: 'refused_path' })
  }
  await assert.rejects(readSkill(bundle, { ...entry, name: 'other' }, {}), { code: 'refused_path' })
  await assert.rejects(readSkill(bundle, { ...entry, namespace: 'other' }, {}), { code: 'refused_path' })
  await assert.rejects(prepareSkills({ ...f.source, root: '.' }), { code: 'refused_path' })
  await assert.rejects(prepareSkills({ ...f.source, skills: ['../other'] }), { code: 'refused_path' })
  const alias = join(f.base, 'alias')
  symlinkSync(f.root, alias, 'junction')
  await assert.rejects(prepareSkills({ ...f.source, root: alias }), { code: 'refused_path' })
})

test('changed documents, changed resources and substituted skill folders invalidate previous observations', async t => {
  const f = fixture(t)
  const path = 'references/data.txt'
  f.file(path, 'a'.repeat(50000))
  const { read } = await f.prepare()
  const first = await read({ path })
  await assert.rejects(read({ cursor: first.nextCursor }), { code: 'changed' })
  await assert.rejects(read({ path, cursor: 'no' }), { code: 'invalid' })
  await setTimeout(30) // the same size within one tick of the file clock would look unchanged
  f.file(path, 'b'.repeat(50000))
  await assert.rejects(read({ path, version: first.version }), { code: 'changed' })
  await assert.rejects(read({ path, cursor: first.nextCursor }), { code: 'changed' })
  f.file('SKILL.md', 'different')
  await assert.rejects(read({ path }), { code: 'changed' })
  const next = await f.prepare()
  renameSync(f.path, f.path + '-old')
  f.file('SKILL.md', 'different')
  await assert.rejects(next.read(), { code: 'changed' })
})

test('Unicode text and resource lists round trip across bounded, versioned pages', async t => {
  const f = fixture(t)
  const text = ('한😀\n\t"\\').repeat(15000)
  f.file('SKILL.md', doc + text)
  f.file('assets/한.txt', text)
  for (let i = 0; i < 250; i++) f.file('references/' + i + '.md', 'line')
  const { read } = await f.prepare()
  for (const [path, expected] of [['SKILL.md', doc + text], ['assets/한.txt', text]]) {
    const first = await read({ path })
    const pages = [first.text]
    let cursor = first.nextCursor
    while (cursor) {
      const page = await read({ path, cursor })
      assert.equal(page.version, first.version)
      pages.push(page.text)
      assert.notEqual(page.nextCursor, cursor)
      cursor = page.nextCursor
    }
    assert.ok(pages.length > 3)
    assert.equal(pages.join(''), expected)
  }
  const first = await read()
  const paths = [...first.files]
  let cursor = first.nextListCursor
  assert.ok(cursor)
  while (cursor) {
    const page = await read({ list: true, cursor })
    paths.push(...page.files)
    cursor = page.nextCursor
  }
  assert.equal(new Set(paths.map(x => x.path)).size, 251)
  assert.equal(paths.length, 251)
  f.file('assets/extra.md', 'changed')
  await assert.rejects(read({ list: true, cursor: first.nextListCursor }), { code: 'changed' })
})

test('revalidate path components at read time and do not publish host errors or optional metadata', async t => {
  const f = fixture(t)
  f.file('agents/openai.yaml', Buffer.from([0, 255]))
  f.file('references/empty.txt', '')
  f.file('references/bad.txt', Buffer.from([0xc0, 0x80]))
  const { read } = await f.prepare()
  assert.deepEqual((await read()).mcp, [])
  const empty = await read({ path: 'references/empty.txt' })
  assert.equal(empty.text, '')
  assert.equal(empty.nextCursor, null)
  await assert.rejects(read({ path: 'references/bad.txt' }), { code: 'not_text' })
  const dir = join(f.path, 'references')
  renameSync(dir, dir + '-old')
  symlinkSync(dir + '-old', dir, 'junction')
  await assert.rejects(read({ path: 'references/empty.txt' }), { code: 'refused_path' })
  assert.deepEqual((await read({ list: true })).files, [])
  await assert.rejects(read({ path: 'assets/absent' }), err => {
    assert.doesNotMatch(JSON.stringify(err), /mock-skill-|[A-Z]:/i)
    return true
  })
})
