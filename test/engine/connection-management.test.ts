import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { manageConnection } from '../../src/connection-management.ts'
import { manageGrant } from '../../src/grant-management.ts'
import { hash, openDatabase, requestId } from '../../src/state.ts'
import { taskSnapshot } from '../../src/task-monitor.ts'
import { engine, long, read, until } from './fixture.ts'
import { callback, registration, setup, verifier } from '../fixture.ts'
import { mcpCall } from '../mcp-call.ts'

const inspect = () => manageConnection('inspect', { action:'inspect' }) as Record<string, any>
const preview = (input: object) => manageConnection('preview', input) as Record<string, any>
const apply = (input: object, revision = preview(input).revision) =>
  manageConnection('apply', { ...input, revision }) as Record<string, any>
const open = { action:'open' }

test('review binds to a connection, all grant changes and live tasks, then interrupts only its own worker', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const first = await f.connect()
  const other = await f.connect()
  const a = await first.add('reader')
  const b = await other.add('reader')
  await b.ok('pc_read', read)
  const key = hash(first.connection).slice(0,12)
  const revoke = { action:'revoke', key }
  const details = { action:'details', key }
  const tokens = (id: string) => {
    const db = openDatabase()
    try { return db.prepare('SELECT kind FROM tokens WHERE connection=? ORDER BY kind').all(id) }
    finally { db.close() }
  }
  const before = tokens(other.connection)
  assert.equal(before.length, 2)
  const initial = preview(revoke)
  assert.equal(initial.status,'ok')
  assert.deepEqual(initial.folders,[f.project])
  assert.equal(initial.connection.grants.length,1)
  assert.equal(manageConnection('apply',details).status,'invalid')
  assert.equal(manageConnection('apply',revoke).status,'invalid')
  assert.equal(preview({ ...revoke, key:first.connection }).status,'invalid')
  assert.equal(preview({ ...revoke, key:hash('absent').slice(0,12) }).status,'changed')
  assert.equal(apply({ ...revoke,key:hash(other.connection).slice(0,12) },initial.revision).status,'changed')
  await first.add('second',[])
  assert.equal(apply(revoke,initial.revision).status,'changed')
  await a.ok('pc_read',read)
  const noJob = preview(revoke)
  const job = await a.ok('pc_exec', long('private-op'))
  await until(() => taskSnapshot().tasks.some(task => task.connection === key && task.result === 'running'))
  assert.equal(apply(revoke,noJob.revision).status,'changed')
  const review = preview(revoke)
  assert.equal(review.tasks.length,1)
  assert.equal(review.tasks[0].tool,'pc_exec')
  assert.equal(review.tasks[0].agent,'reader')
  assert.equal(review.available,true)
  const owner = manageConnection('inspect',details) as Record<string, any>
  assert.deepEqual(owner.grants.map((g: any) => [g.agent,g.status,g.root,g.write,g.commands,g.running,g.reason]),
    [['reader','issued',f.project,true,'all',1,null],['second','issued',f.project,false,'none',0,null]])
  // The general inventory still never carries a grant folder.
  assert.ok(!JSON.stringify(owner.connection).includes(f.project))
  const visible = JSON.stringify([review,owner])
  for (const value of [job.job,first.connection,other.connection,'private-op','setTimeout',process.execPath,
    taskSnapshot().tasks[0]!.key!, 'token_hash','journal','incarnation']) assert.ok(!visible.includes(value))
  assert.equal(tokens(first.connection).length,2)
  const pending = a.call('pc_job',{ job:job.job,waitSeconds:60 })
  await until(() => !!a.worker()?.calls.values().next().value?.sent)
  assert.equal(apply(revoke,review.revision).applied,true)
  assert.equal((await pending).error.code,'denied')
  await until(() => !a.worker())
  assert.deepEqual(tokens(first.connection),[])
  assert.deepEqual(tokens(other.connection),before)
  await b.ok('pc_read', read)
  assert.equal(apply(revoke,review.revision).status,'changed')
  const after = manageConnection('inspect',details) as Record<string, any>
  assert.equal(after.connection.state,'revoked')
  assert.deepEqual(after.connection.grants.map((g: any) => g.status),['ended','ended'])
  assert.deepEqual(after.grants.map((g: any) => g.reason),['revoked','revoked'])
})

test('inactive approval can be withdrawn without working configuration or a live server', async t => {
  const { f, first, approve } = await fixture(t)
  const key = apply(approve).connection
  const revoke = { action:'revoke',key }
  const detail = manageConnection('inspect',{ action:'details',key }) as Record<string,any>
  assert.equal(preview({ action:'scope',key,baseline:detail.baseline,folders:[],write:false,commands:'none' }).status,'changed')
  const initial = preview(revoke)
  assert.equal(initial.connection.state,'inactive')
  assert.equal(initial.client,'—')
  assert.equal(await first.status(),'approved')
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  writeFileSync(join(f.home,'config.json'),'{broken')
  const review = preview(revoke)
  assert.equal(review.available,false)
  assert.deepEqual(review.tasks,[])
  assert.equal(apply(revoke,review.revision).applied,true)
  assert.equal(preview(revoke).status,'changed')
  assert.equal((manageConnection('inspect',{ action:'details',key }) as Record<string,any>).connection.state,'revoked')
})

test('withdrawal before activation prevents completion of a synthetic sign-in', async t => {
  const { first, approve } = await fixture(t)
  const key = apply(approve).connection
  assert.equal(apply({ action:'revoke', key }).applied,true)
  assert.equal(await first.status(),'denied')
  assert.notEqual((await first.complete()).status,302)
})

async function fixture(t: TestContext) {
  const f = await setup(t, false, undefined, { shells:{ powershell:null, bash:null } }, false, Date.now)
  const folder = join(f.root, 'documents')
  mkdirSync(folder)
  assert.equal(apply(open).applied, true)
  const result = await f.post('/register', JSON.stringify({ ...registration, client_name:'private/path',
    token_endpoint_auth_method:'none' }), { 'Content-Type':'application/json' })
  assert.equal(result.status, 201)
  const { client_id } = await result.json() as { client_id:string }
  const start = () => f.attempt(client_id)
  const first = await start()
  const approve = { action:'approve', label:'demo', folders:[folder], commands:'none', write:false, key:first.request }
  return { f, start, first, approve, folder, client_id }
}

test('one standalone session from multi-root approval through agent use, rename, scope reduction and withdrawal', async t => {
  const { f, first, approve, folder, client_id } = await fixture(t)
  const extra = join(f.root,'second')
  mkdirSync(extra)
  writeFileSync(join(folder,'sample.txt'),'first')
  writeFileSync(join(extra,'sample.txt'),'second')
  const key = apply({ ...approve,folders:[folder,extra] }).connection
  const details = () => manageConnection('inspect',{ action:'details',key }) as Record<string,any>
  assert.equal(details().connection.state,'inactive')
  const redirect = await first.complete()
  assert.equal(redirect.status,302)
  const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!
  const result = await f.form({ client_id, grant_type:'authorization_code', code, redirect_uri:callback, code_verifier:verifier })
  assert.equal(result.status,200)
  const { access_token } = await result.json() as { access_token:string }
  assert.equal(details().connection.state,'active')
  const read = async (agent:string) => {
    const response = await f.mcp(access_token,mcpCall('tools/call',{ name:'pc_read', arguments:{ agent,path:'sample.txt' } }))
    assert.equal(response.status,200)
    const rpc = await response.json() as Record<string,any>
    return JSON.parse(rpc.result.content[0].text)
  }
  assert.equal((await read('reader')).error.code,'denied')
  for (const [agent,path] of [['reader',folder],['other',extra]] as const) {
    const add = { action:'add',key,agent,folder:path,write:false,commands:'none',hours:1,programs:[],catalogs:[] }
    const plan = manageGrant('preview',add)
    assert.ok('revision' in plan && plan.revision)
    assert.equal(manageGrant('apply',{ ...add,revision:plan.revision }).status,'ok')
  }
  assert.equal((await read('reader')).text,'first')
  assert.equal((await read('other')).text,'second')
  assert.equal(apply({ action:'relabel',key,baseline:details().baseline,label:'검토' }).applied,true)
  assert.equal((await read('other')).text,'second')
  const scope = { action:'scope',key,baseline:details().baseline,folders:[folder],write:false,commands:'none' }
  const review = preview(scope)
  assert.equal(review.affected.length,1)
  assert.equal(review.affected[0].agent,'other')
  assert.equal(apply(scope,review.revision).applied,true)
  assert.equal((await read('other')).error.code,'denied')
  assert.equal((await read('reader')).text,'first')
  assert.equal(apply({ action:'revoke',key }).applied,true)
  assert.equal(details().connection.state,'revoked')
  assert.equal((await f.mcp(access_token)).status,401)
})

test('address review preserves unknown settings, rejects stale config, malformed origins and hidden fields', t => {
  const home = mkdtempSync(join(tmpdir(), 'ilson-address-'))
  const previous = process.env.ILSON_HOME
  process.env.ILSON_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(home,{ recursive:true, force:true })
  })
  openDatabase().close()
  const file = join(home, 'config.json')
  const address = { action:'address', address:'https://example.org/' }
  assert.equal(inspect().configured,false)
  assert.equal(preview(open).status,'unavailable')
  for (const value of ['http://example.org','https://example.org/mcp','https://example.org?private','https://name@example.org'])
    assert.equal(preview({ action:'address',address:value }).status,'address')
  const plan = preview(address)
  assert.ok(plan.revision)
  assert.equal(existsSync(file),false)
  const original = { port:51721, custom:'private', redirectHosts:['example.org'] }
  writeFileSync(file,JSON.stringify(original))
  assert.equal(apply(address,plan.revision).status,'stale')
  assert.equal(apply(address).applied,true)
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{ ...original, publicUrl:'https://example.org' })
  assert.doesNotMatch(JSON.stringify(inspect()),/private|redirectHosts/)
  assert.equal(inspect().endpoint,'https://example.org/mcp')
  assert.equal(preview({ ...address,replace:true }).status,'invalid')
  writeFileSync(file,'{broken')
  assert.equal(preview(address).status,'config')
  assert.equal(readFileSync(file,'utf8'),'{broken')
})

test('synthetic approval is bound to the request and exact folder, whatever else is waiting, with no grant or activation', async t => {
  const { f, first, approve, folder, start } = await fixture(t)
  const initial = preview(approve)
  // A manual pairing may start without folders: an empty scope, no workspace and no grant.
  const empty = preview({ ...approve,folders:[] })
  assert.equal(empty.status,'ok')
  assert.deepEqual([empty.folders,empty.policy,empty.autoWorkspace],[[],null,false])
  assert.notEqual(empty.revision,initial.revision)
  assert.equal(preview({ ...approve,folders:[],fullAccess:true,write:true,commands:'all' }).status,'invalid')
  assert.equal(preview({ ...approve,folders:[folder,folder] }).status,'duplicateFolder')
  const secondary = join(f.root,'secondary')
  mkdirSync(secondary)
  const multiple = { ...approve,folders:[folder,secondary] }
  assert.deepEqual(preview(multiple).folders,multiple.folders)
  assert.equal(apply(multiple,initial.revision).status,'stale')
  assert.equal(initial.status,'ok')
  assert.equal(initial.target.host,'example.com')
  assert.equal(initial.target.client,'—')
  assert.equal(await first.status(),'pending')
  const other = await start()
  const review = preview(approve)
  assert.equal(review.revision,initial.revision)
  assert.notEqual(first.number,other.number)
  assert.deepEqual(inspect().items.map((i:any) => [i.key,i.number]),[[first.request,first.number],[other.request,other.number]])
  const visible = JSON.stringify([inspect(),review])
  for (const value of [first.secret,other.secret,'private/path','192.0.2.1','/callback','challenge','attempt_hash'])
    assert.ok(!visible.includes(value))
  assert.equal(apply({ ...approve, key:other.request },review.revision).status,'stale')
  assert.equal(apply({ ...approve, write:true },review.revision).status,'stale')
  assert.equal(apply({ ...approve, label:'different' },review.revision).status,'stale')
  renameSync(folder, folder+'-old')
  mkdirSync(folder)
  assert.equal(apply(approve,review.revision).status,'stale')
  assert.equal((await f.list('connections')).length,0)
  assert.equal(apply(approve).applied,true)
  assert.equal(await first.status(),'approved')
  assert.equal(await other.status(),'denied')
  assert.equal(inspect().until,null)
  assert.notEqual(apply(approve,review.revision).status,'ok')
  const [row] = await f.list('connections')
  assert.equal(row.activated,false)
  assert.equal(row.ceiling.write,false)
  assert.equal(row.ceiling.commands,'none')
  assert.deepEqual(await f.list('grants'),[])
  assert.equal(apply(open).applied,true)
  const duplicate = await start()
  assert.equal(preview({ ...approve,key:duplicate.request }).status,'duplicate')
  assert.equal((await f.list('connections')).length,1)
})

test('single denial, closure and expiry never authorize another pending request', async t => {
  const { f, first, approve, start } = await fixture(t)
  assert.equal(preview({ ...approve,folders:[f.home] }).status,'folder')
  assert.equal(preview({ ...approve,commands:'all' }).status,'write')
  assert.equal(preview({ ...approve,commands:'named' }).commands,'named')
  assert.equal(preview({ ...approve,commands:'all',write:true }).commands,'all')
  assert.equal(preview({ ...approve,key:first.number }).status,'invalid')
  assert.equal(preview({ ...approve,key:hash('absent') }).status,'invalid')
  assert.equal(preview({ ...approve,key:requestId('absent') }).status,'request')
  assert.equal(preview({ action:'address',address:'https://example.org' }).status,'running')
  assert.equal(preview(open).status,'stale')
  // In the last minute it opens again for the full time and the waiting request stays, within the life of its sign-in.
  const db = openDatabase()
  try {
    const life = () => Number(db.prepare("SELECT expires FROM attempts WHERE status='pending'").get()!.expires), ends = life()
    const left = (ms: number) => db.prepare("UPDATE numbers SET value=? WHERE name='enroll_until'").run(Date.now() + ms)
    left(70_000)
    assert.equal(preview(open).status,'stale')
    left(60_000)
    const { revision } = preview(open)
    assert.equal(apply(open,revision).applied,true)
    assert.ok(inspect().until > Date.now() + 290_000)
    assert.equal(inspect().items[0].key,first.request)
    assert.equal(await first.status(),'pending')
    assert.equal(life(),ends)
    assert.equal(apply(open,revision).status,'stale')
  } finally { db.close() }
  assert.equal(manageConnection('apply',approve).status,'invalid')
  const plan = preview(approve)
  const expired = inspect().until + 1
  assert.notEqual(manageConnection('apply',{ ...approve,revision:plan.revision },() => expired).status,'ok')
  const deny = { action:'deny',key:plan.target.key }
  const other = await start()
  const close = { action:'close' }
  const before = preview(close)
  assert.equal(before.count,2)
  assert.equal(apply(deny).applied,true)
  assert.equal(await first.status(),'denied')
  assert.equal(await other.status(),'pending')
  assert.equal(apply(close,before.revision).status,'stale')
  writeFileSync(join(f.home,'config.json'),'{broken')
  assert.equal(inspect().invalid,true)
  assert.equal(preview({ ...approve,key:other.request }).status,'config')
  assert.equal(apply(close).applied,true)
  assert.equal(await other.status(),'denied')
  assert.deepEqual(await f.list('connections'),[])
})

test('the window offers a free name and the access chosen last', async t => {
  const { f, first, approve, start } = await fixture(t)
  const offered = (name?: string) => {
    const { name:free, access } = manageConnection('inspect',{ action:'inspect',...(name === undefined ? {} : { name }) }) as Record<string,any>
    return [free,access]
  }
  assert.deepEqual(offered(),['dot1','full'])
  const names = () => (manageConnection('inspect',{ action:'inspect' }) as Record<string,any>).names
  assert.deepEqual([names().length,names()[0],names()[98]],[99,'dot1','dot99'])
  assert.deepEqual(offered('work_2'),['work_2','full'])
  for (const bad of ['','two words','<b>','x'.repeat(41),'0'.repeat(32)]) assert.deepEqual(offered(bad),['dot1','full'])
  assert.equal(apply({ ...approve,label:'dot1',preset:'read' }).applied,true)
  assert.deepEqual(offered(),['dot2','read'])
  assert.deepEqual([names().length,names()[0]],[98,'dot2'])
  assert.deepEqual(offered('dot1'),['dot2','read'])
  // Denied or refused requests leave the choice alone, a manual one is remembered as such.
  assert.equal(await first.status(),'approved')
  apply(open)
  const denied = await start()
  assert.equal(apply({ action:'deny',key:denied.request }).applied,true)
  const next = await start()
  assert.equal(preview({ ...approve,key:next.request,label:'dot1',preset:'auto' }).status,'duplicate')
  assert.deepEqual(offered(),['dot2','read'])
  assert.equal(apply({ ...approve,key:next.request,label:'dot2' }).applied,true)
  assert.deepEqual(offered(),['dot3','manual'])
  assert.equal((await f.list('connections')).length,2)
})
