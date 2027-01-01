// Measure real MCP results, not requests, tokens, or model billing. Windows + Node 24+.
//   node scripts/answer-bench.mjs
//   node scripts/answer-bench.mjs --json
//   node scripts/answer-bench.mjs --compare before.json [--json]
// Only stdout is the report. No product settings, account or credentials are used.
// Fixtures, profile, launcher jobs and their output live under a fresh checkout-local
// temporary directory. The only server is the engine fixture's private loopback router.
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const { values: options } = parseArgs({ options: {
  json: { type: 'boolean' }, compare: { type: 'string' }, help: { type: 'boolean' },
} })
if (options.help) {
  console.log('node scripts/answer-bench.mjs [--json] [--compare <previous JSON>]')
  process.exit(0)
}
const root = resolve(import.meta.dirname, '..')
const format = 'ilson-answer-bench/3'
const fixture = 'local-manual-grant/1'
const J = JSON.stringify
const B = s => Buffer.byteLength(s, 'utf8')
const size = v => B(J(v))
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0
const sum = xs => xs.reduce((a, b) => a + b, 0)
const sortBytes = m => [...m].map(([field, bytes]) => ({ field, bytes }))
  .sort((a, b) => b.bytes - a.bytes || lexical(a.field, b.field))
const add = (m, k, n) => m.set(k, (m.get(k) ?? 0) + n)
const projectResult = r => ({ content: r.content, ...(Object.hasOwn(r, 'structuredContent') && { structuredContent: r.structuredContent }) })

// Walk JSON tokens with source positions. Unlike parse/stringify, this preserves
// incidental whitespace, literal escapes and their cost inside a text block.
function spans(s, visit) {
  let i = 0
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++ }
  function string() {
    const start = i++
    while (i < s.length) {
      const c = s[i++]
      if (c === '"') return s.slice(start, i)
      if (c === '\\') i++
    }
    throw Error('Unterminated JSON string')
  }
  function value(path, key, memberStart, parent) {
    ws()
    const start = i
    let simple
    if (s[i] === '{' || s[i] === '[') {
      const object = s[i++] === '{', end = object ? '}' : ']'
      let first = true
      for (;;) {
        const prefix = i
        ws()
        if (s[i] === end) { i++; break }
        if (!first) { assert.equal(s[i++], ','); ws() }
        first = false
        let childKey = '[]'
        if (object) { childKey = JSON.parse(string()); ws(); assert.equal(s[i++], ':') }
        value(object ? (path ? path + '.' : '') + childKey : path + '[]', childKey, prefix, path)
      }
    } else if (s[i] === '"') simple = JSON.parse(string())
    else {
      while (i < s.length && !/[\s,\]}]/.test(s[i])) i++
      simple = JSON.parse(s.slice(start, i))
    }
    visit({ path, key, parent, memberStart, start, end: i, simple })
  }
  value('', '', 0, null)
  ws()
  assert.equal(i, s.length)
}
function asJSON(s) {
  if (typeof s !== 'string' || !/^\s*[\[{]/.test(s)) return false
  try { JSON.parse(s); return true } catch { return false }
}
function normalizeJSON(s, project) {
  const edits = []
  spans(s, n => {
    let v = n.simple
    if (typeof v === 'number') {
      if (n.key === 'elapsedSeconds') v = 0.125
      else if (n.key === 'durationMs') v = 12
    } else if (typeof v === 'string' && v.includes(project)) v = v.replaceAll(project, 'C:\\bench\\project')
    if (v !== n.simple) edits.push([n.start, n.end, J(v)])
  })
  for (const [a, b, x] of edits.reverse()) s = s.slice(0, a) + x + s.slice(b)
  return s
}
function normalized(reply, project) {
  const r = structuredClone(reply)
  for (const block of r.content) {
    if (block.type === 'image') {
      // Keep the actual block, MIME type, key, quotes and other metadata.
      assert.equal(typeof block.data, 'string')
      block.data = ''
    } else if (block.type === 'text') {
      block.text = asJSON(block.text) ? normalizeJSON(block.text, project) : block.text.replaceAll(project, 'C:\\bench\\project')
    }
  }
  if (Object.hasOwn(r, 'structuredContent')) r.structuredContent = JSON.parse(normalizeJSON(J(r.structuredContent), project))
  return r
}
function fields(envelope) {
  const top = new Map(), inner = new Map(), wire = J(envelope)
  function inspect(s, prefix, depth) {
    // Once more escaped when the parsed field is itself inside content[].text.
    const width = raw => B(depth ? J(raw).slice(1, -1) : raw)
    spans(s, n => {
      if (!n.path) return
      const key = prefix + n.path
      const m = !prefix && n.parent === '' ? top : inner
      add(m, key, width(s.slice(n.memberStart, n.end)))
      if (!prefix && n.path === 'content[].text' && asJSON(n.simple)) inspect(n.simple, 'content[].text::', 1)
    })
  }
  inspect(wire, '', 0)
  top.set('(object framing)', B(wire) - sum([...top.values()]))
  return { top: sortBytes(top), inner: sortBytes(inner) }
}
// The text the agent consumes and the serialized MCP envelope are different
// measurements: JSON quoting a text block a second time is not more text in it.
// The server mirrors short errors for hosts that read structured content instead.
// Keep that fallback on the wire, but do not count the same error twice as model text.
function errorMirror(e) {
  return e.structuredContent?.error && e.content.some(b => b.type === 'text' &&
    asJSON(b.text) && isDeepStrictEqual(JSON.parse(b.text), e.structuredContent))
}
function agentBytes(e) {
  return sum(e.content.map(b => b.type === 'text' ? B(b.text) : 0)) +
    (Object.hasOwn(e, 'structuredContent') && !errorMirror(e) ? size(e.structuredContent) : 0)
}
function agentFields(e) {
  const top = new Map([['content', 0]]), inner = new Map()
  function inspect(s, prefix) {
    if (!asJSON(s)) return
    let direct = 0
    spans(s, n => {
      if (!n.path) return
      const bytes = B(s.slice(n.memberStart, n.end))
      add(inner, prefix + n.path, bytes)
      if (n.parent === '') direct += bytes
    })
    add(inner, prefix + '(framing)', B(s) - direct)
  }
  for (const b of e.content) if (b.type === 'text') {
    const bytes = B(b.text)
    add(top, 'content', bytes); add(inner, 'content[].text', bytes)
    inspect(b.text, 'content[].text::')
  }
  if (Object.hasOwn(e, 'structuredContent') && !errorMirror(e)) {
    const s = J(e.structuredContent)
    top.set('structuredContent', B(s)); inspect(s, 'structuredContent.')
  }
  return { top: sortBytes(top), inner: sortBytes(inner) }
}
const meanings = {
  total: 'Agent text bytes: UTF-8 of every content text block verbatim plus compact JSON of structuredContent when present. For a mirrored short error, count only its content text; keep the duplicate in envelopeBytes. No second JSON quoting, fabricated join delimiter or image pixels.',
  rest: 'Agent text bytes minus body; includes useful status and safety evidence, not just removable text.',
  envelopeBytes: 'Separate transport representation: UTF-8 of compact JSON {content,structuredContent?} with content-block metadata, outer string escapes and both representations. Only image data characters are removed. envelopeRest = envelopeBytes - body.',
  resultBytes: 'Complete normalized MCP result, including isError and any other outer fields; excludes JSON-RPC/HTTP.',
  textBytes: 'Alias of total. A version 1 report called this textBytes; its total was envelopeBytes.',
  body: 'Actual source/output text once per source position. Listings: returned names. Number labels, diff markers, duplicate error mirrors, receipts, versions and status are not source bytes. Remainder is not all waste.',
  fields: 'Agent-text attribution: content and any non-mirrored structuredContent partition total. Nested inclusive member spans include key, colon, value and preceding comma; [] groups array elements, :: parses JSON in text. Parents and descendants overlap; do not add levels.',
  envelopeFields: 'Same spans on the compact envelope. Top fields plus framing sum to envelopeBytes. Nested JSON in a text block includes its extra outer string escaping.',
  normalization: 'Only elapsedSeconds=0.125, durationMs=12 and the synthetic project path=C:\\bench\\project. Opaque IDs keep their actual wire widths. No date, path, credentials, file contents or image payloads in report.',
  toolsList: 'Full compact JSON tools/list result for this synthetic manual grant. Per-tool field costs include their field names, punctuation and escaped values; absent outputSchema=0. descriptionText is the unquoted UTF-8 description.',
  savings: 'Each candidate gives agent bytes saved and (separately) envelope bytes saved from the same normalized reply. Alternatives are not cumulative. Wire-only reductions are not agent-text savings. Re-encodings require a matching reader; never silently drop evidence or client fallback.',
}
// A malformed or incompatible baseline must fail before starting a fixture.
let baseline
if (options.compare !== undefined) {
  assert.ok(options.compare, '--compare needs a previous JSON filename')
  baseline = JSON.parse(readFileSync(resolve(options.compare), 'utf8').replace(/^\uFEFF/, ''))
  assert.ok(baseline.format === format && baseline.fixture === fixture && Array.isArray(baseline.rows) &&
    Array.isArray(baseline.toolsList?.tools), 'Incompatible --compare report (format or fixture)')
}
function listStats(list) {
  const tools = list.tools.map(tool => {
    const top = fields(tool).top
    const cost = k => top.find(x => x.field === k)?.bytes ?? 0
    const total = size(tool), description = cost('description'), inputSchema = cost('inputSchema'), outputSchema = cost('outputSchema')
    return { name: tool.name, total, description, descriptionText: B(tool.description ?? ''), inputSchema, outputSchema,
      other: total - description - inputSchema - outputSchema }
  }).sort((a, b) => b.total - a.total || lexical(a.name, b.name))
  const total = size(list)
  return { total, other: total - sum(tools.map(t => t.total)), tools, fields: fields(list) }
}
function semantic(reply) {
  const text = reply.content.find(b => b.type === 'text')?.text
  return asJSON(text) ? JSON.parse(text) : reply.structuredContent
}
function strings(xs) { return sum(xs.map(s => B(s))) }
// Decode the public union without losing file identity, page order or context.
const flatHits = matches => matches.flatMap(row => Array.isArray(row.hits)
  ? row.hits.map(hit => ({ path: row.path, ...hit })) : [row])
function grepBody(value) {
  // Overlapping context lines count once by actual file and line, not by spelling.
  const lines = new Map()
  for (const h of flatHits(value.matches)) {
    const before = h.before ?? [], after = h.after ?? []
    ;[...before, h.text, ...after].forEach((s, i) => {
      const key = h.path + '\0' + (h.line - before.length + i)
      if (!lines.has(key) || B(lines.get(key)) < B(s)) lines.set(key, s)
    })
  }
  return strings([...lines.values()])
}
function outputBody(v) {
  const head = B(v.output ?? ''), tail = B(v.tail ?? '')
  if (!tail) return head
  // Measurements of direct exec/job start at byte 0 with no dropped ranges.
  return head + tail - Math.max(0, Math.min(head, v.tailEnd) - Math.max(0, v.tailStart))
}
function estimate(id, envelope, decoded) {
  const candidates = []
  const save = (proposal, trial) => {
    const bytes = agentBytes(envelope) - agentBytes(trial)
    const envelopeBytes = size(envelope) - size(trial)
    if (bytes > 0 || (bytes === 0 && envelopeBytes > 0)) candidates.push({ proposal, bytes, envelopeBytes })
  }
  function sim(proposal, transform) {
    const e = structuredClone(envelope)
    for (const b of e.content) if (b.type === 'text' && asJSON(b.text)) {
      const old = JSON.parse(b.text), next = transform(old)
      if (J(old) !== J(next)) b.text = J(next)
    }
    if (Object.hasOwn(e, 'structuredContent')) e.structuredContent = transform(e.structuredContent)
    save(proposal, e)
  }
  // Never fill an absent field with null. Keep heterogeneous rows unchanged.
  function columns(rows) {
    if (!Array.isArray(rows) || rows.length < 2) return rows
    const cols = Object.keys(rows[0])
    if (!rows.every(r => Object.keys(r).length === cols.length && cols.every(k => Object.hasOwn(r, k)))) return rows
    return { columns: cols, rows: rows.map(r => cols.map(k => r[k])) }
  }
  for (const key of ['matches', 'jobs', 'edits', 'review', 'entries', 'calls']) {
    if (Array.isArray(decoded[key]) && decoded[key].length >= 2) {
      sim(key + ': lossless columns + ordered rows', v => ({ ...v, [key]: columns(v[key]) }))
    }
  }
  if (decoded.matches?.some(m => Array.isArray(m.hits))) {
    sim('hits within each path: lossless columns + ordered rows', v => ({ ...v, matches: v.matches.map(m =>
      Array.isArray(m.hits) ? { ...m, hits: columns(m.hits) } : m) }))
  }
  // Split raw text into its own MCP text block; do not change the text, paging
  // facts or loss indicators. A client would have to understand the reference.
  const payloadKey = typeof decoded.output === 'string' ? 'output' : typeof decoded.text === 'string' ? 'text' : undefined
  if (payloadKey && envelope.content.length === 1 && !Object.hasOwn(envelope, 'structuredContent')) {
    const e = structuredClone(envelope), meta = { ...decoded }, plain = meta[payloadKey]
    delete meta[payloadKey]
    meta[payloadKey + 'Block'] = 1
    e.content[0].text = J(meta)
    e.content.push({ type: 'text', text: plain })
    save('separate unaltered ' + payloadKey + ' text block; keep indexed metadata', e)
  }
  // Preserve which counts were reported. A singleton denotes (total, absent, 0),
  // a pair (total, total, 0) and a triple carries all three counts explicitly.
  const rewrite = (v, visit) => {
    if (Array.isArray(v)) return v.map(x => rewrite(x, visit))
    if (!v || typeof v !== 'object') return v
    return visit(Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewrite(x, visit)])))
  }
  if (id.startsWith('exec/') || id.startsWith('job/')) {
    sim('lossless total/kept/dropped count tuple (unavailable stays absent)', v => rewrite(v, x => {
      const { totalBytes, keptBytes, droppedBytes, ...rest } = x
      if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(droppedBytes)) return x
      if (!Object.hasOwn(x, 'keptBytes') && droppedBytes === 0) return { ...rest, byteCounts: [totalBytes] }
      if (!Number.isSafeInteger(keptBytes)) return x
      return { ...rest, byteCounts: totalBytes === keptBytes && droppedBytes === 0 ? [totalBytes, 0] : [totalBytes, keptBytes, droppedBytes] }
    }))
  }
  const freq = new Map()
  rewrite(decoded, x => {
    if (typeof x.version === 'string') add(freq, x.version, 1)
    return x
  })
  const versions = [...freq].filter(([, count]) => count > 1).map(([v]) => v)
  if (versions.length) sim('store repeated versions once; preserve per-file reference and state', v => ({
    ...rewrite(v, x => versions.includes(x.version) ? { ...x, version: versions.indexOf(x.version) } : x), versions,
  }))
  if (decoded.version && typeof decoded.nextCursor === 'string' && decoded.nextCursor.startsWith(decoded.version + ':')) {
    sim('version-prefixed cursor: reconstruct from suffix + existing version', ({ nextCursor, ...v }) =>
      ({ ...v, nextCursorSuffix: nextCursor.slice(v.version.length + 1) }))
  }
  if (errorMirror(envelope)) {
    const { structuredContent, ...one } = envelope
    save('wire only: short-error mirror; retain fallback unless both forms can be reconstructed', one)
  }
  return candidates.sort((a, b) => b.bytes - a.bytes || lexical(a.proposal, b.proposal))
}
async function measure(scratch) {
  // Set all profiles before importing anything from the checkout. No startup
  // settings, live grants, catalog servers or real credentials are required.
  for (const k of Object.keys(process.env)) if (/^(?:ILSON_|MADANG_)/i.test(k)) delete process.env[k]
  const home = join(scratch, 'profile')
  const temp = join(scratch, 'tmp')
  Object.assign(process.env, {
    TMP: temp, TEMP: temp, TMPDIR: temp, HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'),
    ILSON_HOME: join(home, 'ilson'), DOTNET_CLI_HOME: join(home, 'dotnet'),
    DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
    NODE_DISABLE_COMPILE_CACHE: '1', NO_PROXY: '127.0.0.1,localhost,::1', NODE_USE_ENV_PROXY: '0',
  })
  for (const p of [temp, process.env.LOCALAPPDATA, join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup')])
    mkdirSync(p, { recursive: true })
  assert.equal(resolve(tmpdir()), resolve(temp))
  // An installation may not grant a project inside its own program tree. A
  // disposable, unmodified runtime and a sibling data tree satisfy the same
  // rule as the normal test fixture without writing outside this checkout.
  // Dependencies resolve up to this checkout's already installed node_modules.
  const runtime = join(scratch, 'runtime')
  for (const name of ['src', 'bin/launcher.exe', 'test/fixture.ts', 'test/engine/fixture.ts']) {
    cpSync(join(root, name), join(runtime, name), { recursive: true })
  }
  const { engine } = await import(pathToFileURL(join(runtime, 'test/engine/fixture.ts')).href)
  const cleanups = []
  try {
    // Don't use the engine client's call/ok helper: it decodes only content[0]
    // and discards the structured error mirror and the other content blocks.
    const f = await engine({ after: fn => cleanups.push(fn) })
    assert.equal(new URL(f.url).hostname, '127.0.0.1')
    assert.ok(resolve(f.home).startsWith(resolve(temp) + '\\'))
    const c = await f.connect()
    const main = (await c.add('meter')).agent
    const reader = (await c.add('reader', [])).agent
    const rows = []
    const number = i => String(i + 1).padStart(3, '0')
    const tiny = '첫 줄 "ok"\nsecond\\line\n'
    const longLines = Array.from({ length: 320 }, (_, i) => 'row ' + number(i) + ' | data-0123456789 가나다\n')
    const hits = Array.from({ length: 120 }, (_, i) =>
      'row ' + number(i) + ' ' + (i % 2 === 0 ? 'needle' : 'quiet') + (i === 39 || i === 41 ? ' UNIQUE' : ''))
    const small = 'small.txt', long = 'long.txt', search = 'findings.txt'
    const book = { [small]: tiny, [long]: longLines.join(''), [search]: hits.join('\n') + '\n' }
    for (const [file, data] of Object.entries(book)) writeFileSync(join(f.project, file), data)
    // Isolated SVG, no document links; image bytes themselves aren't measured.
    writeFileSync(join(f.project, 'sample.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><rect width="16" height="8" fill="#369"/></svg>')
    const list = await c.rpc('tools/list', {})
    const toolsList = listStats(list)
    const protect = ['status / exit code / interrupted / isError and the exact error code',
      'job/op identity and retry/recovery boundaries; unknown != successfully completed',
      'cursor/stopReason/more, partial lines, skipped/truncated output and retained byte ranges',
      'versions used for compare-and-write, input/output evidence states and build warnings',
      'error fallback for clients that consume only text or only structuredContent']
    async function sample(name, tool, args, check, body = () => 0, agent = main, errorCode) {
      const raw = await c.rpc('tools/call', { name: tool, arguments: { agent, ...args }, _meta: { 'openai/session': 'answer-benchmark' } })
      const v = semantic(raw)
      assert.ok(v && typeof v === 'object', name + ': no semantic reply')
      assert.equal(v.error?.code, errorCode, name + ': unexpected tool outcome: ' + (v.error?.message ?? 'success'))
      assert.equal(Boolean(raw.isError), Boolean(errorCode), name + ': isError differs from outcome')
      check(v, raw)
      const r = normalized(raw, f.project), e = projectResult(r), n = semantic(r)
      const total = agentBytes(e), envelopeBytes = size(e), b = body(v)
      assert.ok(Number.isSafeInteger(b) && b >= 0 && b <= total, name + ': invalid body attribution')
      const fs = agentFields(e), envelopeFields = fields(e)
      assert.equal(sum(fs.top.map(x => x.bytes)), total)
      assert.equal(sum(envelopeFields.top.map(x => x.bytes)), envelopeBytes)
      rows.push({ name, tool, total, body: b, rest: total - b, envelopeBytes, envelopeRest: envelopeBytes - b,
        resultBytes: size(r), textBytes: total, fields: fs, envelopeFields, candidates: estimate(name, e, n) })
      return v
    }
    await sample('read/small', 'pc_read', { path: small }, v => assert.equal(v.text, tiny), v => B(v.text))
    const pageStart = 140, pageSize = 40, pageText = longLines.slice(pageStart, pageStart + pageSize).join('')
    await sample('read/long-page', 'pc_read', { path: long, offset: pageStart + 1, limit: pageSize }, v => {
      assert.equal(v.text, pageText); assert.ok(v.nextCursor)
    }, v => B(v.text))
    await sample('read/numbered', 'pc_read', { path: small, lineNumbers: true }, v =>
      assert.equal(v.text, '1: 첫 줄 "ok"\n2: second\\line\n'), () => B(tiny))
    await sample('read/directory', 'pc_read', { path: '.' }, v => {
      assert.equal(v.nextCursor, null)
      assert.deepEqual(v.entries.map(e => e.name).sort(), [search, long, 'sample.svg', small, 'stall.txt', 'test.txt'].sort())
    }, v => strings(v.entries.map(e => e.name)))
    const hit = async (id, pattern, expected, extra = {}) => sample(id, 'pc_grep', { path: search, pattern, ...extra },
      v => {
        const matches = flatHits(v.matches)
        assert.deepEqual(matches.map(x => [x.path, x.line, x.text]), expected.map(i => [search, i + 1, hits[i]]))
        if (extra.limit) assert.ok(v.nextCursor)
        if (extra.context) for (const m of matches) {
          assert.deepEqual(m.before, hits.slice(m.line - 1 - extra.context, m.line - 1))
          assert.deepEqual(m.after, hits.slice(m.line, m.line + extra.context))
        }
      }, grepBody)
    await hit('grep/few', 'UNIQUE', [39, 41])
    await hit('grep/many', 'needle', Array.from({ length: 48 }, (_, i) => i * 2), { limit: 48 })
    await hit('grep/context', 'UNIQUE', [39, 41], { context: 2 })
    await sample('glob/text', 'pc_glob', { pattern: '*.txt' }, v => {
      assert.deepEqual([...v.files].sort(), [small, long, search, 'test.txt', 'stall.txt'].sort())
      assert.equal(v.nextCursor, null)
    }, v => strings(v.files))

    const createdText = 'old name\nunchanged\n', editedText = 'new name\nunchanged\n'
    const modified = 'new.txt'
    const created = await sample('write/create', 'pc_write', { op: 'create-file', path: modified, mode: 'create', content: createdText },
      v => { assert.ok(v.version); assert.equal(readFileSync(join(f.project, modified), 'utf8'), createdText) })
    const edit = { op: 'rename-text', path: modified, base: created.version, edits: [{ old: 'old name', new: 'new name' }] }
    await sample('edit/check', 'pc_edit', { ...edit, check: true }, v => {
      assert.equal(v.checked, true); assert.equal(readFileSync(join(f.project, modified), 'utf8'), createdText)
    })
    await sample('edit/apply', 'pc_edit', edit, v => {
      assert.notEqual(v.version, created.version)
      assert.equal(readFileSync(join(f.project, modified), 'utf8'), editedText)
      assert.match(v.diff, /^-old name\r?$/m); assert.match(v.diff, /^\+new name\r?$/m)
    }, v => strings(v.diff.split('\n').filter(l => /^[+-]/.test(l)).map(l => l.slice(1))))

    const cmd = (op, js, extra = {}) => ({ op, program: process.execPath, args: ['-e', js], ...extra })
    const exited = (v, code) => { assert.equal(v.status, 'exited'); assert.equal(v.code, code); assert.equal(v.more, false) }
    const exec = (name, args, code, output, check = () => {}) => sample(name, 'pc_exec', args, v => {
      exited(v, code); assert.equal(v.output, output); check(v)
    }, outputBody)
    const short = await exec('exec/short', cmd('short', 'process.stdout.write("ok\\n")'), 0, 'ok\n')
    await exec('exec/empty', cmd('empty', ''), 0, '')
    await exec('exec/failure', cmd('failure', 'process.stderr.write("failed\\n");process.exitCode=7'), 7, 'failed\n')
    const chunk = 'line/"가"\\end\n', repeat = 700
    await exec('exec/long', cmd('long', 'process.stdout.write(' + J(chunk) + '.repeat(' + repeat + '))'), 0, chunk.repeat(repeat))
    // A file gate, not a race against a short timeout: no job can exit before
    // we have measured its acknowledgement. The release stays in the fixture.
    const queued = await sample('exec/wait0', 'pc_exec', cmd('queued',
      'const t=setInterval(()=>{if(require("node:fs").existsSync("release.flag"))clearInterval(t)},25)', { waitSeconds: 0 }),
      v => { assert.ok(v.job); assert.equal(v.status, 'running') }, outputBody)
    writeFileSync(join(f.project, 'release.flag'), '')
    const completed = await c.rpc('tools/call', { name: 'pc_job', arguments: { agent: main, job: queued.job, waitSeconds: 30 } })
    exited(semantic(completed), 0)
    await exec('exec/track-produces', cmd('build', 'require("node:fs").copyFileSync("small.txt","built.txt")',
      { track: [small], produces: ['built.txt'] }), 0, '', v => {
        assert.equal(v.inputs.state, 'match'); assert.equal(v.outputs.state, 'match')
        assert.equal(readFileSync(join(f.project, 'built.txt'), 'utf8'), tiny)
      })
    await sample('job/finished', 'pc_job', { job: short.job },
      v => { exited(v, 0); assert.equal(v.output, 'ok\n') }, outputBody)
    await sample('job/list', 'pc_job', {}, v => {
      assert.deepEqual(v.jobs.map(j => j.op).sort(), ['build', 'empty', 'failure', 'long', 'queued', 'short'])
      assert.ok(v.jobs.every(j => j.status === 'exited'))
    })
    await sample('job/review', 'pc_job', { review: true }, v => {
      assert.ok(v.review.some(j => j.op === 'build' && j.inputs?.state === 'match' && j.outputs?.state === 'match'))
      assert.ok(v.review.some(j => j.op === 'rename-text' && j.current === 'match'))
    })
    await sample('job/edits', 'pc_job', { edits: true }, v =>
      assert.deepEqual(v.edits.map(j => j.op).sort(), ['create-file', 'rename-text']))
    await sample('view/no-image-data', 'pc_view', { path: 'sample.svg' }, (v, raw) => {
      assert.equal(v.width, 16); assert.equal(v.height, 8)
      assert.ok(raw.content.some(b => b.type === 'image' && typeof b.data === 'string' && b.data.length > 0))
    })
    const code = (id, source, expected, count) => sample(id, 'pc_code', { script: source }, v => {
      assert.deepEqual(v.value, expected)
      assert.deepEqual(v.calls.map(c => [c.tool, c.code, c.count ?? 1]), [['pc_read', 'ok', count]])
    }, v => strings(Array.isArray(v.value) ? v.value : [v.value]))
    const get = name => '(await tools.pc_read({path:' + J(name) + ',limit:1})).text'
    await code('code/one', 'return ' + get(small), tiny.split('\n')[0] + '\n', 1)
    const multi = 'return [' + [small, long, search].map(get).join(',') + ']'
    const want = [tiny.split('\n')[0] + '\n', longLines[0], hits[0] + '\n']
    await code('code/multiple', multi, want, 3)
    await code('code/multiple-compact', '// @options: {"compact_reads":true}\n' + multi, want, 3)
    const error = (id, tool, args, expected, agent = main) => sample(id, tool, args,
      v => assert.ok(v.error.message), () => 0, agent, expected)
    await error('error/changed', 'pc_read', { path: modified, version: created.version }, 'changed')
    await error('error/not_found', 'pc_read', { path: 'absent.txt' }, 'not_found')
    // The read-only agent is synthetic; this query neither edits nor starts a command.
    await error('error/denied', 'pc_job', { edits: true }, 'denied', reader)
    const all = new Set(list.tools.map(t => t.name))
    assert.ok(rows.every(r => all.has(r.tool)), 'Call not in actual tools/list')
    return { format, fixture, unit: 'UTF-8 bytes', meanings, toolsList, rows, protect }
  } finally {
    for (const tidy of cleanups.reverse()) await tidy()
  }
}
function changes(old, now, key, metrics) {
  const map = xs => new Map(xs.map(r => [r[key], r]))
  const a = map(old), b = map(now)
  const names = [...new Set([...b.keys(), ...a.keys()])]
  return names.map(name => {
    const before = a.get(name), after = b.get(name)
    const line = { name, state: !before ? 'added' : !after ? 'removed' : 'present' }
    for (const m of metrics) {
      const x = before?.[m] ?? null, y = after?.[m] ?? null
      for (const z of [x, y]) assert.ok(z === null || Number.isSafeInteger(z), 'Invalid baseline metric: ' + name + '/' + m)
      line[m] = { before: x, after: y, delta: (y ?? 0) - (x ?? 0) }
    }
    return line
  })
}
function compare(prev, now) {
  const row = changes(prev.rows, now.rows, 'name', ['total', 'body', 'rest', 'envelopeBytes', 'envelopeRest', 'resultBytes', 'textBytes'])
  const byName = xs => new Map(xs.map(r => [r.name, r]))
  const a = byName(prev.rows), b = byName(now.rows)
  for (const r of row) {
    const left = a.get(r.name), right = b.get(r.name)
    for (const part of ['fields', 'envelopeFields']) {
      if (part === 'fields' && left && !left.fields) { r.fields = null; continue }
      r[part] = {}
      for (const k of ['top', 'inner']) {
        r[part][k] = changes(left?.[part]?.[k] ?? [], right?.[part]?.[k] ?? [], 'field', ['bytes'])
          .filter(v => v.bytes.delta || v.state !== 'present').sort((x, y) => Math.abs(y.bytes.delta) - Math.abs(x.bytes.delta) || lexical(x.name, y.name))
      }
    }
  }
  return { rows: row, tools: changes(prev.toolsList.tools, now.toolsList.tools, 'name',
    ['total', 'description', 'inputSchema', 'outputSchema', 'other']),
    toolsList: { before: prev.toolsList.total, after: now.toolsList.total, delta: now.toolsList.total - prev.toolsList.total } }
}
function human(report) {
  const out = [], write = s => out.push(s)
  const table = (cols, xs) => {
    write(cols.join(' | ')); write(cols.map(() => '---').join(' | '))
    for (const row of xs) write(row.join(' | '))
    write('')
  }
  write('Answer sizes (UTF-8 B; not tokens). total = model text (short errors counted once); rest = total - body.')
  write('The separate MCP envelope retains block metadata and JSON quoting, but excludes image data.\n')
  table(['call', 'total', 'body', 'rest', 'MCP envelope', 'envelope rest'], report.rows.map(r =>
    [r.name, r.total, r.body, r.rest, r.envelopeBytes, r.envelopeRest]))
  write('tools/list: ' + report.toolsList.total + ' B; list framing/other = ' + report.toolsList.other + ' B')
  table(['tool', 'total', 'description', 'inputSchema', 'outputSchema (0=absent)', 'other'],
    report.toolsList.tools.map(t => [t.name, t.total, t.description, t.inputSchema, t.outputSchema, t.other]))
  const ranked = report.rows.filter(r => r.candidates.length).sort((a, b) => b.rest - a.rest || lexical(a.name, b.name))
  write('Opportunities by remainder; estimates are independent, not guaranteed savings.')
  table(['call', 'rest', 'agent B saved', 'envelope B saved', 'trial'], ranked.flatMap(r =>
    r.candidates.map(c => [r.name, r.rest, c.bytes, c.envelopeBytes, c.proposal])))
  write('Keep:'); report.protect.forEach(x => write('* ' + x))
  write('\nMeasurement definitions:'); for (const [k, v] of Object.entries(report.meanings)) write(k + ': ' + v)
  write('\nField sizes in descending order (inclusive; exact top partition):')
  const members = xs => xs.map(x => x.field + '=' + x.bytes).join('; ')
  for (const r of report.rows) {
    write(r.name + ' (agent ' + r.total + ', envelope ' + r.envelopeBytes + ', full result ' + r.resultBytes + ')')
    write('  agent top: ' + members(r.fields.top)); write('  agent inner: ' + members(r.fields.inner))
    write('  envelope top: ' + members(r.envelopeFields.top)); write('  envelope inner: ' + members(r.envelopeFields.inner))
  }
  write('tools/list')
  write('  top: ' + members(report.toolsList.fields.top)); write('  inner: ' + members(report.toolsList.fields.inner))
  return out.join('\n')
}
function humanDiff(d) {
  const sign = n => n > 0 ? '+' + n : String(n)
  const F = x => x ?? '-'
  const line = (r, keys) => [r.name, r.state, F(r.total.before), F(r.total.after), ...keys.map(k => sign(r[k].delta))].join(' | ')
  const out = ['Before -> after (UTF-8 B; short errors counted once on both sides; negative = smaller).',
    'call | state | agent before | agent after | envelope before | envelope after | Δtotal | Δbody | Δrest | Δenvelope',
    ...d.rows.map(r => [r.name, r.state, F(r.total.before), F(r.total.after), F(r.envelopeBytes.before), F(r.envelopeBytes.after),
      ...['total', 'body', 'rest', 'envelopeBytes'].map(k => sign(r[k].delta))].join(' | ')),
    '\ntools/list ' + d.toolsList.before + ' -> ' + d.toolsList.after + ' (' + sign(d.toolsList.delta) + ' B)',
    'tool | state | before | after | Δtotal | Δdescription | ΔinputSchema | ΔoutputSchema | Δother',
    ...d.tools.map(r => line(r, ['total', 'description', 'inputSchema', 'outputSchema', 'other']))]
  if (d.rows.some(r => r.fields === null)) out.push('V1 baseline: agent totals comparable; per-field agent text sizes were not recorded.')
  let changed = false
  for (const r of d.rows) for (const part of ['fields', 'envelopeFields']) {
    const group = r[part]
    if (!group || !group.top.length && !group.inner.length) continue
    changed = true; out.push(r.name + ' ' + part + ':')
    for (const k of ['top', 'inner']) if (group[k].length) out.push('  ' + k + ': ' +
      group[k].map(f => f.name + '=' + sign(f.bytes.delta)).join('; '))
  }
  if (!changed) out.push('No comparable call fields changed.')
  return out.join('\n')
}

assert.equal(process.platform, 'win32', 'The real Ilson launcher requires Windows')
assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Node 24 or later required')
const scratch = mkdtempSync(join(root, '.answer-bench-'))
let report
try {
  report = await measure(scratch)
} finally {
  // Fresh unique directory only, after the fixture's workers/server have closed.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
}
const comparison = baseline && compare(baseline, report)
if (options.json) console.log(J(comparison ? { ...report, comparison } : report, null, 2))
else console.log(comparison ? humanDiff(comparison) : human(report))
