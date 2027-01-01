// Drive-root grants with synthetic folders only. A temporary folder stands in for the drive: the grant
// check takes a drive-root predicate, and the worker enforces whatever exclusions it is given.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { checkedPath, inspectPath, isDriveRoot, permission, recordClock } from '../src/grants.ts'
import { openDatabase, type Ceiling } from '../src/state.ts'
import { volumeRoot, walk } from '../src/worker/paths.ts'
import { runPicker } from '../src/owner-picker.ts'
import { fixture as workerFixture } from './worker/fixture.ts'

const id = (path: string) => {
  const { dev, ino } = statSync(path, { bigint: true })
  return { dev: String(dev), ino: String(ino) }
}

function drive(t: TestContext, protectedFolders: (root: string) => string[] = () => []) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ilson-drive-')))
  const root = join(base, 'drive')
  const home = join(root, 'Apps', 'Ilson', 'home')
  const installation = join(root, 'Apps', 'Ilson')
  for (const folder of [home, join(root, 'Apps', 'Other'), join(root, 'Data'), join(root, 'Tools'), join(root, 'Locked')]) {
    mkdirSync(folder, { recursive: true })
  }
  writeFileSync(join(root, 'Tools', 'tool.exe'), 'synthetic')
  writeFileSync(join(root, 'top.exe'), 'synthetic')
  const previous = process.env.ILSON_HOME
  process.env.ILSON_HOME = home
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    shells: { powershell: null, bash: null }, protectedFolders: [join(root, 'Locked'), ...protectedFolders(root)],
  }))
  const db = openDatabase()
  db.exec("INSERT INTO clients VALUES ('fixture','fixture','[]','none',NULL)")
  t.after(() => {
    db.close()
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })
  const isRoot = (path: string) => path === root
  let connections = 0
  function connect(ceiling: Partial<Ceiling>) {
    const name = 'connection-' + ++connections
    const full: Ceiling = { folders: [], write: false, commands: 'none', programs: [], ...ceiling }
    db.prepare("INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES (?, 'fixture', ?, ?, 0, 1)").run(name, name, JSON.stringify(full))
    return name
  }
  return { base, root, home, installation, db, isRoot, connect,
    inspect: (path: string, kind: 'folder' | 'program' = 'folder') => inspectPath(db, path, kind, installation, isRoot) }
}

test('only a literal drive root counts', () => {
  for (const yes of ['D:\\', 'c:\\']) assert.ok(isDriveRoot(yes), yes)
  for (const no of ['D:', 'D:/', 'D:\\Apps', '\\\\server\\share\\', '\\\\?\\D:\\', 'DD:\\']) assert.ok(!isDriveRoot(no), no)
  assert.ok(volumeRoot('D:\\') && volumeRoot('D:/') && volumeRoot('\\\\server\\share\\'))
  assert.ok(!volumeRoot('D:\\Apps'))
})

test('a drive root passes with protected folders as exclusions, read-only included', t => {
  const f = drive(t)
  // Without the drive-root rule the same folder is an ordinary overlap.
  assert.throws(() => checkedPath(f.db, f.root, 'folder', f.installation), /Overlap with a protected folder/)
  const { path, exclusions } = f.inspect(f.root)
  assert.equal(path, f.root)
  const paths = exclusions.map(e => e.path)
  assert.deepEqual(paths, [...paths].sort())
  for (const folder of [f.home, f.installation, join(f.root, 'Locked')]) {
    const entry = exclusions.find(e => e.path === folder)
    assert.ok(entry, folder)
    assert.deepEqual({ dev: entry.dev, ino: entry.ino }, id(folder))
  }
  assert.ok(!paths.includes(f.root))
  // Ordinary overlaps stay refused: a folder that holds Ilson, or one inside a protected folder.
  assert.throws(() => f.inspect(join(f.root, 'Apps')), /Overlap with a protected folder/)
  assert.throws(() => f.inspect(join(f.home)), /Overlap with a protected folder/)
  assert.deepEqual(f.inspect(join(f.root, 'Data')).exclusions, [])
})

test('a protected folder that is the drive itself still refuses it', t => {
  const f = drive(t, root => [root])
  assert.throws(() => f.inspect(f.root), /Overlap with a protected folder/)
})

test('named programs may live below a drive-root ceiling but not at its top or in a granted folder', t => {
  const f = drive(t)
  f.connect({ folders: [{ path: f.root, ...id(f.root) }], write: true, commands: 'named' })
  const tool = join(f.root, 'Tools', 'tool.exe')
  assert.equal(f.inspect(tool, 'program').path, tool)
  assert.throws(() => checkedPath(f.db, tool, 'program', f.installation), /Program overlaps a ceiling folder/)
  assert.throws(() => f.inspect(join(f.root, 'top.exe'), 'program'), /Program overlaps a ceiling folder/)
  // A granted ordinary folder below the drive must not hold the program folder.
  const work = join(f.root, 'Data', 'bin')
  mkdirSync(work)
  writeFileSync(join(work, 'p.exe'), 'synthetic')
  const connection = f.connect({ folders: [{ path: f.root, ...id(f.root) }] })
  const now = Date.now()
  f.db.prepare(`INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires)
    VALUES (?,?,?,?,?,0,'none','[]',?,?)`).run(connection, 'reader', join(f.root, 'Data'), id(join(f.root, 'Data')).dev,
    id(join(f.root, 'Data')).ino, now, now + 3600000)
  assert.throws(() => f.inspect(join(work, 'p.exe'), 'program'), /Program overlaps a ceiling folder/)
  f.db.prepare("UPDATE grants SET ended=1, reason='ended'").run()
  assert.equal(f.inspect(join(work, 'p.exe'), 'program').path, join(work, 'p.exe'))
})

test('registered program folders become exclusions, missing ones by name', t => {
  const f = drive(t)
  const parent = join(f.root, 'Data', 'Parent')
  mkdirSync(parent)
  f.connect({ commands: 'named', programs: [
    { name: 'tool', path: join(f.root, 'Tools', 'tool.exe'), args: [] },
    { name: 'gone', path: join(f.root, 'Gone', 'gone.exe'), args: [] },
    { name: 'later', path: join(parent, 'Later', 'later.exe'), args: [] },
  ] })
  const { exclusions } = f.inspect(f.root)
  assert.deepEqual(exclusions.find(e => e.path === join(f.root, 'Tools')), { path: join(f.root, 'Tools'), ...id(join(f.root, 'Tools')) })
  assert.deepEqual(exclusions.find(e => e.path === join(f.root, 'Gone')), { path: join(f.root, 'Gone'), dev: null, ino: null })
  assert.throws(() => f.inspect(join(f.root, 'Tools')), /Overlap with a named program folder/)
  // An ordinary folder that would contain a missing program folder is refused too.
  assert.throws(() => f.inspect(parent), /Overlap with a named program folder/)
  assert.deepEqual(f.inspect(join(f.root, 'Apps', 'Other')).exclusions, [])
})

test('a missing work folder keeps out only a program whose folder would hold it, and is named', t => {
  const f = drive(t), gone = join(f.root, 'Tools', 'Work'), other = join(f.root, 'Apps', 'Other', 'other.exe')
  mkdirSync(gone)
  writeFileSync(other, 'synthetic')
  const connection = f.connect({ folders: [{ path: gone, ...id(gone) }] })
  rmSync(gone, { recursive: true })
  assert.equal(f.inspect(other, 'program').path, other)
  assert.throws(() => f.inspect(join(f.root, 'Tools', 'tool.exe'), 'program'),
    error => /Program overlaps/.test((error as Error).message) && [gone, connection].every(name => (error as Error).message.includes(name)))
})

test('an ordinary grant carries an empty exclusion list to the worker', t => {
  const f = drive(t)
  const data = join(f.root, 'Data')
  const connection = f.connect({ folders: [{ path: data, ...id(data) }] })
  const now = Date.now()
  f.db.prepare(`INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires)
    VALUES (?,?,?,?,?,0,'none','[]',?,?)`).run(connection, 'reader', data, id(data).dev, id(data).ino, now, now + 3600000)
  recordClock(f.db, connection, 'reader', now, now + 3600000)
  const grant = permission(f.db, connection, 'reader', now, 0)
  assert.ok(grant)
  assert.deepEqual(grant.exclusions, [])
})

function shortName(path: string) {
  const out = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`],
    { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).stdout?.trim()
  return out && out.toUpperCase() !== path.toUpperCase() ? out : null
}

test('walk refuses excluded folders by name, id, case and short name, and never creates a missing one', t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ilson-walk-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'root')
  const locked = join(root, 'Protected Folder Long')
  mkdirSync(join(locked, 'inner'), { recursive: true })
  mkdirSync(join(root, 'open'))
  writeFileSync(join(locked, 'inner', 'secret.txt'), 'secret')
  const box = { root, rootId: id(root), exclusions: [
    { path: locked, ...id(locked) }, { path: join(root, 'missing'), dev: null, ino: null },
  ] }
  const refused = (relative: string, mode?: 'existing' | 'ancestor' | 'mkdir') =>
    assert.throws(() => walk(box, relative, mode, []), (e: { code: string }) => e.code === 'refused_path', relative)
  assert.equal(walk(box, 'open').path, join(root, 'open'))
  refused('Protected Folder Long')
  refused('protected folder long/inner/secret.txt')
  refused('PROTECTED FOLDER LONG\\inner')
  refused('missing/new', 'mkdir')
  refused('missing', 'ancestor')
  assert.ok(!existsSync(join(root, 'missing')))
  const short = shortName(locked)
  if (short) refused(short.slice(root.length + 1) + '/inner')
  else t.diagnostic('8.3 names are off on this volume; short-name case not exercised')
  // A replacement folder with a new id is still refused by name.
  const box2 = { ...box, exclusions: [{ path: locked, dev: '1', ino: '1' }] }
  assert.throws(() => walk(box2, 'protected folder long'), (e: { code: string }) => e.code === 'refused_path')
  // A junction to a protected folder is a link and is never followed.
  symlinkSync(locked, join(root, 'open', 'link'), 'junction')
  refused('open/link/inner')
  // A volume root is never served without the list, before any file system access.
  assert.throws(() => walk({ root: 'Q:\\', rootId: { dev: '0', ino: '0' } }, '.'),
    (e: { code: string }) => e.code === 'refused_path')
})

test('worker tools stay out of excluded folders and state may live inside one', async t => {
  const f = workerFixture(t)
  const locked = join(f.root, 'Locked')
  mkdirSync(join(locked, 'state'), { recursive: true })
  mkdirSync(join(f.root, 'open'))
  writeFileSync(join(locked, 'secret.txt'), 'needle-in-locked')
  writeFileSync(join(f.root, 'open', 'plain.txt'), 'needle-in-open')
  const exclusions = [{ path: locked, ...id(locked) }, { path: join(f.root, 'Missing'), dev: null, ino: null }]
  const stateDir = join(locked, 'state')

  // Without a protected folder between them, state below the root is refused.
  await f.start({ stateDir, exclusions: [] }, true)
  // A root that is itself excluded is refused.
  await f.start({ exclusions: [{ path: f.root, ...f.rootId }] }, true)

  const w = await f.start({ stateDir, exclusions, commands: 'all' })
  const listing = await w.ok('pc_read', { path: '.' })
  assert.deepEqual(listing.entries.map((e: { name: string }) => e.name), ['open'])
  await w.error('pc_read', { path: 'locked/secret.txt' }, 'refused_path')
  await w.error('pc_read', { path: 'Locked' }, 'refused_path')
  await w.error('pc_write', { path: 'Locked/new.txt', op: 'w1', mode: 'create', content: 'x' }, 'refused_path')
  await w.error('pc_write', { path: 'Missing/new.txt', op: 'w2', mode: 'create', content: 'x' }, 'refused_path')
  assert.ok(!existsSync(join(f.root, 'Missing')))
  await w.ok('pc_write', { path: 'open/new.txt', op: 'w3', mode: 'create', content: 'x' })
  const grep = await w.ok('pc_grep', { pattern: 'needle' })
  assert.match(JSON.stringify(grep), /needle-in-open/)
  assert.doesNotMatch(JSON.stringify(grep), /needle-in-locked/)
  const glob = await w.ok('pc_glob', { pattern: '**/*.txt' })
  assert.doesNotMatch(JSON.stringify(glob), /secret/)
  await w.error('pc_grep', { pattern: 'needle', path: 'Locked' }, 'refused_path')
  await w.error('pc_exec', { op: 'e1', program: process.execPath, args: ['-e', ''], cwd: 'Locked', waitSeconds: 5 }, 'refused_path')
  assert.ok(existsSync(join(stateDir, 'journal.db')) || existsSync(stateDir))
})

test('the folder picker returns a drive root spelled with its backslash', async () => {
  const signal = new AbortController().signal
  const node = (path: string) => ({ file: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(Buffer.from(path).toString('base64'))})`] })
  assert.deepEqual(await runPicker(node('D:\\'), signal), { path: 'D:\\' })
  assert.deepEqual(await runPicker(node('d:'), signal), { path: 'd:\\' })
  await assert.rejects(runPicker(node('D:x'), signal), /Expected local path/)
  assert.equal(dirname('D:\\'), 'D:\\')
})
