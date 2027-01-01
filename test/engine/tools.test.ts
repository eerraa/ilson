import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import fs, { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { permission } from '../../src/grants.ts'
import { join } from 'node:path'
import test from 'node:test'
import { renderToolSignature } from '@earendil-works/pi-codemode/declarations'
import { openDatabase } from '../../src/state.ts'
import { provide } from '../../src/runtime/provider.ts'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { workingGuide } from '../../src/core/connection-guide.ts'
import { hash, schemas, size } from '../../src/worker/protocol.ts'
import { node } from '../worker/fixture.ts'
import { engine, full, read, until } from './fixture.ts'
import { mcpCall } from '../mcp-call.ts'

test('all built-in tool list variants retain the guide and fit 21800 UTF-8 bytes', async t => {
  async function check(label: string, policy?: Parameters<typeof provide>[5], defaultAgent?: string) {
    // The whole answer as the router sends it, without setting up a connection or grants.
    const server = new McpServer({ name: 'ilson', version: '0.1.15' })
    provide({} as Parameters<typeof provide>[0], 0, new AbortController().signal, () => workingGuide, defaultAgent, policy)(
      server, {} as Parameters<ReturnType<typeof provide>>[1])
    const answer = await createMcpHandler(() => server, { legacy: 'reject' }).fetch(new Request('http://ilson/mcp', mcpCall('tools/list')))
    assert.equal(answer.status, 200)
    const serialized = await answer.text()
    assert.ok(serialized.includes(workingGuide))
    const bytes = Buffer.byteLength(serialized)
    assert.ok(bytes <= 21800, label + ': ' + bytes)
    t.diagnostic(label + ': ' + bytes)
  }
  await check('manual')
  await check('main', undefined, 'main')
  // Existing grant names, including retired ones, can force a numeric suffix on the assigned default.
  await check('main with a long numeric suffix', undefined, 'main-' + Number.MAX_SAFE_INTEGER)
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access'] as const)
    for (const approval of ['always', 'never', 'on-request'] as const)
      await check(sandbox + '/' + approval, { sandbox, approval, agent: 'policy-000000000000',
        projects: [], drives: [], epoch: '00000000-0000-4000-8000-000000000000' })
})

test('compact pc_exec schema and both validators require exactly one complete pair', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('reader', [])
  const { tools } = await c.rpc('tools/list', {})
  const schema = tools.find((tool: any) => tool.name === 'pc_exec').inputSchema
  assert.ok(size(schema) <= 1517)
  assert.deepEqual(schema.required.sort(), ['agent', 'op'])
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.anyOf, undefined)
  const declaration = renderToolSignature({ name: 'pc_exec', inputSchema: schema })
  for (const field of Object.keys(schema.properties)) assert.match(declaration, new RegExp('\\b' + field + '\\??: '))
  assert.deepEqual(Object.keys(schema.properties).sort(),
    ['agent', 'args', 'cwd', 'op', 'produces', 'program', 'script', 'shell', 'timeoutSeconds', 'track', 'waitSeconds'])
  const api = (await a.ok('pc_code', { script: 'return await api("pc_exec")' })).value
  assert.match(api, /script: string.*shell: "powershell" \| "bash".*} \| \{.*program: string.*args: string\[\]/)
  assert.match(api, /Cap defaults to 100/)
  const fields = Object.entries({ script: 'true', shell: 'bash', program: 'test', args: [] })
  const invalid = []
  for (let mask = 0; mask < 16; mask++) {
    const args = { op: 'test', ...Object.fromEntries(fields.filter((_, i) => mask & (1 << i))) }
    const complete = mask === 3 || mask === 12
    const present = ({ required }: { required: string[] }) => required.every(key => Object.hasOwn(args, key))
    const branch = present(schema.if) ? schema.then : schema.else
    const accepted = present(branch) && !(branch.not.anyOf ?? [branch.not]).some(present)
    assert.equal(accepted, complete, JSON.stringify(args))
    assert.equal(schemas.pc_exec.safeParse(args).success, complete)
    if (!complete) {
      invalid.push(args)
      await a.error('pc_exec', args, 'invalid')
    }
  }
  const inner = await a.ok('pc_code', { script: 'return await Promise.all(' + JSON.stringify(invalid) +
    '.map(async args => (await tools.pc_exec(args)).error.code))' })
  assert.deepEqual(inner.value, Array(14).fill('invalid'))
})

test('command guidance distinguishes a refused start from a recorded job', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const { tools } = await c.rpc('tools/list', {})
  for (const name of ['pc_exec', 'pc_job', 'pc_code']) {
    const { description } = tools.find((tool: any) => tool.name === name)
    assert.match(description, /Started commands use op regardless of code\. Success only: status exited, code 0/)
    assert.match(description, /refusal before launch leaves it free/)
    assert.match(description, /failed_to_start.*new op/)
  }
})

test('nine MCP tools and isolated jobs for three grants sharing a folder', async t => {
  const f = await engine(t)
  const first = await f.connect(), second = await f.connect()
  const { tools } = await first.rpc('tools/list', {})
  assert.deepEqual(tools.map((tool: any) => tool.name).sort(),
    ['pc_code', 'pc_edit', 'pc_exec', 'pc_glob', 'pc_grep', 'pc_job', 'pc_read', 'pc_view', 'pc_write'])
  for (const tool of tools) {
    assert.ok(tool.inputSchema.required.includes('agent'))
    assert.equal(tool.annotations.readOnlyHint, ['pc_glob', 'pc_grep', 'pc_read', 'pc_view'].includes(tool.name))
    assert.equal(tool.annotations.destructiveHint, ['pc_code', 'pc_edit', 'pc_exec', 'pc_write'].includes(tool.name))
    if (tool.name === 'pc_code') {
      assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true })
      assert.deepEqual(tool.inputSchema.required.sort(), ['agent', 'script'])
      assert.match(tool.description, /admitted calls/)
      assert.match(tool.description, /256 UTF-16 units/)
      assert.match(tool.description, /code ok means only the tool answered\. Check pc_exec status\/code, or receipt command\.status\/exitCode.*query pc_job by op/)
    }
    for (const [name, field] of Object.entries<any>(tool.inputSchema.properties)) assert.ok(field.description || name === 'agent', name)
    for (const code of ['deadline', 'busy', 'denied', 'worker_lost']) {
      assert.ok(tool.description.includes(code))
    }
    assert.equal(tool.description.includes('withheld'), !tool.annotations.readOnlyHint)
    assert.equal(tool.description.includes('unknown_outcome'), tool.annotations.destructiveHint)
    assert.deepEqual(Object.keys(tool.annotations).sort(), ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'])
    if (tool.name === 'pc_edit') {
      for (const field of Object.values<any>(tool.inputSchema.properties.edits.items.properties)) assert.ok(field.description)
    }
    assert.match(tool.description, /1 MiB/)
    assert.match(tool.description, /Blocked\? Stop; tell requester/)
    if (tool.name === 'pc_code') assert.match(tool.description, /identical overlapping scripts get busy/)
    if (tool.annotations.destructiveHint) assert.match(tool.description, /Joined running op\? denied leaves outcome unknown/)
    if (['pc_exec', 'pc_job', 'pc_code'].includes(tool.name)) assert.match(tool.description, /check job id via pc_job before a new op/)
    if (tool.name === 'pc_read') {
      assert.match(tool.description, /64 MiB.*too_large/)
      assert.match(tool.description, /File pages omit partialLine:false/)
    }
    if (tool.name === 'pc_grep') assert.match(tool.description, /\{path,hits:.*expand in order.*Use linesCut if present, else skippedLines\.length/)
    if (tool.name === 'pc_edit') assert.match(tool.description, /omit normalized.*false truncated\/bomPreserved/)
    if (['pc_exec', 'pc_job'].includes(tool.name)) assert.match(tool.description, /droppedBytes:0.*absent keptBytes = reported totalBytes/)
    if (tool.name === 'pc_job') assert.match(tool.description, /list rows with code also omit elapsedSeconds, shell and shellVersion/)
    if (tool.name === 'pc_code') {
      assert.match(tool.description, /tools\.\* keeps original fields, even on replay/)
      assert.match(tool.description, /By default, adjacent successful op-less reads.*compact_reads:false disables grouping/)
    }
    if (tool.name === 'pc_grep') assert.match(tool.description, /nonText paths.*before the first non-text line/)
    if (['pc_glob', 'pc_grep'].includes(tool.name)) assert.match(tool.description, /\* and \? never cross \/; \*\* does/)
    if (tool.name === 'pc_read') assert.match(tool.description, /nextCursor:null ends; else pass as cursor.*line boundary, offset endLine \+ 1 with version/)
    if (tool.name === 'pc_view') assert.match(tool.description, /Result transparent:true means clear areas shown white/)
    if (tool.name === 'pc_exec') assert.match(tool.description, /Command exit ends remaining child processes/)
    if (tool.name === 'pc_job') assert.match(tool.description, /scriptOutput alone first, then add cursor/)
    if (tool.name === 'pc_edit') assert.match(tool.description, /firstChangedLine \(pc_read offset\)/)
    if (['pc_exec', 'pc_job'].includes(tool.name)) assert.match(tool.description, /Missing code is inconclusive/)
    if (tool.name === 'pc_job') assert.match(tool.description, /Call pc_job again/)
    if (tool.name === 'pc_exec') assert.match(tool.description, /including 126/)
    if (tool.name === 'pc_exec' || tool.name === 'pc_job') assert.match(tool.description, /failed_to_start/)
    if (['pc_edit', 'pc_exec', 'pc_write'].includes(tool.name)) assert.ok(tool.inputSchema.required.includes('op'))
  }
  const agents = [await first.add('one'), await first.add('two'), await second.add('one')]
  const jobs = []
  for (const [i, a] of agents.entries()) {
    const path = i + '.txt'
    const content = 'private-content-' + i
    await a.error('pc_write', { mode: 'create', path, content }, 'invalid')
    const { version } = await a.ok('pc_write', { op: 'create', mode: 'create', path, content })
    assert.equal((await a.ok('pc_read', { path })).text, content)
    const edit = await a.ok('pc_edit', { op: 'edit', path, base: version, edits: [{ old: content, new: 'ready' }] })
    assert.notEqual(edit.version, version)
    assert.deepEqual((await a.ok('pc_glob', { pattern: path })).files, [path])
    assert.equal((await a.ok('pc_grep', { pattern: 'ready', glob: path })).matches[0].path, path)
    const exec = await a.ok('pc_exec', node('run', 'console.log(process.env.ILSON_AGENT)'))
    assert.equal(exec.output.trim(), a.key)
    assert.equal((await a.ok('pc_job', { op: 'run' })).job, exec.job)
    jobs.push(exec.job)
    const log = readFileSync(join(a.state, 'log.jsonl'), 'utf8')
    assert.ok(log.includes(hash('session-example').slice(0, 12)))
    assert.doesNotMatch(log, /session-example|private-content/)
  }
  for (const [i, a] of agents.entries()) {
    const list = await a.ok('pc_job', {})
    assert.deepEqual(list.jobs.map((job: any) => job.job), [jobs[i]])
    await a.error('pc_job', { job: jobs[(i + 1) % 3] }, 'not_found')
  }
})

test('grant issuance checks activation, canonical containment, ceiling and permanent identity', async t => {
  const f = await engine(t)
  const pending = await f.grant('none', '--folder', f.project)
  const grant = (...args: string[]) => f.run('grant', 'add', 'example', 'reader', '--folder', f.project, ...args)
  await assert.rejects(grant(), /activated/)
  assert.equal((await f.form(pending.params)).status, 200)
  const outside = join(f.root, 'project-other')
  mkdirSync(outside)
  await assert.rejects(f.run('grant', 'add', 'example', 'reader', '--folder', outside), /ceiling/)
  await assert.rejects(f.run('grant', 'add', 'example', 'reader', '--folder', f.home), /protected/)
  await assert.rejects(grant('--hours', '8761'), /hours/)
  await assert.rejects(grant('--write', '--hours', '73'), /hours/)
  await assert.rejects(grant('--write'), /ceiling/)
  await assert.rejects(grant('--commands', 'all'), /write/)
  await assert.rejects(grant('--commands', 'named', '--program', 'missing'), /ceiling/)
  await grant()
  const [row] = await f.list('grants')
  assert.equal(row.expires - row.created, 12 * 3600000)
  const stat = statSync(f.project, { bigint: true })
  assert.equal(row.dev, String(stat.dev))
  assert.equal(row.ino, String(stat.ino))
  await assert.rejects(grant(), /already used/)
  await f.run('grant', 'end', row.connection, 'reader')
  await assert.rejects(grant(), /already used/)
  await f.run('revoke', row.connection)
  await assert.rejects(grant(), /activated/)
})

test('read-only, ended, expired, revoked and missing grants', async t => {
  const f = await engine(t)
  const c = await f.connect()
  await c.client('absent').error('pc_read', read, 'denied')
  for (const name of ['Upper', 'a/b', 'a'.repeat(41)]) await assert.rejects(c.add(name), /agent id/)
  const a = await c.add('reader', [])
  await a.error('pc_write', { ...read, mode: 'create', op: 'w', content: '' }, 'denied')
  await a.error('pc_exec', node('run', ''), 'denied')
  await f.run('grant', 'end', c.label, 'reader')
  await a.error('pc_read', read, 'denied')
  await until(() => !a.worker())
  const b = await c.add('short', ['--hours', '0.01'])
  await b.ok('pc_read', read)
  f.advance(36001)
  await b.error('pc_read', read, 'denied')
  await until(() => !b.worker())
  const d = await c.add('live')
  await d.ok('pc_read', read)
  await f.run('revoke', c.connection)
  await until(() => !d.worker())
  assert.ok((await f.list('grants')).every((row: any) => row.ended))
})

test('a lower ceiling ends a grant permanently, including removal of a named program', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const fixed = ['--', process.execPath, '-e', 'console.log(process.argv[1])']
  await f.run('program', 'set', c.connection, 'print', ...fixed)
  const named = await c.add('named', ['--commands', 'named', '--program', 'print'])
  const args = { op: 'one', program: 'print', args: ['hello'] }
  assert.equal((await named.ok('pc_exec', args)).output.trim(), 'hello')
  await f.run('program', 'remove', c.connection, 'print')
  assert.equal((await f.list('grants'))[0].ended, true)
  await f.run('program', 'set', c.connection, 'print', ...fixed)
  await named.error('pc_read', read, 'denied')
  const writer = await c.add('writer', full)
  await writer.ok('pc_read', read)
  const db = openDatabase()
  try {
    db.prepare("UPDATE connections SET ceiling=json_set(ceiling,'$.write',0) WHERE id=?").run(c.connection)
  } finally { db.close() }
  await writer.error('pc_read', read, 'denied')
  await until(() => !f.workers.size)
  assert.ok((await f.list('grants')).every((row: any) => ['outside ceiling', 'named program changed'].includes(row.reason)))
})

test('folder locks serialize two spellings of the same base without partial publication', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const agents = [await c.add('one'), await c.add('two')]
  await Promise.all(agents.map(a => a.ok('pc_read', read)))
  for (let i = 0; i < 8; i++) {
    const original = 'base' + i
    const file = join(f.project, read.path)
    writeFileSync(file, original)
    const values = ['x'.repeat(100000), 'y'.repeat(100000)]
    const replies = await Promise.all(agents.map((a, j) => a.call('pc_write', {
      path: i % 2 && j ? 'TEST.TXT' : read.path, base: hash(original), op: String(i), mode: 'replace', content: values[j],
    })))
    assert.equal(replies.filter(r => r.version).length, 1)
    const winner = replies.findIndex(r => r.version)
    assert.ok(['busy', 'changed'].includes(replies[1 - winner]!.error.code))
    assert.equal(hash(readFileSync(file)), hash(values[winner]!))
  }
})

test('four overlapping vendor retries and four later repeats have one effect', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('one')
  await a.ok('pc_read', read)
  const args = node('once', "require('fs').appendFileSync('effect','x');setTimeout(()=>{},500)")
  const batch = () => Promise.all(Array.from({ length: 4 }, () => a.ok('pc_exec', args)))
  const first = await batch()
  const later = await batch()
  assert.ok(later.every(result => result.earlierRun))
  for (const { earlierRun: _, ...result } of [...first, ...later]) assert.deepEqual({ ...result, earlierRun: true }, later[0])
  assert.equal(readFileSync(join(f.project, 'effect'), 'utf8'), 'x')
  await a.error('pc_exec', node('once', ''), 'invalid')
})

test('configured shells, environment filtering and bounded script logging', async t => {
  const f = await engine(t, {}, { shells: undefined, stripEnv: ['ILSON_HOME'] })
  const a = await (await f.connect()).add('-shell')
  const script = 'Write-Output ($env:ILSON_AGENT + $env:ILSON_HOME) # ' + 'a '.repeat(50) + 'omit-me'
  const result = await a.ok('pc_exec', { op: 'script', shell: 'powershell', script })
  assert.equal(result.output.trim(), a.key)
  assert.equal(result.shell, 'powershell')
  assert.ok(result.shellVersion)
  const entry = JSON.parse(readFileSync(join(a.state, 'log.jsonl'), 'utf8').trim())
  assert.equal(entry.script, undefined)
  assert.equal(entry.command, script)
  assert.equal(entry.scriptLength, script.length)
  assert.equal(entry.scriptHash, hash(script).slice(0, 12))
  assert.equal(entry.shell, 'powershell')
})

test('a command does not inherit the identity of the session that started the router', async t => {
  process.env.CODEX_THREAD_ID = 'outer'
  t.after(() => { delete process.env.CODEX_THREAD_ID })
  const f = await engine(t, {}, { shells: undefined })
  const a = await (await f.connect()).add('-identity')
  const result = await a.ok('pc_exec', { op: 'identity', shell: 'powershell', script: 'Write-Output ("[" + $env:CODEX_THREAD_ID + "]")' })
  assert.equal(result.output.trim(), '[]')
})

test('the release gate uses the committed ceiling even during a call', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('reader', [])
  await a.ok('pc_read', read)
  const db = openDatabase()
  try {
    // Commit before the router reads the result.
    a.worker()!.child.stdout.prependOnceListener('data', () => {
      db.prepare("UPDATE connections SET ceiling=json_set(ceiling,'$.folders',json('[]')) WHERE id=?")
        .run(c.connection)
    })
    await a.error('pc_read', read, 'denied')
    assert.equal((await f.list('grants'))[0].reason, 'outside ceiling')
  } finally { db.close() }
})

test('ceiling set and named program replacement retire only affected grants immediately', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const set = (value: string) => f.run('program', 'set', c.connection, 'print', '--', process.execPath, '-e', value)
  const named = ['--commands', 'named', '--program', 'print']
  await set('console.log(1)')
  await c.add('named', named)
  await c.add('writer', full)
  await c.add('reader', [])
  await set('console.log(1)')
  assert.equal((await f.list('grants'))[0].ended, false)
  await set('console.log(2)')
  await set('console.log(1)')
  assert.equal((await f.list('grants'))[0].reason, 'named program changed')
  await c.add('second', named)
  const ceiling = (...args: string[]) => f.run('ceiling', 'set', c.label, '--folder', f.project, ...args)
  await assert.rejects(ceiling('--commands', 'all'), /requires --write/)
  await assert.rejects(ceiling('--folder', f.home), /protected/)
  await ceiling()
  assert.equal((await f.list('connections'))[0].ceiling.programs[0].name, 'print')
  await assert.rejects(c.add('third', named), /ceiling/)
  await ceiling(...full)
  assert.deepEqual((await f.list('grants')).map((g: any) => g.ended), [true, true, false, true])
  await f.run('ceiling', 'set', c.connection)
  assert.equal((await f.list('grants'))[2].reason, 'outside ceiling')
})

test('ceiling identity, shell folders and protections added after grant issuance', async t => {
  const f = await engine(t)
  const c = await f.connect()
  renameSync(f.project, join(f.root, 'previous'))
  mkdirSync(f.project)
  await assert.rejects(c.add('swapped'), /ceiling/)
  const reset = () => f.run('ceiling', 'set', c.connection, '--folder', f.project, ...full)
  await reset()
  const a = await c.add('one')
  await a.ok('pc_read', { path: '.' })
  const config = join(f.home, 'config.json')
  writeFileSync(config, JSON.stringify({ protectedFolders: [f.project] }))
  await a.error('pc_read', { path: '.' }, 'denied')
  assert.match((await f.list('grants'))[0].reason, /protected/)
  for (const shell of ['bash', 'powershell']) {
    writeFileSync(config, JSON.stringify({ shells: { [shell]: join(f.project, 'shell.exe') } }))
    await assert.rejects(reset(), /protected/)
  }
  writeFileSync(config, '{}')
  await a.error('pc_read', { path: '.' }, 'denied')
})

test('a protected folder or settings that cannot be read for a moment refuse calls without ending the grant', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('one', [])
  const aside = join(f.root, 'aside'), config = join(f.home, 'config.json'), page = { path: '.' }
  mkdirSync(aside)
  for (const settings of [{ protectedFolders: [aside] }, { shells: { powershell: join(aside, 'shell.exe') } }]) {
    writeFileSync(config, JSON.stringify(settings))
    await a.ok('pc_read', page)
    renameSync(aside, aside + '-gone')
    await a.error('pc_read', page, 'denied')
    assert.equal((await f.list('grants'))[0].ended, false)
    await assert.rejects(c.add('two'), error => (error as Error).message.startsWith('Protected folder ' + aside))
    renameSync(aside + '-gone', aside)
    await a.ok('pc_read', page)
  }
  writeFileSync(config, '{')
  await a.error('pc_read', page, 'denied')
  writeFileSync(config, '{}')
  await a.ok('pc_read', page)
})

test('missing journal blocks replay until grant end and a new agent id', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('once')
  const args = node('once', "require('fs').appendFileSync('marker','x')")
  await a.ok('pc_exec', args)
  assert.equal((await f.list('grants'))[0].journal, 1)
  a.worker()!.child.kill()
  await until(() => !a.worker())
  renameSync(join(a.state, 'journal.db'), join(a.state, 'aside.db'))
  await a.error('pc_exec', args, 'denied')
  await until(() => !a.worker())
  await a.error('pc_exec', args, 'denied')
  assert.equal(a.worker(), undefined)
  assert.equal(readFileSync(join(f.project, 'marker'), 'utf8'), 'x')
  await f.run('grant', 'end', c.label, 'once')
  await assert.rejects(c.add('once'), /already used/)
  await (await c.add('fresh')).ok('pc_read', read)
})

test('agent log keeps a denied command without its secrets and caps untrusted fields', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader', [])
  const script = 'Write-Output SAMPLE --token "hidden-1" ' + 'x '.repeat(400)
  const long = 'a '.repeat(90)
  await a.error('pc_exec', { op: long, shell: 'powershell', script }, 'denied')
  await a.error('pc_exec', { op: long, program: long, args: [] }, 'denied')
  await a.error('pc_write', { op: long, path: long.repeat(3), mode: 'create', content: '' }, 'denied')
  const log = readFileSync(join(a.state, 'log.jsonl'), 'utf8')
  assert.doesNotMatch(log, /hidden-1/)
  const [one, two, three] = log.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(one.scriptHash, hash(script).slice(0, 12))
  for (const field of [one.op, two.program]) assert.equal(field.length, 120)
  assert.equal(three.path.length, 400)
  assert.equal(one.command.length, 600)
  assert.ok(one.command.startsWith('Write-Output SAMPLE --token [redacted] x'))
})

test('router withholds a committed result after grant end', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  await a.ok('pc_read', read)
  const db = openDatabase()
  try {
    a.worker()!.child.stdout.prependListener('data', chunk => {
      if (chunk.toString().includes('"t":"result"')) db.exec('UPDATE grants SET ended=1')
    })
    await a.error('pc_write', { op: 'once', path: 'committed', mode: 'create', content: 'x' }, 'withheld')
    assert.equal(readFileSync(join(f.project, 'committed'), 'utf8'), 'x')
  } finally { db.close() }
})

test('grant end refuses the lock before staging and conceals project errors', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const db = openDatabase()
  try {
    for (const agent of ['lock', 'ambiguous', 'missing']) {
      const a = await c.add(agent)
      const { version: base } = await a.ok('pc_read', read)
      const { stdout, stdin } = a.worker()!.child
      const write = stdin.write.bind(stdin)
      const locks: boolean[] = []
      t.mock.method(stdin, 'write', (line: string) => {
        const m = JSON.parse(line)
        if (m.t === 'lock') locks.push(m.ok)
        return write(line)
      })
      const before = agent === 'lock' ? '"op":"acquire"' : '"t":"result"'
      stdout.prependListener('data', chunk => {
        if (chunk.toString().includes(before)) db.prepare('UPDATE grants SET ended=1 WHERE agent=?').run(agent)
      })
      const reply = agent === 'missing' ? await a.call('pc_job', { op: 'absent' }) :
        agent === 'lock' ? await a.call('pc_write', { ...read, base, mode: 'replace', content: 'new', op: 'write' }) :
        await a.call('pc_edit', { ...read, base, edits: [{ old: 'i', new: 'x' }], op: 'edit' })
      assert.deepEqual(reply, { error: { code: 'denied', message: 'Access unavailable. This call changed nothing.' } })
      assert.deepEqual(locks, agent === 'missing' ? [] : [agent !== 'lock'])
    }
  } finally { db.close() }
})

test('grant end after mkdir withholds all folder and failure details', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('writer')
  await a.ok('pc_read', read)
  const db = openDatabase()
  try {
    let locks = 0
    a.worker()!.child.stdout.prependListener('data', chunk => {
      if (chunk.toString().includes('"op":"acquire"') && ++locks === 2) db.exec('UPDATE grants SET ended=1')
    })
    const reply = await a.call('pc_write', { op: 'once', path: 'dir/file', mode: 'create', content: 'x' })
    assert.deepEqual(reply, { error: { code: 'withheld', message: 'Access unavailable. This call may have made its change.' } })
    assert.ok(statSync(join(f.project, 'dir')).isDirectory())
    assert.equal(statSync(join(f.project, 'dir/file'), { throwIfNoEntry: false }), undefined)
  } finally { db.close() }
})

test('a missing named program folder leaves unrelated grants live but a missing root ends its grant', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader')
  const other = await f.connect()
  const folder = join(f.root, 'programs')
  mkdirSync(folder)
  const program = join(folder, 'sample.exe')
  writeFileSync(program, '')
  await f.run('program', 'set', other.connection, 'example', '--', program)
  await a.ok('pc_read', read)
  renameSync(folder, folder + '-away')
  assert.equal((await a.ok('pc_read', read)).text, 'original')
  assert.equal((await f.list('grants'))[0].ended, false)
  renameSync(f.project, join(f.root, 'old'))
  await a.error('pc_read', read, 'denied')
  assert.equal((await f.list('grants'))[0].ended, true)
})

test('MCP and script discovery share the new fields and actionable validation errors', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('read-only', [])
  const { tools } = await c.rpc('tools/list', {})
  for (const [name, field] of [['pc_read', 'offset'], ['pc_grep', 'limit'], ['pc_glob', 'limit'], ['pc_edit', 'exact']] as const) {
    const tool = tools.find((entry: any) => entry.name === name)
    assert.ok(tool.inputSchema.properties[field].description)
    const api = await a.ok('pc_code', { script: 'return await api("' + name + '")' })
    assert.ok(api.value.includes(field + '?: '))
    assert.ok(api.value.includes(tool.description.split('\n')[0]))
  }
  for (const [name, args, expected] of [
    ['pc_read', { ...read, offset: 0 }, /offset.*>0/],
    ['pc_grep', { pattern: 'x', context: 21 }, /context.*20/],
    ['pc_grep', { pattern: '[', literal: false }, /pattern.*Unterminated character class/],
    ['pc_glob', { pattern: '*', limit: 1001 }, /limit.*1000/],
    ['pc_write', { ...read, op: 'x', content: 'x', mode: 'bad' }, /mode.*create/],
    ['pc_edit', { ...read, op: 'x', base: 'v', edits: '[]' }, /edits.*array/],
    ['pc_edit', { ...read, op: 'x', base: 'v', edits: [{ old: '', new: '' }] }, /edits\[0\].old.*nonempty/],
    ['pc_exec', { op: 'x', program: 'node', args: 1 }, /args.*array/],
    ['pc_job', { cursor: -1 }, /cursor.*nonnegative/],
  ] as const) {
    const result = await a.call(name, args)
    assert.equal(result.error.code, 'invalid')
    assert.match(result.error.message, expected)
    const script = 'return await tools.' + name + '(' + JSON.stringify(args) + ')'
    const inner = await a.ok('pc_code', { script })
    assert.deepEqual(inner.value, result)
  }
})

test('tiny answers bound direct diagnostics, denials, changes and job replay', async t => {
  const f = await engine(t, { answerBytes: 128 })
  const a = await (await f.connect()).add('tiny')
  for (const result of [
    await a.call('pc_read', { ...read, offset: -1 }),
    await a.call('pc_grep', { pattern: 'x'.repeat(5000) + '[', literal: false }),
    await a.call('pc_read', { agent: 'absent', path: '.' }),
  ]) {
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 128)
    assert.ok(result.error.message)
  }
  const created = await a.ok('pc_write', { op: 'create', path: 'new', mode: 'create', content: 'new' })
  assert.deepEqual(created, { version: hash('new') })
  const stale = await a.call('pc_write', { op: 'replace', path: 'new', mode: 'replace', base: 'old', content: 'x' })
  assert.equal(stale.error.code, 'changed')
  assert.equal(stale.error.version, created.version)
  const args = node('a', 'require("fs").appendFileSync("runs","x"); console.log(42)')
  const result = await a.ok('pc_exec', args)
  assert.equal(result.job.length, 36)
  assert.deepEqual(result, { job: result.job, status: 'exited', code: 0, truncated: true })
  assert.deepEqual(await a.ok('pc_job', { op: 'a' }), result)
  assert.deepEqual(await a.ok('pc_exec', args), { ...result, earlierRun: true })
  assert.equal(readFileSync(join(f.project, 'runs'), 'utf8'), 'x')
  const failed = await a.ok('pc_exec', { op: 'missing', program: join(f.project, 'missing.exe'), args: [] })
  const ended = await a.ok('pc_job', { job: failed.job, cancel: true })
  assert.deepEqual(ended, { job: failed.job, status: 'failed_to_start', cancellation: 'ended', truncated: true })
  const live = await a.ok('pc_exec', { ...node('live', 'setTimeout(()=>{},60000)'), waitSeconds: 0 })
  const cancel = await a.ok('pc_job', { job: live.job, cancel: true })
  assert.equal(cancel.job, live.job)
  assert.equal(cancel.cancellation, 'requested')
  for (const body of [created, stale, result, failed, ended, live, cancel]) assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 128)
})

test('a valid agent selector gates validation on every known tool', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('ended')
  const { tools } = await c.rpc('tools/list', {})
  await a.error('pc_code', { script: 42 }, 'invalid')
  await f.run('grant', 'end', c.label, a.agent)
  const denied = await a.call('pc_read', read)
  assert.equal(denied.error.code, 'denied')
  assert.deepEqual(Object.keys(denied), ['error'])
  for (const { name } of tools) {
    assert.deepEqual(await a.call(name, { script: 42, unexpected: true }), denied)
    await a.error(name, { agent: 'INVALID' }, 'invalid')
  }
  assert.equal(a.worker(), undefined)
})

test('agent log rotates whole UTF-8 rows through two bounded generations', async t => {
  const f = await engine(t, { logBytes: 4096 })
  const a = await (await f.connect()).add('reader', [])
  const script = 'await Promise.all(Array.from({length:80},(_,i)=>tools.pc_read({path:"한".repeat(50)+i})))'
  await a.ok('pc_code', { script })
  const logs = readdirSync(a.state).filter(name => name.startsWith('log.')).sort()
  assert.deepEqual(logs, ['log.jsonl', 'log.jsonl.1', 'log.jsonl.2'])
  const rows = logs.reverse().flatMap(name => {
    const path = join(a.state, name)
    assert.ok(statSync(path).size <= 4096)
    return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  })
  assert.ok(rows.some(row => row.fromScript))
  assert.equal(rows.at(-1).tool, 'pc_code')
})

test('a held audit generation queues complete rows, retries in order and counts overflow', async t => {
  const f = await engine(t, { logBytes: 6144 })
  const a = await (await f.connect()).add('reader', [])
  const path = join(a.state, 'log.jsonl')
  const rows = () => ['.2', '.1', ''].flatMap(suffix => {
    const data = readFileSync(path + suffix)
    assert.ok(data.length <= 6144)
    assert.equal(data.at(-1), 10)
    assert.ok(!data.toString().includes('�'))
    return data.toString().trimEnd().split('\n').map(line => JSON.parse(line))
  })
  let n = 0
  async function send(count: number) {
    for (let i = 0; i < count; i++) await a.error('pc_read', { path: '한'.repeat(40) + '-' + n++ }, 'not_found')
  }
  async function hold(count: number) {
    const fd = openSync(path + '.2', 'r')
    try { await send(count) } finally { closeSync(fd) }
  }
  await send(65)
  await hold(20)
  await send(4)
  const retained = rows()
  assert.ok(retained.length > 24)
  assert.deepEqual(retained.map(row => Number(row.path.split('-')[1])), retained.map((_, i) => n - retained.length + i))
  await hold(180)
  // Recovery must also work without a new call from this agent.
  await until(() => readFileSync(path, 'utf8').includes('"lostRows"'))
  await send(1)
  const after = rows()
  assert.equal(after.at(-1).path, '한'.repeat(40) + '-' + (n - 1))
  const lost = after.at(-2).lostRows
  assert.ok(lost > 0)
  assert.equal(Number(after.at(-3).path.split('-')[1]) + lost, n - 2)
  assert.deepEqual(readdirSync(a.state).filter(name => name.startsWith('log.')).sort(),
    ['log.jsonl', 'log.jsonl.1', 'log.jsonl.2'])
})

test('permission checks stat shared canonical ancestors once per evaluation and refresh on the next', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('reader', [])
  const db = openDatabase()
  const stats = t.mock.method(fs, 'statSync')
  syncBuiltinESMExports()
  try {
    for (let i = 1; i <= 2; i++) {
      assert.ok(permission(db, c.connection, a.agent, Date.now(), 0))
      assert.equal(stats.mock.calls.filter(call => call.arguments[0] === f.root).length, i)
    }
  } finally {
    stats.mock.restore()
    syncBuiltinESMExports()
    db.close()
  }
})

for (const script of [false, true]) {
  test('renewing between mkdir refusal and reply keeps withheld ' + (script ? 'in script' : 'directly'), async t => {
    const f = await engine(t)
    const c = await f.connect()
    const a = await c.add('writer', ['--write', '--hours', '0.001'])
    await a.ok('pc_read', read)
    const stdin = a.worker()!.child.stdin
    const write = stdin.write.bind(stdin)
    let locks = 0, renewed: Promise<string> | undefined
    t.mock.method(stdin, 'write', (line: string) => {
      const m = JSON.parse(line)
      if (m.t === 'lock' && m.ok && ++locks === 2) f.advance(3600)
      if (m.t === 'permit' && !m.ok) {
        renewed = f.run('grant', 'renew', c.label, a.agent)
        void renewed.then(() => write(line))
        return true
      }
      return write(line)
    })
    const args = { op: 'one', mode: 'create', path: 'p/a', content: 'x' }
    const result = script ? await a.ok('pc_code', { script: 'return await tools.pc_write(' + JSON.stringify(args) + ')' })
      : await a.call('pc_write', args)
    assert.match(await renewed!, /Renewed/)
    assert.deepEqual(readdirSync(join(f.project, 'p')), [])
    assert.equal((script ? result.value : result).error.code, 'withheld')
    if (script) assert.equal(result.calls[0].code, 'withheld')
  })
}

for (const invalid of [true, false]) {
  test('final grant check covers ' + (invalid ? 'validation' : 'capacity'), async t => {
    const f = await engine(t, { workersOnPC: 1 })
    const c = await f.connect()
    const a = await c.add('reader', [])
    if (!invalid) await (await c.add('other')).ok('pc_read', read)
    const db = openDatabase()
    const parse = schemas.pc_read.safeParse
    try {
      t.mock.method(schemas.pc_read, 'safeParse', (value: unknown) => {
        const result = parse(value)
        db.exec("UPDATE grants SET ended=1,reason='ended by owner' WHERE agent='reader'")
        return result
      })
      await a.error('pc_read', invalid ? { path: 7 } : read, 'denied')
      assert.equal(a.worker(), undefined)
    } finally { db.close() }
  })
}

test('approval-shaped values stay out of direct and script audit rows', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader', [])
  const args = { op: 'ABCD-2345', mode: 'create', path: 'dir/ABCD-2345.txt', content: 'x' }
  await a.error('pc_write', args, 'denied')
  await a.ok('pc_code', { script: 'return await tools.pc_write(' + JSON.stringify(args) + ')' })
  assert.doesNotMatch(readFileSync(join(a.state, 'log.jsonl'), 'utf8'), /ABCD-2345/i)
})

test('a short agent append cannot corrupt the next audit row', async t => {
  const f = await engine(t)
  const a = await (await f.connect()).add('reader', [])
  const path = join(a.state, 'log.jsonl')
  await a.ok('pc_read', read)
  const append = fs.appendFileSync
  const fault = t.mock.method(fs, 'appendFileSync', (...args: Parameters<typeof append>) => {
    if (args[0] !== path) return append(...args)
    append(path, (args[1] as Buffer).subarray(0, 11))
    throw Error('ENOSPC')
  })
  syncBuiltinESMExports()
  try { await a.ok('pc_read', read) } finally { fault.mock.restore(); syncBuiltinESMExports() }
  await a.ok('pc_read', read)
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(r => r.code), ['ok', 'ok', 'ok'])
})

test('published recovery distinguishes time expiry and permanent ends', async t => {
  const c = await (await engine(t)).connect()
  for (const tool of (await c.rpc('tools/list', {})).tools) {
    assert.match(tool.description, /owner renews only time expiry.*same agent\/op history/i)
    assert.match(tool.description, /other ends permanent/i)
  }
})

test('unknown tools with a valid selector share the grant release decision', async t => {
  const f = await engine(t)
  const c = await f.connect()
  const a = await c.add('abcd-2345', [])
  await a.error('ABCD-2345', {}, 'invalid')
  await f.run('grant', 'end', c.label, a.agent)
  await a.error('ABCD-2345', {}, 'denied')
  assert.doesNotMatch(readFileSync(join(a.state, 'log.jsonl'), 'utf8'), /abcd-2345/i)
})
