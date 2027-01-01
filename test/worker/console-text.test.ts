import assert from 'node:assert/strict'
import buffer from 'node:buffer'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { ConsoleText, Korean } from '../../src/worker/console-text.ts'

// "안녕 확인" and "가나" as a Korean Windows program writes them.
const line = Buffer.from('bec8b3e720c8aec0ce0d0a', 'hex'), open = Buffer.from('b0a1b3aa', 'hex')
const korean = () => new TextDecoder('euc-kr', { fatal: true })
const read = (chunks: Buffer[], decoder: ConsoleText['decoder'] = korean) => {
  const text = new ConsoleText(decoder)
  return Buffer.concat([...chunks.map(c => text.push(c)), text.end()])
}
const bytes = (data: Buffer) => Array.from(data, b => Buffer.from([b]))

test('text in the system code page arrives as UTF-8, however it is cut', () => {
  const mixed = Buffer.concat([Buffer.from('한글 UTF-8 ✓\nplain\n'), line, open])
  const wanted = '한글 UTF-8 ✓\nplain\n안녕 확인\r\n가나'
  assert.equal(read([mixed]).toString(), wanted)
  assert.equal(read(bytes(mixed)).toString(), wanted)
})

test('UTF-8 text, bytes that are no text and other systems stay as they are', () => {
  const utf8 = Buffer.from('확인 😀\n끝'), binary = Buffer.from([0xff, 0, 0xb0, 0xa1, 10]), broken = Buffer.from([65, 0xff, 0xff, 10])
  for (const data of [utf8, binary, broken]) for (const chunks of [[data], bytes(data)]) assert.deepEqual(read(chunks), data)
  assert.deepEqual(read([line], () => null), line)
  const long = Buffer.alloc(70000, 0xb0)
  assert.deepEqual(read([long, long]), Buffer.concat([long, long]))
})

const wide = (text: string) => Buffer.from(text, 'utf16le')
test('a UTF-16LE line arrives as UTF-8, among other lines and however it is cut', () => {
  // The first bytes of 젊, 上 and ช are a line feed each, and so are the second ones of all Gujarati letters.
  // The bytes of Thai read as ASCII, too.
  const lines = 'a.txt\r\n\r\n한글\r\n사과\r\n젊은이\r\n上海 😀\r\nไม่พบไฟล์ที่ระบุและช่วย\r\nનમસ્તે.txt\r\n'
  const mixed = Buffer.concat([wide(lines), Buffer.from('ab\ndone\n\n\n'), wide('가격 1\r\n'), Buffer.from('78b0a10a', 'hex'),
    wide('사과\r\n'), line, Buffer.from('끝\n')])
  const wanted = lines + 'ab\ndone\n\n\n가격 1\r\nx가\n사과\r\n안녕 확인\r\n끝\n'
  for (let cut = 1; cut <= mixed.length; cut++) assert.equal(read([mixed.subarray(0, cut), mixed.subarray(cut)]).toString(), wanted, 'cut ' + cut)
  assert.equal(read(bytes(mixed)).toString(), wanted)
  // As a file with a mark at its start. Without it the letters of Punjabi are lines of one ASCII character.
  assert.equal(read([wide('\uFEFFਪੰਜਾਬੀ\r\n')]).toString(), 'ਪੰਜਾਬੀ\r\n')
})

test('a reader of a running program sees its first characters, and does not spoil a line that is UTF-16LE', () => {
  const text = new ConsoleText(korean), apple = wide('사과\r\n')
  for (const part of ['.', '\n> ', '\nREADY\0']) assert.equal(text.push(Buffer.from(part)).toString() + text.show(), part)
  assert.equal(text.push(Buffer.concat([Buffer.from('\n'), apple.subarray(0, 4)])).toString() + text.show(), '\n')
  assert.equal(text.push(apple.subarray(4)).toString(), '사과\r\n')
})

test('NULs do not make UTF-16LE of other text', () => {
  const names = ['a\0b\0', 'abc\0de\0', 'ab\n\0cd\n\0', 'ab\r\n\0', './a.txt\0./b.txt\0'].map(text => Buffer.from(text))
  for (const data of [...names, Buffer.concat([Buffer.from('list: '), wide('a\r\n')]), wide('open')])
    for (const chunks of [[data], bytes(data)]) assert.deepEqual(read(chunks), data)
  const long = wide('가'.repeat(40000) + '\r\n')
  assert.deepEqual(read([long.subarray(0, 70000), long.subarray(70000)]), long)
})

test('an ambiguous Korean prefix is decided by its line, never its chunk', () => {
  const data = Buffer.from('c2a1b0a10a', 'hex'), expected = Buffer.from(korean().decode(data))
  for (const input of [data, data.subarray(0, -1)]) {
    const wanted = input === data ? expected : expected.subarray(0, -1)
    for (let cut = 0; cut <= input.length; cut++) {
      assert.deepEqual(read([input.subarray(0, cut), input.subarray(cut)]), wanted, 'cut ' + cut)
    }
  }
  const stream = new ConsoleText(korean)
  assert.equal(stream.push(data.subarray(0, 2)).length, 0)
  assert.deepEqual(Buffer.concat([stream.push(data.subarray(2)), stream.show()]), expected)
})

test('ASCII lines before a Korean suffix do not revalidate the entire remaining chunk', t => {
  const data = Buffer.concat([Buffer.from('a\n'.repeat(1000)), line])
  const original = buffer.isUtf8
  let examined = 0
  const spy = t.mock.method(buffer, 'isUtf8', (data: Buffer) => { examined += data.length; return original(data) })
  syncBuiltinESMExports()
  try {
    assert.equal(read([data]).toString(), 'a\n'.repeat(1000) + '안녕 확인\r\n')
    assert.ok(examined <= 2 * data.length, 'UTF-8 bytes checked: ' + examined)
  } finally { spy.mock.restore(); syncBuiltinESMExports() }
})

test('binary and oversized lines stay raw regardless of the first chunk', () => {
  for (const data of [Buffer.from('0041c2a1b0a10a', 'hex'), Buffer.concat([open, Buffer.alloc(65536, 65), open, Buffer.from('\n')])]) {
    for (const cut of [1, 2, Math.floor(data.length / 2)]) assert.deepEqual(read([data.subarray(0, cut), data.subarray(cut)]), data)
  }
})

test('ASCII before an unfinished character is passed on at once', () => {
  for (const ascii of ['Progress: ', '\x1b[32m']) {
    const text = new ConsoleText(korean)
    assert.equal(text.push(Buffer.concat([Buffer.from(ascii), open.subarray(0, 1)])).toString(), ascii)
    assert.equal(text.push(open.subarray(1)).toString(), '')
    assert.equal(text.end().toString(), '가나')
  }
})

test('a progress line that is written over arrives at each carriage return, in either encoding', () => {
  const steps = ['진행 10%\r', '진행 100%\r', '완료 é\r\n', '진행\n']
  for (const [data, decoder] of [[steps.map(s => Buffer.from(s)), korean], [
    [Buffer.from('c1f8c7e0203130250d', 'hex'), Buffer.from('c1f8c7e020313030250d', 'hex'), Buffer.from('완료 é\r\n'), Buffer.from('c1f8c7e00a', 'hex')],
    () => new Korean()]] as const) {
    const text = new ConsoleText(decoder)
    assert.deepEqual(data.map(chunk => text.push(chunk).toString()), steps)
    assert.equal(text.end().length, 0)
    const whole = Buffer.concat(data)
    for (let cut = 1; cut < whole.length; cut++)
      assert.equal(read([whole.subarray(0, cut), whole.subarray(cut)], decoder).toString(), steps.join(''), 'cut ' + cut)
  }
})

test('the Korean code page has every syllable, also across chunks', () => {
  // "똠방각하 네일샾"
  const line = Buffer.from('8c63b9e6b0a2c7cf20b3d7c0cf98de0d0a', 'hex'), wanted = '똠방각하 네일샾\r\n'
  for (const chunks of [[line], bytes(line)]) assert.equal(read(chunks, () => new Korean()).toString(), wanted)
  const seen = new Set<string>()
  for (let a = 0x81; a <= 0xfe; a++) for (let b = 0x41; b <= 0xfe; b++) {
    try { seen.add(new Korean().decode(Uint8Array.of(a, b))) } catch { /* Not used. */ }
  }
  for (let code = 0xac00; code <= 0xd7a3; code++) assert.ok(seen.has(String.fromCharCode(code)), code.toString(16))
  // Microsoft's own two signs.
  assert.equal(read([Buffer.from('b0a1b0dd20a2e631303020a2e70d0a', 'hex')], () => new Korean()).toString(), '가격 €100 ®\r\n')
})
