import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { manageConnection } from '../src/connection-management.ts'
import { proposeWorkspace, workspaceName } from '../src/default-workspace.ts'
import { callback, registration, setup as setupFront, verifier } from './fixture.ts'

// The real profile is only read, never written: every workspace lands under a temporary USERPROFILE.
const realProfile = homedir()
const realWorkspaces = join(realProfile, 'Ilson', 'Workspaces')
const listing = () => existsSync(realWorkspaces) ? readdirSync(realWorkspaces).sort() : null
const before = listing()

async function setup(t: TestContext) {
  // The commands hold up the server they share this process with, and after three silent seconds it counts as stopped.
  // One moment for both keeps a busy PC from deciding that.
  const moment = Date.now(), now = () => moment
  const f = await setupFront(t, false, undefined, { shells: { powershell: null, bash: null } }, false, now)
  const profile = join(f.root, 'profile')
  mkdirSync(profile)
  const previous = process.env.USERPROFILE
  process.env.USERPROFILE = profile
  t.after(() => {
    if (previous === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previous
    assert.deepEqual(listing(), before)
  })
  assert.equal(homedir(), profile)
  const action = (step: string, body: object) => manageConnection(step, body, now) as Record<string, any>
  const open = { action: 'open' }
  assert.equal(action('apply', { ...open, revision: action('preview', open).revision }).status, 'ok')
  const attempt = async (client?: string) => {
    if (client) return f.attempt(client)
    const reply = await f.post('/register', JSON.stringify({ ...registration, token_endpoint_auth_method: 'none' }),
      { 'Content-Type': 'application/json' })
    const { client_id } = await reply.json() as { client_id: string }
    return f.attempt(client_id)
  }
  const request = (code: string, extra: object = {}) =>
    ({ action: 'approve', label: 'trial', folders: [], commands: 'none', write: false, code, ...extra })
  const workspaces = join(profile, 'Ilson', 'Workspaces')
  return { ...f, profile, workspaces, action, attempt, request }
}

test('workspace names are human readable, unique per request and never a device name', () => {
  assert.match(workspaceName('My project: v2', 'a'), /^My-project-v2-[0-9a-f]{8}$/)
  assert.match(workspaceName('일손 작업', 'a'), /^일손-작업-[0-9a-f]{8}$/)
  for (const label of ['CON', 'nul', 'com1', 'LPT¹', '...', '—', '***'])
    assert.match(workspaceName(label, 'a'), /^connection-[0-9a-f]{8}$/)
  assert.notEqual(workspaceName('trial', 'a'), workspaceName('trial', 'b'))
  assert.equal(workspaceName('trial', 'a'), workspaceName('trial', 'a'))
  assert.match(workspaceName('trial', 'a', 1), /^trial-[0-9a-f]{8}-2$/)
  assert.ok([...workspaceName('x'.repeat(200), 'a')].length <= 49)
  assert.doesNotMatch(workspaceName('trailing. ', 'a'), /[. ]$/)
})

for (const [preset, sandbox, approval, anyDrives] of [
  ['full', 'danger-full-access', 'never', true], ['auto', 'workspace-write', 'on-request', true],
  ['read', 'read-only', 'on-request', true],
] as const) test('a ' + preset + ' pairing without folders reviews, then creates its own empty workspace', async t => {
  const f = await setup(t)
  const page = await f.attempt()
  const body = f.request(page.code, { preset })
  const preview = f.action('preview', body)
  assert.equal(preview.status, 'ok')
  const path: string = preview.folders[0]
  assert.equal(preview.autoWorkspace, true)
  assert.ok(path.startsWith(f.workspaces + '\\'), path)
  assert.match(path.slice(f.workspaces.length + 1), /^trial-[0-9a-f]{8}$/)
  assert.deepEqual(preview.folders, [path])
  assert.deepEqual(preview.policy.projects, [{ path, trusted: false }])
  assert.equal(preview.policy.sandbox, sandbox)
  assert.equal(preview.policy.approval, approval)
  assert.equal(preview.drives.length > 0, anyDrives)
  // Preview never writes.
  assert.equal(existsSync(join(f.profile, 'Ilson')), false)
  assert.deepEqual(f.action('preview', body), preview)
  assert.equal(existsSync(join(f.profile, 'Ilson')), false)

  // Tampering with any reviewed value is refused before anything is created.
  for (const change of [{ preset: preset === 'read' ? 'auto' : 'read' }, { label: 'other' }, { folders: [f.profile] }])
    assert.equal(f.action('apply', { ...body, ...change, revision: preview.revision }).status, 'stale')
  assert.equal(existsSync(join(f.profile, 'Ilson')), false)

  const applied = f.action('apply', { ...body, revision: preview.revision })
  assert.equal(applied.status, 'ok')
  assert.deepEqual(applied.policy, preview.policy)
  assert.deepEqual(applied.folders, [path])
  assert.deepEqual(applied.drives, preview.drives)
  assert.equal(applied.autoWorkspace, preview.autoWorkspace)
  const stat = lstatSync(path)
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink())
  assert.deepEqual(readdirSync(path), [])
  assert.deepEqual(readdirSync(f.workspaces), [path.slice(f.workspaces.length + 1)])

  const key = applied.connection
  const details = f.action('inspect', { action: 'details', key })
  assert.deepEqual(details.folders, [path])
  assert.deepEqual(details.policy, preview.policy)
  // The policy tool answers once the connection is active; the stored policy pins the folder identity.
  assert.equal(f.action('apply', { ...body, revision: preview.revision }).status, 'stale')
  const db = new (await import('node:sqlite')).DatabaseSync(join(f.home, 'state.db'), { readOnly: true })
  try {
    const row = db.prepare('SELECT settings FROM execution_policy').get()!
    const saved = JSON.parse(String(row.settings))
    assert.equal(saved.projects.length, 1)
    assert.equal(saved.projects[0].path, path)
    assert.equal(saved.projects[0].trusted, false)
    assert.equal(saved.projects[0].ino, String(lstatSync(path, { bigint: true }).ino))
    assert.deepEqual(saved.drives.map((d: { path: string }) => d.path), preview.drives)
    const ceiling = JSON.parse(String(db.prepare('SELECT ceiling FROM connections').get()!.ceiling))
    assert.deepEqual(ceiling.folders, [{ path, dev: saved.projects[0].dev, ino: saved.projects[0].ino }])
  } finally { db.close() }
})

test('a folder that appears after preview is never reused and makes the review stale', async t => {
  const f = await setup(t)
  const page = await f.attempt()
  const body = f.request(page.code, { preset: 'auto' })
  const preview = f.action('preview', body)
  const path: string = preview.folders[0]
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'owner.txt'), 'keep')
  assert.equal(f.action('apply', { ...body, revision: preview.revision }).status, 'stale')
  assert.deepEqual(readdirSync(path), ['owner.txt'])
  assert.equal(readFileSync(join(path, 'owner.txt'), 'utf8'), 'keep')
  const next = f.action('preview', body)
  assert.equal(next.folders[0], path + '-2')
  // The parents now exist: a review made before they did is stale as well.
  assert.notEqual(next.revision, preview.revision)
  const applied = f.action('apply', { ...body, revision: next.revision })
  assert.equal(applied.status, 'ok')
  assert.deepEqual(applied.folders, [path + '-2'])
  assert.deepEqual(readdirSync(path), ['owner.txt'])
})

test('linked or redirected workspace parents are refused without writing', async t => {
  const f = await setup(t)
  const page = await f.attempt()
  const elsewhere = join(f.root, 'elsewhere')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(f.profile, 'Ilson'), 'junction')
  const body = f.request(page.code, { preset: 'read' })
  assert.equal(f.action('preview', body).status, 'folder')
  assert.deepEqual(readdirSync(elsewhere), [])
})

test('workspace parents that are files are refused', async t => {
  const f = await setup(t)
  const page = await f.attempt()
  writeFileSync(join(f.profile, 'Ilson'), '')
  const body = f.request(page.code, { preset: 'read' })
  assert.equal(f.action('preview', body).status, 'folder')
})

test('an existing plain parent is used in its on-disk spelling', async t => {
  const f = await setup(t)
  mkdirSync(join(f.profile, 'ilson', 'workspaces'), { recursive: true })
  const proposal = proposeWorkspace('trial', 'k')
  assert.equal(proposal.root, join(f.profile, 'ilson', 'workspaces'))
  assert.deepEqual(proposal.missing, [])
  const page = await f.attempt()
  const body = f.request(page.code, { preset: 'auto' })
  const preview = f.action('preview', body)
  assert.ok(preview.folders[0].startsWith(proposal.root + '\\'))
  assert.equal(f.action('apply', { ...body, revision: preview.revision }).status, 'ok')
})

test('the created workspace serves the connection after login', async t => {
  const f = await setup(t)
  const reply = await f.post('/register', JSON.stringify({ ...registration, token_endpoint_auth_method: 'none' }),
    { 'Content-Type': 'application/json' })
  const { client_id } = await reply.json() as { client_id: string }
  const page = await f.attempt(client_id)
  const body = f.request(page.code, { preset: 'auto' })
  const preview = f.action('preview', body)
  const applied = f.action('apply', { ...body, revision: preview.revision })
  assert.equal(applied.status, 'ok')
  const redirect = await page.complete()
  const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!
  const auth = await f.form({ client_id, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier })
  const { access_token } = await auth.json() as { access_token: string }
  const inspect = f.action('inspect', { action: 'policy', key: applied.connection })
  assert.deepEqual(inspect.policy, preview.policy)
  assert.deepEqual(inspect.drives, preview.drives)
  assert.deepEqual(inspect.folders, [preview.folders[0]])
  const result = await f.mcp(access_token, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'pc_write', arguments: { path: 'made.txt', op: 'make', content: 'one', mode: 'create' } } }),
  { Accept: 'application/json, text/event-stream' })
  const text = (await result.json() as Record<string, any>).result.content[0].text
  assert.ok(JSON.parse(text).version, text)
  assert.equal(readFileSync(join(preview.folders[0], 'made.txt'), 'utf8'), 'one')
})

test('a workspace that fails the folder rules at apply is refused and the new folders are removed', async t => {
  const f = await setup(t)
  const page = await f.attempt()
  const config = join(f.home, 'config.json')
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), protectedFolders: [f.profile] }))
  const body = f.request(page.code, { preset: 'auto' })
  const preview = f.action('preview', body)
  assert.equal(preview.status, 'ok')
  assert.equal(f.action('apply', { ...body, revision: preview.revision }).status, 'folder')
  assert.equal(existsSync(join(f.profile, 'Ilson')), false)
  assert.equal(f.action('inspect', { action: 'inspect' }).items.length, 1)
})

test('concurrent requests with the same label get different workspaces', async t => {
  const f = await setup(t)
  const one = await f.attempt(), two = await f.attempt()
  const a = f.action('preview', f.request(one.code, { preset: 'auto' }))
  const b = f.action('preview', f.request(two.code, { preset: 'auto' }))
  assert.equal(a.status, 'ok')
  assert.equal(b.status, 'ok')
  assert.notEqual(a.folders[0], b.folders[0])
  assert.equal(f.action('apply', { ...f.request(one.code, { preset: 'auto' }), revision: a.revision }).status, 'ok')
  assert.equal(existsSync(b.folders[0]), false)
})

test('manual pairing without folders grants no folder and creates nothing; full access needs a folder', async t => {
  const f = await setup(t)
  const page = await f.attempt()
  const explicit = join(f.root, 'project')
  mkdirSync(explicit)
  assert.equal(f.action('preview', f.request(page.code, { fullAccess: true, write: true, commands: 'all' })).status, 'invalid')
  const withPath = f.action('preview', f.request(page.code, { preset: 'read', folders: [explicit] }))
  assert.equal(withPath.status, 'ok')
  assert.equal(withPath.autoWorkspace, false)
  assert.deepEqual(withPath.policy.projects, [{ path: explicit, trusted: false }])
  assert.deepEqual(withPath.folders, [explicit])
  const body = f.request(page.code)
  const preview = f.action('preview', body)
  assert.equal(preview.status, 'ok')
  assert.equal(preview.policy, null)
  assert.deepEqual(preview.folders, [])
  assert.deepEqual(preview.drives, [])
  assert.equal(preview.autoWorkspace, false)
  const applied = f.action('apply', { ...body, revision: preview.revision })
  assert.equal(applied.status, 'ok')
  assert.equal(applied.policy, null)
  assert.deepEqual(applied.folders, [])
  assert.equal(existsSync(join(f.profile, 'Ilson')), false)
  assert.deepEqual(f.action('inspect', { action: 'details', key: applied.connection }).folders, [])
})
