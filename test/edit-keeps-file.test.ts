// An edit publishes a new file over the old one. What belongs to the old one must not go with it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { fixture } from './worker/fixture.ts'

const system = process.env.SystemRoot + '\\System32\\'
const run = (program: string, ...args: string[]) => execFileSync(system + program, args, { encoding: 'latin1' })

async function edited(t: TestContext, name: string, asked: string, look: (file: string) => string, before?: (file: string) => void) {
  const f = fixture(t), w = await f.start(), file = join(f.root, name)
  writeFileSync(file, 'one\n')
  before?.(file)
  const expected = look(file)
  const { version } = await w.ok('pc_read', { path: asked })
  await w.ok('pc_edit', { path: asked, op: 'edit', base: version, edits: [{ old: 'one', new: 'two' }] })
  assert.equal(look(file), expected)
}

test('a file that only the owner may open stays so after an edit', t => edited(t, '.env', '.env', file => run('icacls.exe', file),
  file => run('icacls.exe', file, '/inheritance:r', '/grant:r', process.env.USERDOMAIN + '\\' + process.env.USERNAME + ':F')))

test('a hidden file stays hidden after an edit', t => edited(t, 'desktop.ini', 'desktop.ini', file => run('attrib.exe', file),
  file => run('attrib.exe', '+H', file)))

test('a file keeps the name it has on disk when it is asked for as readme.md', t => edited(t, 'README.md', 'readme.md',
  file => readdirSync(join(file, '..')).join()))
