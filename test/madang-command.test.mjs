import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('the Madang boundary command never passes without running the tests', t => {
  const folder = mkdtempSync(join(tmpdir(), 'ilson-boundary-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const { ILSON_TEST_MADANG_ROOT, NODE_TEST_CONTEXT, ...env } = process.env
  const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/test-madang.mjs'), ...args],
    { env, encoding: 'utf8', windowsHide: true })
  assert.equal(run().status, 1)
  assert.match(run().stderr, /Usage/)
  assert.equal(run(folder).status, 1)
  mkdirSync(join(folder, 'test'))
  const runner = (list, code) => writeFileSync(join(folder, 'test/run.mjs'), `
    if (process.argv.includes('--list')) console.log('ilson\\n' + '  a-test.mjs\\n'.repeat(${list}))
    else { console.log(process.env.MADANG_TEST_ILSON_ROOT, process.argv.slice(2).join(' ')); process.exitCode = ${code} }`)
  runner(4, 0)
  assert.equal(run(folder).status, 1, 'a missing boundary file is not a pass')
  runner(5, 3)
  assert.equal(run(folder).status, 3)
  runner(5, 0)
  const passed = run(folder, '--', '--jobs', '2')
  assert.equal(passed.status, 0)
  assert.match(passed.stdout, /ilson --jobs 2/)
})
