// The search opens a folder once and then checks its entries. These are the cases that check must still refuse.
import assert from 'node:assert/strict'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { find } from '../src/worker/search.ts'

const id = (path: string) => { const s = lstatSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino) } }
function fixture(t: TestContext) {
  const top = mkdtempSync(join(tmpdir(), 'ilson-search-'))
  t.after(() => rmSync(top, { recursive: true, force: true }))
  const root = join(top, 'root'), outside = join(top, 'outside')
  for (const dir of [root, outside, join(root, 'a'), join(root, 'keep')]) mkdirSync(dir)
  for (const name of ['1.txt', '2.txt', '3.txt']) {
    writeFileSync(join(root, 'a', name), 'token inside\n')
    writeFileSync(join(outside, name), 'token SECRET\n')
  }
  const config = (exclusions: object[] = []) =>
    ({ root, rootId: id(root), exclusions, limits: { answerBytes: 32768 } }) as unknown as Parameters<typeof find>[0]
  const call = { left: () => 60000, cancelled: false } as Parameters<typeof find>[2]
  const grep = { path: '.', glob: '**', pattern: 'token', literal: true, ignoreCase: false, context: 0, limit: 1 }
  const run = (args: object, exclusions?: object[]) => find(config(exclusions), { ...grep, ...args } as Parameters<typeof find>[1], call) as Promise<any>
  const names = (args: object) => find(config(), { path: '.', pattern: '**', limit: 1, ...args } as Parameters<typeof find>[1], call) as Promise<any>
  return { top, root, outside, run, names }
}

for (const target of ['a', 'root']) test(`a cursor never follows ${target} after it became a junction to another folder`, async t => {
  const f = fixture(t)
  const first = await f.run({})
  assert.equal(first.matches[0].text, 'token inside')
  const path = target === 'a' ? join(f.root, 'a') : f.root
  if (target === 'root') { mkdirSync(join(f.outside, 'a')); writeFileSync(join(f.outside, 'a', '2.txt'), 'token SECRET\n') }
  renameSync(path, join(f.top, 'moved'))
  symlinkSync(f.outside, path, 'junction')
  await assert.rejects(f.run({ cursor: first.nextCursor }), (e: any) => ['refused_path', 'invalid', 'not_found'].includes(e.code))
})

test('a replaced ordinary folder ends the search instead of mixing two trees', async t => {
  const f = fixture(t)
  const first = await f.run({})
  renameSync(join(f.root, 'a'), join(f.top, 'moved'))
  mkdirSync(join(f.root, 'a'))
  writeFileSync(join(f.root, 'a', '2.txt'), 'token other\n')
  await assert.rejects(f.run({ cursor: first.nextCursor }), (e: any) => ['refused_path', 'invalid'].includes(e.code))
})

test('a folder that took the name of a file before its page is not taken for the file', async t => {
  const f = fixture(t), path = join(f.root, 'a', '2.txt')
  const pages = await Promise.all([f.run, f.names].map(async run => ({ run, cursor: (await run({})).nextCursor })))
  rmSync(path)
  mkdirSync(path)
  writeFileSync(join(path, 'child.txt'), 'token')
  for (const { run, cursor } of pages) await assert.rejects(run({ cursor }), { code: 'invalid', message: 'File changed or unavailable. Restart the search' })
})

test('junctions, hard links and protected folders are neither listed nor searched', async t => {
  const f = fixture(t)
  symlinkSync(f.outside, join(f.root, 'link'), 'junction')
  linkSync(join(f.outside, '1.txt'), join(f.root, 'hard.txt'))
  const secret = join(f.root, 'keep')
  writeFileSync(join(secret, 'state.txt'), 'token SECRET\n')
  const protectedFolder = [{ path: secret, ...id(secret) }]
  const hits = await f.run({ limit: 100 }, protectedFolder)
  assert.deepEqual(hits.matches.map((m: any) => m.path), ['a/1.txt', 'a/2.txt', 'a/3.txt'])
  assert.equal(hits.nextCursor, null)
  const { files } = await find({ root: f.root, rootId: id(f.root), exclusions: protectedFolder, limits: { answerBytes: 32768 } } as never,
    { path: '.', pattern: '**', limit: 100 } as never, { left: () => 60000, cancelled: false } as never) as any
  assert.deepEqual(files, ['a/1.txt', 'a/2.txt', 'a/3.txt'])
  await assert.rejects(f.run({ path: 'keep' }, protectedFolder), (e: any) => e.code === 'refused_path')
})
