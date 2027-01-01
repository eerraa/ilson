import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { catalogLibrary } from '../src/catalog-library.ts'
import { runSetup, type SetupDeps } from '../src/setup.ts'

// Synthetic sources only. Each test gets a fresh profile and ilson home.
// The only server started is the repository's stdio fixture.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ilson-setup-'))
  const env = { USERPROFILE: process.env.USERPROFILE, ILSON_HOME: process.env.ILSON_HOME }
  process.env.USERPROFILE = dir
  process.env.ILSON_HOME = join(dir, '.ilson')
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.equal(homedir(), dir)
  const real = catalogLibrary()
  const reviews: { step: string, input: any }[] = []
  const library: SetupDeps['library'] = {
    review: (step, input) => { reviews.push({ step, input: structuredClone(input) }); return real.review(step, input) },
    handle: real.handle,
  }
  const imports: { step: string, input?: unknown }[] = []
  let answers: Record<string, unknown> = {}
  const deps: Partial<SetupDeps> = {
    library,
    ownerImports: (step, input) => {
      imports.push({ step, input })
      if (!(step in answers)) throw new Error('unexpected import ' + step)
      return answers[step]
    },
    oauthSaved: () => false,
  }
  const run = async (...argv: string[]) => {
    const { code, text } = await runSetup(argv, deps)
    return { code, value: JSON.parse(text), text }
  }
  return { dir, run, reviews, imports, deps, answer: (value: Record<string, unknown>) => { answers = value } }
}

function libraryItems(dir: string) {
  const root = join(dir, '.ilson', 'library')
  return existsSync(root) ? readdirSync(root) : []
}

const ref = (n: number) => String(n).repeat(64)
const mcpItem = (n: number, extra: object = {}) => ({
  profile: n === 1 ? 'Claude Code' : 'Codex', id: 'srv' + n, ref: ref(n), label: 'srv' + n,
  namespace: 'srv' + n, transport: 'stdio', target: 'C:\\tools\\srv.exe', ...extra,
})

test('help, usage errors and the CLI entry point', async t => {
  const { run } = fixture(t)
  const help = await runSetup(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.text, /--execute starts that one server/)
  assert.match(help.text, /Codex,\s+Claude Code, Antigravity and Pi configuration files/)
  assert.doesNotMatch(help.text, /Panel/)
  assert.equal((await runSetup([])).code, 2)
  const bad = await run('mcp', 'discover', '--bogus')
  assert.equal(bad.code, 2)
  assert.equal(bad.value.status, 'usage')
  assert.equal((await run('mcp', 'discover', '--ref', ref(1), '--command', 'x')).code, 2)
  assert.equal((await run('sources', 'extra')).code, 2)
  const text = execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/setup.ts'), '--help'], {
    encoding: 'utf8', env: { ...process.env, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false' },
  })
  assert.match(text, /node src\/setup.ts sources/)
})

test('sources lists MCP profiles and servers by exact profile without starting anything', async t => {
  const { run, imports, reviews, answer } = fixture(t)
  const skills = [{ id: 'claude', label: 'Claude Code', root: 'C:\\skills', count: 1 },
    { id: 'cursor', label: 'Cursor', root: 'C:\\cursor', count: 2 }]
  const profiles = [{ profile: 'Claude Code', count: 1, available: 1 }, { profile: 'Codex', count: 1, available: 1 },
    { profile: 'Pi', count: 0, available: 0 }]
  answer({
    skills: { items: skills },
    mcp: { profiles, items: [mcpItem(1), mcpItem(2)], issues: ['Codex', 'Claude Code: unreadable entry'] },
  })
  const all = await run('sources')
  assert.equal(all.code, 0)
  assert.deepEqual(all.value.profiles, profiles)
  assert.equal(all.value.mcp.length, 2)
  assert.deepEqual(all.value.issues, ['Codex', 'Claude Code: unreadable entry'])
  const one = await run('sources', '--profile', 'Claude Code')
  assert.equal(one.code, 0)
  assert.deepEqual(one.value.skills, skills)
  assert.deepEqual(one.value.profiles, [profiles[0]])
  assert.deepEqual(one.value.mcp.map((i: any) => i.ref), [ref(1)])
  assert.deepEqual(one.value.issues, ['Claude Code: unreadable entry'])
  // A configuration file with no servers is still a detected profile.
  const empty = await run('sources', '--profile', 'Pi')
  assert.deepEqual([empty.value.profiles, empty.value.mcp, 'issues' in empty.value], [[profiles[2]], [], false])
  const absent = await run('sources', '--profile', 'Antigravity')
  assert.deepEqual([absent.value.profiles, absent.value.mcp, absent.value.skills], [[], [], skills])
  for (const name of ['MCP Panel · Codex', 'claude code', 'Cursor', 'Antigravity (legacy)', '']) {
    const refused = await run('sources', '--profile', name)
    assert.equal(refused.code, 2, name)
    assert.equal(refused.value.status, 'usage')
  }
  assert.deepEqual(imports.filter(i => i.step === 'mcp').map(i => i.input), [{}, {}, {}, {}])
  assert.deepEqual(imports.map(i => i.step), ['skills', 'mcp', 'skills', 'mcp', 'skills', 'mcp', 'skills', 'mcp'])
  assert.equal(reviews.length, 0)
  // The importer must report profiles, items and issues. Unknown profiles fail closed.
  answer({ skills: { items: skills }, mcp: { items: [mcpItem(1)], issues: [] } })
  assert.equal((await run('sources')).value.status, 'invalid')
  answer({ skills: { items: skills }, mcp: { profiles: [{ profile: 'MCP Panel · Codex', count: 1, available: 1 }], items: [], issues: [] } })
  assert.equal((await run('sources')).value.status, 'invalid')
})

test('skills list, review and digest-pinned install into the shared library, including linked folders', async t => {
  const { dir, run, reviews, answer } = fixture(t)
  const root = join(dir, 'skills'), other = join(dir, 'elsewhere')
  for (const path of [join(root, 'plain'), other]) {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'SKILL.md'), '# ' + path.length)
  }
  symlinkSync(other, join(root, 'linked'), 'junction')
  answer({ skills: { items: [{ id: 'shared', label: 'Codex · .agents', root, count: 2 }] } })
  const args = ['--source', 'shared', '--namespace', 'agents']
  const list = await run('skills', 'list', ...args)
  assert.equal(list.code, 0)
  assert.equal(list.value.label, 'codex-agents')
  assert.deepEqual(list.value.names, ['linked', 'plain'])
  assert.deepEqual(list.value.links, { linked: other })
  assert.equal(reviews[0]!.input.key, null)
  const picks = ['--skill', 'linked', '--skill', 'plain']
  const review = await run('skills', 'review', ...args, ...picks)
  assert.equal(review.code, 0)
  assert.equal(review.value.count, 2)
  assert.match(review.value.digest, /^[a-f0-9]{64}$/)
  assert.equal(review.value.ticket, undefined)
  assert.equal(review.value.manifest, undefined)
  assert.equal((await run('skills', 'install', ...args, ...picks)).code, 2)
  const wrong = await run('skills', 'install', ...args, ...picks, '--digest', 'f'.repeat(64))
  assert.equal(wrong.value.status, 'changed')
  assert.equal(JSON.stringify(wrong.value).includes(review.value.digest), false)
  assert.deepEqual(libraryItems(dir), [])
  writeFileSync(join(root, 'plain', 'SKILL.md'), 'edited after review')
  assert.equal((await run('skills', 'install', ...args, ...picks, '--digest', review.value.digest)).value.status, 'changed')
  // Any change after review needs a fresh review and digest.
  const again = await run('skills', 'review', ...args, ...picks)
  assert.notEqual(again.value.digest, review.value.digest)
  const installed = await run('skills', 'install', ...args, ...picks, '--digest', again.value.digest)
  assert.equal(installed.code, 0, installed.text)
  assert.equal(installed.value.status, 'ok')
  assert.equal(libraryItems(dir).length, 1)
  const [bundle] = JSON.parse(readFileSync(installed.value.file, 'utf8')).bundles
  assert.ok(existsSync(join(bundle.root, 'linked', 'SKILL.md')))
  const listing = await run('library', 'list')
  assert.equal(listing.value.items.length, 1)
  assert.equal(listing.value.items[0].label, 'codex-agents')
  assert.equal(listing.value.items[0].inUse, false)
  answer({ skills: { items: [] } })
  assert.equal((await run('skills', 'list', ...args)).value.status, 'source-changed')
  const removed = await run('library', 'remove', '--id', listing.value.items[0].id, '--digest', listing.value.items[0].digest)
  assert.equal(removed.value.status, 'ok')
  assert.deepEqual(libraryItems(dir), [])
})

test('a direct command needs --execute, omits isolatedHome and installs only the pinned review', async t => {
  const { dir, run, reviews, imports, deps, answer } = fixture(t)
  const script = join(dir, 'sample.mjs')
  writeFileSync(script, 'process.argv.push("synthetic-stdio","ok");await import(' +
    JSON.stringify(new URL('./mcp-stdio.fixture.mjs', import.meta.url).href) + ')')
  const line = '"' + process.execPath + '" "' + script + '"'
  answer({ command: {
    status: 'ok', item: { label: 'sample', namespace: 'sample', target: line },
    source: { command: process.execPath, args: [script], cwd: dir, isolatedHome: true },
  } })
  const events = join(dir, 'events.txt')
  const resolved = await run('mcp', 'resolve', '--command', line)
  assert.equal(resolved.code, 0)
  assert.deepEqual(resolved.value.source, { command: process.execPath, args: [script], cwd: dir })
  const held = await run('mcp', 'discover', '--command', line)
  assert.equal(held.value.status, 'execute-required')
  assert.equal(existsSync(events), false)
  assert.equal(reviews.length, 0)
  deps.readStdin = async () => line + '\r\n'
  const found = await run('mcp', 'discover', '--command', '-', '--execute')
  assert.equal(found.code, 0)
  assert.deepEqual(imports.at(-1), { step: 'command', input: { command: line } })
  assert.deepEqual(found.value.tools.map((v: any) => v.name), ['read-text', 'hidden', 'structured'])
  const source = reviews[0]!.input.source
  assert.equal('isolatedHome' in source, false)
  assert.equal(source.summary, 'Command · sample')
  assert.equal(reviews[0]!.input.key, null)
  const pick = ['--command', line, '--tool', 'read-text', '--execute']
  const review = await run('mcp', 'review', ...pick)
  assert.equal(review.code, 0)
  assert.deepEqual(review.value.servers[0].entries, ['read-text'])
  assert.equal(review.value.servers[0].source.isolatedHome, true)
  assert.equal((await run('mcp', 'review', '--command', line, '--tool', 'read-text')).value.status, 'execute-required')
  const wrong = await run('mcp', 'install', ...pick, '--digest', 'e'.repeat(64))
  assert.equal(wrong.value.status, 'changed')
  assert.deepEqual(libraryItems(dir), [])
  const selection = join(dir, 'selection.json')
  writeFileSync(selection, JSON.stringify(['read-text']))
  const installed = await run('mcp', 'install', '--command', line, '--selection', selection, '--execute', '--digest', review.value.digest)
  assert.equal(installed.value.status, 'ok')
  const [saved] = JSON.parse(readFileSync(installed.value.file, 'utf8')).servers
  assert.deepEqual(saved.source.tools, ['read-text'])
  assert.equal(saved.source.isolatedHome, true)
  assert.equal(libraryItems(dir).length, 1)
})

test('detected servers pass only {sourceRef,namespace} and stop at blocked, OAuth and changed sources', async t => {
  const { dir, run, reviews, imports, answer } = fixture(t)
  const oauth = mcpItem(3, { transport: 'http', target: 'https://example.org/mcp', oauth: 'notes' })
  const profiles = [{ profile: 'Claude Code', count: 2, available: 1 }, { profile: 'Codex', count: 1, available: 0 }]
  answer({ mcp: { profiles, items: [mcpItem(1), mcpItem(2, { blocked: 'unsupported' }), oauth], issues: [] } })
  assert.equal((await run('mcp', 'discover', '--ref', ref(1))).value.status, 'execute-required')
  assert.equal((await run('mcp', 'discover', '--ref', ref(2), '--execute')).value.status, 'unsupported')
  assert.equal((await run('mcp', 'discover', '--ref', ref(9), '--execute')).value.status, 'source-changed')
  assert.equal((await run('mcp', 'discover', '--ref', ref(1), '--summary', 'x', '--execute')).code, 2)
  const login = await run('mcp', 'discover', '--ref', ref(3), '--execute')
  assert.equal(login.value.status, 'oauth-required')
  assert.deepEqual(login.value.login, ['node', 'src/worker/mcp-oauth.ts', 'login', 'https://example.org/mcp', 'notes'])
  assert.equal(reviews.length, 0)
  assert.ok(imports.every(i => i.step === 'mcp' && JSON.stringify(i.input) === '{}'))
  // This temporary profile has no configuration file, so the wizard cannot match the reference.
  const stale = await run('mcp', 'discover', '--ref', ref(1), '--namespace', 'tools_one', '--execute')
  assert.equal(stale.value.status, 'source-changed')
  assert.deepEqual(reviews[0]!.input, { key: null, label: 'srv1', source: { sourceRef: ref(1), namespace: 'tools_one' } })
  assert.deepEqual(libraryItems(dir), [])
})

test('a direct URL is first-class, never signs in and passes only the HTTP launch description', async t => {
  const { dir, run, reviews, deps } = fixture(t)
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise(done => server.close(done))
  const url = 'http://127.0.0.1:' + port + '/mcp'
  assert.equal((await run('mcp', 'discover', '--url', url, '--execute')).code, 2)
  assert.equal((await run('mcp', 'discover', '--command', 'x', '--oauth', 'notes', '--execute')).code, 2)
  for (const bad of ['https://user:pw@example.org/mcp', 'https://example.org/mcp?key=private-value', 'http://example.org/mcp']) {
    const refused = await run('mcp', 'discover', '--url', bad, '--namespace', 'notes', '--execute')
    assert.equal(refused.value.status, 'invalid')
    assert.doesNotMatch(refused.text, /private-value|pw@/)
  }
  assert.equal((await run('mcp', 'discover', '--url', url, '--namespace', 'notes', '--oauth', 'Bad Alias', '--execute')).value.status, 'invalid')
  assert.equal((await run('mcp', 'discover', '--url', url, '--namespace', 'notes')).value.status, 'execute-required')
  const login = await run('mcp', 'discover', '--url', 'https://example.org/mcp', '--namespace', 'notes', '--oauth', 'notes', '--execute')
  assert.equal(login.value.status, 'oauth-required')
  assert.deepEqual(login.value.login, ['node', 'src/worker/mcp-oauth.ts', 'login', 'https://example.org/mcp', 'notes'])
  assert.equal(reviews.length, 0)
  deps.oauthSaved = () => true
  // A closed loopback port. Nothing leaves this PC.
  const closed = await run('mcp', 'discover', '--url', url, '--namespace', 'notes', '--oauth', 'notes', '--execute')
  assert.deepEqual([closed.value.status, closed.value.reason],
    ['failed', 'The sign-in of this MCP server is missing or no longer valid. The owner can sign in again in Ilson'])
  assert.deepEqual(reviews[0]!.input, { key: null, label: 'notes', source: {
    http: { url, auth: { oauth: 'notes' } }, namespace: 'notes', summary: 'MCP · 127.0.0.1:' + port } })
  assert.deepEqual(libraryItems(dir), [])
})

test('the real ownerImports contract works in an empty profile and resolves without starting', async t => {
  const { dir } = fixture(t)
  const run = async (...argv: string[]) => JSON.parse((await runSetup(argv, { oauthSaved: () => false })).text)
  const found = await run('sources')
  assert.equal(found.status, 'ok')
  assert.deepEqual([found.skills, found.profiles, found.mcp], [[], [], []])
  const script = join(dir, 'server.mjs')
  writeFileSync(script, 'throw new Error("must not start")')
  const resolved = await run('mcp', 'resolve', '--command', '"' + process.execPath + '" "' + script + '"')
  assert.equal(resolved.status, 'ok', JSON.stringify(resolved))
  assert.equal('isolatedHome' in resolved.source, false)
  assert.deepEqual(resolved.source.args, [script])
  assert.equal(existsSync(join(dir, '.ilson', 'library')), false)
})

test('manual MCP commands never read detected MCP profiles', async t => {
  const { run, imports, answer } = fixture(t)
  answer({ command: { status: 'unsupported' } })
  assert.equal((await run('mcp', 'resolve', '--command', 'x')).value.status, 'unsupported')
  assert.equal((await run('mcp', 'discover', '--url', 'https://example.org/mcp', '--namespace', 'notes')).value.status, 'execute-required')
  assert.deepEqual(imports.map(i => i.step), ['command'])
})

test('failures never echo a command line', async t => {
  const { run, answer } = fixture(t)
  answer({ command: { status: 'unsupported' } })
  const secret = 'C:\\tools\\x.exe --token sk-private-value'
  const refused = await run('mcp', 'resolve', '--command', secret)
  assert.equal(refused.value.status, 'unsupported')
  assert.doesNotMatch(refused.text, /private-value/)
  answer({})
  const failed = await run('mcp', 'discover', '--command', secret, '--execute')
  assert.equal(failed.value.status, 'failed')
  assert.doesNotMatch(failed.text, /private-value/)
  answer({ command: { status: 'ok', item: { label: 'x', namespace: 'x', target: secret }, source: { args: [] } } })
  const malformed = await run('mcp', 'resolve', '--command', secret)
  assert.equal(malformed.value.status, 'invalid')
  assert.doesNotMatch(malformed.text, /private-value/)
})
