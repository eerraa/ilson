// Electron without any window (electron-pages.mjs), or a headless Chromium browser, for tests of the local manager page. The
// profile is temporary, no name resolves and every address except loopback goes to a closed port.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

// The browser needs the real user folder, which a test may have replaced for itself.
const env = { ...process.env }

// Only inside the functions evaluated in the page.
declare const document: any

// Never one of its own choice: on Windows, headless Edge can leave its windows in Alt+Tab after every process has ended.
export function findBrowser() {
  const named = process.env.ILSON_TEST_BROWSER
  return named && existsSync(named) ? named : undefined
}

// The profile of a run that was cut off stays behind. The next run removes it.
function sweepProfiles() {
  for (const name of readdirSync(tmpdir())) {
    const pid = Number(/^ilson-browser-(\d+)-/.exec(name)?.[1])
    if (!pid) continue
    try { process.kill(pid, 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') try { rmSync(join(tmpdir(), name), { recursive: true, force: true }) } catch { /* next time */ }
    }
  }
}

type Wire = { child: ReturnType<typeof spawn>, send(call: object): void, close(): void }

// Electron takes the same calls over a socket of its own, and never shows a window.
async function electron(executable: string, profile: string, language: string, heard: (m: any) => void): Promise<Wire> {
  const secret = randomBytes(16).toString('hex'), server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { ELECTRON_RUN_AS_NODE: _, ...own } = env
  const child = spawn(executable, ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--lang=' + language, '--accept-lang=' + language,
    '--user-data-dir=' + profile, join(import.meta.dirname, 'electron-pages.mjs')],
  { stdio: 'ignore', windowsHide: true, env: { ...own, ILSON_TEST_PAGES: JSON.stringify({ port: (server.address() as { port: number }).port, secret, names: [] }) } })
  const socket = await new Promise<Socket>((resolve, reject) => {
    const failed = () => { child.kill(); server.close(); reject(new Error('The browser did not start')) }
    const timer = setTimeout(failed, 20000)
    child.once('exit', failed).once('error', failed)
    server.on('connection', s => {
      let known = false
      s.on('error', () => {})
      createInterface({ input: s }).on('line', line => {
        const m = JSON.parse(line)
        if (known) return heard({ ...m, ...(m.error && { error: { message: m.error } }) })
        if (m.secret !== secret) return s.destroy()
        known = true
        clearTimeout(timer)
        resolve(s)
      })
    })
  })
  return { child, send: call => socket.write(JSON.stringify(call) + '\n'), close: () => { socket.destroy(); server.close() } }
}

async function chromium(executable: string, profile: string, language: string, heard: (m: any) => void): Promise<Wire> {
  // Without the first switch, Edge starts itself again outside this process and stays, with all its helpers, when a run is
  // cut off. With it, the browser is this process's own child and ends with it, however it ends (Windows job object).
  const child = spawn(executable, ['--edge-skip-compat-layer-relaunch', '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--disable-background-networking',
    '--disable-component-update', '--disable-default-apps', '--no-pings', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>;127.0.0.1', '--lang=' + language, '--accept-lang=' + language,
    '--window-size=1280,900', 'about:blank'], { stdio: 'ignore', windowsHide: true, env })
  let address = ''
  for (let i = 0; i < 200 && !address; i++) {
    await delay(100)
    try {
      const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')
      if (port && path) address = 'ws://127.0.0.1:' + port.trim() + path.trim()
    } catch { /* not written yet */ }
  }
  if (!address) {
    child.kill()
    throw new Error('The browser did not start')
  }
  const socket = new WebSocket(address)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  socket.onmessage = event => heard(JSON.parse(String(event.data)))
  return { child, send: call => socket.send(JSON.stringify(call)), close: () => socket.close() }
}

export async function openPage(executable: string, url: string, language = 'en-US') {
  sweepProfiles()
  const profile = mkdtempSync(join(tmpdir(), `ilson-browser-${process.pid}-`))
  let exited: Promise<unknown> = Promise.resolve()
  async function removeProfile() {
    await Promise.race([exited, delay(3000, undefined, { ref: false })])
    // The browser's helpers can hold the folder for a moment after it answered.
    for (let i = 0; ; i++) {
      try { return rmSync(profile, { recursive: true, force: true }) }
      // On a PC short of memory the browser can take long to go. The next run removes the rest.
      catch { if (i >= 40) return }
      await delay(250)
    }
  }
  let next = 0
  const waiting = new Map<number, { resolve(value: any): void, reject(error: Error): void }>()
  const errors: string[] = [], requests: string[] = []
  const heard = (m: any) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url)
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    if (w) m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result)
  }
  let wire: Wire
  try { wire = await (/electron(?:\.exe)?$/i.test(executable) ? electron : chromium)(executable, profile, language, heard) }
  catch (error) { await removeProfile(); throw error }
  exited = new Promise(resolve => wire.child.exitCode === null ? wire.child.once('exit', resolve).once('error', resolve) : resolve(0))
  const command = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('No answer to ' + method)) }, 20000)
    waiting.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } })
    wire.send({ id, method, params, sessionId, session: sessionId })
  })
  async function close() {
    try { await Promise.race([command('Browser.close'), delay(5000, undefined, { ref: false })]) } catch { /* gone */ }
    await Promise.race([exited, delay(3000, undefined, { ref: false })])
    // Now and then Electron does not end by itself. Its helpers end with it.
    wire.child.kill()
    wire.close()
    await removeProfile()
  }
  try {
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true })
    const send = (method: string, params?: object) => command(method, params, sessionId)
    for (const domain of ['Runtime', 'Page', 'Network']) await send(domain + '.enable')

    // `fn` runs in the page with one JSON argument.
    async function evaluate<T>(fn: (arg: any) => T, arg?: unknown): Promise<T> {
      const r = await send('Runtime.evaluate', { expression: `(${fn})(${JSON.stringify(arg ?? null)})`, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }
    async function wait<T>(what: string, fn: (arg: any) => T, arg?: unknown): Promise<NonNullable<Awaited<T>>> {
      const end = Date.now() + 15000
      let last: unknown
      while (Date.now() < end) {
        try { if (last = await evaluate(fn, arg)) return last as NonNullable<Awaited<T>> } catch (error) { last = String(error) }
        await delay(50)
      }
      const seen = await evaluate(() => [document.visibilityState, document.querySelector('#note')?.textContent]).catch(String)
      throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)}, page: ${JSON.stringify(seen)}, ` +
        `requests: ${requests.slice(-8).map(url => new URL(url).pathname).join(' ')}) ${errors.slice(-3).join('\n')}`)
    }
    // The manager with the server status on it. The page has its session by then, so a reload opens it again.
    const opened = () => wait('the first screen', () => document.querySelector('#gate')?.hidden &&
      document.querySelector('.status-card') && document.querySelector('#server-pill .dot:not(.unknown)') && true)
    // A real mouse click on the topmost matching control, once nothing covers it and it has stopped moving:
    // a press at a place the control has just left reaches nobody. times: pressed again at once, at the same place.
    async function click(selector: string, times = 1) {
      const at = await wait('clickable ' + selector, async selector => {
        const el = [...document.querySelectorAll(selector)].filter(e => e.getClientRects().length).at(-1)
        // Chromium throws a press away that comes before the page's first picture.
        if (!performance.getEntriesByName('first-contentful-paint').length) return
        if (!el || el.disabled || el.closest('[inert]') || el.closest('dialog')?.getAnimations().some((a: any) => a.playState === 'running')) return
        el.scrollIntoView({ block: 'center' })
        const before = el.getBoundingClientRect()
        await new Promise(resolve => setTimeout(resolve, 40))
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
        if (r.left !== before.left || r.top !== before.top) return
        const hit = document.elementFromPoint(x, y)
        return hit && (hit === el || el.contains(hit)) ? { x, y } : undefined
      }, selector)
      for (let clickCount = 1; clickCount <= times; clickCount++) for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount })
    }
    const { errorText } = await send('Page.navigate', { url })
    if (errorText) throw new Error('The page did not open: ' + errorText)
    return { evaluate, wait, opened, click, send, close, errors, requests }
  } catch (error) {
    await close()
    throw error
  }
}
