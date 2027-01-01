// What Ilson does with Tailscale, against a stand-in for its command line. The real one on this PC is never started.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { manageConnection } from '../src/connection-management.ts'
import { config, openDatabase } from '../src/state.ts'
import { address, entry, fakeTailscale } from './tailscale-fixture.ts'

type Reply = Record<string, any>
async function home(t: TestContext, limits?: { read: number, write: number }) {
  const previous = process.env.ILSON_HOME, root = mkdtempSync(join(tmpdir(), 'ilson-tailscale-'))
  process.env.ILSON_HOME = join(root, 'home')
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise(done => probe.close(done))
  config()
  openDatabase().close()
  const file = join(root, 'home', 'config.json')
  const settings = (values: object) => writeFileSync(file, JSON.stringify({ port, ...values }))
  settings({})
  const fake = fakeTailscale(root, limits)
  t.after(() => {
    fake.check()
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive:true, force:true, maxRetries:5 })
  })
  const target = 'http://127.0.0.1:' + port
  const look = () => fake.funnel('inspect', undefined) as Promise<Reply>
  const publish = (input = { address, target }) => fake.funnel('publish', input) as Promise<Reply>
  const stop = () => fake.funnel('stop', {}) as Promise<Reply>
  return { ...fake, port, target, settings, look, publish, stop }
}
const others = { ...entry(8443, 'http://127.0.0.1:3773', true), Services:{ 'svc:x':{ TCP:{ 443:{ HTTPS:true } } } } }
const joined = (...parts: Reply[]) => ({ ...parts[0], TCP:Object.assign({}, ...parts.map(p => p.TCP)), Web:Object.assign({}, ...parts.map(p => p.Web)),
  AllowFunnel:Object.assign({}, ...parts.map(p => p.AllowFunnel)) })

test('each thing that is missing is named alone, and nothing is written while it is', async t => {
  const f = await home(t, { read:1500, write:1500 })
  f.install(false)
  assert.equal((await f.look()).step, 'install')
  assert.deepEqual(f.log(), [])
  f.install(true)
  const cases: [string, Reply][] = [
    ['service', { stopped:true }], ['service', { hang:'status' }],
    ['signin', { status:f.status({ BackendState:'NeedsLogin', Self:null }) }], ['machine', { status:f.status({ BackendState:'NeedsMachineAuth' }) }],
    ['off', { status:f.status({ BackendState:'Stopped' }) }], ['starting', { status:f.status({ BackendState:'NoState' }) }],
    ['update', { status:f.status({ Version:'1.50.1' }) }], ['dns', { status:f.status({ CurrentTailnet:{ MagicDNSEnabled:false } }) }],
    ['unreadable', { answer:'Tailscale 9: hello' }], ['unreadable', { answer:{ state:'fine' } }], ['unreadable', { status:f.status({ BackendState:'Dreaming' }) }],
    ['unreadable', { status:f.status({}, { DNSName:'pc.example.com.' }) }], ['unreadable', { serveAnswer:{ TCP:'443' } }], ['unreadable', { hang:'serve status' }],
  ]
  for (const [step, state] of cases) {
    f.set(state)
    assert.equal((await f.look()).step, step, JSON.stringify(state))
    assert.equal((await f.publish()).status, 'changed')
    assert.equal((await f.stop()).status, 'changed')
  }
  assert.deepEqual(f.writes(), [])
  f.set({ status:f.status({}, { CapMap:null, KeyExpiry:undefined }) })
  assert.deepEqual([(await f.look()).step, (await f.look()).approved, (await f.look()).expires], ['publish', false, null])
})

test('rules of the network that leave out port 443 are said before publishing', async t => {
  const f = await home(t), cap = 'https://tailscale.com/cap/funnel-ports?ports='
  for (const [ports, step] of [['8443,10000', 'rule'], ['444-9000', 'rule'], ['', 'rule'], ['80,443', 'publish'], ['400-500', 'publish']] as const) {
    f.set({ status:f.status({}, { CapMap:{ https:null, funnel:null, [cap + ports]:null } }) })
    assert.equal((await f.look()).step, step, ports)
    if (step === 'rule') assert.equal((await f.publish()).status, 'changed')
  }
  assert.deepEqual(f.writes(), [])
  // An entry that is public already works, whatever the list says.
  f.set({ status:f.status({}, { CapMap:{ https:null, funnel:null, [cap + '8443']:null } }), serve:entry(443, f.target, true) })
  assert.equal((await f.look()).step, 'public')
})

test('publishing adds one entry on 443 beside those of other programs, and stopping removes only that one', async t => {
  const f = await home(t)
  f.set({ serve:others })
  const before = await f.look()
  assert.deepEqual([before.step, before.address, before.target, before.approved], ['publish', address, f.target, true])
  const done = await f.publish()
  assert.deepEqual([done.status, done.state.step], ['ok', 'public'])
  assert.deepEqual(f.read().serve, joined(others, entry(443, f.target, true)))
  assert.deepEqual(f.writes(), ['funnel --bg --https=443 ' + f.target])
  // A second press changes nothing, and Ilson being started again reads the same.
  assert.equal((await f.publish()).status, 'ok')
  assert.equal(f.writes().length, 1)
  // Tailscale is disconnected for a while, or its service is off after a restart: Ilson waits, and the entry is still there.
  const { serve } = f.read()
  f.set({ serve, status:f.status({ BackendState:'Stopped' }) })
  assert.equal((await f.look()).step, 'off')
  f.set({ serve, stopped:true })
  assert.equal((await f.look()).step, 'service')
  f.set({ serve })
  assert.equal((await f.look()).step, 'public')
  assert.deepEqual([(await f.stop()).status, f.read().serve], ['ok', others])
  assert.equal((await f.stop()).status, 'changed')
  assert.deepEqual(f.writes().slice(1), ['funnel --https=443 off'])
})

test('anything on 443 that is not exactly our own entry stops every change', async t => {
  const f = await home(t), own = entry(443, f.target, true)
  const cases: [string, Reply, boolean][] = [
    ['a private page', entry(443, 'http://127.0.0.1:3773', false), false],
    ['a public page', entry(443, 'http://127.0.0.1:3773', true), true],
    ['our port, but private', entry(443, f.target, false), false],
    ['our port under a path', entry(443, f.target, true, '/ilson'), true],
    ['our entry and another path', { ...own, Web:{ 'pc.example.ts.net:443':{ Handlers:{ '/':{ Proxy:f.target }, '/app':{ Proxy:'http://127.0.0.1:1' } } } } }, true],
    ['our entry with an option we do not know', { ...own, Web:{ 'pc.example.ts.net:443':{ Handlers:{ '/':{ Proxy:f.target, Later:true } } } } }, true],
    ['the manager page', entry(443, 'http://127.0.0.1:24025', true), true],
    ['a plain TCP forward', { TCP:{ 443:{ TCPForward:'127.0.0.1:22' } } }, false],
    ['a command somebody left running', { Foreground:{ session:entry(443, 'http://127.0.0.1:3000', false) } }, false],
  ]
  for (const [name, serve, open] of cases) {
    f.set({ serve })
    const state = await f.look()
    assert.deepEqual([state.step, state.open], ['taken', open], name)
    assert.equal((await f.publish()).status, 'changed', name)
    assert.equal((await f.stop()).status, 'changed', name)
    assert.deepEqual(f.read().serve, serve, name)
  }
  assert.deepEqual(f.writes(), [])
  f.set({ serve:entry(443, 'http://127.0.0.1:3773/v1', false) })
  assert.deepEqual((await f.look()).by, ['http://127.0.0.1:3773/v1'])
})

test('an entry that changes after the owner looked is met before the write, and one that comes in between is reported', async t => {
  const f = await home(t), theirs = entry(443, 'http://127.0.0.1:3773', false)
  // After what the window showed, before the read that belongs to the press.
  f.set({ afterwards:theirs })
  await f.look()
  assert.equal((await f.publish()).status, 'changed')
  assert.deepEqual([f.read().serve, f.writes()], [theirs, []])
  // Within the moment between that read and the write: nothing can prevent it, so the owner is told.
  f.set({ afterwards:entry(443, 'http://127.0.0.1:3773', false, '/app') })
  const reply = await f.publish()
  assert.deepEqual([reply.status, reply.state.step], ['mixed', 'taken'])
  // What the owner was shown has to be what is published.
  f.set({ status:f.status({}, { DNSName:'renamed.example.ts.net.' }) })
  assert.equal((await f.publish()).status, 'changed')
  f.set({})
  assert.equal((await f.publish({ address, target:'http://127.0.0.1:24025' })).status, 'changed')
  assert.equal(f.writes().filter(line => line.includes('--bg')).length, 1)
})

test('a missing approval gives the link of Tailscale, and a command that hangs or fails is ended and said', async t => {
  const f = await home(t, { read:4000, write:1500 })
  f.set({ status:f.status({}, { CapMap:{ https:null } }) })
  assert.equal((await f.look()).approved, false)
  const asked = await f.publish()
  assert.deepEqual([asked.status, asked.link, asked.state.step], ['approval', 'https://login.tailscale.com/f/funnel?node=example', 'publish'])
  assert.deepEqual(f.read().serve, {})
  f.set({})
  assert.equal((await f.publish()).status, 'ok')
  f.set({ refuse:'error: Funnel not available' })
  assert.equal((await f.publish()).status, 'failed')
  f.set({ refuse:'sending serve config: Access denied: serve config denied' })
  assert.equal((await f.publish()).status, 'denied')
  f.set({ hang:'funnel' })
  const started = Date.now(), hanging = await f.publish()
  assert.deepEqual([hanging.status, hanging.link], ['failed', undefined])
  assert.ok(Date.now() - started < 10_000)
  f.set({ hang:'funnel', serve:entry(443, f.target, true) })
  assert.equal((await f.stop()).status, 'failed')
})

test('nothing is published while another program listens on the port', async t => {
  const f = await home(t), stranger = createServer().listen(f.port, '127.0.0.1')
  await once(stranger, 'listening')
  try { assert.equal((await f.publish()).status, 'occupied') } finally { await new Promise(done => stranger.close(done)) }
  assert.deepEqual(f.writes(), [])
  assert.equal((await f.publish()).status, 'ok')
})

test('after a change of the port the entry is still ours, and is renewed on a press', async t => {
  const f = await home(t), next = 30000 + f.port % 10000
  const change = (port: number) => {
    const input = { action:'port', port }, { revision } = manageConnection('preview', input) as Reply
    assert.equal((manageConnection('apply', { ...input, revision }) as Reply).applied, true)
  }
  f.settings({ publicUrl:address })
  assert.equal((await f.publish()).status, 'ok')
  change(next)
  const state = await f.look()
  assert.deepEqual([state.step, state.target, state.own], ['renew', 'http://127.0.0.1:' + next, true])
  assert.equal((await f.publish({ address, target:state.target })).status, 'ok')
  assert.deepEqual(f.read().serve, entry(443, state.target, true))
  assert.deepEqual(f.writes().slice(1), ['funnel --https=443 off', 'funnel --bg --https=443 ' + state.target])
  // From here on an entry to the first port is somebody else's again.
  f.set({ serve:entry(443, f.target, true) })
  assert.equal((await f.look()).step, 'taken')
  // An entry left on the former port can also be withdrawn.
  f.set({ serve:entry(443, state.target, true) })
  change(f.port)
  assert.equal((await f.stop()).status, 'ok')
  assert.deepEqual(f.read().serve.Web, {})
  // With another kind of address no port is remembered.
  f.settings({ publicUrl:'https://ilson.example.com' })
  change(next)
  f.set({ serve:entry(443, f.target, true) })
  assert.equal((await f.look()).step, 'taken')
})

test('a renamed PC gets a new address, and what is left of the old name does not count as taken', async t => {
  const f = await home(t), old = entry(443, f.target, true, '/', 'old.example.ts.net')
  f.set({ serve:old })
  assert.deepEqual([(await f.look()).step, (await f.look()).address], ['publish', address])
  assert.equal((await f.publish()).status, 'ok')
  assert.deepEqual(f.read().serve, joined(old, entry(443, f.target, true)))
  assert.equal((await f.look()).step, 'public')
  assert.ok(!JSON.stringify(readFileSync(join(process.env.ILSON_HOME!, 'config.json'), 'utf8')).includes('ts.net'))
})
