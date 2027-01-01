// Connections through an OpenAI Secure MCP Tunnel, against stand-ins for OpenAI's client and for its service. No account, no key.
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { cli } from '../src/cli.ts'
import { listDetails, manageConnection } from '../src/connection-management.ts'
import { startRouter } from '../src/router.ts'
import { config, hash, openDatabase, random, startupReadiness } from '../src/state.ts'
import { startWebManager } from '../src/web-manager.ts'
import { findBrowser, openPage } from './browser.ts'
import { fakeTailscale } from './tailscale-fixture.ts'
import { mcpCall } from './mcp-call.ts'

declare const document: any

type Reply = Record<string, any>
const tunnel = 'tunnel_' + 'a1'.repeat(16), second = 'tunnel_' + 'b2'.repeat(16), key = 'sk-proj-' + 'Test'.repeat(8)
const patience = 20_000
async function until<T>(look: () => T, what: string): Promise<NonNullable<T>> {
  const end = Date.now() + patience
  for (;;) {
    const value = look()
    if (value) return value
    if (Date.now() > end) assert.fail('Never happened: ' + what)
    await sleep(20)
  }
}
const alive = (pid: number) => { try { return process.kill(pid, 0) } catch { return false } }

async function setup(t: TestContext, settings: object = {}) {
  const previous = process.env.ILSON_HOME, root = mkdtempSync(join(tmpdir(), 'ilson-tunnel-'))
  const home = process.env.ILSON_HOME = join(root, 'home'), work = join(root, 'work'), note = join(root, 'client')
  mkdirSync(work)
  mkdirSync(note)
  config()
  writeFileSync(join(home, 'config.json'), JSON.stringify(settings))
  const health = (status: string, code?: number) => writeFileSync(join(note, 'health.json'), JSON.stringify({ status, details:code ? { http_status:code } : {} }))
  health('ok')
  const db = openDatabase()
  let router: Awaited<ReturnType<typeof startRouter>> | undefined
  const stop = async () => {
    router!.http.close()
    router!.http.closeAllConnections()
    await router!.closed
    router = undefined
  }
  t.after(async () => {
    if (router) await stop()
    db.close()
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:5 })
  })
  const manage = (step: string, data: object) => manageConnection(step, data) as Reply
  const apply = (data: Reply, secret?: string) => {
    const review = manage('preview', data)
    return review.revision ? manage('apply', { ...data, revision:review.revision, ...(secret && { secret }) }) : review
  }
  const add = (label = 'one', id = tunnel, secret = key) =>
    apply({ action:'tunnel', label, memo:'', tunnel:id, folders:[work], write:false, commands:'none' }, secret)
  const shown = (label = 'one') => manage('inspect', { action:'details', key:keyOf(label) }).baseline
  const renew = (secret: string, baseline = shown()) => apply({ action:'tunnelKey', key:keyOf('one'), baseline }, secret).status
  const starts = () => existsSync(join(note, 'starts.jsonl')) ?
    readFileSync(join(note, 'starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Reply) : []
  const start = async (program = [process.execPath, resolve(import.meta.dirname, 'fake-tunnel-client.mjs'), note, 'run']) =>
    router = await startRouter({ port:0, tunnel:{ program, every:50, pause:50, silent:300 } })
  const state = (label = 'one') => (listDetails() as Map<string, Reply>).get(keyOf(label))?.tunnel?.state
  const keyOf = (label: string) => hash(String(db.prepare('SELECT id FROM connections WHERE label=?').get(label)!.id)).slice(0, 12)
  return { db, root, home, note, health, manage, apply, add, shown, renew, starts, start, stop, state, keyOf }
}
const call = (url: string, bearer: string | undefined, method = 'tools/list', headers: Reply = {}, path = '') => {
  const request = mcpCall(method)
  return fetch(url + path, { ...request, headers:{ ...request.headers, ...(bearer && { Authorization:bearer }), ...headers } })
}

test('a home without a public address serves its tunnels, each with its own bearer, and no secret leaves', async t => {
  const f = await setup(t)
  await assert.rejects(f.start(), /public-url/)
  assert.equal(startupReadiness(f.db).state, 'missing')
  assert.equal(f.add().status, 'ok')
  assert.equal(f.add('two', second).status, 'ok')
  assert.equal(startupReadiness(f.db).state, 'ready')
  assert.equal(f.state(), 'off')
  // Settings of the client that this PC may have for something else.
  Object.assign(process.env, { CONTROL_PLANE_API_KEY:'other', OPENAI_API_KEY:'other' })
  const router = await f.start()
  await until(() => f.starts().length === 2, 'both clients').finally(() => { delete process.env.CONTROL_PLANE_API_KEY; delete process.env.OPENAI_API_KEY })
  await until(() => f.state() === 'online' && f.state('two') === 'online', 'online')
  const [one, two] = [tunnel, second].map(id => f.starts().find(s => s.tunnel === id)!)
  const bearer = one!.env.ILSON_TUNNEL_BEARER
  assert.ok(![key, bearer.slice(7)].some(secret => JSON.stringify(one!.args).includes(secret)))
  assert.equal(one!.env.ILSON_TUNNEL_KEY, key)
  assert.equal(Object.keys(one!.env).filter(name => /control|openai|ilson_home/i.test(name)).length, 0)
  assert.notEqual(bearer, two!.env.ILSON_TUNNEL_BEARER)

  assert.equal((await call(one!.url, bearer)).status, 200)
  // What the client asks at its start.
  assert.equal((await call(one!.url, bearer, 'server/discover')).status, 200)
  assert.equal((await fetch(one!.url, { headers:{ Authorization:bearer } })).status, 405)
  assert.equal((await call(one!.url, bearer, 'tools/list', { 'x-forwarded-client-cert':'x', 'x-request-id':'1', traceparent:'y' })).status, 200)
  // Whatever came in by a public address, or knows another bearer, stays out.
  for (const name of ['Tailscale-Funnel-Request', 'X-Forwarded-For', 'CF-Connecting-IP', 'Forwarded'])
    assert.equal((await call(one!.url, bearer, 'tools/list', { [name]:'1' })).status, 421, name)
  for (const wrong of [undefined, 'Bearer ' + random(), 'Bearer ' + key]) assert.equal((await call(one!.url, wrong)).status, 401)
  assert.equal((await call(one!.url.replace('/mcp', '/token'), bearer)).status, 404)
  assert.equal((await call(router.url, bearer, 'tools/list', {}, '/mcp')).status, 421)

  const files = readdirSync(f.home, { recursive:true, withFileTypes:true }).filter(e => e.isFile()).map(e => readFileSync(join(e.parentPath, e.name)))
  for (const secret of [key, bearer.slice(7)]) assert.ok(!files.some(data => data.includes(secret)))
  assert.ok(!JSON.stringify([f.manage('inspect', { action:'inspect' }), f.manage('inspect', { action:'details', key:f.keyOf('one') })]).includes('sk-'))
  await f.stop()
  assert.ok(!alive(one!.pid) && !alive(two!.pid))
  assert.equal(readdirSync(f.home).filter(name => name.endsWith('.url')).length, 0)
})

test('with a public address too, neither way takes what belongs to the other', async t => {
  const f = await setup(t, { publicUrl:'https://pc.example.ts.net' })
  f.add()
  const router = await f.start(), { url, env:{ ILSON_TUNNEL_BEARER:bearer } } = await until(() => f.starts()[0], 'the client')
  assert.equal((await call(url, bearer)).status, 200)
  assert.equal((await call(router.url, bearer, 'tools/list', {}, '/mcp')).status, 401)
  // A signed-in ChatGPT connection.
  const token = random()
  f.db.exec("INSERT INTO clients (id,name,redirects,method) VALUES ('c','x','[]','none')")
  f.db.exec("INSERT INTO connections (id,client,label,ceiling,activated) VALUES ('id','c','other','{\"folders\":[],\"write\":false,\"commands\":\"none\",\"programs\":[]}',1)")
  f.db.prepare("INSERT INTO tokens (token_hash,kind,connection,expires) VALUES (?,'access','id',?)").run(hash(token), Date.now() + 60_000)
  assert.equal((await call(router.url, 'Bearer ' + token, 'tools/list', {}, '/mcp')).status, 200)
  assert.equal((await call(url, 'Bearer ' + token)).status, 401)
})

test('a client that hangs is ended and started again', async t => {
  const f = await setup(t)
  f.add()
  f.health('ok')
  await f.start()
  const first = await until(() => f.starts()[0], 'the client')
  await until(() => f.state() === 'online', 'online')
  writeFileSync(join(f.note, 'hang'), '')
  await until(() => f.starts()[1], 'a new start')
  assert.ok(!alive(first.pid))
  rmSync(join(f.note, 'hang'))
  await until(() => f.state() === 'online', 'online again')
})

test('a crash gives a new bearer, a refused key and an unknown tunnel are named, and a new key starts again', async t => {
  const f = await setup(t)
  f.add()
  await f.start()
  const first = await until(() => f.starts()[0], 'the client')
  writeFileSync(join(f.note, 'crash'), '')
  const next = await until(() => f.starts()[1], 'a restart')
  assert.equal((await call(next.url, first.env.ILSON_TUNNEL_BEARER)).status, 401)
  assert.equal((await call(next.url, next.env.ILSON_TUNNEL_BEARER)).status, 200)
  for (const [status, code, state] of [['degraded', 401, 'key'], ['degraded', 403, 'key'], ['degraded', 404, 'tunnel'], ['degraded', 502, 'service'],
    ['degraded', undefined, 'network'], ['unknown', undefined, 'starting'], ['ok', undefined, 'online']] as const) {
    f.health(status, code)
    await until(() => f.state() === state, state)
  }
  const before = f.shown()
  assert.equal(f.renew(key + 'New', before), 'ok')
  // The same press again, as its answer may have been lost, or one of a page that shows the connection as it was: the key saved now stays.
  assert.equal(f.renew(key + 'Late', before), 'changed')
  const renewed = await until(() => f.starts()[2], 'a start with the new key')
  assert.equal(renewed.env.ILSON_TUNNEL_KEY, key + 'New')
  await until(() => !alive(next.pid), 'the end of the client before')
  // A key of another Windows account, for example after the folder was copied to another PC.
  f.db.exec("UPDATE connections SET tunnel_key='AAAA'")
  await until(() => f.state() === 'secret', 'an unreadable key')
})

test('one tunnel belongs to one connection, and ending that one ends the client and the key', async t => {
  const f = await setup(t)
  assert.equal(f.add().status, 'ok')
  assert.equal(f.add('two').status, 'tunnelTaken')
  for (const secret of ['sk-admin-' + 'x'.repeat(30), 'x', key + '\n']) assert.notEqual(f.add('two', second, secret).status, 'ok', secret)
  assert.notEqual(f.add('two', 'tunnel_x').status, 'ok')
  await f.start()
  const { pid, url, env } = await until(() => f.starts()[0], 'the client')
  // Whether the encrypted key is anywhere in the file, not only in a row.
  const stored = () => String(f.db.prepare('SELECT tunnel_key FROM connections WHERE NOT revoked').get()!.tunnel_key)
  const left = (value: string) => { f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return readFileSync(join(f.home, 'state.db')).includes(value) }
  const kept = [stored()]
  assert.ok(left(kept[0]!))
  const connection = f.keyOf('one')
  assert.equal(f.apply({ action:'revoke', key:connection }).status, 'ok')
  assert.equal((await call(url, env.ILSON_TUNNEL_BEARER)).status, 401)
  await until(() => !alive(pid), 'the end of the client')
  assert.equal(f.db.prepare('SELECT tunnel_key FROM connections').get()!.tunnel_key, null)
  assert.equal(f.add('two').status, 'ok')
  await until(() => f.starts().length === 2, 'the client of the new connection')
  kept.push(stored())
  assert.equal(f.apply({ action:'delete', key:f.keyOf('two') }).status, 'ok')
  await until(() => !alive(f.starts()[1]!.pid), 'the end of the second client')
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM connections WHERE label='two'").get()!.n, 0)
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM numbers WHERE name GLOB 'tunnel-state:*'").get()!.n, 0)
  assert.deepEqual(kept.map(left), [false, false])
})

const executable = findBrowser()
test('the window makes the connection after the notice, shows its state, and takes a new key', { skip:!executable && 'ILSON_TEST_BROWSER names no browser', timeout:90_000 }, async t => {
  const f = await setup(t), profile = process.env.USERPROFILE
  // A new work folder goes under the user's profile, which must not be the real one.
  mkdirSync(process.env.USERPROFILE = join(f.root, 'profile'))
  t.after(() => { process.env.USERPROFILE = profile })
  const session = await startWebManager(undefined, undefined, { port:0, find:async () => undefined, funnel:fakeTailscale(f.root).funnel })
  const page = await openPage(executable!, session.url)
  t.after(async () => { await page.close(); session.close(); await session.closed })
  const fk = (name: string) => `dialog[open]:last-of-type [data-fk="${name}"]`
  const says = (words: string, selector = 'dialog[open]:last-of-type') => page.wait('"' + words + '"',
    ({ words, selector }) => document.querySelector(selector)?.textContent.includes(words), { words, selector })
  const type = (name: string, value: string) => page.evaluate(({ s, value }) => {
    const input = document.querySelector(s)
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles:true }))
  }, { s:fk(name), value })
  const blocked = (name: string) => page.evaluate(s => document.querySelector(s).getAttribute('aria-disabled') === 'true', fk(name))
  await page.wait('the first step', () => document.querySelector('[data-fk="first-address"]:not([aria-disabled="true"])'))
  await page.click('[data-fk="first-address"]')
  await page.wait('the ways', s => document.querySelector(s), fk('way:openai'))
  await page.click('dialog[open] label:has([data-fk="way:openai"])')
  await says('no sign-in')
  await page.click(fk('way-tunnel'))
  await says('Make a tunnel at OpenAI')
  assert.equal(await blocked('tunnel-next'), true)
  await type('tunnel-id', tunnel)
  await type('tunnel-secret', 'sk-admin-' + 'x'.repeat(30))
  assert.equal(await blocked('tunnel-next'), true)
  await type('tunnel-secret', key)
  await page.click(fk('tunnel-next'))
  await says('everyone in ChatGPT who may use this tunnel')
  assert.equal(await page.evaluate(s => document.querySelector(s).value, fk('label')), 'dot1')
  assert.equal(await blocked('tunnel-make'), true)
  await page.click('dialog[open]:last-of-type .consent input')
  assert.equal(await blocked('tunnel-make'), false)
  await page.click(fk('tunnel-make'))
  await says('Server off')
  await f.start()
  await says('Connected', fk('tunnel-state'))
  await says('No authentication')
  assert.ok(!(await page.evaluate(() => document.body.innerHTML + [...document.querySelectorAll('input')].map(e => e.value))).includes(key))
  await page.click('dialog[open]:last-of-type .sheet-actions .primary')
  // Both windows close, and the overview asks for no address any more.
  await page.wait('the overview without the first steps', () => !document.querySelector('dialog[open]') && !document.querySelector('.first-run') &&
    document.querySelector('#panel-server').textContent.includes('Not needed'))
  f.health('degraded', 401)
  await until(() => f.state('dot1') === 'key', 'the refused key')
  await page.click('#tab-access')
  await says('Check the tunnel', '#panel-access .conn')
  await says('OpenAI does not accept this key', '#panel-access')
  assert.equal(await page.evaluate(() => !!document.querySelector('#panel-access [data-fk="reconnect"]')), false)
  await page.click('#panel-access [data-fk="tunnel-key"]')
  await says('Create a new key')
  // A press whose answer is lost on its way is done all the same. The next one is refused, and tells so.
  const wrong: string[] = []
  const twice = async (button: string) => {
    await page.evaluate(() => {
      const w = globalThis as any, real = w.fetch
      w.fetch = async (url: string, init: any) => {
        const reply = await real(url, init)
        if (JSON.parse(init?.body ?? '{}').step !== 'apply') return reply
        w.fetch = real
        throw new TypeError('lost')
      }
    })
    await page.click(fk(button))
    await says('It is never applied twice.')
    await page.click(fk(button))
    await page.wait('the answer', () => !document.querySelector('dialog.is-busy'))
    const note = await page.evaluate(() => document.querySelector('dialog[open]:last-of-type .sheet-note')?.textContent ?? 'the window closed')
    if (note !== 'Error: What you pressed before may have been applied. Check what is saved now.') wrong.push(`${button}: ${note}`)
  }
  await type('tunnel-secret', key + 'New')
  await twice('tunnel-save')
  await until(() => f.starts().at(-1)?.env.ILSON_TUNNEL_KEY === key + 'New', 'a start with the new key')
  assert.equal(f.starts().filter(s => s.env.ILSON_TUNNEL_KEY === key + 'New').length, 1)
  await page.evaluate(() => { document.querySelector('dialog[open]:last-of-type [data-fk="close"]')?.click() })
  // "New connection" leads to another tunnel, as there is no sign-in without an address.
  await page.wait('the window to close', () => !document.querySelector('dialog[open]'))
  await page.click('#panel-access [data-fk="connect"]')
  await says('Make a tunnel at OpenAI')
  await type('tunnel-id', second)
  await type('tunnel-secret', key)
  await page.click(fk('tunnel-next'))
  await page.click('dialog[open]:last-of-type .consent input')
  await twice('tunnel-make')
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM connections').get()!.n, 2)
  assert.deepEqual(wrong, [])
  assert.deepEqual(page.errors, [])
})

const real = resolve(import.meta.dirname, '../bin/tools/tunnel-client-runtime.exe')
test('the pinned client takes these arguments and passes a call on', { skip:!existsSync(real) && 'npm run get:tools' }, async t => {
  const f = await setup(t), answers: Reply[] = [], asked: string[] = []
  const rpc = (id: string, headers: Reply = {}) => {
    const { headers:own, body } = mcpCall('tools/list', {}, id)
    return { request_id:id, shard_token:'s', command_type:'jsonrpc', channel:'main', created_at:new Date().toISOString(),
      headers:{ ...Object.fromEntries(Object.entries(own).map(([name, value]) => [name, [value]])), ...headers }, jsonrpc:JSON.parse(body) }
  }
  const work = [rpc('mine'), rpc('theirs', { Authorization:['Bearer ' + random()] })]
  let refuse = 0
  const service = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    asked.push(req.method + ' ' + req.url!.split('?')[0] + ' ' + (req.headers.authorization === 'Bearer ' + key))
    if (refuse) return res.writeHead(refuse, { 'Content-Type':'application/json' }).end('{"error":{"message":"no"}}')
    if (req.method === 'POST') answers.push(JSON.parse(body))
    else if (!req.url!.includes('/poll')) return res.writeHead(200, { 'Content-Type':'application/json' }).end('{}')
    else if (work.length) return res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({ commands:[work.shift()] }))
    else await sleep(200)
    res.writeHead(req.method === 'POST' ? 200 : 204, { 'Content-Type':'application/json' }).end(req.method === 'POST' ? '{}' : undefined)
  }).listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => { service.close(); service.closeAllConnections() })
  f.add()
  await f.start([real, 'run', '--control-plane.base-url', 'http://127.0.0.1:' + (service.address() as AddressInfo).port])
  await until(() => answers.length === 2, 'both answers')
  assert.ok(asked.every(line => line.endsWith(' true')))
  const answer = (id: string) => answers.find(a => a.request_id === id)!
  assert.ok(answer('mine').resp_json.result.tools.length)
  // A bearer that somebody in ChatGPT sends takes the place of ours, and is refused here.
  assert.equal(answer('theirs').resp_code, 401)
  await until(() => f.state() === 'online', 'online')
  for (const [code, state] of [[401, 'key'], [404, 'tunnel']] as const) {
    refuse = code
    await until(() => f.state() === state, state)
  }
})

test('a health file cleanup failure cannot leave a rotated or shutting-down tunnel client alive', async t => {
  const f = await setup(t)
  assert.equal(f.add().status, 'ok')
  const router = await f.start()
  const first = await until(() => f.starts()[0], 'first client')
  async function blockFile(client: Reply) {
    const file = client.args[client.args.indexOf('--health.url-file') + 1]
    await until(() => existsSync(file), 'health file')
    rmSync(file)
    mkdirSync(file)
    return file
  }
  const locked = await blockFile(first)
  let second: Reply | undefined
  try {
    assert.equal(f.renew(key + 'New'), 'ok')
    second = await until(() => f.starts()[1], 'replacement client')
    assert.equal(alive(first.pid), false, 'old client still alive when replacement started')
    assert.equal((await call(second.url, first.env.ILSON_TUNNEL_BEARER)).status, 401)
    await cli(['grant','add','one','reader','--folder',join(f.root,'work')])
    const read = mcpCall('tools/call', {name:'pc_read', arguments:{agent:'reader', path:'.'}})
    const response = await fetch(second.url, {...read, headers:{...read.headers, Authorization:second.env.ILSON_TUNNEL_BEARER}})
    assert.equal((await response.json() as Reply).result.isError, false)
    const worker = router.workers.values().next().value!
    assert.ok(alive(worker.child.pid!))
    const lockedAgain = await blockFile(second)
    f.db.exec(`CREATE TRIGGER refuse_state_delete BEFORE DELETE ON numbers WHEN OLD.name GLOB 'tunnel-state:*'
      BEGIN SELECT RAISE(ABORT, 'state locked'); END`)
    try {
      await f.stop()
      assert.equal(alive(second.pid), false)
      assert.equal(alive(worker.child.pid!), false)
      assert.equal(f.db.prepare('SELECT heartbeat FROM router').get()!.heartbeat, 0)
    } finally { rmSync(lockedAgain, { recursive:true, force:true }) }
  } finally {
    if (alive(first.pid)) process.kill(first.pid)
    if (second && alive(second.pid)) process.kill(second.pid)
    rmSync(locked, { recursive:true, force:true })
  }
})

test('shutdown retries a transient tunnel termination failure until the tracked child closes', async t => {
  const f = await setup(t)
  assert.equal(f.add().status, 'ok')
  await f.start()
  const { pid } = await until(() => f.starts()[0], 'client')
  const kill = ChildProcess.prototype.kill
  let attempts = 0, forced = false
  t.mock.method(ChildProcess.prototype, 'kill', function(this: ChildProcess, signal?: NodeJS.Signals | number) {
    if (this.pid === pid) {
      // Do not let a delayed tunnel prevent the rest of the router from draining.
      attempts++
      if (attempts === 1 || f.db.prepare('SELECT heartbeat FROM router').get()!.heartbeat !== 0) return false
    }
    return kill.call(this, signal)
  })
  // Do not leave a live process even if shutdown never makes a second attempt.
  const rescue = setTimeout(() => { if (alive(pid)) { forced = true; process.kill(pid) } }, 3000)
  try { await f.stop() } finally { clearTimeout(rescue) }
  assert.equal(forced, false, 'shutdown lost its retry after the first failed kill')
  assert.ok(attempts >= 2)
  assert.equal(alive(pid), false)
})
