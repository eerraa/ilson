import assert from 'node:assert/strict'
import test from 'node:test'
// dom.js installs focus listeners at module load in the browser.
globalThis.window = globalThis.document = { addEventListener() {} }
const { untrustedText } = await import('../manager/web/untrusted-text.js')
delete globalThis.document
delete globalThis.window

test('approval arguments expose carriage returns, instructions preserve normal CRLF; both count all other hidden characters', () => {
  const approval = untrustedText({ showCarriageReturn: true })
  const guidance = untrustedText()
  const text = 'a\t\r\nb\u202e\u200d\u{E0001}c'
  assert.equal(approval.hiddenCount(text), 4)
  assert.equal(guidance.hiddenCount(text), 3)
  assert.equal(approval.hasBidi(text), true)
  assert.equal(guidance.hasBidi(text), true)
  assert.equal(guidance.hasBidi('\u200d'), false)
  assert.equal(guidance.hiddenCount('ordinary\r\ntext\t'), 0)
  assert.deepEqual(guidance.marked('ordinary\r\ntext\t'), ['ordinary\r\ntext\t'])
})

test('marker rendering preserves visible text and UTF-16 offsets after astral controls', () => {
  // h() uses text nodes rather than parsing markup. A minimal document is enough to verify the exact output.
  const old = globalThis.document, oldNode = globalThis.Node
  globalThis.Node = class {}
  globalThis.document = {
    createElement: tag => ({ tag, attributes: {}, children: [], setAttribute(k,v) { this.attributes[k] = v }, append(...xs) { this.children.push(...xs) } }),
    createTextNode: text => text,
  }
  try {
    const actual = untrustedText({ showCarriageReturn: true }).marked('<b>\u{E0001}😀\u000Dend')
    assert.equal(actual[0], '<b>')
    assert.equal(actual[1].tag, 'mark')
    assert.deepEqual(actual[1].children, ['⟨U+E0001⟩'])
    assert.equal(actual[2], '😀')
    assert.deepEqual(actual[3].children, ['⟨U+000D⟩'])
    assert.equal(actual[4], 'end')
  } finally {
    if (old === undefined) delete globalThis.document; else globalThis.document = old
    if (oldNode === undefined) delete globalThis.Node; else globalThis.Node = oldNode
  }
})
