// The three actions of the manager page that can hurt most, and what an import brings in, clicked in a real browser
// against a real router in a temporary home. Everything is judged by what the agent can still do and what is stored.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { localMcp } from '../src/local-mcp.ts'
import { manageConnection } from '../src/connection-management.ts'
import { hash, openDatabase } from '../src/state.ts'
import { startWebManager } from '../src/web-manager.ts'
import { findBrowser, openPage } from './browser.ts'
import { engine, long, read, until } from './engine/fixture.ts'

// Only inside the functions evaluated in the page.
declare const document: any
const executable = findBrowser()
const skip = !executable && 'Edge or Chrome was not found. Set ILSON_TEST_BROWSER.'
const fk = (name: string) => `[data-fk="${name}"]`
const closed = (page: Page) => page.wait('the sheet to close', () => !document.querySelector('dialog[open]'))
const agree = 'dialog[open] label.consent'
type Page = Awaited<ReturnType<typeof openPage>>

async function open(t: TestContext, act: (page: Page, f: Awaited<ReturnType<typeof engine>>) => Promise<void>) {
  const f = await engine(t, {}, {}, false, Date.now)
  const session = await startWebManager(undefined, undefined, { port: 0 })
  try {
    const page = await openPage(executable!, session.url)
    try {
      // Before the first screen is there, a click on a tab has nobody to hear it.
      await page.wait('the first screen', () => !!document.querySelector('.status-card'))
      await act(page, f)
      const { origin } = new URL(session.url)
      assert.deepEqual(page.errors, [])
      assert.deepEqual(page.requests.filter(url => new URL(url).origin !== origin), [])
    } finally { await page.close() }
  } finally {
    session.close()
    await session.closed
  }
}
const access = async (page: Page, id: string) => {
  await page.click('#tab-access')
  await page.click(fk('conn:' + hash(id).slice(0, 12)))
}
// A changed grant ends its worker first, so the next call can meet it still ending.
async function settled(call: () => Promise<Record<string, any>>) {
  for (let i = 0; ; i++) {
    const value = await call()
    if (value.error?.code !== 'busy' || i === 50) return value
    await delay(100)
  }
}
// The blocking control says why instead of acting.
async function refused(page: Page, selector: string) {
  assert.equal(await page.wait('a blocked ' + selector, s => document.querySelector(s)?.getAttribute('aria-disabled'), selector), 'true')
  await page.click(selector)
}

test('activity does not attribute a task to its observer or lose its caller filter on translation',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect([])
    const key = hash(c.connection).slice(0, 12)
    const request = { key, action:'policy' }
    const baseline = (manageConnection('inspect', request) as {baseline:string}).baseline
    const body = { ...request, baseline, policy:{ sandbox:'danger-full-access', approval:'never',
      projects:[{path:f.project, trusted:false}] } }
    const { revision } = manageConnection('preview', body) as {revision:string}
    assert.equal(manageConnection('apply', {...body, revision}).status, 'ok')
    const call = async (name: string, args: object, meta?: object) => {
      const r = await c.rpc('tools/call', {name, arguments:args, _meta:meta})
      assert.ok(!r.isError, r.content[0].text)
      return JSON.parse(r.content[0].text)
    }
    // The launcher sends no caller tag. Another window later reads the same job.
    const { job } = await call('pc_exec', { op:'finish', program:process.execPath, args:['--version'] })
    await call('pc_job', {job}, {'openai/session':'same-chat', windowId:'observer:0'})
    await page.click('#tab-activity')
    const agent = await page.wait('the observer call', () => [...document.querySelectorAll('#panel-activity tbody tr')]
      .find(r => r.cells[3]?.textContent === 'pc_job')?.cells[2].textContent)
    const taskAgent = await page.wait('the completed task', () => [...document.querySelectorAll('#panel-activity tbody tr')]
      .find(r => r.cells[4]?.textContent === 'Task result')?.cells[2].textContent)
    await page.evaluate(label => {
      const s = document.querySelector('[data-fk="filter-agent"]')
      s.value = [...s.options].find(o => o.textContent === label).value
      s.dispatchEvent(new Event('change'))
    }, agent)
    const jobVisible = () => [...document.querySelectorAll('#panel-activity tbody tr')].some(r => r.cells[3]?.textContent === 'pc_job')
    assert.equal(await page.evaluate(jobVisible), true)
    await page.click('#tab-settings')
    await page.wait('the language selector', () => !!document.querySelector('#lang'))
    await page.evaluate(() => { const s = document.querySelector('#lang'); s.value = 'ko'; s.dispatchEvent(new Event('change')) })
    await page.click('#tab-activity')
    assert.deepEqual({ taskAttributedToObserver:taskAgent === agent, jobStillVisible:await page.evaluate(jobVisible) },
      { taskAttributedToObserver:false, jobStillVisible:true })
  }))

test('activity keeps the selected tool across languages and distinguishes same-named agents', { skip, timeout:90000 },
  t => open(t, async (page, f) => {
    // Older or unrecognized calls are projected to Other call. Both connections have an untagged policy agent.
    for (const [i, connection] of ['first', 'second'].entries()) {
      const agent = 'policy-' + String(i + 1).repeat(12), path = join(f.home, 'agents', connection, agent)
      mkdirSync(path, { recursive:true })
      writeFileSync(join(path, 'log.jsonl'), JSON.stringify({ time:new Date().toISOString(), connection, agent, tool:'unknown', code:'ok' }) + '\n')
    }
    await page.click('#tab-activity')
    const options = await page.wait('both policy agents', () => {
      const names = [...(document.querySelector('[data-fk="filter-agent"]')?.options ?? [])].map(o => o.textContent)
        .filter(name => name.startsWith('Agent policy'))
      return names.length === 2 ? names : null
    })
    assert.equal(new Set(options).size, 2)
    await page.evaluate(() => {
      const s = document.querySelector('[data-fk="filter-tool"]')
      s.value = [...s.options].find(o => o.textContent === 'Other call').value
      s.dispatchEvent(new Event('change'))
    })
    const tools = () => [...document.querySelectorAll('#panel-activity tbody tr')].map(r => r.cells[3].textContent)
    assert.deepEqual(await page.evaluate(tools), ['Other call', 'Other call'])
    await page.click('#tab-settings')
    await page.wait('language selector', () => !!document.querySelector('#lang'))
    await page.evaluate(() => { const s = document.querySelector('#lang'); s.value = 'ko'; s.dispatchEvent(new Event('change')) })
    await page.click('#tab-activity')
    assert.deepEqual(await page.evaluate(tools), ['기타 호출', '기타 호출'])
  }))

test('a home first used in local mode explains how to start a public server without replacing its data',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    f.http.close()
    f.http.closeAllConnections()
    await f.closed
    await page.click('#refresh')
    await page.wait('English local-home recovery', () => document.querySelector('.status-card')?.textContent.includes('separate empty ILSON_HOME'))
    await page.click('#tab-settings')
    await page.wait('language selector', () => !!document.querySelector('#lang'))
    await page.evaluate(() => { const s = document.querySelector('#lang'); s.value = 'ko'; s.dispatchEvent(new Event('change')) })
    await page.click('#tab-server')
    await page.wait('Korean local-home recovery', () => document.querySelector('.status-card')?.textContent.includes('별도의 빈 ILSON_HOME'))
  }))

test('block requests: cancelling changes nothing, confirming stops work and refuses calls until accepted again',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const worker = await (await f.connect()).add('worker')
    const { job } = await worker.ok('pc_exec', long('long'))
    await page.click(fk('pause'))
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await closed(page)
    assert.equal((await worker.ok('pc_job', { job })).status, 'running')

    await page.click(fk('pause'))
    await page.click('dialog[open] .sheet-actions .danger-filled')
    await page.wait('the blocked state', () => document.querySelector('.status-card.tone-paused'))
    await worker.error('pc_read', read, 'denied')
    await until(() => !worker.worker())

    await page.click(fk('pause'))
    await page.wait('the running state', () => document.querySelector('.status-card.tone-on'))
    assert.equal((await worker.ok('pc_read', read)).text, 'original')
    assert.notEqual((await worker.ok('pc_job', { job })).status, 'running')
  }))

test('change a grant: nothing applies without consent or after another change, then only the reviewed rights remain',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect()
    const worker = await c.add('worker'), other = await c.add('other')
    const write = (op: string) => ({ op, path: op + '.txt', content: 'x', mode: 'create' })
    await worker.ok('pc_write', write('before'))
    const review = async () => {
      await page.click(fk('grant-edit:worker'))
      await page.click(`dialog[open] label:has(${fk('preset-read')})`)
      await page.click(fk('grant-review'))
      await page.wait('the review', s => document.querySelector(s), agree)
    }
    const apply = 'dialog[open] .sheet-actions .primary, dialog[open] .sheet-actions .danger-filled'
    await access(page, c.connection)
    await review()
    await refused(page, apply)
    await worker.ok('pc_write', write('unapplied'))

    // Something else changes the same grant between the review and the apply.
    await f.run('grant', 'renew', c.label, 'worker', '--hours', '5')
    await page.click(agree)
    await page.click(apply)
    await page.wait('the refusal', () => document.querySelector('dialog[open] .sheet-note')?.className.includes('error'))
    assert.ok((await settled(() => worker.call('pc_write', write('stale')))).version)

    // The sheet is back at the edit step with the saved grant. Review it again.
    await page.click(`dialog[open] label:has(${fk('preset-read')})`)
    await page.click(fk('grant-review'))
    await page.wait('the second review', s => document.querySelector(s), agree)
    await page.click(agree)
    await page.click(apply)
    await page.wait('the result', () => document.querySelector('dialog[open] [data-fk="grant-expiry"]'))
    await until(() => {
      const db = openDatabase()
      try { return db.prepare("SELECT write FROM grants WHERE agent='worker'").get()!.write === 0 } finally { db.close() }
    })
    assert.equal((await settled(() => worker.call('pc_write', write('after')))).error.code, 'denied')
    assert.equal((await settled(() => worker.call('pc_read', read))).text, 'original')
    assert.ok(!existsSync(join(f.project, 'after.txt')))
    await other.ok('pc_write', write('other'))
  }))

test('delete a connection: only the reviewed one, only after consent, with files and other connections kept',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const gone = await f.connect(), kept = await f.connect()
    const worker = await gone.add('worker'), other = await kept.add('worker')
    await worker.ok('pc_write', { op: 'mine', path: 'mine.txt', content: 'mine', mode: 'create' })
    await other.ok('pc_read', read)
    const count = () => {
      const db = openDatabase()
      try { return db.prepare('SELECT id FROM connections ORDER BY rowid').all().map(row => row.id) } finally { db.close() }
    }
    const button = fk('delete:' + hash(gone.connection).slice(0, 12)), apply = fk('delete-apply')
    await page.click('#tab-access')
    await page.click(button)
    await refused(page, apply)
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await closed(page)
    assert.deepEqual(count(), [gone.connection, kept.connection])

    // A grant issued after the review: the owner has not seen it, so nothing may be deleted.
    await page.click(button)
    await page.wait('the review', s => document.querySelector(s), agree)
    await gone.add('late')
    await page.click(agree)
    await page.click(apply)
    await page.wait('a new review', () => document.querySelector('dialog[open] .sheet-note')?.className.includes('error') &&
      !document.querySelector('dialog[open] label.consent input').checked)
    assert.deepEqual(count(), [gone.connection, kept.connection])
    await worker.ok('pc_read', read)

    await page.click(agree)
    await page.click(apply)
    await page.wait('the result', () => !document.querySelector('[data-fk="delete-apply"]') && document.querySelector('dialog[open] .review-head'))
    assert.deepEqual(count(), [kept.connection])
    await assert.rejects(worker.call('pc_read', read), /401/)
    assert.equal((await other.ok('pc_read', { path: 'mine.txt' })).text, 'mine')
    await until(() => !existsSync(join(f.home, 'agents', gone.connection)))
    assert.ok(existsSync(join(f.home, 'agents', kept.connection)))
  }))

test('an import of skills starts with nothing selected and brings in only what the owner picked',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const root = join(f.root, 'offered')
    for (const name of ['first', 'second']) {
      mkdirSync(join(root, name), { recursive: true })
      writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: An example.\n---\nText.`)
    }
    await page.wait('the page', () => document.querySelector('.status-card'))
    await page.click('#tab-skills')
    await page.click(fk('skills-add'))
    await page.wait('the folder box', s => document.querySelector(s), fk('root'))
    await page.evaluate(({ box, root }) => {
      const input = document.querySelector(box)
      input.value = root
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, { box: fk('root'), root })
    await page.click(fk('list-skills'))
    await page.wait('both skills', s => document.querySelectorAll(s).length === 2, '[data-fk^="skill:"]')
    assert.equal(await page.evaluate(s => document.querySelectorAll(s).length, '[data-fk^="skill:"]:checked'), 0)
    await page.click(fk('build-review'))
    await page.wait('the refusal of an empty choice', () => document.querySelector('dialog[open] .sheet-note')?.className.includes('error'))
    await page.click(fk('skill:second'))
    await page.click(fk('build-review'))
    await page.click(agree)
    await page.click('dialog[open] .sheet-actions .primary')
    await until(() => existsSync(join(f.home, 'skills', 'second', 'SKILL.md')))
    assert.ok(!existsSync(join(f.home, 'skills', 'first')))
  }))

test('a server gets the owner\'s user folder only by their choice, and none is offered where its settings forbid it',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const server = { command: process.execPath, args: ['server.mjs'], cwd: f.root }
    const bound = { ...server, namespace: 'bound', isolated_env: { WB_DATA_DIR: 'ILSON_HOME_DIR' } }
    for (const [name, config] of Object.entries({ plain: server, bound }))
      assert.equal((await localMcp('save', { name, config })).status, 'ok')
    const saved = () => JSON.parse(readFileSync(join(f.home, 'mcp.json'), 'utf8')).mcpServers
    async function edit(name: string) {
      await page.click(fk('mcp-open:' + name))
      await page.click(fk('mcp-edit'))
      await page.wait('the form of ' + name, s => document.querySelector(s), fk('edit-program'))
    }
    await page.wait('the page', () => document.querySelector('.status-card'))
    await page.click('#tab-mcp')
    await edit('bound')
    assert.equal(await page.evaluate(s => document.querySelectorAll(s).length, '[data-fk^="edit-home:"]'), 0)
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await closed(page)
    await edit('plain')
    assert.equal(await page.evaluate(s => document.querySelector(s).getAttribute('aria-pressed'), fk('edit-home:false')), 'true')
    await page.click(fk('edit-home:true'))
    await page.click(fk('edit-save'))
    await page.wait('the question', () => document.querySelectorAll('dialog[open]').length === 2)
    await page.click('dialog[open] .sheet-actions .primary')
    await until(() => saved().plain.isolated_home === false)
    assert.deepEqual(saved(), { plain: { ...server, isolated_home: false }, bound })
    // The program ends at once: its script is not there. The page tells why the test failed.
    await closed(page)
    await page.click(fk('mcp-test:plain'))
    await page.click('dialog[open] .sheet-actions .danger-filled')
    await page.wait('the reason', () => /The MCP server could not be started/.test(document.querySelector('#note').textContent))
  }))

test('waiting requests and project instructions show on the overview, the menu and their connection, under separate words',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const [first, busy] = [await f.connect([]), await f.connect([])]
    const key = hash(busy.connection).slice(0, 12)
    const request = { action: 'policy', key }
    const { baseline } = manageConnection('inspect', request) as Record<string, any>
    const body = { ...request, baseline, policy: { sandbox: 'workspace-write', approval: 'on-request', projects: [{ path: f.project, trusted: false }] } }
    const { revision } = manageConnection('preview', body) as Record<string, any>
    assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
    writeFileSync(join(f.project, 'AGENTS.md'), 'rules')
    const call = async (name: string, args: object) => JSON.parse((await busy.rpc('tools/call',
      { name, arguments: args, _meta: { 'openai/session': 'A' } })).content[0].text)
    assert.equal(await page.evaluate(s => document.querySelector(s), fk('waiting-approvals')), null)
    assert.equal((await call('pc_read', read)).projectGuidancePending, true)
    for (const op of ['one', 'two']) await call('pc_exec', { op, program: process.execPath, args: ['--version', op] })
    const words = { approvals: '2 approval requests waiting', instructions: '1 project instruction file waiting' }

    await page.click('#refresh')
    const text = (s: string) => page.wait(s, s => document.querySelector(s)?.textContent, s)
    assert.ok((await text(fk('waiting-approvals'))).includes(words.approvals))
    assert.ok((await text(fk('waiting-instructions'))).includes(words.instructions))
    assert.deepEqual([await text(fk('tab-approvals')), await text(fk('tab-instructions'))], ['Approvals 2', 'Instructions 1'])

    // The overview opens the connection that waits, not the first in the list. The bar keeps the plain name.
    await page.click(fk('waiting-open-approvals'))
    await page.wait('the waiting connection', s => document.querySelector(s)?.getAttribute('aria-current') === 'true', fk('conn:' + key))
    assert.equal(await text('#bar-title'), 'Connections and access')
    assert.equal(await text(fk('conn-waiting:' + key)), words.approvals + words.instructions)
    assert.equal(await page.evaluate(s => document.querySelector(s), fk('conn-waiting:' + hash(first.connection).slice(0, 12))), null)
    assert.match(await text(fk('guidance')), /^Project instructions \(AGENTS\.md\)/)
    assert.match(await page.evaluate(s => document.querySelector(s).title, fk('approvals')), /^Shows the requests/)

    for (const { id } of (manageConnection('inspect', { action: 'approvals', key }) as Record<string, any>).items)
      assert.equal(manageConnection('apply', { action: 'decide', key, id, allow: false }).status, 'ok')
    await page.click('#refresh')
    await page.wait('the approvals to clear', s => !document.querySelector(s), fk('tab-approvals'))
    assert.equal(await text(fk('tab-instructions')), 'Instructions 1')
  }))

test('a control shows its own title again once it can be used', { skip, timeout: 90000 }, t => open(t, async page => {
  const titles = await page.evaluate(async () => {
    const { button, gate } = await import('/dom.js' as string)
    const el = button('Save', '', null, { title: 'What it does' }), bare = button('Save')
    const steps = [null, 'First reason', 'Second reason', null].map(why => gate(el, why).title)
    return [...steps, gate(gate(bare, 'A reason'), null).hasAttribute('title')]
  })
  assert.deepEqual(await titles, ['What it does', 'First reason', 'Second reason', 'What it does', false])
}))

test('a fixed public address is not said to be free after a shutdown', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const origin = 'https://pc.example.com', file = join(f.home, 'config.json')
  const db = openDatabase()
  try { db.prepare('UPDATE issuer SET origin=? WHERE id=1').run(origin) } finally { db.close() }
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), publicUrl: origin }))
  await page.click('#refresh')
  await page.wait('the address', () => document.querySelector('.addr-primary')?.textContent.includes('pc.example.com'))
  await page.click('#tab-settings')
  const reason = await page.wait('the reason', () => document.querySelector('#addr-d')?.textContent)
  assert.match(reason, /fixed at the first server start and cannot be changed/)
  assert.doesNotMatch(reason, /shuts down/)
}))

test('a sign-in refusal of a server without an account alias names the alias first', { skip, timeout: 90000 },
  t => open(t, async (page, f) => {
    const server = createServer((_, res) => { res.writeHead(401).end() })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    t.after(() => server.close())
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/mcp'
    for (const [name, config] of Object.entries({ bare: { url }, named: { url, oauth: 'docs' } }))
      assert.equal((await localMcp('save', { name, config })).status, 'ok')
    await page.click('#tab-mcp')
    for (const [name, wanted] of [['bare', /First save a name under “Edit… → OAuth account alias”/], ['named', /Use “Sign in…”, then test again/]] as const) {
      await page.click(fk('mcp-test:' + name))
      await page.click('dialog[open] .sheet-actions .primary')
      await closed(page)
      assert.match(await page.wait('the refusal of ' + name, () => {
        const note = document.querySelector('#note')
        return note.classList.contains('error') && note.textContent
      }), wanted)
    }
  }))
