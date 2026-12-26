import assert from 'node:assert/strict'
import test from 'node:test'
import { fileGlob, ignoreGlob } from '../../src/worker/glob.ts'

test('ignore rules keep brackets and braces literal while queries expand them', () => {
  for (const [pattern, literal, expanded] of [
    ['**/[ab].txt', 'd/[ab].txt', 'd/a.txt'],
    ['src/?.{ts,tsx}', 'src/x.{ts,tsx}', 'src/x.tsx'],
  ] as const) {
    const ignored = ignoreGlob(pattern)
    const query = fileGlob(pattern, 'glob')
    assert.equal(ignored.test(literal), true)
    assert.equal(ignored.test(expanded), false)
    assert.equal(query(literal), false)
    assert.equal(query(expanded), true)
  }
})
