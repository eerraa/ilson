import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { formatManifest } from '../src/catalog.ts'
import { enabledServers, localMcp, publishMcp } from '../src/local-mcp.ts'
import type { ServerSource } from '../src/worker/catalog-types.ts'

// Synthetic homes only. No real profile, library, config or network endpoint.
function fixture(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ilson-local-mcp-'))
  const previous = process.env.ILSON_HOME
  const home = join(dir, 'home')
  process.env.ILSON_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.ILSON_HOME
    else process.env.ILSON_HOME = previous
    rmSync(dir, { recursive:true, force:true, maxRetries:5 })
  })
  const script = join(dir, 'demo server.mjs')
  writeFileSync(script, 'process.argv.push("synthetic-stdio","ok");await import(' +
    JSON.stringify(new URL('./mcp-stdio.fixture.mjs', import.meta.url).href) + ')')
  const stdio = (namespace:string, extra:Partial<ServerSource> = {}):ServerSource => ({
    namespace, summary:'Synthetic ' + namespace, command:process.execPath, args:[script], cwd:dir,
    tools:['read-text', { name:'structured', description:'Pinned call', input:{ label:'fixed' }, resultSha256:'a'.repeat(64) }],
    timeoutMs:1500, isolatedHome:true, ...extra,
  } as ServerSource)
  function install(label:string, source:ServerSource, created = Date.now(), options:{ marker?:boolean, incomplete?:boolean } = {}) {
    const id = randomUUID()
    const entries = source.tools.map(t => ({ namespace:source.namespace, summary:source.summary,
      name:typeof t === 'string' ? t : t.name, description:'Synthetic', inputSchema:{ type:'object' } }))
    const result = formatManifest({ format:1, servers:[{ source, entries }], bundles:[] })
    const folder = join(home, 'library', id)
    mkdirSync(folder, { recursive:true })
    if (options.marker) writeFileSync(join(folder, 'local-review'), '')
    writeFileSync(join(folder, 'manifest.json'), result.json)
    const item = JSON.stringify({ label, kind:'mcp', created, count:result.count, digest:result.digest })
    if (!options.incomplete) writeFileSync(join(folder, 'item.json'), item)
    // Only id and digest are enumerable, so the reference can be passed to publishMcp as is.
    return Object.defineProperty({ id, digest:result.digest }, 'complete',
      { value:() => writeFileSync(join(folder, 'item.json'), item) }) as { id:string, digest:string, complete:() => void }
  }
  const file = join(home, 'mcp.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  const list = async () => (await localMcp('list')) as { status:string, file:string, items:any[] }
  const item = async (name:string) => (await list()).items.find(i => i.name === name)
  return { dir, home, file, script, stdio, install, read, list, item }
}

test('a fresh home stays untouched by migrate and list', async t => {
  const { home, file } = fixture(t)
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:[], skipped:[] })
  assert.deepEqual(await localMcp('list'), { status:'ok', file, items:[] })
  assert.equal(existsSync(home), false)
  assert.deepEqual(await localMcp('unknown'), { status:'invalid' })
  assert.deepEqual(await localMcp('migrate', { extra:1 }), { status:'invalid' })
})

test('publish copies the reviewed snapshot losslessly and keeps the library separate', async t => {
  const { home, file, stdio, install, read, item } = fixture(t)
  const source = stdio('demo', { reuse:true, idleSeconds:30 })
  const lib = install('demo', source)
  const manifestBefore = readFileSync(join(home, 'library', lib.id, 'manifest.json'))
  assert.deepEqual(await publishMcp({ id:lib.id, digest:'0'.repeat(64) }), { status:'stale' })
  assert.deepEqual(await publishMcp({ id:randomUUID(), digest:lib.digest }), { status:'not-found' })
  assert.deepEqual(await publishMcp(lib), { status:'ok', added:['demo'], skipped:[] })
  const cfg = read().mcpServers.demo
  assert.deepEqual(cfg, {
    command:process.execPath, args:(source as { args:string[] }).args, cwd:(source as { cwd:string }).cwd, enabled:true,
    description:'Synthetic demo', namespace:'demo', enabled_tools:['read-text','structured'],
    fixed_tools:{ structured:{ description:'Pinned call', input:{ label:'fixed' }, result_sha256:'a'.repeat(64) } },
    tool_timeout_sec:1.5, reuse:true, idle_seconds:30, isolated_home:true, library:{ id:lib.id, digest:lib.digest },
  })
  assert.deepEqual(read().ilson.imported, [lib.id])
  const row = await item('demo')
  assert.equal(row.enabled, true)
  assert.equal(row.valid, true)
  assert.equal(row.changed, false)
  assert.equal(row.transport, 'stdio')
  assert.equal(row.libraryId, lib.id)
  assert.deepEqual(row.tools, ['read-text','structured'])
  assert.match(row.target, /node\.exe"? "[^"]*demo server\.mjs"\n/)
  // The source handed to review equals the snapshot apart from the tool selection.
  const result = await localMcp('source', { name:'demo', revision:row.revision }) as any
  const { tools, ...rest } = source
  assert.deepEqual(result, { status:'ok', source:rest, tools })
  assert.deepEqual(await localMcp('get', { name:'demo', revision:row.revision }), { status:'ok', config:cfg })
  assert.deepEqual(readFileSync(join(home, 'library', lib.id, 'manifest.json')), manifestBefore)
  assert.equal(existsSync(file + '.lock'), false)
})

test('conflicts are skipped unless the exact revision is approved for replacement', async t => {
  const { stdio, install, read, item } = fixture(t)
  const first = install('demo', stdio('demo'), 1000)
  const second = install('demo', stdio('demo', { summary:'Second' } as Partial<ServerSource>), 2000)
  const other = install('other', stdio('demo'), 3000)
  await publishMcp(first)
  const revision = (await item('demo')).revision
  assert.deepEqual(await publishMcp(second), { status:'ok', added:[], skipped:['demo'] })
  assert.deepEqual(await publishMcp({ ...second, replace:{ demo:'f'.repeat(64) } }), { status:'ok', added:[], skipped:['demo'] })
  // Same namespace under another name is a conflict too.
  assert.deepEqual(await publishMcp(other), { status:'ok', added:[], skipped:['other'] })
  assert.deepEqual(await publishMcp({ ...second, replace:{ demo:revision } }), { status:'ok', added:['demo'], skipped:[] })
  assert.equal(read().mcpServers.demo.description, 'Second')
  assert.equal(read().mcpServers.demo.library.id, second.id)
})

test('migrate imports newest first, skips local reviews and incomplete items, never resurrects', async t => {
  const { file, stdio, install, read, item } = fixture(t)
  install('alpha', stdio('alpha'), 1000)
  const newer = install('alpha', stdio('alpha', { summary:'Newest' } as Partial<ServerSource>), 3000)
  const review = install('beta', stdio('beta'), 2000, { marker:true })
  const pending = install('gamma', stdio('gamma'), 2500, { incomplete:true })
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:['alpha'], skipped:['alpha'] })
  assert.equal(read().mcpServers.alpha.library.id, newer.id)
  assert.equal(read().mcpServers.beta, undefined)
  assert.equal(read().ilson.imported.includes(review.id), false)
  assert.equal(read().ilson.imported.includes(pending.id), false)
  // Idempotent: nothing new and the file is not rewritten.
  const bytes = readFileSync(file, 'utf8')
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:[], skipped:[] })
  assert.equal(readFileSync(file, 'utf8'), bytes)
  // The interrupted install finishes later and is picked up then.
  pending.complete()
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:['gamma'], skipped:[] })
  // Removal survives later migrations.
  const alpha = await item('alpha')
  assert.deepEqual(await localMcp('remove', { name:'alpha', revision:alpha.revision }), { status:'ok' })
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:[], skipped:[] })
  assert.equal(await item('alpha'), undefined)
  // A newer library copy replaces only an unmodified older copy, keeping the owner's toggle.
  const gamma = await item('gamma')
  const off = await localMcp('toggle', { name:'gamma', revision:gamma.revision, enabled:false }) as any
  assert.equal(off.status, 'ok')
  const upgrade = install('gamma', stdio('gamma', { summary:'Upgraded' } as Partial<ServerSource>), 9000)
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:['gamma'], skipped:[] })
  assert.equal(read().mcpServers.gamma.library.id, upgrade.id)
  assert.equal(read().mcpServers.gamma.enabled, false)
  const edited = await item('gamma')
  const cfg = { ...read().mcpServers.gamma, description:'Owner edit' }
  assert.equal((await localMcp('save', { name:'gamma', revision:edited.revision, config:cfg }) as any).status, 'ok')
  install('gamma', stdio('gamma', { summary:'Later' } as Partial<ServerSource>), 9500)
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:[], skipped:['gamma'] })
  assert.equal(read().mcpServers.gamma.description, 'Owner edit')
})

test('save, toggle, remove and source honor revisions, provenance and the enabled switch', async t => {
  const { dir, stdio, install, read, item } = fixture(t)
  const lib = install('demo', stdio('demo'))
  await publishMcp(lib)
  const row = await item('demo')
  const cfg = read().mcpServers.demo
  // Edit: stale revisions and provenance changes are refused.
  assert.deepEqual(await localMcp('save', { name:'demo', revision:'0'.repeat(64), config:cfg }), { status:'stale' })
  assert.deepEqual(await localMcp('save', { name:'demo', config:cfg }), { status:'exists' })
  assert.deepEqual(await localMcp('save', { name:'demo', revision:row.revision,
    config:{ ...cfg, library:{ id:randomUUID(), digest:lib.digest } } }), { status:'invalid' })
  const { library, ...withoutLibrary } = cfg
  const saved = await localMcp('save', { name:'demo', revision:row.revision,
    config:{ ...withoutLibrary, enabled_tools:['read-text'], fixed_tools:undefined } }) as any
  assert.equal(saved.status, 'ok')
  assert.deepEqual(read().mcpServers.demo.library, library)
  const edited = await item('demo')
  assert.equal(edited.revision, saved.revision)
  assert.equal(edited.changed, true)
  assert.deepEqual(edited.tools, ['read-text'])
  // The previous revision is stale for every mutation.
  for (const step of ['toggle','remove','get','source','test'])
    assert.deepEqual(await localMcp(step, { name:'demo', revision:row.revision, ...(step === 'toggle' && { enabled:false }) }),
      { status:'stale' }, step)
  // Disabled servers cannot feed a new selection.
  const off = await localMcp('toggle', { name:'demo', revision:edited.revision, enabled:false }) as any
  assert.equal((await item('demo')).enabled, false)
  assert.deepEqual(await localMcp('source', { name:'demo', revision:off.revision }), { status:'disabled' })
  const on = await localMcp('toggle', { name:'demo', revision:off.revision, enabled:true }) as any
  assert.equal((await localMcp('source', { name:'demo', revision:on.revision }) as any).status, 'ok')
  // Create without running anything. Missing tool selection is allowed but yields no tools.
  const created = await localMcp('save', { name:'manual', config:{ command:process.execPath, args:['serve'], cwd:dir,
    namespace:'manual_srv' } }) as any
  assert.equal(created.status, 'ok')
  const manual = await item('manual')
  assert.equal(manual.valid, true)
  assert.equal(manual.changed, false)
  assert.equal(manual.libraryId, undefined)
  assert.deepEqual(await localMcp('source', { name:'manual', revision:manual.revision }), { status:'ok',
    source:{ namespace:'manual_srv', summary:'manual', command:process.execPath, args:['serve'], cwd:dir, isolatedHome:true },
    tools:undefined })
  assert.deepEqual(await localMcp('save', { name:'clash', config:{ url:'https://example.invalid/mcp', namespace:'demo' } }),
    { status:'conflict' })
  assert.deepEqual(await localMcp('remove', { name:'manual', revision:manual.revision }), { status:'ok' })
  assert.deepEqual(await localMcp('remove', { name:'manual', revision:manual.revision }), { status:'not-found' })
  // HTTP entries report the OAuth account and never store a token.
  const http = await localMcp('save', { name:'remote', config:{ url:'https://example.invalid/mcp', oauth:'work',
    enabled_tools:['search'] } }) as any
  assert.equal(http.status, 'ok')
  const remote = await item('remote')
  assert.deepEqual({ transport:remote.transport, target:remote.target, oauth:remote.oauth, valid:remote.valid },
    { transport:'http', target:'https://example.invalid/mcp', oauth:'work', valid:true })
})

test('unsafe launches, URLs and secrets are refused', async t => {
  const { dir, file } = fixture(t)
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
  const cases:[unknown, string][] = [
    [{ command:shell, args:['/c','echo'], cwd:dir }, 'unsafe'],
    [{ command:'cmd', args:['/c','echo'], cwd:dir }, 'unsafe'],
    [{ command:'npx', args:['-y','pkg&calc'], cwd:dir }, 'unsafe'],
    [{ command:'C:\\tools\\server.bat', cwd:dir }, 'unsafe'],
    [{ command:process.execPath, args:['--api-key=abc'], cwd:dir }, 'unsafe'],
    [{ command:process.execPath, args:['ghp_' + 'x'.repeat(36)], cwd:dir }, 'unsafe'],
    [{ command:process.execPath, cwd:'relative' }, 'unsafe'],
    [{ command:process.execPath, cwd:dir, env:{ TOKEN:'x' } }, 'invalid'],
    [{ url:'https://user:pass@example.invalid/mcp' }, 'unsafe'],
    [{ url:'http://example.invalid/mcp' }, 'unsafe'],
    [{ url:'https://example.invalid/mcp?key=1' }, 'unsafe'],
    [{ url:'https://example.invalid/mcp', env_http_headers:{ 'x-api-key':'PATH' } }, 'unsafe'],
    [{ url:'https://example.invalid/mcp', headers:{ Authorization:'Bearer x' } }, 'invalid'],
    [{ url:'https://example.invalid/mcp', enabled_tools:['a'], fixed_tools:{ b:{ description:'x', input:{} } } }, 'invalid'],
    [{ url:'https://example.invalid/mcp', namespace:'ilson' }, 'invalid'],
  ]
  for (const [config, status] of cases)
    assert.deepEqual(await localMcp('save', { name:'bad', config }), { status }, JSON.stringify(config))
  assert.deepEqual(await localMcp('save', { name:'Bad Name', config:{ url:'https://example.invalid/mcp' } }), { status:'invalid' })
  assert.equal(existsSync(file), false)
})

test('hand-edited, malformed and linked files are handled without leaking values', async t => {
  const { home, file, read, list } = fixture(t)
  mkdirSync(home, { recursive:true })
  writeFileSync(file, '\uFEFF' + JSON.stringify({ other:{ keep:true }, mcpServers:{
    leaky:{ command:'C:\\x\\server.exe', cwd:'C:\\x', args:['--token=abc'], env:{ API_TOKEN:'s3cret' } },
  } }))
  const rows = await list()
  assert.equal(rows.status, 'ok')
  assert.deepEqual(rows.items.map(i => [i.name, i.valid, i.target]), [['leaky', false, '']])
  const got = await localMcp('get', { name:'leaky', revision:rows.items[0].revision }) as any
  assert.equal(JSON.stringify(got).includes('s3cret'), false)
  assert.equal(JSON.stringify(got).includes('abc'), false)
  assert.deepEqual(await localMcp('source', { name:'leaky', revision:rows.items[0].revision }), { status:'invalid' })
  // Writers keep unknown top-level keys.
  assert.equal((await localMcp('toggle', { name:'leaky', revision:rows.items[0].revision, enabled:false }) as any).status, 'ok')
  assert.deepEqual(read().other, { keep:true })
  writeFileSync(file, '{"mcpServers":')
  assert.deepEqual(await localMcp('list'), { status:'malformed' })
  assert.deepEqual(await localMcp('save', { name:'x', config:{ url:'https://example.invalid/mcp' } }), { status:'malformed' })
  writeFileSync(file, JSON.stringify({ mcpServers:[] }))
  assert.deepEqual(await localMcp('list'), { status:'malformed' })
  writeFileSync(file, JSON.stringify({ mcpServers:{} }))
  linkSync(file, join(home, 'alias.json'))
  assert.deepEqual(await localMcp('list'), { status:'unavailable' })
  assert.deepEqual(await localMcp('save', { name:'x', config:{ url:'https://example.invalid/mcp' } }), { status:'unavailable' })
  unlinkSync(join(home, 'alias.json'))
  assert.equal((await list()).status, 'ok')
})

test('a held writer lock refuses writes and an abandoned one is recovered', async t => {
  const { home, file } = fixture(t)
  mkdirSync(home, { recursive:true })
  const lock = file + '.lock'
  writeFileSync(lock, '')
  const config = { url:'https://example.invalid/mcp' }
  assert.deepEqual(await localMcp('save', { name:'one', config }), { status:'unavailable' })
  assert.equal((await localMcp('list') as any).status, 'ok')
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
  assert.equal((await localMcp('save', { name:'one', config }) as any).status, 'ok')
  assert.equal(existsSync(lock), false)
})

test('test discovers tools from the configured synthetic stdio server', async t => {
  const { stdio, install, item } = fixture(t)
  await publishMcp(install('demo', stdio('demo', { timeoutMs:20000 })))
  const row = await item('demo')
  const result = await localMcp('test', { name:'demo', revision:row.revision }) as any
  assert.equal(result.status, 'ok')
  assert.deepEqual([...result.tools].sort(), ['hidden','read-text','structured'])
})

test('a failed test says why, in the words an agent would get', async t => {
  const { dir, item } = fixture(t)
  const check = async (name:string, config:object) => {
    assert.equal((await localMcp('save', { name, config }) as any).status, 'ok')
    return localMcp('test', { name, revision:(await item(name)).revision })
  }
  assert.deepEqual(await check('gone', { command:process.execPath, args:[join(dir, 'missing.mjs')] }),
    { status:'failed', reason:'The MCP server could not be started' })
  const mute = join(dir, 'mute.mjs')
  writeFileSync(mute, 'process.stdin.resume()')
  assert.deepEqual(await check('mute', { command:process.execPath, args:[mute], tool_timeout_sec:1 }),
    { status:'timeout', reason:'No answer from the MCP server within 1 s' })
  const server = createServer((_, res) => { res.writeHead(401).end() })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => server.close())
  assert.deepEqual(await check('closed', { url:'http://127.0.0.1:' + (server.address() as { port:number }).port + '/mcp' }), { status:'login',
    reason:'The MCP server answered with HTTP 401 Unauthorized. The owner can check its sign-in or key in Ilson' })
})

test('bare commands resolve through PATH and bind the resolved launch to the revision', async t => {
  const { dir, read, item } = fixture(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = join(process.execPath, '..')
  const saved = await localMcp('save', { name:'bare', config:{ command:'node', args:[join(dir, 'demo server.mjs')] } }) as any
  assert.equal(saved.status, 'ok')
  // The file keeps what the owner typed. Only the effective launch is resolved.
  assert.equal(read().mcpServers.bare.command, 'node')
  const row = await item('bare')
  assert.equal(row.revision, saved.revision)
  assert.equal(row.valid, true)
  assert.ok(row.target.toLowerCase().includes(process.execPath.toLowerCase()))
  const source = await localMcp('source', { name:'bare', revision:row.revision }) as any
  assert.equal(source.source.command.toLowerCase(), process.execPath.toLowerCase())
  assert.equal(source.source.cwd, dir)
  assert.equal(source.source.isolatedHome, true)
  // A PATH swap changes the effective program, so the earlier review is stale.
  const other = join(dir, 'empty-bin')
  mkdirSync(other)
  process.env.PATH = other
  assert.deepEqual(await localMcp('source', { name:'bare', revision:row.revision }), { status:'stale' })
  const moved = await item('bare')
  assert.notEqual(moved.revision, row.revision)
  assert.equal(moved.valid, false)
  assert.deepEqual(await localMcp('source', { name:'bare', revision:moved.revision }), { status:'unavailable' })
  // A program that is not installed yet can still be saved, but never run.
  assert.equal((await localMcp('save', { name:'later', config:{ command:'uvx', args:['some-server'] } }) as any).status, 'ok')
})

test('a server keeps to its own folder until the owner opens their user folder to it', async t => {
  const { script, stdio, install, read, item } = fixture(t)
  const folder = (name:string) => enabledServers(new Set()).find(s => s.name === name)!.source.isolatedHome
  const config = { command:process.execPath, args:[script], enabled_tools:['read-text'] }
  const first = await localMcp('save', { name:'plain', config }) as any
  assert.deepEqual([folder('plain'), (await item('plain')).isolatedHome], [true, true])
  const open = await localMcp('save', { name:'plain', revision:first.revision, config:{ ...config, isolated_home:false } }) as any
  assert.equal(open.status, 'ok')
  assert.deepEqual([folder('plain'), (await item('plain')).isolatedHome], [false, false])
  // Its own variables point into the private folder, so both together make no sense.
  assert.deepEqual(await localMcp('save', { name:'mixed', config:{ ...config, isolated_home:false,
    isolated_env:{ WB_DATA_DIR:'ILSON_HOME_DIR' } } }), { status:'invalid' })

  // A review never opens the user folder. The owner's choice keeps the review, and a newer copy does not undo it.
  const lib = install('shared', stdio('shared', { isolatedHome:undefined }), 1000)
  assert.deepEqual(await publishMcp(lib), { status:'ok', added:['shared'], skipped:[] })
  assert.equal(read().mcpServers.shared.isolated_home, true)
  const row = await item('shared')
  assert.deepEqual([row.valid, row.changed], [true, false])
  const shared = { ...read().mcpServers.shared, isolated_home:false }
  const saved = await localMcp('save', { name:'shared', revision:row.revision, config:shared }) as any
  assert.equal(saved.status, 'ok')
  assert.equal((await item('shared')).changed, true)
  assert.equal(enabledServers(new Set()).find(s => s.name === 'shared')!.reviewed!.servers[0]!.source.isolatedHome, false)
  assert.equal((await localMcp('source', { name:'shared', revision:saved.revision }) as any).source.isolatedHome, true)
  install('shared', stdio('shared'), 2000)
  assert.deepEqual(await localMcp('migrate', {}), { status:'ok', added:[], skipped:['shared'] })
  assert.equal(read().mcpServers.shared.isolated_home, false)
})
