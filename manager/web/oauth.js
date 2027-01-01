// Browser sign-in for MCP servers that use OAuth, kept separate from connections and grants.
// The host does the work: 'login' opens the consent page in the default browser of this PC, 'status'
// reports how it is going, 'cancel' stops a pending sign-in and 'logout' removes the saved sign-in.
// Every reply is { saved, state } only, and for a failed sign-in what stood in its way: no token, link or
// password reaches this page. Nothing here is stored, and nothing is called until the operator enters an
// address and an alias and presses a button.
import { T } from './i18n.js'
import { call, WALLS } from './api.js'
import { h, sheet, button, spacer, field, facts, noteBox, confirmBox, copyButton } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { attempt, unsettled } from './sheet-steps.js'

const STATES = new Set(['idle', 'pending', 'succeeded', 'failed', 'cancelled', 'busy'])
const ALIAS = /^[a-z][a-z0-9_-]{0,39}$/
const POLL = 2000

// Same rule as the catalog wizard: HTTPS, or HTTP on this PC; no user, password, query or fragment.
export function oauthPair(address, alias) {
  const raw = String(address ?? '').trim(), account = String(alias ?? '').trim()
  let u = null
  try { u = new URL(raw) } catch { /* reported below */ }
  if (!u || u.username || u.password || /[?#\\\x00-\x1f\x7f]/.test(raw) ||
      !(u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname))))
    throw new OperatorError(T('MCP 주소를 확인하세요. https:// 주소 또는 이 PC의 http://127.0.0.1 주소만 쓸 수 있고, 사용자 정보와 쿼리는 넣을 수 없습니다.',
      'Check the MCP URL. Only https:// or http://127.0.0.1 on this PC can be used, without user details or a query.'))
  if (!ALIAS.test(account))
    throw new OperatorError(T('계정 별칭은 영문 소문자로 시작하고 소문자·숫자·하이픈·밑줄만 40자까지 쓸 수 있습니다.',
      'An account alias starts with a lowercase letter and uses only lowercase letters, digits, hyphens and underscores, up to 40 characters.'))
  return { url: u.href, account }
}

function parse(value) {
  if (!value || typeof value !== 'object' || typeof value.saved !== 'boolean' || !STATES.has(value.state))
    throw new OperatorError(T('로그인 상태 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.', 'The sign-in state format is not recognized. Check the Ilson version.'), 'protocol')
  return { saved: value.saved, state: value.state, wall: WALLS[value.wall] }
}
const ask = async (step, pair) => parse(await call('oauth', step, { url: pair.url, account: pair.account }))

const savedText = saved => saved ? T('저장됨', 'Saved') : T('없음', 'None')
const stateText = state => ({
  idle: T('진행 중인 로그인 없음', 'No sign-in in progress'),
  pending: T('브라우저에서 로그인 대기 중', 'Waiting for sign-in in the browser'),
  succeeded: T('로그인 완료', 'Signed in'),
  failed: T('로그인 실패', 'Sign-in failed'),
  cancelled: T('로그인 취소됨', 'Sign-in cancelled'),
  busy: T('다른 주소·별칭의 로그인이 진행 중', 'Another sign-in is in progress'),
})[state]

function cliBlock(pair) {
  const quote = value => "'" + value.replaceAll("'", "''") + "'"
  const u = quote(pair?.url ?? '<url>'), a = quote(pair?.account ?? '<alias>')
  const login = `.\\node.exe src/worker/mcp-oauth.ts login ${u} ${a}`, logout = `.\\node.exe src/worker/mcp-oauth.ts logout ${u} ${a}`
  return h('details', { class: 'more' }, h('summary', null, T('같은 작업을 CLI로 하기', 'Do the same from the CLI')),
    h('p', { class: 'hint' }, T('일손 설치 폴더의 PowerShell에서 실행합니다. CLI 로그인은 이 PC에서 열 링크를 출력합니다. 그 링크를 다른 사람과 공유하지 마세요.',
      'Run in PowerShell in the Ilson install folder. The CLI sign-in prints a link to open on this PC. Do not share that link.')),
    h('div', { class: 'copyline gap-top-sm' }, h('span', { class: 'mono' }, login), copyButton(login)),
    h('div', { class: 'copyline gap-top-sm' }, h('span', { class: 'mono' }, logout), copyButton(logout)))
}

const removalText = () => T('로그아웃은 이 PC의 일손에 저장된 로그인 정보만 지웁니다. 서비스 쪽의 승인은 철회하지 않습니다. 완전히 끊으려면 해당 서비스의 계정 설정에서 연결된 앱 승인을 직접 취소하세요. 이 로그인을 쓰는 서버는 다시 로그인할 때까지 연결에 실패합니다.',
  'Signing out deletes only the sign-in saved by Ilson on this PC. It does not revoke the approval at the service. To cut it off fully, remove the app approval yourself in that service\'s account settings. Servers that use this sign-in fail to connect until you sign in again.')

// url, account: starting values (from the catalog wizard). locked: the pair cannot be edited here,
// so the sign-in matches exactly what the wizard will connect with.
// Resolves to the last confirmed { url, account, saved, state }, or null.
export function openOAuth({ url = '', account = '', locked = false } = {}) {
  const input = props => h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', readOnly: locked, ...props })
  const address = input({ inputmode: 'url', placeholder: 'https://example.org/mcp', 'data-fk': 'oauth-url' })
  const alias = input({ maxlength: '40', placeholder: 'docs', 'data-fk': 'oauth-account' })
  address.value = url
  alias.value = account

  let pair = null, known = null, last = null // whose state is on show, that state, and the last one of all
  let timer = 0
  const s = sheet({ title: T('MCP OAuth 로그인', 'MCP OAuth sign-in'), guard: leave })
  s.onRefresh = check
  const waiting = () => known?.state === 'pending'

  // Read the inputs fresh for every action: the pair shown in a confirmation is the pair sent.
  function read() {
    try { return oauthPair(address.value, alias.value) } catch (error) { s.say(errorText(error), 'error'); return null }
  }
  // What the host said last is on show from here on. It answers a press in doubt as well.
  function take(p, state) {
    pair = p
    known = state
    last = { ...p, ...state }
    s.unsure = null
  }
  // Editing the address or alias makes the state shown for the old pair stale.
  for (const el of [address, alias]) el.addEventListener('input', () => {
    if (!known) return
    known = null
    pair = null
    form(T('주소나 별칭이 바뀌었습니다. 상태를 다시 확인하세요.', 'The URL or alias changed. Check the state again.'))
  })

  function stateFacts() {
    return known ? facts([[T('저장된 로그인', 'Saved sign-in'), savedText(known.saved)], [T('진행 상태', 'Progress'), stateText(known.state)]]) :
      h('p', { class: 'small' }, T('아직 확인하지 않았습니다. ‘상태 확인’은 아무것도 바꾸지 않습니다.', 'Not checked yet. “Check state” changes nothing.'))
  }

  function form(message, kind) {
    s.target(pair ? `${pair.account}  ·  ${pair.url}` : null)
    s.show(() => [
      h('p', { class: 'sub' }, T('HTTP MCP 서버가 OAuth를 쓰면 이 PC에서 한 번 로그인해 두어야 합니다. 연결이나 권한 없이도 관리할 수 있으며 연결과 권한은 바뀌지 않습니다.',
        'When an HTTP MCP server uses OAuth, sign in once on this PC. This needs no connection or grant, and connections and grants do not change.')),
      h('div', { class: 'form-grid' },
        field(T('MCP 주소', 'MCP URL'), address, T('서버 설정의 주소와 정확히 같아야 합니다.', 'Must match the URL in the server\'s settings exactly.')),
        field(T('일손 계정 별칭', 'Ilson account alias'), alias, T('계정을 구분하는 이름이며 비밀번호가 아닙니다. 서버 설정의 ‘OAuth 계정 별칭’과 같아야 그 서버가 씁니다.', 'A name that tells accounts apart, not a password. A server uses it only when its own “OAuth account alias” is the same.'))),
      locked ? noteBox(T('서버 설정의 주소와 별칭을 그대로 씁니다. 바꾸려면 이 창을 닫고 그 설정에서 고치세요.',
        'Uses the URL and alias from the server\'s settings. To change them, close this and edit them there.'), 'info') : null,
      h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, T('상태', 'State')), stateFacts()),
      known?.state === 'busy' ? noteBox(T('다른 주소·별칭의 브라우저 로그인이 진행 중입니다. 그 로그인이 끝나거나 취소된 뒤 다시 시도하세요.',
        'A browser sign-in for another URL or alias is in progress. Try again after it finishes or is cancelled.'), 'warn') : null,
      h('ul', { class: 'bullets small' },
        h('li', null, T('로그인과 다시 로그인: 이 PC의 기본 브라우저에서 서비스의 동의 화면이 열립니다. 토큰은 일손이 이 PC에만 저장하며 이 화면에는 표시되지 않습니다.',
          'Sign in and sign in again: the service\'s consent page opens in this PC\'s default browser. Ilson keeps the token on this PC only; it is never shown here.')),
        h('li', null, removalText())),
      cliBlock(pair ?? (() => { try { return oauthPair(address.value, alias.value) } catch { return null } })()),
    ], () => [
      button(T('닫기', 'Close'), 'quiet', () => s.request()), spacer(),
      button(T('로그아웃…', 'Sign out…'), 'danger', logoutClick, { 'data-fk': 'oauth-logout' }),
      button(T('상태 확인', 'Check state'), '', check, { 'data-fk': 'oauth-check' }),
      button(known?.saved ? T('다시 로그인…', 'Sign in again…') : T('브라우저에서 로그인…', 'Sign in via browser…'), 'primary', loginClick, { 'data-fk': 'oauth-login' }),
    ], 'form')
    s.say(message ?? T('주소와 별칭을 입력한 뒤 동작을 고르세요. 확인 전에는 아무것도 바뀌지 않습니다.',
      'Enter the URL and alias, then choose an action. Nothing changes before you confirm.'), kind)
  }

  // Reading changes nothing.
  async function check() {
    if (s.busy) return
    const waited = waiting(), p = waited ? pair : read()
    if (!p) return
    const r = await attempt(s, T('로그인 상태를 확인하는 중…', 'Checking the sign-in state…'), () => ask('status', p))
    if (r.error) return
    take(p, r.value)
    if (!waiting()) return waited ? ended() : form('✓ ' + T('상태를 확인했습니다.', 'State checked.'), 'ok')
    watch(waited ? undefined : T('이 주소·별칭의 로그인이 이미 진행 중입니다. 브라우저에서 마치세요.', 'A sign-in for this URL and alias is already in progress. Finish it in the browser.'))
  }

  // Signing in once more would open the browser again. A press after one in doubt therefore only looks how that one went.
  async function loginClick() {
    if (s.busy) return
    if (s.unsure) return check()
    const p = read()
    if (!p) return
    const again = known?.saved === true && pair?.url === p.url && pair?.account === p.account
    const ok = await confirmBox({
      title: again ? T('다시 로그인', 'Sign in again') : T('브라우저에서 로그인', 'Sign in via browser'),
      verb: again ? T('다시 로그인', 'Sign in again') : T('로그인 시작', 'Start sign-in'),
      body: [T('대상', 'Target'), h('p', { class: 'mono' }, p.url), h('p', null, T('계정 별칭: ', 'Account alias: '), h('strong', { class: 'mono' }, p.account)),
        T('이 서버에 일손을 OAuth 클라이언트로 등록하고, 이 PC의 기본 브라우저에서 서비스의 동의 화면을 엽니다. 약 5분 안에 브라우저에서 마치세요. 이 창에서 언제든 취소할 수 있습니다. 신뢰하는 주소인지 확인하세요.',
          'Ilson registers itself with this server as an OAuth client and opens the service\'s consent page in this PC\'s default browser. Finish in the browser within about five minutes. You can cancel from this window at any time. Make sure you trust this address.') +
        (again ? '\n' + T('완료하면 저장된 로그인이 새 로그인으로 바뀝니다.', 'When it completes, the saved sign-in is replaced by the new one.') : '')],
    })
    if (!ok) return s.say(T('로그인을 시작하지 않았습니다. 아무것도 바뀌지 않았습니다.', 'Sign-in was not started. Nothing was changed.'))
    const r = await attempt(s, T('로그인을 시작하는 중…', 'Starting sign-in…'), () => ask('login', p))
    if (r.error) return unsettled(s, r.error)
    take(p, r.value)
    if (waiting()) watch()
    else ended()
  }

  // How a sign-in ended that was started or waited for here.
  function ended() {
    const { saved, state, wall } = known
    if (state === 'succeeded' || (state === 'idle' && saved)) return form('✓ ' + T('로그인했습니다. 일손이 이 PC에 저장했습니다.', 'Signed in. Ilson saved it on this PC.'), 'ok')
    if (state === 'busy') return form(T('다른 주소·별칭의 로그인이 진행 중이라 시작하지 않았습니다. 아무것도 바뀌지 않았습니다.',
      'Another URL or alias is signing in, so this one did not start. Nothing was changed.'), 'error')
    if (state === 'cancelled') return form(T('로그인이 취소되었습니다.', 'Sign-in was cancelled.') + ' ' + savedNote(), 'error')
    if (state === 'failed') return form(T('로그인하지 못했습니다. ', 'Sign-in failed. ') + T(...wall ?? ['브라우저에서 거절했거나 시간이 지났거나 서버가 응답하지 않았습니다.',
      'It was declined in the browser, timed out or the server did not answer.']) + ' ' + savedNote(), 'error')
    form(T('로그인이 끝났지만 저장된 로그인이 없습니다. 상태를 다시 확인하세요.', 'The sign-in ended, but no saved sign-in was found. Check the state again.'), 'error')
  }
  const savedNote = () => known.saved ? T('이전에 저장된 로그인은 그대로입니다.', 'The sign-in saved earlier is unchanged.') : T('저장된 로그인은 없습니다.', 'There is no saved sign-in.')

  // ----- waiting for the browser -----

  const waitText = () => T('브라우저에서 로그인이 끝나기를 기다리는 중…', 'Waiting for the sign-in to finish in the browser…')
  function watch(message) {
    s.target(`${pair.account}  ·  ${pair.url}`)
    s.show([
      h('div', { class: 'hero' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), h('span', { class: 'hero-state' }, T('브라우저에서 로그인하세요', 'Sign in in your browser'))),
      facts([[T('MCP 주소', 'MCP URL'), h('span', { class: 'mono' }, pair.url)], [T('계정 별칭', 'Account alias'), h('span', { class: 'mono' }, pair.account)]]),
      h('ol', { class: 'steps gap-top' },
        h('li', null, T('이 PC의 기본 브라우저에 열린 서비스 화면에서 로그인하고 동의하세요. 창이 보이지 않으면 작업 표시줄의 브라우저를 확인하세요.',
          'Sign in and give consent on the service page that opened in this PC\'s default browser. If you do not see it, check the browser in the taskbar.')),
        h('li', null, T('완료되면 이 창이 저절로 바뀝니다. 약 5분이 지나면 로그인은 실패로 끝납니다.', 'This window changes by itself when it completes. After about five minutes the sign-in ends as failed.'))),
      noteBox(T('동의 화면의 주소가 위 MCP 주소의 서비스인지 확인하세요. 요청하지 않은 로그인 화면이면 취소하세요.',
        'Check that the consent page belongs to the service of the MCP URL above. If you did not ask for it, cancel.'), 'warn'),
    ], [
      button(T('로그인 취소', 'Cancel sign-in'), 'danger', abort, { 'data-fk': 'oauth-cancel' }), spacer(),
      button(T('지금 확인', 'Check now'), '', check, { 'data-fk': 'oauth-check' }),
    ])
    s.say(message ?? waitText())
    poll()
  }
  // Looks how it goes until it has ended.
  function poll() {
    clearTimeout(timer)
    timer = setTimeout(async () => {
      if (!waiting()) return
      if (!s.busy) {
        const still = s.still()
        try {
          const state = await ask('status', pair), { unsure } = s
          if (still()) {
            take(pair, state)
            if (!waiting()) return ended()
            // Cancelling got no answer, and it was not done.
            if (unsure) s.say(waitText())
          }
        } catch { /* The next one tries again, and every press shows errors. */ }
      }
      if (s.dialog.isConnected) poll()
    }, POLL)
  }

  // Cancels the sign-in that waits. True once the host has said that it is over.
  async function abort() {
    if (s.busy) return false
    const r = await attempt(s, T('로그인을 취소하는 중…', 'Cancelling the sign-in…'), () => ask('cancel', pair))
    if (r.error) {
      unsettled(s, r.error)
      return false
    }
    take(pair, r.value)
    if (['succeeded', 'failed'].includes(known.state)) ended()
    else form(T('로그인을 취소했습니다.', 'Sign-in cancelled.') + ' ' + savedNote(), 'ok')
    return true
  }

  // Closing while a sign-in waits: cancel it first, or keep the window. While nobody answers there is nothing to cancel it with.
  async function leave() {
    if (!waiting() || s.lost) return true
    const ok = await confirmBox({ title: T('로그인 취소', 'Cancel sign-in'), danger: true, verb: T('로그인 취소 후 닫기', 'Cancel sign-in and close'),
      cancel: T('계속 기다리기', 'Keep waiting'),
      body: [h('p', { class: 'mono' }, pair.url), T(`계정 별칭: ${pair.account}\n진행 중인 브라우저 로그인을 취소한 뒤 닫습니다. 브라우저에서 이미 동의했다면 그 결과가 먼저 저장될 수 있습니다.`,
        `Account alias: ${pair.account}\nCancels the browser sign-in in progress, then closes. If consent was already given in the browser, that result may be saved first.`)] })
    // It may have ended while the question was open.
    return ok && (!waiting() || abort())
  }

  async function logoutClick() {
    if (s.busy) return
    if (s.unsure) return check()
    const p = read()
    if (!p) return
    const ok = await confirmBox({ title: T('저장된 로그인 지우기', 'Remove saved sign-in'), danger: true, verb: T('로그아웃', 'Sign out'),
      body: [T('대상', 'Target'), h('p', { class: 'mono' }, p.url), h('p', null, T('계정 별칭: ', 'Account alias: '), h('strong', { class: 'mono' }, p.account)), removalText()] })
    if (!ok) return s.say(T('로그아웃하지 않았습니다. 아무것도 바뀌지 않았습니다.', 'Not signed out. Nothing was changed.'))
    const r = await attempt(s, T('저장된 로그인을 지우는 중…', 'Removing the saved sign-in…'), () => ask('logout', p))
    if (r.error) return unsettled(s, r.error)
    take(p, r.value)
    if (known.state === 'busy') return form(T('로그인이 진행 중이라 지우지 않았습니다. 진행 중인 로그인을 먼저 끝내거나 취소하세요.',
      'A sign-in is in progress, so nothing was removed. Finish or cancel it first.'), 'error')
    form('✓ ' + T('이 PC에 저장된 로그인을 지웠습니다. 서비스 쪽 승인은 해당 서비스에서 직접 철회하세요.',
      'Removed the sign-in saved on this PC. Revoke the approval at the service yourself.'), 'ok')
  }

  form()
  // From the wizard the pair is already entered: reading its state changes nothing.
  if (locked && url && account) check()
  return s.closed.then(() => { clearTimeout(timer); return last })
}
