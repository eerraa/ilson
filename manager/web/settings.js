// Settings: display language, starting the server at sign-in, the global defaults every connection follows
// (skills, MCP and the agent harness), the public address and ports, MCP OAuth sign-in, and copyable command lines.
// Every change goes through its own confirmed call. Per-connection exceptions are an advanced setting on Access.
import { T, isKorean, setKorean, shortTime } from './i18n.js'
import { call } from './api.js'
import { $, h, render, button, gate, setNote, busy, copyButton, icon, noteBox, go } from './dom.js'
import { errorText, OperatorError } from './model.js'
import { openAddress } from './connection.js'
// openPort arrives with the forwarding port sheet. A namespace import keeps this screen loading on a build without it.
import * as connectionSheets from './connection.js'
import { openOAuth } from './oauth.js'
import { harnessFlow, harnessLimits, guideReach, modeReach, guideBlock, readGuide, openGuide } from './harness.js'
import { core, refreshCore, programInfo, readInfo, localTarget, addressBlock, endpointOf, more, url } from './server.js'

let logon = null, logonError = null, logonBusy = false
let harnessPending = null, harnessBusy = false
let guide = null, guideError = null
let wanted = null

export const isBusy = () => logonBusy || harnessBusy
// Another screen may ask for a section: 'address', 'startup', 'harness' (the global defaults), 'cli'.
export const want = key => { wanted = key }
// Read by the About screen, which warns about sign-in start before a move, update or removal.
export const logonState = () => logon

function parseLogon(v) {
  if (!v || typeof v !== 'object' || typeof v.registered !== 'boolean')
    throw new OperatorError(T('로그인 시작 상태 조회를 지원하는 일손 서버와 관리 앱을 함께 설치한 뒤 다시 시도하세요.',
      'Install an Ilson server and manager that both support the login startup status, then try again.'))
  return { registered: v.registered, disabled: v.disabledByWindows === true, conflict: v.conflict === true,
    warning: typeof v.warning === 'string' ? v.warning : null }
}
const LOGON_WARNINGS = {
  'Unrelated Ilson Server entry or ilson.lnk. Check the installation and home.':
    ['다른 설치의 Ilson Server 등록이나 ilson.lnk가 있습니다. 설치 경로와 데이터 폴더를 확인하세요.', 'There is an unrelated Ilson Server entry or ilson.lnk. Check the installation and the data folder.'],
  'Check Windows Settings > Apps > Startup.': ['Windows 설정 > 앱 > 시작 프로그램에서 상태를 확인하세요.', 'Check Windows Settings > Apps > Startup.'],
  'Missing launcher, Node or supervisor. Repair the installation.': ['실행기, Node 또는 감시기 파일이 없습니다. 설치를 복구하세요.', 'The launcher, Node or supervisor is missing. Repair the installation.'],
  'Stale Node path. Rerun logon on.': ['등록된 Node 경로가 오래되었습니다. 끈 뒤 다시 켜세요.', 'The registered Node path is out of date. Turn this off, then on again.'],
  'Duplicate registration. Rerun logon on.': ['중복 등록이 있습니다. 끈 뒤 다시 켜세요.', 'There is a duplicate registration. Turn this off, then on again.'],
}

export async function readLogon() {
  logonBusy = true
  draw()
  try {
    logon = parseLogon(await call('logon'))
    logonError = null
  } catch (error) {
    logon = null
    logonError = error
  }
  logonBusy = false
  draw()
  return logon
}

export async function load({ poll = false } = {}) {
  const reads = [refreshCore().finally(draw)]
  if (!poll) reads.push(readLogon(), loadGuide(), programInfo().info ? null : readInfo().then(draw))
  await Promise.all(reads)
  return ''
}

async function loadGuide() {
  try { guide = await readGuide(); guideError = null } catch (error) { guide = null; guideError = error }
  draw()
}

// ---------- actions ----------

async function guideClick() {
  if (!await openGuide()) return
  await loadGuide()
  const { status } = core()
  setNote('✓ ' + T('안내문을 저장했습니다. ', 'The guide is saved. ') + (status?.harness === false ? T('‘하네스 사용’으로 바꾸면 보냅니다.', 'It is sent once you switch to “Use the harness”.') :
    guideReach()), 'ok')
}

async function harnessClick(value) {
  const { status } = core()
  if (harnessBusy || !status || status.harness === null || status.harness === value) { draw(); return }
  harnessPending = value
  harnessBusy = true
  busy(true)
  draw()
  setNote(T('저장 중…', 'Saving…'))
  const unconfirmed = T('하네스 설정이 요청대로 저장됐는지 확인하지 못했습니다.', 'Could not confirm that the harness setting was saved as requested.')
  let failure = null
  try {
    const result = await call('setHarness', undefined, { enabled: value })
    if (result?.harnessEnabled !== value) failure = unconfirmed
  } catch (error) { failure = errorText(error, unconfirmed) }
  try { await refreshCore() } catch { /* shown as unknown */ }
  harnessPending = null
  const after = core().status
  if (!failure && after?.harness !== value) failure = unconfirmed
  if (failure) setNote(failure + ' ' + T('저장된 설정을 다시 표시합니다.', 'The saved setting is shown again.'), 'error')
  else {
    // Saved, not applied: only a live server that confirmed support is said to pick it up.
    const where = !after.live ? T('서버를 시작하면 반영됩니다.', 'Applies when the server starts.') :
      after.harnessServed === true ? modeReach() :
      T('실행 중인 서버가 지원을 확인하지 않았습니다. 일손을 업데이트하고 서버를 다시 시작하세요.', 'The running server has not confirmed support. Update Ilson and restart the server.')
    setNote('✓ ' + shortTime(Date.now()) + ' ' + (value ? T('하네스를 사용합니다. ', 'Using the harness. ') :
      T('도구만 제공합니다. ', 'Tools only. ')) + where, 'ok')
  }
  harnessBusy = false
  busy(false)
  draw()
}

async function logonClick(enabled) {
  if (logonBusy || !logon || logon.conflict || logon.registered === enabled) { draw(); return }
  logonBusy = true
  busy(true)
  draw()
  try {
    logon = parseLogon(await call('setLogon', undefined, { enabled }))
    if (logon.registered !== enabled) throw new OperatorError(T('로그인 시 서버 시작 설정의 변경을 확인하지 못했습니다.', 'Could not confirm the change to starting the server at sign-in.'))
    setNote('✓ ' + (enabled ? T('다음 Windows 로그인부터 서버를 시작합니다.', 'The server starts from the next Windows sign-in.') :
      T('로그인할 때 서버를 시작하지 않습니다. 실행 중인 서버는 그대로입니다.', 'The server no longer starts at sign-in. The running server is unchanged.')), 'ok')
  } catch (error) {
    setNote(errorText(error, T('로그인 시 서버 시작 설정을 바꾸지 못했습니다.', 'Could not change starting the server at sign-in.')), 'error')
    try { logon = parseLogon(await call('logon')) } catch (e) { logon = null; logonError = e }
  } finally {
    logonBusy = false
    busy(false)
    draw()
  }
}

async function addressClick() {
  await openAddress()
  await load({ poll: true }).catch(() => {})
}
async function portClick() {
  if (typeof connectionSheets.openPort !== 'function') return
  await connectionSheets.openPort()
  await load({ poll: true }).catch(() => {})
}

// ---------- drawing ----------

// One row: a title and a short line on the left, the control on the right. Narrow screens stack them.
const row = (id, title, hint, control, ...after) => h('div', { class: 'set-row', role: 'group', 'aria-labelledby': id + '-t' },
  h('div', { class: 'set-copy' }, h('span', { id: id + '-t', class: 'set-title' }, title), hint ? h('span', { id: id + '-d', class: 'set-hint' }, hint) : null),
  h('div', { class: 'set-control' }, control), after.length ? h('div', { class: 'set-after' }, after) : null)
const group = (key, title, ...rows) => h('section', { class: 'card set-group', id: 'set-' + key, tabindex: '-1', 'aria-labelledby': 'set-' + key + '-h' },
  h('h2', { id: 'set-' + key + '-h' }, title), rows)

function languageRow() {
  const select = h('select', { id: 'lang', 'data-fk': 'lang', 'aria-labelledby': 'lang-t' },
    h('option', { value: 'ko', lang: 'ko', selected: isKorean() }, '한국어'),
    h('option', { value: 'en', lang: 'en', selected: !isKorean() }, 'English'))
  select.addEventListener('change', () => setKorean(select.value === 'ko'))
  return row('lang', T('표시 언어', 'Display language'), T('이 탭에만 적용', 'This tab only'), select)
}

function switchInput(fk, checked, unknown, disabled, describedBy, onChange) {
  const input = h('input', { type: 'checkbox', role: 'switch', 'data-fk': fk, checked, indeterminate: unknown, 'aria-labelledby': fk + '-t', 'aria-describedby': describedBy })
  if (disabled) input.disabled = true
  input.addEventListener('change', () => onChange(input.checked))
  return h('label', { class: 'switch compact' }, input)
}

function startupRow() {
  const state = logonBusy ? T('확인 중…', 'Checking…') : !logon ? (logonError ? T('확인 실패', 'Check failed') : '') :
    logon.conflict ? T('등록 충돌', 'Conflicting entry') : logon.disabled ? T('Windows에서 꺼짐', 'Turned off in Windows') : logon.warning ? T('확인 필요', 'Needs checking') : null
  const warning = logon?.warning ? (LOGON_WARNINGS[logon.warning] ? T(...LOGON_WARNINGS[logon.warning]) : logon.warning) : null
  const attention = logon?.disabled || logon?.conflict || !!warning
  return row('logon', T('로그인하면 서버 시작', 'Start the server at sign-in'),
    state ? h('span', { class: attention || logonError ? 'warn-text' : null }, state) : T('다음 Windows 로그인부터', 'From the next Windows sign-in'),
    switchInput('logon', logon?.registered === true && !logon.conflict, !logon || logon.conflict, !logon || logon.conflict || logonBusy, 'logon-d', logonClick),
    warning ? noteBox(warning, 'warn') : null,
    !logon && logonError ? noteBox(errorText(logonError, T('로그인 시작 상태를 확인하지 못했습니다.', 'Could not read the sign-in startup state.')), 'danger') : null,
    attention || logonError ? h('div', { class: 'actions' },
      h('a', { class: 'btn small', href: 'ms-settings:startupapps' }, icon('external', 16), T('Windows 시작 앱', 'Windows startup apps')),
      button(T('다시 확인', 'Check again'), 'small quiet', () => readLogon(), { disabled: logonBusy })) : null)
}

function harnessRow() {
  const { status: s, statusFailed } = core()
  const saved = s?.harness ?? null
  const value = harnessPending ?? saved
  const why = !s ? (statusFailed ? T('서버 상태를 읽지 못했습니다. 새로고침하세요.', 'Could not read the server status. Refresh.') : T('확인 중…', 'Checking…')) :
    saved === null ? T('설치된 일손은 이 설정을 지원하지 않습니다.', 'The installed Ilson does not support this setting.') : null
  // Two modes, so two named choices rather than a switch: "off" would not say that the tools stay.
  const choice = (on, text) => h('button', { type: 'button', 'aria-pressed': String(value === on), disabled: !!why,
    // Only marked while saving: a disabled button would lose the keyboard focus (harnessClick ignores repeats).
    'aria-disabled': harnessBusy ? 'true' : null,
    'data-fk': 'harness:' + (on ? 'on' : 'off'), on: { click: () => harnessClick(on) } }, text)
  return row('harness', T('에이전트에게 보내는 안내 (하네스)', 'Guidance sent to agents (harness)'),
    harnessPending !== null ? T('저장 중…', 'Saving…') : why ?? T('켜면 내 안내문과 허용한 AGENTS.md를 보냅니다. 따로 정한 연결은 제외됩니다.',
      'When on, your guide and the AGENTS.md files you allowed are sent. Connections with their own setting are excluded.'),
    h('div', { class: 'seg', role: 'group', 'aria-labelledby': 'harness-t', 'aria-describedby': 'harness-d' },
      choice(false, T('도구만', 'Tools only')), choice(true, T('하네스 사용', 'Use the harness'))),
    s?.live && s.harnessServed === false ? noteBox(T('실행 중인 서버가 지원을 확인하지 않았습니다. 일손을 업데이트한 뒤 서버를 다시 시작하세요.',
      'The running server has not confirmed support. Update Ilson, then restart the server.'), 'warn') : null,
    h('div', { class: 'harness-view' }, h('p', { class: 'hint' }, modeReach()), harnessFlow(value, guide?.custom === true, T('지금', 'Now')), harnessLimits(), guideBlock(value, guide, guideError, guideClick)))
}

// Skills and MCP: one global set. What is on applies to every connection; only advanced exceptions differ.
function resourceRows() {
  return [
    row('res-sync', T('스킬과 MCP', 'Skills and MCP'),
      T('켜 둔 항목은 모든 연결에 자동 적용 · 바꾸면 다시 맞춤', 'What is on applies to every connection · changes sync again'),
      h('div', { class: 'actions' },
        button(T('스킬 →', 'Skills →'), 'small', () => go('skills'), { 'data-fk': 'set-skills' }),
        button(T('MCP →', 'MCP →'), 'small', () => go('mcp'), { 'data-fk': 'set-mcp' }))),
    more(T('사용 조건과 예외', 'Conditions and exceptions'), h('ul', { class: 'bullets' },
      h('li', null, T('실행은 각 연결의 승인 설정(명령·네트워크 포함)을 따릅니다. 전체 접근 연결은 켜 둔 도구를 모두 쓸 수 있습니다.',
        'Running follows each connection\'s approval setting (commands and network included). A full-access connection can use every tool that is on.')),
      h('li', null, T('MCP 도구는 그 서버가 응답할 수 있을 때만 쓸 수 있습니다.', 'An MCP tool works only while its server is reachable.')),
      h('li', null, T('특정 연결에서만 빼거나 따로 정하려면 연결별 설정(고급)을 쓰세요.', 'To leave something out on one connection or set it separately, use the per-connection settings (advanced).'),
        ' ', button(T('연결별 설정 →', 'Per-connection settings →'), 'small quiet', () => go('access'), { 'data-fk': 'set-overrides' })))),
  ]
}

function addressRows() {
  const { status, inspect } = core()
  const endpoint = endpointOf()
  const why = addressBlock()
  const port = Number.isInteger(status?.port) ? status.port : Number.isInteger(inspect?.port) ? inspect.port : null
  const portWhy = !inspect ? why : inspect.live || status?.live ? T('서버를 종료한 뒤 바꿀 수 있습니다.', 'Can be changed after the server shuts down.') :
    typeof connectionSheets.openPort !== 'function' ? T('이 관리 화면 버전은 전달 포트 변경을 지원하지 않습니다.', 'This manager version cannot change the forwarding port.') : null
  const mgr = globalThis.location?.port || null
  return [
    row('addr', T('공개 주소', 'Public address'), why ?? T('https://로 시작, /mcp 없이', 'Starts with https://, without /mcp'),
      gate(button(T('변경…', 'Change…'), endpoint ? 'small' : 'small primary', addressClick, { 'data-fk': 'address' }), why),
      endpoint ? h('span', { class: 'copyline' }, url(endpoint.replace(/\/mcp$/, '')), copyButton(endpoint.replace(/\/mcp$/, ''))) :
        h('span', { class: 'muted small' }, T('미설정', 'Not set'))),
    row('port', T('로컬 전달 포트', 'Local forwarding port'), portWhy ?? T('공개 HTTPS 주소가 이 포트로 전달되어야 합니다', 'The public HTTPS address must forward to this port'),
      gate(button(T('변경…', 'Change…'), 'small', portClick, { 'data-fk': 'port' }), portWhy),
      h('span', { class: 'copyline' }, h('span', { class: 'mono' }, localTarget(port)), copyButton(localTarget(port)))),
    mgr ? row('mgr', T('관리 화면 포트', 'Manager port'), T('이 페이지의 포트 · MCP 포트와 별개', 'This page\'s port · separate from the MCP port'),
      h('span', { class: 'mono' }, mgr)) : null,
  ]
}

function oauthRow() {
  return row('oauth', T('MCP OAuth 로그인', 'MCP OAuth sign-in'), T('OAuth를 쓰는 HTTP MCP 서버만 · 동의는 기본 브라우저에서', 'Only for HTTP MCP servers that use OAuth · consent opens in the default browser'),
    button(T('로그인…', 'Sign in…'), 'small', () => openOAuth(), { 'data-fk': 'oauth' }))
}

// PowerShell runs a program in the current folder only with .\ in front: this picks the bundled runtime.
const COMMANDS = () => [
  ['skills installed', T('설치한 스킬', 'Installed skills')],
  ['mcp list', T('MCP 서버 목록', 'MCP server list')],
  ['--help', T('전체 도움말', 'Full help')],
]
function cliRows() {
  const { info } = programInfo()
  const dir = info?.programDir ?? null
  const cd = dir ? `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'` : null
  const line = (label, command) => h('li', null, h('span', { class: 'cli-label' }, label),
    h('span', { class: 'copyline' }, h('span', { class: 'mono' }, command), copyButton(command)))
  const guide = dir ? dir.replace(/[\\/]+$/, '') + (isKorean() ? '\\docs\\agent-setup.ko.md' : '\\docs\\agent-setup.md') : null
  return [
    h('p', { class: 'small' }, T('일손 폴더의 PowerShell에서 실행합니다. 결과는 JSON입니다.', 'Run in PowerShell in the Ilson folder. Output is JSON.')),
    h('ul', { class: 'cli-list' },
      cd ? line(T('일손 폴더로 이동', 'Go to the Ilson folder'), cd) : null,
      COMMANDS().map(([args, label]) => line(label, '.\\node.exe src\\setup.ts ' + args))),
    guide ? row('guide', T('에이전트 설정 안내', 'Agent setup guide'), T('에이전트에서 일손을 쓰는 방법', 'How to use Ilson from an agent'),
      copyButton(guide, T('경로 복사', 'Copy path')), h('span', { class: 'mono small' }, guide)) : null,
  ]
}

export function draw() {
  render($('panel-settings'),
    h('div', { class: 'panel-head' }, h('h1', null, T('설정', 'Settings'))),
    h('div', { class: 'stack settings-page' },
      group('general', T('일반', 'General'), languageRow(), startupRow()),
      group('address', T('주소와 포트', 'Address and ports'), addressRows(), oauthRow()),
      group('harness', T('모든 연결의 기본값', 'Defaults for every connection'), resourceRows(), harnessRow()),
      group('cli', T('명령줄', 'Command line'), cliRows())))
  if (wanted) {
    const target = $('set-' + (wanted === 'startup' ? 'general' : wanted))
    wanted = null
    if (target) { target.scrollIntoView({ block: 'start' }); target.focus({ preventScroll: true }) }
  }
}
