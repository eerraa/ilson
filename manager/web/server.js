// Overview: server status, start and shutdown, request blocking, recovery, the MCP address, new connections,
// counts of skills and MCP servers, and first-run steps. Settings live in settings.js, program facts in about.js.
// The status, the connection check and the program facts read here are shared with those screens.
import { T, num, count, stamp, shortTime } from './i18n.js'
import { call, issuerRecovery } from './api.js'
import { $, h, render, button, gate, setNote, busy, confirmBox, copyButton, icon, noteBox, go, bus } from './dom.js'
import { errorText, expectOk, OperatorError, isUninitialized, configFix, waitingText } from './model.js'
import { kept, readAll, reread } from './reads.js'
import { refused } from './sheet-steps.js'
import { openAddress, moveOpenText } from './address-sheets.js'
import { funnelTrouble, isFunnel, readFunnel } from './funnel.js'
import { openConnect, connectBlock } from './connect.js'
import { logonRead, logonSummary } from './settings.js'

// The host recovers only a run it observed itself, and it observes one only when a status read finds it live.
let seenLive = false
let acting = false
let recoverResult = null

export const isBusy = () => acting

export function parseStatus(v) {
  if (!v || typeof v !== 'object' || !v.router || typeof v.router !== 'object' || !v.setup)
    throw new OperatorError(T('서버 상태 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.', 'The server status format is not recognized. Check the Ilson version.'), 'protocol')
  const live = v.router.live === true
  return {
    live, paused: v.stopped === true, enrolling: v.enrolling === true,
    workers: live ? Number(v.router.workers) || 0 : 0,
    started: live && Number.isFinite(v.router.started) ? v.router.started : null,
    setup: String(v.setup.state ?? ''), port: Number.isInteger(v.setup.port) ? v.setup.port : null,
    // Saved setting, or null when the installed CLI does not report it. Never shown as on or off when unknown.
    harness: typeof v.harnessEnabled === 'boolean' ? v.harnessEnabled : null,
    // Only for a live server: whether that run confirmed it serves the prompt. False is "not confirmed".
    harnessServed: live && typeof v.harnessSupported === 'boolean' ? v.harnessSupported : null,
  }
}
// The MCP server's local port. The port the server reports always wins; 24026 is only the default for a new home.
export const DEFAULT_MCP_PORT = 24026
export const localTarget = port => 'http://127.0.0.1:' + (Number.isInteger(port) ? port : DEFAULT_MCP_PORT)

export function guidance(s) {
  if (s.setup === 'missing') return T(`공개 HTTPS 주소를 이 PC의 ${localTarget(s.port)}로 전달하도록 설정하세요.`,
    `Forward the public HTTPS address to ${localTarget(s.port)} on this PC.`)
  if (s.setup === 'mismatch') return T(...issuerRecovery)
  if (s.setup === 'invalid') return T('설정 파일의 형식, 공개 주소나 포트에 오류가 있습니다. ',
    'The settings file, the public address or the port has an error. ') + configFix(s)
  if (s.setup === 'locked') return configFix({ locked: true })
  return T('서버 설정을 확인한 뒤 다시 시도하세요.', 'Check the server settings and try again.')
}
// The top bar pill shows the last status read.
function pill() {
  const s = now(), failed = !!status.lost, el = $('server-pill')
  const [tone, text] = !s ? ['unknown', failed ? T('상태 미확인', 'Status unknown') : T('확인 중', 'Checking')] :
    !s.live ? ['off', T('서버 꺼짐', 'Server off')] : s.paused ? ['paused', T('요청 차단 중', 'Requests blocked')] :
    ['on', T('서버 실행 중', 'Server running')]
  render(el, h('span', { class: 'dot ' + tone }), text)
  // A running server brings its manager back, so quitting it has a purpose only while the server is stopped.
  $('end-session').hidden = s ? s.live : !failed
}

const RESULTS = {
  'Engine running': ['서버가 실행 중입니다.', 'The server is running.'],
  'Engine shut down': ['서버를 종료했습니다.', 'The server shut down.'],
  'Recovery skipped': ['복구할 실행 기록이 없어 아무것도 시작하지 않았습니다.', 'There was no observed run to recover, so nothing was started.'],
  'Startup cancelled by shutdown': ['종료 요청으로 시작이 취소되었습니다.', 'Startup was cancelled by a shutdown request.'],
  'Another router or supervisor still owns this ilson home': ['다른 서버나 감시기가 이 데이터 폴더를 사용 중입니다.', 'Another server or supervisor is still using this data folder.'],
  Resumed: ['요청을 다시 받습니다.', 'Accepting requests again.'],
}
const resultText = value => typeof value !== 'string' ? '' : RESULTS[value.trim()] ? T(...RESULTS[value.trim()]) : value.trim()

// ---------- shared reads ----------

const text = v => typeof v === 'string' && v.trim() ? v.trim() : null
const counted = v => Number.isInteger(v) && v >= 0 ? v : null

const status = kept(async () => parseStatus(await call('status')), () => {
  if (now()?.live) seenLive = true
  pill()
})
// A server nobody could read about is neither running nor stopped: only the shape of the screen follows the last status then.
const now = () => status.lost ? null : status()

// Settings the manager says it cannot read are how things are now: { problem }, and not a lost answer.
const inspect = kept(async () => {
  const read = async () => expectOk('connection', await call('connection', 'inspect', { action: 'inspect' }))
  try {
    // A status read sets up a new home, so a check that ran beside it may have found none yet: ask once more.
    return await read().catch(error => { if (!isUninitialized(error)) throw error; return status.settled.then(read) })
  } catch (error) {
    if (!refused(error)) throw error
    return { problem: error }
  }
})
const settings = () => inspect()?.problem ? null : inspect()
// Why the settings cannot be shown, or null.
const settingsLost = () => inspect() ? inspect().problem ?? null : inspect.lost

// Requests that wait for the owner, per connection: { key, label, approvals }.
export const waiting = kept(async () => {
  const v = await call('connection', 'inspect', { action: 'waiting' })
  // Without a data folder there is nobody to ask for anything.
  if (v?.status === 'uninitialized') return []
  if (v?.status !== 'ok' || !Array.isArray(v.items)) throw new Error('No number')
  return v.items.filter(x => typeof x?.key === 'string')
    .map(x => ({ key: x.key, label: text(x.label) ?? '—', approvals: counted(x.approvals) ?? 0 })).filter(x => x.approvals)
}, () => bus.dispatchEvent(new CustomEvent('waiting')))
export const waitingOf = key => waiting()?.find(x => x.key === key) ?? null
export const waitingTotal = () => (waiting() ?? []).reduce((n, x) => n + x.approvals, 0)
export const waitingRead = () => [T('승인 요청', 'approval requests'), waiting]

// Program facts from the host: version, folders and counts.
export const info = kept(async () => parseInfo(await call('local', 'info', {})))
// The state of Tailscale, read only for an address that depends on it. Without an address yet it stays unread.
const funnel = kept(async () => {
  await inspect.settled
  return !inspect() ? null : isFunnel(endpointOf()) ? await readFunnel() : false
})

// What the other screens may read. They never change it themselves; they read it again with coreReads or refreshCore.
export const core = () => ({ status: status(), statusFailed: !!status.lost, inspect: settings() })
export const coreReads = () => [[T('서버 상태', 'the server status'), status], [T('주소와 새 연결', 'the address and new connections'), inspect], waitingRead()]
export const refreshCore = () => readAll([coreReads()])

export function parseInfo(v) {
  if (!v || typeof v !== 'object' || v.status !== 'ok') throw new OperatorError(T('프로그램 정보를 읽지 못했습니다.', 'Could not read the program information.'), 'protocol')
  return { version: text(v.version), programDir: text(v.programDir), dataDir: text(v.dataDir), skillsDir: text(v.skillsDir),
    mcpFile: text(v.mcpFile), skills: counted(v.skills), mcp: counted(v.mcp) }
}

// The shell calls this on entry, on refresh (F5) and every 20 seconds while the page is in front.
export async function load({ poll = false } = {}) {
  // These take a second or start programs: not with the reads that repeat, unless one of them is still unread.
  const slow = [[T('스킬과 MCP 서버의 수', 'the number of skills and MCP servers'), info], logonRead(), [T('Tailscale 상태', 'the state of Tailscale'), funnel]]
  await readAll([coreReads(), ...slow.filter(([, k]) => !poll || k.lost || k() === null).map(read => [read])], draw)
  const s = status()
  return s && !s.live && s.paused ?
    T('요청 차단이 유지됩니다. 서버를 켠 뒤 ‘요청 다시 받기’를 눌러야 새 호출을 받습니다.',
      'Requests stay blocked. After starting the server, press “Accept requests again” to take new calls.') : ''
}
// The window for a new connection needs these, and not what comes later.
export const ready = () => Promise.all([status.settled, inspect.settled])

// ---------- actions ----------

const progress = { up: ['서버를 시작하는 중…', 'Starting the server…'], shutdown: ['서버를 종료하는 중…', 'Shutting down the server…'],
  stop: ['요청을 차단하는 중…', 'Blocking requests…'], resume: ['요청을 다시 받도록 바꾸는 중…', 'Accepting requests again…'],
  recover: ['이전 실행을 복구하는 중…', 'Recovering the earlier run…'] }
const done = { up: ['서버 시작', 'Server started'], shutdown: ['서버 종료', 'Server shut down'], stop: ['요청 차단', 'Requests blocked'],
  resume: ['요청 다시 받기', 'Accepting requests again'] }

async function operate(action) {
  if (acting) return
  acting = true
  busy(true)
  draw()
  setNote(T(...progress[action]))
  try {
    const result = await call(action)
    // stop answers "requested / seen / done"; anything short of confirmed ends is reported as unconfirmed.
    let warning = action === 'stop' && typeof result === 'string' && /unconfirmed|not confirmed|timed out|no live router/.test(result) ?
      T('요청 차단을 지시했지만 작업 프로세스 종료를 확인하지 못했습니다. 새로고침하세요.',
        'Blocking was requested, but the end of the worker processes was not confirmed. Refresh.') : null
    try { await refreshCore() } catch { /* judged below */ }
    if (action === 'recover') {
      recoverResult = { text: resultText(result), at: Date.now() }
      setNote(recoverResult.text || T('복구 요청을 처리했습니다. 서버 상태를 확인하세요.', 'The recovery request was handled. Check the server status.'))
      return
    }
    const s = now(), reached = s && (action === 'up' ? s.live : action === 'shutdown' ? !s.live : action === 'stop' ? s.paused : !s.paused)
    if (!reached && !warning) warning = T('요청한 서버 상태가 확인되지 않았습니다. 새로고침하세요.', 'The requested server state was not confirmed. Refresh.') +
      (resultText(result) ? ' (' + resultText(result) + ')' : '')
    if (warning) setNote(warning, 'error')
    else setNote('✓ ' + shortTime(Date.now()) + ' ' + T(...done[action]), 'ok')
  } catch (error) {
    const fallback = action === 'recover' ? T('복구하지 못했습니다. 이 관리 화면을 연 뒤 확인한 실행이 없으면 복구할 수 없습니다. 서버 시작을 쓰세요.',
      'Could not recover. Without a run seen since this page opened there is nothing to recover. Use Start server instead.') :
      action === 'up' ? T('서버가 시작되지 않았습니다. 까닭을 보려면 프로그램 폴더의 PowerShell에서 .\\node.exe src/cli.ts up 을 실행하세요.',
        'The server did not start. To see why, run .\\node.exe src/cli.ts up in PowerShell in the program folder.') :
      T('서버 명령이 실패했습니다. 상태를 확인한 뒤 다시 시도하세요.', 'The server command failed. Check the state, then try again.')
    if (action === 'recover') recoverResult = { text: errorText(error, fallback), at: Date.now() }
    setNote(errorText(error, fallback), 'error')
    try { await refreshCore() } catch { /* the status shows unknown */ }
  } finally {
    acting = false
    busy(false)
    draw()
  }
}

async function shutdownClick() {
  const s = now()
  if (!s?.live || acting) return
  const ok = await confirmBox({ title: T('서버 종료', 'Shut down server'), danger: true, verb: T('서버 종료', 'Shut down server'),
    body: T(`대상: 이 PC의 일손 서버 · 작업 프로세스 ${num(s.workers)}개\n모든 연결의 실행 중 작업이 중단되고 서버를 다시 시작할 때까지 호출을 받지 않습니다. 작업자 권한과 연결은 그대로입니다. 관리 화면은 계속 열려 있습니다.`,
      `Target: the Ilson server on this PC · ${count(s.workers, 'worker process', 'worker processes')}\nRunning tasks on every connection stop, and no calls are taken until the server starts again. Agent grants and connections stay as they are. This page stays open.`) })
  if (ok) await operate('shutdown')
}
async function pauseClick() {
  const s = now()
  if (!s?.live || acting) return
  const ok = await confirmBox({ title: T('요청 차단', 'Block requests'), danger: true, verb: T('요청 차단', 'Block requests'),
    body: T(`대상: 모든 연결 · 작업 프로세스 ${num(s.workers)}개\n모든 연결의 실행 중 작업이 중단되고 새 호출이 거부됩니다. 서버는 계속 실행되며 서버를 다시 시작해도 차단은 유지됩니다. 권한은 그대로입니다.`,
      `Target: every connection · ${count(s.workers, 'worker process', 'worker processes')}\nRunning tasks on every connection stop and new calls are refused. The server keeps running, and the block stays even if the server restarts. Grants stay as they are.`) })
  if (ok) await operate('stop')
}

export async function connect(options) {
  const result = await openConnect(options)
  if (result?.approved) go('access', { select: result.approved })
  else await reread('server', () => load({ poll: true }))
}
async function addressClick() {
  await openAddress()
  await reread('server', load)
}

// ---------- drawing ----------

// A URL that breaks only after a slash or a dot, never inside a word like "mcp".
export const url = text => h('span', { class: 'mono url' }, text.split(/(?<=[/.])/).flatMap((part, i) => i ? [h('wbr'), part] : [part]))

// Why the window for the address cannot open, or null.
export const addressClosed = () => settings() && !settings().invalid ? null : addressBlock()
// Why another public address cannot be saved now, or null. Shared with the Settings screen.
export function addressBlock() {
  const inspect = settings()
  if (!inspect) return settingsLost() ? T('설정을 읽지 못했습니다. 새로고침하세요.', 'The settings could not be read. Refresh.') : T('확인 중입니다.', 'Still checking.')
  if (inspect.invalid === true) return T('설정 오류를 먼저 고치세요. ', 'Fix the settings error first. ') + configFix(inspect)
  if (inspect.move) return null // Its window says what can be done.
  if (inspect.live) return T('주소는 서버를 종료한 뒤에만 바꿀 수 있습니다.', 'The address can be changed only after the server shuts down.')
  if (Number.isFinite(inspect.until)) return T('신규 연결 받기를 중지한 뒤 바꿀 수 있습니다.', 'It can be changed after you stop accepting new connections.')
  return null
}
export const moveNote = () => settings()?.move ? moveOpenText() : null
export const endpointOf = () => typeof settings()?.endpoint === 'string' ? settings().endpoint : null

// Shown until the first connection is approved: each step is the button that does it, in order.
const firstRun = () => status()?.setup === 'missing' || status()?.setup === 'ready' && settings()?.fixed === false && !settings().tunnels
function firstRunCard() {
  const s = status(), at = refusedAt()
  const hasAddress = !!endpointOf(), live = !!s?.live
  const step = (done, title, hint, action) => h('li', { class: done ? 'done' : null },
    h('span', { class: 'step-copy' }, h('strong', null, title), h('span', { class: 'step-text' }, hint)),
    action ? h('div', { class: 'actions' }, action) : null)
  return h('section', { class: 'card span first-run', 'aria-labelledby': 'first-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'first-h' }, T('처음 설정', 'First-time setup'))),
    h('ol', { class: 'step-rows' },
      step(hasAddress, T('공개 주소 저장', 'Save the public address'),
        T('ChatGPT가 인터넷에서 이 PC를 찾는 주소', 'Where ChatGPT finds this PC on the internet'),
        hasAddress ? null : gate(button(T('공개 주소…', 'Public address…'), 'primary small', addressClick, { 'data-fk': 'first-address' }), addressClosed())),
      step(false, T('ChatGPT 연결', 'Connect ChatGPT'), !hasAddress ? T('주소를 저장한 뒤', 'After the address is saved') :
        at ? T(`${shortTime(at)}에 온 연결 요청은 새 연결을 받지 않을 때라 거절했습니다. ‘새 연결’을 누르고 ChatGPT에서 다시 시도하세요.`,
          `A connection request at ${shortTime(at)} was refused, as no new connection was accepted. Press “New connection” and try again in ChatGPT.`) :
        live ? T('‘새 연결’을 먼저 누르세요. ChatGPT에 넣을 주소를 복사하고 5분 동안 연결을 받습니다.', 'Press “New connection” first. It copies the address for ChatGPT and accepts a connection for five minutes.') :
          T('‘새 연결’을 먼저 누르세요. 서버를 켜고 ChatGPT에 넣을 주소를 복사한 뒤 5분 동안 연결을 받습니다.', 'Press “New connection” first. It starts the server, copies the address for ChatGPT and accepts a connection for five minutes.'),
        hasAddress && s ? button(T('새 연결', 'New connection'), 'primary small', () => connect({ start: true }), { 'data-fk': 'first-connect', disabled: acting }) : null)))
}

// Whether the server is there again after the PC was restarted, with the way to the switch. Windows answers a second after
// the rest: until then a text of the same length holds the place, so that the buttons below the line do not move.
const STARTS = {
  reading: ['자동 시작 확인 중', 'Checking automatic start', 'Windows에 로그인하면 켜지는지 봅니다.', 'Whether the server starts at sign-in.'],
  on: ['자동 시작 켜짐', 'Automatic start is on', 'Windows에 로그인하면 서버가 켜집니다.', 'The server starts when you sign in to Windows.'],
  off: ['자동 시작 꺼짐', 'Automatic start is off', 'PC를 다시 켜면 서버를 직접 시작해야 합니다.', 'After a restart of the PC you start the server yourself.'],
  check: ['자동 시작 확인 필요', 'Automatic start needs checking', '설정에서 까닭을 볼 수 있습니다.', 'Settings shows the reason.'],
}
function startLine() {
  const state = logonSummary() ?? 'reading'
  const [ko, en, koMore, enMore] = STARTS[state]
  return h('div', { class: 'inline-action start-line' },
    h('span', { class: 'small' }, h('strong', { class: state === 'check' ? 'warn-text' : null }, T(ko, en)), ' · ', T(koMore, enMore)),
    button(T('바꾸기', 'Change'), 'small quiet', () => go('settings', { select: 'startup' }), { 'data-fk': 'start-settings' }))
}

function statusCard() {
  // Without an answer the card keeps the shape of the last status, but calls it unknown and lets nothing be pressed.
  const s = status(), lost = !!status.lost
  const why = lost ? T('서버 상태를 읽지 못했습니다. 새로고침하세요.', 'The server status could not be read. Refresh.') : null
  const [tone, label] = !s || lost ? ['unknown', lost ? T('상태 미확인', 'Status unknown') : T('상태 확인 중', 'Checking status')] :
    !s.live ? ['off', T('서버 꺼짐', 'Server off')] : s.paused ? ['paused', T('요청 차단 중', 'Requests blocked')] : ['on', T('서버 실행 중', 'Server running')]
  const toggle = s?.live ? gate(button([icon('power'), T('서버 종료…', 'Shut down…')], 'danger', shutdownClick, { 'data-fk': 'switch' }), why) :
    gate(button([icon('play'), T('서버 시작', 'Start server')], 'primary', () => operate('up'), { 'data-fk': 'switch' }),
      why ?? (!s ? T('서버 상태를 확인하는 중입니다.', 'Still checking the server status.') :
      s.setup !== 'ready' && s.setup !== 'locked' ? T('공개 주소 설정을 먼저 마치세요.', 'Finish the public address setup first.') : null))
  const pause = !s?.live ? null : gate(s.paused ? button(T('요청 다시 받기', 'Accept requests again'), 'primary', () => operate('resume'), { 'data-fk': 'pause' }) :
    button([icon('pause'), T('요청 차단…', 'Block requests…')], 'quiet', pauseClick, { 'data-fk': 'pause' }), why)
  // Recovery restarts only a run seen since this page opened, so it shows only while that applies.
  const recover = s && !s.live && seenLive ? gate(button(T('이전 실행 복구', 'Recover earlier run'), 'quiet', () => operate('recover'), { 'data-fk': 'recover' }), why) : null
  if (acting) for (const el of [toggle, pause, recover]) if (el) el.disabled = true
  return h('section', { class: 'card status-card tone-' + tone, 'aria-labelledby': 'srv-h' },
    h('h2', { id: 'srv-h', class: 'sr' }, T('서버', 'Server')),
    h('div', { class: 'hero' }, h('span', { class: 'dot hero-light ' + tone }), h('span', { class: 'hero-state' }, label)),
    s?.live && lost ? h('p', { class: 'hero-meta' }, T(`${shortTime(status.at)}에는 실행 중이었습니다.`, `It was running at ${shortTime(status.at)}.`)) :
    s?.live ? h('p', { class: 'hero-meta' },
      T(`작업 프로세스 ${num(s.workers)}개`, count(s.workers, 'worker process', 'worker processes')),
      s.started ? h('span', null, ' · ', T(`${stamp(s.started)} 시작`, `started ${stamp(s.started)}`)) : null) : null,
    s && !s.live && s.setup !== 'ready' && s.setup !== 'missing' ? noteBox(guidance(s), 'warn gap-top') : null,
    s && !s.live && s.paused ? noteBox(T('요청 차단이 유지됩니다. 서버를 켠 뒤 ‘요청 다시 받기’를 누르세요.',
      'Requests stay blocked. After starting the server, press “Accept requests again”.'), 'warn gap-top') : null,
    h('div', { class: 'actions gap-top' }, toggle, recover, h('span', { class: 'push' }), pause),
    startLine(),
    recoverResult ? h('p', { class: 'small gap-top-sm' }, shortTime(recoverResult.at) + '  ·  ' + recoverResult.text) : null,
    toggle && s?.live ? h('ul', { class: 'bullets small gap-top-sm' },
      h('li', null, h('strong', null, T('종료', 'Shut down')), T(': 모든 연결의 실행 중 작업이 멈춥니다. 권한과 연결은 남습니다.', ': running tasks on every connection stop. Grants and connections stay.')),
      h('li', null, h('strong', null, T('요청 차단', 'Block requests')), T(': 서버는 켜 둔 채 새 호출을 거부합니다. 다시 시작해도 유지됩니다.', ': the server stays on and refuses new calls, even after a restart.'))) : null,
    recover ? h('p', { class: 'small gap-top-sm' }, T('이전 실행 복구는 이 화면에서 본 실행이 사라졌을 때 그 실행을 다시 시작합니다.', 'Recovering starts the run seen on this page again after it disappeared.')) : null)
}

// What waits for the owner, first on the screen: a request is gone after five minutes. Nothing waiting, no card.
function waitingCard() {
  const total = waitingTotal()
  return total ? h('section', { class: 'card span', 'aria-labelledby': 'wait-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'wait-h' }, T('확인을 기다리는 일', 'Waiting for you'))),
    h('div', { class: 'waiting', 'data-fk': 'waiting-approvals' }, h('span', { class: 'step-copy' },
      h('strong', null, waitingText(total)),
      h('span', { class: 'step-text' }, waiting().map(x => x.label).join(', '), ' · ', T('요청은 5분 뒤 사라집니다. ', 'A request is gone after 5 minutes. '),
        waiting.lost ? T(`${shortTime(waiting.at)}에 읽은 수이며 지금은 읽지 못했습니다.`, `This number is from ${shortTime(waiting.at)}: it cannot be read now.`) :
          T('허용한 뒤 에이전트가 다시 시도해야 합니다.', 'After you allow one, the agent has to try again.'))),
    h('div', { class: 'actions' }, button(T('연결 열기', 'Open the connection'), 'small primary', () => go('access', { select: waiting()[0].key }), { 'data-fk': 'waiting-open-approvals' })))) : null
}

// ChatGPT shows only that something was refused. Here it says why, with the button that helps.
const refusedAt = () => Number.isFinite(settings()?.refused) ? settings().refused : null
function refusedCard() {
  const at = refusedAt()
  return at ? h('section', { class: 'card span', 'aria-labelledby': 'refused-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'refused-h' }, T('연결 요청을 거절했습니다', 'A connection request was refused'))),
    h('div', { class: 'waiting' }, h('span', { class: 'step-copy' },
      h('strong', null, T('새 연결을 받지 않을 때 왔습니다.', 'It came while no new connection was accepted.')),
      h('span', { class: 'step-text' }, shortTime(at), ' · ', T('직접 연결하던 중이었다면 ‘새 연결’을 누르고 ChatGPT에서 다시 시도하세요.', 'If that was you, press “New connection” and try again in ChatGPT.'))),
    h('div', { class: 'actions' }, button(T('새 연결', 'New connection'), 'small primary', () => connect({ start: true }), { 'data-fk': 'refused-connect' })))) : null
}

function addressCard() {
  const inspect = settings(), lost = settingsLost(), endpoint = endpointOf(), trouble = funnelTrouble(funnel(), endpoint), first = firstRun()
  const port = Number.isInteger(status()?.port) ? status().port : Number.isInteger(inspect?.port) ? inspect.port : null
  const body = lost ? noteBox(refused(lost) ? errorText(lost) : addressBlock(), 'danger') :
    !inspect ? h('p', { class: 'muted' }, T('확인 중…', 'Checking…')) :
    [inspect.invalid === true ? noteBox(T('설정 오류가 있습니다. ', 'The settings have an error. ') + configFix(inspect), 'danger') : null,
      endpoint ? h('div', { class: 'addr-primary' },
        h('span', { class: 'addr-label' }, T('MCP 주소', 'MCP address')),
        h('span', { class: 'addr-row' }, url(endpoint), first ? null : copyButton(endpoint))) :
        h('div', { class: 'addr-primary empty-addr' },
          h('span', { class: 'addr-label' }, T('MCP 주소', 'MCP address')),
          h('strong', null, inspect.pinned ? T('고정 주소와 다름', 'Does not match the fixed address') : inspect.tunnels ? T('필요 없음 · OpenAI 터널로 연결', 'Not needed · connected through an OpenAI tunnel') : T('공개 주소 미설정', 'No public address yet'))),
      // Handing out the address while nothing is accepted ends in an error in ChatGPT that does not say why.
      endpoint && !first && !Number.isFinite(inspect.until) ? h('p', { class: 'small gap-top-sm' }, T('새로 연결할 때는 ‘새 연결’을 먼저 누르세요. 그 전에 온 요청은 거절합니다.',
        'To add a connection, press “New connection” first. Requests before that are refused.')) : null,
      h('p', { class: 'small gap-top-sm' }, T('전달 대상 ', 'Forwarded to '), h('span', { class: 'mono' }, localTarget(port))),
      trouble ? h('div', { class: 'note warn inline-action gap-top-sm' }, h('span', null, trouble), button(T('확인…', 'Check…'), 'small', addressClick, { 'data-fk': 'funnel-check' })) : null,
      moveNote() ? h('p', { class: 'small' }, moveNote(), ' ', button(T('확인…', 'Check…'), 'small', addressClick, { 'data-fk': 'move-open' })) : null]
  return h('section', { class: first ? 'card span' : 'card', 'aria-labelledby': 'addr-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'addr-h' }, T('주소', 'Address')),
      button(T('주소·포트 설정', 'Address & port settings'), 'small quiet', () => go('settings', { select: 'address' }), { 'data-fk': 'addr-settings' })),
    body)
}

function connectCard() {
  const inspect = settings()
  const until = Number.isFinite(inspect?.until) ? inspect.until : null
  const pending = Array.isArray(inspect?.items) ? inspect.items.length : 0
  const block = inspect ? connectBlock(inspect) : null
  return h('section', { class: 'card', 'aria-labelledby': 'enr-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'enr-h' }, T('새 연결', 'New connection')),
      h('span', { class: 'badge ' + (until ? 'ok' : 'muted') }, until ? T('받는 중', 'Accepting') : inspect ? T('닫힘', 'Closed') : settingsLost() ? T('미확인', 'Unknown') : T('확인 중', 'Checking'))),
    h('p', { class: 'sub' }, until ? T(`${shortTime(until)}까지 · 요청 ${num(pending)}건`, `Until ${shortTime(until)} · ${count(pending, 'request', 'requests')}`) :
      !inspect ? addressBlock() : block ? block.text : T('ChatGPT를 이 PC에 연결합니다.', 'Connects ChatGPT to this PC.')),
    h('div', { class: 'actions gap-top' }, button([icon('plus'), T('새 연결', 'New connection')], inspect && !block ? 'primary' : '', () => connect(), { 'data-fk': 'connect' })))
}

// Counts of what Ilson holds. Each opens its screen, where items are added, removed and registered.
function countsCard() {
  const tile = (fk, screen, label, value, hint) => h('button', { type: 'button', class: 'stat', 'data-fk': fk, on: { click: () => go(screen) } },
    h('span', { class: 'stat-value' }, value === null ? '—' : num(value)),
    h('span', { class: 'stat-label' }, label),
    h('span', { class: 'stat-hint' }, hint, icon('back', 14)))
  const v = k => info()?.[k] ?? null
  return h('section', { class: 'card counts', 'aria-labelledby': 'cnt-h' },
    h('h2', { id: 'cnt-h', class: 'sr' }, T('스킬과 MCP', 'Skills and MCP')),
    h('div', { class: 'stats' },
      tile('count-skills', 'skills', T('스킬', 'Skills'), v('skills'), T('보기·추가', 'View & add')),
      tile('count-mcp', 'mcp', T('MCP 서버', 'MCP servers'), v('mcp'), T('보기·추가', 'View & add'))),
    info.lost && !info() ? h('p', { class: 'why' }, T('개수를 읽지 못했습니다.', 'Could not read the counts.')) : null)
}

export function draw() {
  pill()
  render($('panel-server'), () => [
    h('div', { class: 'panel-head' }, h('h1', null, T('개요', 'Overview'))),
    h('div', { class: 'grid overview' },
      waitingCard(),
      firstRun() ? firstRunCard() : refusedCard(),
      // The first steps hold the one button for a new connection.
      statusCard(), countsCard(), addressCard(), firstRun() ? null : connectCard()),
  ])
}

// A screen that changed what is installed asks for new counts.
bus.addEventListener('counts', () => { info.read().catch(() => {}).then(() => { if (!$('panel-server').hidden) draw() }) })
