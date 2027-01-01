// track takes folders, and paths meant from cwd.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture, node } from './fixture.ts'

const folders = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

test('a folder in track stands for the files in it, without those git ignores', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all', write: true })
  folders(f.root, { 'app/.gitignore': 'out/\n', 'app/src/a.txt': 'a', 'app/src/deep/b.txt': 'b', 'app/out/log.txt': 'x' })
  const run = (op: string, code = '') => w.ok('pc_exec', { ...node(op, code), track: ['app'], waitSeconds: 10 })
  const first = await run('one', "require('fs').writeFileSync('app/out/log.txt','more')")
  assert.equal(first.inputs.state, 'match')
  assert.deepEqual(first.inputs.files.map((x: any) => [x.path, x.state]), [['app', 'match']])
  // An edit inside says that the check no longer holds; one that git ignores does not.
  const read = await w.ok('pc_read', { path: 'app/src/deep/b.txt' })
  const edit = await w.ok('pc_write', { path: 'app/src/deep/b.txt', mode: 'replace', base: read.version, content: 'B', op: 'edit' })
  assert.deepEqual(edit.staleJobs, ['one'])
  assert.equal((await w.ok('pc_job', { op: 'one' })).inputs.state, 'changed')
  assert.equal((await run('two')).inputs.state, 'match')
  const log = await w.ok('pc_read', { path: 'app/out/log.txt' })
  assert.equal((await w.ok('pc_write', { path: 'app/out/log.txt', mode: 'replace', base: log.version, content: 'y', op: 'log' })).staleJobs, undefined)
  // A new file counts, and so does one the command itself writes there.
  writeFileSync(join(f.root, 'app/src/new.txt'), '')
  assert.equal((await w.ok('pc_job', { op: 'two' })).inputs.state, 'changed')
  assert.equal((await run('three', "require('fs').writeFileSync('app/src/made.txt','')")).inputs.state, 'changed')
})

test('a path that is only there from cwd is taken from there, and the reply shows it', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all' })
  folders(f.root, { 'app/src/a.txt': 'a', 'both.txt': 'root', 'app/both.txt': 'app' })
  const { inputs, outputs } = await w.ok('pc_exec', { ...node('build', "require('fs').writeFileSync('built.txt','new')"), cwd: 'app',
    track: ['src/a.txt', 'src', 'both.txt'], produces: ['built.txt'], waitSeconds: 10 })
  assert.deepEqual(inputs.files.map((x: any) => x.path), ['app/src/a.txt', 'app/src', 'both.txt'])
  assert.deepEqual(outputs.files.map((x: any) => [x.path, x.state]), [['app/built.txt', 'match']])
  assert.equal(readFileSync(join(f.root, 'app/built.txt'), 'utf8'), 'new')
  const { message } = await w.error('pc_exec', { ...node('none', ''), cwd: 'app', track: ['nowhere.txt'] }, 'not_found')
  assert.match(message, /^nowhere\.txt: .*from the root or from cwd$/)
})

test('a folder too large to compare is refused before the command starts', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all' })
  mkdirSync(join(f.root, 'many'))
  for (let i = 0; i <= 2000; i++) writeFileSync(join(f.root, 'many', i + '.txt'), '')
  assert.match((await w.error('pc_exec', { ...node('many', ''), track: ['many'] }, 'too_large')).message, /^many: Folder holds more than 2000 files/)
})

test('an edit is held against every tracked folder it lies in, and a folder that cannot be compared again is not called changed', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all', write: true })
  folders(f.root, { 'app/.gitignore': 'gen/\n*.log\n', 'app/a.txt': 'a', 'app/x.log': 'x', 'app/gen/b.txt': 'b', 'opts/o.txt': 'o' })
  writeFileSync(join(f.root, 'app/big.bin'), Buffer.alloc(7 * 1024 * 1024))
  const run = (op: string, track: string[]) => w.ok('pc_exec', { ...node(op, ''), track, waitSeconds: 10 })
  const edit = async (path: string, op: string) =>
    (await w.ok('pc_write', { path, mode: 'replace', base: (await w.ok('pc_read', { path })).version, content: op, op })).staleJobs
  await run('both', ['app', 'app/gen'])
  await run('app', ['app'])
  await run('opts', ['app', 'opts'])
  await run('case', ['APP', 'app/a.txt'])
  // Nothing of theirs changed, though the folder is too large to be read for each of them.
  assert.equal(await edit('app/x.log', 'log'), undefined)
  // The outer folder leaves this file out, the inner one was named.
  assert.deepEqual(await edit('app/gen/b.txt', 'gen'), ['both'])
  assert.deepEqual((await edit('app/a.txt', 'src')).sort(), ['app', 'both', 'case', 'opts'])
})

test('a file in a tracked folder that cannot be read is told, not left out', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all' })
  folders(f.root, { 'app/a.txt': 'a', 'app/held.txt': 'b' })
  // Opened without sharing, as a program that locks its file does.
  const hold = async (name: string) => {
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
      "$f=[IO.File]::Open($env:HELD,'Open','ReadWrite','None');'held';[Console]::In.ReadLine();$f.Close()"],
    { env: { ...process.env, HELD: join(f.root, name) }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    t.after(() => holder.kill())
    await once(holder.stdout, 'data')
    return async () => { holder.stdin.end('\n'); await once(holder, 'exit') }
  }
  const run = (op: string) => w.ok('pc_exec', { ...node(op, ''), track: ['app'], waitSeconds: 10 })
  await run('one')
  const release = await hold('app/held.txt')
  assert.equal((await w.ok('pc_job', { op: 'one' })).inputs.state, 'unknown')
  assert.match((await w.error('pc_exec', { ...node('two', ''), track: ['app'] }, 'in_use')).message, /^app: app\/held\.txt: /)
  await release()
  assert.equal((await w.ok('pc_job', { op: 'one' })).inputs.state, 'match')
})
