// The window for a new connection against a real router in a temporary home, with the sign-in page beside it in a second
// browser. Judged by what is stored and by what both pages show.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { manageConnection } from '../src/connection-management.ts'
import { startRouter } from '../src/router.ts'
import { hash, openDatabase } from '../src/state.ts'
import { startWebManager } from '../src/web-manager.ts'
import { findBrowser, openPage } from './browser.ts'
import { until } from './engine/fixture.ts'
import { callback, registration, setup, verifier } from './fixture.ts'
import { address, entry, fakeTailscale } from './tailscale-fixture.ts'

// Only inside the functions evaluated in the page.
declare const document: any, MutationObserver: any
const executable = findBrowser()
const options = { skip: !executable && 'ILSON_TEST_BROWSER names no browser', timeout: 90000 }
type Page = Awaited<ReturnType<typeof openPage>>
// In the first steps, and later in its own card.
const connectButton = '#panel-server [data-fk="first-connect"], #panel-server [data-fk="connect"]'
const fk = (name: string) => `dialog[open] [data-fk="${name}"]`
const text = (page: Page, selector: string) => page.wait(selector, s => document.querySelector(s)?.textContent, selector)
const says = (page: Page, words: string, selector = 'dialog[open]') => page.wait('"' + words + '"',
  ({ words, selector }) => document.querySelector(selector)?.textContent.includes(words), { words, selector })
// Chooses from the list of names and answers what the button says then.
const picked = (page: Page, name: string) => page.evaluate(({ s, name }) => {
  const list = document.querySelector(s)
  list.value = name
  list.dispatchEvent(new Event('change', { bubbles: true }))
  return document.querySelector('dialog[open] .sheet-actions .primary').textContent
}, { s: fk('label'), name })
const value = (page: Page, name: string) => page.evaluate(s => document.querySelector(s)?.value, fk(name))
// The page first shows the server as it knew it, and the startup row above still moves the buttons: press without the mouse.
async function fromSettings(page: Page, name: string) {
  await page.click('#tab-settings')
  await page.wait('the button ' + name, name => {
    const button = document.querySelector('#panel-settings [data-fk="' + name + '"]')
    if (!button || button.getAttribute('aria-disabled') === 'true') return
    button.click()
    return true
  }, name)
}
const inspect = () => manageConnection('inspect', { action: 'inspect' }) as Record<string, any>

async function open(t: TestContext, act: (page: Page, f: Awaited<ReturnType<typeof setup>> & {
  fake: ReturnType<typeof fakeTailscale>, request(): Promise<Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['attempt']>>>, start(): Promise<string>, client(): Promise<string>
}) => Promise<void>, connect?: string | true, before?: (f: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) {
  const f = await setup(t, false, undefined, { shells: { powershell: null, bash: null } }, false, Date.now)
  // A new folder for a connection goes under the user's profile, which must not be the real one.
  const previous = process.env.USERPROFILE, profile = join(f.root, 'profile')
  mkdirSync(profile)
  process.env.USERPROFILE = profile
  t.after(() => { process.env.USERPROFILE = previous })
  await before?.(f)
  let id: string | undefined
  const client = async () => {
    if (!id) {
      const reply = await f.post('/register', JSON.stringify(registration), { 'Content-Type': 'application/json' })
      assert.equal(reply.status, 201)
      id = (await reply.json() as { client_id: string }).client_id
    }
    return id
  }
  const start = async () => f.url + '/authorize?' + new URLSearchParams({ client_id: await client(), response_type: 'code', state: 'one',
    redirect_uri: callback, code_challenge: hash(verifier), code_challenge_method: 'S256' })
  const fake = fakeTailscale(f.root)
  const session = await startWebManager(undefined, undefined, { port: 0, connect, find: async () => f.root, funnel: fake.funnel })
  try {
    const page = await openPage(executable!, session.url)
    try {
      await page.opened()
      await act(page, { ...f, fake, client, start, request: async () => f.attempt(await client()) })
      assert.deepEqual(page.errors, [])
      fake.check()
    } finally { await page.close() }
  } finally {
    session.close()
    await session.closed
  }
}

test('without Madang on this PC nothing leads to it', options, async t => {
  await setup(t, false, undefined, { shells: { powershell: null, bash: null } }, false, Date.now)
  let asked = 0
  const session = await startWebManager(undefined, undefined, { port: 0, find: async () => { asked++; return undefined } })
  try {
    const page = await openPage(executable!, session.url)
    try {
      await page.opened()
      await until(() => asked > 0)
      assert.equal(await page.evaluate(() => document.querySelector('#go-madang').checkVisibility()), false)
    } finally { await page.close() }
  } finally {
    session.close()
    await session.closed
  }
})

test('allowing in the window sends the sign-in page on, and the window ticks the sign-in and offers Madang', options, t => open(t, async (page, f) => {
  // Madang is on this PC, so the bar leads to it. The stub's folder holds no Madang.exe.
  await page.wait('the way to Madang', () => document.querySelector('#go-madang')?.checkVisibility())
  // Nothing in the bar runs into another part of it, and the page stays as wide as the window.
  for (const width of [320, 390, 600, 1280]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
    assert.deepEqual(await page.evaluate(() => {
      const bar = document.querySelector('header.bar')
      const parts = [...bar.querySelectorAll(':scope > :not(.bar-late), .bar-late > *')].filter((e: any) => e.checkVisibility() && e.offsetWidth).map((e: any) => ({ id: e.id || e.className, left: e.getBoundingClientRect().left, right: e.getBoundingClientRect().left + Math.max(e.offsetWidth, e.scrollWidth), top: e.offsetTop }))
      return [document.documentElement.scrollWidth <= document.defaultView.innerWidth, ...parts.filter((a: any, i: number) => parts.some((b: any, j: number) => j > i && a.right > b.left + 1 && Math.abs(a.top - b.top) < 20)).map((e: any) => e.id)]
    }), [true], width + ' px')
  }
  await page.click('#go-madang')
  await says(page, 'Run Madang.exe', '#note')
  assert.equal(inspect().until, null)
  await page.click(connectButton)
  // Opening is enough: no review, no consent, and accepting has begun.
  await says(page, 'https://example.com/mcp')
  assert.ok(inspect().until > Date.now())
  // Copied on opening, and said on the button. Another copy takes that over, and a redraw keeps it.
  const copies = () => page.evaluate(() => [...document.querySelectorAll('dialog[open] .copyline .btn')].map(e => e.textContent))
  await says(page, 'Copied', 'dialog[open] .copyline .copied')
  assert.deepEqual(await copies(), ['Copied', 'Copy name'])
  await page.click('dialog[open] .connect-name .btn')
  await says(page, 'Copied', 'dialog[open] .connect-name .copied')
  assert.deepEqual(await copies(), ['Copy address', 'Copied'])
  assert.equal(await page.evaluate(() => document.querySelector('dialog[open] .sheet-note').textContent), '')
  assert.equal(await page.evaluate(() => document.querySelectorAll('dialog[open] input[type=checkbox]:not(details *)').length), 0)
  const browser = await openPage(executable!, await f.start(), 'ko-KR')
  try {
    const number = await text(browser, '#number')
    assert.match(number, /^\d{3} \d{3}$/)
    assert.equal(await browser.evaluate(() => !!document.querySelector('#status .ring')), true)
    assert.equal(await text(page, 'dialog[open] .connect-number'), number)
    await says(page, 'example.com', 'dialog[open] .connect-body')
    assert.equal(await value(page, 'label'), 'dot1')
    assert.match(await text(page, 'dialog[open] .access-text.risk'), /any command/)
    // The button carries the name, as it is typed.
    const typed = (name: string, value: string) => page.evaluate(({ s, value }) => {
      const input = document.querySelector(s)
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return document.querySelector('dialog[open] .sheet-actions .primary').textContent
    }, { s: fk(name), value })
    assert.equal(await picked(page, 'dot7'), 'Allow as dot7')
    assert.deepEqual(await page.evaluate(s => { const { options } = document.querySelector(s); return [options.length, options[0].value, options[98].value, options[99].textContent] }, fk('label')),
      [100, 'dot1', 'dot99', 'Type a name…'])
    // Any other name is typed in a line that appears for it, and the list takes over again.
    const line = () => page.evaluate(s => { const e = document.querySelector(s); return [e.checkVisibility(), document.activeElement === e] }, fk('label-text'))
    assert.deepEqual(await line(), [false, false])
    assert.equal(await picked(page, ''), 'Allow')
    assert.deepEqual(await line(), [true, true])
    assert.equal(await typed('label-text', 'work'), 'Allow as work')
    assert.equal(await picked(page, 'dot1'), 'Allow as dot1')
    assert.deepEqual(await line(), [false, false])
    await typed('memo', ' Work \t account ')
    await page.click('dialog[open] label:has([data-fk="access:read"])')
    await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
    // The button for Madang comes where another one was a moment ago: a press right then was meant for that one.
    await page.evaluate(s => new MutationObserver((_: unknown, self: any) => {
      const button = document.querySelector(s)
      if (button) { self.disconnect(); button.click() }
    }).observe(document.querySelector('dialog[open]'), { childList: true, subtree: true }), fk('connect-madang'))
    await page.click('dialog[open] .sheet-actions .primary')
    await says(page, 'Allowed the connection “dot1”.')
    const code = await (async () => {
      for (let i = 0; i < 100; i++) {
        const url = browser.requests.find(url => url.startsWith(callback))
        if (url) return new URL(url).searchParams.get('code')!
        await new Promise(done => setTimeout(done, 100))
      }
      throw new Error('The sign-in page did not go on')
    })()
    await says(page, 'Waiting for the sign-in')
    const reply = await f.form({ client_id: await f.client(), grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier })
    assert.equal(reply.status, 200)
    await says(page, 'Signed in to ChatGPT.', 'dialog[open] .connect-tasks .ok')
    await page.wait('the button for Madang', s => document.querySelector(s) && !document.querySelector('dialog.settling'), fk('connect-madang'))
    assert.equal(await page.evaluate(() => document.querySelector('dialog[open] .sheet-note').textContent), '')
    // The stub's folder holds no Madang.exe.
    await page.click(fk('connect-madang'))
    await says(page, 'Madang could not be opened')
    await page.click('dialog[open] .sheet-actions .btn:not(.primary)')
    await page.wait('the new connection', () => document.querySelector('#panel-access:not([hidden]) .conn')?.textContent.includes('dot1'))
    const [row] = await f.list('connections')
    assert.deepEqual([row.label, row.activated, row.ceiling.write], ['dot1', true, false])
    // The memo stands beside the name and is changed or removed there.
    const shown = () => page.evaluate(() => [...document.querySelectorAll('#panel-access .conn-memo')].map(e => e.textContent))
    await page.wait('the memo on both', () => document.querySelectorAll('#panel-access .conn-memo').length === 2)
    assert.deepEqual(await shown(), ['Work account', 'Work account'])
    for (const [next, want] of [['me@example.com', ['me@example.com', 'me@example.com']], ['', []]] as const) {
      await page.click('#panel-access [data-fk="memo-edit"]')
      await page.wait('the memo field', s => document.querySelector(s), fk('memo'))
      await typed('memo', next)
      await page.click('dialog[open] .sheet-actions .primary')
      await page.wait('the new memo', w => !document.querySelector('dialog[open]') &&
        [...document.querySelectorAll('#panel-access .conn-memo')].map(e => e.textContent).join() === w, want.join())
      assert.deepEqual(await shown(), want)
    }
    // A memo written elsewhere meanwhile is shown first. Only the next save replaces it.
    await page.click('#panel-access [data-fk="memo-edit"]')
    await page.wait('the memo field', s => document.querySelector(s), fk('memo'))
    const elsewhere = { action: 'memo', key: hash(row.id).slice(0, 12), before: '', memo: 'from elsewhere' }
    const { revision } = manageConnection('preview', elsewhere) as { revision: string }
    assert.equal(manageConnection('apply', { ...elsewhere, revision }).status, 'ok')
    await typed('memo', 'from here')
    await page.click('dialog[open] .sheet-actions .primary')
    await says(page, 'from elsewhere')
    assert.equal(await value(page, 'memo'), 'from here')
    await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
    await page.click('dialog[open] .sheet-actions .primary')
    await page.wait('the memo from here', () => !document.querySelector('dialog[open]') &&
      document.querySelector('#panel-access .conn-memo')?.textContent === 'from here')
    // The next one starts from this choice and the next free name.
    await page.click('#panel-access [data-fk="connect"]')
    await says(page, 'the request appears here')
    await f.request()
    await page.wait('the next request', () => document.querySelector('dialog[open] .connect-number'))
    assert.equal(await value(page, 'label'), 'dot2')
    assert.equal(await page.evaluate(s => document.querySelector(s).options[0].value, fk('label')), 'dot2')
    assert.equal(await page.evaluate(s => document.querySelector(s).checked, fk('access:read')), true)
  } finally { await browser.close() }
}))

test('of two requests only the allowed one lives; a denied, late or unasked one never does', options, t => open(t, async (page, f) => {
  // Outside the window nothing can register or start.
  assert.equal((await f.post('/register', JSON.stringify(registration), { 'Content-Type': 'application/json' })).status, 403)
  await page.click(connectButton)
  await says(page, 'the request appears here')
  const denied = await f.request()
  await page.wait('the first request', s => document.querySelector(s), fk('deny:' + denied.request))
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await page.click(fk('deny:' + denied.request))
  await says(page, 'Denied.')
  assert.equal(await denied.status(), 'denied')

  const first = await f.request(), second = await f.request()
  await page.wait('both requests', () => document.querySelectorAll('dialog[open] .connect-request').length === 2)
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('dialog[open] .connect-number')].map(e => e.textContent)), [first.number, second.number])
  // A press right after the requests changed is not taken.
  await page.evaluate(s => { document.querySelector('dialog').classList.add('settling'); document.querySelector(s).click() }, fk('allow:' + first.request))
  assert.equal(await first.status(), 'pending')
  await page.evaluate(() => document.querySelector('dialog').classList.remove('settling'))
  await page.click(fk('allow:' + second.request))
  await says(page, 'Allowed the connection')
  assert.deepEqual([await first.status(), await second.status()], ['denied', 'approved'])
  assert.equal(inspect().until, null)
  assert.equal((await f.list('connections')).length, 1)
}))

test('while a list is open or a word is put together, the request on show keeps its own buttons, and no press allows another one', options, t => open(t, async (page, f) => {
  const rested = () => page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  const shown = () => page.evaluate(() => {
    const window = document.querySelector('dialog[open]')
    return { number: window.querySelector('.connect-number')?.textContent, buttons: [...window.querySelectorAll('.sheet-actions .btn')].map(e => e.dataset.fk),
      names: [...window.querySelectorAll('[data-fk="label"] option')].slice(0, 2).map(e => e.value) }
  })
  const whole = (item: { request: string, number: string }, names: string[]) => ({ number: item.number, buttons: ['deny:' + item.request, 'allow:' + item.request], names })
  await page.click(connectButton)
  await says(page, 'the request appears here')
  let item = await f.request(), names = ['dot1', 'dot2']
  await page.wait('the first request', s => document.querySelector(s), fk('allow:' + item.request))
  for (const box of ['label', 'memo']) {
    await rested()
    assert.deepEqual(await shown(), whole(item, names))
    await page.click(fk(box))
    if (box === 'memo') await page.send('Input.imeSetComposition', { text: '하', selectionStart: 1, selectionEnd: 1 })
    await page.wait('the ' + box, s => { const el = document.querySelector(s); return el.matches(':open') || el.value === '하' }, fk(box))
    // Meanwhile another window denies the request and takes a name, and the next request comes. This one has read that as soon as it says so.
    await page.evaluate(() => { document.querySelector('dialog[open] .sheet-note').textContent = '' })
    const { revision } = manageConnection('preview', { action: 'deny', key: item.request }) as { revision: string }
    assert.equal(manageConnection('apply', { action: 'deny', key: item.request, revision }).status, 'ok')
    const db = openDatabase()
    try { db.prepare("UPDATE connections SET label='dot1'").run() } finally { db.close() }
    const next = await f.request()
    await says(page, 'A connection request arrived.', 'dialog[open] .sheet-note')
    assert.deepEqual(await shown(), whole(item, names), box)
    // A press then is for the request on show, whatever has come.
    await rested()
    await page.click('dialog[open] .sheet-actions .primary')
    names = ['dot2', 'dot3']
    await page.wait('the next request', s => document.querySelector(s), fk('allow:' + next.request))
    await page.wait('the window', () => !document.querySelector('dialog.is-busy'))
    assert.deepEqual(await shown(), whole(next, names), box)
    assert.equal(await next.status(), 'pending', box)
    item = next
  }
  await rested()
  await page.click(fk('allow:' + item.request))
  await says(page, 'Allowed the connection')
  assert.equal(await item.status(), 'approved')
}, undefined, async f => {
  assert.equal((await f.register()).status, 201)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  await f.run('approve', (await f.attempt(client_id)).request, '--label', 'work')
}))

test('a press whose answer was lost is told as maybe done once its request is gone, and accepting does not start anew', options, t => open(t, async (page, f) => {
  const wrong: string[] = [], told = 'Error: What you pressed before may have been applied. Check what is saved now.'
  const opened = async (button: string) => { await page.click(button); await says(page, 'the request appears here') }
  // Its answer is lost on the way. The window then reads by itself that the request is gone.
  const pressed = async (action: string, button: string) => {
    const item = await f.request(), press = fk(button + ':' + item.request)
    await page.wait('the request', s => document.querySelector(s) && !document.querySelector('dialog.settling'), press)
    await page.evaluate(action => {
      const w = globalThis as any, real = w.fetch
      w.fetch = async (url: string, init: any) => {
        const { step, input } = JSON.parse(init?.body ?? '{}'), reply = await real(url, init)
        if (step !== 'apply' || input?.action !== action) return reply
        w.fetch = real
        throw new TypeError('lost')
      }
    }, action)
    await page.click(press)
    await page.wait('the request to go', s => !document.querySelector(s) && !document.querySelector('dialog.is-busy'), press)
    await new Promise(done => setTimeout(done, 2500))
    const note = await page.evaluate(() => document.querySelector('dialog[open] .sheet-note').textContent), until = inspect().until
    if (note !== told || (until === null) !== (action !== 'deny')) wrong.push(`${action}: ${note} accepting: ${until !== null}`)
    return item.status()
  }
  await opened(connectButton)
  assert.equal(await pressed('deny', 'deny'), 'denied')
  assert.equal(await pressed('approve', 'allow'), 'approved')
  await page.click('dialog[open] .sheet-actions .btn')
  await page.click('#tab-access')
  await page.click('#panel-access .conn[data-fk="conn:' + hash((await f.list('connections'))[0].id).slice(0, 12) + '"]')
  await opened('#panel-access [data-fk="reconnect"]')
  assert.equal(await pressed('reconnect', 'allow'), 'approved')
  assert.equal((await f.list('connections')).length, 2)
  assert.deepEqual(wrong, [])
}, undefined, signedIn))

test('the time runs out and starts again; closing without a request stops accepting, with one it does not', options, t => open(t, async (page, f) => {
  const closed = () => page.wait('the window to close', () => !document.querySelector('dialog[open]'))
  await says(page, 'https://example.com/mcp')
  assert.equal(await value(page, 'label'), undefined)
  const late = await f.request()
  await page.wait('the request', () => document.querySelector('dialog[open] .connect-number'))
  // A name handed over that is not in the list stands in the line for typed ones.
  assert.deepEqual([await value(page, 'label'), await value(page, 'label-text')], ['', 'work_2'])
  const rest = (ms: number) => {
    const db = openDatabase()
    try { db.prepare("UPDATE numbers SET value=? WHERE name='enroll_until'").run(Date.now() + ms) } finally { db.close() }
  }
  // From one minute left on the time can be started again, and the request that waits stays.
  assert.equal(await page.evaluate(s => !!document.querySelector(s), fk('connect-again')), false)
  rest(62_500)
  await page.wait('the button for more time', s => document.querySelector(s), fk('connect-again'))
  assert.ok(inspect().until - Date.now() <= 60_000)
  await page.click(fk('connect-again'))
  await page.wait('the button to go', s => !document.querySelector(s), fk('connect-again'))
  assert.ok(inspect().until - Date.now() > 290_000)
  assert.equal(await late.status(), 'pending')
  assert.equal(await text(page, 'dialog[open] .connect-number'), late.number)
  rest(4000)
  await says(page, 'The time ran out')
  assert.equal(await late.status(), 'expired')
  assert.equal(inspect().until, null)
  await page.click(fk('connect-again'))
  await says(page, 'the request appears here')
  assert.equal(await late.status(), 'denied')
  await page.click('dialog[open] .sheet-actions .btn')
  await closed()
  await until(() => inspect().until === null)

  await page.click(connectButton)
  await says(page, 'the request appears here')
  // Another window ends the time that both were using: this one, still open, starts it anew.
  const press = (action: 'open' | 'close') => {
    const { revision } = manageConnection('preview', { action }) as { revision: string }
    assert.equal(manageConnection('apply', { action, revision }).status, 'ok')
  }
  press('close')
  await until(() => inspect().until !== null)
  await page.click('dialog[open] .sheet-actions .btn')
  await closed()
  await until(() => inspect().until === null)
  // One that joined a time somebody else started leaves it running.
  press('open')
  const same = inspect().until
  await page.click(connectButton)
  await says(page, 'the request appears here')
  await page.click('dialog[open] .sheet-actions .btn')
  await closed()
  await new Promise(done => setTimeout(done, 500))
  assert.equal(inspect().until, same)
  press('close')

  await page.click(connectButton)
  await says(page, 'the request appears here')
  const waiting = await f.request()
  await page.wait('the request', () => document.querySelector('dialog[open] .connect-number'))
  await page.click('dialog[open] .sheet-head .icon-btn')
  await closed()
  assert.equal(await waiting.status(), 'pending')
}, 'work_2'))

test('a name that is taken is replaced, and blocked requests are said with the button that ends it', options, t => open(t, async (page, f) => {
  await says(page, 'Requests are blocked.')
  assert.equal(inspect().until, null)
  // A browser that asks before it copies answers only when the owner does. The window does not wait for that.
  await page.evaluate(() => { document.defaultView.navigator.clipboard.writeText = () => new Promise(() => {}) })
  await page.click(fk('connect-fix'))
  await says(page, 'the request appears here')
  const { request } = await f.request()
  await page.wait('the request', () => document.querySelector('dialog[open] .connect-number'))
  assert.equal(await value(page, 'label'), 'dot2')
  // A name typed by hand that is in use is refused, and the request stays.
  await picked(page, '')
  await page.evaluate(s => {
    const input = document.querySelector(s)
    input.value = 'dot1'
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, fk('label-text'))
  await page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  await page.click(fk('allow:' + request))
  await says(page, 'already in use')
  assert.equal(inspect().items.length, 1)
}, 'dot1', async f => {
  assert.equal((await f.register()).status, 201)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  await f.run('approve', (await f.attempt(client_id)).request, '--label', 'dot1')
  await f.run('stop')
}))

test('the owner moves to a new address, reconnects the connection from its row with its access kept, and finishes', options, t => open(t, async (page, f) => {
  const rested = () => page.wait('the buttons to rest no more', () => !document.querySelector('dialog.settling'))
  const row = () => page.evaluate(() => document.querySelector('#panel-access .conn .badge')?.textContent)
  const primary = 'dialog[open] .sheet-actions .primary'
  const openAddress = () => fromSettings(page, 'address')
  // A request that is allowed and signed in, as ChatGPT would do it.
  const signIn = async (client: string, page: Awaited<ReturnType<typeof f.request>>) => {
    const code = new URL((await page.complete()).headers.get('location')!).searchParams.get('code')!
    const reply = await f.form({ client_id: client, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier })
    assert.equal(reply.status, 200)
  }
  const [connection] = await f.list('connections')
  f.http.close()
  f.http.closeAllConnections()
  await f.closed

  await openAddress()
  await says(page, 'also moves the connections')
  await page.evaluate(s => { const input = document.querySelector(s); input.value = 'https://pc.example.ts.net'; input.dispatchEvent(new Event('input', { bubbles: true })) }, fk('address'))
  await page.click(primary)
  await says(page, 'has to be reconnected')
  assert.match(await text(page, 'dialog[open] .facts'), /https:\/\/example\.com.*https:\/\/pc\.example\.ts\.net.*dot1/s)
  await page.click('dialog[open] .consent input')
  await page.click(primary)
  await says(page, 'press “Reconnect…” for each of dot1')
  await page.click(primary)
  await page.wait('the line about the open move', () => document.querySelector('#addr-d')?.textContent.includes('still open'))

  const router = await startRouter({ port: Number(new URL(f.url).port) })
  try {
    for (let ok = 0; ok < 5;) await f.get('/').then(() => { ok++ }, () => { ok = 0 })
    await page.click('#tab-access')
    await page.wait('the button', () => document.querySelector('#panel-access [data-fk="reconnect"]'))
    assert.equal(await row(), 'Reconnect needed')
    await page.click('#panel-access [data-fk="reconnect"]')
    await says(page, 'https://pc.example.ts.net/mcp')
    await says(page, 'the request appears here')
    const { client_id } = await (await f.post('/register', JSON.stringify(registration), { 'Content-Type': 'application/json' })).json() as { client_id: string }
    const request = await f.attempt(client_id)
    assert.equal(await text(page, 'dialog[open] .connect-number'), request.number)
    // What stays is said, and nothing about a new connection is asked.
    await says(page, 'Full access · Never ask', 'dialog[open] .connect-choices')
    assert.equal(await page.evaluate(s => document.querySelector(s), fk('label')), null)
    assert.equal(await text(page, primary), 'Reconnect dot1')
    await rested()
    await page.click(primary)
    await says(page, 'tick the box', 'dialog[open] .sheet-note')
    assert.equal(await request.status(), 'pending')
    await page.click('dialog[open] .consent input')
    await page.click(primary)
    await says(page, 'Reconnected “dot1”')
    await signIn(client_id, request)
    await says(page, 'Signed in to ChatGPT.', 'dialog[open] .connect-tasks .ok')
    await page.click(primary)
    await page.wait('the connection in use', () => document.querySelector('#panel-access .conn .badge')?.textContent === 'Active')
    assert.equal((await f.list('connections')).length, 1)
    assert.equal((await f.list('connections'))[0].id, connection.id)

    // The move is finished while the server runs; undoing it would need a shutdown.
    await openAddress()
    assert.equal(await page.wait('the undo button', s => document.querySelector(s)?.getAttribute('aria-disabled'), fk('move-undo')), 'true')
    await page.click(fk('move-finish'))
    await says(page, 'there is no undo')
    await page.click('dialog[open]:last-of-type .sheet-actions .btn:not(.quiet)')
    await says(page, 'The move is finished.')
    assert.equal(inspect().move, null)
  } finally {
    router.http.close()
    router.http.closeAllConnections()
    await router.closed
  }
}, undefined, async f => {
  const folder = join(f.root, 'work')
  mkdirSync(folder)
  await signedIn(f, { folders: [folder], preset: 'full', write: false, commands: 'none' })
}))

for (const first of [true, false]) test('a request before "New connection" is refused, and the Overview says so ' + (first ? 'in the first steps' : 'with the button that helps'), options, t => open(t, async (page, f) => {
  const register = async () => (await f.post('/register', JSON.stringify(registration), { 'Content-Type': 'application/json' })).status
  const button = `[data-fk="${first ? 'first' : 'refused'}-connect"]`
  await page.wait('the button for a new connection', s => document.querySelector(s), first ? button : '#panel-server [data-fk="connect"]')
  assert.equal(await register(), 403)
  await page.click('#refresh')
  await page.wait('the refusal', () => /connection request.* was refused/i.test(document.querySelector('#panel-server')?.textContent))
  await page.click(button)
  await says(page, 'the request appears here')
  assert.equal(await register(), 201)
  await page.click('dialog[open] .sheet-actions .btn')
  await page.wait('no word of it any more', () => !document.querySelector('dialog[open]') && !/was refused/.test(document.querySelector('#panel-server')?.textContent))
}, undefined, first ? undefined : async f => {
  assert.equal((await f.register()).status, 201)
  const { client_id } = await (await f.register()).json() as { client_id: string }
  await f.run('approve', (await f.attempt(client_id)).request, '--label', 'dot1')
}))

// A connection of before, signed in.
async function signedIn(f: Awaited<ReturnType<typeof setup>>, access: object = { folders: [], write: false, commands: 'none' }) {
  assert.equal((await f.register()).status, 201)
  const { client_id } = await (await f.register()).json() as { client_id: string }, request = await f.attempt(client_id)
  const input = { action: 'approve', key: request.request, label: 'dot1', ...access }, { revision } = manageConnection('preview', input) as Record<string, any>
  assert.equal((manageConnection('apply', { ...input, revision }) as Record<string, any>).applied, true)
  const code = new URL((await request.complete()).headers.get('location')!).searchParams.get('code')!
  assert.equal((await f.form({ client_id, grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier })).status, 200)
}

// The server is off, and the settings are these instead of the fixture's.
async function off(f: Awaited<ReturnType<typeof setup>>, values: object) {
  const file = join(f.home, 'config.json')
  f.http.close()
  f.http.closeAllConnections()
  await f.closed
  // Never the port of an Ilson that runs on this PC.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), port: Number(new URL(f.url).port), ...values }))
  const db = openDatabase()
  try { db.exec('DELETE FROM issuer') } finally { db.close() }
}

test('without a domain: one missing thing at a time, a notice before publishing, and the address goes on into saving', options, t => open(t, async (page, f) => {
  const primary = 'dialog[open] .sheet-actions .primary', now = 'dialog[open] .connect-step.now'
  await off(f, { publicUrl: undefined })
  f.fake.install(false)
  await page.click('#refresh')
  await page.click('[data-fk="first-address"]')
  await says(page, 'Install Tailscale and sign in', now)
  assert.equal(await page.evaluate(() => document.querySelectorAll('dialog[open] .connect-step.now').length), 1)
  assert.equal(await page.evaluate(() => document.querySelector('dialog[open] .connect-step.now a').href), 'https://tailscale.com/download/windows')
  // It goes on by itself.
  f.fake.set({ status: f.fake.status({ BackendState: 'NeedsLogin' }) })
  f.fake.install(true)
  await says(page, 'sign in. You can create an account', now)
  f.fake.set({ serve: entry(443, 'http://127.0.0.1:3773', false) })
  await says(page, 'so Ilson stops', now)
  assert.equal(await page.evaluate(s => document.querySelector(s), primary), null)
  f.fake.set({ serve: entry(8443, 'http://127.0.0.1:3773', false), status: f.fake.status({}, { CapMap: {} }) })
  await says(page, 'for ever', now)
  await page.click(fk('funnel-publish'))
  await says(page, 'tick the box', 'dialog[open] .sheet-note')
  assert.deepEqual(f.fake.writes(), [])
  await page.click('dialog[open] .consent input')
  await page.click(fk('funnel-publish'))
  assert.equal(await page.wait('the approval', () => document.querySelector('dialog[open] .connect-step.now a.primary')?.href), 'https://login.tailscale.com/f/funnel?node=example')
  f.fake.set({ serve: entry(8443, 'http://127.0.0.1:3773', false) })
  await says(page, 'Approved. You can publish now.', 'dialog[open] .sheet-note')
  await page.click(fk('funnel-publish'))
  await says(page, 'It is public now', 'dialog[open] .sheet-note')
  await page.click(fk('funnel-save'))
  await says(page, 'The address was saved')
  assert.doesNotMatch(await text(page, 'dialog[open]'), /Set up HTTPS forwarding/)
  assert.equal(inspect().endpoint, address + '/mcp')
  // One press starts the server and goes on in the window for a new connection. Here the test starts it, in place of 'up'.
  await page.evaluate(() => {
    const w = globalThis as any, real = w.fetch
    w.fetch = async (url: string, init: any) => {
      if (JSON.parse(init?.body ?? '{}').op !== 'up') return real(url, init)
      await new Promise(resolve => { w.started = resolve })
      w.fetch = real
      return Response.json({ ok: true, value: 'Engine running' })
    }
  })
  await page.click(fk('address-connect'))
  await page.wait('the start', () => !!(globalThis as any).started)
  const router = await startRouter({ port: Number(new URL(f.url).port) })
  try {
    await page.evaluate(() => { (globalThis as any).started() })
    await says(page, 'the request appears here')
    await says(page, address + '/mcp')
    assert.ok(inspect().until > Date.now())
    await page.click('dialog[open] .sheet-actions .btn')
    await page.wait('the window to close', () => !document.querySelector('dialog[open]'))
    await until(() => inspect().until === null)
  } finally {
    router.http.close()
    router.http.closeAllConnections()
    await router.closed
  }

  // The Overview says when the way is gone, and the same window brings it back or ends it.
  f.fake.set({})
  await page.click('#refresh')
  await page.wait('the warning', () => document.querySelector('[data-fk="funnel-check"]')?.parentElement.textContent.includes('not public right now'))
  await page.click('[data-fk="funnel-check"]')
  await says(page, 'for ever', now)
  await page.click('dialog[open] .consent input')
  await page.click(fk('funnel-publish'))
  await says(page, 'The address for ChatGPT')
  await page.click(fk('funnel-stop'))
  await says(page, 'ChatGPT cannot use Ilson until you publish again', 'dialog[open]:last-of-type')
  await page.click('dialog[open]:last-of-type .danger-filled')
  await says(page, 'No longer public', 'dialog[open] .sheet-note')
  assert.deepEqual(f.fake.read().serve.Web, {})
  // Another way is one press away, and asks Tailscale nothing.
  const asked = f.fake.log().length
  await page.click(fk('way:own'))
  await page.wait('the field', s => document.querySelector(s), fk('address'))
  assert.equal(f.fake.log().length, asked)
}))

test('read again, the address window leaves a tick, an open list, the keyboard and what was said', options, t => open(t, async (page, f) => {
  await off(f, { publicUrl: undefined })
  await page.click('#refresh')
  await page.click('[data-fk="first-address"]')
  await says(page, 'for ever', 'dialog[open] .connect-step.now')
  await page.click('dialog[open] .consent input')
  await page.click(fk('funnel-checked'))
  const calm = (what: string) => page.wait(what, () => !(globalThis as any).refusing && !document.querySelector('dialog.is-busy'))
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F5', code: 'F5', windowsVirtualKeyCode: 116 })
  await calm('the window read again')
  assert.deepEqual(await page.evaluate(() => [document.querySelector('dialog[open] .consent input')?.checked,
    document.querySelector('dialog[open] [data-fk="funnel-checked"]')?.parentElement.open, document.activeElement.dataset.fk]), [true, true, 'funnel-checked'])
  await page.click(fk('funnel-publish'))
  await says(page, 'It is public now', 'dialog[open] .sheet-note')
  // A save that was refused leads back here, where Tailscale is asked again. The reason stays.
  await page.evaluate(() => {
    const w = globalThis as any, real = w.fetch
    w.refusing = true
    w.fetch = async (url: string, init: any) => {
      const { op, step } = JSON.parse(init?.body ?? '{}')
      if (op !== 'connection' || step !== 'apply') return real(url, init)
      w.refusing = false
      return Response.json({ ok: true, value: { status: 'stale' } })
    }
  })
  await page.click(fk('funnel-save'))
  await calm('the refusal')
  assert.match(await page.evaluate(() => document.querySelector('dialog[open] .sheet-note').textContent), /^Error: .*changed/)
}))

test('the first address is saved at once, however it is written, and another one only after a review', options, t => open(t, async (page, f) => {
  const primary = 'dialog[open] .sheet-actions .primary'
  const enter = async (value: string) => {
    await page.wait('the field', s => document.querySelector(s), fk('address'))
    await page.evaluate(([s, value]) => { document.querySelector(s).value = value }, [fk('address'), value])
    await page.click(primary)
  }
  await off(f, { publicUrl: undefined })
  await page.click('#refresh')
  await page.click('[data-fk="first-address"]')
  await page.click(fk('way:cloudflare'))
  await enter('HTTPS://PC.Example.test:443/')
  await says(page, 'The address was saved.https://pc.example.test')
  assert.equal(inspect().endpoint, 'https://pc.example.test/mcp')
  await page.click('dialog[open] .sheet-actions .btn:not(.primary)')
  await fromSettings(page, 'address')
  await enter('https://other.example.test')
  await says(page, 'Check the spelling')
  assert.equal(inspect().endpoint, 'https://pc.example.test/mcp')
  await page.click('dialog[open] .consent input')
  await page.click(primary)
  await says(page, 'The address was saved')
  assert.equal(inspect().endpoint, 'https://other.example.test/mcp')
}))

test('a port change leads on to the Funnel entry, and removing Ilson first asks to stop being public', options, t => open(t, async (page, f) => {
  // Windows hands out ports above 49152 one after another, so the next one there may be taken.
  const port = Number(new URL(f.url).port), next = 30000 + port % 10000
  await off(f, { publicUrl: address })
  f.fake.set({ serve: entry(443, 'http://127.0.0.1:' + port, true) })
  await page.click('#refresh')
  await fromSettings(page, 'port')
  await says(page, 'still leads to the previous port')
  await page.evaluate(([s, value]) => { const input = document.querySelector(s); input.value = value }, [fk('port'), String(next)])
  await page.click('dialog[open] .sheet-actions .primary')
  await page.wait('the review', () => document.querySelectorAll('dialog[open] .consent').length === 2)
  await page.evaluate(() => { for (const input of document.querySelectorAll('dialog[open] .consent input')) if (!input.checked) input.click() })
  await page.click('dialog[open] .sheet-actions .primary')
  await page.click(fk('port-funnel'))
  await says(page, 'Point it to http://127.0.0.1:' + next)
  await page.click(fk('funnel-publish'))
  await says(page, 'It is public now', 'dialog[open] .sheet-note')
  assert.deepEqual(f.fake.read().serve, entry(443, 'http://127.0.0.1:' + next, true))
  await page.click('dialog[open] .sheet-actions .btn')
  await page.click('#tab-about')
  await page.evaluate(() => { for (const e of document.querySelectorAll('#panel-about details')) e.open = true })
  await page.wait('the warning before removing', () => document.querySelector('[data-fk="about-funnel"]'))
  assert.equal(await page.evaluate(() => document.querySelector('[data-fk="about-funnel"]').closest('details').open), true, 'the guide being read stays open')
}))
