// The window for a new connection: one sheet that stays open and moves on by itself through three steps.
//   1 the address goes into ChatGPT, 2 the sign-in shows up here and is allowed or denied, 3 what is left to do.
// Opening it starts accepting for five minutes. Nothing is granted without a press on "Allow", which names the request by
// its full ID; the number is only for the owner's eye. Madang's window has the same steps, words and button places.
// Opened from a connection, it gives the request to that connection, which keeps its access.
import { T } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, consent, noteBox, facts, copyButton, copyText, icon, stepCard as step, topSheet } from './dom.js'
import { asName, errorText, configFix, sandboxText, approvalText, summary } from './model.js'
import { connection, details, pathList, press } from './connection.js'
import { attempt, doubted, unsettled, closeButton, loadFailed } from './sheet-steps.js'
import { openAddress } from './address-sheets.js'
import { connectionChoices } from './choices.js'
import { openTunnel } from './tunnel.js'

const POLL = 2000
// From here on the time can be started again, before it has run out.
const LAST = 60_000

// Why connections cannot be accepted now, in one sentence, with the button that fixes it.
export function connectBlock(info) {
  if (info.invalid) return { text: T('설정 오류를 먼저 고치세요. ', 'Fix the settings error first. ') + configFix(info) }
  if (typeof info.endpoint !== 'string' && info.tunnels && !info.pinned) return { fix: 'tunnel',
    text: T('공개 주소 없이 OpenAI 터널로 연결합니다.', 'Connects through an OpenAI tunnel, without a public address.') }
  if (typeof info.endpoint !== 'string') return { fix: 'address', verb: T('공개 주소 넣기…', 'Enter the address…'),
    text: info.pinned ? T('공개 주소가 지금 연결들이 쓰는 주소와 다릅니다.', 'The public address is not the one the connections use.') :
      T('공개 주소가 아직 없습니다.', 'There is no public address yet.') }
  if (!info.live) return { fix: 'up', verb: T('서버 시작', 'Start server'), text: T('서버가 꺼져 있습니다.', 'The server is off.') }
  if (info.paused) return { fix: 'resume', verb: T('요청 다시 받기', 'Accept requests again'), text: T('요청을 차단하고 있습니다.', 'Requests are blocked.') }
  if (!info.ready) return { fix: 'restart', verb: T('서버 다시 시작', 'Restart server'),
    text: T('새 주소를 쓰려면 서버를 다시 시작해야 합니다. 실행 중 작업은 멈춥니다.', 'The server has to restart to use the new address. Running tasks stop.') }
  return null
}

const left = until => {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000)), m = Math.floor(seconds / 60), s = seconds % 60
  return T((m ? m + '분 ' : '') + s + '초 남음', (m ? m + ' min ' : '') + s + ' s left')
}

// What a connection may do, as it stays when it is connected again. Full access asks for a tick of its own.
function keptAccess(c, onChange) {
  const full = c.policy ? c.policy.sandbox === 'danger-full-access' && c.policy.approval !== 'always' : c.grants.some(g => g.code === 'issued' && g.commands === 'all')
  const agree = full ? consent(T('묻지 않고 이 PC에서 어떤 명령이든 실행하는 권한이 그대로 이어집니다.', 'It keeps the access to run any command on this PC without asking.'), true) : null
  agree?.input.addEventListener('change', onChange)
  const folders = c.policy ? c.policy.projects.map(p => p.path) : c.folders
  return {
    ok: () => !agree || agree.input.checked,
    el: h('div', { class: 'connect-choices' },
      c.signedOut ? null : noteBox(T('허용하면 이 연결의 지금 ChatGPT 로그인은 끝나고 새 로그인이 이어받습니다.', 'When you allow it, this connection\'s present ChatGPT sign-in ends and the new one takes over.'), 'info'),
      facts([[T('연결', 'Connection'), h('strong', null, c.label)], [T('메모', 'Memo'), c.memo || null],
        [T('권한 (그대로)', 'Access (kept)'), c.policy ? sandboxText(c.policy.sandbox) + ' · ' + approvalText(c.policy.approval) : summary(c)],
        [T('작업 폴더', 'Work folders'), pathList(folders)]]),
      agree?.label),
  }
}

// name: what the new connection should be called, when another program asked for this window.
// reconnect: the key of the connection that gets the request instead of a new one.
// start: the press that opened it also said to start the server.
// Resolves to { approved: <connection key> } after a request was allowed, otherwise undefined.
export async function openConnect({ name: wanted, reconnect, start: startServer } = {}) {
  const opener = reconnect ? T('다시 연결', 'Reconnect') : T('새 연결', 'New connection'), s = sheet({ title: opener })
  // Without an address there is no sign-in to wait for, only another tunnel.
  if (!reconnect) {
    const { value } = await attempt(s, null, () => connection('inspect', { action: 'inspect' }))
    if (value && connectBlock(value)?.fix === 'tunnel') return openTunnel(wanted, s)
  }
  let kept = null, keptView = null // the connection to reconnect, as shown
  const madang = reconnect ? Promise.resolve(false) : call('madang', 'inspect').then(value => value?.found === true, () => false)
  let info = null, copied = false, lastShown = false
  let done = null // { key, name, folder, manual, signedIn, ended, madang }
  let pollTimer = 0
  let opened = false // this window started the time, so it ends it too
  let pressed = null // the request that was allowed or denied last
  const inspect = () => connection('inspect', { action: 'inspect', ...(wanted ? { name: wanted } : {}) })
  const waiting = () => info?.items ?? []
  const accepting = () => Number.isFinite(info?.until) && info.until > Date.now()
  const last = () => info.until - Date.now() <= LAST

  const choices = connectionChoices(s, () => nameButtons())
  // The name stands on the button that allows, and follows what is typed.
  const allowText = () => { if (kept) return T(`${kept.label} 다시 연결`, `Reconnect ${kept.label}`); const name = choices.name(); return name ? T(`${asName(name)} 허용`, `Allow as ${name}`) : T('허용', 'Allow') }
  const nameButtons = () => { for (const b of s.dialog.querySelectorAll('[data-fk^="allow:"]')) b.textContent = allowText() }

  // ---------- drawing ----------

  const timer = h('span', { class: 'connect-left' })

  function addressStep() {
    if (done || waiting().length) return step('done', T('ChatGPT에 주소 넣기', 'Add the address in ChatGPT'))
    const title = T('ChatGPT에 주소 넣기', 'Add the address in ChatGPT')
    const block = connectBlock(info)
    if (block) return step('now', title, null, noteBox(block.text, 'warn'),
      block.fix ? h('div', { class: 'actions' }, button(block.verb, 'primary', () => fix(block.fix), { 'data-fk': 'connect-fix' })) : null)
    const value = (text, button) => h('span', { class: 'copyline' }, h('span', { class: 'mono' }, text), button)
    return step('now', title, null,
      value(info.endpoint, copyButton(info.endpoint, T('주소 복사', 'Copy address'))),
      h('p', null, T('ChatGPT의 플러그인 → 추가에서 사용자 지정 MCP 서버를 고르고 이름과 이 주소를 넣으세요. 인증은 OAuth입니다. ‘플러그인으로 생성’을 누르면 로그인 화면이 열립니다.',
        'In ChatGPT, choose Plugins → Add → custom MCP server and enter the name and this address. Authentication is OAuth. “Create as a plugin” opens the sign-in page.')),
      h('div', { class: 'connect-name' }, h('span', null, T('커넥터 이름', 'Connector name')), value('ilson', copyButton('ilson', T('이름 복사', 'Copy name')))),
      h('p', { class: 'small' }, reconnect ? T('이 주소로 만들어 둔 커넥터가 있으면 ‘연결’만 누르세요. 주소가 바뀌었으면 새로 만들어야 합니다.',
        'If you already have a connector with this address, just press “Connect”. If the address has changed, a new one is needed.') :
        T('이미 만들어 둔 커넥터가 있으면 ‘연결’만 누르세요.', 'If you already have this connector, just press “Connect”.')))
  }

  const who = item => facts([
    [T('요청한 앱', 'Requested by'), [item.client, ' ', h('span', { class: 'small' }, T('앱이 밝힌 이름', 'the name it gave'))]],
    [T('로그인 뒤 돌아갈 곳', 'Returns to'), h('span', { class: 'mono' }, item.host)],
  ])
  // Both are for the request, and the connection, that they stand with.
  const decide = (item, to = kept) => [button(T('거절', 'Deny'), '', () => deny(item), { 'data-fk': 'deny:' + item.key }),
    gate(button(allowText(), 'primary', () => allow(item, to), { 'data-fk': 'allow:' + item.key }),
      keptView?.ok() === false ? T('이어질 권한을 확인하고 체크하세요.', 'Check the access it keeps and tick the box.') : null)]

  function allowStep() {
    const title = T('이 PC에서 허용', 'Allow on this PC')
    if (done) return step('done', title, null, h('p', null, reconnect ? T(`‘${done.name}’에 다시 연결했습니다. 권한과 기록은 그대로입니다.`, `Reconnected “${done.name}”. Its access and records are the same.`) :
      T(`‘${done.name}’ 연결을 허용했습니다.`, `Allowed the connection “${done.name}”.`)),
      done.folder ? h('p', { class: 'small' }, T('작업 폴더 ', 'Work folder '), h('span', { class: 'mono' }, done.folder)) : null)
    if (connectBlock(info)) return step('later', title)
    const items = waiting(), again = kind => button(T('시간 다시 시작', 'Start again'), kind, () => begin(), { 'data-fk': 'connect-again' })
    if (!accepting()) return step('now', title, null, h('p', null, T('시간이 지나 새 연결을 받지 않습니다.', 'The time ran out, so no connection is accepted.')),
      h('div', { class: 'actions' }, again('primary')))
    timer.textContent = left(info.until)
    const renew = last() ? h('div', { class: 'actions' }, again('')) : null
    if (!items.length) return step('later', title, timer, h('p', null, T('로그인 화면이 열리면 요청이 여기에 나타납니다.', 'When the sign-in page opens, the request appears here.')), renew)
    const number = item => h('div', { class: 'connect-number' }, item.number)
    if (items.length === 1) return step('now', title, timer, number(items[0]),
      h('p', null, T('로그인 화면의 번호와 같으면 아래에서 허용하세요.', 'If the sign-in page shows the same number, allow it below.')), who(items[0]), keptView?.el ?? choices.el, renew)
    return step('now', title, timer, noteBox(T('요청이 여러 건입니다. 로그인 화면과 번호가 같은 것만 허용하세요. 나머지는 거절됩니다.',
      'There are several requests. Allow only the one with the number on your sign-in page. The others are denied.'), 'warn'), keptView?.el ?? choices.el,
    items.map(item => h('section', { class: 'connect-request', 'aria-label': item.number }, number(item), who(item), h('div', { class: 'actions end' }, decide(item)))), renew)
  }

  function finishStep() {
    const title = T('마무리', 'Finish')
    if (!done) return step('later', title)
    // A ring is ticked by this window itself. What the owner does in ChatGPT, which it never learns of, has a plain dot.
    const task = (ok, text) => h('li', { class: ok ? 'ok' : ok === null ? 'todo' : null }, ok ? icon('check', 16) : null, h('span', null, text))
    return step('now', title, null,
      done.ended ? noteBox(T(`ChatGPT 로그인이 끝나지 않았습니다. 이 창을 닫고 ‘${opener}’을 다시 누르세요.`,
        `The sign-in in ChatGPT did not finish. Close this window and press “${opener}” again.`), 'warn') :
        h('ul', { class: 'connect-tasks' },
          task(done.signedIn, done.signedIn ? T('ChatGPT 로그인이 끝났습니다.', 'Signed in to ChatGPT.') :
            T('ChatGPT 로그인이 저절로 끝나기를 기다리는 중…', 'Waiting for the sign-in in ChatGPT to finish by itself…')),
          done.manual ? task(null, T('‘연결과 권한 → 고급’에서 작업자 권한을 부여하세요.', 'Grant agent access under “Connections and access → Advanced”.')) : null,
          task(null, T('ChatGPT에서 도구 새로 고침을 누르거나 새 채팅을 여세요.', 'In ChatGPT, refresh the tools or open a new chat.'))))
  }

  function buttons() {
    if (done) return done.madang ? [spacer(), closeButton(s, ''), button(T('마당도 연결하기', 'Connect Madang too'), 'primary', openMadang, { 'data-fk': 'connect-madang' })] :
      [spacer(), closeButton(s, 'primary')]
    const items = accepting() && !connectBlock(info) ? waiting() : []
    return [spacer(), ...(items.length === 1 ? decide(items[0]) : [closeButton(s, '')])]
  }
  function draw() {
    if (!s.dialog.isConnected) return
    s.show(() => h('ol', { class: 'connect-steps' }, addressStep(), allowStep(), finishStep()), buttons, 'connect')
    lastShown = accepting() && last()
  }

  // ---------- state ----------

  // True once a press in doubt is told, as its request is gone.
  function take(value) {
    const before = waiting().map(item => item.key).join(), first = !info
    // This window is for a sign-in.
    info = { ...value, tunnels: false }
    choices.propose(info)
    const now = waiting().map(item => item.key).join()
    if (first || now === before) return false
    s.settle()
    if (!waiting().some(item => item.key === pressed) && doubted(s)) return true
    if (now) s.say(T('연결 요청이 왔습니다.', 'A connection request arrived.'))
    return false
  }
  const signature = () => JSON.stringify([done, info && [info.live, info.paused, info.ready, info.invalid, info.endpoint, info.until, info.name, accepting(), waiting()]])

  // Accept for five minutes, unless that is already so (another window, or requests left waiting when this was closed).
  // In the last minute the time starts again, also for the requests that wait.
  const begin = () => refresh('', true)
  async function refresh(message, start = false) {
    const r = await attempt(s, null, async () => {
      let value = await inspect()
      if (start && !connectBlock(value) && !(value.until - Date.now() > LAST)) {
        await press({ action: 'open' }).then(() => { opened = true }, error => { if (error.code !== 'stale') throw error })
        value = await inspect()
      }
      if (reconnect) show(await details(reconnect))
      return value
    })
    if (r.error) return info ? schedule() : loadFailed(s, begin)
    take(r.value)
    s.onRefresh = () => refresh()
    s.say(message ?? '')
    // Starting the server can outlast the press. The browser would then ask before it copies, so the button is left to do it.
    if (accepting() && !waiting().length && !copied && info.endpoint) {
      copied = true
      if (navigator.userActivation?.isActive) void copyText(info.endpoint).then(draw)
    }
    draw()
    schedule()
  }
  function show(c) {
    if (kept?.kept === c.kept && kept.signedOut === c.signedOut) return
    kept = c
    keptView = keptAccess(c, draw)
  }

  const tick = setInterval(() => {
    if (done || !info) return
    if (accepting() && last() === lastShown) timer.textContent = left(info.until)
    else if (timer.isConnected && !s.busy) {
      // The button that comes in makes the window taller and moves the others.
      if (accepting()) s.settle()
      draw()
    }
  }, 1000)
  function schedule() {
    clearTimeout(pollTimer)
    if (s.dialog.isConnected && !(done && (done.signedIn || done.ended))) pollTimer = setTimeout(poll, POLL)
  }
  async function poll() {
    if (!s.dialog.isConnected) return
    if (!s.busy && !document.hidden && topSheet() === s) {
      const before = signature(), still = s.still()
      try {
        if (done) await checkSignIn()
        else {
          const value = await inspect()
          if (still()) {
            // Another window ended the time that both were using. A press here that allowed the request ends it too.
            const cut = accepting() && !value.until
            if (!take(value) && cut) return void begin()
          }
        }
        if (still() && signature() !== before) draw()
      } catch { /* The next one tries again, and every press shows errors. */ }
    }
    schedule()
  }
  async function checkSignIn() {
    const { active, revoked, signedOut } = await details(done.key)
    done.signedIn = active && !signedOut
    done.ended = revoked || !done.signedIn && Date.now() > done.until
  }

  // ---------- presses ----------

  async function fix(what) {
    if (what === 'address') {
      const made = await openAddress(null, true)
      return made?.approved ? s.close(made) : made?.connect ? beginStarted() : begin()
    }
    const r = await attempt(s, what === 'up' ? T('서버를 시작하는 중…', 'Starting the server…') : T('처리 중…', 'Working…'), async () => {
      if (what === 'restart') await call('shutdown')
      await call(what === 'resume' ? 'resume' : 'up')
    })
    if (!r.error) await begin()
  }
  async function beginStarted() {
    await begin()
    if (info && connectBlock(info)?.fix === 'up') await fix('up')
  }

  async function failure(error) {
    if (unsettled(s, error)) return
    await refresh()
    s.say(errorText(error), 'error')
    if (error.code === 'duplicate') choices.refocus()
  }
  async function deny(item) {
    if (s.busy) return
    pressed = item.key
    const r = await attempt(s, T('거절하는 중…', 'Denying…'), () => press({ action: 'deny', key: item.key }))
    if (r.error) return failure(r.error)
    await refresh(T('거절했습니다.', 'Denied.'))
  }
  async function allow(item, to) {
    if (s.busy) return
    pressed = item.key
    if (to) {
      const r = await attempt(s, T('다시 연결하는 중…', 'Reconnecting…'), () => press({ action: 'reconnect', key: item.key, connection: to.key, kept: to.kept }))
      return r.error ? failure(r.error) : allowed({ key: to.key, name: to.label, folder: '', manual: false })
    }
    const chosen = choices.read()
    if (!chosen) return
    const r = await attempt(s, T('허용하는 중…', 'Allowing…'), () => press({ action: 'approve', key: item.key, ...chosen }))
    if (r.error) return failure(r.error)
    const { connection: key, folders: used } = r.value, manual = !chosen.preset
    await allowed({ key, name: chosen.label, folder: manual ? '' : used[0], manual })
  }
  async function allowed(connection) {
    done = { ...connection, signedIn: false, ended: false, madang: false, until: Date.now() + 600_000 }
    s.result = { approved: done.key }
    s.onRefresh = null
    s.say('')
    draw()
    schedule()
    done.madang = await madang
    // Its button comes to the place of “Allow” or “Close”.
    if (done.madang) s.settle()
    draw()
  }
  async function openMadang() {
    if (s.busy) return
    const r = await attempt(s, T('마당을 여는 중…', 'Opening Madang…'), () => call('madang', 'open', { name: done.name }))
    if (r.error) return
    s.say(r.value?.opened ? T('마당 창에서 이어서 하세요.', 'Go on in the Madang window.') :
      T('마당을 열지 못했습니다. 마당을 직접 열고 ‘새 연결’을 누르세요.', 'Madang could not be opened. Open it yourself and press “New connection”.'),
    r.value?.opened ? 'ok' : 'error')
  }

  await (startServer ? beginStarted() : begin())
  const result = await s.closed
  clearTimeout(pollTimer)
  clearInterval(tick)
  // Nobody is waiting: stop accepting. A request that just arrived keeps its time.
  if (!result && opened && accepting() && !waiting().length) {
    try {
      const { count, revision } = await connection('preview', { action: 'close' })
      if (count === 0) await connection('apply', { action: 'close', revision })
    } catch { /* It ends by itself. */ }
  }
  return result
}
