// Discovery benchmark: cheap lookup (listGroups, findTools) against the existing Pi paths
// (api, searchTools). Synthetic data only: a fresh temporary home, a loopback router, one
// stdio MCP fixture and one skill written under the temporary folder. No real account,
// grant, registration, server or setting is read or changed. The temporary work folder is
// removed at the end; the report folder is kept.
//
//   node scripts/token-bench.mjs [--out <new folder>] [--tokenizer <file>] [--usage <file>]
//                                [--baseline-ref <git ref> | --baseline-dir <folder>] [--runs <n>]
//
// What is measured: compact JSON sizes. request* columns are the pc_code arguments the client
// sends (without agent), response* columns the reply it gets back. Neither is model usage:
// system prompts, history, caching, reasoning and model output are not included, the inputs
// are known in advance and no model chooses anything. Nothing here estimates model usage.
//
// --tokenizer  Path to an ES module file exporting countTokens(text) or encode(text). Package
//              names are not resolved and nothing is installed here. For example install
//              gpt-tokenizer into a separate folder outside this repository
//              (npm install --prefix <folder> gpt-tokenizer) and pass the file
//              <folder>/node_modules/gpt-tokenizer/esm/encoding/o200k_base.js.
//              Without it token columns stay empty.
// --usage      JSON array of measured client usage rows (see usage-template.json in the output).
//              Rows are validated and reported separately.
// --baseline-ref  Also measure tools/list of the committed tree at that ref: src, package.json and
//              package-lock.json are read with git (read only) into the temporary folder and run
//              with this checkout's installed packages, but only when every runtime package in
//              that ref's lock is installed here at the same version. Otherwise it is refused,
//              because old source with other package versions would mix two releases.
// --baseline-dir  Instead, a separate complete checkout of the baseline with its own installed
//              packages (npm ci there). Its src/tools.ts is loaded with its own dependencies.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const { values: opts } = parseArgs({ options: {
  out: { type: 'string' }, tokenizer: { type: 'string' }, usage: { type: 'string' },
  'baseline-ref': { type: 'string' }, 'baseline-dir': { type: 'string' }, runs: { type: 'string', default: '50' },
}, strict: true })

const root = resolve(import.meta.dirname, '..')

// --- Check every option before anything is created.
const runs = Number(opts.runs)
if (!Number.isInteger(runs) || runs < 1 || runs > 1000) throw new Error('--runs must be 1 to 1000')
if (opts['baseline-ref'] && opts['baseline-dir']) throw new Error('Use --baseline-ref or --baseline-dir, not both')
const out = opts.out ? resolve(opts.out) : null
if (out && existsSync(out)) throw new Error('Choose a new output folder: ' + out)
const baselineDir = opts['baseline-dir'] ? resolve(opts['baseline-dir']) : null
if (baselineDir) {
  if (!existsSync(join(baselineDir, 'src', 'tools.ts')) || !existsSync(join(baselineDir, 'node_modules'))) {
    throw new Error('--baseline-dir needs a checkout with src/tools.ts and its own node_modules (run npm ci there)')
  }
  if (realpathSync(baselineDir) === realpathSync(root)) throw new Error('--baseline-dir must be a different checkout')
}

let tokenizer = null
if (opts.tokenizer) {
  const file = resolve(opts.tokenizer)
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new Error('--tokenizer needs the path of an existing module file, for example ' +
      '<folder>/node_modules/gpt-tokenizer/esm/encoding/o200k_base.js. Package names are not resolved: ' + opts.tokenizer)
  }
  const module = await import(pathToFileURL(file).href)
  const count = module.countTokens ?? (module.encode && (text => module.encode(text).length))
  if (typeof count !== 'function') throw new Error('Tokenizer must export countTokens(text) or encode(text)')
  const parts = file.replace(/\\/g, '/').split('/')
  const pkg = parts.lastIndexOf('node_modules')
  const name = pkg >= 0 ? parts.slice(pkg + 1, parts[pkg + 1]?.startsWith('@') ? pkg + 3 : pkg + 2).join('/') + ':' : ''
  tokenizer = { name: name + parts.at(-1).replace(/\.m?js$/, ''), count }
}

const usageFields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'total_tokens']
function readUsage(path) {
  const rows = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(rows)) throw new Error('--usage expects a JSON array')
  for (const row of rows) {
    if (typeof row?.scenario !== 'string' || typeof row.client !== 'string' || typeof row.model !== 'string') {
      throw new Error('Each usage row needs scenario, client and model')
    }
    for (const key of usageFields) if (!Number.isInteger(row[key]) || row[key] < 0) throw new Error('Usage ' + key + ' must be a nonnegative integer')
    if (row.total_tokens !== row.input_tokens + row.output_tokens) throw new Error('total_tokens must equal input_tokens + output_tokens')
    if (row.cached_input_tokens > row.input_tokens) throw new Error('cached_input_tokens is part of input_tokens')
  }
  return rows
}
const usage = opts.usage ? readUsage(opts.usage) : []

// --- Baselines. Old source never runs against other package versions.
function git(args, encoding = 'utf8') {
  return execFileSync('git', ['-C', root, ...args], { encoding, windowsHide: true, maxBuffer: 256 * 1024 * 1024 })
}
function runtimeMismatches(lock) {
  const wrong = []
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key.startsWith('node_modules/') || entry.dev || entry.link) continue
    const file = join(root, ...key.split('/'), 'package.json')
    if (!existsSync(file)) {
      if (!entry.optional) wrong.push(key.slice(13) + ' ' + entry.version + ' missing')
      continue
    }
    const installed = JSON.parse(readFileSync(file, 'utf8')).version
    if (installed !== entry.version) wrong.push(key.slice(13) + ' ' + entry.version + ' (installed ' + installed + ')')
  }
  return wrong
}
// Checked before anything is created; refused when the ref's runtime packages differ from those installed.
function checkRef(ref) {
  const commit = git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim()
  const blobs = git(['ls-tree', '-r', '-z', commit, '--', 'src', 'package.json', 'package-lock.json'])
    .split('\0').filter(Boolean).map(line => {
      const [meta, path] = line.split('\t')
      const [mode, type, object] = meta.split(' ')
      return { mode, type, object, path }
    }).filter(x => x.type === 'blob')
  if (!blobs.some(x => x.path === 'package-lock.json') || !blobs.some(x => x.path === 'src/tools.ts')) {
    throw new Error('--baseline-ref ' + ref + ' has no package-lock.json or src/tools.ts. Use --baseline-dir with a separate checkout of it.')
  }
  const link = blobs.find(x => x.mode === '120000')
  if (link) throw new Error('--baseline-ref ' + ref + ' contains a symbolic link: ' + link.path)
  const wrong = runtimeMismatches(JSON.parse(git(['show', commit + ':package-lock.json'])))
  if (wrong.length) {
    throw new Error('--baseline-ref ' + ref + ' was locked to other runtime packages than this checkout has installed: ' +
      wrong.slice(0, 8).join(', ') + (wrong.length > 8 ? ', …' : '') + '. Running its source here would mix two releases. ' +
      'Make a separate checkout of that ref, run npm ci there and pass it with --baseline-dir.')
  }
  return { ref, commit, blobs }
}
const baselineRef = opts['baseline-ref'] ? checkRef(opts['baseline-ref']) : null

// --- Isolation: every module below reads its home from these at call time.
process.env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false'
process.env.DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
const isolated = mkdtempSync(join(tmpdir(), 'ilson-bench-'))
process.env.ILSON_HOME = join(isolated, 'home')
process.env.DOTNET_CLI_HOME = join(isolated, 'dotnet')
const report = out ?? mkdtempSync(join(tmpdir(), 'ilson-bench-report-'))
let link = null
// Runs after the test and its own cleanup. The report folder stays.
after(() => {
  try {
    if (link) unlinkSync(link)
    rmSync(isolated, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (error) {
    process.emitWarning('Could not remove the temporary folder ' + isolated + ': ' + error.message)
  }
})

const load = path => import(pathToFileURL(join(root, path)).href)
const { engine } = await load('test/engine/fixture.ts')
const { prepare, registration } = await load('src/catalog.ts')
const { scriptTools } = await load('src/tools.ts')
const { buildCatalog } = await load('src/worker/catalog-discovery.ts')
const { lookup, lookupNote } = await load('src/worker/catalog-lookup.ts')
const { discover } = await import('@earendil-works/pi-codemode/discovery')

const rows = []
const payload = value => JSON.stringify(value)
const size = text => ({ bytes: Buffer.byteLength(text), chars: text.length, tokens: tokenizer ? tokenizer.count(text) : null })
// Use the same JSON envelope and overview note as a successful pc_code lookup.
const discoveryReply = value => ({ calls: [], value })
const overview = catalog => catalog.overview() + '\n\n' + lookupNote
function record(row, value, request) {
  const response = size(payload(value))
  const sent = request === undefined ? null : size(payload({ script: request }))
  rows.push({ ...row, responseBytes: response.bytes, responseChars: response.chars, responseTokens: response.tokens,
    requestBytes: sent?.bytes ?? null, requestChars: sent?.chars ?? null, requestTokens: sent?.tokens ?? null })
}
function sum(group, row, steps) {
  const total = key => steps.some(r => r[key] === null) ? null : steps.reduce((n, r) => n + r[key], 0)
  rows.push({ group, ...row, responseBytes: total('responseBytes'), responseChars: total('responseChars'), responseTokens: total('responseTokens'),
    requestBytes: total('requestBytes'), requestChars: total('requestChars'), requestTokens: total('requestTokens') })
}
const sha = value => createHash('sha256').update(payload(value)).digest('hex')
function median(fn) {
  const times = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    fn()
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  return Math.round(times[Math.floor(times.length / 2)] * 1000) / 1000
}

async function baselineFromRef({ ref, commit, blobs }) {
  const tree = join(isolated, 'baseline')
  for (const blob of blobs) {
    const file = join(tree, ...blob.path.split('/'))
    if (relative(tree, file).startsWith('..')) throw new Error('Unexpected path in ' + ref + ': ' + blob.path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, git(['cat-file', 'blob', blob.object], 'buffer'))
  }
  // Same versions as the lock: resolve packages through a link to this checkout's node_modules.
  link = join(tree, 'node_modules')
  symlinkSync(join(root, 'node_modules'), link, 'junction')
  try {
    return await loadBaseline(tree, 'git ' + commit.slice(0, 12))
  } finally {
    unlinkSync(link)
    link = null
  }
}
async function baselineFromDir(folder) {
  const head = (() => { try { return execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim().slice(0, 12) } catch { return 'unknown' } })()
  return loadBaseline(folder, 'checkout ' + head)
}
async function loadBaseline(folder, source) {
  const tools = await import(pathToFileURL(join(folder, 'src', 'tools.ts')).href)
  return { source, list: listOf(tools.provide), inner: tools.scriptTools }
}
function changes(previous, current, fields) {
  const old = new Map(previous.map(x => [x.name, x]))
  return current.flatMap(tool => {
    const o = old.get(tool.name)
    if (!o) return [tool.name + ': added']
    return fields.filter(key => !isDeepStrictEqual(o[key], tool[key])).map(key => tool.name + ': ' + key)
  }).concat(previous.filter(x => !current.some(y => y.name === x.name)).map(x => x.name + ': removed'))
}
function listOf(provide) {
  let handler
  const server = { registerCapabilities() {}, setRequestHandler(name, fn) { if (name === 'tools/list') handler = fn } }
  provide({}, 0, new AbortController().signal)({ server }, { id: 'bench' })
  return handler()
}

test('ilson discovery benchmark', async t => {
  // --- Loopback engine with one synthetic stdio MCP server and one skill.
  const f = await engine(t)
  assert.equal(new URL(f.url).hostname, '127.0.0.1')
  assert.ok(process.env.ILSON_HOME.startsWith(tmpdir()))
  const c = await f.connect()
  const before = await c.rpc('tools/list', {})
  assert.equal(before.tools.length, 8)
  record({ group: 'static', scenario: 'tools_list', path: 'current' }, before)
  for (const tool of before.tools) record({ group: 'static', scenario: tool.name, path: 'current' }, tool)
  let baseline = null
  if (baselineRef || baselineDir) {
    const { source, list, inner } = baselineDir ? await baselineFromDir(baselineDir) : await baselineFromRef(baselineRef)
    // Compare the JSON clients receive. The inner script tools also declare result schemas.
    const schemas = ['inputSchema', 'outputSchema']
    const wire = tools => JSON.parse(payload(tools))
    const changed = changes(wire(list.tools), before.tools, ['description', ...schemas, 'annotations'])
    const scriptSchemaChanges = Array.isArray(inner) ? changes(wire(inner), wire(scriptTools), schemas) : null
    baseline = { source, changed, scriptSchemaChanges }
    record({ group: 'static', scenario: 'tools_list', path: 'baseline ' + source }, list)
    for (const tool of list.tools) record({ group: 'static', scenario: tool.name, path: 'baseline ' + source }, tool)
  }

  const skills = join(f.root, 'skills')
  mkdirSync(join(skills, 'example'), { recursive: true })
  const doc = '---\ndescription: Prepare invoices\n---\nDetailed instructions\n' + 'Check invoice amount and currency before approval.\n'.repeat(85)
  writeFileSync(join(skills, 'example', 'SKILL.md'), doc)
  const cwd = join(f.root, 'stdio')
  mkdirSync(cwd)
  const config = { mcp: [{ namespace: 'local', summary: 'Sample operations', command: process.execPath,
    args: [join(root, 'test/mcp-stdio.fixture.mjs'), 'synthetic-stdio', 'ok'], cwd, tools: ['read-text', 'structured'] }],
    skills: [{ namespace: 'skills', root: skills, skills: ['example'] }] }
  const { json, digest, count } = await prepare(config)
  assert.equal(count, 3)
  const path = join(f.root, 'reviewed.json')
  writeFileSync(path, json)
  await f.run(...registration(c.connection, 'bench', path, digest))
  const granted = await c.add('reader', ['--catalog', 'bench'])
  const plain = await c.add('plain', [])
  const afterList = await c.rpc('tools/list', {})
  const external = { names: afterList.tools.map(x => x.name), sameAfterRegistration: sha(before) === sha(afterList) }
  assert.ok(external.sameAfterRegistration)

  const events = () => readFileSync(join(cwd, 'events.txt'), 'utf8').trim().split('\n').filter(s => s !== 'exit')
  const starts = () => events().filter(s => s === 'start').length
  const executions = () => events().filter(s => s.startsWith('call ')).length
  async function script(agent, source) {
    const s0 = starts(), e0 = executions(), t0 = performance.now()
    const answer = await agent.call('pc_code', { script: source })
    return { answer, ms: Math.round(performance.now() - t0), starts: starts() - s0, executions: executions() - e0 }
  }

  // --- Single discovery answers in the loopback engine (one pc_code each).
  const target = 'mcp__local__read_text'
  const discovery = [
    ['expensive', 'api_overview', 'return await api()', v => !v.includes(target)],
    ['expensive', 'api_query', 'return await api({query:"Fixed text",namespace:"local"})', v => v.includes(target)],
    ['expensive', 'api_query_limit1', 'return await api({query:"Fixed text",namespace:"local",limit:1})', v => v.includes(target)],
    ['expensive', 'searchTools_limit1', 'return await searchTools("Fixed text",{namespace:"local",limit:1})', v => v[0]?.name === target],
    ['expensive', 'api_tool_detail', 'return await api("local.read_text")', v => v.includes(target)],
    ['expensive', 'searchTools_skill_limit1', 'return await searchTools("invoices",{namespace:"skills",limit:1})', v => v[0]?.name === 'mcp__skills__example'],
    ['cheap', 'listGroups', 'return await listGroups()', v => v.total === 2],
    ['cheap', 'findTools_limit1', 'return await findTools("Fixed text",{namespace:"local",limit:1})', v => v[0]?.name === target],
    ['cheap', 'findTools_skill_limit1', 'return await findTools("invoices",{namespace:"skills",limit:1})', v => v[0]?.name === 'mcp__skills__example'],
    ['cheap', 'findTools_namespace_list', 'return await findTools({namespace:"local"})', v => v.length === 2],
  ]
  for (const [path, scenario, source, check] of discovery) {
    const { answer, ms, starts: s, executions: e } = await script(granted, source)
    assert.ok(!answer.error, scenario + ': ' + JSON.stringify(answer.error))
    const correct = check(answer.value)
    assert.ok(correct, scenario)
    assert.equal(s + e, 0, scenario + ' started or called the server')
    assert.deepEqual(answer.calls, [])
    assert.doesNotMatch(payload(answer), /Detailed instructions/)
    record({ group: 'loopback discovery', scenario, path, roundTrips: 1, innerCalls: answer.calls.length,
      serverStarts: s, executions: e, correct, ms }, answer, source)
  }

  // --- Equal conditions: one lookup, then one call with the name read from that lookup's reply.
  // The call input is known in advance. "+detail" adds api(name) before the call.
  let op = 0
  const callWith = name => 'const r=await tools.' + name + '({op:"equal-' + (++op) + '",input:{label:"task"}});return r.error??r.value'
  // The first tool an api() reply declares, or the first name a list reply holds.
  const apiFirst = v => typeof v === 'string' ? /tools\.(mcp__[A-Za-z0-9_$]+)\(/.exec(v)?.[1] : undefined
  const listFirst = v => Array.isArray(v) ? v[0]?.name : undefined
  const lookups = [
    ['group known', 'api_query', 'return await api({query:"Fixed text",namespace:"local",limit:1})', apiFirst],
    ['group known', 'searchTools', 'return await searchTools("Fixed text",{namespace:"local",limit:1})', listFirst],
    ['group known', 'findTools', 'return await findTools("Fixed text",{namespace:"local",limit:1})', listFirst],
    ['group known', 'findTools+detail', 'return await findTools("Fixed text",{namespace:"local",limit:1})', listFirst, true],
    ['group unknown', 'api_query', 'return await api({query:"Fixed text",limit:1})', apiFirst],
    ['group unknown', 'searchTools', 'return await searchTools("Fixed text",{limit:1})', listFirst],
    ['group unknown', 'findTools', 'return await findTools("Fixed text",{limit:1})', listFirst],
    ['group unknown', 'findTools+detail', 'return await findTools("Fixed text",{limit:1})', listFirst, true],
    ['name known', 'direct', null, null],
  ]
  const equal = []
  for (const [condition, scenario, first, nameOf, detail] of lookups) {
    const steps = [], start = rows.length
    let name = target, s = 0, e = 0, ms = 0, inner = 0
    const step = async (label, source) => {
      const r = await script(granted, source)
      record({ group: 'loopback equal step', scenario: condition + ' ' + scenario + '#' + label, path: scenario, condition,
        roundTrips: 1, innerCalls: r.answer.calls.length, serverStarts: r.starts, executions: r.executions, ms: r.ms }, r.answer, source)
      s += r.starts; e += r.executions; ms += r.ms; inner += r.answer.calls.length
      steps.push(r.answer)
      return r.answer
    }
    if (first) {
      const found = await step('lookup', first)
      assert.ok(!found.error, scenario + ': ' + JSON.stringify(found.error))
      name = nameOf(found.value)
    }
    // Only a name that was really returned, and is the expected one, is called.
    const discovered = name === target
    if (discovered && detail) {
      const described = await step('detail', 'return await api(' + JSON.stringify(name) + ')')
      assert.ok(!described.error && described.value.includes(name), scenario + ' detail')
    }
    let correct = false
    if (discovered) {
      const called = await step('call', callWith(name))
      correct = called.value === 'value\ntask'
    }
    if (condition !== 'group unknown') {
      assert.ok(correct, condition + ' ' + scenario + ' found ' + name)
      assert.equal(e, 1, scenario + ' must execute the tool exactly once')
    }
    sum('loopback equal task', { scenario: condition + ' ' + scenario, path: scenario, condition, roundTrips: steps.length,
      innerCalls: inner, serverStarts: s, executions: e, correct, found: name ?? null, ms }, rows.slice(start))
    equal.push(rows.at(-1))
  }

  // --- Examples under different conditions, kept for comparison with earlier reports only.
  // fallback reads the whole overview first; these are not equal-condition comparisons.
  const call = (op, label) => 'const r=await tools.mcp__local__read_text({op:"' + op + '",input:{label:"' + label + '"}});return r.error??r.value'
  const flows = {
    fallback: ['return await api()', 'return await api({query:"Fixed text",namespace:"local"})', call('fallback', 'task')],
    lean: ['return await findTools("Fixed text",{namespace:"local",limit:1})', call('lean', 'task')],
    combined: ['const [h]=await findTools("Fixed text",{namespace:"local",limit:1});if(h?.name!=="mcp__local__read_text")return {error:"not found"};' +
      'const r=await tools[h.name]({op:"combined",input:{label:"task"}});return r.error??r.value'],
  }
  for (const [name, steps] of Object.entries(flows)) {
    let last, ms = 0, s = 0, e = 0, inner = 0
    const start = rows.length
    for (const [i, source] of steps.entries()) {
      const r = await script(granted, source)
      assert.ok(!r.answer.error, name + ': ' + JSON.stringify(r.answer.error))
      record({ group: 'loopback example step', scenario: name + '#' + (i + 1), path: name, roundTrips: 1,
        innerCalls: r.answer.calls.length, serverStarts: r.starts, executions: r.executions, ms: r.ms }, r.answer, source)
      last = r.answer; ms += r.ms; s += r.starts; e += r.executions; inner += r.answer.calls.length
    }
    const correct = last.value === 'value\ntask'
    assert.ok(correct, name)
    assert.equal(e, 1, name + ' must execute the tool exactly once')
    sum('loopback example task', { scenario: name, path: name, roundTrips: steps.length, innerCalls: inner,
      serverStarts: s, executions: e, correct, ms }, rows.slice(start))
  }

  // --- Permission separation: an agent without the catalog sees nothing of it.
  const bare = await script(plain, 'return [await listGroups(), await api()]')
  assert.deepEqual(bare.answer.value[0], { total: 0, groups: [] })
  assert.doesNotMatch(payload(bare.answer), /mcp__|Sample operations|invoices/)
  const refused = await script(plain, 'return await findTools("Fixed text",{namespace:"local"})')
  assert.equal(refused.answer.error?.code, 'script_error')
  const permission = { ungrantedGroups: bare.answer.value[0].total, ungrantedFindError: refused.answer.error.code,
    ungrantedStarts: bare.starts + refused.starts, ungrantedExecutions: bare.executions + refused.executions }
  assert.equal(permission.ungrantedStarts + permission.ungrantedExecutions, 0)

  // --- Synthetic catalogs: 500 tools in 2 or 20 groups, and 200 groups for listGroups.
  const entry = (namespace, name, description, summary = 'Library records.') => ({ namespace, name, description, summary,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    outputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } })
  const synthetic = []
  for (const parts of [2, 20]) {
    const entries = Array.from({ length: 500 }, (_, i) => entry('region' + Math.floor(i * parts / 500), 'find-' + i,
      i === 236 ? 'Measure quartz resonance.' : 'Library records.'))
    const built = buildCatalog(scriptTools, entries, 'Use relative paths.')
    const catalog = { tools: built.tools, namespaces: built.namespaces }
    const lean = { ...catalog, routes: built.routes }
    const namespace = 'region' + Math.floor(236 * parts / 500)
    const want = 'mcp__' + namespace + '__find_236'
    const q = 'quartz resonance'
    const cases = [
      ['expensive', 'api_overview', () => overview(built), v => !v.includes(want)],
      ['expensive', 'api_query_limit1', () => discover(catalog, 'api', [{ query: q, namespace, limit: 1 }]), v => v.includes(want)],
      ['expensive', 'searchTools_limit1', () => discover(catalog, 'searchTools', [q, { namespace, limit: 1 }]), v => v[0]?.name === want],
      ['expensive', 'searchTools_global_limit1', () => discover(catalog, 'searchTools', [q, { limit: 1 }]), v => v[0]?.name === want],
      ['cheap', 'findTools_limit1', () => lookup(lean, 'findTools', [q, { namespace, limit: 1 }]), v => v.length === 1 && v[0].name === want],
      ['cheap', 'findTools_global_limit1', () => lookup(lean, 'findTools', [q, { limit: 1 }]), v => v[0]?.name === want],
      ['cheap', 'listGroups', () => lookup(lean, 'listGroups', []), v => v.total === parts],
      ['cheap', 'listGroups_query', () => lookup(lean, 'listGroups', [{ query: q, limit: 1 }]), v => v.groups[0]?.name === namespace],
    ]
    for (const [path, scenario, fn, check] of cases) {
      const value = fn()
      const correct = check(value)
      assert.ok(correct, parts + ' ' + scenario)
      const matches = typeof value === 'string' ? (value.match(/tools\.mcp__region\d+__find_\d+\(/g) || []).length
        : Array.isArray(value) ? value.length : value.groups.length
      record({ group: 'synthetic 500/' + parts, scenario, path, roundTrips: 1, items: matches, correct, ms: median(fn) }, discoveryReply(value))
    }
    // One target per group, the shape of the discovery tests.
    const perGroup = Array.from({ length: 500 }, (_, i) => entry('region' + Math.floor(i * parts / 500),
      i % (500 / parts) === 0 ? 'export-invoice' : 'other-' + i, i % (500 / parts) === 0 ? 'Export invoice.' : 'Other records.'))
    const pg = buildCatalog(scriptTools, perGroup, '')
    const pgLean = { tools: pg.tools, namespaces: pg.namespaces, routes: pg.routes }
    let found = 0
    for (let g = 0; g < parts; g++) {
      const hit = lookup(pgLean, 'findTools', ['export invoice', { namespace: 'region' + g, limit: 1 }])
      if (hit.length === 1 && hit[0].name === 'mcp__region' + g + '__export_invoice') found++
    }
    synthetic.push({ parts, findToolsPerGroupTop1: found + '/' + parts })
    assert.equal(found, parts)
  }
  const wide = Array.from({ length: 200 }, (_, i) => entry('g' + String(i).padStart(3, '0'), 'tool', i === 123 ? 'Measure quartz resonance.' : 'Library records.',
    'Library records. ' + 'Long summary text. '.repeat(20)))
  const w = buildCatalog(scriptTools, wide, '')
  const wLean = { tools: w.tools, namespaces: w.namespaces, routes: w.routes }
  for (const [path, scenario, fn, check] of [
    ['expensive', 'api_overview', () => overview(w), v => v.includes('g123')],
    ['cheap', 'listGroups', () => lookup(wLean, 'listGroups', []), v => v.total === 200 && v.next === 20],
    ['cheap', 'listGroups_limit50', () => lookup(wLean, 'listGroups', [{ limit: 50 }]), v => v.groups.length === 50],
    ['cheap', 'listGroups_query', () => lookup(wLean, 'listGroups', ['quartz resonance']), v => v.groups[0]?.name === 'g123'],
    ['cheap', 'findTools_global_limit1', () => lookup(wLean, 'findTools', ['quartz resonance', { limit: 1 }]), v => v[0]?.name === 'mcp__g123__tool'],
  ]) {
    const value = fn()
    assert.ok(check(value), 'wide ' + scenario)
    record({ group: 'synthetic 200 groups', scenario, path, roundTrips: 1, correct: true, ms: median(fn) }, discoveryReply(value))
  }

  // --- Report.
  mkdirSync(report, { recursive: true })
  const meta = { date: new Date().toISOString(), node: process.version, runs, tokenizer: tokenizer?.name ?? null,
    note: 'Sizes of compact JSON only. request* = pc_code arguments without agent, response* = the reply. ' +
      'Synthetic loopback with inputs known in advance and no model choosing. Not model usage, cost or caching.',
    loopback: new URL(f.url).hostname, external, permission, synthetic, baseline }
  const template = ['group known findTools', 'group known searchTools', 'group known api_query', 'name known direct']
    .flatMap(scenario => ['first', 'reused'].map(session => ({
      scenario, client: '', model: '', session, success: null, round_trips: null,
      input_tokens: null, cached_input_tokens: null, output_tokens: null, total_tokens: null })))
  writeFileSync(join(report, 'report.json'), JSON.stringify({ meta, rows, modelUsage: usage }, null, 2))
  writeFileSync(join(report, 'usage-template.json'), JSON.stringify(template, null, 2))
  const columns = ['group', 'scenario', 'path', 'condition', 'requestBytes', 'requestTokens', 'responseBytes', 'responseChars', 'responseTokens',
    'roundTrips', 'innerCalls', 'serverStarts', 'executions', 'items', 'found', 'correct', 'ms']
  const cell = v => v === undefined || v === null ? '' : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v)
  writeFileSync(join(report, 'measurements.csv'), [columns.join(','), ...rows.map(r => columns.map(k => cell(r[k])).join(','))].join('\n') + '\n')
  if (usage.length) {
    const keys = ['scenario', 'client', 'model', 'session', 'success', 'round_trips', ...usageFields]
    writeFileSync(join(report, 'model-usage.csv'), [keys.join(','), ...usage.map(r => keys.map(k => cell(r[k])).join(','))].join('\n') + '\n')
  }
  t.diagnostic('report: ' + report)
  t.diagnostic(meta.note)
  t.diagnostic(JSON.stringify({ external, permission, synthetic, baseline }))
  const tokens = (n, unit) => n === null ? '' : n + ' ' + unit
  for (const r of rows.filter(r => !/step$/.test(r.group))) {
    t.diagnostic([r.group, r.scenario, r.path, 'response ' + r.responseBytes + ' B', tokens(r.responseTokens, 'tok'),
      r.requestBytes === null ? '' : 'request ' + r.requestBytes + ' B', tokens(r.requestTokens, 'tok'),
      r.roundTrips === undefined ? '' : r.roundTrips + ' trips', r.correct === false ? 'NOT FOUND (' + r.found + ')' : '',
      r.ms === undefined ? '' : r.ms + ' ms'].filter(Boolean).join(' | '))
  }
  assert.ok(equal.length === lookups.length)
})

if (opts.out && !isAbsolute(opts.out)) process.emitWarning('Relative --out resolved to ' + out)
