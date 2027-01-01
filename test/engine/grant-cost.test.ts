import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { cli } from '../../src/cli.ts'
import { binding, ceilingFolder } from '../../src/grants.ts'
import { openDatabase, type Ceiling } from '../../src/state.ts'

test('grants reuses SQL and JSON, not clock readings, program proofs or path decisions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ilson-grant-cost-'))
  const previous = process.env.ILSON_HOME
  process.env.ILSON_HOME = join(root, 'home')
  const db = openDatabase()
  t.after(() => {
    db.close()
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = join(root, 'project'), installation = join(root, 'installation')
  mkdirSync(project)
  mkdirSync(installation)
  const id = randomUUID(), created = Date.now(), now = created + 500
  const ceiling: Ceiling = {
    folders: [ceilingFolder(db, project, installation)], commands: 'named', write: false,
    programs: [{ name: 'inspect', path: process.execPath, args: ['--version'] }],
  }
  const policy = JSON.stringify(ceiling)
  db.exec("INSERT INTO clients VALUES ('fixture','fixture','[]','none',NULL)")
  db.prepare("INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES (?, 'fixture', 'example', ?, 0, 1)").run(id, policy)
  const agents = ['z', 'rollback', 'unproven', 'a']
  for (const agent of agents) {
    await cli(['grant', 'add', id, agent, '--folder', project, '--commands', 'named', '--program', 'inspect'],
      () => created, installation)
  }
  const wall = (agent: string) => 'wall:' + id + '/' + agent
  db.prepare('UPDATE numbers SET value=? WHERE name=?').run(now + 1, wall('rollback'))
  db.prepare('DELETE FROM flags WHERE name=?').run(binding(id, 'unproven', ['inspect'], ceiling))

  // Count work, not elapsed time. Capture only one CLI invocation.
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare')
  const parse = t.mock.method(JSON, 'parse')
  const scope = ['grants', '--connection', id, '--json']
  const result = await cli(scope, () => now, installation)
  const sql = prepare.mock.calls.map(call => call.arguments[0])
  const decoded = parse.mock.calls.map(call => call.arguments[0])
  t.mock.restoreAll()
  assert.ok(sql.some(statement => statement.includes('numbers')))
  assert.equal(sql.length, new Set(sql).size)
  assert.equal(decoded.filter(source => source === policy).length, 1)
  assert.equal(decoded.filter(source => source === '["inspect"]').length, 1)

  type Row = { agent: string, ended: boolean, reason: string | null, renewable: boolean, renewalBlocked: string | null }
  const rows: Row[] = JSON.parse(result)
  assert.deepEqual(rows.map(g => [g.agent, g.ended, g.reason, g.renewable, g.renewalBlocked]), [
    ['z', false, null, true, null],
    ['rollback', true, 'expired', true, null],
    ['unproven', false, null, false, 'unverified named program. Approve a new agent id'],
    ['a', false, null, true, null],
  ])
  const clock = db.prepare('SELECT value FROM numbers WHERE name=?')
  assert.deepEqual(agents.map(agent => clock.get(wall(agent))!.value), [now, now + 1, now, now])
  assert.equal(await cli(['grants', '--json'], () => now, installation), result)
  const [blocked] = JSON.parse(await cli([...scope, '--agent', 'a'], () => now, project))
  assert.equal(blocked.renewalBlocked, 'protected or unavailable folder')
})
