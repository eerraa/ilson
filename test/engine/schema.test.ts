import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { withManagement } from '../../src/management-state.ts'
import { openDatabase } from '../../src/state.ts'

const shape = (db: DatabaseSync) => db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY name').all().map(row => ({ ...row }))

test('a home is set up once, a restart writes nothing and a file of another version is refused without a change', t => {
  const previous = process.env.ILSON_HOME
  const home = process.env.ILSON_HOME = realpathSync.native(mkdtempSync(join(tmpdir(), 'ilson-schema-')))
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    assert.ok(home.startsWith(realpathSync.native(tmpdir())))
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  openDatabase().close()
  const db = new DatabaseSync(join(home, 'state.db'))
  try {
    const changes = () => db.prepare('PRAGMA data_version').get()!.data_version, before = shape(db), seen = changes()
    openDatabase().close()
    withManagement(false, 'unavailable', () => undefined)
    assert.equal(changes(), seen)
    db.exec('PRAGMA user_version=6')
    assert.throws(() => openDatabase(), /Unsupported database/)
    assert.throws(() => withManagement(true, 'unavailable', () => undefined), /unavailable/)
    assert.deepEqual(shape(db), before)
  } finally { db.close() }
})
