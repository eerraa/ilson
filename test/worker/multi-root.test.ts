// Windows absolute paths on additional authorized roots of an opt-in policy worker. Real temporary folders
// stand in for the extra roots. Real drive roots are only verified and read below the temporary folder.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import test, { type TestContext } from 'node:test'
import { locate, operationPath, parts, walk } from '../../src/worker/paths.ts'
import type { Config } from '../../src/worker/protocol.ts'
import { fixture, node } from './fixture.ts'

const id = (path: string) => {
  const { dev, ino } = statSync(path, { bigint: true })
  return { dev: String(dev), ino: String(ino) }
}
const refused = (fn: () => unknown, label: string) =>
  assert.throws(fn, (e: { code: string }) => e.code === 'refused_path', label)

type Worker = Awaited<ReturnType<ReturnType<typeof fixture>['start']>>
// The host's policy gate is outside this module. Answer every policy ask so the tools themselves run.
function approve(t: TestContext, w: Worker) {
  let seen = 0
  const asked: Record<string, unknown>[] = []
  const timer = setInterval(() => {
    for (; seen < w.messages.length; seen++) {
      const m = w.messages[seen]!
      if (m.t !== 'policy') continue
      asked.push(m)
      w.send({ t: 'policy', id: m.id, seq: m.seq, index: m.index, ok: true })
    }
  }, 2)
  t.after(() => clearInterval(timer))
  return asked
}

function setup(t: TestContext) {
  const f = fixture(t)
  const extra = realpathSync.native(join(f.folder)) + '\\extra'
  mkdirSync(join(extra, 'docs', 'deep'), { recursive: true })
  mkdirSync(join(extra, 'Locked'))
  mkdirSync(join(extra, 'ignored'))
  writeFileSync(join(extra, 'docs', 'note.txt'), 'alpha needle\nbeta\n')
  writeFileSync(join(extra, 'docs', 'deep', 'more.txt'), 'needle deep\n')
  writeFileSync(join(extra, 'Locked', 'secret.txt'), 'needle locked\n')
  writeFileSync(join(extra, 'ignored', 'hidden.txt'), 'needle ignored\n')
  writeFileSync(join(extra, '.gitignore'), 'ignored/\n!Locked\n!Locked/secret.txt\n')
  writeFileSync(join(f.root, 'primary.txt'), 'needle primary\n')
  const policy = { root: extra, rootId: id(extra), exclusions: [
    { path: join(extra, 'Locked'), ...id(join(extra, 'Locked')) },
    { path: join(extra, 'Missing'), dev: null, ino: null },
  ] }
  return { ...f, extra, policy }
}

test('without policy roots only relative paths exist and the operation key is unchanged', async t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'a.txt'), 'x')
  const config = f.configuration()
  for (const path of ['a.txt', 'dir\\Sub/file', '.', '한글/파일.txt']) assert.equal(operationPath(config, path), parts(path).join('/'))
  for (const path of [join(f.root, 'a.txt'), 'C:\\', '\\\\server\\share\\a', '..\\a', 'C:a']) {
    refused(() => operationPath(config, path), path)
    refused(() => walk(config, path), path)
  }
  const w = await f.start()
  assert.ok(!w.messages.some(m => m.t === 'policy'))
  assert.equal((await w.ok('pc_read', { path: 'a.txt' })).text, 'x')
  await w.error('pc_read', { path: join(f.root, 'a.txt') }, 'refused_path')
  await w.error('pc_write', { path: join(f.root, 'b.txt'), op: 'abs', mode: 'create', content: 'x' }, 'refused_path')
  await w.error('pc_glob', { path: f.root, pattern: '**' }, 'refused_path')
  assert.ok(!existsSync(join(f.root, 'b.txt')))
})

test('absolute paths select the outermost matching root without touching the disk', () => {
  const box = (root: string) => ({ root, rootId: { dev: '1', ino: '1' }, exclusions: [] })
  const config = { ...box('D:\\Work\\Project'), policyRoots: [box('C:\\'), box('E:\\Data'), box('D:\\Work\\Project\\Nested')] }
  const at = (path: string) => {
    const { box, names, absolute } = locate(config, path)
    return [box.root, names.join('/'), absolute]
  }
  assert.deepEqual(at('src/a.ts'), ['D:\\Work\\Project', 'src/a.ts', false])
  assert.deepEqual(at('e:/Data/x\\y.txt'), ['E:\\Data', 'x/y.txt', true])
  assert.deepEqual(at('E:\\Data'), ['E:\\Data', '', true])
  assert.deepEqual(at('C:\\'), ['C:\\', '', true])
  assert.deepEqual(at('c:/Users/x'), ['C:\\', 'Users/x', true])
  // Nested roots resolve to the enclosing root, so its ignore rules and exclusions still apply.
  assert.deepEqual(at('D:\\Work\\Project\\Nested\\f'), ['D:\\Work\\Project', 'Nested/f', true])
  assert.equal(operationPath(config, 'e:/Data/x\\Y.txt'), 'E:/Data/x/Y.txt')
  assert.equal(operationPath(config, 'E:\\Data\\x/Y.txt'), 'E:/Data/x/Y.txt')
  assert.equal(operationPath(config, 'x\\y'), 'x/y')
  // Folder names are not case folded, so E:\\DATA may be another folder on a case-sensitive directory.
  for (const path of ['E:\\', 'E:\\DATA\\x', 'e:\\data', 'E:\\Dat', 'E:\\Data2\\x', 'E:\\Data\\..\\Other', 'E:\\Data\\.\\x', 'E:\\Data\\\\x',
    'E:\\Data\\x.', 'E:\\Data\\x:stream', 'E:\\Data\\nul', 'F:\\Data', 'D:\\Work', 'D:\\', '\\\\server\\share\\x',
    '\\\\?\\E:\\Data\\x', '\\\\.\\E:\\Data', 'E:Data\\x', '/Data/x', 'E:\\.', 'E:\\Data\\.ilson-tmp-x', 'E:\\Data\\x\\']) {
    refused(() => locate(config, path), path)
  }
})

test('policy roots serve absolute reads, listings, writes, edits and searches', async t => {
  const f = setup(t)
  const w = await f.start({ policyRoots: [f.policy] })
  const asked = approve(t, w)
  const note = join(f.extra, 'docs', 'note.txt')

  // Relative paths still name the assigned folder.
  assert.equal((await w.ok('pc_read', { path: 'primary.txt' })).text, 'needle primary\n')
  const read = await w.ok('pc_read', { path: note })
  assert.equal(read.text, 'alpha needle\nbeta\n')
  const other = (path: string) => path[0]!.toLowerCase() + path.slice(1).replaceAll('\\', '/')
  assert.equal((await w.ok('pc_read', { path: other(note) })).version, read.version)
  await w.error('pc_read', { path: note.replace(f.extra, f.extra.slice(0, -5) + 'EXTRA') }, 'refused_path')
  const listing = await w.ok('pc_read', { path: f.extra })
  assert.equal(listing.folder, f.extra)
  assert.deepEqual(listing.entries.map((e: { name: string }) => e.name), ['.gitignore', 'docs', 'ignored'])
  assert.equal(listing.access, undefined)
  assert.ok(asked.length >= 3)

  // Create with parent folders, under a lock on the extra root's existing ancestor.
  const created = join(f.extra, 'new', 'inner', 'file.txt')
  const before = w.messages.length
  const write = await w.ok('pc_write', { path: created, op: 'w1', mode: 'create', content: 'one\n' })
  assert.deepEqual(write.createdFolders, [join(f.extra, 'new'), join(f.extra, 'new', 'inner')])
  assert.equal(readFileSync(created, 'utf8'), 'one\n')
  const locks = w.messages.slice(before).filter(m => m.t === 'lock' && m.op === 'acquire')
  assert.deepEqual({ dev: locks[0]!.dev, ino: locks[0]!.ino }, id(f.extra))
  assert.deepEqual({ dev: locks[1]!.dev, ino: locks[1]!.ino }, id(join(f.extra, 'new', 'inner')))
  // A retry replays even with another spelling of the root part, and a different effect is refused.
  const retry = await w.ok('pc_write', { path: other(created), op: 'w1', mode: 'create', content: 'one\n' })
  assert.equal(retry.version, write.version)
  await w.error('pc_write', { path: join(f.extra, 'new', 'other.txt'), op: 'w1', mode: 'create', content: 'one\n' }, 'invalid')
  await w.error('pc_write', { path: created, op: 'w2', mode: 'create', content: 'x' }, 'exists')

  const edit = await w.ok('pc_edit', { path: created, op: 'e1', base: write.version, edits: [{ old: 'one', new: 'two' }] })
  assert.equal(readFileSync(created, 'utf8'), 'two\n')
  const append = await w.ok('pc_write', { path: created, op: 'a1', mode: 'append', base: edit.version, content: 'three\n' })
  assert.equal(readFileSync(created, 'utf8'), 'two\nthree\n')
  assert.equal((await w.ok('pc_edit', { path: created, op: 'c1', base: append.version, check: true,
    edits: [{ old: 'three', new: 'four' }] })).checked, true)

  // A missing absolute start must not direct the caller to '.', which lists the primary root.
  const missing = join(f.extra, 'absent', 'file.txt')
  for (const tool of ['pc_glob', 'pc_grep']) {
    const e = await w.error(tool, { path: missing, pattern: '*' }, 'not_found')
    assert.match(e.message, /pc_read.*last 2 path components/i)
  }

  // Searches from an absolute start report absolute names that the tools accept again.
  const glob = await w.ok('pc_glob', { path: f.extra, pattern: '**/*.txt' })
  assert.deepEqual(glob.files, [join(f.extra, 'docs', 'deep', 'more.txt'), note, created])
  for (const file of glob.files) await w.ok('pc_read', { path: file })
  const slash = await w.ok('pc_glob', { path: f.extra + '\\docs\\', pattern: 'deep/*.txt' })
  assert.deepEqual(slash.files, [join(f.extra, 'docs', 'deep', 'more.txt')])
  const grep = await w.ok('pc_grep', { path: join(f.extra, 'docs'), pattern: 'needle' })
  assert.deepEqual(grep.matches.map((m: { path: string, line: number }) => [m.path, m.line]),
    [[join(f.extra, 'docs', 'deep', 'more.txt'), 1], [note, 1]])
  const file = await w.ok('pc_grep', { path: note, pattern: 'beta', context: 1 })
  assert.deepEqual(file.matches, [{ path: note, line: 2, text: 'beta', before: ['alpha needle'] }])
  // Relative searches stay in the assigned folder with relative names.
  assert.deepEqual((await w.ok('pc_grep', { pattern: 'needle' })).matches.map((m: { path: string }) => m.path), ['primary.txt'])
  await w.error('pc_glob', { path: note + '\\', pattern: '*' }, 'refused_path')
})

test('protected folders, ignore rules, links and foreign locations stay closed', async t => {
  const f = setup(t)
  symlinkSync(join(f.extra, 'Locked'), join(f.extra, 'docs', 'junction'), 'junction')
  symlinkSync(f.root, join(f.extra, 'docs', 'to-primary'), 'junction')
  const w = await f.start({ policyRoots: [f.policy], commands: 'all' })
  approve(t, w)
  const locked = join(f.extra, 'Locked')
  for (const path of [locked, join(locked, 'secret.txt'), join(f.extra, 'locked', 'SECRET.TXT'),
    join(f.extra, 'docs', 'junction', 'secret.txt'), join(f.extra, 'docs', 'to-primary', 'primary.txt'),
    join(f.extra, 'docs', '..', 'Locked'), f.extra + '\\docs\\..\\Locked\\secret.txt', f.folder, join(f.folder, 'state'),
    parse(f.extra).root + 'Windows', '\\\\localhost\\' + f.extra[0] + '$' + f.extra.slice(2), '\\\\?\\' + f.extra,
    f.extra.slice(0, 2) + 'docs', f.extra + ':stream']) {
    await w.error('pc_read', { path }, 'refused_path')
  }
  const free = [...'QRSTUVWXYZ'].find(letter => !existsSync(letter + ':\\'))
  if (free) await w.error('pc_read', { path: free + ':\\x.txt' }, 'refused_path')
  await w.error('pc_write', { path: join(locked, 'new.txt'), op: 'w1', mode: 'create', content: 'x' }, 'refused_path')
  await w.error('pc_write', { path: join(f.extra, 'Missing', 'new.txt'), op: 'w2', mode: 'create', content: 'x' }, 'refused_path')
  assert.ok(!existsSync(join(f.extra, 'Missing')))
  await w.error('pc_grep', { path: locked, pattern: 'needle' }, 'refused_path')
  await w.error('pc_exec', { ...node('x1', ''), cwd: locked, waitSeconds: 5 }, 'refused_path')
  await w.error('pc_exec', { ...node('x2', ''), cwd: 'Z:\\', waitSeconds: 5 }, 'refused_path')
  await w.error('pc_exec', { ...node('x3', ''), track: [join(locked, 'secret.txt')], waitSeconds: 5 }, 'refused_path')

  // Negated ignore rules do not open protected content. What is only ignored is searched when it is named.
  const everything = JSON.stringify(await w.ok('pc_grep', { path: f.extra, pattern: 'needle' }))
  assert.match(everything, /alpha needle/)
  assert.doesNotMatch(everything, /locked|ignored/)
  assert.deepEqual((await w.ok('pc_glob', { path: join(f.extra, 'ignored'), pattern: '**' })).files, [join(f.extra, 'ignored', 'hidden.txt')])
  assert.equal((await w.ok('pc_grep', { path: join(f.extra, 'ignored', 'hidden.txt'), pattern: 'needle' })).matches.length, 1)
  assert.doesNotMatch(JSON.stringify(await w.ok('pc_read', { path: f.extra })), /Locked|junction|to-primary/)
})

test('pc_exec runs in an absolute folder and tracks absolute inputs', async t => {
  const f = setup(t)
  const w = await f.start({ policyRoots: [f.policy], commands: 'all' })
  approve(t, w)
  const docs = join(f.extra, 'docs')
  const note = join(docs, 'note.txt')
  const request = { ...node('run', 'process.stdout.write(process.cwd())'), cwd: docs, track: [note, 'primary.txt'], waitSeconds: 20 }
  const done = await w.ok('pc_exec', request)
  assert.equal(done.status, 'exited')
  assert.equal(done.output, docs)
  assert.deepEqual(done.inputs.files.map((i: { path: string, state: string }) => [i.path, i.state]), [[note, 'match'], ['primary.txt', 'match']])
  // The same op with another drive letter case and separators is the same effect.
  const again = await w.ok('pc_exec', { ...request, cwd: docs[0]!.toLowerCase() + docs.slice(1).replaceAll('\\', '/') })
  assert.equal(again.job, done.job)
  writeFileSync(note, 'changed\n')
  const review = await w.ok('pc_job', { job: done.job })
  assert.equal(review.inputs.files[0].state, 'changed')
  // A named program still runs only at the assigned folder.
  await w.error('pc_exec', { ...node('rel', ''), cwd: 'missing', waitSeconds: 5 }, 'not_found')
})

test('policy roots that are not exactly verified stop the worker', async t => {
  const f = setup(t)
  const target = join(f.folder, 'target')
  mkdirSync(join(target, 'inner'), { recursive: true })
  const link = join(f.folder, 'linked')
  symlinkSync(target, link, 'junction')
  const box = (root: string, extra: Partial<NonNullable<Config['policyRoots']>[number]> = {}) =>
    ({ root, rootId: existsSync(root) ? id(root) : { dev: '1', ino: '1' }, exclusions: [], ...extra })
  const free = [...'QRSTUVWXYZ'].find(letter => !existsSync(letter + ':\\'))
  const link_ = /Link, special file or changed identity/, invalid = /Invalid path component/
  const bad: [ReturnType<typeof box>, RegExp][] = [
    [box(target, { rootId: { dev: '1', ino: '1' } }), link_],  // changed identity
    [box(link), link_],                                         // the root is a junction
    [box(join(link, 'inner')), link_],                          // a junction in its chain
    [box(target + '\\'), invalid],                              // not a canonical spelling
    [box(join(target, 'inner') + '\\..'), invalid],
    [box(target[0] + target.slice(1).toLowerCase()), /noncanonical/], // not the canonical case
    [box('target'), /Local absolute paths required/],           // relative
    [box('\\\\localhost\\' + target[0] + '$' + target.slice(2)), /Local absolute paths required/], // UNC
    [box(f.folder), /Root and state overlap/],                  // holds worker state
    [box(f.stateDir), /Root and state overlap/],                // is worker state
    [box(join(f.extra, 'Locked')), /Protected folder/],         // inside another root's protected folder
    [box(join(f.extra, 'docs'), { exclusions: [{ path: join(f.extra, 'docs'), ...id(join(f.extra, 'docs')) }] }), /Protected folder/],
    ...(free ? [[box(free + ':\\'), /Local NTFS required/] as [ReturnType<typeof box>, RegExp]] : []), // an unverified drive
  ]
  for (const [root, reason] of bad) {
    await t.test(root.root, async () => {
      const { first } = await f.start({ policyRoots: [f.policy, root] }, true)
      assert.match(first.error, reason)
    })
  }
  // A protected folder of the primary root also closes a policy root inside it.
  mkdirSync(join(f.root, 'Private', 'Project'), { recursive: true })
  const primary = [{ path: join(f.root, 'Private'), ...id(join(f.root, 'Private')) }]
  await f.start({ exclusions: primary, policyRoots: [box(realpathSync.native(join(f.root, 'Private', 'Project')))] }, true)
  // An empty list is a valid opt-in with no extra roots: absolute paths into the assigned folder only.
  const w = await f.start({ policyRoots: [] })
  approve(t, w)
  await w.ok('pc_read', { path: join(realpathSync.native(f.root), 'primary.txt') })
  await w.error('pc_read', { path: join(f.extra, 'docs', 'note.txt') }, 'refused_path')
})

test('local NTFS drive roots verify as policy roots with protected folders', async t => {
  const f = setup(t)
  const own = parse(realpathSync.native(tmpdir())).root
  const drives = [own, ...[...'CDEFGH'].map(l => l + ':\\').filter(d => d !== own && existsSync(d))].slice(0, 2)
  // Worker state must be a protected folder of a drive root that holds it, as with D:\ today.
  const state = { path: f.stateDir, ...id(f.stateDir) }
  const policyRoots = [f.policy, ...drives.map(root => ({ root, rootId: id(root), exclusions: root === own ? [state] : [] }))]
  await f.start({ policyRoots: [{ ...policyRoots[1]!, exclusions: [] }] }, true)
  let w: Worker
  try {
    w = await f.start({ policyRoots })
  } catch (e) {
    t.skip('a drive here is not local NTFS: ' + (e as Error).message)
    return
  }
  approve(t, w)
  const note = join(f.extra, 'docs', 'note.txt')
  // The temporary folder is reached through the drive root, the outermost authorized root.
  assert.equal((await w.ok('pc_read', { path: note })).text, 'alpha needle\nbeta\n')
  assert.deepEqual((await w.ok('pc_glob', { path: join(f.extra, 'docs'), pattern: 'note.txt' })).files, [note])
  await w.error('pc_read', { path: join(f.stateDir, 'journal.db') }, 'refused_path')
  await w.error('pc_read', { path: join(f.extra, 'Locked', 'secret.txt') }, 'refused_path')
  await w.error('pc_read', { path: process.execPath }, 'refused_path')
  const free = [...'QRSTUVWXYZ'].find(letter => !existsSync(letter + ':\\'))
  if (free) await w.error('pc_read', { path: free + ':\\x' }, 'refused_path')
  if (drives[1]) t.diagnostic('verified a second drive root ' + drives[1])
})
