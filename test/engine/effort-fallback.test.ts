import assert from 'node:assert/strict'
import test from 'node:test'
import { composeHarness } from '../../src/effort.ts'

test('synthetic profiles are not ranked wire levels', () => {
  const available = ['max', 'low', 'ultra', 'medium']
  const ultra = { effort: 'ultra', available }
  assert.equal(composeHarness({ ...ultra, multiAgentEffort: 'low' }).state.active, 'low')
  assert.equal(composeHarness(ultra).state.active, 'max')
  assert.equal(composeHarness({ available, effort: 'high' }).state.selected, 'medium')
  assert.equal(composeHarness({ available, effort: 'persistent', modelDefault: 'ultra' }).state.active, 'max')
  assert.throws(() => composeHarness({ effort: 'ultra', available: ['persistent', 'ultra'] }), /No supported request effort/)
  assert.throws(() => composeHarness({ effort: 'persistent', available: ['max'] }), /Unsupported effort and default/)
})
