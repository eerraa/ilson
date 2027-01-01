import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manage } from '../../src/catalog-management.ts'
import { wizard } from '../../src/catalog-wizard.ts'
import { cli } from '../../src/cli.ts'
import { hash, openDatabase, type Ceiling } from '../../src/state.ts'
import { dispatch } from '../../src/worker/catalog-bridge.ts'
import { entriesOf, grantedRoutes, type Manifest } from '../../src/worker/catalog-binding.ts'

test('manager binds only the reviewed connection, catalog and skill bytes without retiring grants', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-review-'))
  const previous = process.env.ILSON_HOME
  process.env.ILSON_HOME = join(root, 'home')
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const db = openDatabase()
  try {
    const id = 'synthetic-owner'
    const key = hash(id).slice(0, 12)
    const ceiling: Ceiling = { commands:'named', folders:[], write:false,
      programs:[{ name:'catalog-decoy', path:process.execPath, args:[] }] }
    db.exec("INSERT INTO clients VALUES ('test','test','[]','none',NULL)")
    const add = db.prepare("INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES (?, 'test', 'test', ?, ?, ?)")
    add.run(id, JSON.stringify(ceiling), 0, 1)
    add.run('inactive', JSON.stringify(ceiling), 0, 0)
    const folder = join(root, 'skills', 'sample')
    mkdirSync(join(folder, 'references'), { recursive:true })
    writeFileSync(join(folder, 'SKILL.md'), 'Demo')
    const resource = join(folder, 'references', 'readme.md')
    writeFileSync(resource, 'one')
    const source = { root: join(root, 'skills'), namespace:'demo' }
    const base = { key, label:'manuals' }
    async function prepare(replacing: boolean) {
      const result = await wizard('skills-review', { ...base, replacing, source, selected:['sample'] })
      if (!('json' in result) || typeof result.json !== 'string' || !('digest' in result) ||
          typeof result.digest !== 'string') throw Error('Expected manifest')
      const file = join(root, replacing ? 'new.json' : 'old.json')
      writeFileSync(file, result.json)
      return { ...base, file, digest: result.digest, action: replacing ? 'replace' : 'add' }
    }
    const initial = await prepare(false)
    const remove = { ...base, action:'remove' }
    const policy = () => JSON.parse(String(db.prepare('SELECT ceiling FROM connections WHERE id=?').get(id)!.ceiling)) as Ceiling
    const preview = async (input: object) => {
      const result = await manage('preview', input)
      assert.equal(result.status, 'ok')
      if (!('revision' in result)) throw Error('Missing revision')
      assert.doesNotMatch(JSON.stringify(result), /synthetic-owner|SKILL\.md|references|[\\/]/)
      return result
    }
    assert.deepEqual(await manage('preview', { ...remove, label:'decoy' }), { status:'missing' })
    assert.deepEqual(await manage('preview', { ...initial, key:hash('inactive').slice(0,12) }), { status:'inactive' })
    assert.deepEqual(await manage('preview', { ...initial, label:'decoy' }), { status:'duplicate' })
    const plan = await preview(initial)
    assert.deepEqual(plan.changes?.map(c => [c.change, c.changeCode, c.kind, c.kinds]),
      [['추가', 'added', '스킬 · 자료 1개 고정', [{ code:'skill-fixed', files:1 }]]])
    db.exec("UPDATE connections SET label='renamed' WHERE activated")
    assert.deepEqual(await manage('apply', { ...initial, revision:plan.revision }), { status:'stale' })
    assert.deepEqual(policy(), ceiling)
    const apply = async (input: object) => manage('apply', { ...input, revision:(await preview(input)).revision })
    assert.deepEqual(await apply(initial), { status:'ok' })
    assert.deepEqual(await manage('preview', initial), { status:'duplicate' })
    const registered = policy()
    const catalog = registered.programs[1]!
    assert.deepEqual(grantedRoutes({ commands:'named', programs:[catalog] }).map(r => r.entry.name), ['sample'])
    const request = JSON.stringify({ namespace:'demo', name:'sample', input:{ path:'references/readme.md' } })
    const args = [...catalog.args.slice(1), request]
    assert.equal((await dispatch(args) as {text:string}).text, 'one')
    writeFileSync(resource, 'two')
    await assert.rejects(dispatch(args), { code:'changed' })
    const next = await prepare(true)
    const diff = await preview(next)
    assert.equal(diff.changes?.[0]?.change, '변경')
    assert.match(diff.changes?.[0]?.kind ?? '', /자료 변경/)
    // Codes beside the Korean text let the manager app show either language without parsing it.
    assert.equal(diff.changes?.[0]?.changeCode, 'changed')
    assert.deepEqual(diff.changes?.[0]?.reasons, ['data'])
    assert.deepEqual(diff.changes?.[0]?.kinds, [{ code:'skill-fixed', files:1 }])
    assert.equal(diff.changes?.[0]?.kind, '스킬 · 자료 1개 고정  ·  자료 변경')
    assert.deepEqual((await preview(remove)).changes?.map(c => [c.change, c.changeCode, c.reasons.length]), [['제거', 'removed', 0]])
    assert.deepEqual(await manage('apply', { ...next, revision:plan.revision }), { status:'stale' })
    const pending = await preview(remove)
    db.prepare("INSERT INTO grants VALUES (?, 'past','project','1','2',0,'named',?,1,2,1,'expired',0)")
      .run(id, JSON.stringify([catalog.name]))
    const grants = () => db.prepare('SELECT * FROM grants').all()
    const before = grants()
    assert.deepEqual(await manage('apply', { ...remove, revision:pending.revision }), { status:'in-use' })
    assert.deepEqual(await manage('apply', { ...next, revision:diff.revision }), { status:'in-use' })
    assert.deepEqual(grants(), before)
    assert.deepEqual(policy(), registered)
    assert.match(await cli(['inventory', '--json']), /manuals/)
  } finally { db.close() }
})

test('format 2 refuses a missing snapshot even for otherwise valid skill records', () => {
  const manifest: Manifest = { format:2, servers:[], bundles:[{ entries:[], root:'', rootId:'',
    skills:[{ name:'sample', document:'demo', id:'id' }] }] }
  assert.throws(() => entriesOf(manifest), /pinned skill/)
})
