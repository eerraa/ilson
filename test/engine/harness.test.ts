import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { workingGuide } from '../../src/core/connection-guide.ts'
import { manageHarnessGuide } from '../../src/harness-guide.ts'
import { startRouter } from '../../src/router.ts'
import { openDatabase } from '../../src/state.ts'
import { setup } from '../fixture.ts'
import { engine, read } from './fixture.ts'

test('one persistent choice between tools only and the harness across live connections, independent of grants and tool execution', async t => {
  const f = await engine(t)
  const left = await f.connect(), right = await f.connect()
  const reader = await left.add('reader', [])
  const author = await right.add('writer', ['--write'])
  const manager = async () => (await f.list('status', '--manager')).harnessEnabled
  const list = (c: typeof left) => c.rpc('tools/list', {})
  const toggle = (mode: string) => JSON.parse(execFileSync(process.execPath,
    [join(import.meta.dirname, '../../src/cli.ts'), 'harness', mode, '--json'], {encoding: 'utf8', windowsHide: true}))
  const guided = await list(left)
  assert.equal(await manager(), true)
  assert.deepEqual(await list(right), guided)
  assert.equal(JSON.stringify(guided).split(workingGuide).length, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(guided)) <= 21800)
  const version = (await reader.ok('pc_read', read)).version
  const change = { ...read, base: version, op: 'replace', content: 'revised', mode: 'replace' }
  await reader.error('pc_write', change, 'denied')
  assert.equal((await author.ok('pc_read', read)).version, version)
  const grants = await f.list('grants')
  assert.deepEqual(toggle('off'), { harnessEnabled: false })
  assert.deepEqual(toggle('status'), { harnessEnabled: false })
  assert.equal(await manager(), false)
  assert.deepEqual(await f.list('grants'), grants)
  const plain = await list(right)
  assert.deepEqual(await list(left), plain)
  const expected = structuredClone(guided)
  const code = expected.tools.find((tool: { name: string }) => tool.name === 'pc_code')
  assert.ok(code.description.endsWith('\n' + workingGuide))
  code.description = code.description.slice(0, -workingGuide.length - 1)
  assert.deepEqual(plain, expected)
  await reader.error('pc_write', change, 'denied')
  const written = await author.ok('pc_write', change)
  assert.equal((await reader.ok('pc_read', read)).text, 'revised')
  assert.deepEqual(toggle('on'), { harnessEnabled: true })
  assert.deepEqual(toggle('on'), { harnessEnabled: true })
  assert.equal(await manager(), true)
  assert.deepEqual(await list(left), guided)
  assert.deepEqual(await list(right), guided)
  assert.equal((await author.ok('pc_write', change)).version, written.version)
  assert.deepEqual(await f.list('grants'), grants)
  t.diagnostic('tools/list bytes enabled ' + Buffer.byteLength(JSON.stringify(guided)) +
    ', disabled ' + Buffer.byteLength(JSON.stringify(plain)))
})

test('malformed preferences leave the existing choice alone', async t => {
  const f = await engine(t)
  await f.run('harness', 'off', '--json')
  for (const args of [[], ['on'], ['yes', '--json'], ['on', '--json', 'off']]) {
    await assert.rejects(f.run('harness', ...args), /Expected harness/)
  }
  assert.deepEqual(await f.list('harness', 'status'), { harnessEnabled: false })
})

test('turning the guide off leaves a running command, its receipt and another home alone', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const worker = await c.add('runner')
  const job = await worker.ok('pc_exec', { op: 'probe', program: process.execPath, waitSeconds: 0,
    args: ['-e', 'setTimeout(() => console.log("finished"), 600)'] })
  assert.equal(job.status, 'running')
  await f.run('harness', 'off', '--json')
  const other = execFileSync(process.execPath, [join(import.meta.dirname, '../../src/cli.ts'), 'harness', 'status', '--json'],
    { env: { ...process.env, ILSON_HOME: join(f.root, 'other') }, encoding: 'utf8', windowsHide: true })
  assert.equal(JSON.parse(other).harnessEnabled, true)
  assert.equal((await f.list('harness', 'status')).harnessEnabled, false)
  const result = await worker.ok('pc_job', { op: 'probe', waitSeconds: 10 })
  assert.equal(result.job, job.job)
  assert.equal(result.status, 'exited')
  assert.equal(result.code, 0)
  assert.equal(result.output.trim(), 'finished')
})

const markers = () => {
  const db = openDatabase()
  try {
    return db.prepare("SELECT name FROM flags WHERE name GLOB 'harness-guide:*'").all().map(row => String(row.name))
  } finally { db.close() }
}
const live = () => {
  const db = openDatabase()
  try { return String(db.prepare('SELECT boot FROM router').get()!.boot) } finally { db.close() }
}
const edit = (sql: string, ...values: string[]) => {
  const db = openDatabase()
  try { db.prepare(sql).run(...values) } finally { db.close() }
}

test('CLI revision comes only from the live boot, even when the guide is off', async t => {
  const f = await engine(t)
  const revision = async () => (await f.list('status')).router.harnessRevision
  const key = 'harness-revision:' + live()
  assert.equal(await revision(), 'V18')
  await f.run('harness', 'off', '--json')
  assert.equal(await revision(), 'V18')
  edit('UPDATE numbers SET value=10 WHERE name=?', key)
  assert.equal(await revision(), 'V10')
  edit('DELETE FROM numbers WHERE name=?', key)
  edit("INSERT INTO numbers VALUES ('harness-revision:old',11)")
  assert.equal(await revision(), undefined)
  edit('INSERT INTO numbers VALUES (?,11)', key)
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  assert.equal(await revision(), undefined)
  const db = openDatabase()
  try {
    assert.deepEqual(db.prepare("SELECT name FROM numbers WHERE name GLOB 'harness-revision:*'").all()
      .map(row => row.name), ['harness-revision:old'])
  } finally { db.close() }
})

test('manager status tells a live router that serves the guide from one that predates it', async t => {
  const f = await engine(t)
  const status = () => f.list('status', '--manager')
  assert.deepEqual(markers(), ['harness-guide:' + live()])
  let reply = await status()
  assert.equal(reply.router.live, true)
  assert.equal(reply.harnessSupported, true)
  assert.equal(reply.harnessEnabled, true)
  assert.deepEqual(Object.keys(reply), ['setup', 'harnessEnabled', 'harnessSupported', 'stopped', 'enrolling', 'router'])
  // The saved choice and the live capability are independent.
  await f.run('harness', 'off', '--json')
  reply = await status()
  assert.equal(reply.harnessEnabled, false)
  assert.equal(reply.harnessSupported, true)
  await f.run('harness', 'on', '--json')
  // A router from before the guide writes the same router row and never this marker.
  edit("DELETE FROM flags WHERE name GLOB 'harness-guide:*'")
  reply = await status()
  assert.equal(reply.router.live, true)
  assert.equal(reply.harnessEnabled, true)
  assert.equal(reply.harnessSupported, false)
  // A marker left by an earlier run does not vouch for the live one.
  edit('INSERT INTO flags VALUES (?)', 'harness-guide:00000000-0000-4000-8000-000000000000')
  assert.equal((await status()).harnessSupported, false)
  assert.equal((await f.list('harness', 'status')).harnessEnabled, true)
  // Without a live router nothing is claimed either way; the saved choice stays.
  const stopped = live()
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  // A graceful stop removes only its own marker; the one left by an earlier run stays for the next start.
  assert.deepEqual(markers(), ['harness-guide:00000000-0000-4000-8000-000000000000'])
  assert.equal(live(), stopped)
  reply = await status()
  assert.equal(reply.router.live, false)
  assert.equal('harnessSupported' in reply, false)
  assert.equal(reply.harnessEnabled, true)
  // The next run replaces the stale marker with its own.
  // Same port: a local home is pinned to its first loopback issuer. Closed here, before the fixture removes the home.
  const next = await startRouter({ port: Number(new URL(f.url).port), local: true })
  try {
    assert.deepEqual(markers(), ['harness-guide:' + live()])
    assert.equal((await status()).harnessSupported, true)
  } finally {
    next.http.close()
    next.http.closeAllConnections()
    await next.closed
  }
  assert.deepEqual(markers(), [])
})

const flags = () => {
  const db = openDatabase()
  try { return db.prepare('SELECT name FROM flags').all().map(row => String(row.name)) } finally { db.close() }
}

test('a stopped router leaves no marker of its own, after a partial start too, and a database fault never holds up shutdown', async t => {
  const f = await engine(t)
  const port = Number(new URL(f.url).port)
  const restart = () => startRouter({ port, local: true })
  const stop = async (router: { http: Awaited<ReturnType<typeof startRouter>>['http'], closed: Promise<void> }) => {
    router.http.close()
    router.http.closeAllConnections()
    await router.closed
  }
  assert.deepEqual(flags(), ['harness-guide:' + live()])
  // A fresh home that served nobody keeps no flags once its router stops.
  await stop(f)
  assert.deepEqual(flags(), [])
  // A start that fails after writing its marker still removes it, and keeps a crash marker of an earlier boot out.
  edit('INSERT INTO flags VALUES (?)', 'harness-guide:00000000-0000-4000-8000-000000000000')
  edit("DELETE FROM numbers WHERE name='stop'")
  await assert.rejects(restart())
  assert.deepEqual(flags(), [])
  edit("INSERT INTO numbers VALUES ('stop',0)")
  // A database fault while clearing the marker is logged; shutdown completes and the next start replaces the marker.
  const next = await restart()
  const boot = live()
  edit("CREATE TRIGGER keep BEFORE DELETE ON flags WHEN old.name GLOB 'harness-guide:*' BEGIN SELECT RAISE(ABORT, 'held'); END")
  await stop(next)
  assert.equal(next.http.listening, false)
  assert.deepEqual(flags(), ['harness-guide:' + boot])
  edit('DROP TRIGGER keep')
  const last = await restart()
  try {
    assert.deepEqual(flags(), ['harness-guide:' + live()])
    assert.notEqual(live(), boot)
  } finally { await stop(last) }
  assert.deepEqual(flags(), [])
})

test('a router with another tool provider does not claim the guide', async t => {
  const f = await setup(t)
  const reply = await f.list('status', '--manager')
  assert.equal(reply.router.live, true)
  assert.equal(reply.harnessSupported, false)
  assert.deepEqual(markers(), [])
})

test('the owner can put their own guide in place of the built-in one and return to it', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const plain = await f.connect([])
  const cli = (action: string, input = '') => JSON.parse(execFileSync(process.execPath,
    [join(import.meta.dirname, '../../src/cli.ts'), 'harness', 'guide', action, '--json'], { input, encoding: 'utf8', windowsHide: true }))
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example', version: '1.0' } }
  const sent = async (from = c) => (await from.rpc('initialize', params)).instructions as string | undefined
  const code = async (from = c) => (await from.rpc('tools/list', {})).tools.find((tool: { name: string }) => tool.name === 'pc_code').description as string
  const first = cli('show'), before = [await sent(), await code()]
  assert.deepEqual([first.status, first.enabled, first.custom, first.text], ['ok', true, false, workingGuide])

  const text = 'Tell me your plan first.\n\nRun the related tests before you finish. 끝나면 짧게 보고하세요.'
  const saved = cli('set', JSON.stringify({ text: '  ' + text.replaceAll('\n', '\r\n') + '\n' }))
  assert.deepEqual([saved.status, saved.applied, saved.custom, saved.text], ['ok', true, true, text])
  for (const from of [c, plain]) {
    assert.equal(await sent(from), first.fixed + '\n\n' + text)
    assert.ok((await code(from)).endsWith('\n' + text))
    assert.ok(!(await code(from)).includes(workingGuide))
  }
  await f.run('harness', 'off', '--json')
  assert.equal(await sent(), undefined)
  assert.ok(!(await code()).includes(text))
  assert.deepEqual([cli('show').enabled, cli('show').text], [false, text])
  await f.run('harness', 'on', '--json')

  // Two open pages: the one that looked at the older text does not overwrite the newer one.
  assert.equal(manageHarnessGuide('apply', { text: 'Older page', baseline: first.baseline }).status, 'changed')
  const { baseline } = cli('show')
  for (const [bad, status] of [['', 'empty'], [' \n ', 'empty'], ['x'.repeat(first.limit + 1), 'too_long'], ['a\0b', 'invalid']] as const)
    assert.equal(manageHarnessGuide('apply', { text: bad, baseline }).status, status)
  assert.equal(manageHarnessGuide('apply', { text, baseline, enabled: false }).status, 'invalid')
  assert.equal(cli('show').text, text)

  const reset = cli('reset')
  assert.deepEqual([reset.custom, reset.text, reset.baseline], [false, workingGuide, first.baseline])
  assert.deepEqual([await sent(), await code()], before)
  // The built-in text saved unchanged follows later versions, like never having been edited.
  assert.equal(cli('set', JSON.stringify({ text: workingGuide })).custom, false)
})
