// Runs an already-built setup only inside a new temporary directory.
// Never exercises the default install location, desktop dialogs or real home.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const exe = resolve(process.argv[2])
const fixture = mkdtempSync(join(tmpdir(),'ilson-setup-test-'))
const target = join(fixture,'설치 시험')
const home = join(fixture,'home')
const env = { ...process.env, ILSON_HOME:home, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH:'false',
  DOTNET_GENERATE_ASPNET_CERTIFICATE:'false' }
const opts = { cwd:fixture, env, windowsHide:true, timeout:180000 }
const run = (action, code, where = target) => {
  const r = spawnSync(exe,['--'+action, '--to', where],opts)
  assert.ifError(r.error)
  assert.equal(r.status,code,action + ' expected ' + code + ', got ' + r.status)
}
try {
  mkdirSync(home)
  const sentinel = join(home,'keep.txt')
  writeFileSync(sentinel,'unchanged')
  run('check',0)
  run('probe',10)
  assert.equal(existsSync(target),false)
  run('probe',14,home)
  run('install',21,home)
  run('remove',21,home)
  run('install',0)
  run('probe',11)
  const check = () => execFileSync(join(target,'Ilson.exe'),['--check'],opts)
  check()
  console.log('PASS package verification, unmanaged directory refusal and clean install')
  const marker = join(target,'.ilson-setup.json')
  const index = JSON.parse(readFileSync(marker,'utf8'))
  const writeVersion = version => writeFileSync(marker,JSON.stringify({ ...index, version }))
  writeVersion('999.0.0')
  run('probe',13)
  run('update',21)
  run('remove',21)
  writeVersion('0.0.0')
  run('probe',12)
  run('update',0)
  assert.equal(JSON.parse(readFileSync(marker,'utf8')).version,index.version)
  const app = join(target,'manager','web','app.js')
  const expected = readFileSync(app)
  unlinkSync(app)
  run('repair',0)
  assert.ok(readFileSync(app).equals(expected))
  check()
  console.log('PASS simulated earlier and newer versions, update, downgrade refusal and repair')
  const active = spawn(join(target,'node.exe'),['-e','process.stdin.resume();process.stdout.write("ready")'],
    { cwd:fixture, env, windowsHide:true, timeout:120000 })
  const closed = once(active,'close')
  try {
    await once(active.stdout,'data')
    run('remove',20)
    assert.ok(existsSync(app))
  } finally {
    active.stdin.end()
    await closed
  }
  console.log('PASS active runtime blocks removal')
  const extra = join(target,'keep.txt')
  writeFileSync(extra,'untracked')
  run('remove',23)
  assert.equal(readFileSync(extra,'utf8'),'untracked')
  assert.ok(existsSync(app))
  unlinkSync(extra)
  run('remove',0)
  assert.equal(existsSync(target),false)
  assert.equal(readFileSync(sentinel,'utf8'),'unchanged')
  console.log('PASS refusal with extra files, removal and home preservation')
} finally {
  rmSync(fixture,{ recursive:true, force:true, maxRetries:5 })
}
