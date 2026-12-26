import assert from 'node:assert/strict'
import test from 'node:test'
import { engine } from './fixture.ts'
import { manageConnection } from '../../src/connection-management.ts'
import { hash } from '../../src/state.ts'

test('manager reviews labels without retiring grants or interrupting a running worker', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const other = await f.connect()
  const a = await c.add('reader',[])
  await a.ok('pc_read',{path:'.'})
  const worker = a.worker()
  const before = await f.list('connections')
  const grants = await f.list('grants')
  const key = hash(c.connection).slice(0,12)
  const { baseline } = manageConnection('inspect',{ action:'details',key }) as Record<string,any>
  const change = { action:'relabel', key, baseline, label:'자료_확인' }
  const preview = (label:string) => manageConnection('preview',{ ...change,label }) as Record<string,any>
  assert.equal(preview(other.label).status,'duplicate')
  for (const label of ['','aaaa-2222','private/path',other.connection,'a'.repeat(41)]) assert.equal(preview(label).status,'invalid')
  const plan = preview(change.label)
  assert.equal(plan.previous,c.label)
  assert.equal(plan.label,change.label)
  assert.ok(!JSON.stringify(plan).includes(c.connection))
  const apply = (label:string) => manageConnection('apply',{ ...change,label,revision:plan.revision })
  assert.equal(apply('other').status,'changed')
  assert.equal(apply(change.label).status,'ok')
  assert.equal(apply(change.label).status,'changed')
  before[0].label = change.label
  assert.deepEqual(await f.list('connections'),before)
  assert.deepEqual(await f.list('grants'),grants)
  await a.ok('pc_read',{path:'.'})
  assert.equal(a.worker(),worker)
  await f.run('grant','end',change.label,a.agent)
})

test('relabel changes only a live display label, preserving grants and the same client', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const other = await f.connect()
  const a = await c.add('reader', [])
  await a.ok('pc_read', {path:'.'})
  const before = await f.list('connections')
  const grants = await f.list('grants')
  const rename = (from: string, to: string) => f.run('relabel', c.connection, from, to)
  await assert.rejects(rename(c.label, other.label), /in use|Expected relabel/)
  await assert.rejects(rename(c.label, other.connection), /in use/)
  await assert.rejects(rename('stale', 'production'), /live connection/)
  await rename(c.label, 'production')
  before.find((row: {id:string}) => row.id === c.connection).label = 'production'
  assert.deepEqual(await f.list('connections'),before)
  assert.deepEqual(await f.list('grants'),grants)
  await a.ok('pc_read', {path:'.'})
  await f.run('grant','end','production',a.agent)
  await f.run('revoke',c.connection)
  await assert.rejects(rename('production','changed'), /live connection/)
})
