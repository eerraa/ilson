// The shell: access gate, tabs, language, refresh keys, polling and ending the session.
// The screens live in server.js (Overview), resources.js (Skills, MCP servers), access.js, activity.js, settings.js
// and about.js; every change goes through their sheets.
import { T, isKorean, num, onLanguage } from './i18n.js'
import { hasAccess, accessState, onAccessLost, endSession, ApiError } from './api.js'
import { $, h, bus, button, busy, setNote, setStamp, translateStatic, modalOpen, topSheet, confirmBox, render } from './dom.js'
import { errorText } from './model.js'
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
// Polls stop after this long without input, so a tab left alone does not keep the session open:
// the host still ends it after its own idle time. The next click or key starts them again.
const QUIET = 10 * 60000
let lastInput = Date.now(), quiet = false
let current = 'server'
let gateKind = null, offline = 0
const timers = {}
const running = {}

// ---------- gate ----------

const GATES = {
  missing: [['관리 세션이 없습니다', 'No manager session'],
    ['이 페이지는 Ilson.exe가 열어 준 창에서만 쓸 수 있습니다. 페이지를 새로 고치거나 주소를 직접 열면 세션이 이어지지 않습니다.',
      'This page works only in the window Ilson.exe opens. Reloading the page or opening the address yourself does not carry the session over.']],
  expired: [['관리 세션이 끝났습니다', 'The manager session has ended'],
    ['오래 사용하지 않았거나 세션 시간이 다 되어 관리 세션이 닫혔습니다. 일손 서버와 연결, 실행 중 작업은 그대로입니다.',
      'The session closed after a long time without use, or when its time ran out. The Ilson server, connections and running tasks stay as they are.']],
  closed: [['관리 세션을 끝냈습니다', 'Manager session ended'],
    ['이 탭의 관리 세션만 끝났습니다. 일손 서버와 연결, 실행 중 작업은 그대로입니다.',
      'Only this tab\'s manager session ended. The Ilson server, connections and running tasks stay as they are.']],
  offline: [['일손 관리와 연결이 끊겼습니다', 'Lost contact with Ilson Manager'],
    ['이 PC의 관리 프로세스가 응답하지 않습니다. 오래 사용하지 않으면 관리 세션은 저절로 닫힙니다. 일손 서버와 실행 중 작업은 그대로일 수 있습니다.',
      'The manager process on this PC is not answering. The manager session closes by itself after a long time without use. The Ilson server and running tasks may be unaffected.']],
}
let gateNote = null

function showGate(kind) {
  gateKind = kind
  stopTimers()
  // Open sheets cannot finish without a session. Each close takes its sheet off the stack.
  for (let i = 0; i < 20 && topSheet(); i++) topSheet().close()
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
  $('gate-hint').textContent = gateNote ?? (gateKind === 'offline' ? T('다시 연결해 보거나, Ilson.exe를 다시 실행해 새 관리 창을 여세요.', 'Try to reconnect, or run Ilson.exe again to open a new manager window.') :
    T('다시 관리하려면 Ilson.exe를 실행하세요. 새 관리 창이 열립니다. 이 탭은 닫아도 됩니다.', 'To manage again, run Ilson.exe. A new manager window opens. You can close this tab.'))
  render($('gate-actions'), gateKind === 'offline' ? button(T('다시 연결', 'Reconnect'), 'primary', reconnect) : null)
}
function hideGate() {
  gateKind = null
  gateNote = null
  $('gate').hidden = true
  $('app').inert = false
}
async function reconnect() {
  hideGate()
  offline = 0
  startTimers()
  await refresh()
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
  if (!hasAccess() || gateKind) return
  if (running[name]) return running[name]
  if (poll && Date.now() - lastInput > QUIET) {
    if (!quiet) setNote(pausedText())
    quiet = true
    return
  }
  if (poll && (modalOpen() || document.visibilityState !== 'visible' || screens[name].isBusy?.())) return
  if (!poll) busy(true)
  running[name] = (async () => {
    try {
      const text = await screens[name].load({ poll })
      offline = 0
      if (name === current) {
        setStamp(true)
        if (!poll && text) setNote(text)
      }
    } catch (error) {
      if (error instanceof ApiError && error.kind === 'auth') return
      if (error instanceof ApiError && error.kind === 'offline' && ++offline >= 2 && hasAccess()) return showGate('offline')
      if (name === current) {
        setStamp(false)
        setNote(errorText(error), 'error')
      }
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

// ---------- keys ----------

function keys(event) {
  if (gateKind) return
  const reload = event.key === 'F5' || ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === 'KeyR' || event.key.toLowerCase() === 'r'))
  if (reload) {
    // Reloading the page would lose the session: refresh the data instead.
    event.preventDefault()
    const s = topSheet()
    if (!s) return void refresh()
    if (s.busy) return s.say(T('처리 중입니다. 끝난 뒤 새로고침할 수 있습니다.', 'Working on it. You can refresh when it finishes.'))
    if (s.onRefresh) return void s.onRefresh()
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

// Each kind of waiting work under its own word, so the owner sees from any screen which one it is.
function drawWaiting() {
  const { approvals, instructions } = server.waitingTotal()
  render($('tab-access-waiting'),
    approvals ? h('span', { class: 'badge warn', 'data-fk': 'tab-approvals' }, T(`승인 ${num(approvals)}`, `Approvals ${num(approvals)}`)) : null,
    instructions ? h('span', { class: 'badge muted', 'data-fk': 'tab-instructions' }, T(`지침 ${num(instructions)}`, `Instructions ${num(instructions)}`)) : null)
}

function language() {
  drawWaiting()
  translateStatic(isKorean())
  document.title = T('일손 관리', 'Ilson Manager')
  barTitle()
}

async function endClick() {
  const ok = await confirmBox({ title: T('관리 세션 끝내기', 'End manager session'), verb: T('세션 끝내기', 'End session'),
    body: T('이 탭의 관리 세션만 끝냅니다. 일손 서버와 연결, 실행 중 작업은 그대로입니다. 다시 관리하려면 Ilson.exe를 실행하세요.',
      'Ends only this tab\'s manager session. The Ilson server, connections and running tasks stay as they are. To manage again, run Ilson.exe.') })
  if (!ok) return
  busy(true)
  const confirmed = await endSession()
  busy(false)
  if (!confirmed) {
    gateNote = T('관리 프로세스에 종료를 알리지 못했습니다. 이 탭은 더 이상 요청을 보내지 않으며, 관리 프로세스는 오래 사용하지 않으면 저절로 닫힙니다.',
      'The manager process could not be told. This tab sends no more requests, and the manager process closes by itself after a long time without use.')
    drawGate()
  }
}

function boot() {
  language()
  onLanguage(() => {
    language()
    drawGate()
    for (const screen of Object.values(screens)) screen.draw()
  })
  onAccessLost(kind => showGate(kind))
  if (!hasAccess()) return showGate(accessState() ?? 'missing')

  for (const name of names) $('tab-' + name).addEventListener('click', () => select(name))
  $('tabs').addEventListener('keydown', tabKeys)
  $('refresh').addEventListener('click', () => refresh())
  $('end-session').addEventListener('click', endClick)
  $('server-pill').addEventListener('click', () => select('server', { focus: true }))
  $('skip').addEventListener('click', event => { event.preventDefault(); $('main').focus() })
  document.addEventListener('keydown', keys)
  for (const type of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(type, presence, { capture: true, passive: true })
  bus.addEventListener('waiting', () => {
    drawWaiting()
    if (current === 'access') access.draw()
  })
  // A screen redraw skipped while a control was pressed (see render in dom.js).
  bus.addEventListener('redraw', () => { if (!gateKind) screens[current].draw() })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      presence()
      refresh({ poll: true })
      if (current !== 'server') refresh({ poll: true, name: 'server' })
    }
    startTimers()
  })
  // Leaving with a review open loses it; the server keeps nothing for this page.
  window.addEventListener('beforeunload', event => {
    if (!modalOpen() || !hasAccess()) return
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

  select('server')
  startTimers()
}

boot()
