import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { findMadang, openMadang, recordApp } from '../src/app-link.ts'
import { homePath } from '../src/home.ts'
import { findTailscale } from '../src/tailscale.ts'
import { openRunning, startWebManager } from '../src/web-manager.ts'
import { enter, ownHome } from './manager-session.ts'

// A press in a page under test once opened the Madang installed on this PC.
test('a test that brings no data folder, Madang or Tailscale of its own finds none on this PC', async t => {
  ownHome(t)
  delete process.env.ILSON_HOME
  assert.throws(homePath, /ILSON_HOME/)
  assert.equal(await findMadang(), undefined)
  assert.equal(await findTailscale(), undefined)
})

test('Madang is found where it runs or registered itself, checked first, and opened with a fixed command', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-link-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function madang(folder: string, name = 'madang') {
    const dir = join(root, folder)
    mkdirSync(dir)
    writeFileSync(join(dir, 'Madang.exe'), '')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
    return join(dir, 'Madang.exe')
  }
  const one = madang('one'), two = madang('두 번째'), other = madang('other', 'something')
  const link = (program: string) => `"${program}" --settings "%1"`
  const find = (running: string[], link = '') => findMadang(async () => ({ running, link }))
  assert.equal(await find([one], link(two)), join(root, 'one'))
  assert.equal(await find([], link(two)), join(root, '두 번째'))
  assert.equal(await find([other], link(two)), join(root, '두 번째'))
  assert.equal(await find([one, two], link(two)), undefined)
  for (const bad of ['', two, link(two) + ' --more', link(join(root, 'gone', 'Madang.exe')), link(other), link('Madang.exe'), link(process.execPath)])
    assert.equal(await find([], bad), undefined, bad)
  assert.equal(await findMadang(async () => { throw new Error() }), undefined)

  const started: unknown[] = []
  const start = ((file: string, args: string[], options: object) => {
    started.push([file, args, options])
    const child = Object.assign(new EventEmitter(), { unref() {} })
    setImmediate(() => child.emit('spawn'))
    return child
  }) as never
  for (const name of ['dot1', undefined, 'two words'])
    assert.equal(await openMadang(name, async () => join(root, 'one'), start), true)
  const options = { cwd: join(root, 'one'), detached: true, windowsHide: true, stdio: 'ignore', shell: false }
  assert.deepEqual(started, [[one, ['--connect', 'dot1'], options], [one, [], options], [one, ['--connect'], options]])
  assert.equal(await openMadang('dot1', async () => undefined, start), false)
})

test('an installed Ilson records its folder in an existing data folder only', t => {
  const { root, home } = ownHome(t), folder = join(root, 'app'), file = join(home, 'app.json')
  mkdirSync(folder)
  recordApp(folder)
  writeFileSync(join(folder, 'Ilson.exe'), '')
  recordApp(folder)
  assert.equal(existsSync(home), false)
  mkdirSync(home)
  recordApp()
  assert.equal(existsSync(file), false)
  recordApp(folder)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { folder })
})

test('--connect travels beside the ticket', async t => {
  ownHome(t)
  for (const [connect, end] of [[undefined, ''], [true, '.connect'], ['work_2', '.connect.work_2']] as const) {
    const session = await startWebManager(undefined, undefined, { port: 0, connect })
    session.close()
    await session.closed
    assert.match(new URL(session.url).hash, new RegExp('^#[\\w-]{43}' + end.replaceAll('.', '\\.') + '$'))
  }
})

test('a later start opens the page of the manager that runs, and its key does nothing else', async t => {
  const { home } = ownHome(t), file = join(home, 'manager.json')
  const opened: string[] = [], consent = { open: async (link: URL) => { opened.push(link.href) } }
  const start = async () => {
    const session = await startWebManager(undefined, consent, { port: 0, single: true })
    t.after(session.close)
    return session
  }
  // Without a data folder none is made, and the next start is a manager of its own.
  const early = await start()
  assert.equal(existsSync(home), false)
  assert.equal(await openRunning(), false)
  early.close()
  mkdirSync(home)
  const session = await start()
  for (const [connect, end] of [[undefined, ''], [true, '.connect'], ['dot2', '.connect.dot2']] as const) {
    assert.equal(await openRunning(connect), true)
    // Every opening has a ticket of its own.
    const link = opened.pop()!
    assert.notEqual(link, session.url + end)
    assert.ok(link.startsWith(new URL(session.url).origin + '/#') && link.endsWith(end) && link.length === session.url.length + end.length)
    await enter(link)
  }
  // What the file holds opens the owner's browser. It is no session, and a page cannot use it.
  const text = readFileSync(file, 'utf8'), { origin, key } = JSON.parse(text)
  assert.ok(!text.includes(new URL(session.url).hash.slice(1)))
  const post = (path: string, headers = {}, body = '') => fetch(origin + path, { method: 'POST', headers: { Authorization: 'Bearer ' + key, ...headers }, body })
  assert.equal((await post('/api', { Origin: origin, 'Content-Type': 'application/json' }, '{"op":"close"}')).status, 403)
  for (const headers of [{ Origin: origin }, { Origin: 'https://example.com' }, { 'Sec-Fetch-Site': 'cross-site' }, { Authorization: 'Bearer ' + 'x'.repeat(43) }])
    assert.equal((await post('/open', headers)).status, 403)
  assert.equal(await (await post('/open')).text(), '')
  assert.equal(opened.length, 1)
  // A record left behind, damaged or leading elsewhere counts as none.
  session.close()
  await session.closed
  assert.equal(existsSync(file), false)
  for (const left of [text, '{', JSON.stringify({ origin: 'https://example.com', key })]) {
    writeFileSync(file, left)
    assert.equal(await openRunning(), false)
  }
})
