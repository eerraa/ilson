// Overview: server status, start and shutdown, request blocking, recovery, the MCP address, new connections,
// counts of skills and MCP servers, first-run steps and the ChatGPT setup help. Settings live in settings.js, program facts in about.js.
// The status, the connection check and the program facts read here are shared with those screens.
import { T, num, count, stamp, shortTime } from './i18n.js'
import { call, issuerRecovery } from './api.js'
import { $, h, render, button, gate, setNote, busy, confirmBox, copyButton, icon, noteBox, go, bus, sheet, spacer } from './dom.js'
import { errorText, expectOk, OperatorError, isUninitialized, configFix, waitingText } from './model.js'
import { openAddress, openEnrollment, enrollNeeds, addressFixed } from './connection.js'

let status = null, statusFailed = false
// The host recovers only a run it observed itself, and it observes one only when a status read finds it live.
let seenLive = false
let inspect = null, inspectError = null
let acting = false
let recoverResult = null
// Per connection with something waiting: { key, label, approvals, instructions }. null until read.
let waiting = null
// Program facts from the host: version, folders and counts. null while unread; failed when the host did not answer.
let info = null, infoFailed = false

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
    'The settings file, the public address or the port has an error. ') + configFix()
  return T('서버 설정을 확인한 뒤 다시 시도하세요.', 'Check the server settings and try again.')
}
// The top bar pill shows the last status read.
export function pill(s, failed) {
  const el = $('server-pill')
  const [tone, text] = !s ? ['unknown', failed ? T('상태 미확인', 'Status unknown') : T('확인 중', 'Checking')] :
    !s.live ? ['off', T('서버 꺼짐', 'Server off')] : s.paused ? ['paused', T('요청 차단 중', 'Requests blocked')] :
    ['on', T('서버 실행 중', 'Server running')]
  el.replaceChildren(h('span', { class: 'dot ' + tone }), text)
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

// What the other screens may read. They never change it themselves; they call refreshCore or readInfo.
export const core = () => ({ status, statusFailed, inspect, inspectError })
export const programInfo = () => ({ info, failed: infoFailed })

// Requests and project instructions that wait for the owner, per connection. null while unread, so nothing is called zero.
export async function readWaiting() {
  let next = null
  try {
    const v = await call('connection', 'inspect', { action: 'waiting' })
    if (v?.status === 'ok' && Array.isArray(v.items)) next = v.items.filter(x => typeof x?.key === 'string')
      .map(x => ({ key: x.key, label: text(x.label) ?? '—', approvals: counted(x.approvals) ?? 0, instructions: counted(x.instructions) ?? 0 }))
  } catch { /* The status or list read of the same refresh reports what is wrong. */ }
  const changed = JSON.stringify(next) !== JSON.stringify(waiting)
  waiting = next
  if (changed) bus.dispatchEvent(new CustomEvent('waiting'))
}
export const waitingOf = key => waiting?.find(x => x.key === key) ?? null
export const waitingTotal = () => ({ approvals: (waiting ?? []).reduce((n, x) => n + x.approvals, 0),
  instructions: (waiting ?? []).reduce((n, x) => n + x.instructions, 0) })

const readInspect = async () => expectOk('connection', await call('connection', 'inspect', { action: 'inspect' }))
export async function refreshCore() {
  const [s, i] = await Promise.allSettled([call('status'), readInspect(), readWaiting()])
  try {
    if (s.status === 'rejected') throw s.reason
    status = parseStatus(s.value)
    statusFailed = false
    if (status.live) seenLive = true
  } catch (error) {
    status = null
    statusFailed = true
    pill(status, statusFailed)
    throw error
  }
  pill(status, statusFailed)
  try {
    if (i.status === 'rejected') throw i.reason
    inspect = i.value
    inspectError = null
  } catch (error) {
    inspect = null
    inspectError = error
    // A status read sets up a new home, so a check that ran beside it may have found none yet: ask once more.
    if (isUninitialized(error)) {
      try {
        inspect = await readInspect()
        inspectError = null
      } catch (again) { inspectError = again }
    }
  }
}

const text = v => typeof v === 'string' && v.trim() ? v.trim() : null
const counted = v => Number.isInteger(v) && v >= 0 ? v : null
export function parseInfo(v) {
  if (!v || typeof v !== 'object' || v.status !== 'ok') throw new OperatorError(T('프로그램 정보를 읽지 못했습니다.', 'Could not read the program information.'), 'protocol')
  return { version: text(v.version), programDir: text(v.programDir), dataDir: text(v.dataDir), skillsDir: text(v.skillsDir),
    mcpFile: text(v.mcpFile), skills: counted(v.skills), mcp: counted(v.mcp) }
}
// Every screen that shows a count or a folder reads it here. Failures keep the screen usable and show dashes.
export async function readInfo() {
  try {
    info = parseInfo(await call('local', 'info', {}))
    infoFailed = false
  } catch {
    infoFailed = true
  }
  bus.dispatchEvent(new CustomEvent('info'))
  return info
}

// The shell calls this on entry, on refresh (F5) and every 20 seconds while the page is in front.
export async function load({ poll = false } = {}) {
  await refreshCore().finally(draw)
  if (!poll) readInfo().then(draw)
  return status && !status.live && status.paused ?
    T('요청 차단이 유지됩니다. 서버를 켠 뒤 ‘요청 다시 받기’를 눌러야 새 호출을 받습니다.',
      'Requests stay blocked. After starting the server, press “Accept requests again” to take new calls.') : ''
}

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
    const reached = status && (action === 'up' ? status.live : action === 'shutdown' ? !status.live :
      action === 'stop' ? status.paused : !status.paused)
    if (!reached && !warning) warning = T('요청한 서버 상태가 확인되지 않았습니다. 새로고침하세요.', 'The requested server state was not confirmed. Refresh.') +
      (resultText(result) ? ' (' + resultText(result) + ')' : '')
    if (warning) setNote(warning, 'error')
    else setNote('✓ ' + shortTime(Date.now()) + ' ' + T(...done[action]), 'ok')
  } catch (error) {
    const fallback = action === 'recover' ? T('복구하지 못했습니다. 이 관리 화면을 연 뒤 확인한 실행이 없으면 복구할 수 없습니다. 서버 시작을 쓰세요.',
      'Could not recover. Without a run seen since this page opened there is nothing to recover. Use Start server instead.') :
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
  if (!status?.live || acting) return
  const ok = await confirmBox({ title: T('서버 종료', 'Shut down server'), danger: true, verb: T('서버 종료', 'Shut down server'),
    body: T(`대상: 이 PC의 일손 서버 · 작업 프로세스 ${num(status.workers)}개\n모든 연결의 실행 중 작업이 중단되고 서버를 다시 시작할 때까지 호출을 받지 않습니다. 작업자 권한과 연결은 그대로입니다. 관리 화면은 계속 열려 있습니다.`,
      `Target: the Ilson server on this PC · ${num(status.workers)} worker process${status.workers === 1 ? '' : 'es'}\nRunning tasks on every connection stop, and no calls are taken until the server starts again. Agent grants and connections stay as they are. This page stays open.`) })
  if (ok) await operate('shutdown')
}
async function pauseClick() {
  if (!status?.live || acting) return
  if (status.paused) return operate('resume')
  const ok = await confirmBox({ title: T('요청 차단', 'Block requests'), danger: true, verb: T('요청 차단', 'Block requests'),
    body: T(`대상: 모든 연결 · 작업 프로세스 ${num(status.workers)}개\n모든 연결의 실행 중 작업이 중단되고 새 호출이 거부됩니다. 서버는 계속 실행되며 서버를 다시 시작해도 차단은 유지됩니다. 권한은 그대로입니다.`,
      `Target: every connection · ${num(status.workers)} worker process${status.workers === 1 ? '' : 'es'}\nRunning tasks on every connection stop and new calls are refused. The server keeps running, and the block stays even if the server restarts. Grants stay as they are.`) })
  if (ok) await operate('stop')
}

async function enrollmentClick() {
  const result = await openEnrollment()
  if (result?.approved) go('access', { select: result.approved })
  else await load({ poll: true }).catch(() => {})
}
async function addressClick() {
  await openAddress()
  await load({ poll: true }).catch(() => {})
}

// How to add Ilson to ChatGPT. Help only: it changes nothing, opens no other site and starts no enrollment.
// The address is the public one from the last check, never the local manager. Polling skips while a sheet is open.
function chatgptClick() {
  const s = sheet({ title: T('ChatGPT에 일손 추가하기', 'Add Ilson to ChatGPT') })
  // ChatGPT's own labels, as its English screens show them.
  const ui = label => h('strong', null, label)
  const step = (...parts) => h('li', null, ...parts)
  function fill() {
    const endpoint = endpointOf()
    s.show([
      h('p', { class: 'sub' }, T('ChatGPT 웹에서 일손을 사용자 지정 MCP 서버로 추가합니다. 계정이나 워크스페이스에 따라 이 메뉴가 없거나 관리자가 막아 둘 수 있습니다.',
        'Add Ilson to ChatGPT on the web as a custom MCP server. Depending on the account or workspace, the menu may be missing or blocked by an admin.')),
      h('section', { class: 'sheet-section' },
        h('h3', null, T('Server URL · 공개 MCP 주소', 'Server URL · public MCP address')),
        endpoint ? h('span', { class: 'copyline' }, url(endpoint), copyButton(endpoint)) :
          noteBox(T('공개 주소가 아직 없습니다. 개요의 처음 설정이나 ‘주소·포트 설정’에서 먼저 저장하세요.',
            'There is no public address yet. Save it first in First-time setup or “Address & port settings”.'), 'warn')),
      h('ol', { class: 'bullets' },
        step(T('ChatGPT에서 ', 'In ChatGPT, open '), ui('Plugins'), ' → ', ui('+'), ' → ', ui('Add custom MCP server'), T('를 엽니다.', '.')),
        step(T('이름은 ', 'Name it '), ui('ilson'), T(', Server URL에는 위 공개 주소를 넣습니다. 이 관리 화면이나 127.0.0.1 주소가 아닙니다.',
          ' and put the public address above in Server URL, not this manager or a 127.0.0.1 address.')),
        step(T('인증은 ', 'Choose '), ui('OAuth'), T('를 고릅니다. 동적 클라이언트 등록(DCR)을 쓰므로 Client ID와 Secret은 비워 둡니다.',
          ' for authentication. Ilson uses dynamic client registration (DCR), so leave Client ID and Secret empty.')),
        step(T('만들기 전에 일손에서 개요 → ', 'Before creating it, open Overview → '), ui(T('새 연결 받기…', 'Accept a connection…')), ' → ',
          ui(T('5분간 받기…', 'Accept for 5 minutes…')), T('를 누릅니다.', ' in Ilson.')),
        step(T('ChatGPT의 위험 안내를 읽고 ', 'Read ChatGPT\'s risk warning, then click '), ui('Create as a plugin'), T('을 누릅니다.', '.')),
        step(T('로그인 화면의 코드를 이 PC의 ‘새 연결 받기’ 창에만 입력하고 ', 'Enter the sign-in code only in “Accept a connection” on this PC and choose an '),
          ui(T('에이전트 정책', 'Agent policy')), T('을 고릅니다. 기본은 ‘전체 접근’(모든 로컬 드라이브, Windows 사용자 권한의 모든 명령, 관리자 권한 상승 없음, 추가 질문 없음)이며 ‘작업 폴더’, ‘읽기 전용’도 있습니다. ‘수동’은 고급 사용자용입니다.',
            '. The default is Full access (every local drive, any command as your Windows user, no elevation, no further prompts); Workspace and Read only are also offered, and Manual is for advanced use.')),
        step(T('폴더는 넣지 않아도 됩니다. 비워 두면 승인할 때 새 작업 폴더가 자동으로 만들어집니다. 원하는 폴더가 있으면 ', 'Folders are optional. Left empty, a new work folder is created on approval. To use your own, open '),
          ui(T('기본 작업 폴더 변경 (선택)', 'Change the default work folder (optional)')), T('을 펼쳐 넣습니다.', ' and add it.')),
        step(T('‘승인 검토’에서 리디렉션 대상이 chatgpt.com인지, 기본 작업 폴더 경로와 드라이브가 맞는지 확인하고 승인합니다. 정책과 에이전트 ID가 자동으로 함께 만들어지므로 따로 권한을 부여하지 않아도 됩니다.',
          'In “Review approval”, check that the redirect host is chatgpt.com and the default work folder path and drives are right, then approve. The policy and its agent ID are created automatically, so no separate grant is needed.')),
        step(T('나중에 바꾸려면 ', 'To change it later, open '), ui(T('연결과 권한', 'Connections and access')), ' → ', ui(T('에이전트 정책', 'Agent policy')),
          T('을 엽니다.', '.')),
        step(T('만들어진 플러그인을 설치하고 새 채팅에서 ', 'Install the new plugin and call '), ui('@ilson'), T('으로 부릅니다.', ' in a new chat.'))),
      noteBox(T('스킬·MCP·하네스는 이 PC의 전체 설정과 자동으로 동기화되므로 따로 등록할 필요가 없습니다. 한 연결만 다르게 하려면 ‘연결과 권한 → 스킬 · MCP · 하네스 → 연결별 설정…’을 쓰세요.',
        'Skills, MCP and the harness sync with this PC\'s global settings automatically, so nothing needs registering. To change one connection only, use “Connections and access → Skills · MCP · Harness → Per-connection settings…”.')),
      more(T('고급 · 수동 권한', 'Advanced · manual grants'),
        h('p', null, T('‘수동’은 동기화하지 않습니다. 스킬이나 MCP 서버를 쓰려면 승인할 때 ‘지정 프로그램만’을 선택하고, ‘연결과 권한 → 고급 → 카탈로그’에서 항목을 고정한 뒤 작업자에게 권한을 부여하세요.',
          'Manual is not synced. To use skills or MCP servers, choose “Named programs only” during approval, pin the items under “Connections and access → Advanced → Catalogs”, then grant access to the agent.')),
        h('p', null, T('‘수동’도 폴더 없이 승인할 수 있습니다. 그때는 파일 범위와 작업자가 없는 연결이 되며, 나중에 ‘폴더·권한 편집…’에서 폴더를 추가합니다.',
          'Manual can be approved without folders too. The connection then has no file scope and no agent; add folders later with “Edit folders and access…”.'))),
      more(T('이전 ChatGPT 화면', 'Older ChatGPT layout'),
        h('p', null, T('Plugins 메뉴가 없으면 ', 'Without a Plugins menu, use '), ui('Settings'), ' → ', ui('Apps'), ' → ', ui('Create'),
          T('에서 같은 값으로 만듭니다.', ' with the same values.'))),
    ], [
      button(T('연결과 권한', 'Connections and access'), 'quiet', () => { s.close(); go('access') }, { 'data-fk': 'chatgpt-access' }),
      spacer(),
      button(T('새 연결 받기…', 'Accept a connection…'), '', () => { s.close(); enrollmentClick() }, { 'data-fk': 'chatgpt-enroll' }),
      button(T('닫기', 'Close'), 'primary', () => s.close(), { 'data-fk': 'chatgpt-close' }),
    ])
  }
  // F5 redraws from the last check; the sheet stays open.
  s.onRefresh = fill
  fill()
  return s.closed
}

// ---------- drawing ----------

// Secondary explanations stay one click away.
export const more = (label, ...body) => h('details', { class: 'more fold' }, h('summary', null, label), h('div', { class: 'fold-body' }, body))
// A URL that breaks only after a slash or a dot, never inside a word like "mcp".
export const url = text => h('span', { class: 'mono url' }, text.split(/(?<=[/.])/).flatMap((part, i) => i ? [h('wbr'), part] : [part]))

// Why the public address cannot be changed now, or null. Shared with the Settings screen.
export function addressBlock() {
  if (inspectError) return T('설정을 읽지 못했습니다. 새로고침하세요.', 'The settings could not be read. Refresh.')
  if (!inspect) return T('확인 중입니다.', 'Still checking.')
  if (inspect.invalid === true) return T('설정 오류를 먼저 고치세요. ', 'Fix the settings error first. ') + configFix()
  if (inspect.pinned && inspect.configured) return addressFixed()
  if (inspect.live) return T('주소는 서버를 종료한 뒤에만 바꿀 수 있습니다.', 'The address can be changed only after the server shuts down.')
  if (Number.isFinite(inspect.until)) return T('신규 연결 받기를 중지한 뒤 바꿀 수 있습니다.', 'It can be changed after you stop accepting new connections.')
  return null
}
export const endpointOf = () => typeof inspect?.endpoint === 'string' ? inspect.endpoint : null

// Shown while this home has no public address: each step is the button that does it, in order.
function firstRunCard() {
  const s = status
  const hasAddress = !!endpointOf()
  const step = (done, title, hint, action) => h('li', { class: done ? 'done' : null },
    h('span', { class: 'step-copy' }, h('strong', null, title), h('span', { class: 'step-text' }, hint)),
    action ? h('div', { class: 'actions' }, action) : null)
  return h('section', { class: 'card span first-run', 'aria-labelledby': 'first-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'first-h' }, T('처음 설정', 'First-time setup'))),
    h('ol', { class: 'step-rows' },
      step(hasAddress, T('공개 주소 저장', 'Save the public address'),
        T(`https:// 주소를 이 PC의 ${localTarget(s?.port)}로 전달`, `An https:// address forwarded to ${localTarget(s?.port)}`),
        gate(button(T('공개 주소…', 'Public address…'), 'primary small', addressClick, { 'data-fk': 'first-address' }), addressBlock())),
      step(!!s?.live, T('서버 시작', 'Start the server'), T('주소를 저장한 뒤', 'After the address is saved'),
        hasAddress && s && !s.live ? button(T('서버 시작', 'Start server'), 'primary small', () => operate('up'), { 'data-fk': 'first-start', disabled: acting }) : null),
      step(false, T('새 연결 승인', 'Approve a connection'), T('클라이언트 로그인 화면의 코드로 · 기본 에이전트 정책은 전체 접근 · 작업 폴더는 자동으로 만들 수 있음',
        'With the code on the client\'s sign-in page · the default agent policy is Full access · the work folder can be created automatically'), null),
      step(false, T('에이전트 정책 확인', 'Check the agent policy'), T('‘연결과 권한’에서 언제든 바꿀 수 있음', 'Change it any time in “Connections and access”'),
        button(T('연결과 권한', 'Connections and access'), 'small quiet', () => go('access'), { 'data-fk': 'first-access' }))))
}

function statusCard() {
  const s = status
  const [tone, label] = !s ? ['unknown', statusFailed ? T('상태 미확인', 'Status unknown') : T('상태 확인 중', 'Checking status')] :
    !s.live ? ['off', T('서버 꺼짐', 'Server off')] : s.paused ? ['paused', T('요청 차단 중', 'Requests blocked')] : ['on', T('서버 실행 중', 'Server running')]
  const toggle = s?.live ? button([icon('power'), T('서버 종료…', 'Shut down…')], 'danger', shutdownClick, { 'data-fk': 'switch' }) :
    gate(button([icon('play'), T('서버 시작', 'Start server')], 'primary', () => operate('up'), { 'data-fk': 'switch' }),
      !s ? T('서버 상태를 확인하지 못했습니다. 새로고침하세요.', 'The server status could not be read. Refresh.') :
      s.setup !== 'ready' ? T('공개 주소 설정을 먼저 마치세요.', 'Finish the public address setup first.') : null)
  const pause = !s?.live ? null : s.paused ? button(T('요청 다시 받기', 'Accept requests again'), 'primary', pauseClick, { 'data-fk': 'pause' }) :
    button([icon('pause'), T('요청 차단…', 'Block requests…')], 'quiet', pauseClick, { 'data-fk': 'pause' })
  // Recovery restarts only a run seen since this page opened, so it shows only while that applies.
  const recover = s && !s.live && seenLive ? button(T('이전 실행 복구', 'Recover earlier run'), 'quiet', () => operate('recover'), { 'data-fk': 'recover' }) : null
  if (acting) for (const el of [toggle, pause, recover]) if (el) el.disabled = true
  return h('section', { class: 'card status-card tone-' + tone, 'aria-labelledby': 'srv-h' },
    h('h2', { id: 'srv-h', class: 'sr' }, T('서버', 'Server')),
    h('div', { class: 'hero' }, h('span', { class: 'dot hero-light ' + tone }), h('span', { class: 'hero-state' }, label)),
    s?.live ? h('p', { class: 'hero-meta' },
      T(`작업 프로세스 ${num(s.workers)}개`, count(s.workers, 'worker process', 'worker processes')),
      s.started ? h('span', null, ' · ', T(`${stamp(s.started)} 시작`, `started ${stamp(s.started)}`)) : null) : null,
    s && !s.live && s.setup !== 'ready' && s.setup !== 'missing' ? noteBox(guidance(s), 'warn gap-top') : null,
    s && !s.live && s.paused ? noteBox(T('요청 차단이 유지됩니다. 서버를 켠 뒤 ‘요청 다시 받기’를 누르세요.',
      'Requests stay blocked. After starting the server, press “Accept requests again”.'), 'warn gap-top') : null,
    h('div', { class: 'actions gap-top' }, toggle, recover, h('span', { class: 'push' }), pause),
    recoverResult ? h('p', { class: 'small gap-top-sm' }, shortTime(recoverResult.at) + '  ·  ' + recoverResult.text) : null,
    toggle && s?.live ? h('ul', { class: 'bullets small gap-top-sm' },
      h('li', null, h('strong', null, T('종료', 'Shut down')), T(': 모든 연결의 실행 중 작업이 멈춥니다. 권한과 연결은 남습니다.', ': running tasks on every connection stop. Grants and connections stay.')),
      h('li', null, h('strong', null, T('요청 차단', 'Block requests')), T(': 서버는 켜 둔 채 새 호출을 거부합니다. 다시 시작해도 유지됩니다.', ': the server stays on and refuses new calls, even after a restart.'))) : null,
    recover ? h('p', { class: 'small gap-top-sm' }, T('이전 실행 복구는 이 화면에서 본 실행이 사라졌을 때 그 실행을 다시 시작합니다.', 'Recovering starts the run seen on this page again after it disappeared.')) : null)
}

// What waits for the owner, first on the screen: a request is gone after five minutes. Nothing waiting, no card.
function waitingCard() {
  const lines = ['approvals', 'instructions'].map(kind => {
    const from = (waiting ?? []).filter(x => x[kind])
    if (!from.length) return null
    return h('li', { 'data-fk': 'waiting-' + kind }, h('span', { class: 'step-copy' },
      h('strong', null, waitingText(kind, waitingTotal()[kind])),
      h('span', { class: 'step-text' }, from.map(x => x.label).join(', '), ' · ',
        kind === 'approvals' ? T('요청은 5분 뒤 사라집니다. 허용한 뒤 에이전트가 다시 시도해야 합니다.', 'A request is gone after 5 minutes. After you allow one, the agent has to try again.') :
          T('AGENTS.md를 읽어 보고 에이전트에게 보낼지 정하세요.', 'Read the AGENTS.md and decide whether the agent receives it.'))),
    h('div', { class: 'actions' }, button(T('연결 열기', 'Open the connection'), 'small' + (kind === 'approvals' ? ' primary' : ''), () => go('access', { select: from[0].key }), { 'data-fk': 'waiting-open-' + kind })))
  }).filter(Boolean)
  return lines.length ? h('section', { class: 'card span', 'aria-labelledby': 'wait-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'wait-h' }, T('확인을 기다리는 일', 'Waiting for you'))),
    h('ul', { class: 'waiting-list' }, lines)) : null
}

function addressCard() {
  const endpoint = endpointOf()
  const port = Number.isInteger(status?.port) ? status.port : Number.isInteger(inspect?.port) ? inspect.port : null
  const body = inspectError ? noteBox(errorText(inspectError), 'danger') :
    !inspect ? h('p', { class: 'muted' }, T('확인 중…', 'Checking…')) :
    [inspect.invalid === true ? noteBox(T('설정 오류가 있습니다. ', 'The settings have an error. ') + configFix(), 'danger') : null,
      endpoint ? h('div', { class: 'addr-primary' },
        h('span', { class: 'addr-label' }, T('MCP 주소 · 클라이언트에 등록', 'MCP address · add this to the client')),
        h('span', { class: 'addr-row' }, url(endpoint), copyButton(endpoint))) :
        h('div', { class: 'addr-primary empty-addr' },
          h('span', { class: 'addr-label' }, T('MCP 주소', 'MCP address')),
          h('strong', null, inspect.pinned ? T('고정 주소와 다름', 'Does not match the fixed address') : T('공개 주소 미설정', 'No public address yet'))),
      h('p', { class: 'small gap-top-sm' }, T('전달 대상 ', 'Forwarded to '), h('span', { class: 'mono' }, localTarget(port)))]
  return h('section', { class: 'card', 'aria-labelledby': 'addr-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'addr-h' }, T('주소', 'Address')),
      button(T('주소·포트 설정', 'Address & port settings'), 'small quiet', () => go('settings', { select: 'address' }), { 'data-fk': 'addr-settings' })),
    body,
    // Help stays reachable while the address is unread or missing; the sheet says what is still needed.
    h('p', { class: 'gap-top-sm' }, h('button', { type: 'button', class: 'link', 'data-fk': 'chatgpt-help', on: { click: chatgptClick } },
      T('ChatGPT에 일손 추가하기', 'Add Ilson to ChatGPT'))))
}

function enrollCard() {
  const until = Number.isFinite(inspect?.until) ? inspect.until : null
  const pending = Array.isArray(inspect?.items) ? inspect.items.length : 0
  const ready = inspect?.ready === true
  return h('section', { class: 'card', 'aria-labelledby': 'enr-h' },
    h('div', { class: 'card-head' }, h('h2', { id: 'enr-h' }, T('새 연결', 'New connection')),
      h('span', { class: 'badge ' + (until ? 'ok' : 'muted') }, until ? T('받는 중', 'Accepting') : T('닫힘', 'Closed'))),
    h('p', { class: 'sub' }, until ? T(`${shortTime(until)}까지 · 대기 ${num(pending)}건 · 클라이언트에서 로그인한 뒤 코드로 승인`,
      `Until ${shortTime(until)} · ${num(pending)} pending · sign in from the client, then approve with the code`) :
      ready ? T('5분 동안 열리고, 1건을 승인하면 닫힙니다.', 'Opens for 5 minutes and closes after one approval.') :
      inspect ? enrollNeeds(inspect) : T('확인 중…', 'Checking…')),
    h('div', { class: 'actions gap-top' }, button(T('새 연결 받기…', 'Accept a connection…'), until || ready ? 'primary' : '', enrollmentClick, { 'data-fk': 'enroll' })))
}

// Counts of what Ilson holds. Each opens its screen, where items are added, removed and registered.
function countsCard() {
  const tile = (fk, screen, label, value, hint) => h('button', { type: 'button', class: 'stat', 'data-fk': fk, on: { click: () => go(screen) } },
    h('span', { class: 'stat-value' }, value === null ? '—' : num(value)),
    h('span', { class: 'stat-label' }, label),
    h('span', { class: 'stat-hint' }, hint, icon('back', 14)))
  const v = k => info ? info[k] : null
  return h('section', { class: 'card counts', 'aria-labelledby': 'cnt-h' },
    h('h2', { id: 'cnt-h', class: 'sr' }, T('스킬과 MCP', 'Skills and MCP')),
    h('div', { class: 'stats' },
      tile('count-skills', 'skills', T('스킬', 'Skills'), v('skills'), T('보기·추가', 'View & add')),
      tile('count-mcp', 'mcp', T('MCP 서버', 'MCP servers'), v('mcp'), T('보기·추가', 'View & add'))),
    infoFailed && !info ? h('p', { class: 'why' }, T('개수를 읽지 못했습니다.', 'Could not read the counts.')) : null)
}

export function draw() {
  pill(status, statusFailed)
  render($('panel-server'),
    h('div', { class: 'panel-head' }, h('h1', null, T('개요', 'Overview'))),
    h('div', { class: 'grid overview' },
      waitingCard(),
      status?.setup === 'missing' ? firstRunCard() : null,
      statusCard(), countsCard(), addressCard(), enrollCard()))
}

// A screen that changed what is installed asks for new counts.
bus.addEventListener('counts', () => { readInfo().then(() => { if (!$('panel-server').hidden) draw() }) })
