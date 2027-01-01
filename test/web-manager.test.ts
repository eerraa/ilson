import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, request, type Server } from 'node:http'
import { listenLocal, managerPort, preferredPort, startWebManager } from '../src/web-manager.ts'
import { hash, openDatabase, transaction } from '../src/state.ts'
import { cli } from '../src/cli.ts'
import { running } from '../src/marks.ts'
import { setSync } from '../src/core/sync-store.ts'
import { registration, setup } from './fixture.ts'
import { enter, ownHome } from './manager-session.ts'
import { engine } from './engine/fixture.ts'

// {} starts it at the owner's usual port. Only the tests about that port do.
async function manager(t: import('node:test').TestContext, idle?: number, options: { port?: number } = { port:0 }) {
  const session = await startWebManager(idle, undefined, options)
  t.after(async () => { session.close(); await session.closed })
  assert.equal(new URL(session.url).hostname, '127.0.0.1')
  const { origin, authorization, access } = await enter(session.url)
  const headers = { origin, authorization, 'content-type': 'application/json' }
  const post = (body: object, extra = {}) => fetch(origin + '/api', {
    // A previous fixture may have just closed a session on the same preferred port.
    method:'POST', headers:{ ...headers, connection:'close', ...extra }, body:JSON.stringify(body),
  })
  const call = async (op: string, step?: string, input?: object) => {
    const res = await post({ op, step, input })
    assert.equal(res.status, 200, op)
    const result = await res.json() as { ok:boolean, value:any }
    assert.equal(result.ok, true)
    return result.value
  }
  const apply = async (op: string, input: object) => {
    const plan = await call(op, 'preview', input)
    assert.equal(plan.status, 'ok')
    assert.equal((await call(op, 'apply', { ...input, revision:plan.revision })).status, 'ok')
  }
  return { session, origin, headers, access, call, post, apply }
}

test('local UI is static and each management session requires its own origin and secret', async t => {
  isolatedHome(t)
  const a = await manager(t), b = await manager(t)
  const response = await fetch(a.origin)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
  assert.ok(!(await response.text()).includes(a.headers.authorization.slice(7)))
  for (const path of ['/api', '/src/cli.ts', '/node.exe', '/config.json', '/%2e%2e%2fpackage.json'])
    assert.equal((await fetch(a.origin + path)).status, 404)
  for (const bad of [{ origin:b.origin }, { authorization:b.headers.authorization }, { origin:'null' },
    { authorization:'' }, { 'sec-fetch-site':'cross-site' }]) {
    assert.equal((await a.post({ op:'close' }, bad)).status, 403)
  }
  const rebound = await new Promise<number | undefined>((resolve, reject) => {
    request(a.origin + '/api', { method:'POST', headers:{ ...a.headers, host:'other.invalid' } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject).end('{"op":"close"}')
  })
  assert.equal(rebound, 403)
  assert.equal((await a.post({ op:'close' }, { 'content-type':'text/plain' })).status, 415)
  assert.equal((await a.post({ op:'cli', args:['up'] })).status, 400)
  assert.equal((await a.post({ op:'connection', step:'exec' })).status, 400)
  const invalid = await a.post({ op:'setHarness', input:{ enabled:'private-value' } })
  assert.equal(invalid.status, 400)
  assert.doesNotMatch(await invalid.text(), /private-value/)
  assert.equal(await a.call('close'), true)
  await a.session.closed
  assert.equal(await b.call('close'), true)
})

test('web enrollment shows the number of the sign-in page and binds decisions to the exact pending request', async t => {
  const f = await setup(t, false, undefined, { shells:{ powershell:null, bash:null } }, false, Date.now)
  const { call } = await manager(t)
  const inspect = () => call('connection', 'inspect', { action:'inspect' })
  const apply = async (input: object) => {
    const plan = await call('connection', 'preview', input)
    assert.equal(plan.status, 'ok')
    return call('connection', 'apply', { ...input, revision:plan.revision })
  }
  assert.equal((await apply({ action:'open' })).applied, true)
  const result = await f.post('/register', JSON.stringify({ ...registration,
    token_endpoint_auth_method:'none' }), { 'Content-Type':'application/json' })
  assert.equal(result.status, 201)
  const { client_id } = await result.json() as { client_id:string }
  const first = await f.attempt(client_id)
  const summary = await inspect()
  assert.deepEqual([summary.items[0].key, summary.items[0].number], [first.request, first.number])
  assert.equal((await apply({ action:'deny', key:summary.items[0].key })).applied, true)
  assert.equal(await first.status(), 'denied')
  const second = await f.attempt(client_id)
  const folder = join(f.root, 'documents')
  mkdirSync(folder)
  const approve = { action:'approve', key:second.request, label:'demo', folders:[folder], commands:'none', write:false }
  // The number is only for the eye: neither the manager nor the CLI takes it, nor a request that is over.
  assert.deepEqual(await call('connection', 'preview', { ...approve, key:second.number }), { status:'invalid' })
  assert.deepEqual(await call('connection', 'preview', { ...approve, key:first.request }), { status:'request' })
  for (const wrong of [second.number, first.request])
    await assert.rejects(f.run('approve', wrong, '--label', 'demo', '--folder', folder), /approvals/)
  assert.equal(await second.status(), 'pending')
  const plan = await call('connection', 'preview', approve)
  assert.equal(plan.status, 'ok')
  const changed = { ...approve, revision:plan.revision, write:true }
  assert.equal((await call('connection', 'apply', changed)).status, 'stale')
  assert.equal(await second.status(), 'pending')
  assert.equal((await apply(approve)).applied, true)
  assert.equal(await second.status(), 'approved')
  assert.equal((await inspect()).until, null)
  assert.equal((await call('inventory'))[0].grants.length, 0)
})

test('web preview, stale apply, grant, RPC and close use the same isolated Ilson home', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const { call, session } = await manager(t)
  assert.equal((await call('status')).router.live, true)
  const [connection] = await call('inventory')
  const { key } = connection
  assert.equal(connection.label, c.label)
  assert.equal((await call('connection', 'inspect', { action:'details', key })).status, 'ok')
  const add = { action:'add', key, agent:'webreader', folder:f.project,
    commands:'none', catalogs:[], programs:[], write:false, hours:1 }
  const review = await call('grant', 'preview', add)
  assert.equal(review.status, 'ok')
  assert.equal((await call('inventory'))[0].grants.length, 0)
  const apply = { ...add, revision:review.revision }
  assert.notEqual((await call('grant', 'apply', { ...apply, write:true })).status, 'ok')
  assert.equal((await call('inventory'))[0].grants.length, 0)
  assert.equal((await call('grant', 'apply', apply)).status, 'ok')
  assert.notEqual((await call('grant', 'apply', apply)).status, 'ok')
  const reader = c.client(add.agent)
  const { folder } = await reader.ok('pc_read', { path:'.' })
  assert.equal(folder, f.project)
  await reader.error('pc_write', { op:'no', path:'blocked.txt', content:'blocked', mode:'create' }, 'denied')
  assert.equal((await call('setHarness', undefined, { enabled:false })).harnessEnabled, false)
  assert.equal((await call('status')).harnessEnabled, false)
  const guide = await call('harnessGuide', 'inspect')
  assert.deepEqual([guide.status, guide.enabled, guide.custom], ['ok', false, false])
  const own = await call('harnessGuide', 'apply', { text:'Report in one line.', baseline:guide.baseline })
  assert.deepEqual([own.status, own.custom, own.text], ['ok', true, 'Report in one line.'])
  assert.equal((await call('harnessGuide', 'apply', { text:null, baseline:guide.baseline })).status, 'changed')
  assert.equal((await call('harnessGuide', 'apply', { text:null, baseline:own.baseline })).custom, false)
  assert.ok(Array.isArray((await call('activity', 'inspect')).rows))
  await call('close')
  await session.closed
  assert.equal((await reader.ok('pc_read', { path:'test.txt' })).text, 'original')
})

test('a reviewed skill stays hidden until the web owner grants its catalog', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const { call, apply } = await manager(t)
  const [{ key }] = await call('inventory')
  const root = join(f.root, 'skills')
  const path = join(root, 'demo', 'SKILL.md')
  mkdirSync(join(root, 'demo'), { recursive:true })
  const skill = '---\ndescription: Prepare invoices.\n---\nRead reviewed data only.'
  writeFileSync(path, skill)
  const base = { key, label:'manuals' }
  const source = { root, namespace:'skills' }
  const list = await call('wizard', 'skills-list', { ...base, source })
  assert.deepEqual(list.names, ['demo'])
  const selection = { ...base, source, selected:list.names }
  const first = await call('wizard', 'skills-review', selection)
  assert.equal(first.status, 'ok')
  const file = join(f.root, 'reviewed.json')
  const checked = { ...selection, revision:first.revision, file }
  writeFileSync(path, skill + ' changed')
  assert.equal((await call('wizard', 'skills-check', checked)).status, 'skills-changed')
  writeFileSync(path, skill)
  const review = await call('wizard', 'skills-review', selection)
  assert.equal((await call('wizard', 'skills-check', { ...checked, revision:review.revision })).status, 'ok')
  writeFileSync(file, review.json, { flag:'wx' })
  await apply('catalog', { ...base, action:'add', file, digest:review.digest })
  const plain = await c.add('plain', [])
  assert.equal((await plain.ok('pc_code', { script:'return await listGroups()' })).value.total, 0)
  await apply('grant', { key, agent:'reader', action:'add', folder:f.project,
    commands:'named', catalogs:[base.label], programs:[], write:false, hours:1 })
  const read = await c.client('reader').ok('pc_code', { script:
    'const [hit]=await findTools("invoices",{namespace:"skills"});' +
    'const doc=await tools[hit.name]({op:"read",input:{}});return doc.error??doc.value.text' })
  assert.equal(read.value, skill)
})

test('web MCP discovery exposes only selected tools and never starts the server for lookup', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect()
  const { call, apply } = await manager(t)
  const [{ key }] = await call('inventory')
  const cwd = join(f.root, 'stdio')
  mkdirSync(cwd)
  const source = { namespace:'sample', summary:'Sample operations', command:process.execPath,
    args:[join(import.meta.dirname, 'mcp-stdio.fixture.mjs'), 'synthetic-stdio', 'ok'], cwd }
  const base = { key, label:'example' }
  const found = await call('wizard', 'discover', { ...base, source })
  assert.equal(found.status, 'ok')
  assert.ok(found.tools.length > 1)
  const starts = () => readFileSync(join(cwd, 'events.txt'), 'utf8').split('\n').filter(s => s === 'start').length
  assert.equal(starts(), 1)
  const manifest = await call('wizard', 'review', { ...base, source, tools:found.tools, selected:['read-text'] })
  assert.equal(manifest.status, 'ok')
  const { file, digest } = await call('library', 'install', { ticket:manifest.ticket })
  assert.equal(digest, manifest.digest)
  assert.equal(readFileSync(file, 'utf8'), manifest.json)
  await apply('catalog', { ...base, action:'add', file, digest:manifest.digest })
  await apply('grant', { key, agent:'reader', action:'add', folder:f.project,
    commands:'named', catalogs:[base.label], programs:[], write:false, hours:1 })
  const reader = c.client('reader')
  const menu = await reader.ok('pc_code', { script:'return await findTools({namespace:"sample"})' })
  assert.deepEqual(menu.value.map((item: {name:string}) => item.name), ['mcp__sample__read_text'])
  assert.equal(starts(), 1)
  const result = await reader.ok('pc_code', { script:
    'const r=await tools.mcp__sample__read_text({op:"invoke",input:{label:"demo"}});return r.error??r.value' })
  assert.equal(result.value, 'value\ndemo')
  assert.equal(starts(), 2)
})

test('standalone skill installs copy exactly reviewed data and protect registered copies', async t => {
  const f = await engine(t, {}, {}, false, Date.now)
  const { call, apply, post } = await manager(t)
  const other = await manager(t)
  const root = join(f.root, 'incoming')
  const folder = join(root, 'notes')
  const resource = join(folder, 'references', 'info.txt')
  mkdirSync(join(folder, 'references'), { recursive:true })
  mkdirSync(join(folder, 'agents'))
  writeFileSync(join(folder,'SKILL.md'), 'Portable notes')
  writeFileSync(join(folder,'agents/openai.yaml'), 'dependencies:\n  - type: mcp\n    value: docs\n    url: https://private.invalid\n')
  writeFileSync(join(folder,'.env'), 'not for sharing')
  writeFileSync(resource, 'reviewed text')
  const base = { key:null, label:'docs', source:{ root, namespace:'notes' } }
  const selection = { ...base, selected:(await call('wizard','skills-list',base)).names }
  const review = () => call('wizard','skills-review',selection)
  const first = await review()
  const install = (ticket:string) => call('library','install',{ ticket })
  assert.equal((await other.call('library','install',{ticket:first.ticket})).status, 'stale')
  writeFileSync(resource,'changed')
  assert.equal((await install(first.ticket)).status, 'skills-changed')
  assert.deepEqual((await call('library','list')).items, [])
  writeFileSync(resource, 'reviewed text')
  const plan = await review()
  const result = await install(plan.ticket)
  assert.equal(result.status,'ok')
  assert.equal((await install(plan.ticket)).status, 'stale')
  renameSync(root, root+'-moved')
  const [item] = (await other.call('library','list')).items
  assert.equal(item.file,result.file)
  assert.equal(item.inUse,false)
  const { bundles:[copy] } = JSON.parse(readFileSync(item.file,'utf8'))
  assert.equal(existsSync(join(copy.root,'notes/.env')),false)
  assert.doesNotMatch(readFileSync(join(copy.root,'notes/agents/openai.yaml'),'utf8'),/private/)
  assert.deepEqual(copy.skills[0].snapshot.mcp,['docs'])
  const target = {id:item.id,digest:item.digest}
  assert.equal((await post({op:'library',step:'remove',input:{...target,id:'../'}})).status,400)
  assert.equal((await call('library','remove',{...target,digest:'0'.repeat(64)})).status,'stale')
  const c = await f.connect()
  const [{key}] = await call('inventory')
  await apply('catalog',{key,action:'add',label:item.label,file:item.file,digest:item.digest})
  assert.equal((await call('library','remove',target)).status,'in-use')
  const reader = await c.add('reader',['--catalog','docs'])
  const { value } = await reader.ok('pc_code',{script:
    'const r=await tools.mcp__notes__notes({op:"get",input:{path:"references/info.txt"}});return r.error??r.value.text' })
  assert.equal(value,'reviewed text')
  await f.run('grant','end',c.label,'reader')
  await apply('catalog',{key,action:'remove',label:item.label})
  assert.equal((await call('library','remove',target)).status,'ok')
  assert.equal(existsSync(item.file),false)
  assert.equal(existsSync(join(root+'-moved','notes/SKILL.md')),true)
})

test('an idle session stops accepting requests', { timeout:5000 }, async t => {
  isolatedHome(t)
  const { session, origin } = await manager(t, 50)
  await session.closed
  await assert.rejects(fetch(origin))
})

// Port tests use their own empty Ilson home and never assume 24025 is free on this machine.
function isolatedHome(t: import('node:test').TestContext, settings?: object) {
  const { home } = ownHome(t)
  mkdirSync(home)
  if (settings) writeFileSync(join(home, 'config.json'), JSON.stringify(settings))
  return home
}

async function occupy(t: import('node:test').TestContext, port: number) {
  const blocker = createServer()
  try {
    await new Promise<void>((ready, reject) => blocker.once('error', reject).listen(port, '127.0.0.1', ready))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' && (error as NodeJS.ErrnoException).code !== 'EACCES') throw error
    return undefined
  }
  t.after(() => new Promise<void>(done => blocker.close(() => done())))
  return blocker
}

test('first-start failures explain recovery without leaving a supervisor or overwriting the config', async t => {
  const dir = isolatedHome(t)
  const cfg = join(dir, 'config.json')
  const { post, call } = await manager(t)
  const rejected = async (op: string, code: string, guidance: RegExp) => {
    const res = await post({ op })
    assert.equal(res.status, 400)
    const body = await res.json() as { ok:boolean, error:string, message:string }
    assert.equal(body.ok, false)
    assert.equal(body.error, code)
    assert.match(body.message, guidance)
    assert.doesNotMatch(body.message, /EXAMPLE_PRIVATE/)
    assert.equal(running(dir), false)
  }
  await rejected('up', 'public_url_missing', /config set public-url/)
  // Use this test's private Startup folder for the regular operator status, not a user startup entry.
  const normal = JSON.parse(await cli(['status','--json'], Date.now, join(import.meta.dirname,'..'), dir))
  assert.equal(normal.setup.state, 'missing')
  assert.equal(normal.router.live, false)
  assert.equal(existsSync(cfg), false)
  await assert.rejects(cli(['config','set','public-url','http://test.invalid/EXAMPLE_PRIVATE']),
    error => error instanceof Error && /HTTPS origin/.test(error.message) && !error.message.includes('EXAMPLE_PRIVATE'))
  assert.equal(existsSync(cfg), false)
  assert.match(await cli(['enroll','--minutes','5']), /offline.*Run up.*enroll close/)
  const address = { action:'address', address:'https://first-run.invalid' }
  assert.equal((await call('connection','preview',address)).status, 'running')
  await cli(['enroll','close'])
  assert.equal((await call('connection','preview',address)).status, 'ok')
  for (const damaged of ['{"EXAMPLE_PRIVATE":', 'null', '{"port":"EXAMPLE_PRIVATE"}']) {
    writeFileSync(cfg, damaged)
    await rejected('config', 'config_invalid', /config\.json/)
    await rejected('up', 'config_invalid', /restore/)
    assert.equal(readFileSync(cfg, 'utf8'), damaged)
  }
  rmSync(cfg)
  mkdirSync(cfg)
  await rejected('config', 'config_invalid', /config\.json/)
  await rejected('up', 'config_invalid', /config\.json/)
  rmSync(cfg, { recursive:true })
  writeFileSync(cfg, '{}')
  const held = openSync(cfg, constants.O_RDONLY | 0x10000000) // UV_FS_O_EXLOCK: shared with nobody
  try {
    await rejected('config', 'config_locked', /program that is using it/)
    await rejected('up', 'config_locked', /program that is using it/)
    assert.equal((await call('status')).setup.state, 'locked')
  } finally { closeSync(held) }
  const blocker = await occupy(t, 0)
  assert.ok(blocker)
  const port = (blocker.address() as import('node:net').AddressInfo).port
  writeFileSync(cfg, JSON.stringify({ publicUrl:'https://first-run.invalid', port }))
  const portHint = new RegExp('127\\.0\\.0\\.1:' + port + '.*tunnel')
  await rejected('up', 'router_port_in_use', portHint)
  await assert.rejects(cli(['start']), portHint)
  assert.equal((await call('status')).setup.state, 'ready') // Configured, not listening.
  const db = openDatabase()
  try {
    db.prepare('INSERT INTO issuer VALUES (1,?)').run('https://old.invalid')
    db.exec("INSERT INTO clients (id,name,redirects,method) VALUES ('c','x','[]','none')")
    db.exec("INSERT INTO connections (id,client,label,ceiling) VALUES ('a','c','x','{}')")
  } finally { db.close() }
  await rejected('up', 'issuer_mismatch', /different issuer/)
})

test('rollback to an incompatible build explains recovery and leaves the data in place', async t => {
  const dir = isolatedHome(t)
  const db = openDatabase()
  try { db.exec('PRAGMA user_version=6') } finally { db.close() }
  const { post } = await manager(t)
  const result = await post({ op:'up' })
  assert.equal(result.status, 400)
  const body = await result.json() as { error:string, message:string }
  assert.equal(body.error, 'database_incompatible')
  assert.match(body.message, /separate empty ILSON_HOME/)
  const unchanged = new DatabaseSync(join(dir,'state.db'), { readOnly:true })
  try { assert.equal(unchanged.prepare('PRAGMA user_version').get()!.user_version, 6) }
  finally { unchanged.close() }
  assert.equal(running(dir), false)
})

test('a damaged state.db is named with what to do about it, in the manager and on the command line', async t => {
  const dir = isolatedHome(t, { publicUrl:'https://first-run.invalid' }), file = join(dir, 'state.db')
  openDatabase().close()
  const whole = readFileSync(file)
  const { post } = await manager(t)
  // All zeros and cut short, as after a power cut.
  for (const left of [Buffer.alloc(whole.length), whole.subarray(0, 8192)]) {
    writeFileSync(file, left)
    for (const body of [{ op:'status' }, { op:'inventory' }, { op:'activity', step:'inspect' },
      { op:'connection', step:'inspect', input:{ action:'inspect' } }, { op:'up' }]) {
      const result = await post(body)
      const { error, message } = await result.json() as { error:string, message:string }
      assert.deepEqual([body.op, result.status, error], [body.op, 400, 'database_unreadable'])
      assert.match(message, /state\.db .*damaged[^]*backup/)
    }
    await assert.rejects(cli(['connections', '--json']), /state\.db .*damaged[^]*backup/)
    assert.deepEqual(readFileSync(file), left)
  }
})

test('a data folder that cannot be written is named with what to do about it, in the manager and on the command line', async t => {
  const dir = isolatedHome(t, { publicUrl:'https://first-run.invalid' })
  const { post } = await manager(t)
  const denied = async (...bodies: { op:string, step?:string, input?:object }[]) => {
    for (const body of bodies) {
      const result = await post(body)
      const { error, message } = await result.json() as { error:string, message:string }
      assert.deepEqual([body.op, result.status, error], [body.op, 400, 'data_folder_denied'])
      assert.ok(message.startsWith(process.env.ILSON_HOME + ': Ilson cannot write to its data folder. '), message)
    }
  }
  const rights = (...change: string[]) => execFileSync('icacls', [dir, ...change])
  for (const connection of [[], [{ op:'connection', step:'inspect', input:{ action:'inspect' } }]]) {
    rights('/deny', '*S-1-1-0:(OI)(CI)(WD,AD)')
    try {
      await denied({ op:'status' }, { op:'up' }, ...connection)
      await assert.rejects(cli(['config', 'set', 'public-url', 'https://second-run.invalid']), { code:'data_folder_denied' })
    } finally { rights('/remove:d', '*S-1-1-0') }
    openDatabase().close() // The second time it was set up before.
  }
  // One file of it, as from a copy that nobody may change.
  chmodSync(join(dir, 'state.db'), 0o444)
  await denied({ op:'up' })
  // Another file in its place, or a drive that is gone.
  process.env.ILSON_HOME = join(dir, 'state.db')
  await denied({ op:'status' }, { op:'up' })
  process.env.ILSON_HOME = dir
})

const portOf = (url: string) => Number(new URL(url).port)

// Rows the owner never sees in the list: ended grants, tokens, attempts, task rows and counters.
function seedConnections(t: import('node:test').TestContext) {
  isolatedHome(t)
  const db = openDatabase()
  const time = Date.now()
  const ceiling = JSON.stringify({ folders:[{ path:'C:\\work\\project', dev:'11', ino:'22' }],
    write:false, commands:'none', programs:[] })
  try {
    return transaction(db, () => {
      const client = randomUUID()
      db.prepare("INSERT INTO clients VALUES (?, 'Example', '[\"https://example.com/callback\"]', 'none', NULL)").run(client)
      db.exec(`CREATE TABLE IF NOT EXISTS manager_tasks (
        key TEXT PRIMARY KEY, ref TEXT, generation TEXT, connection TEXT, agent TEXT, tool TEXT, target TEXT,
        started INTEGER, ended INTEGER, result TEXT, requested INTEGER DEFAULT 0) STRICT`)
      const add = (label: string, revoked: boolean) => {
        const id = randomUUID()
        db.prepare('INSERT INTO connections (id,client,label,ceiling,activated,revoked) VALUES (?,?,?,?,1,?)')
          .run(id, client, label, ceiling, +revoked)
        db.prepare(`INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires)
          VALUES (?,'reader','C:\\work\\project','11','22',0,'none','[]',?,?)`).run(id, time - 7_200_000, time - 3_600_000)
        db.prepare("INSERT INTO tokens VALUES (?,?,'refresh',?)").run(hash(randomUUID()), id, time + 86_400_000)
        const attempt = hash(randomUUID())
        db.prepare(`INSERT INTO attempts (attempt_hash,display_hash,client,redirect,challenge,remote,created,expires,status,connection)
          VALUES (?,?,?,'https://example.com/callback','challenge','192.0.2.1',?,?,'approved',?)`)
          .run(attempt, hash(attempt), client, time - 7_200_000, time - 7_000_000, id)
        db.prepare('INSERT INTO flags VALUES (?)').run('programs:' + id + '/reader:' + hash('definitions'))
        db.prepare('INSERT INTO numbers VALUES (?,3)').run('resume:' + id)
        setSync(db, id, { skillMode:'off', mcpMode:'custom', excludeSkills:[], excludeMcp:['example'] })
        db.prepare(`INSERT INTO manager_tasks (key,ref,generation,connection,agent,tool,target,started,ended,result)
          VALUES (?,?,'generation',?,'reader','pc_exec','target',?,?,'ok')`)
          .run(hash(randomUUID()), 'ref' + id.slice(0, 5), hash(id).slice(0, 12), time - 7_200_000, time - 7_100_000)
        return id
      }
      db.exec("INSERT INTO flags VALUES ('harness-off')")
      return { client, active:add('active', false), old:add('old', true), other:add('other', false) }
    })
  } finally { db.close() }
}

// Deletion adds its own file cleanup queue. Later snapshots compare only the fixture's tables.
function snapshot(only?: string[]) {
  const db = new DatabaseSync(join(process.env.ILSON_HOME!, 'state.db'), { readOnly:true })
  try {
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => String(row.name))
    return Object.fromEntries(names.filter(name => !only || only.includes(name)).map(name =>
      [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => JSON.stringify({ ...row }))]))
  } finally { db.close() }
}
const mentions = (data: Record<string, string[]>, id: string) =>
  Object.values(data).flat().filter(row => row.includes(id) || row.includes(hash(id).slice(0, 12))).length
const withoutRows = (data: Record<string, string[]>, id: string) => Object.fromEntries(Object.entries(data)
  .map(([table, rows]) => [table, rows.filter(row => !row.includes(id) && !row.includes(hash(id).slice(0, 12)))]))

test('the web manager removes connections only by delete and refuses a plain revoke', async t => {
  const { client, active, old, other } = seedConnections(t)
  const { call } = await manager(t)
  const keyOf = (id: string) => hash(id).slice(0, 12)
  const initial = snapshot()
  for (const id of [active, old, other]) assert.ok(mentions(initial, id) >= 8, id)

  // Legacy revoke is refused at every step and never read as a deletion or a disconnect.
  const revision = (await call('connection', 'preview', { action:'delete', key:keyOf(active) })).revision
  for (const [step, input] of [['preview', {}], ['apply', { revision }], ['inspect', {}]] as const) {
    for (const id of [active, old]) {
      const refused = await call('connection', step, { action:'revoke', key:keyOf(id), ...input })
      assert.deepEqual(refused, { status:'invalid' })
    }
  }
  assert.deepEqual(await call('connection', 'apply', { action:'revoke' }), { status:'invalid' })
  assert.deepEqual(snapshot(), initial)

  // An old disconnected connection: the review shows it and binds its hidden history.
  const review = await call('connection', 'preview', { action:'delete', key:keyOf(old) })
  assert.equal(review.status, 'ok')
  assert.equal(review.connection.state, 'revoked')
  assert.deepEqual(snapshot(), initial, 'preview never writes')
  const result = await call('connection', 'apply', { action:'delete', key:keyOf(old), revision:review.revision })
  assert.equal(result.status, 'ok')
  assert.equal(result.applied, true)
  assert.equal(result.cleanupPending, false)
  const tables = Object.keys(initial)
  const afterOld = snapshot(tables)
  assert.equal(mentions(afterOld, old), 0)
  assert.deepEqual(afterOld, withoutRows(initial, old))
  assert.equal((await call('connection', 'preview', { action:'delete', key:keyOf(old) })).status, 'changed')

  // A review of the active connection made earlier binds only that connection's records.
  assert.equal((await call('connection', 'apply', { action:'delete', key:keyOf(active), revision })).status, 'ok')
  const final = snapshot(tables)
  assert.equal(mentions(final, active), 0)
  assert.deepEqual(final, withoutRows(afterOld, active))
  assert.equal(mentions(final, other), mentions(initial, other))
  assert.ok(final.clients!.some(row => row.includes(client)))
  assert.ok(final.flags!.some(row => row.includes('harness-off')))
  const remaining = await call('connection', 'preview', { action:'delete', key:keyOf(other) })
  assert.equal(remaining.connection.state, 'active')
})

test('the manager prefers its fixed local port and builds the page URL from the bound port', async t => {
  isolatedHome(t)
  assert.equal(managerPort, 24025)
  assert.equal(preferredPort(), managerPort)
  const blocker = await occupy(t, managerPort)
  const busy = await manager(t, undefined, {})
  const fallback = portOf(busy.session.url)
  assert.notEqual(fallback, managerPort)
  assert.ok(fallback > 0)
  assert.equal(busy.origin, 'http://127.0.0.1:' + fallback)
  assert.equal((await fetch(busy.origin)).status, 200)
  assert.equal(await busy.call('close'), true)
  await busy.session.closed
  // When another program already holds 24025, only the fallback above can be checked here.
  if (!blocker) return t.diagnostic('port ' + managerPort + ' is in use on this machine')
  await new Promise<void>(done => blocker.close(() => done()))
  const free = await manager(t, undefined, {})
  // Another process may claim the port between the two launches; then the fallback is still correct.
  const bound = portOf(free.session.url)
  if (bound !== managerPort) t.diagnostic('port ' + managerPort + ' was taken between launches')
  assert.equal(free.origin, 'http://127.0.0.1:' + bound)
  assert.equal(await free.call('close'), true)
})

test('a busy preferred port falls back to an ephemeral port with the same origin and secret checks', async t => {
  isolatedHome(t)
  const blocker = createServer()
  await new Promise<void>(ready => blocker.listen(0, '127.0.0.1', ready))
  t.after(() => new Promise<void>(done => blocker.close(() => done())))
  const taken = (blocker.address() as import('node:net').AddressInfo).port
  const a = await manager(t, undefined, { port:taken })
  const b = await manager(t, undefined, { port:taken })
  for (const session of [a, b]) {
    const port = portOf(session.session.url)
    assert.notEqual(port, taken)
    assert.equal(session.origin, 'http://127.0.0.1:' + port)
  }
  assert.notEqual(a.origin, b.origin)
  assert.equal((await a.post({ op:'close' }, { origin:b.origin })).status, 403)
  assert.equal((await a.post({ op:'close' }, { authorization:b.headers.authorization })).status, 403)
  const stale = await new Promise<number | undefined>((resolve, reject) => {
    request(a.origin + '/api', { method:'POST', headers:{ ...a.headers, host:'127.0.0.1:' + taken } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject).end('{"op":"close"}')
  })
  assert.equal(stale, 403)
  assert.equal(await a.call('close'), true)
  assert.equal(await b.call('close'), true)
})

test('a router configured on the manager port keeps it even while stopped', async t => {
  const home = isolatedHome(t, { port:managerPort })
  assert.equal(preferredPort(), 0)
  const session = await manager(t, undefined, {})
  assert.notEqual(portOf(session.session.url), managerPort)
  assert.equal((await session.call('config')).port, managerPort)
  // An invalid configuration must still open the manager so the owner can repair it.
  writeFileSync(join(home, 'config.json'), '{ not json')
  assert.equal(preferredPort(), 0)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port:'24025' }))
  assert.equal(preferredPort(), 0)
  const repair = await manager(t, undefined, {})
  assert.notEqual(portOf(repair.session.url), managerPort)
  assert.equal((await fetch(repair.origin)).status, 200)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port:8795 }))
  assert.equal(preferredPort(), managerPort)
  assert.equal(await session.call('close'), true)
  assert.equal(await repair.call('close'), true)
})

test('only EADDRINUSE and EACCES retry once on an ephemeral port', async t => {
  isolatedHome(t)
  function fake(codes: (string | undefined)[]) {
    const tried: number[] = []
    const server = new EventEmitter() as EventEmitter & { listen: Function, address: Function }
    server.listen = (port: number, host: string) => {
      assert.equal(host, '127.0.0.1')
      tried.push(port)
      const code = codes.shift()
      queueMicrotask(() => code ? server.emit('error', Object.assign(new Error(code), { code })) : server.emit('listening'))
      return server
    }
    server.address = () => ({ address:'127.0.0.1', family:'IPv4', port:tried.at(-1) || 41000 })
    return { server: server as unknown as Server, tried }
  }
  for (const code of ['EADDRINUSE', 'EACCES']) {
    const { server, tried } = fake([code, undefined])
    assert.equal(await listenLocal(server, managerPort), 41000)
    assert.deepEqual(tried, [managerPort, 0])
    assert.equal(server.listenerCount('error') + server.listenerCount('listening'), 0)
  }
  const other = fake(['EPERM'])
  await assert.rejects(listenLocal(other.server, managerPort), { code:'EPERM' })
  assert.deepEqual(other.tried, [managerPort])
  const twice = fake(['EADDRINUSE', 'EADDRINUSE'])
  await assert.rejects(listenLocal(twice.server, managerPort), { code:'EADDRINUSE' })
  assert.deepEqual(twice.tried, [managerPort, 0])
  const ephemeral = fake(['EACCES'])
  await assert.rejects(listenLocal(ephemeral.server, 0), { code:'EACCES' })
  assert.deepEqual(ephemeral.tried, [0])
})
