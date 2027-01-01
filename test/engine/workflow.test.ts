import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkflow } from '../../src/workflow.ts'

function fixture(preflight = true) {
  let version = 1
  const change = () => { version++ }
  const state = createWorkflow({
    revision: () => String(version),
    inspect: async () => ({ value: 'inputs' }),
    edit: async ([arg]) => {
      if (arg !== 'unchanged') change()
      if (arg === 'partial') throw new Error('partial')
      return { value: 'edit' }
    },
    check: async ([arg]) => {
      if (arg === 'offline') throw new Error('offline')
      if (arg === 'drift') change()
      return { value: 'checked', passed: arg === 'pass' }
    },
  }, { preflight })
  return { ...state, change }
}

test('a passing baseline cannot verify a change, nor can a prior success cover another edit', async () => {
  const { perform, status } = fixture()
  await assert.rejects(perform('edit', '1'))
  await perform('inspect', '1')
  await assert.rejects(perform('edit', '1'))
  await perform('check', '1', ['pass'])
  assert.equal(status().next, 'edit')
  await assert.rejects(perform('edit', '1', ['unchanged']))
  await perform('edit', '1')
  await assert.rejects(perform('check', '1', ['pass']))
  await perform('check', '2', ['fail'])
  await assert.rejects(perform('check', '2', ['pass']))
  await perform('edit', '2')
  await perform('check', '3', ['pass'])
  assert.equal(status().next, 'verified')
  await perform('edit', '3')
  assert.equal(status().next, 'check')
})

test('a second simultaneous call, partial edit or drift never grants a verification', async () => {
  const a = fixture(false)
  const pending = a.perform('inspect', '1')
  assert.ok(a.status().busy)
  await assert.rejects(a.perform('inspect', '1'), /Busy/)
  await pending
  await assert.rejects(a.perform('edit', '1', ['partial']))
  assert.throws(a.status, /changed/)
  const b = fixture(false)
  await b.perform('inspect', '1')
  await b.perform('edit', '1')
  await assert.rejects(b.perform('check', '2', ['drift']), /changed/)
  assert.throws(b.status, /changed/)
  const c = fixture(false)
  await c.perform('inspect', '1')
  await c.perform('edit', '1')
  await c.perform('check', '2', ['pass'])
  await c.perform('check', '2', ['pass'])
  await assert.rejects(c.perform('check', '2', ['offline']))
  assert.equal(c.status().next, 'check')
  await c.perform('check', '2', ['pass'])
  c.change()
  assert.throws(c.status, /changed/)
})
