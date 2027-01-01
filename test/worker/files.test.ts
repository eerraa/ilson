import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, copyFileSync, openSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Session } from 'node:inspector/promises'
import { read } from '../../src/worker/files.ts'
import { Call, schemas, hash } from '../../src/worker/protocol.ts'
import { fixture, launcher, limits, node } from './fixture.ts'

test('a tight root listing keeps the first entry ahead of optional permission details', t => {
  const { root, configuration } = fixture(t)
  const name = 'sample.txt'
  writeFileSync(join(root, name), '')
  const config = configuration()
  const page = () => read(config, schemas.pc_read.parse({ path:'.' }), new Call(1, Date.now() + 5000))
  const initial = page()
  assert.ok('access' in initial)
  const { access, ...listing } = initial
  assert.deepEqual(access, { write:true, commands:'none' })
  config.limits.answerBytes = Buffer.byteLength(JSON.stringify(listing)) + 8
  assert.deepEqual(page(), listing)
  assert.equal(listing.entries[0]?.name, name)
})

test('UTF-8 pages, changed cursor, directory, Korean and long paths', async t => {
  const { root, start } = fixture(t)
  const { ok, error } = await start({ limits: { ...limits, answerBytes: 512 } })
  const path = '가'.repeat(80) + '/' + '나'.repeat(90) + '/' + '다'.repeat(90) + '/한글.txt'
  const content = '가😀"\\'.repeat(200) + '\r\nnext\nlast'
  const { version } = await ok('pc_write', { path, content, op: 'long', mode: 'create' })
  assert.equal(readFileSync(join(root, path), 'utf8'), content)
  let page = await ok('pc_read', { path, limit: 1 })
  const first = page.nextCursor
  assert.ok(first)
  let text = page.text
  while (page.nextCursor) {
    page = await ok('pc_read', { path, limit: 1, cursor: page.nextCursor })
    text += page.text
  }
  assert.equal(text, content)
  assert.equal(page.version, version)
  const { version: current } = await ok('pc_write', { path, content: 'more', mode: 'append', base: version, op: 'app' })
  const staleRead = await error('pc_read', { path, cursor: first }, 'changed')
  const staleWrite = await error('pc_write', { path, content, mode: 'replace', base: version, op: 'bad' }, 'changed')
  for (const stale of [staleRead, staleWrite]) {
    assert.equal(stale.version, current)
    assert.match(stale.message, /pc_read.*without.*cursor.*version/i)
  }
  await error('pc_write', { path, content, mode: 'create', op: 'again' }, 'exists')
  writeFileSync(join(root, 'nul-byte'), Buffer.from([0]))
  writeFileSync(join(root, 'invalid'), Buffer.from([255]))
  for (const path of ['nul-byte', 'invalid']) await error('pc_read', { path }, 'not_text')
  const dir = await ok('pc_read', { path: '.', limit: 1 })
  assert.deepEqual(dir.entries, [{ name: 'invalid', kind: 'file', size: 1 }])
  assert.equal(dir.folder, root)
  assert.equal((await ok('pc_read', { path: '.', cursor: dir.nextCursor })).entries[1].kind, 'directory')
})

test('a missing path tells which existing folder to list without echoing the path', async t => {
  const { root, start } = fixture(t)
  mkdirSync(join(root, 'docs'))
  const w = await start()
  const leaf = await w.error('pc_read', { path: 'docs/missing.txt' }, 'not_found')
  assert.match(leaf.message, /pc_read.*parent folder/i)
  const path = 'docs/unknown/unwritten/file.txt'
  const middle = await w.error('pc_read', { path }, 'not_found')
  assert.match(middle.message, /pc_read.*last 3 path components/i)
  assert.doesNotMatch(middle.message, /unknown|unwritten|file\.txt/)
  // The publish path walks the parent alone for the lock, but the caller supplied the full file path.
  const edit = { path, base: hash('x'), op: 'missing-edit', edits: [{ old: 'x', new: 'y' }] }
  for (const [tool, args] of [
    ['pc_edit', { ...edit, check: true }], ['pc_edit', edit],
    ['pc_write', { path, base: edit.base, op: 'missing-write', mode: 'replace', content: 'y' }],
  ] as const) assert.equal((await w.error(tool, args, 'not_found')).message, middle.message)
  assert.deepEqual((await w.ok('pc_read', { path: path.split('/').slice(0, -3).join('/') })).entries, [])
  const top = await w.error('pc_read', { path: 'absent/sub/file' }, 'not_found')
  assert.match(top.message, /pc_read.*"\."/)
})

test('exact edits preserve BOM, CRLF and reject conflicts', async t => {
  const { start, root } = fixture(t)
  const { ok, error } = await start()
  const path = 'text'
  writeFileSync(join(root, path), '\uFEFFabc\r\nabc\r\n')
  const { version: base } = await ok('pc_read', { path })
  for (const [i, edits] of [['abc'], ['ab', 'bc'], [''], ['ABC'], ['abc\n']].entries()) {
    await error('pc_edit', { path, base, exact: true, edits: edits.map(old => ({ old, new: 'z' })), all: i !== 0, op: 'edit' + i }, 'invalid')
  }
  const edited = await ok('pc_edit', { path, base, edits: [{ old: 'ab', new: '한' }, { old: 'c', new: 'x' }], all: true, op: 'edit' })
  assert.match(edited.diff, /-ab\n\+한/)
  assert.equal(readFileSync(join(root, path), 'utf8'), '\uFEFF한x\r\n한x\r\n')
  await error('pc_edit', { path, base, op: 'stale', edits: [{ old: 'abc', new: '' }] }, 'changed')
  writeFileSync(join(root, path), 'a'.repeat(4 * 1024 * 1024 + 1))
  const page = await ok('pc_read', { path })
  assert.ok(page.nextCursor)
  await error('pc_edit', { path, base: page.version, op: 'big', edits: [{ old: 'a', new: '' }] }, 'too_large')
})

test('a truncated edit diff keeps the new version, and file pages stop at 2000 lines', async t => {
  const { start, root } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 8192 } })
  writeFileSync(join(root, 'file'), 'x\n'.repeat(2001))
  const page = await w.ok('pc_read', { path: 'file', limit: 5000 })
  assert.equal(page.text, 'x\n'.repeat(2000))
  assert.equal((await w.ok('pc_read', { path: 'file', cursor: page.nextCursor })).line, 2001)
  const result = await w.ok('pc_edit', { path: 'file', base: page.version, op: 'many',
    edits: [{ old: 'x', new: 'y' }], all: true })
  assert.equal(result.truncated, true)
  assert.deepEqual([result.replacements, result.firstChangedLine, result.normalized], [2001, 1, true])
  assert.equal(result.version, (await w.ok('pc_read', { path: 'file' })).version)
  assert.equal(readFileSync(join(root, 'file'), 'utf8'), 'y\n'.repeat(2001))
})

test('refused path forms', async t => {
  const { start } = fixture(t)
  const { error } = await start()
  for (const path of ['..', 'a/../b', '/absolute', '\\absolute', 'D:\\absolute', 'D:relative', '\\\\server\\share',
    '\\\\?\\D:\\file', 'a:stream', 'dir/a:b', 'CON', 'con.txt', 'PRN', 'a/NUL.txt', 'aux.bin', 'COM1', 'com9.ini',
    'LPT1', 'LPT².txt', 'a.', 'a ', 'a./b', 'a /b', '', 'a//b', 'a\\\\b', 'a//', './a', '.ilson-tmp-name']) {
    await t.test(JSON.stringify(path), async () => { await error('pc_read', { path }, 'refused_path') })
  }
  await error('pc_write', { path: 'a/', op: 'folder', content: '', mode: 'create' }, 'refused_path')
  // These two say what to write instead.
  for (const [path, how] of [['./a', '"."'], ['../a', '".."'], ['a/../b', '".."']] as const)
    assert.match((await error('pc_read', { path }, 'refused_path')).message, new RegExp('^Invalid path component ' + how.replaceAll('.', '\\.') + '\\. .*(Leave it out|from the root)'))
})

test('junctions and hard links cannot be accessed by tools', async t => {
  const { folder, root, start } = fixture(t)
  const outside = join(folder, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'needle')
  symlinkSync(outside, join(root, 'link'), 'junction')
  linkSync(join(outside, 'secret.txt'), join(root, 'hard.txt'))
  const { ok, error } = await start({ commands: 'all' })
  for (const path of ['link', 'link/secret.txt', 'hard.txt']) await error('pc_read', { path }, 'refused_path')
  await error('pc_write', { path: 'link/new/file', mode: 'create', content: 'x', op: 'link' }, 'refused_path')
  assert.equal(existsSync(join(outside, 'new')), false)
  await error('pc_exec', { ...node('cwd', 'process.exit(1)'), cwd: 'link' }, 'refused_path')
  assert.deepEqual((await ok('pc_read', { path: '.' })).entries, [])
  assert.deepEqual((await ok('pc_glob', { pattern: '**/*.txt' })).files, [])
  assert.deepEqual((await ok('pc_grep', { pattern: 'needle' })).matches, [])
})

test('wrong root identity, overlapping state and unreadable journal are fatal', async t => {
  const { start, rootId, root, stateDir, folder } = fixture(t)
  await start({ rootId: { ...rootId, ino: '0' } }, true)
  await start({ stateDir: join(root, 'nested') }, true)
  await start({ stateDir: folder }, true)
  writeFileSync(join(stateDir, 'journal.db'), 'corrupt')
  await start({}, true)
  writeFileSync(join(stateDir, 'journal.db'), '')
  await start({}, true)
})

test('two workers race on one folder with the same and differently spelled names', async t => {
  const { start, folder, root } = fixture(t)
  const a = await start(), b = await start({ stateDir: join(folder, 'second'), agent: 'two' })
  for (const path of ['target', 'TaRgEt']) {
    writeFileSync(join(root, 'target'), 'initial')
    const { version: base } = await a.ok('pc_read', { path })
    const contents = ['x'.repeat(50000), 'y'.repeat(50000)]
    const results = await Promise.all([a, b].map((w, i) => w.call('pc_write', {
      path: i ? path : 'target', op: path, mode: 'replace', base, content: contents[i],
    })))
    assert.equal(results.filter(r => r.ok).length, 1)
    assert.ok(['busy', 'changed'].includes(results.find(r => !r.ok)!.error.code))
    assert.equal(readFileSync(join(root, path), 'utf8'), contents[results.findIndex(r => r.ok)])
    assert.deepEqual(readdirSync(root).map(s => s.toLowerCase()), ['target'])
  }
})

test('an open target stays intact after in_use retries', async t => {
  const { root, start } = fixture(t)
  const { ok, error } = await start()
  const path = 'held'
  writeFileSync(join(root, path), 'original')
  const { version: base } = await ok('pc_read', { path })
  const holder = spawn(launcher, [process.execPath, '-e',
    'require("fs").openSync("held","r"); console.log("ready"); setInterval(()=>{},1000)'], { cwd: root, windowsHide: true })
  const ended = once(holder, 'close')
  try {
    await once(holder.stdout, 'data')
    const start = Date.now()
    await error('pc_write', { path, mode: 'replace', base, content: 'new', op: 'held' }, 'in_use')
    assert.ok(Date.now() - start >= 900)
    assert.equal(readFileSync(join(root, path), 'utf8'), 'original')
    assert.deepEqual(readdirSync(root), ['held'])
  } finally {
    holder.kill()
    await ended
  }
  await ok('pc_write', { path, mode: 'replace', base, content: 'new', op: 'held' })
  assert.equal(readFileSync(join(root, path), 'utf8'), 'new')
})

test('missing parents keep the ancestor and actual directory locked through publication', async t => {
  const { start, folder, root } = fixture(t)
  const a = await start(), b = await start({ stateDir: join(folder, 'second') })
  const barrier = Promise.withResolvers<() => void>()
  let acquired = 0
  a.controls.acquired = (_, reply) => {
    if (++acquired === 2) barrier.resolve(reply)
    else reply()
  }
  const args = { path: 'new/sub/file', mode: 'create', content: 'first', op: 'first' }
  const first = a.call('pc_write', args)
  const resume = await Promise.race([barrier.promise, first.then(() => assert.fail('No parent lock'))])
  try {
    const locks = a.messages.filter(m => m.op === 'acquire')
    assert.deepEqual(locks.map(m => m.ino), [root, join(root, 'new/sub')].map(p => String(statSync(p, { bigint: true }).ino)))
    assert.equal(new Set(locks.map(m => m.seq)).size, 2)
    for (const path of ['other', 'new/sub/other']) {
      await b.error('pc_write', { ...args, path, op: path }, 'busy')
    }
  } finally { resume() }
  assert.equal((await first).ok, true)
  await b.ok('pc_write', { ...args, op: 'later', path: 'new/sub/other' })
})

test('move-new refuses existing targets and concurrent creates leave one name and one link', async t => {
  const { start, folder, root } = fixture(t)
  const a = await start(), b = await start({ stateDir: join(folder, 'another') })
  // Independent lock tables let both publishers reach the native no-replace operation.
  const replies: (() => void)[] = []
  for (const w of [a, b]) {
    w.controls.independentLocks = true
    w.controls.acquired = (_, reply) => {
      replies.push(reply)
      if (replies.length === 2) for (const resume of replies) resume()
    }
  }
  const results = await Promise.all([a, b].map((w, i) => w.call('pc_write', {
    path: 'target', mode: 'create', content: String(i), op: 'race',
  })))
  assert.equal(results.filter(r => r.ok).length, 1)
  assert.equal(results.find(r => !r.ok)!.error.code, 'exists')
  const target = join(root, 'target')
  assert.deepEqual(readdirSync(root), ['target'])
  assert.equal(statSync(target).nlink, 1)
  const source = join(root, 'source')
  writeFileSync(source, 'other')
  const move = () => spawnSync(launcher, ['--move-new', source, target], { windowsHide: true }).status
  assert.equal(move(), 17)
  assert.equal(readFileSync(target, 'utf8'), String(results.findIndex(r => r.ok)))
  assert.equal(readFileSync(source, 'utf8'), 'other')
  assert.equal(spawnSync(launcher, ['--move-new', source, join(root, 'moved')], { windowsHide: true }).status, 0)
  assert.equal(existsSync(source), false)
  assert.equal(move(), 125)
})

test('publication refuses a parent replaced while its lock is being granted', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  let locks = 0
  w.controls.acquired = (_, reply) => {
    if (++locks === 2) {
      renameSync(join(root, 'parent'), join(root, 'old'))
      mkdirSync(join(root, 'parent'))
    }
    reply()
  }
  await w.error('pc_write', { path: 'parent/file', op: 'switch', mode: 'create', content: 'data' }, 'busy')
  assert.deepEqual(readdirSync(join(root, 'parent')), [])
  assert.deepEqual(readdirSync(join(root, 'old')), [])
})

test('publish permission is renewed on each retry and refusal cleans the temporary file', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'held'
  writeFileSync(join(root, path), 'old')
  const { version: base } = await w.ok('pc_read', { path })
  let fd: number | undefined = openSync(join(root, path), 'r')
  let attempts = 0
  w.controls.permit = m => {
    if (m.for !== 'publish') return true
    assert.ok(readdirSync(root).some(name => name.startsWith('.ilson-tmp-')))
    if (++attempts === 1) return true
    closeSync(fd!)
    fd = undefined
    return false
  }
  try {
    await w.error('pc_write', { path, base, mode: 'replace', op: 'retry', content: 'new' }, 'denied')
    assert.equal(attempts, 2)
    assert.deepEqual(readdirSync(root), [path])
    assert.equal(readFileSync(join(root, path), 'utf8'), 'old')
  } finally { if (fd !== undefined) closeSync(fd) }
})

test('busy before either lock is retryable and reports folders made before the second lock', async t => {
  const { start, stateDir, root } = fixture(t)
  const w = await start()
  const args = { path: 'new/sub/file', mode: 'create', op: 'retry', content: 'one' }
  const db = new DatabaseSync(join(stateDir, 'journal.db'))
  const row = () => db.prepare('SELECT 1 FROM operations WHERE op=?').get(args.op)
  try {
    w.controls.lock = false
    w.controls.acquired = (_, reply) => { assert.equal(row(), undefined); reply() }
    await w.error('pc_write', args, 'busy')
    assert.equal(row(), undefined)
    w.controls.lock = true
    w.controls.acquired = (_, reply) => { w.controls.lock = false; reply() }
    const result = await w.error('pc_write', args, 'busy')
    assert.deepEqual(result.createdFolders, ['new', 'new/sub'])
    assert.equal(row(), undefined)
    w.controls.lock = true
    w.controls.acquired = (_, reply) => reply()
    await w.ok('pc_write', args)
    assert.ok(row())
    assert.equal(readFileSync(join(root, args.path), 'utf8'), 'one')
  } finally { db.close() }
})

test('unexpected empty journals recover but missing or unexpected history is fatal', async t => {
  const { start, stateDir } = fixture(t)
  await start({ journalExpected: true }, true)
  writeFileSync(join(stateDir, 'journal.db'), '')
  const w = await start({ journalExpected: false })
  assert.equal(w.first.journalCreated, true)
  await w.ok('pc_write', { path: 'file', mode: 'create', op: 'one', content: 'data' })
  await w.stop()
  await start({ journalExpected: false }, true)
  assert.equal((await start()).first.journalCreated, false)
})

test('a refused move after mkdir withholds details and frees the unpublished file op', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const args = { path: 'parent/new', mode: 'create', op: 'once', content: 'one' }
  let attempts = 0
  w.controls.permit = () => ++attempts === 1
  const refused = await w.call('pc_write', args)
  assert.equal(refused.effect, true)
  assert.equal(refused.error.code, 'withheld')
  assert.equal(refused.error.createdFolders, undefined)
  assert.deepEqual(readdirSync(join(root, 'parent')), [])
  w.controls.permit = () => true
  const result = await w.ok('pc_write', { ...args, content: 'two' })
  assert.equal(result.createdFolders, undefined)
  assert.equal(readFileSync(join(root, args.path), 'utf8'), 'two')
})

test('a mover with no exit status ends the worker and leaves the op reserved', async t => {
  const { folder, start } = fixture(t)
  const copy = join(folder, 'launcher.exe')
  copyFileSync(launcher, copy)
  const w = await start({ launcher: copy })
  unlinkSync(copy)
  const args = { path: 'file', mode: 'create', op: 'once', content: 'data' }
  await w.error('pc_write', args, 'lost')
  const next = await start()
  await next.error('pc_write', args, 'unknown_outcome')
})

test('publication refuses a newer save made while waiting for the permit', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  for (const mode of ['edit', 'append', 'replace']) {
    const file = join(root, mode)
    writeFileSync(file, 'A')
    const { version: base } = await w.ok('pc_read', { path: mode })
    const tool = mode === 'edit' ? 'pc_edit' : 'pc_write'
    const args = { path: mode, op: mode, base, ...(mode === 'edit'
      ? { edits: [{ old: 'A', new: 'B' }] } : { mode, content: 'B' }) }
    w.controls.permit = () => { writeFileSync(file, 'C'); return true }
    const conflict = await w.error(tool, args, 'changed')
    assert.equal(readFileSync(file, 'utf8'), 'C')
    assert.equal(conflict.version, (await w.ok('pc_read', { path: mode })).version)
    w.controls.permit = () => true
    await w.ok('pc_write', { path: mode, op: mode, base: conflict.version, mode: 'replace', content: 'D' })
  }
})

test('an append without a base adds to what is there, also to a save made while waiting for the permit', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const file = join(root, 'log')
  writeFileSync(file, 'one\n')
  const args = { path: 'log', mode: 'append', op: 'add', content: 'three\n' }
  let saved = false
  w.controls.permit = () => {
    if (!saved) writeFileSync(file, 'one\ntwo\n')
    return saved = true
  }
  const all = 'one\ntwo\nthree\n'
  assert.deepEqual(await w.ok('pc_write', args), { version: hash(all) })
  assert.deepEqual(await w.ok('pc_write', args), { version: hash(all), earlierRun: true })
  assert.equal(readFileSync(file, 'utf8'), all)
  await w.error('pc_write', { ...args, op: 'missing', path: 'missing' }, 'not_found')
  assert.match((await w.error('pc_write', { ...args, op: 'replace', mode: 'replace' }, 'invalid')).message, /base is required for replace$/)
})

test('a competing create at the move frees the op for a different change', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const args = { path: 'race', mode: 'create', op: 'race', content: 'first' }
  w.controls.permit = () => {
    writeFileSync(join(root, args.path), 'winner', { flag: 'wx' })
    return true
  }
  await w.error('pc_write', args, 'exists')
  assert.equal(readFileSync(join(root, args.path), 'utf8'), 'winner')
  w.controls.permit = () => true
  await w.ok('pc_write', { ...args, path: 'other' })
  assert.equal(readFileSync(join(root, 'other'), 'utf8'), 'first')
})

test('one-based file offsets, expected versions, cursors and split lines', async t => {
  const { start, root } = fixture(t)
  const w = await start({ write: false, limits: { ...limits, answerBytes: 512 } })
  const path = 'sample'
  writeFileSync(join(root, path), 'one\r\ntwo\nthree\nfour')
  for (const [offset, text] of [[1, 'one\r\n'], [2, 'two\n'], [4, 'four']] as const) {
    const page = await w.ok('pc_read', { path, offset, limit: 1 })
    assert.deepEqual([page.line, page.endLine, page.totalLines, page.partialLine, page.text], [offset, offset, 4, false, text])
    assert.equal(!!page.nextCursor, offset < 4)
  }
  const page = await w.ok('pc_read', { path, offset: 2, limit: 2 })
  assert.equal(page.endLine, 3)
  const { nextCursor: cursor, version } = page
  assert.deepEqual(await w.ok('pc_read', { path, cursor }), await w.ok('pc_read', { path, offset: 4, version }))
  assert.match((await w.error('pc_read', { path, offset: 5 }, 'invalid')).message, /4 lines total/)
  for (const args of [{ path, offset: 1, cursor }, { path, offset: 0 }, { path: '.', offset: 2 }]) {
    assert.match((await w.error('pc_read', args, 'invalid')).message, /offset/)
  }
  assert.deepEqual(await w.ok('pc_read', { path: '.', offset: 1 }), await w.ok('pc_read', { path: '.' }))
  writeFileSync(join(root, path), '😀'.repeat(512) + '\n')
  for (const args of [{ cursor }, { offset: 4, version }]) await w.error('pc_read', { path, ...args }, 'changed')
  const split = await w.ok('pc_read', { path, offset: 1 })
  assert.deepEqual([split.partialLine, split.endLine, split.totalLines], [true, 1, 2])
  assert.equal((await w.ok('pc_read', { path, offset: 2 })).text, '')
})

test('numbered file reads use source lines across offsets, limits and split UTF-8 pages', async t => {
  const { start, root } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 360 } })
  const path = 'sample', long = '😀"\\'.repeat(100)
  const source = 'one\r\n\n' + long + '\nlast\n'
  writeFileSync(join(root, path), source)
  const raw = await w.ok('pc_read', { path, limit: 1 })
  assert.deepEqual(await w.ok('pc_read', { path, limit: 1, lineNumbers: false }), raw)
  const page = (args: object) => w.ok('pc_read', { path, lineNumbers: true, ...args })
  assert.equal((await page({ offset: 2, limit: 1 })).text, '2: \n')
  let part = await page({ limit: 1 }), text = part.text
  assert.equal(text, '1: one\r\n')
  let split = false
  while (part.nextCursor) {
    split ||= part.partialLine
    part = await page({ cursor: part.nextCursor, limit: 1 })
    text += part.text
    assert.equal(part.version, raw.version)
  }
  assert.equal(split, true)
  assert.equal(text, '1: one\r\n2: \n3: ' + long + '\n4: last\n')
  assert.equal((await page({ offset: 5 })).text, '')
  writeFileSync(join(root, path), '')
  assert.equal((await page({})).text, '')
})

test('batch diagnostics, no-change rejection and reusing a failed op', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'sample'
  writeFileSync(join(root, path), 'unique\none one\naaa')
  const { version: base } = await w.ok('pc_read', { path })
  const args = { path, op: 'fix', base }
  const first = { old: 'unique', new: 'different' }
  for (const [old, expected] of [['missing', /0 matches.*Reread/], ['one', /2 matches.*context/],
    ['', /0 usable matches.*nonempty/], ['nique', /1 matches.*overlaps.*edits\[0\].*Merge/]] as const) {
    const { message } = await w.error('pc_edit', { ...args, edits: [first, { old, new: '' }] }, 'invalid')
    assert.match(message, /edits\[1\]/)
    assert.match(message, expected)
  }
  for (const all of [false, true]) {
    const { message } = await w.error('pc_edit', { ...args, all, edits: [{ old: 'aa', new: '' }] }, 'invalid')
    assert.equal(message, 'edits[0].old has 2 matches that overlap. Add context')
  }
  for (const edits of [[{ old: 'aaa', new: 'aaa' }], [{ old: 'uni', new: 'un' }, { old: 'que', new: 'ique' }]]) {
    assert.match((await w.error('pc_edit', { ...args, edits }, 'invalid')).message, /No change/)
  }
  assert.ok(!w.messages.some(m => m.for === 'publish'))
  const result = await w.ok('pc_edit', { ...args, all: true, edits: [{ old: 'one', new: '1' }] })
  assert.deepEqual([result.replacements, result.firstChangedLine], [2, 2])
})

test('LF-view edits keep BOM, local endings and original offsets, exact mode is verbatim and fingerprinted', async t => {
  const { start, root } = fixture(t)
  let w = await start()
  for (const [i, [original, expected]] of [
    ['a\r\nb\r\nc', 'a\r\nB\r\nc'],
    ['\uFEFFa\r\nb\r\nc', '\uFEFFa\r\nB\r\nc'],
    ['prefix\na\r\nb\nc', 'prefix\na\r\nB\nc'],
    ['a\rb\rc', 'a\rB\rc'],
  ].entries()) {
    const path = String(i)
    writeFileSync(join(root, path), original!)
    const { version: base } = await w.ok('pc_read', { path })
    const args = { path, base, op: path, edits: [{ old: 'a\nb', new: 'a\nB' }] }
    await w.error('pc_edit', { ...args, exact: true }, 'invalid')
    const result = await w.ok('pc_edit', args)
    assert.equal(readFileSync(join(root, path), 'utf8'), expected)
    assert.equal(result.normalized, true)
    assert.equal(result.bomPreserved, i === 1)
    assert.equal(result.diff, i === 3 ? '@@ offset 0 @@\n-a\rb\n+a\rB\n' : '@@ offset ' + original!.indexOf('b') + ' @@\n-b\n+B\n')
    assert.equal(result.firstChangedLine, i === 2 ? 3 : i === 3 ? 1 : 2)
    await w.error('pc_edit', { ...args, exact: true }, 'invalid')
    await w.stop()
    w = await start()
    assert.deepEqual(await w.ok('pc_edit', { ...args, exact: false }), { ...result, earlierRun: true })
  }
  const path = '1'
  const { version: base } = await w.ok('pc_read', { path })
  const args = { path, base, op: 'exact', exact: true, edits: [{ old: '\uFEFFa\r\n', new: 'A\n' }] }
  const result = await w.ok('pc_edit', args)
  assert.equal(result.normalized, false)
  assert.equal(readFileSync(join(root, path), 'utf8'), 'A\nB\r\nc')
  assert.deepEqual(await w.ok('pc_edit', args), { ...result, earlierRun: true })
  await w.error('pc_edit', { ...args, exact: false }, 'invalid')
})

test('the first line of a file with a BOM is edited as it was read, and the BOM stays', async t => {
  const { start, root } = fixture(t)
  const { ok, error } = await start()
  const path = 'text'
  writeFileSync(join(root, path), '\uFEFFa 1\r\na 1\r\n')
  for (const [i, next] of ['\uFEFFa 2\r\n', 'a 3\n'].entries()) {
    const { version: base, text: old } = await ok('pc_read', { path, limit: 1 })
    assert.equal(old, '\uFEFFa ' + (i + 1) + '\r\n')
    const { replacements, bomPreserved } = await ok('pc_edit', { path, base, op: 'edit' + i, edits: [{ old, new: next }] })
    assert.deepEqual([replacements, bomPreserved], [1, true])
    assert.equal(readFileSync(join(root, path), 'utf8'), '\uFEFFa ' + (i + 2) + '\r\na 1\r\n')
  }
  const { version: base } = await ok('pc_read', { path })
  assert.match((await error('pc_edit', { path, base, op: 'mark', edits: [{ old: '\uFEFF', new: '' }] }, 'invalid')).message, /^No change/)
})

test('mixed newline seams preserve two breaks and a normalized no-op never rewrites the file', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'mixed'
  const original = 'p\rx\na\r\nb\nc'
  writeFileSync(join(root, path), original)
  const { version: base } = await w.ok('pc_read', { path })
  const args = { op: 'seam', path, base }
  const noChange = await w.error('pc_edit', { ...args, edits: [{ old: 'a\nb\nc', new: 'a\nb\nc' }] }, 'invalid')
  assert.match(noChange.message, /No change/)
  assert.equal(readFileSync(join(root, path), 'utf8'), original)
  await w.ok('pc_edit', { ...args, edits: [{ old: 'x', new: '' }, { old: 'c', new: 'c\r\nd' }] })
  assert.equal(readFileSync(join(root, path), 'utf8'), 'p\r\n\na\r\nb\nc\nd')
})

test('bound reads report a raw version change even to non-text, within the size limit', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'x', file = join(root, path)
  writeFileSync(file, 'a\nb')
  const { nextCursor: cursor, version } = await w.ok('pc_read', { path, limit: 1 })
  for (const data of [Buffer.of(255), Buffer.from('a\0b')]) {
    writeFileSync(file, data)
    for (const binding of [{ cursor }, { version }]) {
      assert.equal((await w.error('pc_read', { path, ...binding }, 'changed')).version, hash(data))
    }
    await w.error('pc_read', { path }, 'not_text')
  }
  truncateSync(file, 64 * 1024 * 1024 + 1)
  await w.error('pc_read', { path, cursor }, 'too_large')
})

for (const [name, replacement, expected] of [
  ['unchanged range', 'a\nb\nc', 'X\na\r\nb\nc'],
  ['changed range', 'a\nB\nc', 'X\na\r\nB\nc'],
] as const) test('mixed-ending batch preserves ' + name, async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const original = 'x\na\r\nb\nc', path = 'batch'
  writeFileSync(join(root, path), original)
  const args = { op: 'batch', path, base: hash(original), edits: [{ old: 'x', new: 'X' }, { old: 'a\nb\nc', new: replacement }] }
  await w.error('pc_edit', { ...args, edits: [...args.edits, { old: 'b', new: 'b' }] }, 'invalid')
  assert.equal((await w.ok('pc_edit', { ...args, check: true })).replacements, 2)
  const result = await w.ok('pc_edit', args)
  assert.equal(readFileSync(join(root, path), 'utf8'), expected)
  assert.deepEqual(applyDiff(original, result.diff), Buffer.from(expected))
})

test('mixed-ending batch retains interior context shifted by an insertion', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const original = 'head\r\na\nb\rc\nd\r\ntail', path = 'context'
  writeFileSync(join(root, path), original)
  const replacement = 'HEAD\nextra\na\nb\nc\nd\nTAIL'
  await w.ok('pc_edit', { op: 'context', path, base: hash(original),
    edits: [{ old: 'head\na\nb\nc\nd\ntail', new: replacement }] })
  const actual = readFileSync(join(root, path), 'utf8')
  assert.equal(actual.replace(/\r\n?/g, '\n'), replacement)
  assert.ok(actual.includes('a\nb\rc\nd\r\n'), JSON.stringify(actual))
})

test('inserting a line after unchanged context keeps the context line terminator', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const original = 'head\r\nkeep\ntail', after = 'HEAD\nkeep\ninsert\ntail', path = 'context'
  writeFileSync(join(root, path), original)
  const { diff } = await w.ok('pc_edit', { op: 'context-tail', path, base: hash(original),
    edits: [{ old: 'head\nkeep\ntail', new: after }] })
  const actual = readFileSync(join(root, path), 'utf8')
  assert.deepEqual(applyDiff(original, diff), Buffer.from(actual))
  assert.equal(actual.replace(/\r\n?/g, '\n'), after)
  assert.ok(actual.includes('keep\n'), JSON.stringify(actual))
})

test('a new copy of a later line cannot steal unique unchanged interior context', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'context', original = 'head\r\na\nb\rc\n}\r\nz\rtail'
  const replacement = 'HEAD\n}\na\nb\nc\n}\nZ\nTAIL'
  writeFileSync(join(root, path), original)
  const { diff } = await w.ok('pc_edit', { op: 'context-copy', path, base: hash(original),
    edits: [{ old: original, new: replacement }] })
  const actual = readFileSync(join(root, path), 'utf8')
  assert.deepEqual(applyDiff(original, diff), Buffer.from(actual))
  assert.equal(actual.replace(/\r\n?/g, '\n'), replacement)
  assert.ok(actual.includes('a\nb\rc\n'), JSON.stringify(actual))
})

test('insertions use local CR, LF and CRLF including repeated targets and EOF', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  for (const [source, old, replacement, expected] of [
    ['a\rb\nc', 'a\nb', 'a\nB', 'a\rB\nc'],
    ['a\r\nb\rc', 'c', 'C\nD', 'a\r\nb\rC\rD'],
    ['x\rx\nx\r\nx\rx', 'x', 'X\r\nY', 'X\rY\rX\nY\nX\r\nY\r\nX\rY\rX\rY'],
  ] as const) {
    const file = join(root, 'x')
    writeFileSync(file, source)
    await w.ok('pc_edit', { op: hash(source), path: 'x', base: hash(source), all: true, edits: [{ old, new: replacement }] })
    assert.equal(readFileSync(file, 'utf8'), expected)
  }
})

test('firstChangedLine is a readable LF segment even after lone CR', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  for (const lead of ['a\r', 'a\n', 'a\r\n', 'a\rb\r\nc\rd\n', 'a\nb\rc\r']) {
    const source = lead + 'x\ry'
    writeFileSync(join(root, 'x'), source)
    const { firstChangedLine: offset } = await w.ok('pc_edit', {
      op: hash(lead), path: 'x', base: hash(source), edits: [{ old: 'x', new: 'X' }],
    })
    const page = await w.ok('pc_read', { path: 'x', offset, limit: 1 })
    assert.deepEqual([offset, page.line, page.endLine], Array(3).fill(lead.split('\n').length))
    assert.ok(page.text.includes('X'))
  }
})

test('the diff leaves out equal lines before and after a change', async t => {
  const { start, root } = fixture(t)
  const w = await start(), source = 'a\nb\nc\nd\r\ne\r\n'
  writeFileSync(join(root, 'x'), source)
  const { diff } = await w.ok('pc_edit', { op: 'one', path: 'x', base: hash(source),
    edits: [{ old: 'a\nb\nc\n', new: 'a\nB\nc\n' }, { old: 'd\ne\n', new: 'd\nnew\ne\n' }] })
  assert.equal(diff, '@@ offset 2 @@\n-b\n+B\n@@ offset 9 @@\n-e\r\n+new\r\n+e\r\n')
  assert.deepEqual(applyDiff(source, diff), readFileSync(join(root, 'x')))
})

// Parse on LF only. A literal CR at the end of a signed line is part of the edit.
function applyDiff(source: string, diff: string) {
  const lines = diff.split('\n')
  assert.equal(lines.pop(), '')
  let result = '', last = 0
  function take(sign: string) {
    const values = []
    while (lines[0]?.startsWith(sign)) values.push(lines.shift()!.slice(1))
    assert.ok(values.length)
    return values.join('\n')
  }
  while (lines.length) {
    const start = Number(/^@@ offset (\d+) @@$/.exec(lines.shift()!)![1])
    const old = take('-')
    assert.ok(start >= last)
    assert.equal(source.slice(start, start + old.length), old)
    result += source.slice(last, start) + take('+')
    last = start + old.length
  }
  return Buffer.from(result + source.slice(last))
}

test('untruncated hunks reproduce published bytes across all mixed-ending seams', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  let n = 0
  async function check(source: string, edits: object[], all = false) {
    const file = join(root, 'x')
    writeFileSync(file, source)
    const result = await w.ok('pc_edit', { op: String(n++), path: 'x', base: hash(source), edits, all })
    assert.equal(result.truncated, false)
    assert.deepEqual(applyDiff(source, result.diff), readFileSync(file), JSON.stringify(source))
  }
  await check('a\rx\nb', [{ old: 'x', new: '' }])
  await check('a\rxy\nb', [{ old: 'x', new: '' }, { old: 'y', new: '\nY' }])
  const endings = ['\r', '\n', '\r\n']
  for (const a of endings) for (const b of endings) for (const c of endings) for (const bom of ['', '\uFEFF']) {
    const lead = bom + '😀a' + a
    await check(lead + 'b' + b + 'c' + c + 'd', [{ old: 'b\n', new: 'B\n' }, { old: 'c\nd', new: '\nD' }])
    await check(lead + 'x' + b + 'x' + c + 'd', [{ old: 'x', new: '' }], true)
  }
  assert.equal(n, 110)
})

test('stale mutation bases return the raw version before text validation', async t => {
  const { root, start } = fixture(t)
  const w = await start()
  const data = Buffer.of(255)
  writeFileSync(join(root, 'file'), data)
  for (const mode of ['append', 'replace', 'edit']) {
    const args = { path: 'file', base: hash('a'), op: mode }
    const error = mode === 'edit'
      ? await w.error('pc_edit', { ...args, edits: [{ old: 'a', new: 'b' }] }, 'changed')
      : await w.error('pc_write', { ...args, mode, content: 'b' }, 'changed')
    assert.equal(error.version, hash(data))
    await w.ok('pc_write', { path: mode, mode: 'create', op: mode, content: 'ok' })
  }
  assert.deepEqual(readFileSync(join(root, 'file')), data)
})

test('repeated small read pages count LF only within a block of a freshly verified version', async t => {
  const { root, configuration } = fixture(t)
  const config = configuration()
  const path = 'lines', file = join(root, path)
  const page = (args: object) => read(config, schemas.pc_read.parse({ path, limit: 1, ...args }),
    new Call(1, Date.now() + 5000))
  writeFileSync(file, 'x\n'.repeat(1024 * 1024))
  let first: ReturnType<typeof page>
  // Measure loop work independently of disk speed and CPU contention.
  const session = new Session()
  session.connect()
  try {
    await session.post('Profiler.enable')
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true })
    first = page({ offset: 32768 })
    await session.post('Profiler.takePreciseCoverage')
    const next = page({ cursor: first.nextCursor })
    const { result } = await session.post('Profiler.takePreciseCoverage')
    const source = result.find(entry => entry.url.endsWith('/worker/files.ts'))!
    const iterations = Math.max(...source.functions.flatMap(fn => fn.ranges.map(r => r.count)))
    assert.ok(iterations > 0 && iterations <= 65536, 'repeated loop iterations: ' + iterations)
    assert.ok('text' in next)
    assert.deepEqual([next.line, next.text, next.totalLines], [32769, 'x\n', 1048577])
  } finally { session.disconnect() }
  assert.throws(() => page({ cursor: first.nextCursor!.replace(':32769:', ':32768:') }), { code: 'invalid' })
  writeFileSync(file, 'x'.repeat(2 * 1024 * 1024))
  assert.throws(() => page({ cursor: first.nextCursor }), { code: 'changed' })
  writeFileSync(file, 'a\n' + 'x'.repeat(3 * 65536) + '\nb\n')
  const middle = page({ offset: 2 })
  assert.ok('text' in middle && middle.text.startsWith('x') && middle.partialLine)
  const last = page({ offset: 3 })
  assert.ok('text' in last && last.text === 'b\n' && last.totalLines === 4)
})

test('interrupted numeric mover exit after publication preserves the reservation', async t => {
  const { root, start } = fixture(t)
  const preload = [
    "import child from 'node:child_process'",
    "import { syncBuiltinESMExports } from 'node:module'",
    "const spawn = child.spawn",
    "child.spawn = (...args) => {",
    "  const move = spawn(...args), emit = move.emit",
    "  if (args[1][0] === '--move-new') move.emit = (name, code, ...rest) =>",
    "    emit.call(move, name, name === 'close' && !code ? 0xC000013A : code, ...rest)",
    "  return move",
    "}",
    "syncBuiltinESMExports()",
  ].join('\n')
  const w = await start({}, false, { NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64') })
  const args = { path: 'file', mode: 'create', op: 'once', content: 'data' }
  const answer = await w.call('pc_write', args)
  assert.equal(readFileSync(join(root, args.path), 'utf8'), 'data')
  assert.equal(answer.error.code, 'lost')
  unlinkSync(join(root, args.path))
  await (await start()).error('pc_write', args, 'unknown_outcome')
  assert.equal(existsSync(join(root, args.path)), false)
})
