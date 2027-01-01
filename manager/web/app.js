// The shell: access gate, tabs, language, refresh keys, polling and ending the manager.
// The screens live in server.js (Overview), resources.js (Skills, MCP servers), access.js, activity.js, settings.js
// and about.js; every change goes through their sheets.
import { T, isKorean, num, onLanguage } from './i18n.js'
import { call, connectionLost, enter, hasAccess, launched, onConnection, onRemembered, quitManager, ApiError } from './api.js'
import { $, h, bus, button, busy, setNote, tellRead, forgetCopy, translateStatic, modalOpen, sheets, topSheet, confirmBox, once, comeBack, render } from './dom.js'
import { errorText } from './model.js'
import { readAgain, tellBack, tellLost } from './sheet-steps.js'
import * as server from './server.js'
import * as access from './access.js'
import * as activity from './activity.js'
import { skills, mcp } from './resources.js'
import * as settings from './settings.js'
import * as about from './about.js'

// Menu order; Alt+1 to Alt+7 follow it.
const screens = { server, skills, mcp, access, activity, settings, about }
const names = Object.keys(screens)
// Server status also feeds the top bar, so it is read in the background on every screen.
const PERIOD = { server: 20000, activity: 5000 }
// Polls stop after this long without input, so a tab left alone does not keep a manager open whose server is stopped.
// The next click or key starts them again.
const QUIET = 10 * 60000
let lastInput = Date.now(), quiet = false
let current = 'server'
let gateKind = null
const timers = {}
const running = {}

// ---------- gate ----------

const GATES = {
  missing: [['Ilson.exe로 한 번 여세요', 'Open this once with Ilson.exe'],
    ['이 브라우저에서는 처음이므로 일손 폴더의 Ilson.exe를 한 번 실행해야 합니다. 그 뒤로는 즐겨찾기나 이 주소로 바로 열 수 있습니다.',
      'This browser is new here, so run Ilson.exe in the Ilson folder once. After that, a bookmark or this address opens the manager directly.']],
  expired: [['Ilson.exe로 다시 여세요', 'Open this again with Ilson.exe'],
    ['이 브라우저를 더 이상 기억하지 않습니다. 30일 동안 쓰지 않았거나 기억한 브라우저를 모두 잊게 한 경우입니다. 일손 서버와 연결, 실행 중 작업은 그대로입니다.',
      'This browser is no longer remembered: it was not used for 30 days, or all remembered browsers were forgotten. The Ilson server, connections and running tasks stay as they are.']],
  closed: [['관리 화면을 끝냈습니다', 'The manager ended'],
    ['다른 탭에 열어 둔 관리 화면도 함께 끝났습니다. 설정과 연결은 그대로입니다.',
      'It ended in other tabs too. Settings and connections stay as they are.']],
  offline: [['일손 관리와 연결이 끊겼습니다', 'Lost contact with Ilson Manager'],
    ['이 PC의 일손 관리가 응답하지 않습니다. 일손 서버가 꺼져 있으면 관리 화면도 쓰지 않을 때 저절로 닫힙니다.',
      'Ilson Manager on this PC is not answering. While the Ilson server is stopped, the manager closes by itself when nobody uses it.']],
}
let gateNote = null, tried = null, back = null // tried: how the last try to connect again stands

// Nothing on the page works. An open window is never closed or covered for that, as something may be typed there: it says so itself, and
// the notice comes once it is closed. One that is working tells by itself how that went.
function disconnected() {
  const kind = connectionLost()
  if (!modalOpen()) return showGate(kind)
  for (const s of sheets()) if (!s.busy) tellLost(s, kind === 'offline' ? kind : 'auth')
}
function showGate(kind) {
  if (gateKind === kind) return
  if (!gateKind) back = comeBack()
  gateKind = kind
  tried = null
  stopTimers()
  drawGate()
  $('app').inert = true
  $('gate').hidden = false
  $('gate-title').focus()
}
function drawGate() {
  if (!gateKind) return
  const [[koTitle, enTitle], [koText, enText]] = GATES[gateKind]
  $('gate-title').textContent = T(koTitle, enTitle)
  $('gate-text').textContent = T(koText, enText)
  $('gate-hint').textContent = gateNote ?? (tried === 'now' ? T('연결하는 중…', 'Connecting…') :
    gateKind === 'offline' ? tried ? T('아직 응답이 없습니다. 일손 폴더의 Ilson.exe를 실행하세요.', 'It still does not answer. Run Ilson.exe in the Ilson folder.') :
      T('다시 연결해 보거나, 일손 폴더의 Ilson.exe를 실행하세요.', 'Try to reconnect, or run Ilson.exe in the Ilson folder.') :
    gateKind === 'closed' ? T('다시 관리하려면 Ilson.exe를 실행하세요. 이 탭은 닫아도 됩니다.', 'To manage again, run Ilson.exe. You can close this tab.') :
      T('Ilson.exe를 실행하면 이 탭도 이어서 열립니다.', 'Once you run Ilson.exe, this tab opens as well.'))
  render($('gate-actions'), gateKind === 'offline' ? button(T('다시 연결', 'Reconnect'), 'primary', reconnect, { 'data-fk': 'reconnect' }) : null)
}
function hideGate() {
  gateKind = null
  gateNote = null
  $('gate').hidden = true
  $('app').inert = false
  back()
}
// Asks whether the manager is there again. Loading the page anew would bring the browser's own error page while it is gone, so the notice
// and what is on the page stay until there is an answer.
async function reconnect() {
  if (tried === 'now' || !connectionLost() || connectionLost() === 'closed') return
  tried = 'now'
  drawGate()
  try { await (hasAccess() ? call('status') : enter()) } catch { /* connectionLost() tells. */ }
  tried = connectionLost() && 'failed'
  if (gateKind) drawGate()
  else if (tried) disconnected()
}
// The first answer after a loss, whoever asked.
function connected() {
  sheets().forEach(tellBack)
  const covered = !!gateKind
  if (covered) hideGate()
  refresh({ poll: !covered })
  if (current !== 'server') refresh({ poll: !covered, name: 'server' })
  begin()
}

// ---------- screens, refresh and polling ----------

const pausedText = () => T('10분 동안 입력이 없어 자동 새로고침을 멈췄습니다. 클릭하거나 키를 누르면 다시 시작합니다.',
  'Automatic refresh paused after 10 minutes without input. Click or press a key to resume.')

function select(name, { focus = false } = {}) {
  // A routine note belongs to the screen that wrote it. Outcomes and errors stay until the next one replaces them,
  // and the paused-refresh notice stays while refresh is paused.
  if (name !== current) {
    const note = $('note')
    if (quiet) setNote(pausedText())
    else if (!note.classList.contains('error') && !note.classList.contains('ok')) setNote('')
    forgetCopy()
  }
  current = name
  for (const n of names) {
    const tab = $('tab-' + n)
    tab.setAttribute('aria-selected', String(n === name))
    tab.tabIndex = n === name ? 0 : -1
    $('panel-' + n).hidden = n !== name
  }
  // On narrow screens the menu is a scrolling row: keep the chosen tab in view.
  $('tab-' + name).scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (focus) $('tab-' + name).focus({ preventScroll: true })
  barTitle()
  screens[name].draw()
  return refresh()
}

// A manual refresh shows the screen's own note; polls keep the last note unless something fails.
async function refresh({ poll = false, name = current } = {}) {
  if (gateKind) return
  // What is being read may be from before the owner's press: that one reads again.
  if (running[name]) return poll ? running[name] : running[name].then(() => refresh({ name }))
  if (poll && Date.now() - lastInput > QUIET) {
    if (!quiet) setNote(pausedText())
    quiet = true
    return
  }
  if (poll && (modalOpen() || document.visibilityState !== 'visible' || screens[name].isBusy?.())) return
  if (!poll) busy(true)
  const before = connectionLost()
  running[name] = (async () => {
    try {
      const text = await screens[name].load({ poll })
      // Nothing was read: a change is running, or a newer read took over.
      if (text === undefined) return
      tellRead(name, true, text, !poll)
    } catch (error) {
      // The first time that nobody answers, the screen says so. After that nothing on the page works.
      const lost = error instanceof ApiError && (error.kind === 'auth' || error.kind === 'offline' && before) && connectionLost()
      if (lost) disconnected()
      else tellRead(name, false, errorText(error))
    } finally {
      if (!poll) busy(false)
      running[name] = null
    }
  })()
  return running[name]
}

function presence() {
  lastInput = Date.now()
  if (!quiet || gateKind) return
  quiet = false
  setNote(T('자동 새로고침을 다시 시작했습니다.', 'Automatic refresh resumed.'))
  refresh({ poll: true, name: 'server' })
  if (current !== 'server') refresh({ poll: true })
}

function stopTimers() {
  for (const name of Object.keys(timers)) clearInterval(timers[name])
}
function startTimers() {
  stopTimers()
  if (!hasAccess() || gateKind || document.visibilityState !== 'visible') return
  for (const [name, period] of Object.entries(PERIOD))
    timers[name] = setInterval(() => { if (name === 'server' || name === current) refresh({ poll: true, name }) }, period)
}

// The bars at the top and the bottom stay in front of the page. What gets the keyboard focus scrolls clear of them, its frame
// included, and stays clear when a longer status text makes the lower one higher.
const bars = [document.querySelector('.bar'), $('note').parentElement]
let low = 0
const clearBars = new ResizeObserver(() => {
  const [top, bottom] = bars.map(el => el.offsetHeight), end = document.activeElement.getBoundingClientRect().bottom
  document.documentElement.style.scrollPadding = `${top + 8}px 0 ${bottom + 8}px`
  if (end > innerHeight - bottom - 8 && end <= innerHeight - low) document.activeElement.scrollIntoView({ block: 'nearest' })
  low = bottom
})
for (const el of bars) clearBars.observe(el)

// ---------- keys ----------

function keys(event) {
  const reload = event.key === 'F5' || ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === 'KeyR' || event.key.toLowerCase() === 'r'))
  if (gateKind) {
    if (!reload || gateKind === 'closed') return
    event.preventDefault()
    return void reconnect()
  }
  if (reload) {
    // Reloading the page would lose what is open on it, and its one-time link while it still opens: refresh the data instead.
    event.preventDefault()
    const s = topSheet()
    if (!s) return void refresh()
    if (s.busy) return s.say(T('처리 중입니다. 끝난 뒤 새로고침할 수 있습니다.', 'Working on it. You can refresh when it finishes.'))
    if (s.onRefresh) return void readAgain(s)
    return s.say(T('이 단계에서는 새로고침할 수 없습니다. 필요하면 닫은 뒤 새로고침하세요.', 'This step cannot be refreshed. Close it first if you need to refresh.'))
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey && !modalOpen() && /^Digit[1-9]$/.test(event.code)) {
    // The physical key: some layouts give Alt+digit another character.
    const name = names[Number(event.code.slice(5)) - 1]
    if (!name) return
    event.preventDefault()
    select(name, { focus: true })
  }
}

function tabKeys(event) {
  const i = names.indexOf(current)
  // The menu is a row on narrow screens and a column on wide ones: both arrow pairs move.
  const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: names.length - 1 }[event.key]
  if (next === undefined) return
  event.preventDefault()
  select(names[(next + names.length) % names.length], { focus: true })
}

// ---------- language and session ----------

// The bar names the screen on show, as the menu does; the tab's own text is already translated. Its counts stay in the menu.
function barTitle() {
  $('bar-title').textContent = $('tab-' + current).querySelector('[data-en]').textContent.trim()
}

// Requests that wait show from any screen, and so does that their number could not be read.
function drawWaiting() {
  const approvals = server.waitingTotal()
  $('tab-access-unread').hidden = !server.waiting.lost
  render($('tab-access-waiting'),
    approvals ? h('span', { class: 'badge warn', 'data-fk': 'tab-approvals' }, T(`승인 ${num(approvals)}`, `Approvals ${num(approvals)}`)) : null)
}

function language() {
  drawWaiting()
  translateStatic(isKorean())
  document.title = T('일손 관리', 'Ilson Manager')
  barTitle()
}

// Offered while the server is stopped, before an update or removal: with the server running, the manager comes back by itself.
async function endClick() {
  const ok = await confirmBox({ title: T('관리 화면을 끝낼까요?', 'Quit the manager?'), verb: T('관리 화면 끝내기', 'Quit manager'),
    body: T('일손 폴더의 프로그램이 모두 끝나 업데이트하거나 옮길 수 있습니다. 다른 탭에 열어 둔 관리 화면도 함께 끝납니다. 다시 관리하려면 Ilson.exe를 실행하세요.',
      'Every program of the Ilson folder has then ended, so you can update or move it. The manager ends in other tabs too. To manage again, run Ilson.exe.') })
  if (!ok) return
  busy(true)
  const confirmed = await quitManager()
  busy(false)
  if (!confirmed) {
    gateNote = T('일손 관리에 종료를 알리지 못했습니다. 이 탭은 더 이상 요청을 보내지 않으며, 일손 관리는 쓰지 않으면 저절로 닫힙니다.',
      'Ilson Manager could not be told. This tab sends no more requests, and the manager closes by itself when nobody uses it.')
    drawGate()
  }
}

// Madang is another program: only the way to it, and only where it is installed.
const goMadang = () => once('madang', async () => {
  let opened = false
  try { opened = (await call('madang', 'open')).opened } catch { /* Said below. */ }
  if (opened) setNote(T('마당 설정 화면을 새 창으로 엽니다.', 'Madang settings open in a new window.'), 'ok')
  else setNote(T('마당을 열지 못했습니다. 마당 폴더의 Madang.exe를 실행하세요.', 'Madang could not be opened. Run Madang.exe in the Madang folder.'), 'error')
})

let started = false
// From here on the page reads by itself.
function begin() {
  startTimers()
  if (started) return
  started = true
  // Ilson.exe --connect: go straight to the window for a new connection.
  if (launched()) server.ready().then(() => { if (!modalOpen()) server.connect({ name: launched().name }) })
}
async function boot() {
  language()
  onLanguage(() => {
    language()
    drawGate()
    for (const screen of Object.values(screens)) screen.draw()
  })
  onConnection(kind => {
    const s = topSheet()
    if (!kind) connected()
    // What a window reads by itself fails without a word. As a single answer can get lost, it is asked once more before the window tells.
    else if (s) s.busy || reconnect()
    else if (kind !== 'offline') showGate(kind)
  })
  // After a loss: Ilson.exe opened the manager in another tab, the owner is back at this one, or its last window closed.
  onRemembered(reconnect)
  window.addEventListener('focus', reconnect)
  bus.addEventListener('closed', reconnect)
  const entered = enter()

  for (const name of names) $('tab-' + name).addEventListener('click', () => select(name))
  $('tabs').addEventListener('keydown', tabKeys)
  $('refresh').addEventListener('click', () => refresh())
  $('end-session').addEventListener('click', endClick)
  $('go-madang').addEventListener('click', goMadang)
  call('madang', 'inspect').then(value => { $('go-madang').hidden = value?.found !== true }, () => {})
  $('server-pill').addEventListener('click', () => select('server', { focus: true }))
  document.addEventListener('keydown', keys)
  for (const type of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(type, presence, { capture: true, passive: true })
  bus.addEventListener('waiting', () => {
    drawWaiting()
    if (current === 'access') access.drawWaiting()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      reconnect()
      presence()
      refresh({ poll: true })
      if (current !== 'server') refresh({ poll: true, name: 'server' })
    }
    startTimers()
  })
  // Leaving with a review open loses it; the server keeps nothing for this page.
  window.addEventListener('beforeunload', event => {
    if (!modalOpen()) return
    event.preventDefault()
    event.returnValue = ''
  })
  bus.addEventListener('go', event => {
    const { tab, select: key, connection, agent } = event.detail
    if (!screens[tab]) return
    if (key && tab !== 'activity') screens[tab].want?.(key)
    if (tab === 'activity' && (connection || agent)) activity.want({ connection, agent })
    select(tab, { focus: true })
  })

  // The menu is on show before this runs, and a press leaves the keyboard on its tab: that tab opens first. Later presses are heard
  // from here on. The screens wait for the session by themselves.
  select(names.find(name => $('tab-' + name) === document.activeElement) ?? 'server')
  if (current !== 'server') refresh({ name: 'server' })
  try { await entered } catch { return showGate('offline') }
  if (hasAccess()) begin()
}

boot()
