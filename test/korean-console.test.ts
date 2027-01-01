// Windows' Korean code page (949) has all 11,172 Hangul syllables. The 'euc-kr' decoder in Node knows 2,350 of them.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ConsoleText } from '../src/worker/console-text.ts'
import { fixture } from './worker/fixture.ts'

const system = process.env.SystemRoot + '\\System32\\'
const page = /REG_SZ\s+(\d+)/.exec(execFileSync(system + 'reg.exe',
  ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'], { encoding: 'utf8' }))?.[1]

test('a line in the Korean code page arrives as text, whichever syllables it has', { skip: page !== '949' }, () => {
  // As a Korean Windows program writes them. The first line has only syllables that the decoder knows.
  for (const [bytes, wanted] of [['bfc0b7f920c8aec0ce', '오류 확인'], ['b3d7c0cf98de20bfc0b7f9', '네일샾 오류'],
    ['8c63b9e6b0a2c7cf20c6c4c0cf20bef8c0bd', '똠방각하 파일 없음']] as const) {
    const text = new ConsoleText()
    const read = Buffer.concat([text.push(Buffer.from(bytes + '0d0a', 'hex')), text.end()])
    assert.equal(read.toString(), wanted + '\r\n')
  }
})

test('a command shows the Korean names of files', { skip: page !== '949' }, async t => {
  const f = fixture(t), w = await f.start({ commands: 'all' })
  for (const name of ['가격표.txt', '네일샾.txt']) writeFileSync(join(f.root, name), '')
  const { output } = await w.ok('pc_exec', { op: 'list', program: system + 'cmd.exe', args: ['/d', '/c', 'dir', '/b'], waitSeconds: 10 })
  assert.deepEqual(output.trim().split(/\r?\n/), ['가격표.txt', '네일샾.txt'])
})

test('a command that writes UTF-16LE is read like any other', async t => {
  const f = fixture(t), w = await f.start({ commands: 'all' })
  for (const name of ['가격표.txt', '젊은이.txt', 'plain.txt']) writeFileSync(join(f.root, name), '')
  const { output } = await w.ok('pc_exec', { op: 'list', program: system + 'cmd.exe', args: ['/d', '/u', '/c', 'dir', '/b'], waitSeconds: 10 })
  assert.deepEqual(output.trim().split(/\r?\n/).sort(), ['plain.txt', '가격표.txt', '젊은이.txt'])
})
