import assert from 'node:assert/strict'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import fs, { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Call, schemas } from '../../src/worker/protocol.ts'
import { find } from '../../src/worker/search.ts'
import { fileOutputs } from '../../src/worker/file-outputs.ts'
import { search } from '../../src/worker/search-pool.ts'
import { fixture, limits, node } from './fixture.ts'

test('sorted glob, literal grep, regex, context, and inherited ignore rules', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  function file(path: string, text = 'hidden') {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text)
  }
  file('.gitignore', '# subset\n*.log\n!keep.log\n/anchor.txt\nbuild/\n**/gen/**/*.txt\n')
  file('one/.gitignore', '/here.txt\n!note.log\n')
  for (const path of ['.git/config', 'one/build/file', 'build/out', 'anchor.txt', 'one/here.txt',
    'tmp.log', 'one/inner/gen/deep/data.txt', 'gen/skip.txt']) file(path)
  const names = ['keep.log', 'one/anchor.txt', 'one/inner/here.txt', 'one/note.log', 'one/ok.txt', 'test.txt']
  for (const path of names) file(path, 'prev\r\nMatch.a\r\nafter\nmatchZa\n')
  const page = await w.ok('pc_glob', { pattern: '**/*' })
  assert.equal('ignore' in page, false)
  assert.deepEqual(page.files, ['.gitignore', 'keep.log', 'one/.gitignore', ...names.slice(1)])
  const literal = await w.ok('pc_grep', { pattern: 'match.a', ignoreCase: true, glob: '**/*.txt', context: 1 })
  assert.equal(literal.matches.length, 4)
  assert.deepEqual(literal.matches[0], { path: names[1], line: 2, text: 'Match.a', before: ['prev'], after: ['after'] })
  const regex = await w.ok('pc_grep', { path: 'one', pattern: '^match.a$', ignoreCase: true, literal: false })
  assert.equal(regex.matches.length, 8)
  assert.equal((await w.ok('pc_grep', { path: 'one', pattern: '(?i)^match.a$', literal: false })).matches.length, 8)
  assert.deepEqual((await w.ok('pc_grep', { pattern: 'hidden' })).matches, [])
  // A regex sent without literal:false finds nothing. The answer says why; an ordinary miss, a hit and a regex search do not.
  for (const pattern of ['prev|after', '^match', 'match\\.a', 'match.*', 'a$', '(?i)match']) {
    const miss = await w.ok('pc_grep', { pattern })
    assert.deepEqual(miss.matches, [])
    assert.equal(miss.stopReason, 'end')
    assert.match(miss.note, /literal:false/, pattern)
    fileOutputs.pc_grep.parse(miss) // the strict success schema published by pc_code
  }
  for (const args of [{ pattern: 'hidden' }, { pattern: 'a.b(c)' }, { pattern: 'Match.a' }, { pattern: 'x|y', literal: false }])
    assert.equal('note' in await w.ok('pc_grep', args), false, args.pattern)
  await w.error('pc_grep', { literal: false, pattern: '[' }, 'invalid')
})

test('a place named in path is searched even when a rule above it hides it', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const put = (path: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), 'hit') }
  for (const path of ['repo/trees/docs/src/a.c', 'repo/trees/docs/build/b.c', 'repo/out/c.c', 'repo/sub/build/d.c', 'repo/e.log',
    'repo/.git/f.c']) put(path)
  writeFileSync(join(root, 'repo/.gitignore'), '/trees/\nout/*\nbuild/\n*.log\n')
  writeFileSync(join(root, 'repo/trees/docs/.gitignore'), 'build/\n')
  writeFileSync(join(root, 'repo/trees/docs/.git'), 'gitdir: elsewhere\n')
  writeFileSync(join(root, 'repo/sub/.git'), 'gitdir: elsewhere\n')
  const found = async (path: string) => (await w.ok('pc_grep', { path, pattern: 'hit' })).matches.map((m: any) => m.path)
  // From above, the rules hold as before.
  assert.deepEqual(await found('repo'), [])
  // The worktree, a folder and a file in it. Its own rules still count.
  assert.deepEqual(await found('repo/trees/docs'), ['repo/trees/docs/src/a.c'])
  assert.deepEqual(await found('repo/trees/docs/src'), ['repo/trees/docs/src/a.c'])
  assert.deepEqual(await found('repo/trees/docs/src/a.c'), ['repo/trees/docs/src/a.c'])
  assert.deepEqual((await w.ok('pc_glob', { path: 'repo/trees/docs', pattern: '*.c' })).files, ['repo/trees/docs/src/a.c'])
  // A hidden file or folder that is named, and a repository of its own under rules from above.
  assert.deepEqual(await found('repo/e.log'), ['repo/e.log'])
  assert.deepEqual(await found('repo/out/c.c'), ['repo/out/c.c'])
  assert.deepEqual(await found('repo/sub'), ['repo/sub/build/d.c'])
  assert.deepEqual(await found('repo/.git'), [])
})

test('an ignore file is read as Git reads it, and one that cannot be read is named', async t => {
  const { start, root } = fixture(t)
  const w = await start({ commands: 'all' })
  mkdirSync(join(root, 'src/cache'), { recursive: true })
  for (const path of ['cache/x.txt', 'made.txt', 'main.txt', 'tab.txt']) writeFileSync(join(root, 'src', path), 'hit')
  const track = (op: string) => ({ ...node(op, ''), track: ['src'], waitSeconds: 10 })
  // A comment in the Korean code page, spaces at the end of a rule, and more than one block.
  const rules = Buffer.concat([Buffer.from([0x23, 0x20, 0xb0, 0xa1, 10]), Buffer.from('made.txt   \r\ncache/   \r\ntab.txt\t\n'), Buffer.alloc(70_000, '# more\n')])
  writeFileSync(join(root, 'src/.gitignore'), rules)
  assert.deepEqual((await w.ok('pc_glob', { pattern: '**' })).files, ['src/.gitignore', 'src/main.txt', 'src/tab.txt'])
  assert.deepEqual((await w.ok('pc_grep', { path: 'src', pattern: 'hit' })).matches.map((m: any) => m.path), ['src/main.txt', 'src/tab.txt'])
  assert.equal((await w.ok('pc_exec', track('one'))).inputs.state, 'match')
  writeFileSync(join(root, 'src/.gitignore'), Buffer.alloc(1024 * 1024 + 1, '#'))
  for (const [tool, args] of [['pc_glob', { pattern: '**' }], ['pc_grep', { path: 'src', pattern: 'hit' }]] as const)
    assert.match((await w.error(tool, args, 'too_large')).message, /^src\/\.gitignore: /)
  assert.match((await w.error('pc_exec', track('two'), 'too_large')).message, /^src: src\/\.gitignore: /)
})

test('search accepts one trailing separator only on a relative directory, with the original cursor query', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  mkdirSync(join(root, 'src', 'lib'), { recursive: true })
  for (const name of ['a', 'b', 'ignored']) writeFileSync(join(root, 'src', 'lib', name), 'hit')
  writeFileSync(join(root, '.gitignore'), 'src/lib/ignored\n')
  symlinkSync(join(root, 'src'), join(root, 'link'), 'junction')
  for (const tool of ['pc_grep', 'pc_glob']) {
    const pattern = tool === 'pc_grep' ? 'hit' : '*'
    const paths = (page: Record<string, any>) => page.files ?? page.matches.map((m: { path: string }) => m.path)
    for (const path of ['src/', 'src\\', 'src/lib/', 'src\\lib\\']) {
      const args = { pattern, path, limit: 1 }
      const first = await w.ok(tool, args)
      assert.deepEqual(paths(first), ['src/lib/a'])
      const cursor = first.nextCursor
      assert.ok(cursor)
      const mismatch = await w.error(tool, { ...args, path: path.slice(0, -1), cursor }, 'invalid')
      assert.match(mismatch.message, /original query/i)
      const second = await w.ok(tool, { ...args, cursor })
      assert.deepEqual(paths(second), ['src/lib/b'])
      assert.equal(second.nextCursor, null)
      const expired = await w.error(tool, { ...args, cursor }, 'invalid')
      assert.match(expired.message, /restart.*without.*cursor/i)
    }
    assert.deepEqual(paths(await w.ok(tool, { pattern, path: 'src/lib/a' })), ['src/lib/a'])
    assert.deepEqual(await w.ok(tool, { pattern, path: '.' }), await w.ok(tool, { pattern }))
    await w.error(tool, { pattern, path: 'missing/' }, 'not_found')
    for (const path of ['src/lib/a/', 'src/lib/a\\', 'src//', 'src/\\', 'src//lib/', './', '.\\', '..', '../',
      'src/../', 'src/./', '/src/', '\\src\\', 'C:\\src\\', '\\\\server\\share\\', '', '/', '\\', 'link/', 'link/lib/']) {
      await w.error(tool, { pattern, path }, 'refused_path')
    }
  }
})

test('a folder read accepts one trailing separator, a file and any other spelling do not', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  mkdirSync(join(root, 'src', 'lib'), { recursive: true })
  for (const name of ['a', 'b']) writeFileSync(join(root, 'src', 'lib', name), 'hit')
  symlinkSync(join(root, 'src'), join(root, 'link'), 'junction')
  for (const path of ['src/lib/', 'src\\lib\\']) {
    assert.deepEqual(await w.ok('pc_read', { path }), await w.ok('pc_read', { path: 'src/lib' }))
    const { nextCursor } = await w.ok('pc_read', { path, limit: 1 })
    assert.deepEqual((await w.ok('pc_read', { path, cursor: nextCursor })).entries.map((e: { name: string }) => e.name), ['b'])
  }
  await w.error('pc_read', { path: 'missing/' }, 'not_found')
  for (const path of ['src/lib/a/', 'src/lib/a\\', 'src//', 'src/\\', './', '../', 'src/../', '/src/', 'C:\\src\\', '/', 'link/', 'link/lib/'])
    await w.error('pc_read', { path }, 'refused_path')
  await w.error('pc_view', { path: 'src/' }, 'refused_path')
})

test('ordinary hits omit defaults and the last known item ends an exact-limit page', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  mkdirSync(join(root, 'dir'))
  const path = 'dir/hits.txt'
  const file = join(root, path)
  const ended = (page: Record<string, any>) => {
    assert.equal(page.stopReason, 'end')
    assert.equal(page.nextCursor, null)
    assert.equal('ignore' in page, false)
  }
  for (const ending of ['', '\n']) {
    writeFileSync(file, 'hit\n'.repeat(99) + 'hit' + ending)
    const page = await w.ok('pc_grep', { pattern: 'hit' })
    ended(page)
    assert.equal(page.matches.length, 100)
    assert.deepEqual(page.matches[99], { path, line: 100, text: 'hit' })
  }
  ended(await w.ok('pc_glob', { pattern: '*', limit: 1 }))
  writeFileSync(file, 'z'.repeat(65531) + '\nhit\n')
  ended(await w.ok('pc_grep', { path, pattern: 'hit', limit: 1 }))
  writeFileSync(file, 'hit\nhit\n')
  const args = { pattern: 'hit', limit: 1, context: 1 }
  const first = await w.ok('pc_grep', args)
  assert.equal(first.stopReason, 'limit')
  assert.deepEqual(first.matches, [{ path, line: 1, text: 'hit', after: ['hit'] }])
  const next = await w.ok('pc_grep', { ...args, cursor: first.nextCursor })
  ended(next)
  assert.deepEqual(next.matches, [{ path, line: 2, text: 'hit', before: ['hit'] }])
})

test('a selective file filter does not need an empty page after its last known match', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  writeFileSync(join(root, 'a.ts'), 'hit\n')
  writeFileSync(join(root, 'z.log'), 'hit\n')
  const choices = [
    ['pc_glob', { pattern: '*.ts', limit: 1 }],
    ['pc_grep', { pattern: 'hit', glob: '*.ts', limit: 1 }],
  ] as const
  const paths = (page: Record<string, any>) => page.files ?? page.matches.map((hit: { path: string }) => hit.path)
  for (const [tool, args] of choices) {
    const only = await w.ok(tool, args)
    assert.deepEqual(paths(only), ['a.ts'])
    assert.equal(only.stopReason, 'end')
    assert.equal(only.nextCursor, null)
    assert.deepEqual(paths(await w.ok(tool, { ...args, path: 'z.log' })), [])
  }
  // Directories must still be traversed even if their own names don't match.
  mkdirSync(join(root, 'later'))
  writeFileSync(join(root, 'later/b.ts'), 'hit\n')
  writeFileSync(join(root, 'later/z.log'), 'hit\n')
  for (const [tool, args] of choices) {
    const first = await w.ok(tool, args)
    assert.deepEqual(paths(first), ['a.ts'])
    assert.ok(first.nextCursor)
    const next = await w.ok(tool, { ...args, cursor: first.nextCursor })
    assert.deepEqual(paths(next), ['later/b.ts'])
    assert.equal(next.nextCursor, null)
  }
})

test('completed searches release their thread exit listeners', async t => {
  const { root, configuration } = fixture(t)
  writeFileSync(join(root, 'one.txt'), 'one')
  const config = configuration(), args = schemas.pc_glob.parse({ pattern: '*.txt' })
  const run = () => search(config, args, new Call(1, Date.now() + 5000))
  const [[thread], first] = await Promise.all([once(process, 'worker', { signal: AbortSignal.timeout(5000) }), run()])
  try {
    assert.deepEqual(first.files, ['one.txt'])
    const initial = thread.listenerCount('exit')
    for (let i = 0; i < 12; i++) assert.deepEqual((await run()).files, first.files)
    assert.equal(thread.listenerCount('exit'), initial, 'completed searches must not accumulate exit listeners')
  } finally { await thread.terminate() }
})

test('a full page never scans ahead or hides an unsearched line', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  writeFileSync(join(root, 'a'), 'hit\n')
  writeFileSync(join(root, 'b'), 'z'.repeat(1024 * 1024 + 1) + '\n')
  const args = { pattern: 'hit', limit: 1 }
  const first = await w.ok('pc_grep', args)
  assert.equal(first.stopReason, 'limit')
  assert.ok(first.nextCursor)
  const next = await w.ok('pc_grep', { ...args, cursor: first.nextCursor })
  assert.deepEqual(next, { matches: [], nextCursor: null, stopReason: 'end',
    incomplete: true, linesCut: 1, skippedLines: [{ path: 'b', line: 1 }] })
  writeFileSync(join(root, 'a'), 'hit\nnot a match\n')
  const unknown = await w.ok('pc_grep', { ...args, path: 'a' })
  assert.equal(unknown.stopReason, 'limit')
  assert.ok(unknown.nextCursor)
})

test('scan cap resumes in a long line, with bounded matches and pages', async t => {
  const { start, root } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 1024 } })
  writeFileSync(join(root, 'huge'), 'x'.repeat(65 * 1024 * 1024) + 'needle\nneedle' + 'z'.repeat(9000) + '\nneedle\n')
  const args = { pattern: 'needle' }
  const first = await w.ok('pc_grep', args)
  assert.ok(first.nextCursor)
  assert.equal(first.stopReason, 'scanBudget')
  assert.deepEqual(first.matches, [])
  await w.error('pc_grep', { pattern: 'changed', cursor: first.nextCursor }, 'invalid')
  const hits = []
  let linesCut = 0
  let cursor = first.nextCursor
  while (cursor) {
    const next = await w.ok('pc_grep', { ...args, cursor })
    if (next.linesCut) {
      assert.equal(next.incomplete, true)
      assert.deepEqual(next.skippedLines, [{ path: 'huge', line: 1 }])
      linesCut += next.linesCut
    }
    hits.push(...next.matches)
    cursor = next.nextCursor
  }
  assert.equal(linesCut, 1)
  assert.deepEqual(hits.map(hit => hit.line), [2, 3])
  assert.equal(hits[0].truncated, true)
  assert.equal(hits[1].text, 'needle')
})

test('grep pages and glob pages have deterministic continuation', async t => {
  const { start, root } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 600 } })
  const names = []
  for (let i = 0; i < 50; i++) {
    const name = 'file-' + i + '.txt'
    names.push(name)
    writeFileSync(join(root, name), 'a\n')
  }
  for (const tool of ['pc_glob', 'pc_grep']) {
    let cursor
    const results = []
    do {
      const page = await w.ok(tool, { pattern: tool === 'pc_glob' ? '*.txt' : 'a', cursor })
      results.push(...(page.files ?? page.matches.map((hit: { path: string }) => hit.path)))
      cursor = page.nextCursor
      assert.equal(page.stopReason, cursor ? 'bytes' : 'end')
    } while (cursor)
    assert.deepEqual(results, names.sort())
  }
})

test('full-size answers stop at 1000 files or 100 lines', async t => {
  const { root, start } = fixture(t)
  for (let i = 0; i < 1001; i++) writeFileSync(join(root, String(i).padStart(4, '0')), '')
  writeFileSync(join(root, '0000'), 'hit\n'.repeat(101))
  const w = await start()
  const names = await w.ok('pc_glob', { pattern: '*' })
  assert.equal(names.files.length, 1000)
  assert.deepEqual((await w.ok('pc_glob', { pattern: '*', cursor: names.nextCursor })).files, ['1000'])
  const args = { path: '0000', pattern: 'hit' }
  const hits = await w.ok('pc_grep', args)
  assert.equal(hits.matches.length, 100)
  assert.equal((await w.ok('pc_grep', { ...args, cursor: hits.nextCursor })).matches[0].line, 101)
})

test('grep matches before clipping and never anchors on a cut', async t => {
  const { start, root } = fixture(t)
  const w = await start({ write: false })
  const path = 'lines'
  const cap = 1024 * 1024
  writeFileSync(join(root, path), '😀'.repeat(3000) + 'needle' + '한'.repeat(4000) + '\n' +
    'x'.repeat(cap - 6) + 'needle\n' + 'x'.repeat(cap - 6) + 'needleX\nlast\n')
  const page = await w.ok('pc_grep', { pattern: 'needle', context: 1 })
  assert.deepEqual(page.matches.map((m: any) => m.line), [1, 2])
  for (const hit of page.matches) {
    assert.match(hit.text, /needle/)
    assert.doesNotMatch(hit.text, /�/)
    assert.equal(hit.truncated, true)
  }
  assert.equal(page.incomplete, true)
  assert.equal(page.linesCut, 1)
  assert.deepEqual(page.skippedLines, [{ path, line: 3 }])
  assert.deepEqual(page.matches[1].after, ['[not searched]'])
  const regex = await w.ok('pc_grep', { pattern: 'needle$', literal: false })
  assert.deepEqual(regex.matches.map((m: any) => m.line), [2])
  assert.equal(regex.matches[0].truncated, true)
  assert.deepEqual(regex.skippedLines, page.skippedLines)
  assert.match((await w.error('pc_grep', { pattern: '[', literal: false }, 'invalid')).message, /pattern.*Unterminated character class/)
})

test('both file filters accept brace alternatives, classes, exclusions and native separators', async t => {
  const { start, root } = fixture(t)
  const w = await start({ write: false })
  mkdirSync(join(root, 'src/lib'), { recursive: true })
  const files = ['a.ts', 'src/A.TS', 'src/b.tsx', 'src/lib/c.ts', 'src/lib/d.js']
  for (const path of files) writeFileSync(join(root, path), 'yes')
  for (const tool of ['pc_glob', 'pc_grep']) {
    const args = (glob: string) => tool === 'pc_glob' ? { pattern: glob } : { pattern: 'yes', glob }
    for (const [pattern, expected] of [
      ['.\\src\\**\\[a-c].{ts,tsx}', files.slice(1, 4)],
      ['!./src/**/*.{ts,tsx}', [files[0], files[4]]],
      ['[!d].{ts,tsx}', files.slice(0, 4)],
      ['{a.ts,src/{b.tsx,lib/*.js}}', [files[0], files[2], files[4]]],
    ] as const) {
      let cursor, names: string[] = []
      do {
        const page = await w.ok(tool, { ...args(pattern), limit: 1, cursor })
        names.push(...(page.files ?? page.matches.map((m: any) => m.path)))
        cursor = page.nextCursor
        assert.equal(page.stopReason, cursor ? 'limit' : 'end')
      } while (cursor)
      assert.deepEqual(names, expected)
    }
    for (const glob of ['[a-', '[z-a]', '{ts}', '{ts,', 'src//x', '{a,b}'.repeat(8), 'src/+(a)']) {
      const error = await w.error(tool, args(glob), 'invalid')
      assert.match(error.message, tool === 'pc_glob' ? /pattern at character/ : /glob at character/)
    }
    await w.error(tool, { ...args('*'), limit: 0 }, 'invalid')
  }
})

test('search and glob refuse directories over 20000 entries across continuations', async t => {
  const { start, root } = fixture(t)
  for (let i = 0; i <= 20000; i++) writeFileSync(join(root, String(i)), '')
  const w = await start()
  for (const tool of ['pc_glob', 'pc_grep']) {
    let cursor
    for (;;) {
      const page = await w.call(tool, { pattern: 'missing', cursor })
      if (!page.ok) {
        assert.ok(cursor)
        assert.equal(page.error.code, 'too_large')
        break
      }
      cursor = page.result.nextCursor
      assert.ok(cursor)
    }
  }
})

test('time stop returns an intact, single-use continuation', async t => {
  const { configuration, root } = fixture(t)
  const config = configuration()
  writeFileSync(join(root, 'one'), 'hit')
  for (const tool of ['pc_glob', 'pc_grep'] as const) {
    const query = schemas[tool].parse({ pattern: tool === 'pc_glob' ? '*' : 'hit' })
    const call = new Call(1, Date.now() + 5000)
    call.left = () => 10
    const page = await find(config, query, call)
    assert.equal(page.stopReason, 'time')
    const next = { ...query, cursor: page.nextCursor! }
    const resume = new Call(2, Date.now() + 5000)
    assert.equal((await find(config, next, resume)).stopReason, 'end')
    await assert.rejects(find(config, next, resume), { code: 'invalid' })
  }
})

for (const publication of ['in place', 'by rename']) {
  test('grep invalidates a same-length revision changed ' + publication + ' before reusing buffered hits or context', async t => {
    const { start, root } = fixture(t)
    const w = await start({ limits: { ...limits, answerBytes: 1024 } })
    const path = 'x', file = join(root, path)
    for (const [context, lead, length, limit] of [
      [0, 'hit\n', 65532, 1], [1, 'hit\nhit\n', 65528, 1],
      [1, 'hit\nhit\nhit\n', 6, 1], [0, 'hit\n'.repeat(60), 1, 100],
    ] as const) {
      const args = { path, context, limit, pattern: '^A+B$|^hit$', literal: false }
      writeFileSync(file, lead + 'A'.repeat(length) + 'C\n')
      const page = await w.ok('pc_grep', args)
      assert.ok(page.nextCursor)
      assert.equal(page.stopReason, limit === 1 ? 'limit' : 'bytes')
      const next = lead + 'D'.repeat(length) + 'B\n'
      if (publication === 'in place') writeFileSync(file, next)
      else {
        writeFileSync(file + '.new', next)
        renameSync(file + '.new', file)
      }
      const error = await w.error('pc_grep', { ...args, cursor: page.nextCursor }, 'invalid')
      assert.match(error.message, /restart/i)
      await w.error('pc_grep', { ...args, cursor: page.nextCursor }, 'invalid')
    }
  })
}

test('grep strips CR only before LF, including a block boundary', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'x'
  writeFileSync(join(root, path), 'x'.repeat(65530) + '\nabc\r\nabc\r')
  const search = async (pattern: string) => (await w.ok('pc_grep', { path, pattern, literal: false })).matches
  assert.deepEqual(await search('^abc$'), [{ path, line: 2, text: 'abc' }])
  assert.deepEqual(await search('\\r$'), [{ path, line: 3, text: 'abc\r' }])
  // A line of exactly 1 MiB is searched, whatever ends it.
  const longest = 'x'.repeat(1024 * 1024 - 3) + 'END'
  writeFileSync(join(root, path), longest + '\n' + longest + '\r\n' + longest)
  assert.deepEqual((await search('END$')).map((m: any) => m.line), [1, 2, 3])
  writeFileSync(join(root, path), 'x' + longest + '\nx' + longest + '\r\n' + longest + '\r')
  assert.deepEqual((await w.ok('pc_grep', { path, pattern: 'END' })).skippedLines.map((s: any) => s.line), [1, 2, 3])
})

test('grep starts the first line after a BOM, and still finds the BOM', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'x'
  writeFileSync(join(root, path), '\uFEFFabc\nnext\r\nabc\n')
  const search = async (pattern: string) => (await w.ok('pc_grep', { path, pattern, literal: false })).matches
  assert.deepEqual(await search('^abc$'), [{ path, line: 1, text: '\uFEFFabc' }, { path, line: 3, text: 'abc' }])
  assert.deepEqual(await search('^\\uFEFF'), [{ path, line: 1, text: '\uFEFFabc' }])
})

test('grep keeps prior complete hits and names non-text files across blocks, contexts and pages', async t => {
  const { start, root } = fixture(t)
  const w = await start()
  const path = 'x'
  for (const context of [0, 1]) for (const length of [65531, 65532, 65533, 1048577]) {
    for (const invalid of [Buffer.of(0), Buffer.of(255), Buffer.of(0xf0, 0x9f)]) {
      writeFileSync(join(root, path), Buffer.concat([Buffer.from('hit\n' + 'x'.repeat(length)), invalid, Buffer.from('\nhit\n')]))
      const args = { pattern: '^hit$', literal: false, path, limit: 1, context }
      const matches = [], nonText = []
      let cursor
      do {
        const page = await w.ok('pc_grep', { ...args, cursor })
        matches.push(...page.matches)
        if (page.nonText) {
          assert.equal(page.incomplete, true)
          nonText.push(...page.nonText)
        }
        cursor = page.nextCursor
      } while (cursor)
      assert.deepEqual(matches, [{ path, line: 1, text: 'hit' }])
      assert.deepEqual(nonText, [path])
    }
  }
  writeFileSync(join(root, path), 'x'.repeat(65535) + '😀\nhit\n')
  const valid = await w.ok('pc_grep', { path, pattern: 'hit' })
  assert.equal(valid.matches.length, 1)
  assert.equal(valid.incomplete, undefined)
})

test('grep resumes non-text notices across byte pages without losing valid hits or linesCut', async t => {
  const { start, root } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 600 } })
  const paths = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, '0') + '가'.repeat(16))
  for (const path of paths) {
    writeFileSync(join(root, path), Buffer.concat([Buffer.from('hit\n'), Buffer.of(0xf0, 0x9f)]))
  }
  writeFileSync(join(root, 'z'), 'x'.repeat(1024 * 1024 + 1) + '\nhit\n\0')
  const hits = [], stopped = [], cuts = []
  let cursor, pages = 0
  do {
    const page = await w.ok('pc_grep', { pattern: 'hit', cursor })
    hits.push(...page.matches.map((hit: any) => hit.path))
    stopped.push(...page.nonText ?? [])
    cuts.push(...page.skippedLines ?? [])
    if (page.nonText || page.linesCut) assert.equal(page.incomplete, true)
    cursor = page.nextCursor
    assert.equal(page.stopReason, cursor ? 'bytes' : 'end')
    pages++
  } while (cursor)
  assert.ok(pages > 1)
  assert.deepEqual(hits, [...paths, 'z'])
  assert.deepEqual(stopped, hits)
  assert.deepEqual(cuts, [{ path: 'z', line: 1 }])
})

for (const tool of ['pc_glob', 'pc_grep']) {
  test('known final ' + tool + ' answer uses the actual 128-byte envelope', async t => {
    const { root, start } = fixture(t)
    const w = await start({ limits: { ...limits, answerBytes: 128 } })
    const path = tool === 'pc_glob' ? 'x'.repeat(36) : 'x'
    const pattern = tool === 'pc_glob' ? '*' : 'x'
    for (const text of ['x', 'x' + '"'.repeat(22)]) {
      writeFileSync(join(root, path), text)
      const page = await w.ok(tool, { path, pattern, limit: 1 })
      const items = tool === 'pc_glob' ? { files: [path] } : { matches: [{ path, line: 1, text }] }
      assert.deepEqual(page, { ...items, stopReason: 'end', nextCursor: null })
    }
  })
}

test('resuming grep releases consumed line bytes with and without a hit', async t => {
  const { root, configuration } = fixture(t)
  const config = configuration()
  const path = 'file'
  writeFileSync(join(root, path), 'x'.repeat(1048565) + '\n' + 'z\n'.repeat(32768))
  const page = (pattern: string, cursor?: string) => find(config, schemas.pc_grep.parse({ path, pattern, limit: 1, cursor }),
    new Call(1, Date.now() + 5000))
  for (const pattern of ['z', '']) {
    const first = await page(pattern)
    const reads = t.mock.method(fs, 'readSync')
    syncBuiltinESMExports()
    try {
      const second = await page(pattern, first.nextCursor!)
      assert.ok('matches' in second)
      assert.deepEqual(second.matches, [{ path, line: pattern ? 3 : 2, text: 'z' }])
      const bytes = reads.mock.calls.reduce((n, call) => n + Number(call.result), 0)
      assert.ok(bytes > 0 && bytes <= 65536, 'reread ' + bytes + ' bytes')
    } finally { reads.mock.restore(); syncBuiltinESMExports() }
  }
})

test('clipped grep context is distinguished from a complete line', async t => {
  const { root, start } = fixture(t)
  const w = await start()
  for (const length of [4096, 4097]) {
    writeFileSync(join(root, 'file'), 'a'.repeat(length) + '\nz\n' + 'b'.repeat(length))
    const { matches } = await w.ok('pc_grep', { pattern: 'z', context: 1 })
    const hit = matches[0]
    assert.equal(hit.before[0].length, 4096)
    assert.equal(hit.after[0].length, 4096)
    assert.equal(hit.truncated, undefined)
    assert.equal(hit.contextTruncated, length > 4096 ? true : undefined)
  }
})

test('a compact grep page keeps the match and marks clipped context on both sides', async t => {
  const { root, start } = fixture(t)
  const w = await start({ limits: { ...limits, answerBytes: 600 } })
  const context = ('가'.repeat(400) + '\n').repeat(20)
  writeFileSync(join(root, 'file'), context + 'needle\n' + context)
  const { matches } = await w.ok('pc_grep', { pattern: 'needle', context: 20 })
  assert.equal(matches[0].text, 'needle')
  assert.equal(matches[0].contextTruncated, true)
  assert.equal(matches[0].before.length, 20)
  assert.equal(matches[0].after.length, 20)
  assert.ok(matches[0].before.every((s: string) => /^가+$/.test(s)))
})

// The agent guide example: results start at the granted root, not at the searched folder.
test('pc_glob in a subfolder returns root-relative paths that pc_read takes as they are', async t => {
  const { root, start } = fixture(t)
  const w = await start()
  mkdirSync(join(root, 'src', 'util'), { recursive: true })
  writeFileSync(join(root, 'src', 'cli.ts'), 'cli')
  writeFileSync(join(root, 'src', 'util', 'parse.ts'), 'parse')
  const page = await w.ok('pc_glob', { path: 'src', pattern: '*.ts' })
  assert.deepEqual(page.files, ['src/cli.ts', 'src/util/parse.ts'])
  assert.equal(page.nextCursor, null)
  assert.deepEqual(await Promise.all(page.files.map(async (path: string) => (await w.ok('pc_read', { path })).text)),
    ['cli', 'parse'])
  // Joining the searched folder again names a file that does not exist.
  await w.error('pc_read', { path: 'src/' + page.files[0] }, 'not_found')
})
