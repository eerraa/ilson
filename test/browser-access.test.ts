// Who opens the web manager, and how long it stays: a browser that Ilson.exe opened once, while the server runs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { webcrypto } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { hasManager, running } from '../src/marks.ts'
import { startWebManager } from '../src/web-manager.ts'
import { findBrowser, openPage } from './browser.ts'
import { until } from './engine/fixture.ts'
import { enter } from './manager-session.ts'

// Only inside the functions evaluated in the page.
declare const document: any, location: any, window: any
const executable = findBrowser()
const days = 30 * 86_400_000, hours = 8 * 60 * 60_000

// end: what still uses the folder, ended before the folder goes and the owner's own is named again.
function isolated(t: TestContext, end?: () => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'ilson-access-')), previous = process.env.ILSON_HOME
  const home = process.env.ILSON_HOME = join(root, 'home')
  mkdirSync(home)
  t.after(async () => {
    await end?.()
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  return home
}
async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise(done => server.close(done))
  return port
}

async function fixture(t: TestContext) {
  const home = isolated(t), port = await freePort()
  const start = async () => {
    const manager = await startWebManager(undefined, undefined, { port, serves: () => true })
    t.after(manager.close)
    return { manager, stop: () => { manager.close(); return manager.closed }, ...await enter(manager.url) }
  }
  const first = await start()
  const { origin, session, access } = first
  const refused = async (body: object, extra = {}) => assert.equal((await access(body, extra)).status, 403)
  const ask = async (body: object) => {
    const response = await access(body)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('set-cookie'), null)
    return (await response.json() as any).value
  }
  const api = async (session: string, body: object = { op: 'browsers', step: 'inspect' }) => {
    const response = await fetch(origin + '/api', { method: 'POST', body: JSON.stringify(body),
      headers: { origin, connection: 'close', 'content-type': 'application/json', authorization: 'Bearer ' + session } })
    return response.ok ? (await response.json() as any).value : response.status
  }
  async function browser() {
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
    const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url')
    return { publicKey, remember: (from = session) => ask({ op: 'remember', session: from, publicKey }),
      async proof(at = origin) {
        const { challenge } = await ask({ op: 'challenge', publicKey })
        const signed = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, Buffer.from('ilson-manager-v1\n' + at + '\n' + challenge))
        return { op: 'resume', publicKey, challenge, signature: Buffer.from(signed).toString('base64url') }
      } }
  }
  return { ...first, home, port, file: join(home, 'browsers.json'), start, ask, refused, api, browser, ...await browser() }
}

test('a ticket opens one session, and a remembered browser gets one for every tab', async t => {
  const { manager, session, ask, refused, api, publicKey, remember, proof } = await fixture(t)
  await refused({ op: 'exchange', ticket: new URL(manager.url).hash.slice(1) })
  const before = Date.now()
  const { expiresAt } = await remember()
  assert.ok(expiresAt >= before + days && expiresAt <= Date.now() + days)
  const requests = await Promise.all([proof(), proof()]), tabs: string[] = []
  for (const request of requests) tabs.push((await ask(request)).session)
  assert.equal(new Set([session, ...tabs]).size, 3)
  for (const tab of tabs) assert.deepEqual(await api(tab), { count: 1, days: 30 })
  // A challenge counts once, and a session that a browser resumed never adds another browser.
  await refused(requests[0]!)
  await refused({ op: 'remember', session: tabs[0], publicKey })
})

test('no other site, proxy, port or browser gets a session', async t => {
  const { session, access, refused, api, publicKey, remember, proof, browser, port, start, stop } = await fixture(t)
  await refused({ op: 'remember', session: 'x'.repeat(43), publicKey })
  await refused({ op: 'challenge', publicKey })
  for (const bad of [{ op: 'remember', session, publicKey: 'bad' }, { op: 'other' }, { op: 'challenge', publicKey, more: 1 }])
    assert.equal((await access(bad)).status, 400)
  await remember()
  for (const headers of [{ origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': '' },
    { 'x-forwarded-for': '192.0.2.1' }, { 'cf-connecting-ip': '192.0.2.1' }, { forwarded: 'for=192.0.2.1' }]) {
    await refused({ op: 'challenge', publicKey }, headers)
    await refused(await proof(), headers)
  }
  const request = await proof()
  await refused({ ...request, signature: Buffer.alloc(64).toString('base64url') })
  await refused(request)
  await refused(await proof('http://127.0.0.1:1'))
  const other = await browser()
  await other.remember()
  await refused({ ...await other.proof(), publicKey })
  assert.equal(await api('x'.repeat(43)), 403)
  // On another port the key does not count: whatever took the usual one could have the browser sign.
  await stop()
  const squatter = createServer((_, res) => res.end()).listen(port, '127.0.0.1')
  await once(squatter, 'listening')
  t.after(() => squatter.close())
  const moved = await start()
  assert.notEqual(new URL(moved.manager.url).port, String(port))
  assert.equal((await moved.access({ op: 'challenge', publicKey })).status, 403)
})

test('thirty days start again at each use, a session lasts eight hours and a challenge half a minute', async t => {
  const { ask, refused, api, publicKey, remember, proof } = await fixture(t)
  await remember()
  const now = Date.now(), clock = t.mock.method(Date, 'now', () => now)
  const at = (value: number) => clock.mock.mockImplementation(() => value)
  const stale = await proof()
  at(now + 31_000)
  await refused(stale)
  const used = now + days - 60_000
  at(used)
  const { session, expiresAt } = await ask(await proof())
  assert.equal(expiresAt, used + days)
  at(used + hours - 1)
  assert.equal((await api(session)).count, 1)
  at(used + hours)
  assert.equal(await api(session), 403)
  at(used + days - 1)
  assert.equal((await ask(await proof())).expiresAt, used + days - 1 + days)
  at(used + days - 1 + days)
  await refused({ op: 'challenge', publicKey })
})

test('a remembered browser outlives the manager, and forgetting ends every other tab for good', async t => {
  const { session, ask, refused, api, publicKey, remember, proof, browser, file, start, stop } = await fixture(t)
  const { expiresAt } = await remember()
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(stored, [{ publicKey, origin: stored[0].origin, expiresAt }])
  await stop()
  const second = await start()
  assert.equal(await api(session), 403)
  await (await browser()).remember(second.session)
  const tab = (await ask(await proof())).session
  assert.equal((await api(tab)).count, 2)
  const pending = await proof()
  assert.deepEqual(await api(tab, { op: 'browsers', step: 'forget' }), { count: 0, days: 30 })
  assert.equal((await api(tab)).count, 0)
  assert.equal(await api(second.session), 403)
  await refused(pending)
  await refused({ op: 'challenge', publicKey })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  await second.stop()
  // A damaged list never keeps the manager from opening. The next start of Ilson.exe may take the same key again.
  writeFileSync(file, '{')
  const third = await start()
  await refused({ op: 'challenge', publicKey })
  await remember(third.session)
  await ask(await proof())
})

test('the manager stays while the server runs, and afterwards only as long as somebody uses it', { timeout: 20_000 }, async t => {
  isolated(t)
  let live = true
  const start = async (idle: number, serve = false) => {
    const manager = await startWebManager(idle, undefined, { port: 0, serve, serves: () => live, watchMs: 20 })
    let ended = false
    manager.closed.then(() => { ended = true })
    t.after(manager.close)
    return { ...manager, ended: () => ended }
  }
  // Both are past their idle time and stay with the server.
  const opened = await start(150), served = await start(60_000, true)
  await delay(400)
  assert.deepEqual([opened.ended(), served.ended()], [false, false])
  // Its page is in use, so it can start the server again. The one that nobody opened goes at once.
  const used = await start(60_000)
  await enter(used.url)
  live = false
  await until(() => served.ended() && opened.ended())
  await delay(200)
  assert.equal(used.ended(), false)
})

test('the background server brings the manager, which survives it while in use and gives way otherwise', { timeout: 60_000 }, async t => {
  const home: string = isolated(t, async () => {
    if (running(home)) run('shutdown')
    await until(() => !hasManager(home), 10_000)
  })
  const port = await freePort(), root = resolve(import.meta.dirname, '..')
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port: await freePort(), publicUrl: 'https://example.com' }))
  const env = { ...process.env, ILSON_HOME: home, ILSON_TEST_MANAGER_PORT: String(port) }
  const run = (...args: string[]) => execFileSync(process.execPath, [join(root, 'src/cli.ts'), ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 20_000 })
  assert.match(run('up'), /running/)
  await until(() => hasManager(home) && existsSync(join(home, 'manager.json')), 10_000)
  const { origin } = JSON.parse(readFileSync(join(home, 'manager.json'), 'utf8'))
  assert.equal(origin, 'http://127.0.0.1:' + port)
  assert.equal((await fetch(origin)).status, 200)
  // Remembered earlier, so this browser needs no Ilson.exe. Here the list is written in its place.
  run('shutdown')
  await until(() => !hasManager(home), 10_000)
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url')
  writeFileSync(join(home, 'browsers.json'), JSON.stringify([{ publicKey, origin, expiresAt: Date.now() + days }]))
  assert.match(run('up'), /running/)
  await until(() => hasManager(home) && existsSync(join(home, 'manager.json')), 10_000)
  const ask = async (body: object) => (await (await fetch(origin + '/access', { method: 'POST', body: JSON.stringify(body),
    headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } })).json() as any).value
  const { challenge } = await ask({ op: 'challenge', publicKey })
  const signed = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, Buffer.from('ilson-manager-v1\n' + origin + '\n' + challenge))
  const { session } = await ask({ op: 'resume', publicKey, challenge, signature: Buffer.from(signed).toString('base64url') })
  const api = async (op: string) => (await (await fetch(origin + '/api', { method: 'POST', body: JSON.stringify({ op }),
    headers: { origin, 'content-type': 'application/json', authorization: 'Bearer ' + session } })).json() as any).value
  // The page shuts the server down and starts the next one. Neither takes the other along.
  assert.match(await api('shutdown'), /shut down/)
  await delay(3000)
  assert.equal(hasManager(home), true)
  assert.match(await api('up'), /running/)
  assert.equal((await api('status')).router.live, true)
  assert.equal(await api('close'), true)
  await until(() => !hasManager(home), 5000).catch(() => { /* The server may have brought the next one already. */ })
  assert.equal(running(home), true)
  await until(() => hasManager(home), 15_000)
})

test('a bookmark, a reload and a new manager open the page without Ilson.exe until the browsers are forgotten',
  { skip: !executable && 'ILSON_TEST_BROWSER names no browser', timeout: 90_000 }, async t => {
    isolated(t)
    const port = await freePort()
    const start = async () => {
      const manager = await startWebManager(undefined, undefined, { port, serves: () => true, find: async () => undefined })
      t.after(manager.close)
      return manager
    }
    let manager = await start()
    const origin = new URL(manager.url).origin
    const page = await openPage(executable!, origin)
    t.after(page.close)
    const gate = (title: string) => page.wait('the gate "' + title + '"', title => document.querySelector('#gate-title')?.checkVisibility() && document.querySelector('#gate-title').textContent === title, title)
    const go = async (url: string) => { await page.send('Page.navigate', { url: 'about:blank' }); await page.send('Page.navigate', { url }) }
    // A browser that Ilson.exe never opened.
    await gate('Open this once with Ilson.exe')
    // It opens in another tab, and the first one follows by itself.
    await page.send('Runtime.evaluate', { expression: `window.open(${JSON.stringify(manager.url)},'other')`, userGesture: true })
    await page.opened()
    await page.wait('the other tab', () => window.open('', 'other')?.document?.querySelector('.status-card'))
    assert.equal(await page.evaluate(() => window.open('', 'other').location.href), origin + '/')
    await page.evaluate(() => window.open('', 'other').close())
    await go(origin)
    await page.opened()
    assert.ok(await page.evaluate(() => !document.cookie && !JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }, window.history.state]).match(/[\w-]{43}/)))
    // A new manager in place of the old one: the open tab goes on, and so does a reload.
    manager.close()
    await manager.closed
    manager = await start()
    await page.click('#refresh')
    await page.wait('a fresh status', () => !document.querySelector('#busy')?.checkVisibility() && document.querySelector('#gate').hidden)
    await page.send('Page.reload')
    await page.opened()
    await page.click('#tab-settings')
    await page.wait('the count', () => document.querySelector('#browsers-count')?.textContent === '1 now')
    for (const width of [320, 600, 1280]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.defaultView.innerWidth), width + ' px')
    }
    assert.ok(await page.evaluate(() => document.querySelector('#set-manager').textContent.includes(location.origin)))
    await page.click('[data-fk="forget-browsers"]')
    await page.click('dialog[open] .btn.danger-filled')
    await page.wait('none', () => document.querySelector('#browsers-count')?.textContent === 'None now.')
    await page.click('#tab-server')
    await page.click('#refresh')
    await page.opened()
    await page.send('Page.reload')
    await gate('Open this again with Ilson.exe')
    await go(manager.url)
    await gate('Open this again with Ilson.exe')
    assert.deepEqual(page.errors, [])
  })
