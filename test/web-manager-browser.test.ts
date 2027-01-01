// The three actions of the manager page that can hurt most, and what an import brings in, clicked in a real browser
// against a real router in a temporary home. Everything is judged by what the agent can still do and what is stored.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { localMcp } from '../src/local-mcp.ts'
import { localSkills } from '../src/local-skills.ts'
import { manageConnection } from '../src/connection-management.ts'
import { policyJournal, readPolicy } from '../src/core/policy-store.ts'
import { manageHarnessGuide } from '../src/harness-guide.ts'
import { hash, openDatabase } from '../src/state.ts'
import { manageSync } from '../src/sync-management.ts'
import { tailscale } from '../src/tailscale.ts'
import { startWebManager } from '../src/web-manager.ts'
import { findBrowser, openPage } from './browser.ts'
import { engine, long, read, until } from './engine/fixture.ts'

// Only inside the functions evaluated in the page.
declare const document: any, sessionStorage: any, scrollBy: (x: number, y: number) => void, requestAnimationFrame: (step: () => void) => void
const executable = findBrowser()
const skip = !executable && 'ILSON_TEST_BROWSER names no browser'
const fk = (name: string) => `[data-fk="${name}"]`
const closed = (page: Page) => page.wait('the sheet to close', () => !document.querySelector('dialog[open]'))
const agree = 'dialog[open] label.consent'
type Page = Awaited<ReturnType<typeof openPage>>

async function open(t: TestContext, act: (page: Page, f: Awaited<ReturnType<typeof engine>>) => Promise<void>) {
  const f = await engine(t, {}, {}, false, Date.now)
  // An import looks for skills and servers in the user's profile, which must not be the real one.
  const profile = process.env.USERPROFILE
  mkdirSync(process.env.USERPROFILE = join(f.root, 'profile'))
  t.after(() => { process.env.USERPROFILE = profile })
  const session = await startWebManager(undefined, undefined, { port: 0, find: async () => undefined, funnel: tailscale(async () => undefined) })
  try {
    const page = await openPage(executable!, session.url)
    try {
      await page.opened()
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
// A key as a person presses it: a checkbox changes only when Space comes up again.
async function press(page: Page, key: string, windowsVirtualKeyCode: number, text?: string) {
  for (const type of ['keyDown', 'keyUp'])
    await page.send('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode, text: type === 'keyDown' ? text : undefined })
}
const type = (page: Page, selector: string, text: string) => page.evaluate(([s, text]) => {
  const input = document.querySelector(s)
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}, [selector, text])
// One answer of a screen comes late, as from a slow disk. By then the owner may be about to press: none of the controls moves.
// Without controls, the words are of an answer that came in time, and are not drawn before the late one.
// value: the answer, where a test has none of its own.
async function late(page: Page, tab: string, op: string, controls: string | null, words: string, value?: object) {
  for (const width of [1280, 390]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
    const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const real = fetch
      window.reading = 0
      window.holding = ${tab === 'server'}
      window.fetch = async (url, init) => {
        reading++
        try {
          const late = init?.body?.includes(${JSON.stringify(JSON.stringify(op))}), value = ${JSON.stringify(value) ?? null}
          const reply = late && value ? Response.json({ ok: true, value }) : await real(url, init)
          if (late && holding) await new Promise(done => { window.letGo = done })
          return reply
        } finally { reading-- }
      }
    }` })
    // Nothing but the late answer is on its way, and what came is on show.
    const calm = async (left: number) => {
      await page.evaluate(() => { (globalThis as any).calm = 0 })
      await page.wait('the other answers', left => {
        const w = globalThis as any
        return (w.calm = w.reading === left ? w.calm + 1 : 0) > 4
      }, left)
    }
    await page.send('Page.reload')
    await page.wait('the new page', () => 'reading' in globalThis)
    await page.opened()
    if (tab !== 'server') {
      await calm(0)
      await page.evaluate(() => { (globalThis as any).holding = true })
      await page.click('#tab-' + tab)
    }
    const places = () => page.evaluate(s => Object.fromEntries([...document.querySelectorAll(s)].map(el => {
      const { left, top } = el.getBoundingClientRect()
      return [el.dataset.fk, [Math.round(left), Math.round(top)]]
    })), controls)
    const says = () => page.evaluate(({ panel, words }) => document.querySelector(panel).textContent.includes(words), { panel: '#panel-' + tab, words })
    await calm(1)
    const before = controls && await places()
    if (before) assert.ok(Object.keys(before).length)
    else assert.equal(await says(), false, `${tab} at ${width} px`)
    await page.evaluate(() => (globalThis as any).letGo())
    await calm(0)
    assert.ok(await says())
    if (before) {
      const after = await places()
      assert.deepEqual(Object.fromEntries(Object.keys(before).map(fk => [fk, after[fk]])), before, `${tab} at ${width} px`)
    }
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }
  await page.send('Emulation.clearDeviceMetricsOverride')
  await page.send('Page.reload')
}
// Takes answers away from the page. A read is named as the page asks for it, such as "connection inspect waiting"; one in `lost` gets no
// answer, also after a reload, and with "all" nobody is there. "answer of" before it: it is done, and only the answer is lost. Starting at
// sign-in is played, so this PC's own is never touched, and so is what a test hands in. Nothing is read by itself: each refresh is one press.
async function losing(page: Page, played: Record<string, object> = {}) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const real = fetch
    window.setInterval = () => 0
    Object.assign(window, { played: ${JSON.stringify({ logon: { registered: true }, ...played })}, lost: JSON.parse(sessionStorage.getItem('test.lost') ?? '[]'), asked: [], reading: 0, calm: 0, held: null, late: null, ended: false })
    window.fetch = async (url, init) => {
      if (ended) return new Response('', { status: 403 })
      if (url !== '/api') { if (lost.includes('all')) throw new TypeError('lost'); return real(url, init) }
      const { op, step, input } = JSON.parse(init.body), name = [op, step, input?.action].filter(Boolean).join(' ')
      asked.push(name)
      reading++
      try {
        const gone = lost.includes('all') || lost.includes(name)
        const reply = gone ? null : played[name] ? Response.json({ ok: true, value: played[name] }) : await real(url, init)
        if (held === name) {
          held = null
          reading--
          await new Promise(done => { late = done })
          reading++
        }
        if (gone || lost.includes('answer of ' + name)) throw new TypeError('lost')
        return reply
      } finally { reading-- }
    }
  }` })
  const lose = (...names: string[]) => page.evaluate(names => {
    sessionStorage.setItem('test.lost', JSON.stringify(names))
    Object.assign(globalThis, { lost: names, asked: [] })
  }, names)
  // Every answer is in, and what came is on show.
  const quiet = () => page.wait('the answers', () => {
    const w = globalThis as any
    return !w.leaving && document.querySelector('.status-card') && (w.calm = document.querySelector('#busy').hidden && w.reading === 0 ? w.calm + 1 : 0) > 4
  })
  const calm = async () => {
    await page.evaluate(() => { (globalThis as any).calm = 0 })
    await quiet()
  }
  const again = async () => {
    await press(page, 'F5', 116)
    await calm()
  }
  // As when the page reads by itself.
  const poll = async () => {
    await page.evaluate(() => { document.dispatchEvent(new CustomEvent('visibilitychange')) })
    await calm()
  }
  const reload = async () => {
    await page.evaluate(() => { (globalThis as any).leaving = true })
    await page.send('Page.reload')
    await quiet()
  }
  // How the last refresh went, and what the page says about it.
  const said = () => page.evaluate(() => [document.querySelector('#stamp').classList.contains('error'), document.querySelector('#note').textContent])
  // The next answer to `name`, or its loss, stays on its way until it is let go. It tells how things were when it was asked for.
  const hold = async (name: string) => {
    await page.evaluate(name => { Object.assign(globalThis, { held: name, late: null }) }, name)
    return { asked: () => page.wait('the held ' + name, () => !!(globalThis as any).late), arrive: async () => {
      await page.wait('the held ' + name, () => !!(globalThis as any).late)
      await page.evaluate(() => { (globalThis as any).late() })
      await calm()
    } }
  }
  await reload()
  return { lose, calm, again, poll, reload, said, hold }
}
const unread = (what: string, before = true) => [true, `Error: Could not read: ${what}.${before ? ' What was read before stays on show.' : ''}`]
// A connection whose agent asked twice for the owner's approval.
async function asking(f: Awaited<ReturnType<typeof engine>>) {
  const c = await f.connect([]), request = { action: 'policy', key: hash(c.connection).slice(0, 12) }
  const { baseline } = manageConnection('inspect', request) as Record<string, any>
  const body = { ...request, baseline, policy: { sandbox: 'workspace-write', approval: 'on-request', projects: [{ path: f.project }] } }
  const { revision } = manageConnection('preview', body) as Record<string, any>
  assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
  const call = async (name: string, args: object) => JSON.parse((await c.rpc('tools/call',
    { name, arguments: args, _meta: { 'openai/session': 'A' } })).content[0].text)
  for (const op of ['one', 'two']) await call('pc_exec', { op, program: process.execPath, args: ['--version', op] })
  return { key: request.key, call }
}
// The manager of a server with a public address.
function addressed(f: { home: string }, origin = 'https://pc.example.ts.net') {
  const file = join(f.home, 'config.json'), db = openDatabase()
  try { db.prepare('UPDATE issuer SET origin=? WHERE id=1').run(origin) } finally { db.close() }
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), publicUrl: origin }))
}
// What another window does to a connection meanwhile.
async function elsewhere(key: string, action: string, change: object) {
  const run = action === 'sync' ? manageSync : async (step: string, input: object) => manageConnection(step, input) as Record<string, any>
  const { baseline } = await run('inspect', { action: action === 'scope' ? 'details' : action, key }), body = { action, key, baseline, ...change }
  const { status, revision } = await run('preview', body)
  assert.equal(status, 'ok')
  assert.equal((await run('apply', { ...body, revision })).status, 'ok')
}
// Another window saves the settings of a server meanwhile.
async function saveServer(name: string, config: object) {
  const { revision } = ((await localMcp('list', {})).items as any[]).find(x => x.name === name) ?? {}
  assert.equal((await localMcp('save', { name, ...(revision && { revision }), config })).status, 'ok')
}
// F5 in the window on top, until what it reads is there.
async function refresh(page: Page) {
  await press(page, 'F5', 116)
  await page.wait('the window', () => !document.querySelector('dialog.is-busy'))
}
const windows = (page: Page, n: number) => page.wait(n + ' windows', n => document.querySelectorAll('dialog[open]').length === n, n)
// The blocking control says why instead of acting.
async function refused(page: Page, selector: string) {
  assert.equal(await page.wait('a blocked ' + selector, s => document.querySelector(s)?.getAttribute('aria-disabled'), selector), 'true')
  await page.click(selector)
}

test('a page whose script does not arrive is loaded again, and says so when it never does', { skip, timeout: 90000 }, t => open(t, async page => {
  const block = (urls: string[]) => page.send('Network.setBlockedURLs', { urls })
  await block(['*/dom.js'])
  await page.send('Page.reload')
  await page.wait('a first loss', () => Number(sessionStorage.getItem('ilson.start')) > 0)
  await block([])
  await page.wait('the page after the loss', () => !!document.querySelector('.status-card') && sessionStorage.getItem('ilson.start') === '0')
  await block(['*/dom.js'])
  await page.send('Page.reload')
  await page.wait('the notice', () => /불러오지 못했습니다[\s\S]*did not load/.test(document.querySelector('[role=alert].noscript')?.innerText))
  await block([])
  await page.click('[role=alert].noscript button')
  await page.wait('the page after Try again', () => !!document.querySelector('.status-card'))
}))

// The page as it stands while something it needs is still on its way, until `Fetch.disable` lets that go: its own program, or the
// session which that program asks for. The title tells which of the two it is.
async function opening(page: Page, held: '*/app.js' | '*/access') {
  await page.evaluate(() => { (globalThis as any).before = true })
  await page.send('Fetch.enable', { patterns: [{ urlPattern: held }] })
  await page.send('Page.reload')
  await page.wait('the menu', title => !('before' in globalThis) && document.title === title && !!document.querySelector('#gate'), held === '*/app.js' ? '일손 관리' : 'Ilson Manager')
}
for (const [held, what, tab, shows] of [['*/app.js', 'its program', 'skills', 'No skills yet'], ['*/access', 'its session', 'mcp', 'No MCP servers yet']] as const)
  test(`a tab pressed while the page still waits for ${what} is the one that opens`, { skip, timeout: 90000 }, t => open(t, async page => {
    await opening(page, held)
    await page.click('#tab-' + tab)
    await page.send('Fetch.disable')
    await page.wait('the pressed tab', ([tab, shows]) => document.querySelector('#tab-' + tab).getAttribute('aria-selected') === 'true' &&
      document.querySelector('#panel-' + tab).innerText.includes(shows) && document.querySelector('#server-pill').textContent.includes('running'), [tab, shows])
  }))
test('the link to the content never touches the address, which may still hold the one-use link', { skip, timeout: 90000 }, t => open(t, async page => {
  await opening(page, '*/app.js')
  assert.deepEqual(await page.evaluate(() => {
    document.querySelector('#skip').click()
    return [(globalThis as any).location.hash, document.activeElement.id]
  }), ['', 'main'])
  await page.send('Fetch.disable')
  await page.opened()
}))

test('what appears later in the top bar moves neither the status nor the refresh button', { skip, timeout: 90000 }, t => open(t, async page => {
  for (const width of [1200, 700, 560, 440, 390]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false })
    const places = await page.evaluate(width => {
      const late = ['go-madang', 'end-session', 'busy'].map(id => document.getElementById(id))
      document.getElementById('server-pill').lastChild.textContent = 'Status unknown' // the longest one
      // A phone has no room for all of them beside it.
      return [[], ...late.map(el => [el]), ...width > 420 ? [late] : []].map(shown => {
        for (const el of late) el.hidden = !shown.includes(el)
        return ['server-pill', 'refresh'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return [r.left, r.top] })
      })
    }, width)
    for (const place of places) assert.deepEqual(place, places[0], width + ' px')
  }
}))

test('the automatic start and the guide are read last and move no control, on the overview or in the settings', { skip, timeout: 90000 }, t => open(t, async page => {
  await late(page, 'server', 'logon', '#panel-server [data-fk]', 'Automatic start is on', { registered: true })
  await late(page, 'settings', 'logon', '#panel-settings [data-fk]', 'Starts the Ilson server when you sign in', { registered: true })
  // What is below the text of the guide makes room for it. The button to edit it stays.
  await late(page, 'settings', 'harnessGuide', fk('harness-guide-edit'), 'This is all the built-in guide says.')
}))

test('a screen fills once, when all that it is built from is there', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  await f.connect([])
  await late(page, 'server', 'waiting', null, 'Shut down…')
  await late(page, 'access', 'details', null, 'Connection key')
}))

test('the recent records stay at the row being read when new ones arrive', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const path = join(f.home, 'agents', 'first', 'policy-111111111111'), start = Date.now() - 200_000
  mkdirSync(path, { recursive:true })
  const record = (i: number) => JSON.stringify({ time:new Date(start + i * 1000).toISOString(), connection:'first', agent:'policy-111111111111',
    tool:'pc_exec', code:'ok', ref:'job' + i, command:'row ' + i + '\n' + 'x'.repeat(100) }) + '\n'
  writeFileSync(join(path, 'log.jsonl'), Array.from({ length:80 }, (_, i) => record(i)).join(''))
  await page.click('#tab-activity')
  await page.wait('the records', () => document.querySelectorAll('[data-list="history"] tbody tr').length === 80)
  const seen = () => {
    const list = document.querySelector('[data-list="history"]'), top = list.getBoundingClientRect().top
    const row = [...list.querySelectorAll('tbody tr')].find(r => r.innerText.includes('row 30'))
    return { rows:list.querySelectorAll('tbody tr').length, at:Math.round(row.getBoundingClientRect().top - top), focus:document.activeElement.innerText?.slice(0, 6), open:!!row.querySelector('details[open]') }
  }
  await page.evaluate(() => {
    const list = document.querySelector('[data-list="history"]'), row = [...list.querySelectorAll('tbody tr')].find(r => r.innerText.includes('row 30'))
    row.querySelector('summary').click()
    row.querySelector('summary').focus()
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 60
  })
  const before = await page.evaluate(seen)
  writeFileSync(join(path, 'log.jsonl'), Array.from({ length:83 }, (_, i) => record(i)).join(''))
  await page.wait('the new records', () => document.querySelectorAll('[data-list="history"] tbody tr').length === 83)
  const after = await page.evaluate(seen)
  // A scroll position is a whole pixel, a row's place need not be.
  assert.ok(Math.abs(after.at - before.at) <= 1, `${before.at} → ${after.at}`)
  assert.deepEqual({ ...after, at:0 }, { ...before, at:0, rows:83 })
  assert.deepEqual([before.focus, before.open], ['row 30', true])
}))

test('activity does not attribute a task to its observer or lose its caller filter on translation',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect([])
    const key = hash(c.connection).slice(0, 12)
    const request = { key, action:'policy' }
    const baseline = (manageConnection('inspect', request) as {baseline:string}).baseline
    const body = { ...request, baseline, policy:{ sandbox:'danger-full-access', approval:'never',
      projects:[{path:f.project}] } }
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

test('the activity of one agent is apart from an agent of the same name on another connection, running tasks too',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const [first, second] = [await f.connect(), await f.connect()]
    for (const c of [first, second]) await (await c.add('worker')).ok('pc_exec', long('long'))
    const shown = (heading: string, count: string, connections: string[]) => page.wait(`${heading} ${count}`, ([id, count, connections]) => {
      const card = document.querySelector(`[aria-labelledby="${id}"]`)
      return card?.querySelector('h2').innerText.includes(count) &&
        String([...card.querySelectorAll('tbody tr')].map(r => r.cells[1].textContent).sort()) === connections
    }, [heading, count, String(connections)])
    await access(page, first.connection)
    await page.click(fk('grant-activity:worker'))
    await shown('his-h', '1 of the latest 2', [first.label])
    await shown('run-h', '1 of 2 tasks', [first.label])
    await page.click(fk('clear-running'))
    await shown('run-h', '2 tasks', [first.label, second.label])
    const agents = await page.evaluate(() => [...document.querySelector('[data-fk="filter-agent"]').options].map(o => o.textContent))
    assert.deepEqual(agents, ['All agents', 'worker · ' + first.label, 'worker · ' + second.label])
    await page.evaluate(name => {
      const s = document.querySelector('[data-fk="filter-agent"]')
      s.value = [...s.options].find(o => o.textContent === name).value
      s.dispatchEvent(new Event('change'))
    }, agents[2])
    await shown('his-h', '1 of the latest 2', [second.label])
    await shown('run-h', '1 of 2 tasks', [second.label])
  }))

test('a home used in local mode asks for a public address, to which its connections move',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    await f.connect()
    f.http.close()
    f.http.closeAllConnections()
    await f.closed
    await page.click('#refresh')
    await page.wait('English local-home recovery', () => document.querySelector('.status-card')?.textContent.includes('move the connections'))
    await page.click('#tab-settings')
    await page.wait('language selector', () => !!document.querySelector('#lang'))
    await page.evaluate(() => { const s = document.querySelector('#lang'); s.value = 'ko'; s.dispatchEvent(new Event('change')) })
    await page.click('#tab-server')
    await page.wait('Korean local-home recovery', () => document.querySelector('.status-card')?.textContent.includes('연결을 옮기세요'))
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

test('a folder typed for a grant counts without its own button: closing asks first, a review takes it in',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect(), inner = join(f.project, 'inner'), quiet = 'dialog[open] .sheet-actions .btn.quiet'
    await c.add('worker')
    mkdirSync(inner)
    await access(page, c.connection)
    await page.click(fk('grant-edit:worker'))
    await page.wait('the folder box', s => document.querySelector(s), fk('path'))
    await type(page, fk('path'), inner)
    await page.click(quiet)
    await page.wait('the question', () => document.querySelectorAll('dialog[open]').length === 2)
    await page.click(quiet)
    await page.click(fk('grant-review'))
    await page.wait('the typed folder in the review', path => document.querySelector('dialog[open] .compare .next')?.innerText.includes(path), inner)
  }))

test('an expired grant leads to what works: a reset before an edit, or a new agent ID once its folder is gone',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect([])
    for (const name of ['kept', 'lost']) {
      mkdirSync(join(f.project, name))
      await c.add(name, [], join(f.project, name))
    }
    const db = openDatabase()
    db.exec('UPDATE grants SET expires=created+1')
    db.close()
    renameSync(join(f.project, 'lost'), join(f.project, 'moved'))
    await access(page, c.connection)
    for (const [name, can] of [['kept', 'can'], ['lost', 'cannot']] as const)
      await page.wait(name + ' ' + can, ([row, text]) => document.querySelector(row)?.innerText.includes(text), [`tr:has(${fk('grant-edit:' + name)})`, `Expired (${can} be reset)`])
    for (const [control, wanted] of [['edit:kept', /Use “Reset time…” first/], ['edit:lost', /“Retire…”, then grant a new agent ID/], ['renew:lost', /“Retire…”, then grant a new agent ID/]] as const) {
      await refused(page, fk('grant-' + control))
      assert.match(await page.evaluate(() => document.querySelector('#note').textContent), wanted)
    }
    await page.click(fk('grant-renew:kept'))
    await page.wait('the reset', () => document.querySelector('dialog[open] fieldset'))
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

test('skills whose origin changed are marked and updated together, and losing edits needs its own consent',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const root = join(f.root, 'offered'), names = ['edited', 'newer', 'plain']
    const put = (folder: string, name: string, text: string) => {
      mkdirSync(join(folder, name), { recursive: true })
      writeFileSync(join(folder, name, 'SKILL.md'), `---\nname: ${name}\ndescription: An example.\n---\n${text}`)
    }
    const copy = (name: string) => readFileSync(join(f.home, 'skills', name, 'SKILL.md'), 'utf8').split('---\n')[2]
    for (const name of names) put(root, name, 'One.')
    await page.click('#tab-skills')
    await page.click(fk('skills-add'))
    await page.wait('the folder box', s => document.querySelector(s), fk('root'))
    await page.evaluate(({ box, root }) => {
      const input = document.querySelector(box)
      input.value = root
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, { box: fk('root'), root })
    await page.click(fk('list-skills'))
    for (const name of names) await page.click(fk('skill:' + name))
    await page.click(fk('build-review'))
    await page.click(agree)
    await page.click('dialog[open] .sheet-actions .primary')
    await until(() => existsSync(join(f.home, 'skills', 'plain', 'SKILL.md')))
    await page.wait('the result', () => document.querySelector('dialog[open] .review-head')?.textContent.includes('Skills installed'))
    await page.click('dialog[open] .sheet-actions .primary')
    await closed(page)
    assert.equal(await page.evaluate(s => !!document.querySelector(s), fk('skills-update-all')), false)

    put(root, 'newer', 'Two.')
    put(root, 'edited', 'Two.')
    put(join(f.home, 'skills'), 'edited', 'Mine.')
    // The switches act at once, and the comparison with the originals comes after the list.
    await late(page, 'skills', 'origins', '.res-toolbar [data-fk], .res-list [data-fk]', '2 skills have a newer origin.')
    await page.click('#tab-skills')
    await page.wait('the update note', s => document.querySelector(s), fk('skills-update-all'))
    const marks = () => Object.fromEntries([...document.querySelectorAll('.res-skills tbody tr')].map(r =>
      [r.querySelector('.res-name').textContent, [...r.querySelectorAll('.badge, .res-update')].map(b => b.textContent)]))
    // The page can have read the folders between two of the changes above.
    await page.wait('both marks', () => /Edited on this PC/.test(document.querySelector('.res-skills tbody')?.textContent))
    assert.deepEqual(await page.evaluate(marks), { edited: ['Edited on this PC', 'Update…'], newer: ['Update…'], plain: [] })

    // One skill without edits: straight to the review of what changes, with one consent.
    const consents = () => document.querySelectorAll('dialog[open] label.consent').length
    await page.click(fk('skill-newer:newer'))
    assert.match(await page.wait('the review', () => document.querySelector('dialog[open] pre.code')?.textContent), /^Changed +SKILL\.md$/)
    assert.equal(await page.evaluate(consents), 1)
    await page.click(agree)
    await page.click('dialog[open] .sheet-actions .primary')
    await until(() => copy('newer') === 'Two.')
    await page.wait('the result', () => document.querySelector('dialog[open] .review-head')?.textContent.includes('Skills updated'))
    await page.click('dialog[open] .sheet-actions .primary')
    await closed(page)
    assert.equal(copy('edited'), 'Mine.')

    // The rest: the edited copy names itself in a second consent, and nothing happens before both are given.
    await page.click(fk('skills-update-all'))
    await page.wait('the review', () => document.querySelector('dialog[open] pre.code'))
    assert.equal(await page.evaluate(consents), 2)
    await page.click(agree)
    await refused(page, 'dialog[open] .sheet-actions .danger-filled')
    assert.equal(copy('edited'), 'Mine.')
    await page.click('dialog[open] label.consent:has(+ label.consent)')
    await page.click('dialog[open] .sheet-actions .danger-filled')
    await until(() => copy('edited') === 'Two.')
    await page.wait('the result', () => document.querySelector('dialog[open] .review-head')?.textContent.includes('Skills updated'))
    await page.click('dialog[open] .sheet-actions .primary')
    await closed(page)
    await page.wait('no marks', () => !document.querySelector('.res-skills .badge') && !document.querySelector('[data-fk="skills-update-all"]'))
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

test('servers of one namespace name each other in the list, on their page and in the settings of a connection',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const server = { command: process.execPath, args: ['server.mjs'], cwd: f.root, namespace: 'shared' }
    writeFileSync(join(f.home, 'mcp.json'), JSON.stringify({ mcpServers: { alpha: server, beta: server } }))
    const c = await f.connect([])
    await page.click('#tab-mcp')
    const shows = (text: string, inside: string) => page.wait(text, ([text, inside]) =>
      document.querySelector(inside)?.innerText.includes(text), [text, inside])
    await shows('Same namespace: beta', `tr:has(${fk('mcp-open:alpha')})`)
    await page.click(fk('mcp-open:beta'))
    await shows('the same namespace (shared) as alpha', 'dialog[open]')
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await closed(page)
    await access(page, c.connection)
    await page.click(fk('sync-open'))
    await shows('Follow global · 0 now', fk('sync-group:mcp'))
    await page.click(fk('sync-mcp:custom'))
    await shows('Same namespace as beta', fk('sync-group:mcp'))
  }))

test('the guide saved in another window is shown next to the draft, and only a choice made then replaces either', { skip, timeout: 90000 }, t => open(t, async page => {
  const saved = () => manageHarnessGuide('inspect').text
  const elsewhere = (text: string) => assert.equal(manageHarnessGuide('apply', { text, baseline: manageHarnessGuide('inspect').baseline }).status, 'ok')
  const area = fk('guide-area'), save = fk('guide-save'), reset = fk('guide-reset')
  const draft = () => page.evaluate(s => document.querySelector(s)?.value, area)
  const shows = (text: string) => page.wait('the text saved now', text => !document.querySelector('dialog.is-busy') &&
    [...document.querySelectorAll('dialog[open] pre')].some(el => el.checkVisibility() && el.textContent === text), text)
  elsewhere('First text.')
  await page.click('#tab-settings')
  await page.click(fk('harness-guide-edit'))
  await page.wait('the editor', s => document.querySelector(s), area)
  await type(page, area, 'My draft.')
  elsewhere('Their text.')
  await page.click(save)
  await shows('Their text.')
  // The second press of a double click comes before anybody can have read that.
  await page.evaluate(s => document.querySelector(s).click(), save)
  assert.deepEqual([saved(), await draft()], ['Their text.', 'My draft.'])

  // F5 reads the saved text again and leaves the draft alone. So does a refused return to the built-in guide.
  elsewhere('Third text.')
  await refresh(page)
  await shows('Third text.')
  assert.equal(await draft(), 'My draft.')
  elsewhere('Fourth text.')
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await page.click(reset)
  await windows(page, 2)
  await page.click('dialog[open] .danger-filled')
  await shows('Fourth text.')
  assert.deepEqual([saved(), await draft()], ['Fourth text.', 'My draft.'])

  // Either text can be taken: the one saved elsewhere, or then mine.
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await page.click(fk('guide-take'))
  await windows(page, 2)
  await page.click('dialog[open] .danger-filled')
  await windows(page, 1)
  assert.equal(await draft(), 'Fourth text.')
  // Without a change of its own the window follows what is saved.
  elsewhere('Fifth text.')
  await refresh(page)
  assert.equal(await draft(), 'Fifth text.')
  await type(page, area, 'My draft.')
  elsewhere('Sixth text.')
  await refresh(page)
  await shows('Sixth text.')
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await page.click(save)
  await closed(page)
  assert.equal(saved(), 'My draft.')
  await page.wait('the saved guide on the screen', () => document.querySelector('#panel-settings .guide-text').textContent === 'My draft.' && /The guide is saved/.test(document.querySelector('#note').textContent))
}))

test('what is on names the connections that leave it out instead of claiming every connection', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  mkdirSync(join(f.home, 'skills', 'notes'), { recursive: true })
  writeFileSync(join(f.home, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: An example.\n---\nText.')
  const server = { command: process.execPath, args: ['server.mjs'], cwd: f.root }
  writeFileSync(join(f.home, 'mcp.json'), JSON.stringify({ mcpServers: { files: server, broken: { ...server, command: join(f.root, 'missing.exe') } } }))
  const [a, b] = [await f.connect([]), await f.connect([])], policy = { sandbox: 'workspace-write', approval: 'on-request', projects: [{ path: f.project }] }
  const change = (c: typeof a, action: string, value: object) => elsewhere(hash(c.connection).slice(0, 12), action, value)
  const sync = { skillMode: 'default', mcpMode: 'default', excludeSkills: [], excludeMcp: [], harness: 'default' }
  for (const c of [a, b]) await change(c, 'policy', { policy })
  const { lose, calm } = await losing(page)
  // The window of an item, opened from its list.
  const use = async (tab: string, name: string) => {
    await page.click('#tab-' + tab)
    await calm()
    await page.click(fk((tab === 'mcp' ? 'mcp-open:' : 'skill-open:') + name))
    return again()
  }
  const again = async () => {
    await refresh(page)
    return page.evaluate(() => [...document.querySelectorAll('dialog[open] .facts dt')].find(el => el.textContent === 'Use').nextElementSibling.innerText.replace(/\s+/g, ' '))
  }
  const every = 'On · applies to every connection'
  assert.equal(await use('skills', 'notes'), every)
  await change(b, 'sync', { ...sync, skillMode: 'custom', excludeSkills: ['notes'], mcpMode: 'off' })
  assert.equal(await again(), `On · left out on 1 connection: ${b.label}`)
  await change(a, 'policy', { policy: null })
  assert.equal(await again(), `On · left out on 2 connections: ${a.label} (agent policy off), ${b.label}`)
  await change(a, 'policy', { policy })
  await lose('connection inspect exceptions')
  await again()
  assert.match(await page.evaluate(() => document.querySelector('dialog[open] .sheet-note').textContent), /Could not read: the exceptions by connection\./)
  await lose()
  await press(page, 'Escape', 27)
  await closed(page)

  // A switch says what it did, too.
  for (const n of [0, 1]) {
    await page.click(`label:has(> ${fk('skill-on:notes')})`)
    await page.wait('the switch', n => document.querySelector('[data-fk="skill-on:notes"]')?.checked === !!n && document.querySelector('#busy').hidden, n)
  }
  assert.equal(await page.evaluate(() => document.querySelector('#note').textContent), `✓ Turned on notes. It applies automatically. Connections with exceptions stay as they are: ${b.label}.`)

  assert.equal(await use('mcp', 'files'), `On · left out on 1 connection: ${b.label}`)
  await change(b, 'sync', { ...sync })
  assert.equal(await again(), every)
  await press(page, 'Escape', 27)
  await closed(page)
  assert.equal(await use('mcp', 'broken'), 'On · not applied until it is fixed')
}))

test('F5 in the window for folders and access reads them again and keeps what is being changed', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const [mine, theirs, typed] = ['mine', 'theirs', 'typed'].map(name => join(f.root, name)) as [string, string, string]
  for (const path of [mine, theirs, typed]) mkdirSync(path)
  const c = await f.connect([]), key = hash(c.connection).slice(0, 12), box = 'dialog[open] input[data-fk^="folder-input"]'
  const shown = () => page.evaluate(box => {
    const d = document.querySelector('dialog[open]')
    return { folders: [...d.querySelectorAll('.folder-list .mono')].map(el => el.textContent), typed: d.querySelector(box).value,
      write: d.querySelector('[data-fk="write"]').checked, commands: d.querySelector('[data-fk^="commands-"]:checked').dataset.fk }
  }, box)
  await access(page, c.connection)
  await page.click(fk('scope'))
  await page.wait('the folders', s => document.querySelector(s), box)
  // Untouched, the window follows what is saved.
  await elsewhere(key, 'scope', { folders: [f.project], write: true, commands: 'none' })
  await refresh(page)
  assert.deepEqual(await shown(), { folders: [f.project], typed: '', write: true, commands: 'commands-none' })

  await type(page, box, mine)
  await page.click('dialog[open] [data-fk$="-add"]')
  await page.click(`dialog[open] label:has(${fk('commands-named')})`)
  await type(page, box, typed)
  await elsewhere(key, 'scope', { folders: [f.project, theirs], write: false, commands: 'none' })
  await refresh(page)
  // Mine stays, theirs comes in, and what only they changed is as they left it.
  const kept = { folders: [f.project, mine, theirs], typed, write: false, commands: 'commands-named' }
  assert.deepEqual(await shown(), kept)
  await page.wait('the words', () => document.querySelector('dialog[open] .sheet-note').textContent === 'Read again. What you were changing is still here.')

  // The same after a review that came too late.
  await elsewhere(key, 'scope', { folders: [f.project], write: false, commands: 'none' })
  await page.click('dialog[open] .sheet-actions .primary')
  await page.wait('the refusal', () => document.querySelector('dialog[open] .sheet-note').className.includes('error') && !document.querySelector('dialog.is-busy'))
  assert.deepEqual(await shown(), { ...kept, folders: [f.project, mine, typed], typed: '' })
  await page.click('dialog[open] .sheet-actions .primary')
  await page.wait('the review', s => document.querySelector(s), agree)
  // Closing asks before that is lost.
  await press(page, 'Escape', 27)
  await windows(page, 2)
}))

test('F5 in the per-connection settings and in the policy reads them again and keeps what is being changed', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  for (const name of ['one', 'two']) {
    mkdirSync(join(f.home, 'skills', name), { recursive: true })
    writeFileSync(join(f.home, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: An example.\n---\nText.`)
  }
  const second = join(f.root, 'second'), c = await f.connect([]), key = hash(c.connection).slice(0, 12)
  mkdirSync(second)
  const on = (...names: string[]) => page.evaluate(names => names.map((s: string) => { const el: any = document.querySelector(s); return el.checked ?? el.getAttribute('aria-pressed') === 'true' }), names.map(fk))
  const sync = { skillMode: 'default', mcpMode: 'default', excludeSkills: [], excludeMcp: [] }
  await access(page, c.connection)
  await page.click(fk('sync-open'))
  await page.wait('the settings', s => document.querySelector(s), fk('sync-skills:custom'))
  await page.click(fk('sync-skills:custom'))
  await page.click(`dialog[open] label:has(${fk('sync-skill:one')})`)
  await elsewhere(key, 'sync', { ...sync, harness: 'off' })
  await refresh(page)
  assert.deepEqual(await on('sync-skills:custom', 'sync-skill:one', 'sync-skill:two', 'sync-harness:off'), [true, false, true, true])
  await elsewhere(key, 'sync', { ...sync, harness: 'on' })
  await page.click(fk('sync-review'))
  await page.wait('the refusal', () => document.querySelector('dialog[open] .sheet-note').className.includes('error') && !document.querySelector('dialog.is-busy'))
  assert.deepEqual(await on('sync-skills:custom', 'sync-skill:one', 'sync-skill:two', 'sync-harness:on'), [true, false, true, true])
  await press(page, 'Escape', 27)
  await windows(page, 2)
  await page.click('dialog[open] .danger-filled')
  await closed(page)

  const policy = (approval: string, ...paths: string[]) => elsewhere(key, 'policy', { policy: { sandbox: 'workspace-write', approval, projects: paths.map(path => ({ path })) } })
  await policy('on-request', f.project)
  await page.click('#refresh')
  await page.wait('the policy', () => document.querySelector('.policy-tags'))
  await page.click(fk('policy-open'))
  await page.wait('the modes', s => document.querySelector(s), fk('preset:auto'))
  const paths = () => page.evaluate(() => [...document.querySelectorAll('dialog[open] .project-path .mono')].map(el => el.textContent))
  await policy('never', f.project)
  await refresh(page)
  assert.deepEqual(await on('preset:auto'), [false])
  await page.click(`dialog[open] label:has(${fk('preset:read')})`)
  await policy('never', f.project, second)
  await refresh(page)
  assert.deepEqual([await on('preset:read'), await paths()], [[true], [f.project, second]])
}))

test('F5 in the memo keeps the text being written, and in the server settings asks before it is lost', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect([]), key = hash(c.connection).slice(0, 12)
  const note = () => page.evaluate(() => document.querySelector('dialog[open] .sheet-note').textContent)
  const value = (s: string) => page.evaluate(s => document.querySelector(s).value, s)
  const memo = (before: string, memo: string) => {
    const { revision } = manageConnection('preview', { action: 'memo', key, before, memo }) as { revision: string }
    assert.equal(manageConnection('apply', { action: 'memo', key, before, memo, revision }).status, 'ok')
  }
  await access(page, c.connection)
  await page.click(fk('memo-edit'))
  memo('', 'first')
  await refresh(page)
  assert.equal(await value(fk('memo')), 'first')
  await type(page, fk('memo'), 'mine')
  memo('first', 'theirs')
  await refresh(page)
  assert.equal(await value(fk('memo')), 'mine')
  assert.equal(await note(), 'The memo saved now: theirs\nSaving replaces it with yours.')
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await page.click('dialog[open] .sheet-actions .primary')
  await closed(page)
  assert.match(JSON.stringify(manageConnection('inspect', { action: 'details', key })), /"memo":"mine"/)

  const save = (args: string[]) => saveServer('plain', { command: process.execPath, args, cwd: f.root })
  await save(['one.mjs'])
  await page.click('#tab-mcp')
  await page.click(fk('mcp-open:plain'))
  await page.click(fk('mcp-edit'))
  await page.wait('the form', s => document.querySelector(s), fk('edit-args'))
  await save(['two.mjs'])
  await refresh(page)
  assert.equal(await value(fk('edit-args')), 'two.mjs')
  await type(page, fk('edit-args'), 'mine.mjs')
  await save(['three.mjs'])
  await press(page, 'F5', 116)
  await windows(page, 2)
  await page.evaluate(() => [...document.querySelectorAll('dialog[open]')].at(-1).querySelector('.sheet-actions .btn').click())
  await windows(page, 1)
  assert.equal(await value(fk('edit-args')), 'mine.mjs')
  await press(page, 'F5', 116)
  await windows(page, 2)
  await page.click('dialog[open] .danger-filled')
  await page.wait('the saved settings', s => document.querySelector(s).value === 'three.mjs', fk('edit-args'))
}))

test('the server editor goes on with what is typed when its settings cannot be read again, and asks only before that is lost', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { lose, calm } = await losing(page), told: Record<string, unknown> = {}, save = (args: string) => saveServer('plain', { command: process.execPath, args: [args], cwd: f.root })
  const asks = () => page.evaluate(() => document.querySelectorAll('dialog[open]').length > 1)
  // Whether it asks first, and then what it holds and says.
  const now = async () => {
    const asked = await asks()
    if (asked) await page.click('dialog[open] .danger-filled')
    await calm()
    return [asked, await page.evaluate(s => document.querySelector(s).value, fk('edit-args')), await says(page, 'dialog[open] .sheet-note')]
  }
  const again = async () => { await press(page, 'F5', 116); await calm(); return now() }
  const pressed = async () => {
    await page.click(fk('edit-save'))
    await calm()
    if (await asks()) await page.click('dialog[open] .primary')
    return now()
  }
  await save('one.mjs')
  await page.click('#tab-mcp')
  await go(page, 'mcp-open:plain', 'mcp-edit')
  await calm()
  await type(page, fk('edit-args'), 'mine.mjs')
  await save('two.mjs')
  await lose('mcp get')
  told['not read'] = await again()
  await lose()
  told['then saved'] = await pressed()
  told['then read'] = await again()
  // The text that is saved now is their own.
  await type(page, fk('edit-args'), 'mine.mjs')
  await lose('answer of mcp save')
  await pressed()
  await lose()
  told['in doubt, then read'] = await again()
  assert.deepEqual(told, { 'not read': [false, 'mine.mjs', 'Error: The connection is lost, so it cannot be saved now. Run Ilson.exe in the Ilson folder, then come back to this tab. What you entered stays here.'],
    'then saved': [false, 'mine.mjs', 'Error: Not saved: the settings file changed after it was read. Copy your edits, then press F5 to read it again.'], 'then read': [true, 'two.mjs', ''],
    'in doubt, then read': [false, 'mine.mjs', 'Error: What you pressed before may have been applied. Check what is saved now.'] })
}))

test('another way to connect is on show as soon as it is chosen, with what is typed, also while nobody answers', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { lose, calm } = await losing(page), told: unknown[] = [], address = 'dialog[open] ' + fk('address')
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  await page.click('#tab-settings')
  await calm()
  await go(page, 'address')
  await calm()
  await go(page, 'way:own')
  await calm()
  await type(page, address, 'https://mine.example.com')
  await lose('connection inspect inspect')
  for (const way of ['cloudflare', 'openai', 'own']) {
    await page.click(fk('way:' + way))
    await calm()
    told.push(await page.evaluate(address => [document.querySelector('[name="address-way"]:checked').value,
      document.querySelector('dialog[open] .sheet-body').innerText.match(/service address of the tunnel|connection out to OpenAI|have to reach/)?.[0], document.querySelector(address)?.value], address))
  }
  assert.deepEqual(told, [['cloudflare', 'service address of the tunnel', 'https://mine.example.com'], ['openai', 'connection out to OpenAI', null], ['own', 'have to reach', 'https://mine.example.com']])
}))

test('F5 keeps what is typed in the other windows too', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { connection } = await f.connect([])
  async function keeps(button: string, name: string, text: string) {
    const field = `dialog[open] ${fk(name)}`
    await page.click(fk(button))
    await page.wait('the form of ' + button, s => document.querySelector(s) && !document.querySelector('dialog.is-busy'), field)
    await type(page, field, text)
    await refresh(page)
    assert.equal(await page.evaluate(s => document.querySelector(s)?.value, field), text, button)
    // Some ask before that is lost.
    await press(page, 'Escape', 27)
    await page.evaluate(() => [...document.querySelectorAll('dialog[open]')][1]?.querySelector('.sheet-actions .btn:last-child').click())
    await closed(page)
  }
  await access(page, connection)
  await keeps('rename', 'name', 'other')
  await keeps('grant', 'agent', 'other')
  await keeps('trust', 'trust-path', f.root)
  await page.click('#tab-settings')
  await keeps('oauth', 'oauth-url', 'https://example.com/mcp')
}))

test('F5 in the window of a skill or a server reads it again, and says when it is gone', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const folder = join(f.home, 'skills', 'notes'), skill = (text: string) => writeFileSync(join(folder, 'SKILL.md'), `---\nname: notes\ndescription: ${text}\n---\nText.`)
  const server = { command: process.execPath, args: ['server.mjs'], cwd: f.root }
  const says = (words: string) => page.wait(words, words => document.querySelector('dialog[open]').innerText.includes(words) && !document.querySelector('dialog.is-busy'), words)
  mkdirSync(folder, { recursive: true })
  skill('The first words.')
  assert.equal((await localMcp('save', { name: 'plain', config: server })).status, 'ok')
  await page.click('#tab-skills')
  await page.click(fk('skill-open:notes'))
  await says('The first words.')
  skill('Other words.')
  await refresh(page)
  await says('Other words.')
  renameSync(join(folder, 'SKILL.md'), join(folder, 'other.md'))
  await refresh(page)
  await says('SKILL.md is missing or cannot be read.')
  renameSync(folder, join(f.root, 'notes'))
  await refresh(page)
  await says('It is no longer on the list')
  await page.click('dialog[open] .sheet-actions .btn')
  await closed(page)

  await page.click('#tab-mcp')
  await page.click(fk('mcp-open:plain'))
  await says('server.mjs')
  const { revision } = ((await localMcp('list', {})).items as any[])[0]
  assert.equal((await localMcp('save', { name: 'plain', revision, config: { ...server, args: ['other.mjs'] } })).status, 'ok')
  await refresh(page)
  await says('other.mjs')
  writeFileSync(join(f.home, 'mcp.json'), JSON.stringify({ mcpServers: {} }))
  await refresh(page)
  await says('It is no longer on the list')
}))

test('a skill that is a link to a folder is called that wherever it is listed, and nothing blames its document', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const elsewhere = join(f.root, 'elsewhere'), link = join(f.home, 'skills', 'linked'), why = 'A linked folder is not used. Copy the folder in instead.'
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: linked\ndescription: An example.\n---\nText.')
  mkdirSync(join(f.home, 'skills'))
  symlinkSync(elsewhere, link, 'junction')
  const c = await f.connect(), seen: Record<string, string> = {}
  const text = (selector: string) => page.wait(selector, s => document.querySelector(s)?.innerText.replace(/\s+/g, ' '), selector)
  await page.click('#tab-skills')
  seen.list = await text(`tr:has(${fk('skill-open:linked')})`)
  assert.equal(await page.evaluate(s => document.querySelector(s).title, `label:has(> ${fk('skill-on:linked')})`), why)
  // Its folder cannot be opened from here, and the button says why instead of asking for it.
  await refused(page, fk('skill-folder:linked'))
  assert.equal(await page.evaluate(() => document.querySelector('#note').textContent), why)
  await page.click(fk('skill-open:linked'))
  seen.window = await text('dialog[open]')
  for (const control of ['skill-toggle', 'skill-folder']) {
    await page.evaluate(() => { document.querySelector('dialog[open] .sheet-note').textContent = '' })
    await refused(page, 'dialog[open] ' + fk(control))
    assert.equal(await text('dialog[open] .sheet-note'), why, control)
  }
  await press(page, 'Escape', 27)
  await closed(page)
  await access(page, c.connection)
  await page.click(fk('sync-open'))
  await page.wait('the settings', s => document.querySelector(s), fk('sync-skills:custom'))
  await page.click(fk('sync-skills:custom'))
  seen.settings = await text(fk('sync-group:skills'))
  await page.click(fk('sync-skills:default'))
  await press(page, 'Escape', 27)
  await closed(page)
  await page.click(fk('sub-tools'))
  seen.share = await text(`label:has(> ${fk('local-skill:linked')})`)
  for (const [where, words] of Object.entries(seen)) {
    assert.ok(words.includes(why), where + ': ' + words)
    assert.doesNotMatch(words, /SKILL\.md|settings cannot be read|made on this PC/i, where)
  }

  // A copy of the folder in place of the link works, after a refresh.
  rmdirSync(link)
  cpSync(elsewhere, link, { recursive: true })
  await page.click('#tab-skills')
  await page.click('#refresh')
  await page.wait('a usable skill', s => document.querySelector(s)?.checked, fk('skill-on:linked'))
  assert.ok(existsSync(join(elsewhere, 'SKILL.md')))
}))

test('a server whose program is gone says so wherever it is listed, not that its settings cannot be read', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  writeFileSync(join(f.home, 'mcp.json'), JSON.stringify({ mcpServers: { gone: { command: join(f.root, 'gone.exe'), args: [], cwd: f.root } } }))
  const c = await f.connect(), seen: Record<string, string> = {}
  const text = (selector: string) => page.wait(selector, s => document.querySelector(s)?.innerText.replace(/\s+/g, ' '), selector)
  await page.click('#tab-mcp')
  seen.list = await page.wait('the row', s => document.querySelector(s)?.title, `tr:has(${fk('mcp-open:gone')}) .badge.danger`)
  await page.click(fk('mcp-open:gone'))
  seen.window = await text('dialog[open]')
  await press(page, 'Escape', 27)
  await closed(page)
  await access(page, c.connection)
  await page.click(fk('sync-open'))
  await page.wait('the settings', s => document.querySelector(s), fk('sync-mcp:custom'))
  await page.click(fk('sync-mcp:custom'))
  seen.settings = await text(fk('sync-group:mcp'))
  await page.click(fk('sync-mcp:default'))
  await press(page, 'Escape', 27)
  await closed(page)
  await page.click(fk('sub-tools'))
  seen.share = await text(`label:has(> ${fk('local-mcp:gone')})`)
  const why = 'The settings cannot be read, or a required value, the program or its folder is missing.'
  assert.deepEqual(Object.entries(seen).filter(([, words]) => !words.includes(why)), [])
}))

test('F5 reads the list to share from on a connection again, and keeps what is picked there', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const skill = (name: string) => {
    mkdirSync(join(f.home, 'skills', name), { recursive: true })
    writeFileSync(join(f.home, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: An example.\n---\nText.`)
  }
  skill('one')
  const c = await f.connect(), { lose, calm, again, said } = await losing(page)
  const shown = () => page.evaluate(() => [...document.querySelectorAll('[data-fk^="local-skill:"], [data-fk^="local-mcp:"]')].map(el => el.dataset.fk + ' ' + el.checked))
  await access(page, c.connection)
  await page.click(fk('sub-tools'))
  await page.wait('the list', s => document.querySelector(s), fk('local-skill:one'))
  await page.click(`label:has(> ${fk('local-skill:one')})`)
  skill('two')
  assert.equal((await localMcp('save', { name: 'files', config: { command: process.execPath, args: ['server.mjs'], cwd: f.root } })).status, 'ok')
  await calm()
  await again()
  assert.deepEqual(await shown(), ['local-skill:one true', 'local-skill:two false', 'local-mcp:files false'])
  for (const [read, words] of [['skills list', 'the list of skills'], ['mcp list', 'the list of MCP servers']]) {
    await lose(read!)
    await again()
    assert.deepEqual([await shown(), await said()], [['local-skill:one true', 'local-skill:two false', 'local-mcp:files false'], unread(words!)])
  }
}))

test('the server editor keeps arguments it was not asked to change, and its Close button asks before it drops edits',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const server = { command: process.execPath, args: ['server.mjs', '--label', ' A ', ''], cwd: f.root }
    assert.equal((await localMcp('save', { name: 'plain', config: server })).status, 'ok')
    const saved = () => JSON.parse(readFileSync(join(f.home, 'mcp.json'), 'utf8')).mcpServers.plain
    const sheets = (n: number) => page.wait(n + ' sheets', n => document.querySelectorAll('dialog[open]').length === n, n)
    async function edit() {
      await page.click(fk('mcp-open:plain'))
      await page.click(fk('mcp-edit'))
      await page.wait('the form', s => document.querySelector(s), fk('edit-program'))
    }
    await page.click('#tab-mcp')
    await edit()
    await page.click(fk('edit-home:true'))
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await sheets(2)
    // Keep editing, then save: only the folder has changed.
    await page.evaluate(() => [...document.querySelectorAll('dialog[open]')].at(-1).querySelector('.sheet-actions .btn').click())
    await sheets(1)
    await page.click(fk('edit-save'))
    await sheets(2)
    await page.click('dialog[open] .sheet-actions .primary')
    await until(() => saved().isolated_home === false)
    assert.deepEqual(saved(), { ...server, isolated_home: false })
    await closed(page)
    await edit()
    await page.evaluate(s => {
      const area = document.querySelector(s)
      area.value += '\n --more '
      area.dispatchEvent(new Event('input', { bubbles: true }))
    }, fk('edit-args'))
    await page.click(fk('edit-save'))
    await sheets(2)
    await page.click('dialog[open] .sheet-actions .primary')
    await until(() => saved().args.length === 5)
    assert.deepEqual(saved().args, [...server.args, '--more'])
  }))

test('a policy changed elsewhere shows on the connection that is open', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect([]), request = { key: hash(c.connection).slice(0, 12), action: 'policy' }
  const set = (approval: string) => {
    const { baseline } = manageConnection('inspect', request) as { baseline: string }
    const body = { ...request, baseline, policy: { sandbox: 'workspace-write', approval, projects: [{ path: f.project }] } }
    const { revision } = manageConnection('preview', body) as { revision: string }
    assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
  }
  const shown = () => page.evaluate(() => document.querySelector('.policy-tags')?.textContent)
  // Only a policy sends the AGENTS.md files.
  const sent = async (words: string) => {
    await page.click(fk('sent-open'))
    const text = await page.wait('what it receives', () => document.querySelector('#sent-tool') && document.querySelector('dialog[open]').innerText)
    await page.click('dialog[open] .sheet-actions .primary')
    await closed(page)
    assert.deepEqual(text.match(/AGENTS\.md files (come|are not)/g), [words])
  }
  await access(page, c.connection)
  await sent('AGENTS.md files are not')
  set('never')
  await page.click('#refresh')
  await page.wait('the policy', () => document.querySelector('.policy-tags'))
  await sent('AGENTS.md files come')
  const before = await shown()
  set('always')
  await page.wait('the new policy', before => document.querySelector('.policy-tags') && document.querySelector('.policy-tags').textContent !== before, before)
}))

test('a policy whose work folder was replaced says that every call is refused, until the new folder is reviewed',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect([]), request = { key: hash(c.connection).slice(0, 12), action: 'policy' }
    const { baseline } = manageConnection('inspect', request) as { baseline: string }
    const body = { ...request, baseline, policy: { sandbox: 'read-only', approval: 'never', projects: [{ path: f.project }] } }
    const { revision } = manageConnection('preview', body) as { revision: string }
    assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
    const call = async () => JSON.parse((await c.rpc('tools/call', { name: 'pc_read', arguments: { path: '.' } })).content[0].text)
    assert.equal((await call()).error, undefined)
    renameSync(f.project, f.project + '-moved')
    mkdirSync(f.project)
    assert.equal((await call()).error.code, 'denied')
    await access(page, c.connection)
    const warned = (inside: string) => page.wait('the warning in ' + inside, ([inside, path]) => {
      const text = document.querySelector(inside + ' .note.danger')?.innerText
      return text?.includes('Every call on this connection is refused') && text.includes(path)
    }, [inside, f.project])
    await warned(fk('policy-card'))
    await page.click(fk('policy-open'))
    await warned('dialog[open]')
    // The path is the same as before, yet there is something to review.
    await page.click(fk('policy-review'))
    await page.wait('the folder in the review', path => document.querySelector('dialog[open] .policy-changes')?.innerText.includes(path), f.project)
    await page.click(agree)
    await page.click('dialog[open] .sheet-actions .primary')
    await page.wait('the change', () => /The policy was changed/.test(document.querySelector('dialog[open]')?.innerText))
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await page.wait('the warning to go', s => document.querySelector(s) && !document.querySelector(s + ' .note.danger'), fk('policy-card'))
    // The worker of the policy before ends first.
    for (let i = 0; (await call()).error; i++) assert.ok(await delay(100, i < 50))
  }))

test('a folder typed over a work folder counts without its own button: closing asks first, a review takes it in',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect([]), request = { key: hash(c.connection).slice(0, 12), action: 'policy' }
    const [second, third] = ['second', 'third'].map(name => join(f.root, name)) as [string, string]
    for (const path of [second, third]) mkdirSync(path)
    const inspect = () => manageConnection('inspect', request) as Record<string, any>
    const body = { ...request, baseline: inspect().baseline, policy: { sandbox: 'read-only', approval: 'never', projects: [{ path: f.project }, { path: second }] } }
    const { revision } = manageConnection('preview', body) as { revision: string }
    assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
    const box = fk('policy-edit-path'), quiet = 'dialog[open] .sheet-actions .btn.quiet'
    await access(page, c.connection)
    await page.click(fk('policy-open'))
    await page.click(fk('policy-edit:0'))
    await type(page, box, 'third')
    await page.click(quiet)
    await page.wait('the question', () => /Closing discards what you changed in this window/.test([...document.querySelectorAll('dialog[open]')].at(-1).innerText))
    await page.click(quiet)
    // A path that cannot be taken in is said in its box.
    await page.click(fk('policy-review'))
    await page.wait('the reason', s => /full path that starts with a drive letter/.test(document.querySelector('dialog[open] .sheet-note').textContent) &&
      document.activeElement === document.querySelector(s), box)
    // Changing the order meanwhile leaves the text with its folder.
    await type(page, box, third)
    await page.click(fk('policy-primary:1'))
    await page.click(fk('policy-review'))
    await page.click(agree)
    await page.click('dialog[open] .sheet-actions .primary')
    await page.wait('the change', () => /The policy was changed/.test(document.querySelector('dialog[open]')?.innerText))
    assert.deepEqual(inspect().policy.projects.map((x: { path: string }) => x.path), [second, third])
    await page.click(quiet)
    await closed(page)
  }))

test('a damaged task record shows on the connection, and a new one starts with the policy as it is',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    const c = await f.connect([]), request = { key: hash(c.connection).slice(0, 12), action: 'policy' }
    const inspect = () => manageConnection('inspect', request) as Record<string, any>
    const body = { ...request, baseline: inspect().baseline, policy: { sandbox: 'read-only', approval: 'never', projects: [{ path: f.project }] } }
    const { revision } = manageConnection('preview', body) as { revision: string }
    assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
    const db = openDatabase()
    try { policyJournal(db, c.connection, readPolicy(db, c.connection)!.epoch, -1) } finally { db.close() }
    await access(page, c.connection)
    const says = (s: string, words: string) => page.wait(words, ([s, words]) => document.querySelector(s)?.innerText.includes(words), [s, words])
    await says(fk('conn:' + request.key), 'Task record damaged')
    await says(fk('policy-card') + ' .note.danger', 'its task record is damaged')
    await page.click(fk('policy-record'))
    await says('dialog[open] .policy-changes', 'starts anew')
    // Back in the policy, nothing else has to change to get here again.
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await says('dialog[open] .note.danger', 'its task record is damaged')
    await page.click(fk('policy-review'))
    await page.click('dialog[open] ' + fk('policy-apply'))
    await says('dialog[open]', 'A new task record was started')
    assert.equal(inspect().damaged, false)
    await page.click('dialog[open] .sheet-actions .btn.quiet')
    await page.wait('the warning to go', s => document.querySelector(s) && !document.querySelector(s + ' .note.danger'), fk('policy-card'))
  }))

test('drives that came or went after a review are shown in a new one that has to be agreed to again', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect(), key = hash(c.connection).slice(0, 12), { calm } = await losing(page), main = 'dialog[open] .sheet-actions :is(.primary, .danger-filled)'
  const saved = () => manageConnection('inspect', { action: 'policy', key }) as Record<string, any>
  const reply = (replies: Record<string, object>) => page.evaluate(replies => { Object.assign(globalThis, { asked: [], played: { logon: { registered: true }, ...replies } }) }, replies)
  const plan = (sandbox: string, approval: string) => manageConnection('preview', { action: 'policy', key, baseline: saved().baseline, policy: { sandbox, approval, projects: [{ path: f.project }] } }) as Record<string, any>
  const shows = async () => ({ drives: await page.evaluate(() => ['.facts', '.policy-changes'].flatMap(s => document.querySelector('dialog[open] ' + s)?.innerText.match(/[A-Z]:\\(?=\s|$)/g) ?? []).join(' ')),
    agreed: await page.evaluate(() => document.querySelector('dialog[open] .consent input')?.checked), note: await says(page, 'dialog[open] .sheet-note') })
  const rested = () => page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await go(page, '#tab-access', 'conn:' + key, 'policy-open', 'preset:auto', 'policy-review')
  await calm()
  const real = plan('workspace-write', 'on-request'), drives = real.drives.join(' ')
  assert.deepEqual(await shows(), { drives, agreed: false, note: 'Reviewed only. Nothing has been applied yet.' })
  // A drive is plugged in before the press, of which the second half of a double click must not count for the new review.
  await reply({ 'connection apply policy': { status: 'drives' }, 'connection preview policy': { ...real, drives: [...real.drives, 'Z:\\'] } })
  await page.click(agree)
  await page.click(main)
  await page.wait('the new review', () => document.querySelector('dialog[open] .facts')?.innerText.includes('Z:\\'))
  await page.click('dialog[open] .consent input')
  await page.click(main)
  await calm()
  const why = 'Error: Not applied: the drives connected to this PC, USB too, changed after the review. This is a new review with the present list. Check it, then apply.'
  assert.deepEqual(await shows(), { drives: drives + ' Z:\\', agreed: true, note: why })
  assert.deepEqual([saved().policy, await page.evaluate(() => (globalThis as any).asked.filter((x: string) => x === 'connection apply policy').length)], [null, 1])
  // What was chosen is still there.
  await reply({})
  await rested()
  await page.click('dialog[open] .sheet-actions .quiet')
  await calm()
  assert.equal(await page.evaluate(s => document.querySelector(s).checked, fk('preset:auto')), true)
  await page.click(fk('policy-review'))
  await calm()
  await page.click(agree)
  await page.click(main)
  await calm()
  assert.deepEqual([saved().policy.sandbox, saved().policy.approval], ['workspace-write', 'on-request'])

  // A change names what comes and what goes.
  await reply({ 'connection preview policy': { ...plan('danger-full-access', 'never'), newDrives: ['Z:\\'], lostDrives: ['Y:\\'] } })
  await page.click(fk('preset:full'))
  await page.click(fk('policy-review'))
  await calm()
  assert.deepEqual(await page.evaluate(() => ['', '-lost'].map(x => document.querySelector(`dialog[open] [data-fk="change-drives${x}"]`)?.innerText)), ['Newly reached drives\nZ:\\', 'Drives no longer reached\nY:\\'])
}))

test('a policy window that opens on a review it did not get says so, and the next try gets it', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { key } = await asking(f), { lose, calm } = await losing(page)
  await lose('connection preview policy')
  await go(page, '#tab-access', 'conn:' + key, 'policy-off')
  await calm()
  assert.deepEqual([await says(page, fk('check-again')), await says(page, 'dialog[open] .sheet-note')],
    ['Check again', 'Error: The connection is lost. Run Ilson.exe in the Ilson folder, then come back to this tab.'])
  await lose()
  await page.click(fk('check-again'))
  await calm()
  assert.equal(await says(page, 'dialog[open] h2'), 'Turn off the agent policy · review')
  await page.click(agree)
  await page.click('dialog[open] .danger-filled')
  await calm()
  assert.equal((manageConnection('inspect', { action: 'policy', key }) as Record<string, any>).policy, null)
}))

test('waiting requests show on the overview, the menu and their connection, and instructions wait for nobody',
  { skip, timeout: 90000 }, t => open(t, async (page, f) => {
    assert.equal(await page.evaluate(s => document.querySelector(s), fk('waiting-approvals')), null)
    const first = await f.connect([]), { key, call } = await asking(f), words = '2 approval requests waiting'
    writeFileSync(join(f.project, 'AGENTS.md'), 'rules')
    assert.equal((await call('pc_read', read)).projectGuidance[0].text, 'rules')

    await page.click('#refresh')
    const text = (s: string) => page.wait(s, s => document.querySelector(s)?.textContent, s)
    assert.ok((await text(fk('waiting-approvals'))).includes(words))
    assert.equal(await text('#tab-access-waiting'), 'Approvals 2')

    // The overview opens the connection that waits, not the first in the list. The bar keeps the plain name.
    await page.click(fk('waiting-open-approvals'))
    await page.wait('the waiting connection', s => document.querySelector(s)?.getAttribute('aria-current') === 'true', fk('conn:' + key))
    assert.equal(await text('#bar-title'), 'Connections and access')
    assert.equal(await text(fk('conn-waiting:' + key)), words)
    assert.equal(await page.evaluate(s => document.querySelector(s), fk('conn-waiting:' + hash(first.connection).slice(0, 12))), null)
    assert.equal(await text(fk('guidance')), 'Instructions sent')
    assert.match(await page.evaluate(s => document.querySelector(s).title, fk('approvals')), /^Shows the requests/)

    for (const { id } of (manageConnection('inspect', { action: 'approvals', key }) as Record<string, any>).items)
      assert.equal(manageConnection('apply', { action: 'decide', key, id, allow: false }).status, 'ok')
    await page.click('#refresh')
    await page.wait('the approvals to clear', s => !document.querySelector(s), fk('tab-approvals'))
  }))

test('requests that wait stay on show while their number cannot be read, and the page says so', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { key } = await asking(f), { lose, again, reload, said } = await losing(page), waiting = 'connection inspect waiting'
  const words = '2 approval requests waiting'
  const shown = (row = false) => page.evaluate(([card, row]) => [document.querySelector(row || card)?.textContent,
    document.querySelector('#tab-access-waiting').textContent, document.querySelector('#tab-access-unread')?.hidden === false], [fk('waiting-approvals') + ' strong', row && fk('conn-waiting:' + key)])
  assert.deepEqual(await shown(), [words, 'Approvals 2', false])

  await lose(waiting)
  await again()
  assert.deepEqual(await shown(), [words, 'Approvals 2', true])
  assert.deepEqual(await said(), unread('approval requests'))
  assert.match(await page.evaluate(s => document.querySelector(s).textContent, fk('waiting-approvals')), /This number is from \d\d:\d\d: it cannot be read now\./)
  await page.click('#tab-access')
  await again()
  assert.deepEqual(await shown(true), [words, 'Approvals 2', true])
  assert.deepEqual(await said(), unread('approval requests'))

  // Never read: no number is claimed, and the menu does not move to say so.
  const tabs = () => page.evaluate(() => [...document.querySelectorAll('.tab')].map(tab => { const { x, y, width, height } = tab.getBoundingClientRect(); return [x, y, width, height] }))
  await reload()
  assert.deepEqual(await shown(), [null, '', true])
  assert.deepEqual(await said(), unread('approval requests', false))
  const marked = await tabs()
  await page.evaluate(() => { document.querySelector('#tab-access-unread').hidden = true })
  assert.deepEqual(await tabs(), marked)

  await lose()
  await again()
  assert.deepEqual(await shown(), [words, 'Approvals 2', false])
  assert.deepEqual((await said())[0], false)
}))

test('an answer that does not come takes nothing off a screen, and the refresh is not called updated', { skip, timeout: 240000 }, t => open(t, async (page, f) => {
  await asking(f)
  addressed(f)
  mkdirSync(join(f.home, 'skills', 'notes'), { recursive: true })
  writeFileSync(join(f.home, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: An example.\n---\nText.')
  assert.equal((await localMcp('save', { name: 'files', config: { command: process.execPath, args: ['server.mjs'], cwd: f.root } })).status, 'ok')
  const { lose, calm, again, said } = await losing(page, { 'skills origins': { status: 'ok', items: [{ name: 'notes', state: 'read', newer: true, changed: ['SKILL.md'] }] } })
  // Every read of each screen, and what the page calls it. A new one is missing here until it is added.
  const core = { status: 'the server status', 'connection inspect inspect': 'the address and new connections', 'connection inspect waiting': 'approval requests' }
  const screens: Record<string, Record<string, string>> = {
    server: { ...core, 'local info': 'the number of skills and MCP servers', logon: 'automatic start', 'tailscale inspect': 'the state of Tailscale' },
    skills: { 'skills list': 'the list of skills', 'library list': 'the reviewed copies', 'connection inspect exceptions': 'the exceptions by connection',
      'skills origins': 'the origins of the skills' },
    mcp: { 'mcp list': 'the list of MCP servers', 'library list': 'the reviewed copies', 'connection inspect exceptions': 'the exceptions by connection' },
    access: { inventory: 'the list of connections', 'connection inspect details': 'the connection details', 'connection inspect waiting': 'approval requests' },
    activity: { 'activity inspect': 'the activity', inventory: 'the names of the connections' },
    settings: { ...core, logon: 'automatic start', 'harnessGuide inspect': 'the guide', 'browsers inspect': 'the remembered browsers' },
    about: { 'local info': 'the program information', logon: 'automatic start', 'tailscale inspect': 'the state of Tailscale' },
  }
  const places = (panel: string) => page.evaluate(panel => Object.fromEntries([...document.querySelectorAll(panel + ' [data-fk], .tab')].map(el => {
    const { x, y } = el.getBoundingClientRect()
    return [el.dataset.fk ?? el.id, [Math.round(x), Math.round(y)]]
  })), '#panel-' + panel)
  const wrong: string[] = []
  for (const [name, reads] of Object.entries(screens)) {
    await page.click('#tab-' + name)
    await calm()
    await lose()
    await again()
    const asked = [...new Set(await page.evaluate(() => (globalThis as any).asked))].sort().join(', ')
    if (asked !== Object.keys(reads).sort().join(', ')) wrong.push(`${name} reads ${asked}`)
    const before = await places(name)
    for (const [read, words] of Object.entries(reads)) {
      await lose(read)
      await again()
      const after = await places(name), moved = Object.keys({ ...before, ...after }).filter(fk => String(after[fk]) !== String(before[fk])), note = await said()
      if (moved.length || String(note) !== String(unread(words))) wrong.push(`${name} without "${read}": moved or gone: ${moved.join(' ') || 'none'}; said: ${note.join(' ')}`)
    }
    await lose()
    await again()
    assert.equal((await said())[0], false)
  }
  assert.deepEqual(wrong, [])
}))

test('the list of instructions shows each text and leaves a file out in one press', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect([])
  const key = hash(c.connection).slice(0, 12)
  const { baseline } = manageConnection('inspect', { action: 'policy', key }) as Record<string, any>
  const body = { action: 'policy', key, baseline, policy: { sandbox: 'read-only', approval: 'never', projects: [{ path: f.project }] } }
  const { revision } = manageConnection('preview', body) as Record<string, any>
  assert.equal(manageConnection('apply', { ...body, revision }).status, 'ok')
  writeFileSync(join(f.project, 'AGENTS.md'), 'rules <b>as they are</b>')
  const work = async () => JSON.parse((await c.rpc('tools/call', { name: 'pc_read', arguments: read })).content[0].text)
  assert.ok((await work()).projectGuidance)
  const [item] = (manageConnection('inspect', { action: 'guidance', key }) as Record<string, any>).items
  const says = (words: string) => page.wait('"' + words + '"', words => document.querySelector('dialog[open]')?.textContent.includes(words), words)

  await access(page, c.connection)
  await page.click(fk('guidance'))
  await says('Sent')
  await page.click(fk('guidance-text:' + item.id))
  await says('rules <b>as they are</b>')
  await page.click(fk('guidance-send:' + item.id))
  await says('This file is no longer sent.')
  assert.ok((await work()).projectGuidanceIgnored)
  await page.click(fk('guidance-send:' + item.id))
  await says('This file is sent from now on.')
  assert.ok((await work()).projectGuidance)
  await f.run('harness', 'off', '--json')
  await page.click(fk('guidance-reload'))
  await says('This connection uses “Tools only”, so no instructions are sent now.')
}))

test('what a failed read said goes once a read succeeds, and a second try leaves the keyboard on the list', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { lose, calm, again, poll, reload, said } = await losing(page), nobody = ['inventory', 'connection inspect details', 'connection inspect waiting']
  const away = [true, 'Error: Could not reach Ilson Manager on this PC. Start the Ilson server or run Ilson.exe.']
  const has = (what: string, s: string) => page.evaluate(([what, s]) => (what === 'focus' ? document.activeElement : document.querySelector('#gate:not([hidden])')) === document.querySelector(s), [what, s])
  const live = () => page.evaluate(() => document.querySelector('#note').getAttribute('aria-live'))
  async function retried(says: string, next: string) {
    // The list was never read, so there is none to keep on show.
    await lose(...nobody)
    await reload()
    await page.click('#tab-access')
    await calm()
    assert.deepEqual(await said(), away)
    await page.evaluate(s => document.querySelector(s).focus(), fk('retry'))
    // One more failure keeps the button and the keyboard on it.
    await press(page, 'Enter', 13, '\r')
    await calm()
    assert.ok(await has('focus', fk('retry')))
    await lose()
    await press(page, 'Enter', 13, '\r')
    await calm()
    assert.deepEqual([...await said(), await live()], [false, says, 'polite'])
    assert.ok(await has('focus', next), next)
    // After that success the next failure is a first one again: it stays on the screen. Two in a row cover the page.
    await lose(...nobody)
    await again()
    assert.deepEqual(await said(), away)
    assert.equal(await has('gate', '#gate'), false)
    await again()
    assert.equal(await has('gate', '#gate'), true)
  }
  await retried('No connections yet.', '#tab-access')
  const c = await f.connect([])
  await retried('A change of access is reviewed before it applies.', fk('conn:' + hash(c.connection).slice(0, 12)))
  // The same for a screen that reads by itself.
  await lose()
  await reload()
  await page.click('#tab-activity')
  await calm()
  await lose('activity inspect')
  await poll()
  assert.deepEqual(await said(), away)
  await lose()
  await poll()
  assert.deepEqual([(await said())[0], await live()], [false, 'polite'])
}))

test('what was never read says so in its place, and the next read that comes by itself fills it in', { skip, timeout: 120000 }, t => open(t, async (page, f) => {
  await f.connect([])
  const { lose, calm, poll, reload, said } = await losing(page), settings = 'The settings could not be read. Refresh.'
  // What a screen reads, but for the server status: with no answer at all the page would say that nobody is there.
  const all = ['connection inspect inspect', 'connection inspect waiting', 'connection inspect exceptions', 'local info', 'logon', 'tailscale inspect', 'skills list', 'skills origins', 'library list', 'mcp list',
    'inventory', 'activity inspect', 'harnessGuide inspect', 'browsers inspect']
  const screens: Record<string, string[]> = {
    server: ['Automatic start needs checking', '— Skills', '— MCP servers', 'Could not read the counts.', 'Address & port settings ' + settings, 'New connection Unknown ' + settings],
    skills: ['The skills could not be read'],
    mcp: ['The MCP servers could not be read'],
    access: ['The connection list could not be read'],
    activity: ['The activity could not be read'],
    settings: ['Automatic start Check failed', `Public address ${settings} Change… —`, `Local forwarding port ${settings} Change…`, 'Forget all The number could not be read.', 'The guide Edit the guide… Could not reach',
      '4. Checking and finishing It depends on the guide.'],
    about: ['Version unknown Could not read the program information. Refresh.'],
  }
  const text = (name: string) => page.evaluate(name => document.querySelector('#panel-' + name).innerText.replace(/\s+/g, ' '), name)
  const wrong: string[] = []
  for (const [name, says] of Object.entries(screens)) {
    await lose(...all)
    await reload()
    if (name !== 'server') await page.click('#tab-' + name)
    await calm()
    const unread = await text(name)
    for (const words of says) if (!unread.includes(words)) wrong.push(`${name} does not say "${words}": ${unread}`)
    if (/Checking…|Checking automatic|Still checking|Loading|Not set|Closed|None/.test(unread) || !(await said())[0]) wrong.push(`${name} claims something: ${unread}`)
    await lose()
    await poll()
    const read = await text(name)
    if (/could not be read|could not read|could not reach|check failed|needs checking|version unknown|—/i.test(read) || (await said())[0]) wrong.push(`${name} after the next read: ${read}`)
  }
  assert.deepEqual(wrong, [])
}))

test('the settings of a connection say which list could not be read, and what stays left out', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const file = join(f.home, 'mcp.json'), server = { command: process.execPath, args: ['server.mjs'], cwd: f.root }
  const servers = JSON.stringify({ mcpServers: { alpha: server, beta: server } }), c = await f.connect([])
  writeFileSync(file, servers)
  await elsewhere(hash(c.connection).slice(0, 12), 'sync', { skillMode: 'default', mcpMode: 'custom', excludeSkills: [], excludeMcp: ['beta'], harness: 'default' })
  writeFileSync(file, '{')
  const { lose } = await losing(page), group = fk('sync-group:mcp')
  await lose('harnessGuide inspect')
  const text = (selector: string) => page.evaluate(s => document.querySelector(s).innerText.replace(/\s+/g, ' '), selector)
  await access(page, c.connection)
  await page.click(fk('sync-open'))
  await page.wait('the settings', s => document.querySelector(s), group)
  assert.match(await text(group), /^MCP servers Exclude some · the list could not be read .*The list of MCP servers could not be read\..* Still left out: beta\b/)
  assert.doesNotMatch(await text(group), /\d now|\d of \d|There are no|Receives now|left the global settings/)
  // The guide decides about the last row, and it was not read.
  assert.match(await text('dialog[open] .harness-flow'), /4\. Checking and finishing It depends on the guide\.$/)

  // What is left out is part of what is reviewed, known or not.
  await page.click(fk('sync-skills:off'))
  await page.click(fk('sync-review'))
  await page.wait('the review', s => document.querySelector(s), fk('sync-apply'))
  assert.match(await text('dialog[open] .sheet-body'), /MCP servers Exclude some · the list could not be read · unchanged .*MCP servers left out beta/)
  await page.click('dialog[open] .sheet-actions .btn')
  await page.click(fk('sync-mcp:default'))
  assert.match(await text(group), /^MCP servers Follow global · the list could not be read /)
  assert.doesNotMatch(await text(group), /\d now|Receives now/)

  writeFileSync(file, servers)
  await lose()
  await refresh(page)
  assert.match(await text(group), /^MCP servers Follow global · 2 now .* Receives now: alpha, beta/)
  await page.click(fk('sync-mcp:custom'))
  assert.match(await text(group), /^MCP servers Exclude some · 1 of 2 /)
  assert.match(await text('dialog[open] .harness-flow'), /4\. Checking and finishing Same /)
}))

// The space bar works on key up. A screen drawn again before that must not take the pressed control away.
test('a screen drawn again while the space bar is down keeps the press', { skip, timeout: 60000 }, t => open(t, async page => {
  // Starting at sign-in is played here, so this PC's own is never touched.
  await page.evaluate(() => {
    const g = globalThis as any, real = g.fetch
    g.fetch = async (url: string, init: any) => /^(logon|setLogon)$/.test(JSON.parse(init?.body ?? '{}').op)
      ? Response.json({ ok: true, value: { registered: true } }) : real(url, init)
  })
  await page.click('#tab-settings')
  await page.wait('the switch', s => document.querySelector(s)?.disabled === false, fk('logon'))
  const key = (type: string) => page.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: type === 'keyDown' ? ' ' : undefined })
  const redraw = () => page.evaluate(async () => (await import('/settings.js' as string)).draw())
  await page.evaluate(s => {
    const g = globalThis as any
    document.addEventListener('keydown', (event: any) => { g.before = event.target }, true)
    document.addEventListener('click', (event: any) => { if (event.target.matches(s)) { event.preventDefault(); g.clicked = true } }, true)
    document.querySelector(s).focus()
  }, fk('logon'))
  await key('keyDown')
  await redraw()
  await key('keyUp')
  assert.equal(await page.evaluate(() => (globalThis as any).clicked === true), true)
  // The screen held back is drawn after the release.
  await page.wait('the new screen', s => document.querySelector(s) !== (globalThis as any).before && document.activeElement === document.querySelector(s), fk('logon'))
}))

test('a control locked while its change runs gets the keyboard back, unless the owner went elsewhere', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const at = () => page.evaluate(() => document.activeElement.dataset.fk ?? document.activeElement.tagName)
  // Starting at sign-in is played here, so this PC's own is never touched. Each change waits for `answer`.
  await page.evaluate(() => {
    const g = globalThis as any, real = g.fetch
    let registered = true
    g.fetch = async (url: string, init: any) => {
      const { op, input } = JSON.parse(init?.body ?? '{}')
      if (op !== 'logon' && op !== 'setLogon') return real(url, init)
      if (input) { await new Promise(resolve => { g.answer = resolve }); registered = input.enabled }
      return Response.json({ ok: true, value: { registered } })
    }
  })
  await page.click('#tab-settings')
  const shows = (state: string) => page.wait('the switch ' + state, ([s, state]) => {
    const el = document.querySelector(s)
    return el && (el.disabled ? 'locked' : el.checked ? 'on' : 'off') === state && (state !== 'locked' || document.activeElement === document.body)
  }, [fk('logon'), state])
  await shows('on')
  await page.evaluate(s => document.querySelector(s).focus(), fk('logon'))
  for (const state of ['off', 'on']) {
    await press(page, ' ', 32, ' ')
    await shows('locked')
    await page.evaluate(() => (globalThis as any).answer())
    await shows(state)
    assert.equal(await at(), 'logon')
  }
  await press(page, ' ', 32, ' ')
  await shows('locked')
  await press(page, 'Tab', 9)
  const next = await at()
  await page.evaluate(() => (globalThis as any).answer())
  await shows('off')
  assert.deepEqual([await at(), next === 'BODY'], [next, false])

  // The window for a memo that was changed elsewhere asks to save again: the same key does it.
  const { connection } = await f.connect([]), key = hash(connection).slice(0, 12), memo = 'dialog[open] ' + fk('memo')
  const theirs = { action: 'memo', key, before: '', memo: 'theirs' }, { revision } = manageConnection('preview', theirs) as Record<string, any>
  await access(page, connection)
  await page.click(fk('memo-edit'))
  await page.wait('the memo', s => document.activeElement === document.querySelector(s), memo)
  await page.send('Input.insertText', { text: 'mine' })
  assert.equal(manageConnection('apply', { ...theirs, revision }).status, 'ok')
  await press(page, 'Enter', 13, '\r')
  await page.wait('the other memo', () => document.querySelector('dialog[open] .sheet-note.error')?.textContent.includes('theirs'))
  assert.equal(await at(), 'memo')
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await press(page, 'Enter', 13, '\r')
  await closed(page)
  await page.wait('the saved memo', () => document.querySelector('#panel-access .conn-memo')?.textContent === 'mine')
}))

test('the keyboard comes back to a locked control also after a question and in a window that is drawn again', { skip, timeout: 90000 }, t => open(t, async page => {
  assert.deepEqual(await page.evaluate(async () => {
    const { button, confirmBox, render, sheet } = await import('/dom.js' as string)
    const box = document.querySelector('#main').appendChild(document.createElement('div'))
    const at = () => document.activeElement.dataset.fk ?? document.activeElement.tagName
    const locked = async () => { for (let i = 0; i < 3; i++) await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve))); return at() }
    const agreed = () => { const answer = confirmBox({ title: 'Sure?', verb: 'Yes' }); document.querySelector('dialog:last-of-type .primary').click(); return answer }
    const draw = (disabled: boolean) => render(box, button('Stop', '', null, { 'data-fk': 'stop', disabled }))
    draw(false)
    box.firstChild.focus()
    await agreed()
    draw(true)
    const seen = [await locked()]
    draw(false)
    seen.push(at())

    const s = sheet({ title: 'A window' }), show = () => s.show([], [button('Read again', '', null, { 'data-fk': 'again' })])
    show()
    s.actions.firstChild.focus()
    s.setBusy(true)
    seen.push(await locked())
    s.setBusy(false)
    show()
    seen.push(at())
    await agreed()
    s.setBusy(true)
    seen.push(await locked())
    s.setBusy(false)
    seen.push(at())
    // The step after that has no such control: the title gets the focus.
    s.setBusy(true)
    s.setBusy(false)
    s.show([], [button('Close')])
    seen.push(await locked())
    s.close()
    box.remove()
    return seen
  }), ['BODY', 'stop', 'BODY', 'again', 'BODY', 'again', 'H2'])
}))

test('the bars at the top and the bottom never cover the control that has the focus', { skip, timeout: 90000 }, t => open(t, async page => {
  await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: false })
  const covered = () => page.evaluate(() => {
    const el = document.activeElement, r = el.getBoundingClientRect()
    if (el === document.body || el.closest('.bar') || el.id === 'skip') return
    const [top, foot] = ['.bar', '.statusbar'].map(s => document.querySelector(s).getBoundingClientRect())
    // With room for the frame drawn around it.
    return r.bottom + 4 > foot.top || r.top - 4 < top.bottom ? `${el.dataset.fk ?? el.textContent}: ${r.top}-${r.bottom}` : undefined
  })
  await page.click('#tab-settings')
  await page.wait('the settings', s => document.querySelector(s) && document.querySelector('#busy').hidden, fk('harness:on'))
  const found = []
  for (const modifiers of [0, 8]) for (let i = 0; i < 45; i++) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers })
    found.push(await covered())
  }
  // A longer status text makes the lower bar higher under a control that was in sight.
  await page.evaluate(s => {
    const el = document.querySelector(s)
    el.focus()
    scrollBy(0, el.getBoundingClientRect().bottom + 8 - document.querySelector('.statusbar').getBoundingClientRect().top)
    document.querySelector('#note').textContent = 'A long status text. '.repeat(12)
    return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
  }, fk('port'))
  found.push(await covered())
  assert.deepEqual(found.filter(Boolean), [])
}))

test('regions and buttons are named after what they show, with every screen drawn', { skip, timeout: 90000 }, t => open(t, async page => {
  for (const tab of ['skills', 'mcp', 'activity', 'settings', 'about', 'access']) {
    await page.click('#tab-' + tab)
    await page.wait(tab, tab => document.querySelector('#panel-' + tab).firstElementChild && document.querySelector('#busy').hidden, tab)
  }
  const named = async (role: string): Promise<string[]> => (await page.send('Accessibility.getFullAXTree')).nodes
    .filter((n: any) => !n.ignored && n.role?.value === role).map((n: any) => n.name?.value)
  assert.deepEqual(await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map((el: any) => el.id)
    return ids.filter((id, i) => ids.indexOf(id) !== i)
  }), [])
  assert.ok((await named('region')).includes('Make the first connection'))
  await page.click('#tab-about')
  const buttons = await named('button')
  for (const name of ['Open Program folder', 'Copy Program folder path', 'Open Data folder', 'Copy Data folder path', 'Open Skills folder',
    'Copy Skills folder path', 'Copy MCP settings file path']) assert.ok(buttons.includes(name), name)
  assert.deepEqual(buttons.filter(name => name === 'Open' || name === 'Copy'), [])
  await page.click('#tab-settings')
  assert.deepEqual((await named('button')).filter(name => name === 'Copy'), [])
  // The help is the one command of that list that does not answer in JSON.
  assert.match(await page.evaluate(() => document.querySelector('.cli-list').previousElementSibling.textContent), /lists .*JSON.* help .*text/i)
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

test('a public address with connections can be changed after a shutdown', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  await f.connect()
  addressed(f, 'https://pc.example.com')
  await page.click('#refresh')
  await page.wait('the address', () => document.querySelector('.addr-primary')?.textContent.includes('pc.example.com'))
  await page.click('#tab-settings')
  const reason = await page.wait('the reason', () => document.querySelector('#addr-d')?.textContent)
  assert.match(reason, /only after the server shuts down/)
}))

test('the first steps stay until a connection exists, each with the button that does it', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const file = join(f.home, 'config.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), publicUrl: 'https://pc.example.com' }))
  await page.click('#refresh')
  await page.wait('the step after the address', s => !!document.querySelector(s), fk('first-connect'))
  assert.equal(await page.evaluate(() => document.querySelectorAll('.first-run li.done').length), 1)
  // While nothing is accepted the address is not handed out, and there is one button for a new connection.
  assert.equal(await page.evaluate(() => document.querySelectorAll('.addr-primary button, #panel-server [data-fk="connect"]').length), 0)
  await f.connect()
  await page.click('#refresh')
  await page.wait('the steps to go', () => !document.querySelector('.first-run'))
  assert.equal(await page.evaluate(() => document.querySelectorAll('#panel-server [data-fk="connect"]').length), 1)
}))

test('a server that refuses names the alias it lacks or the sign-in, and one behind a network says what is in the way', { skip, timeout: 90000 },
  t => open(t, async (page, f) => {
    let status = 401
    const server = createServer((_, res) => { res.writeHead(status).end() })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    t.after(() => server.close())
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/mcp'
    for (const [name, config] of Object.entries({ bare: { url }, named: { url, oauth: 'docs' } }))
      assert.equal((await localMcp('save', { name, config })).status, 'ok')
    await page.click('#tab-mcp')
    for (const [name, wanted] of [['bare', /First save a name under “Edit… → OAuth account alias”/], ['named', /Use “Sign in…”, then test again/],
      ['bare', /: The proxy of this network asks for a sign-in \(407\)[.] (?!.*Reason)/]] as const) {
      await page.click(fk('mcp-test:' + name))
      await page.click('dialog[open] .sheet-actions .primary')
      await closed(page)
      assert.match(await page.wait('the refusal of ' + name, () => {
        const note = document.querySelector('#note')
        return note.classList.contains('error') && note.textContent
      }), wanted)
      status = name === 'named' ? 407 : status
    }
    // Each asks first, in a window of its own.
    const go = async (words: string) => {
      for (let i = 0; i < 2; i++) await page.click('dialog[open] .sheet-actions .primary')
      await page.wait(words, words => document.querySelector('dialog[open] .sheet-note')?.textContent.includes(words), words)
    }
    await page.click(fk('mcp-more:named'))
    await page.click(fk('mcp-login'))
    await go('Sign-in failed. The proxy of this network asks for a sign-in (407).')
    await page.click('dialog[open] .icon-btn')
    await page.click(fk('mcp-add'))
    await page.wait('the address box', ({ box, url }) => {
      document.querySelector(box).value = url
      return document.querySelector(box).dispatchEvent(new Event('input', { bubbles: true }))
    }, { box: fk('paste'), url })
    await go(': The proxy of this network asks for a sign-in (407).')
  }))

// ---------- answers that come late, and what a screen drawn again leaves alone ----------

const example = { command: process.execPath, args: ['server.mjs'] }
function writeSkill(f: { home: string }, name: string, text = 'An example.') {
  mkdirSync(join(f.home, 'skills', name), { recursive: true })
  writeFileSync(join(f.home, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${text}\n---\nText.`)
}
const cursor = (page: Page) => page.evaluate(() => { const { dataset, value, selectionStart, selectionEnd } = document.activeElement; return [dataset.fk, value, selectionStart, selectionEnd] })
const says = (page: Page, selector: string) => page.evaluate(s => document.querySelector(s)?.innerText ?? '', selector)
// Everything a person sees of the page while nobody answers.
const notice = (page: Page) => page.evaluate(() => {
  const gate = document.querySelector('#gate'), button = gate.querySelector('button'), r = button?.getBoundingClientRect()
  return { shown: !gate.hidden, focus: !!button && document.activeElement === button, at: r && [r.x, r.y, r.width].map(Math.round) }
})

test('F5 with the cursor in the search box brings the counts up to date too, and leaves the cursor there', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  for (const name of ['alpha', 'beta']) {
    writeSkill(f, name)
    assert.equal((await localMcp('save', { name, config: { ...example, cwd: f.root } })).status, 'ok')
  }
  const { calm, again } = await losing(page)
  for (const [tab, manage] of [['skills', localSkills], ['mcp', localMcp]] as const) {
    await page.click('#tab-' + tab)
    await calm()
    assert.match(await says(page, '#panel-' + tab), /2 of 2 on/)
    await page.click(fk(tab + '-search'))
    await page.send('Input.insertText', { text: 'alp' })
    await press(page, 'ArrowLeft', 37)
    const { revision } = ((await manage('list', {})).items as any[]).find(x => x.name === 'alpha')
    assert.equal((await manage('toggle', { name: 'alpha', revision, enabled: false })).status, 'ok')
    await again()
    const seen = await says(page, '#panel-' + tab)
    assert.deepEqual(await cursor(page), [tab + '-search', 'alp', 2, 2])
    // Read again from elsewhere, the screen says the same.
    await page.click('#tab-' + tab)
    await calm()
    assert.equal(seen, await says(page, '#panel-' + tab))
    assert.match(seen, /1 of 2 on/)
  }
}))

test('a button pressed again before its window is there opens one window, and another program once', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  writeSkill(f, 'notes')
  await f.connect([])
  addressed(f)
  const { calm, hold } = await losing(page, { 'skills origins': { status: 'ok', items: [{ name: 'notes', state: 'read', newer: true, changed: ['SKILL.md'] }] },
    'madang inspect': { found: true }, 'madang open': { opened: true }, 'local open': { status: 'ok' } })
  // Each reads something before its window opens.
  for (const [tab, button, first] of [['server', 'connect', 'connection inspect inspect'], ['access', 'connect', 'connection inspect inspect'], ['skills', 'skills-update-all', 'skills list']] as const) {
    await page.click('#tab-' + tab)
    await calm()
    const { arrive } = await hold(first)
    await page.click(`#panel-${tab} ${fk(button)}`, 2)
    await arrive()
    await page.wait('a window', () => document.querySelector('dialog[open].sheet'))
    await calm()
    assert.equal(await page.evaluate(() => document.querySelectorAll('dialog[open].sheet').length), 1, `${button} on ${tab}`)
    await press(page, 'Escape', 27)
    await closed(page)
    await calm()
  }
  for (const [button, name] of [['#go-madang', 'madang open'], [fk('skills-root'), 'local open']] as const) {
    await page.evaluate(() => { (globalThis as any).asked = [] })
    const { arrive } = await hold(name)
    await page.click(button, 2)
    await arrive()
    assert.deepEqual(await page.evaluate(name => (globalThis as any).asked.filter((x: string) => x === name), name), [name])
  }
}))

test('a slow answer holds back no other button, and opens nothing over the window that was opened meanwhile', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  writeSkill(f, 'notes')
  const c = await f.connect(), key = hash(c.connection).slice(0, 12), told: Record<string, unknown> = {}
  addressed(f)
  // The manager can be ended while the server is off.
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  const { calm, hold } = await losing(page, { 'skills origins': { status: 'ok', items: [{ name: 'notes', state: 'read', newer: true, changed: ['SKILL.md'] }] },
    'madang inspect': { found: true }, 'madang open': { opened: true }, 'catalog preview add': { status: 'ok', revision: 'one', changes: [] }, 'catalog apply add': { status: 'ok' } })
  const open = () => page.evaluate(() => [...document.querySelectorAll('dialog[open] h2')].map(el => el.textContent))
  const done = async () => {
    await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); while (topSheet()) topSheet().close() })
    await calm()
  }
  // The second is pressed while the answer to the first one is still on its way: with the mouse, which reaches only what is on top.
  for (const [what, tab, first, name, second] of [['a connection', 'server', `#panel-server ${fk('connect')}`, 'connection inspect inspect', '#end-session'],
    ['an update', 'skills', fk('skills-update-all'), 'skills list', fk('skills-add')], ['Madang', 'server', '#go-madang', 'madang open', `#panel-server ${fk('connect')}`]] as const) {
    await page.click('#tab-' + tab)
    await calm()
    const { asked, arrive } = await hold(name), { x, y } = await page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } }, second)
    await page.click(first)
    await asked()
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    const before = await open()
    await arrive()
    told[what] = [before, await open()]
    await done()
  }
  // From a pinned catalog on to the access for it.
  await go(page, '#tab-access', 'conn:' + key, 'advanced', 'sub-tools')
  await calm()
  await page.evaluate(() => { [...document.querySelectorAll('#panel-access button')].find(b => b.textContent === 'Pin external JSON…').click() })
  await calm()
  for (const [name, text] of [['name', 'demo'], ['file', 'D:\\demo.json'], ['digest', 'a'.repeat(64)]] as const) await type(page, 'dialog[open] ' + fk(name), text)
  const main = 'dialog[open] .sheet-actions .primary'
  await page.click(main)
  await calm()
  await page.click(agree)
  await page.click(main)
  await calm()
  const { arrive } = await hold('connection inspect details')
  await page.click(main)
  const before = await open()
  await arrive()
  told['the access'] = [before, await open()]
  assert.deepEqual(told, { 'a connection': [['New connection'], ['New connection']], 'an update': [['Add skills'], ['Add skills']], Madang: [['New connection'], ['New connection']],
    'the access': [['Grant access'], ['Grant access']] })
}))

test('what comes late for a screen the owner has left changes nothing about the one on show', { skip, timeout: 90000 }, t => open(t, async page => {
  const { lose, calm, hold, said } = await losing(page)
  for (const [late, now] of [[[], ['activity inspect']], [['skills list'], []]] as [string[], string[]][]) {
    await lose()
    await page.click('#tab-skills')
    await calm()
    await page.click(fk('skills-add'))
    await windows(page, 1)
    // The list is read again once the window closes.
    await lose(...late)
    const { asked, arrive } = await hold('skills list')
    await press(page, 'Escape', 27)
    await closed(page)
    await asked()
    await lose(...now)
    await page.evaluate(() => { document.querySelector('#stamp').textContent = '' })
    await page.click('#tab-activity')
    await page.wait('the activity', () => document.querySelector('#stamp').textContent)
    const before = await said()
    assert.equal(before[0], !!now.length)
    await arrive()
    assert.deepEqual(await said(), before)
  }
}))

test('a reconnect that gets no answer leaves the notice, its button and the keyboard where they are', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  await f.connect([])
  const { lose, calm, again } = await losing(page)
  for (const width of [1280, 390]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
    await page.click('#tab-access')
    await calm()
    await lose('all')
    await again()
    await again()
    const before = await notice(page)
    assert.equal(before.shown, true)
    for (const act of [() => page.click('#gate-actions button'), () => press(page, 'Enter', 13, '\r'), () => press(page, 'F5', 116)]) {
      await act()
      await calm()
      assert.deepEqual(await notice(page), { ...before, focus: true })
      assert.match(await says(page, '#gate'), /still does not answer/)
    }
    await lose()
    await press(page, 'Enter', 13, '\r')
    await page.wait('the page', () => document.querySelector('#gate').hidden)
    await calm()
    assert.match(await says(page, '#panel-access'), /Connection key/)
  }
}))

test('the guide that comes late does not take the owner back from a review', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect([])
  const { calm, hold } = await losing(page)
  await access(page, c.connection)
  await page.click(fk('sync-open'))
  await page.click(fk('sync-harness:off'))
  const { asked, arrive } = await hold('harnessGuide inspect')
  await press(page, 'F5', 116)
  await asked()
  // Pressed as soon as it can be, or once the window is itself again.
  const review = () => page.evaluate(() => { const go = document.querySelector('[data-fk="sync-review"]'), open = !document.querySelector('dialog.is-busy') && !go.disabled; if (open) go.click(); return open })
  await delay(300)
  const early = await review()
  if (early) await page.wait('the review', s => document.querySelector(s), fk('sync-apply'))
  await arrive()
  if (!early) await page.wait('the review', () => !document.querySelector('dialog.is-busy')).then(review)
  await calm()
  await page.wait('the review to stay', s => document.querySelector(s) && !document.querySelector('dialog.is-busy'), fk('sync-apply'))
}))

test('a lost connection keeps the open window and what is typed there, and saves it once the connection is back', { skip, timeout: 120000 }, t => open(t, async (page, f) => {
  const c = await f.connect([]), key = hash(c.connection).slice(0, 12), saved = () => (manageConnection('inspect', { action: 'details', key }) as any).memo
  const { lose, calm, again, hold } = await losing(page)
  // The window stays as it is and says why nothing can be saved. The notice never covers it, and the button to press again does not move.
  const place = () => page.evaluate(() => { const { left, top } = document.querySelector('dialog.sheet .primary').getBoundingClientRect(); return [left, top].map(Math.round) })
  let stood: number[] = []
  const kept = async (why: RegExp, text: string, at = text.length) => {
    await calm()
    assert.equal((await notice(page)).shown, false)
    assert.deepEqual(await cursor(page), ['memo', text, at, at])
    assert.match(await says(page, 'dialog.sheet .sheet-note'), new RegExp(why.source + ', so it cannot be saved now\\. .* What you entered stays here\\.$'))
    assert.ok((await place()).every((x, i) => Math.abs(x - stood[i]!) < 2))
  }
  const save = () => press(page, 'Enter', 13, '\r'), type = (text: string) => page.send('Input.insertText', { text })
  await access(page, c.connection)
  await calm()
  // The second refresh without an answer, after which the notice comes, is still on its way when the window opens.
  await lose('all')
  await again()
  const { asked, arrive } = await hold('inventory')
  await press(page, 'F5', 116)
  await asked()
  await page.click(fk('memo-edit'))
  await type('the account')
  await delay(300)
  stood = await place()
  for (let i = 0; i < 7; i++) await press(page, 'ArrowLeft', 37)
  await arrive()
  const away = /The connection is lost/
  await kept(away, 'the account', 4)
  await type('work ')
  for (const act of [save, () => press(page, 'F5', 116)]) {
    await act()
    await kept(away, 'the work account', 9)
  }
  assert.equal(saved(), '')
  await lose()
  await save()
  await closed(page)
  assert.equal(saved(), 'the work account')
  await calm()

  // The same when this browser is no longer remembered, until Ilson.exe opens the manager again. Nothing loads the page anew.
  const ended = (on: boolean) => page.evaluate(on => {
    const w = globalThis as any
    w.ended = on
    if (!on) new w.BroadcastChannel('ilson-manager').postMessage('remembered')
  }, on), gone = /The access of this browser ended/
  await page.click(fk('memo-edit'))
  await type(' of the team')
  await ended(true)
  await save()
  await kept(gone, 'the work account of the team')
  await ended(false)
  await page.wait('the connection', () => document.querySelector('dialog.sheet .sheet-note').textContent.startsWith('Connected again'))
  await save()
  await closed(page)
  assert.equal(saved(), 'the work account of the team')
  // Once the window is closed, the notice says what to do.
  await calm()
  await page.click(fk('memo-edit'))
  await ended(true)
  await type('!')
  await save()
  await kept(gone, 'the work account of the team!')
  await press(page, 'Escape', 27)
  await page.wait('the notice', () => !document.querySelector('#gate').hidden)
  assert.match(await says(page, '#gate'), /Open this again with Ilson.exe/)
  await ended(false)
  await page.wait('the page', () => document.querySelector('#gate').hidden)
  await calm()
  assert.deepEqual([(await cursor(page))[0], saved()], ['memo-edit', 'the work account of the team'])
}))

test('an open window goes on by itself once the manager is back, and closing it while nobody answers brings the notice', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect([]), key = hash(c.connection).slice(0, 12), { lose, calm, again, said } = await losing(page), told: Record<string, unknown> = {}
  const note = () => says(page, 'dialog[open] .sheet-note'), gate = () => says(page, '#gate:not([hidden]) #gate-title'), save = () => page.click('dialog[open] .sheet-actions .primary')
  // The manager is back: Ilson.exe opened it in another tab, or the owner had started it and comes back to this one.
  const started = async () => {
    await lose()
    await page.evaluate(() => { new (globalThis as any).BroadcastChannel('ilson-manager').postMessage('remembered') })
    await calm()
  }
  const back = async () => {
    await lose()
    await page.evaluate(() => { (globalThis as any).dispatchEvent(new Event('focus')) })
    await calm()
  }
  await go(page, '#tab-access', 'conn:' + key, 'memo-edit')
  await page.send('Input.insertText', { text: 'mine' })
  for (const [how, come] of [['Ilson.exe', started], ['the tab', back]] as const) {
    await lose('all')
    await save()
    await calm()
    told['lost, ' + how] = await note()
    await come()
    told[how] = await note()
  }
  assert.equal(await page.evaluate(s => document.querySelector(s).value, fk('memo')), 'mine')
  // The press was done and only its answer is lost.
  await lose('answer of connection apply memo')
  await save()
  await calm()
  told['in doubt'] = await note()
  await back()
  told['in doubt, then back'] = await note()
  await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); topSheet().close() })

  // Nothing is entered in this one.
  await calm()
  await go(page, 'sent-open')
  await calm()
  await lose('all')
  await press(page, 'F5', 116)
  await calm()
  told.reading = await note()
  await press(page, 'Escape', 27)
  await calm()
  told.closed = await gate()
  await back()
  told['closed, then back'] = [await gate(), ...await said()]

  // One that opens while nobody answers has nothing to show yet.
  await lose('all')
  await go(page, 'sync-open')
  await calm()
  told.empty = !!await says(page, 'dialog[open] [data-fk="check-again"]')
  await started()
  told['empty, then back'] = !!await says(page, 'dialog[open] [data-fk="sync-harness:off"]')
  await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); topSheet().close() })

  // The same for a screen that could not be read.
  await calm()
  await lose('all')
  await again()
  told.screen = [await gate(), (await said())[0]]
  await back()
  told['screen, then back'] = [await gate(), (await said())[0]]
  const lost = 'Error: The connection is lost', run = 'Run Ilson.exe in the Ilson folder, then', twice = 'It is never applied twice.', entered = 'What you entered stays here.'
  const typed = `${lost}, so it cannot be saved now. ${run} come back to this tab. ${entered}`, on = 'Connected again. If you pressed anything while it was cut off, press it again.'
  assert.deepEqual(told, { 'lost, Ilson.exe': typed, 'Ilson.exe': on, 'lost, the tab': typed, 'the tab': on,
    'in doubt': `${lost}, so it is not known whether this was applied. ${run} press again in this tab. ${twice} ${entered}`, 'in doubt, then back': `Connected again. It is not known whether what you pressed was applied. Press again to find out. ${twice}`,
    reading: `${lost}. ${run} come back to this tab.`, closed: 'Lost contact with Ilson Manager', 'closed, then back': ['', false, 'A change of access is reviewed before it applies.'],
    empty: true, 'empty, then back': true, screen: ['', true], 'screen, then back': ['', false] })
}))

test('a window that opens while nobody answers says why, and goes on by itself once the manager is back', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  await f.connect([])
  addressed(f)
  const { lose, calm, again } = await losing(page), told: Record<string, unknown> = {}
  // What the window on top says, whether it has nothing to show yet, and whether it offers to try again.
  const shown = () => page.evaluate(() => {
    const s = [...document.querySelectorAll('dialog[open]')].at(-1)
    return [s.querySelector('.sheet-note').textContent, s.innerText.includes('could not be loaded'), !!s.querySelector('[data-fk="check-again"]')]
  })
  const cards = () => says(page, 'dialog[open] .connect-steps')
  for (const [what, gone, way, last] of [['a connection', 'all', ['#tab-server'], '#panel-server ' + fk('connect')], ['a tunnel', 'all', ['#tab-settings', 'address', 'way:openai'], 'way-tunnel'],
    ['the address', 'tailscale inspect', ['#tab-settings'], 'address']] as const) {
    await go(page, ...way)
    await calm()
    await lose(gone)
    await go(page, last)
    await calm()
    const lost = await shown()
    await lose()
    await page.evaluate(() => { (globalThis as any).dispatchEvent(new Event('focus')) })
    await calm()
    told[what] = [...lost, ...await shown()]
    if (what === 'the address') {
      const before = await cards()
      await lose(gone)
      await again()
      told['F5 with the address on show'] = [before.includes('Get Tailscale ready'), await cards() === before, ...await shown()]
      await lose()
    }
    await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); while (topSheet()) topSheet().close() })
  }
  const lost = 'Error: The connection is lost', run = 'Run Ilson.exe in the Ilson folder, then come back to this tab.', typed = `${lost}, so it cannot be saved now. ${run} What you entered stays here.`
  assert.deepEqual(told, { 'a connection': [`${lost}. ${run}`, true, true, '', false, false], 'a tunnel': [`${lost}. ${run}`, true, true, '', false, false],
    'the address': [typed, true, true, '', false, false], 'F5 with the address on show': [true, true, typed, false, false] })
}))

test('a window that waits for something says when the manager is gone, though not for one lost answer, and goes on once it is back', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  await f.connect([])
  addressed(f)
  const { lose, calm } = await losing(page), note = () => says(page, 'dialog[open] .sheet-note')
  const told = (words: string) => page.wait(words, words => document.querySelector('dialog[open] .sheet-note').textContent.startsWith(words), words)
  await go(page, '#panel-server ' + fk('connect'))
  await calm()
  assert.match(await says(page, 'dialog[open] .connect-left'), /left$/)
  assert.equal(await note(), '')
  await lose('connection inspect inspect')
  await page.wait('a few answers lost', () => (globalThis as any).asked.filter((name: string) => name === 'connection inspect inspect').length > 2)
  assert.equal(await note(), '')
  await lose('all')
  await told('Error: The connection is lost. Run Ilson.exe in the Ilson folder, then come back to this tab.')
  await lose()
  await told('Connected again.')
}))

test('the sign-in window keeps what it knows while nobody answers, and signs in once however often it is pressed', { skip, timeout: 90000 }, t => open(t, async page => {
  // Played: the real sign-in opens the browser of this PC.
  const none = { saved: false, state: 'idle' }, pending = { saved: false, state: 'pending' }
  const { lose, calm } = await losing(page, { 'oauth status': none, 'oauth login': pending, 'oauth cancel': { saved: false, state: 'cancelled' } })
  const host = (state: object) => page.evaluate(state => { (globalThis as any).played['oauth status'] = state }, state)
  const note = () => says(page, 'dialog[open] .sheet-note'), body = () => says(page, 'dialog[open] .sheet-body'), told: Record<string, unknown> = {}
  const turns = (words: string) => page.wait(words, words => document.querySelector('dialog[open] .sheet-note').textContent.startsWith(words), words)
  // Agrees where it is asked to. How often the sign-in was really started by this press.
  const signIn = async () => {
    await go(page, 'oauth-login')
    await calm()
    if (await page.evaluate(() => document.querySelectorAll('dialog[open]').length > 1)) await page.click('dialog[open] .sheet-actions .primary')
    await calm()
    return page.evaluate(() => (globalThis as any).asked.filter((name: string) => name === 'oauth login').length)
  }
  await go(page, '#tab-settings', 'oauth')
  for (const [name, text] of [['oauth-url', 'https://mcp.example.com/mcp'], ['oauth-account', 'docs']] as const) await type(page, 'dialog[open] ' + fk(name), text)
  await go(page, 'oauth-check')
  await calm()
  const known = await body()
  assert.match(known, /No sign-in in progress/)
  await lose('all')
  await go(page, 'oauth-check')
  await calm()
  told.lost = [await note(), await body() === known]
  await lose('answer of oauth login')
  told.first = [await signIn(), await note()]
  await host(pending)
  await lose()
  told.second = [await signIn(), (await body()).startsWith('Sign in in your browser')]
  const lost = 'Error: The connection is lost', run = 'Run Ilson.exe in the Ilson folder, then', twice = 'It is never applied twice.', entered = 'What you entered stays here.'
  assert.deepEqual(told, { lost: [`${lost}, so it cannot be saved now. ${run} come back to this tab. ${entered}`, true],
    first: [1, `${lost}, so it is not known whether this was applied. ${run} press again in this tab. ${twice} ${entered}`], second: [0, true] })

  // While it waits, it looks by itself. Whether it was cancelled is not known until then.
  await lose('answer of oauth cancel')
  await go(page, 'oauth-cancel')
  await calm()
  assert.equal(await note(), `${lost}, so it is not known whether this was applied. ${run} press again in this tab. ${twice}`)
  await turns('Waiting for the sign-in to finish')
  await lose('all')
  await turns(`${lost}. ${run} come back`)
  assert.match(await body(), /^Sign in in your browser/)
  await host({ saved: true, state: 'succeeded' })
  await lose()
  await turns('✓ Signed in.')
  // With nobody there to cancel it, the window closes all the same.
  await signIn()
  await lose('all')
  await turns(lost)
  await press(page, 'Escape', 27)
  await closed(page)
  await page.wait('the notice', () => !document.querySelector('#gate').hidden)
}))

test('a second press after a lost answer tells that the first may have been applied, and shows what is saved now', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect(), key = hash(c.connection).slice(0, 12)
  await c.add('worker')
  const { lose, calm } = await losing(page), main = 'dialog.sheet .sheet-actions .primary'
  const twice = async (name: string) => {
    await lose('answer of ' + name)
    await page.click(main)
    await calm()
    assert.match(await says(page, 'dialog.sheet .sheet-note'), /it is not known whether this was applied\. .* press again in this tab\. It is never applied twice\./)
    await lose()
    await page.click(main)
    await calm()
    assert.match(await says(page, 'dialog.sheet .sheet-note'), /^Error: What you pressed before may have been applied/)
  }
  await page.click('#tab-settings')
  await calm()
  await page.click(fk('harness-guide-edit'))
  await calm()
  await page.click('dialog.sheet textarea')
  await page.send('Input.insertText', { text: 'work' })
  await twice('harnessGuide apply')
  assert.match(await page.evaluate(() => document.querySelector('dialog.sheet textarea').value), /work/)
  // The text saved now is this one, so nothing is left to save and the window closes without a question.
  await press(page, 'Escape', 27)
  await closed(page)

  const renew = async () => {
    await go(page, '#tab-access', 'conn:' + key, 'advanced', 'sub-grants', 'grant-renew:worker')
    await page.wait('the grant', () => document.querySelector('dialog.sheet .review-head'))
    await calm()
    return says(page, 'dialog.sheet .review-head')
  }
  const before = await renew()
  await page.click('dialog.sheet .chip-option:first-child')
  await page.click(main)
  await calm()
  await page.click('dialog.sheet .consent input')
  await twice('grant apply renew')
  const now = await says(page, 'dialog.sheet .review-head')
  assert.notEqual(now, before)
  await press(page, 'Escape', 27)
  await closed(page)
  assert.equal(now, await renew())
}))

// A sentence in the windows on show that says nothing was done.
const against = (page: Page) => page.evaluate(() => /[^.\n]*\b([Nn]ot (yet )?(been )?(applied|installed|approved|saved)|Nothing (was|has|is)|did not change)\b[^.\n]*/
  .exec([...document.querySelectorAll('dialog[open]')].map((s: any) => s.innerText).join('\n'))?.[0].trim() ?? '')
test('no window applies a press twice, or says the opposite of what the first one did', { skip, timeout: 150000 }, t => open(t, async (page, f) => {
  const { key, call, hand } = await furnished(f), { lose, calm } = await losing(page), wrong: string[] = []
  writeFileSync(join(f.project, 'AGENTS.md'), 'rules')
  assert.ok((await call('pc_read', read)).projectGuidance)
  const top = 'dialog.sheet:last-of-type ', write = (name: string, text: string) => type(page, top + fk(name), text)
  const inspect = (action: string, key?: string) => manageConnection('inspect', { action, key }) as Record<string, any>
  const settings = () => JSON.parse(readFileSync(join(f.home, 'config.json'), 'utf8'))
  // The button that goes on, with every box ticked.
  const main = async () => {
    await page.evaluate(top => { for (const box of document.querySelectorAll(top + '.consent input:not(:checked)')) box.click() }, top)
    await page.click(top + ':is(.sheet-actions .primary, .sheet-actions .danger-filled)')
  }
  // name: the call that is done while its answer is lost. begin: opens the window, up to the press. stored: what it changes.
  const applied = /^Error: What you pressed before may have been applied\. Check what is saved now\./
  async function twice(what: string, name: string, begin: () => Promise<unknown>, stored: () => unknown, { act = main, again = act, now = applied }: { act?: () => Promise<unknown>, again?: () => Promise<unknown>, now?: RegExp } = {}) {
    await calm()
    await begin()
    await calm()
    const before = JSON.stringify(await stored())
    await lose('answer of ' + name)
    await act()
    await calm()
    const note = () => page.evaluate(top => document.querySelector(top + '.sheet-note')?.textContent ?? 'the window closed', top), first = await note(), done = JSON.stringify(await stored())
    if (done === before || !/ It is never applied twice\./.test(first)) wrong.push(`${what}, once: ${first}`)
    const opposite = await against(page)
    if (opposite) wrong.push(`${what}, once, says: ${opposite}`)
    await lose()
    await again()
    await calm()
    const second = await note()
    if (!now.test(second) || JSON.stringify(await stored()) !== done) wrong.push(`${what}: ${second}`)
    await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); while (topSheet()) topSheet().close() })
  }

  const open = (id: string, ...names: string[]) => go(page, '#tab-access', 'conn:' + id, ...names)
  const edited = async (text: string) => { await open(key, 'memo-edit'); await write('memo', text) }, memo = () => inspect('details', key).memo
  await twice('the same memo', 'connection apply memo', () => edited('one'), memo)
  await twice('another memo', 'connection apply memo', () => edited('two'), memo, { again: async () => { await write('memo', 'three'); await main() },
    now: /^Error: What you pressed before may have been applied\. Check what is saved now\.\nThe memo saved now: two\nSaving replaces it with yours\.$/ })
  const waiting = () => inspect('approvals', key).items.length, request = () => open(key, 'approvals', 'approval:')
  await twice('an approval', 'connection apply decide', request, waiting)
  await twice('an approval, then F5', 'connection apply decide', request, waiting, { again: () => press(page, 'F5', 116) })
  await twice('the end of a grant', 'grant apply end', () => open(hand, 'advanced', 'sub-grants', 'grant-retire:worker'), () => inspect('details', hand).grants.map((g: any) => g.status), { now: /^Error: This grant has already ended/ })
  const send = () => page.click('dialog[open] [data-fk^="guidance-send:"]')
  await twice('instructions', 'connection apply guidance', () => open(key, 'guidance'), () => inspect('guidance', key).items[0].send, { act: send })
  const files = async () => ((await localMcp('list', {})).items as any[]).find(x => x.name === 'files').revision
  await twice('another guide', 'harnessGuide apply', async () => {
    await page.click('#tab-settings')
    await calm()
    await go(page, 'harness-guide-edit')
    await calm()
    await write('guide-area', 'Mine.')
  }, () => manageHarnessGuide('inspect').text, { again: async () => {
    await write('guide-area', 'Mine, and more.')
    await main()
    await calm()
    // The text saved now is their own.
    if (/another window/.test(await says(page, top + '.sheet-body'))) wrong.push('another guide: another window is blamed')
  } })
  await twice('a server', 'mcp save', async () => {
    await go(page, '#tab-mcp', 'mcp-open:files', 'mcp-edit')
    await page.wait('the form', s => document.querySelector(s), fk('edit-args'))
    await write('edit-args', 'mine.mjs')
  }, files, { act: async () => {
    await page.click(fk('edit-save'))
    await windows(page, 2)
    await main()
  } })
  // What the wizard adds. It is there once, as is the copy that was reviewed.
  const copies = () => [existsSync(join(f.home, 'library')) && readdirSync(join(f.home, 'library')).length, readdirSync(join(f.home, 'skills'))], offered = join(f.root, 'offered')
  writeSkill({ home: offered }, 'one')
  await twice('added skills', 'library install', async () => {
    await go(page, '#tab-skills', 'skills-add')
    await calm()
    await write('root', join(offered, 'skills'))
    await go(page, 'list-skills', 'skill:one', 'build-review')
  }, copies)
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const { id, method } = body ? JSON.parse(body) : {} as any, tools = [{ name: 'ping', description: 'Ping.', inputSchema: { type: 'object' } }]
    const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'one', version: '1' } } : method === 'tools/list' ? { tools } : null
    if (id === undefined) return void res.writeHead(body ? 202 : 405).end()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...result ? { result } : { error: { code: -32601, message: 'Method not found' } } }))
  }).listen(0, '127.0.0.1')
  t.after(() => { server.close(); server.closeAllConnections() })
  await once(server, 'listening')
  // A pasted config names its server. Agents see that name, not the one of the program file.
  await go(page, '#tab-mcp', 'mcp-add')
  await calm()
  writeFileSync(join(f.root, 'server.mjs'), '')
  await write('paste', JSON.stringify({ mcpServers: { 'my-search': { command: process.execPath, args: [join(f.root, 'server.mjs')] } } }))
  await page.wait('the names from the config', () => Array.from(document.querySelectorAll('dialog[open] details.more input'), (x: any) => x.value).includes('my_search'))
  await press(page, 'Escape', 27)
  await closed(page)
  await twice('an added server', 'library install', async () => {
    await go(page, '#tab-mcp', 'mcp-add')
    await calm()
    await write('paste', `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`)
    await go(page, 'discover')
    await windows(page, 2)
    await page.click('dialog[open] .sheet-actions .primary')
    await go(page, 'tools-all', 'build-review')
  }, async () => [copies(), (await localMcp('list', {})).items])
  await twice('a deleted copy', 'library remove', () => go(page, '#tab-skills', 'skills-history'), copies, { act: async () => {
    await page.click(top + '[data-fk^="lib-del:"]')
    await windows(page, 2)
    await main()
  }, again: async () => {
    // The list still shows it, as nothing was read since.
    await page.click(top + 'tr:last-of-type [data-fk^="lib-del:"]')
    await windows(page, 2)
    await main()
  } })
  await twice('a deleted connection', 'connection apply delete', () => open(hand, 'delete'), () => inspect('details', hand).status, { now: /^Error: The connection cannot be found\. It may already be deleted\./ })

  // The port and the address are for a server that is off.
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  const reopened = async (...names: string[]) => { await page.click('#tab-settings'); await calm(); await press(page, 'F5', 116); await calm(); await go(page, ...names); await calm() }
  await twice('the port', 'connection apply port', async () => { await reopened('port'); await write('port', '25191'); await main() }, () => settings().port)
  // Only the first address is saved without a review.
  const { revision } = manageConnection('preview', { action: 'delete', key }) as Record<string, any>, { publicUrl: _, ...rest } = settings(), db = openDatabase()
  assert.equal(manageConnection('apply', { action: 'delete', key, revision }).status, 'ok')
  try { db.exec('DELETE FROM flags') } finally { db.close() }
  writeFileSync(join(f.home, 'config.json'), JSON.stringify(rest))
  await twice('the first address', 'connection apply address', async () => { await reopened('address', 'way:own'); await write('address', 'https://first.example.com') }, () => settings().publicUrl)
  assert.deepEqual(wrong, [])
}))

test('while it is not known what a press did, no step and no question of its window says that nothing was done', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { key, hand } = await furnished(f), offered = join(f.root, 'offered')
  writeSkill({ home: offered }, 'one')
  const { lose, calm } = await losing(page), wrong: string[] = [], top = 'dialog.sheet:last-of-type '
  const main = async () => {
    await page.evaluate(top => { for (const box of document.querySelectorAll(top + '.consent input:not(:checked)')) box.click() }, top)
    await page.click(top + ':is(.sheet-actions .primary, .sheet-actions .danger-filled)')
    await calm()
  }
  const button = async (label: string) => {
    await page.evaluate(({ top, label }) => { [...document.querySelectorAll(top + 'button')].find((b: any) => b.textContent.trim() === label).click() }, { top, label })
    await calm()
  }
  const says = async (what: string) => {
    const note = await page.evaluate(() => document.querySelector('dialog.sheet .sheet-note')?.textContent ?? 'the window is gone'), opposite = await against(page)
    if (!note.includes('t is not known whether ')) wrong.push(`${what}: ${note}`)
    if (opposite) wrong.push(`${what} says: ${opposite}`)
  }
  // Loses the answer of a press that went through, and closes the window as far as its question.
  const lost = async (what: string, ...names: string[]) => {
    await lose(...names)
    await main()
    await says(what)
  }
  const closing = async (what: string) => {
    await press(page, 'Escape', 27)
    await calm()
    await says(what + ', closing')
    if (await page.evaluate(() => document.querySelectorAll('dialog[open]').length) === 2) await press(page, 'Escape', 27)
    else wrong.push(what + ' closes without a question')
    await calm()
    await says(what + ', kept open')
    await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); topSheet()?.close() })
    await lose()
    await calm()
  }

  const choose = (at: number) => page.evaluate(({ top, at }) => { [...document.querySelectorAll(top + '[data-fk^="preset:"]:not(:checked)')].at(at).click() }, { top, at })
  await go(page, '#tab-access', 'conn:' + key, 'policy-open')
  await calm()
  await choose(0)
  await main()
  await lost('the policy', 'answer of connection apply policy')
  await button('Back')
  await says('the policy, Back')
  await choose(-1)
  await says('the policy, another choice')
  await closing('the policy')

  // With nobody there, this window cannot look up what was saved either.
  await go(page, 'conn:' + hand, 'advanced', 'sub-grants', 'grant-edit:worker')
  await calm()
  await page.evaluate(top => { document.querySelector(top + '.sheet-body input[type="radio"]:not(:checked, :disabled)').click() }, top)
  await main()
  await lost('a grant', 'answer of grant apply edit', 'connection inspect details')
  await button('Back')
  await says('a grant, Back')
  await closing('a grant')

  await go(page, '#tab-skills', 'skills-add')
  await calm()
  await type(page, top + fk('root'), join(offered, 'skills'))
  await go(page, 'list-skills', 'skill:one', 'build-review')
  await calm()
  await lost('added skills', 'answer of library install')
  await press(page, 'F5', 116)
  await calm()
  await says('added skills, F5')
  await closing('added skills')
  assert.deepEqual(wrong, [])
}))

test('Escape pressed again leaves a window that is working or asks first, with what is typed there', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const c = await f.connect([])
  const { lose, calm, hold } = await losing(page)
  await access(page, c.connection)
  await page.click(fk('memo-edit'))
  await page.send('Input.insertText', { text: 'work' })
  await lose('connection preview memo')
  const { asked, arrive } = await hold('connection preview memo')
  await press(page, 'Enter', 13, '\r')
  await asked()
  for (let i = 0; i < 3; i++) await press(page, 'Escape', 27)
  await arrive()
  await windows(page, 1)
  assert.deepEqual(await cursor(page), ['memo', 'work', 4, 4])
  await press(page, 'Escape', 27)
  await closed(page)

  await page.click('#tab-settings')
  await calm()
  await page.click(fk('harness-guide-edit'))
  await calm()
  await page.click('dialog[open] textarea')
  await page.send('Input.insertText', { text: 'work' })
  // It asks, and the next press goes back to the text, however often.
  for (const n of [2, 1, 2, 1, 2, 1]) {
    await press(page, 'Escape', 27)
    await windows(page, n)
  }
  assert.match(await page.evaluate(() => document.querySelector('dialog[open] textarea').value), /work/)
}))

// What a part of the page takes from a person when it is drawn or read again. Everything in it is unfolded and typed in first, and then the
// keyboard stands on one control after the other. selector: a screen, drawn from what it has; without one the window on top, read as by F5, and once
// more while nobody answers.
const taken = (page: Page, selector = '', module = '', screen = '') => page.evaluate(async ({ selector, module, screen }) => {
  const w = globalThis as any, { topSheet } = await import('/dom.js' as string), s = topSheet(), root = selector ? document.querySelector(selector) : s.dialog, lost: string[] = []
  const rest = () => new Promise(done => setTimeout(done, 5))
  const calm = async () => { do { await rest(); await rest() } while (root.matches('.is-busy')) }
  await calm()
  const draw = selector ? await import(module).then(m => (screen ? m[screen] : m).draw) : async () => { await s.onRefresh(); await calm() }
  const all = (which = 'button, a[href], input, select, textarea, summary, [tabindex="0"]') => [...root.querySelectorAll(which)]
    .filter((el: any) => el.getClientRects().length && !el.closest('[inert]') && !el.matches(':disabled'))
  const named = (el: any) => el.dataset?.fk ?? el.tagName + ' ' + el.textContent.trim().slice(0, 30), folded = (el: any) => el.matches('summary') ? !el.parentElement.open : el.getAttribute('aria-expanded') === 'false'
  for (let i = 0, el; el = all('summary, [aria-expanded]')[i]; i++) if (folded(el)) el.click()
  await calm()
  const boxes = () => all('input:not([type="checkbox"], [type="radio"]), textarea').filter((el: any) => !el.readOnly)
  for (const box of selector ? [] : boxes()) { box.focus(); document.execCommand('insertText', false, 'abc') }
  const state = () => all().map((el: any) => [named(el), el.value, el.checked, folded(el)].join(' ')).join('\n'), before = state()
  const again = async (what: string) => {
    const scrolled = selector ? document.documentElement : s.body
    scrolled.scrollTop = 40
    const { scrollTop } = scrolled
    await draw()
    if (state() !== before) lost.push(what + ': ' + state().split('\n').filter(x => !before.includes(x)).join(', '))
    // A shorter status line leaves more room, so there may be less to scroll.
    if (Math.abs(scrolled.scrollTop - Math.min(scrollTop, scrolled.scrollHeight - scrolled.clientHeight)) > 1) lost.push(what + ': the place')
  }
  // In a window each time is an answer of the manager, so not every control has its turn.
  const count = all().length, step = selector ? 1 : Math.ceil(count / 5)
  for (let i = 0; i < count; i += step) {
    const el: any = all()[i], box = boxes().includes(el)
    el.focus()
    if (box) el.setSelectionRange(1, 2)
    await again(named(el))
    const now: any = document.activeElement
    if (now !== all()[i] || box && el.value.length > 1 && now.selectionStart + now.selectionEnd !== 3) lost.push('the keyboard on ' + named(el) + ' went to ' + named(now))
  }
  if (selector) return { count, lost }
  w.lost = ['all']
  await again('unanswered')
  if (!/^Error: The connection is lost(, so it cannot be saved now)?\. Run Ilson\.exe .*/.test(s.note.textContent)) lost.push('unanswered: says ' + s.note.textContent)
  w.lost = []
  await again('answered again')
  return { count, lost }
}, { selector, module, screen })
// A manager with something in every screen and window.
async function furnished(f: Awaited<ReturnType<typeof engine>>) {
  const { key, call } = await asking(f), c = await f.connect(), path = join(f.home, 'agents', 'first', 'policy-111111111111')
  await c.add('worker')
  addressed(f)
  for (const name of ['alpha', 'beta', 'gamma']) writeSkill(f, name)
  for (const name of ['files', 'notes']) assert.equal((await localMcp('save', { name, config: { ...example, cwd: f.root } })).status, 'ok')
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'log.jsonl'), Array.from({ length: 12 }, (_, i) => JSON.stringify({ time: new Date(Date.now() - 1000 * i).toISOString(), connection: 'first', agent: 'policy-111111111111',
    tool: 'pc_exec', code: 'ok', ref: 'job' + i, command: `row ${i}\n` + 'line\n'.repeat(30) }) + '\n').join(''))
  return { key, call, hand: hash(c.connection).slice(0, 12) }
}
// Presses these one after the other, each as soon as it is there.
const go = async (page: Page, ...names: string[]) => {
  for (const name of names) await page.wait('the button ' + name, s => {
    const el = [...document.querySelectorAll(s)].at(-1)
    if (!el || el.disabled || el.closest('[inert]') || el.closest('dialog')?.matches('.is-busy')) return
    if (el.getAttribute('aria-expanded') !== 'true') el.click()
    return true
  }, name.startsWith('#') ? name : `:is(#app, dialog[open]) [data-fk${name.endsWith(':') ? '^' : ''}="${name}"]`)
}
const origins = { 'skills origins': { status: 'ok', items: [{ name: 'alpha', state: 'read', newer: true, changed: ['SKILL.md'] }] } }

// The one tool that draws again (render in dom.js) keeps what a person is doing there. Contents replaced beside it would lose that.
test('only the shared tool replaces what a screen or a window shows', () => {
  const web = join(import.meta.dirname, '../manager/web')
  assert.deepEqual(readdirSync(web).filter(name => name.endsWith('.js') && /\.(replaceChildren|replaceWith|innerHTML|outerHTML|insertAdjacentHTML)\b/.test(readFileSync(join(web, name), 'utf8'))),
    // The other one runs before any screen is there.
    ['dom.js', 'start.js'])
})

test('what comes late does not cut off a word that an input method still puts together', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  writeSkill(f, 'alpha')
  writeSkill({ home: join(process.env.USERPROFILE!, '.claude') }, 'one')
  const { calm, hold } = await losing(page, origins)
  await page.click('#tab-skills')
  await calm()
  for (const [read, box, begin, shown] of [['skills origins', 'skills-search', () => press(page, 'F5', 116), '#panel-skills [data-fk="skills-update-all"]'],
    ['imports skills', 'root', () => page.click(fk('skills-add')), 'dialog[open] [data-fk^="found:"]']] as const) {
    const { asked, arrive } = await hold(read)
    await begin()
    await asked()
    await page.click(fk(box))
    await page.send('Input.imeSetComposition', { text: '하', selectionStart: 1, selectionEnd: 1 })
    await arrive()
    assert.deepEqual(await cursor(page), [box, '하', 1, 1])
    // The same word goes on, and then what came is drawn.
    await page.send('Input.imeSetComposition', { text: '한', selectionStart: 1, selectionEnd: 1 })
    await page.send('Input.insertText', { text: '한' })
    await calm()
    assert.deepEqual(await cursor(page), [box, '한', 1, 1])
    await page.evaluate(() => { document.activeElement.select(); document.execCommand('delete') })
    await page.wait('what came', s => document.querySelector(s), shown)
  }
}))

test('every screen drawn again leaves the keyboard, the cursor, what is open and its place', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const { key, hand } = await furnished(f), { calm } = await losing(page, origins), wrong: string[] = []
  const look = async (what: string, name: string, module = name, screen = '') => {
    await calm()
    const { count, lost } = await taken(page, '#panel-' + name, `/${module}.js`, screen)
    assert.ok(count > 5, what)
    wrong.push(...lost.map(x => what + ': ' + x))
  }
  for (const name of ['server', 'activity', 'settings', 'about']) { await go(page, '#tab-' + name); await look(name, name) }
  for (const name of ['skills', 'mcp']) { await go(page, '#tab-' + name); await look(name, name, 'resources', name) }
  for (const id of [key, hand]) {
    await go(page, '#tab-access', 'conn:' + id)
    await look('the connection', 'access')
    for (const part of id === hand ? ['grants', 'scope', 'tools'] : ['tools']) { await go(page, 'advanced', 'sub-' + part); await look(part, 'access') }
  }
  assert.deepEqual(wrong, [])
}))

test('every window read again leaves what is open, typed and chosen there, also while nobody answers', { skip, timeout: 120000 }, t => open(t, async (page, f) => {
  const { key, hand } = await furnished(f), { calm } = await losing(page, origins), wrong: string[] = []
  const look = async (...way: string[]) => {
    await go(page, ...way)
    await page.wait('the window of ' + way.at(-1), () => document.querySelector('dialog[open]'))
    await calm()
    const what = way.at(-1)!, { count, lost } = await taken(page)
    assert.ok(count > 1, what)
    wrong.push(...lost.map(x => what + ': ' + x))
    // Closed without a question, as what was typed is not of use here.
    await page.evaluate(async () => { const { topSheet } = await import('/dom.js' as string); while (topSheet()) topSheet().close() })
  }
  for (const name of ['memo-edit', 'rename', 'policy-open', 'sync-open', 'guidance', 'sent-open', 'approvals', 'delete']) await look('#tab-access', 'conn:' + key, name)
  await look('approvals', 'approval:')
  for (const [part, name] of [['grants', 'grant'], ['grants', 'trust'], ['grants', 'grant-edit:'], ['grants', 'grant-renew:'], ['grants', 'grant-retire:'], ['scope', 'scope-edit'], ['tools', 'tools-library']] as const)
    await look('#tab-access', 'conn:' + hand, 'advanced', 'sub-' + part, name)
  await look('#tab-skills', 'skill-open:alpha')
  await look('#tab-mcp', 'mcp-open:files')
  await look('#tab-mcp', 'mcp-open:files', 'mcp-edit')
  await look('#tab-server', 'connect')
  for (const way of [[], ['way:own'], ['way:openai']]) await look('#tab-settings', 'address', ...way)
  await look('#tab-settings', 'harness-guide-edit')
  assert.deepEqual(wrong, [])
}))

// An agent at work: n records so far.
function working(f: { home: string }) {
  const path = join(f.home, 'agents', 'first', 'policy-111111111111'), start = Date.now() - 100_000
  mkdirSync(path, { recursive: true })
  return (n: number) => writeFileSync(join(path, 'log.jsonl'), Array.from({ length: n }, (_, i) => JSON.stringify({ time: new Date(start + i * 1000).toISOString(),
    connection: 'first', agent: 'policy-111111111111', tool: 'pc_exec', code: 'ok', ref: 'job' + i, command: 'row ' + i }) + '\n').join(''))
}

test('new activity does not close a drop-down list that is open, and is on show once it is closed', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const records = working(f)
  records(3)
  const { calm, poll } = await losing(page), list = fk('filter-tool')
  const seen = () => page.evaluate(s => { const el = document.querySelector(s); return [document.querySelectorAll('[data-list="history"] tbody tr').length, el.matches(':open'), document.activeElement === el] }, list)
  await page.click('#tab-activity')
  await calm()
  await page.click(list)
  await page.wait('the open list', s => document.querySelector(s).matches(':open'), list)
  records(5)
  await poll()
  await delay(500)
  assert.deepEqual(await seen(), [3, true, true])
  await press(page, 'Escape', 27)
  await page.wait('the new activity', () => document.querySelectorAll('[data-list="history"] tbody tr').length === 5)
  assert.deepEqual(await seen(), [5, false, true])
}))

test('new activity leaves an explanation open and the keyboard on it', { skip, timeout: 90000 }, t => open(t, async (page, f) => {
  const records = working(f)
  records(3)
  const { calm, poll } = await losing(page)
  await page.click('#tab-activity')
  await calm()
  const fold = '#panel-activity .stack > .card:last-child > details:last-child > summary'
  await page.click(fold)
  records(5)
  await poll()
  assert.deepEqual(await page.evaluate(s => {
    const summary = document.querySelector(s)
    return [document.querySelectorAll('[data-list="history"] tbody tr').length, summary.parentElement.open, document.activeElement === summary]
  }, fold), [5, true, true])
}))
