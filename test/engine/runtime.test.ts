import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

test('a fresh connector serves a granted tool without the task harness or model SDK', async t => {
  const loaded = new Set<string>()
  const root = new URL('../../src/', import.meta.url).href
  const hooks = registerHooks({ load(url, context, next) {
    if (url.startsWith(root + 'harness/') || url.startsWith(root + 'guidance/') ||
        /\/node_modules\/@earendil-works\/pi-(ai|coding-agent)\//.test(url)) loaded.add(url)
    return next(url, context)
  } })
  t.after(() => hooks.deregister())
  const { engine, read } = await import('./fixture.ts')
  const f = await engine(t)
  const client = await (await f.connect([])).add('reader', [])
  const value = await client.ok('pc_read', read)
  assert.equal(value.text, 'original')
  assert.deepEqual([...loaded], [])
})
