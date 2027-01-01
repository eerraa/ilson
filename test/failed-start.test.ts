// Windows starts no program in a folder whose path has 259 characters or more. pc_write makes and pc_glob finds such folders.
// All windows of a connection share one worker, so what ends it ends the commands of everybody.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join, toNamespacedPath } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { node } from './worker/fixture.ts'
import { engine, long } from './engine/fixture.ts'

test('a command that cannot start in its folder leaves the other commands running', async t => {
  const f = await engine(t), c = await f.connect(), a = await c.add('one')
  const cwd = Array.from({ length: 8 }, (_, i) => 'a-folder-with-a-rather-long-name-' + i).join('\\')
  t.after(() => rmSync(toNamespacedPath(f.project), { recursive: true, force: true }))
  mkdirSync(toNamespacedPath(join(f.project, cwd)), { recursive: true })
  const { job } = await a.ok('pc_exec', long('build'))
  assert.equal((await a.ok('pc_job', { job })).status, 'running')
  const answer = await a.call('pc_exec', { ...node('deep', 'console.log(1)'), cwd })
  assert.match(answer.error?.message, /258/)
  await delay(500)
  const build = await a.ok('pc_job', { job })
  assert.deepEqual([build.status, build.interrupted], ['running', undefined], 'after ' + JSON.stringify(answer.error))
})
