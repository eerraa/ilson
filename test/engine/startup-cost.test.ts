import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

// Check cold dependency boundaries rather than timing a loaded test process.
test('standalone reads and composition do not load unrelated command handlers', t => {
  const home = mkdtempSync(join(tmpdir(), 'ilson-startup-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const unused = ['supervisor', 'logon', 'inventory', 'management-state', 'grant-stop']
    .map(name => new URL('../../src/' + name + '.ts', import.meta.url).href)
  const guard = `
    import { registerHooks } from 'node:module'
    const unused = new Set(${JSON.stringify(unused)})
    registerHooks({ load(url, context, next) {
      if (unused.has(url)) throw new Error('Unexpected startup dependency: ' + url)
      return next(url, context)
    } })
  `
  const preload = 'data:text/javascript;base64,' + Buffer.from(guard).toString('base64')
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    '--import', preload, join(import.meta.dirname, '../../src/cli.ts'), ...args, '--json',
  ], { env: { ...process.env, ILSON_HOME: home }, input: '{"effort":"max"}', encoding: 'utf8', windowsHide: true }))

  assert.equal(run('status', '--manager').router.live, false)
  assert.deepEqual(run('connections'), [])
  assert.equal(run('harness', 'compose').state.active, 'max')
  const db = new DatabaseSync(join(home, 'state.db'))
  try {
    db.exec(`
      INSERT INTO clients VALUES ('client','fixture','[]','none',NULL);
      INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES ('c','client','test','{}',0,0);
      INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires,ended,reason)
        VALUES ('c','a','','1','2',0,'none','[]',1,2,0,NULL),
               ('c','b','','1','2',0,'none','[]',1,2,0,NULL),
               ('c','kept','','1','2',0,'none','[]',1,2,1,'ended by owner');
    `)
    const expected = ['expired', 'expired', 'ended by owner']
    assert.deepEqual(run('grants').map((g: { reason: string }) => g.reason), expected)
    assert.deepEqual(db.prepare('SELECT reason FROM grants WHERE ended ORDER BY rowid').all().map(r => r.reason), expected)
  } finally { db.close() }
})

test('the Pi bridge loads job validation for evidence, not for tool binding', async t => {
  const schema = new URL('../../src/worker/job-outputs.ts', import.meta.url).href
  let loaded = false
  const hooks = registerHooks({ load(url, context, next) {
    if (url === schema) loaded = true
    return next(url, context)
  } })
  t.after(() => hooks.deregister())
  const { ilsonTools, checkEvidence } = await import('../../src/harness/pi-ilson.ts')
  const tool = { name: 'pc_read', description: 'Read', inputSchema: { properties: { agent: {} } } }
  const bound = await ilsonTools(async () => ({ tools: [tool] }), 'reader', ['pc_read'])
  assert.equal(bound.length, 1)
  assert.equal(loaded, false)
  const check = await checkEvidence(async () => {
    assert.equal(loaded, true)
    const text = JSON.stringify({ job: 'check', status: 'exited', code: 0, inputs: { state: 'match',
      files: [{ path: 'input', version: 'v1', state: 'match' }] } })
    return { content: [{ type: 'text', text }] }
  }, 'reader', 'verify', 'check', ['input'])
  assert.equal(check.status, 'passed')
})
