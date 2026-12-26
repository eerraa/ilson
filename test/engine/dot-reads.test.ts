// Real router, engine and worker. Only the PC host and Dot are absent: each batch is
// prepared, released and executed exactly as the IPC caller will do it.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openDatabase, transaction } from '../../src/state.ts'
import { bindManagedRun, transitionManagedBinding } from '../../src/harness/managed-store.ts'
import { createDotReads, maxErrorBytes, notExecutedText, type DotCall } from '../../src/harness/transports/managed-dot-reads.ts'
import { managedRpc } from '../../src/harness/managed-pi-rpc.ts'
import { pruneDotReads } from '../../src/harness/managed-records.ts'
import { fitFailure } from '../../src/worker/protocol.ts'
import { engine } from './fixture.ts'

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const notes = Array.from({ length: 40 }, (_, i) =>
  `line ${i + 1}: "quoted" \\ back\tslash 한글 ✓ 😀 ${i % 7 === 0 ? 'cancel' : 'keep'}`).join('\n') + '\n'
const sample = {
  'notes.txt': notes,
  'readme.md': '# Sample\nRead notes.txt first. cancel means drop.\n',
  'src/tally.mjs': 'export function tally(orders) {\n  // cancel is the latest change\n' +
    '  return orders.filter(o => o.state !== "cancel").reduce((a, o) => a + o.total, 0)\n}\n',
  'src/deep/data.json': JSON.stringify({ orders: [{ id: 1, state: 'cancel', total: 5 }, { id: 2, state: 'open', total: 7 }] }) + '\n',
  'src/deep/empty.txt': '',
} as Record<string, string>
const manifest = () => Object.entries(sample).map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: sha(text) }))

async function setup(t: TestContext, { rights = [] as string[], status = 'running', files = sample } = {}) {
  // Before the fixture's own cleanup, which removes the folder this database lives in.
  const opened: { close(): void }[] = []
  t.after(() => { for (const item of opened.reverse()) item.close() })
  const f = await engine(t, {}, {}, false, Date.now)
  const c = await f.connect(['--write'])
  const dot = join(f.project, 'dot')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dot, path, '..'), { recursive: true })
    writeFileSync(join(dot, path), text)
  }
  await c.add('reader', rights, dot)
  const db = openDatabase()
  opened.push(db)
  bindManagedRun(db, { connection: c.connection, workerAgent: 'reader', generation: 'legacy:0', grantRef: 'grant',
    mode: 'pi_bridge', verifyMode: 'none', deadline: Date.now() + 600000, initialFollowUps: 1, initialReviewCap: 0,
    initialCheckCap: 0, runId: 'r', attemptId: 'a', requestId: 'bind' })
  db.prepare('UPDATE managed_bindings SET session_attempt=? WHERE run_id=?').run('a', 'r')
  if (status === 'running') transaction(db, () => transitionManagedBinding(db, 'r', 'running', { attemptId: 'a', now: Date.now() }))
  const cwd = realpathSync.native(dot)
  const controller = new AbortController()
  let reads: ReturnType<typeof createDotReads> | undefined
  const open = (list = manifest()) => {
    reads = createDotReads(db, 'r', 'a', controller.signal, cwd, list)
    opened.push(reads)
    return reads
  }
  let step = 0
  const id = (index: number) => sha(JSON.stringify(['a', step, index]))
  const calls = (list: [string, Record<string, unknown>, number][]): DotCall[] =>
    list.map(([name, args, answerBytes], index) => ({ toolCallId: id(index), name, arguments: args, answerBytes }))
  // One model answer: check the batch, arm it and run every call as the SDK would.
  async function run(r: ReturnType<typeof createDotReads>, list: [string, Record<string, unknown>, number][],
                     action: 'execute' | 'not_executed' = 'execute') {
    const batch = calls(list)
    step++
    r.prepare(batch, action)
    r.release()
    return Promise.all(batch.map(async call => {
      const reply = await r.rpc('tools/call', { name: call.name, arguments: { ...call.arguments, agent: 'reader' } },
        undefined, call.toolCallId) as { isError: boolean, content: { type: string, text: string }[] }
      assert.equal(reply.content.length, 1)
      const text = reply.content[0]!.text
      if (action === 'execute') assert.ok(Buffer.byteLength(text) <= call.answerBytes, `${text.length} > ${call.answerBytes}`)
      assert.ok(!text.includes(cwd) && !text.includes('folder') && !text.includes('access') && !text.includes('pendingBytes'))
      return { isError: reply.isError, value: JSON.parse(text), bytes: Buffer.byteLength(text) }
    }))
  }
  // The smallest cap the batch check accepts for one call.
  function smallest(r: ReturnType<typeof createDotReads>, name: string, args: Record<string, unknown>) {
    let low = 1, high = 49152
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      try {
        r.prepare(calls([[name, args, mid]]), 'execute')
        r.discard()
        high = mid
      } catch (error) {
        assert.equal((error as Error).message, 'read_caps_unfit')
        low = mid + 1
      }
    }
    return low
  }
  const rows = () => Number(db.prepare('SELECT COUNT(*) n FROM managed_dot_calls').get()!.n)
  return { f, c, db, dot, cwd, project: f.project, open, run, smallest, calls, controller, rows }
}

test('reads every approved file at the smallest accepted cap, with resumable cursors and relative paths', async t => {
  const { open, run, smallest } = await setup(t)
  const r = open()
  r.guard()
  const { tools } = await r.rpc('tools/list', {}) as { tools: { name: string }[] }
  assert.deepEqual(tools.map(t => t.name), ['pc_read', 'pc_glob', 'pc_grep'])
  // The smallest cap holds one character per page. A longer file uses a little more room.
  for (const [path, extra] of [['src/tally.mjs', 0], ['notes.txt', 96], ['src/deep/empty.txt', 0]] as const) {
    let text = '', cursor: string | undefined, pages = 0
    for (;;) {
      const args = { path, ...(cursor && { cursor }) }
      const cap = smallest(r, 'pc_read', args) + extra
      assert.ok(cap < 400, 'cap ' + cap)
      const [page] = await run(r, [['pc_read', args, cap]])
      assert.equal(page!.isError, false, JSON.stringify(page!.value))
      const v = page!.value
      assert.equal(v.path, path)
      assert.equal(v.version, sha(sample[path]!))
      assert.ok(v.text.length > 0 || sample[path] === '' || !v.nextCursor)
      text += v.text
      pages++
      if (!v.nextCursor) break
      assert.match(v.nextCursor, /^c[0-9a-f]{24}$/)
      cursor = v.nextCursor
    }
    assert.equal(text, sample[path])
    if (path === 'notes.txt') assert.ok(pages > 10)
  }
})

test('lists, globs and greps only approved names, including context, across small pages', async t => {
  const { open, run, smallest } = await setup(t)
  const r = open()
  async function all(name: string, args: Record<string, unknown>, key: string) {
    const items: unknown[] = []
    let cursor: string | undefined
    for (let i = 0; i < 200; i++) {
      const call = { ...args, ...(cursor && { cursor }) }
      const [page] = await run(r, [[name, call, smallest(r, name, call)]])
      assert.equal(page!.isError, false, JSON.stringify(page!.value))
      items.push(...page!.value[key])
      if (!page!.value.nextCursor) return items
      cursor = page!.value.nextCursor
    }
    assert.fail('no end')
  }
  const root = await all('pc_read', { path: '.' }, 'entries')
  assert.deepEqual(root, [
    { name: 'notes.txt', kind: 'file', size: Buffer.byteLength(notes) },
    { name: 'readme.md', kind: 'file', size: Buffer.byteLength(sample['readme.md']!) },
    { name: 'src', kind: 'directory' },
  ])
  assert.deepEqual(await all('pc_read', { path: 'src/deep' }, 'entries'),
    [{ name: 'data.json', kind: 'file', size: Buffer.byteLength(sample['src/deep/data.json']!) },
      { name: 'empty.txt', kind: 'file', size: 0 }])
  assert.deepEqual(await all('pc_glob', { pattern: '*', limit: 3 }, 'files'),
    ['notes.txt', 'readme.md', 'src/deep/data.json', 'src/deep/empty.txt', 'src/tally.mjs'])
  assert.deepEqual(await all('pc_glob', { path: 'src', pattern: '*.json' }, 'files'), ['src/deep/data.json'])
  const expected: string[] = []
  for (const [path, text] of Object.entries(sample).sort(([a], [b]) => a < b ? -1 : 1))
    text.split('\n').forEach((line, i) => { if (line.includes('cancel')) expected.push(path + ':' + (i + 1)) })
  const hits = await all('pc_grep', { pattern: 'cancel', context: 2 }, 'matches') as { path: string, line: number, before?: string[] }[]
  assert.deepEqual(hits.map(h => h.path + ':' + h.line).sort(), expected.sort())
  // Full context is still returned when a page has room for it.
  const [wide] = await run(r, [['pc_grep', { path: 'notes.txt', pattern: 'line 9:', context: 1 }, 4000]])
  assert.deepEqual(wide!.value.matches[0].before, [notes.split('\n')[7]])
  assert.deepEqual(wide!.value.matches[0].after, [notes.split('\n')[9]])
})

test('keeps results with their own call IDs and caps in a parallel batch, and spends each cursor once', async t => {
  const { open, run, calls, rows } = await setup(t)
  const r = open()
  const batch = await run(r, [['pc_read', { path: 'src/tally.mjs' }, 2000], ['pc_read', { path: 'notes.txt' }, 300],
    ['pc_glob', { pattern: '*.txt', limit: 1 }, 200], ['pc_grep', { pattern: 'tally', path: 'src' }, 1000]])
  assert.equal(batch[0]!.value.text, sample['src/tally.mjs'])
  assert.equal(batch[1]!.value.path, 'notes.txt')
  assert.ok(batch[1]!.bytes <= 300 && batch[1]!.value.nextCursor)
  assert.deepEqual(batch[2]!.value.files, ['notes.txt'])
  assert.deepEqual(batch[3]!.value.matches.map((m: { path: string }) => m.path), ['src/tally.mjs'])
  assert.equal(rows(), 4)
  const cursor = batch[1]!.value.nextCursor
  // One reference cannot serve two calls of a batch, or another file, tool or query.
  assert.throws(() => r.prepare(calls([['pc_read', { path: 'notes.txt', cursor }, 400],
    ['pc_read', { path: 'notes.txt', cursor }, 400]]), 'execute'), /^Error: invalid_call$/)
  assert.throws(() => r.prepare(calls([['pc_read', { path: 'readme.md', cursor }, 400]]), 'execute'), /invalid_call/)
  assert.throws(() => r.prepare(calls([['pc_glob', { pattern: '*.md', cursor: batch[2]!.value.nextCursor }, 400]]), 'execute'),
    /invalid_call/)
  const [next] = await run(r, [['pc_read', { path: 'notes.txt', cursor }, 400]])
  assert.equal(next!.isError, false)
  const [again] = await run(r, [['pc_read', { path: 'notes.txt', cursor }, 400]])
  assert.deepEqual(again!.value, { error: { code: 'cursor_expired' } })
  // The worker keeps 16 search pages. An evicted reference expires and never restarts the search.
  const first = batch[2]!.value.nextCursor
  for (let i = 0; i < 16; i++) await run(r, [['pc_glob', { pattern: '*', limit: 1 }, 200]])
  const [expired] = await run(r, [['pc_glob', { pattern: '*.txt', limit: 1, cursor: first }, 200]])
  assert.deepEqual(expired!.value, { error: { code: 'cursor_expired' } })
})

test('rejects a batch before any read: invalid calls, unapproved paths and unfit caps', async t => {
  const { open, calls, rows, run, cwd } = await setup(t)
  const r = open()
  const prepare = (list: [string, Record<string, unknown>, number][], action: 'execute' | 'not_executed' = 'execute') =>
    () => r.prepare(calls(list), action)
  for (const bad of [
    prepare([['pc_write', { path: 'x', op: 'o', mode: 'create', content: '' }, 900]]),
    prepare([['pc_read', { path: 'notes.txt', agent: 'reader' }, 900]]),
    prepare([['pc_read', { path: 'notes.txt', limit: '5' }, 900]]),
    prepare([['pc_grep', { path: '.' }, 900]]),
    prepare([['pc_read', { path: 'notes.txt' }, 900]], 'not_executed'),
    prepare([['pc_read', { path: 'notes.txt' }, 0]]),
    prepare(Array.from({ length: 5 }, () => ['pc_read', { path: 'notes.txt' }, 900] as [string, Record<string, unknown>, number])),
    () => r.prepare([{ toolCallId: 'x', name: 'pc_read', arguments: { path: '.' }, answerBytes: 900 },
      { toolCallId: 'x', name: 'pc_read', arguments: { path: '.' }, answerBytes: 900 }], 'execute'),
  ]) assert.throws(bad, /^Error: invalid_call$/)
  for (const path of ['secret.txt', '../notes.txt', join(cwd, 'notes.txt'), 'src/', 'SRC/tally.mjs',
    'src/tally.mjs/', './', ''])
    assert.throws(prepare([['pc_read', { path }, 900]]), /^Error: permission_denied$/, path)
  assert.throws(prepare([['pc_glob', { path: 'src/nothing', pattern: '*' }, 900]]), /permission_denied/)
  // An invalid call outranks a denied path, and both outrank caps. Nothing runs either way.
  assert.throws(prepare([['pc_read', { path: 'secret.txt' }, 900], ['pc_read', { path: 1 }, 1]]), /invalid_call/)
  assert.throws(prepare([['pc_read', { path: 'notes.txt' }, 1], ['pc_read', { path: 'secret.txt' }, 900]]), /permission_denied/)
  assert.throws(prepare([['pc_read', { path: 'notes.txt' }, maxErrorBytes]]), /^Error: read_caps_unfit$/)
  assert.throws(prepare([['pc_grep', { pattern: 'x', context: 20 }, 300]]), /read_caps_unfit/)
  assert.equal(rows(), 0)
  // A refused batch leaves nothing armed.
  assert.throws(() => r.release(), /invalid_call/)
  // A confirmed read budget failure answers each call with one constant error and runs nothing.
  const answered = await run(r, [['pc_read', { path: 'notes.txt' }, 0], ['pc_grep', { pattern: 'x' }, 0]], 'not_executed')
  for (const a of answered) {
    assert.equal(a.isError, true)
    assert.deepEqual(a.value, JSON.parse(notExecutedText))
  }
  assert.equal(rows(), 0)
})

test('runs only armed calls with their checked arguments, once', async t => {
  const { open, calls, rows } = await setup(t)
  const call = (r: ReturnType<typeof createDotReads>, args: Record<string, unknown>, id: string) =>
    r.rpc('tools/call', { name: 'pc_read', arguments: { ...args, agent: 'reader' } }, undefined, id)
  {
    const r = open()
    const [c] = calls([['pc_read', { path: 'readme.md' }, 900]])
    r.prepare([c!], 'execute')
    // Prepared but not released.
    await assert.rejects(call(r, { path: 'readme.md' }, c!.toolCallId), /dot_reads_revoked/)
    assert.throws(() => r.guard(), /dot_reads_revoked/)
    assert.throws(() => r.prepare([c!], 'execute'), /permission_denied/)
    r.close()
  }
  // The same attempt never registers a second reader, even after the first one closed.
  assert.throws(() => open(), /^Error: dot_reads_revoked$/)
  assert.equal(rows(), 0)
})

test('changed arguments, discarded batches and reused call IDs never execute', async t => {
  const f = await setup(t)
  const r = f.open()
  const [c] = f.calls([['pc_read', { path: 'readme.md' }, 900]])
  r.prepare([c!], 'execute')
  r.discard()
  assert.throws(() => r.release(), /invalid_call/)
  r.prepare([c!], 'execute')
  r.release()
  const reply = await r.rpc('tools/call', { name: 'pc_read', arguments: { path: 'readme.md', agent: 'reader' } }, undefined, c!.toolCallId)
  assert.equal((reply as { isError: boolean }).isError, false)
  assert.equal(f.rows(), 1)
  // A second answer with the same call ID is refused by the reader, and the router keeps a durable copy.
  assert.throws(() => r.prepare([c!], 'execute'), /^Error: invalid_call$/)
  const { boot } = f.db.prepare('SELECT boot FROM router').get() as { boot: string }
  const { nonce } = f.db.prepare('SELECT nonce FROM managed_dot_reads').get() as { nonce: string }
  async function direct(id: string, toolCallId: string) {
    f.db.prepare('INSERT INTO managed_dot_rpc VALUES (?,?,?,?,?,?,NULL)').run(id, boot, 'r', 'a', Date.now() + 60000,
      JSON.stringify({ nonce, toolCallId, name: 'pc_read', arguments: { path: 'readme.md' }, workerBytes: 900 }))
    const end = Date.now() + 10000
    let answer
    while (Date.now() < end && !(answer = f.db.prepare('SELECT answer FROM managed_dot_rpc WHERE id=?').get(id)?.answer))
      await new Promise(resolve => setTimeout(resolve, 50))
    return answer
  }
  assert.equal(await direct('again', c!.toolCallId), 'null')
  assert.equal(f.rows(), 1)
  // The private home is the trust boundary: a fresh call ID from it is served, and only with a code-free projection.
  assert.match(String(await direct('fresh', 'fresh-id')), /^\{"ok":true/)
  assert.equal(f.rows(), 2)
})

test('an argument changed after the check stops the reader', async t => {
  const f = await setup(t)
  const r = f.open()
  const [c] = f.calls([['pc_read', { path: 'readme.md' }, 900]])
  r.prepare([c!], 'execute')
  r.release()
  await assert.rejects(r.rpc('tools/call', { name: 'pc_read', arguments: { path: 'notes.txt', agent: 'reader' } },
    undefined, c!.toolCallId), /dot_reads_revoked/)
  assert.equal(f.rows(), 0)
})

test('file drift found by the guard or before publication stops every later read', async t => {
  for (const change of ['content', 'extra', 'hardlink', 'junction', 'during'] as const) {
    await t.test(change, async t => {
      const f = await setup(t)
      const r = f.open()
      r.guard()
      if (change === 'during') {
        const [c] = f.calls([['pc_read', { path: 'notes.txt' }, 4000]])
        r.prepare([c!], 'execute')
        r.release()
        writeFileSync(join(f.dot, 'notes.txt'), notes.replace('line 1', 'LINE 1'))
        await assert.rejects(r.rpc('tools/call', { name: 'pc_read', arguments: { path: 'notes.txt' } }, undefined, c!.toolCallId),
          /dot_files_changed/)
        assert.equal(f.rows(), 0)
      } else {
        if (change === 'content') writeFileSync(join(f.dot, 'readme.md'), sample['readme.md']!.toUpperCase())
        if (change === 'extra') writeFileSync(join(f.dot, 'src', '.env'), 'TOKEN=x')
        if (change === 'hardlink') linkSync(join(f.dot, 'readme.md'), join(f.project, 'outside.md'))
        if (change === 'junction') {
          const copy = join(f.project, 'copy')
          mkdirSync(join(copy, 'deep'), { recursive: true })
          for (const p of ['src/tally.mjs', 'src/deep/data.json', 'src/deep/empty.txt'])
            writeFileSync(join(copy, p.slice(4)), readFileSync(join(f.dot, p)))
          renameSync(join(f.dot, 'src'), join(f.project, 'moved'))
          symlinkSync(copy, join(f.dot, 'src'), 'junction')
        }
        assert.throws(() => r.guard(), /^Error: dot_files_changed$/)
      }
      assert.throws(() => r.guard(), /dot_files_changed/)
      assert.throws(() => r.prepare(f.calls([['pc_read', { path: '.' }, 900]]), 'execute'), /permission_denied/)
      await assert.rejects(r.rpc('tools/list', {}), /dot_files_changed/)
    })
  }
})

test('requires the explicit registration, a running pi_bridge attempt without an exchange, and a read-only grant', async t => {
  await t.test('bound sessions may check and list but not read', async t => {
    const f = await setup(t, { status: 'bound' })
    const r = f.open()
    r.guard()
    await r.rpc('tools/list', {})
    const [c] = f.calls([['pc_read', { path: 'readme.md' }, 900]])
    r.prepare([c!], 'execute')
    r.release()
    await assert.rejects(r.rpc('tools/call', { name: 'pc_read', arguments: { path: 'readme.md' } }, undefined, c!.toolCallId),
      /dot_reads_revoked/)
    assert.equal(f.rows(), 0)
  })
  await t.test('a write grant is refused', async t => {
    const f = await setup(t, { rights: ['--write'] })
    assert.throws(() => f.open(), /^Error: dot_reads_revoked$/)
  })
  await t.test('an exchange binding is not a model peer', async t => {
    const f = await setup(t)
    f.db.prepare('UPDATE managed_bindings SET exchange_connection=?,exchange_agent=? WHERE run_id=?').run(f.c.connection, 'box', 'r')
    assert.throws(() => f.open(), /dot_reads_revoked/)
  })
  await t.test('a later status change revokes reads', async t => {
    const f = await setup(t)
    const r = f.open()
    transaction(f.db, () => transitionManagedBinding(f.db, 'r', 'interrupted', { attemptId: 'a', now: Date.now() }))
    assert.throws(() => r.guard(), /^Error: dot_reads_revoked$/)
  })
  await t.test('a different worker root or manifest is refused', async t => {
    const f = await setup(t)
    assert.throws(() => createDotReads(f.db, 'r', 'a', f.controller.signal, join(f.cwd, 'src'), manifest()))
    assert.throws(() => createDotReads(f.db, 'r', 'a', f.controller.signal, f.cwd, manifest().slice(1)), /dot_files_changed/)
    for (const bad of [[{ path: 'a\\b', bytes: 0, sha256: sha('') }], [{ path: 'NOTES.txt', bytes: 0, sha256: sha('') },
      { path: 'notes.txt', bytes: 0, sha256: sha('') }], [{ path: '.git/config', bytes: 0, sha256: sha('') }],
      [{ path: 'x', bytes: 0, sha256: 'A'.repeat(64) }], []])
      assert.throws(() => createDotReads(f.db, 'r', 'a', f.controller.signal, f.cwd, bad), /invalid_manifest/)
  })
  await t.test('the ordinary exchange path never serves a registered attempt', async t => {
    const f = await setup(t)
    f.open()
    const rpc = managedRpc(f.db, 'r', 'a', f.controller.signal)
    await assert.rejects(rpc('tools/call', { name: 'pc_read', arguments: { agent: 'reader', path: 'readme.md' } }),
      /interrupted/)
  })
  await t.test('a forged router request without the nonce is not served', async t => {
    const f = await setup(t)
    const r = f.open()
    r.guard()
    const { boot } = f.db.prepare('SELECT boot FROM router').get() as { boot: string }
    f.db.prepare('INSERT INTO managed_dot_rpc VALUES (?,?,?,?,?,?,NULL)').run('forged', boot, 'r', 'a', Date.now() + 60000,
      JSON.stringify({ nonce: '0'.repeat(32), toolCallId: 'x', name: 'pc_read', arguments: { path: 'readme.md' }, workerBytes: 900 }))
    const deadline = Date.now() + 5000
    let answer
    while (Date.now() < deadline && !(answer = f.db.prepare('SELECT answer FROM managed_dot_rpc WHERE id=?').get('forged')?.answer))
      await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(answer, 'null')
    assert.equal(f.rows(), 0)
  })
  await t.test('closing or aborting ends the reader', async t => {
    const f = await setup(t)
    const r = f.open()
    f.controller.abort()
    await assert.rejects(r.rpc('tools/list', {}), /dot_reads_revoked/)
    r.close()
    assert.equal(f.db.prepare('SELECT closed FROM managed_dot_reads WHERE attempt_id=?').get('a')!.closed, 1)
  })
})

test('an unclosed registration of a crashed reader is retired only after its run has settled', async t => {
  const f = await setup(t)
  f.open()
  const now = Date.now(), old = now - 31 * 86400000
  const columns = f.db.prepare("SELECT name FROM pragma_table_info('managed_bindings')").all().map(row => String(row.name))
  const add = (run: string, status: string | undefined, created: number, closed: number, session?: string) => {
    if (status) f.db.prepare(`INSERT INTO managed_bindings (${columns}) SELECT ${columns.map(name =>
      name === 'run_id' || name === 'attempt_id' || name === 'worker_agent' ? '?' : name === 'status' ? '?' : name)}
      FROM managed_bindings WHERE run_id='r'`).run(...columns.flatMap(name => name === 'status' ? [status] :
        name === 'worker_agent' ? ['w-' + run] : name === 'run_id' || name === 'attempt_id' ? [run] : []))
    if (session) f.db.prepare(`INSERT INTO managed_dot_sessions(attempt_id,run_id,conn_key,peer_ref,files_digest,pin,state,opened_at,closed_at)
      VALUES (?,?,?,'p',?,?,?,1,?)`).run(run, run, sha(run), sha('f'), sha('p'), session, session === 'open' ? null : 1)
    f.db.prepare('INSERT INTO managed_dot_reads VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(run, run, 'old boot', 'n', 'C:\\folder', '1', '2', 'm', closed, created)
    f.db.prepare('INSERT INTO managed_dot_calls VALUES (?,?,?)').run(run, 'call', created)
  }
  add('settled', 'revoked', old, 0, 'aborted')
  add('closed', 'uncertain', old, 1, 'aborted')
  add('orphan', undefined, now, 0)
  add('unsettled', 'uncertain', old, 0, 'aborted')
  add('open', 'revoked', old, 0, 'open')
  add('recent', 'revoked', now, 0, 'aborted')
  transaction(f.db, () => pruneDotReads(f.db, now))
  const left = (table: string) => f.db.prepare(`SELECT attempt_id FROM ${table} ORDER BY attempt_id`).all().map(row => row.attempt_id)
  assert.deepEqual(left('managed_dot_reads'), ['a', 'open', 'recent', 'unsettled'])
  assert.deepEqual(left('managed_dot_calls'), ['open', 'recent', 'unsettled'])
  // The records of what stayed unknown are never part of this.
  assert.deepEqual(left('managed_dot_sessions'), ['closed', 'open', 'recent', 'settled', 'unsettled'])
})

test('why a read failed is told to the relay only, and the public sentence stays the same', async t => {
  const f = await setup(t)
  const other = await f.c.add('other', [], f.dot)
  const { error } = await other.call('pc_grep', { pattern: 'cancel', cursor: 'gone' })
  assert.deepEqual(error, { code: 'invalid', message: 'Cursor expired. Restart the search without a cursor' })
  // The smallest answer keeps the code even when the sentence has no room.
  const small = fitFailure({ code: 'invalid', message: 'File changed or unavailable. Restart the search', reason: 'file_changed' }, 40)
  assert.equal(small.reason, 'file_changed')
  assert.ok(small.message.length < 10)
})
