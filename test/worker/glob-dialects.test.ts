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

test('several stars in an ignore rule cross folders only as a whole part of the path, as in Git', () => {
  for (const [pattern, hidden, shown] of [
    ['a/**x.txt', ['a/x.txt', 'a/b-x.txt'], ['a/b/x.txt']],
    ['a**x.txt', ['a-x.txt', 'd/ax.txt'], ['a/x.txt']],
    ['*a**/x.txt', ['a/x.txt', 'bab/x.txt'], ['a/b/x.txt']],
    ['a**/x.txt', ['ax.txt', 'ab/x.txt', 'a/b/x.txt'], ['a/b-x.txt']],
    ['a/***/x.txt', ['a/x.txt', 'a/b/x.txt', 'a/b/c/x.txt'], ['x.txt']],
    ['a/***', ['a/x.txt', 'a/b/x.txt'], ['a']],
    ['/**/x.txt', ['x.txt', 'a/b/x.txt'], ['a/b-x.txt']],
  ] as const) for (const path of [...hidden, ...shown]) {
    assert.equal(ignoreGlob(pattern).test(path), (hidden as readonly string[]).includes(path), pattern + ' ' + path)
  }
})

test('a query names a bracket as Git does, in a class of its own', () => {
  for (const [pattern, name, other] of [
    ['v[[]1[]].md', 'v[1].md', 'v1.md'], ['[]a]', ']', '['], ['v[!]].md', 'v1.md', 'v].md'], ['v[1[].md', 'v[.md', 'v].md'],
  ] as const) {
    assert.equal(fileGlob(pattern, 'glob')(name), true, pattern)
    assert.equal(fileGlob(pattern, 'glob')(other), false, pattern)
  }
  for (const pattern of ['v[]', 'v[!].md', '[[:alpha:]]', '[/]']) assert.throws(() => fileGlob(pattern, 'glob'), { code: 'invalid' }, pattern)
})
