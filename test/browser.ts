// A headless Edge or Chrome over the DevTools protocol, for tests of the local manager page. The
// profile is temporary, no name resolves and every address except loopback goes to a closed port.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Only inside the functions evaluated in the page.
declare const document: any

export function findBrowser() {
  const named = process.env.ILSON_TEST_BROWSER
  if (named) return existsSync(named) ? named : undefined
  return [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].flatMap(root => root ?
    ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(name => join(root, name)) : [])
    .find(existsSync)
}

export async function openPage(executable: string, url: string) {
  const profile = mkdtempSync(join(tmpdir(), 'ilson-browser-'))
  const child = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--disable-background-networking',
    '--disable-component-update', '--disable-default-apps', '--no-pings', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>;127.0.0.1', '--lang=en-US', '--accept-lang=en-US',
    '--window-size=1280,900', 'about:blank'], { stdio: 'ignore', windowsHide: true })
  const exited = new Promise(resolve => child.once('exit', resolve).once('error', resolve))
  async function removeProfile() {
    await Promise.race([exited, delay(3000, undefined, { ref: false })])
    // The browser's helpers can hold the folder for a moment after it answered.
    for (let i = 0; ; i++) {
      try { return rmSync(profile, { recursive: true, force: true }) }
      catch (error) { if (i >= 40) throw error }
      await delay(250)
    }
  }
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
    await removeProfile()
    throw new Error('The browser did not start')
  }
  const socket = new WebSocket(address)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let next = 0
  const waiting = new Map<number, { resolve(value: any): void, reject(error: Error): void }>()
  const errors: string[] = [], requests: string[] = []
  socket.onmessage = event => {
    const m = JSON.parse(String(event.data))
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url)
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    if (w) m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result)
  }
  const command = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('No answer to ' + method)) }, 20000)
    waiting.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })
  async function close() {
    try { await Promise.race([command('Browser.close'), delay(5000, undefined, { ref: false })]) } catch { /* gone */ }
    socket.close()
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
    async function wait<T>(what: string, fn: (arg: any) => T, arg?: unknown): Promise<NonNullable<T>> {
      const end = Date.now() + 15000
      let last: unknown
      while (Date.now() < end) {
        try { if (last = await evaluate(fn, arg)) return last as NonNullable<T> } catch (error) { last = String(error) }
        await delay(50)
      }
      throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)}) ${errors.slice(-3).join('\n')}`)
    }
    // A real mouse click on the topmost matching control, once nothing covers it.
    async function click(selector: string) {
      const at = await wait('clickable ' + selector, selector => {
        const el = [...document.querySelectorAll(selector)].filter(e => e.getClientRects().length).at(-1)
        if (!el || el.disabled || el.closest('[inert]') || el.closest('dialog')?.getAnimations().some((a: any) => a.playState === 'running')) return
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
        const hit = document.elementFromPoint(x, y)
        return hit && (hit === el || el.contains(hit)) ? { x, y } : undefined
      }, selector)
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
    }
    await send('Page.navigate', { url })
    return { evaluate, wait, click, close, errors, requests }
  } catch (error) {
    await close()
    throw error
  }
}
