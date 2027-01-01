// Ilson.exe opens this page with a one-use ticket in the fragment (#<ticket>). The page erases it from the address bar and
// history at once and trades it for a session, which stays in this page's memory: no cookie, no web storage, no URL. Every
// request carries it as a bearer token. The browser is remembered by a key of its own (browser-key.js), so a bookmark, a
// reload or an ended session gets a new session without Ilson.exe.
import { T } from './i18n.js'
import { onRemembered, remember, resume } from './browser-key.js'

let ticket = null
let token = null
let launch = null // { name } when the page was opened to make a new connection
// Why nothing on this page works now: 'offline' (nobody answers), 'missing', 'expired' or 'closed' (this tab has no access), or null.
let lost = null
export const connectionLost = () => lost
const listeners = new Set()
export const onConnection = listener => { listeners.add(listener) }
// The only place that tells. A tab that ended the manager stays ended, and one without access learns nothing from no answer.
function now(kind) {
  if (lost === kind || lost === 'closed' || kind === 'offline' && lost) return
  lost = kind
  if (kind && kind !== 'offline') token = null
  for (const listener of listeners) listener(kind)
}
{
  const raw = location.hash.slice(1)
  history.replaceState(null, '', location.pathname + location.search)
  // #<ticket>, or #<ticket>.connect and #<ticket>.connect.<name>. The ticket itself has no dot.
  const [secret, connect, name] = raw.split('.')
  if (/^[\w-]{43}$/.test(secret)) {
    ticket = secret
    if (connect === 'connect') launch = { name }
  }
}

export const hasAccess = () => token !== null
export { onRemembered }
export const launched = () => launch

// kind: 'auth' (no session), 'offline' (no answer), 'rejected' (refused before anything ran: nothing changed),
// 'server' (the command failed while running), 'protocol' (unreadable answer).
// After 'offline', 'server' or 'protocol' a change may or may not have been made. code: the host's error code.
export class ApiError extends Error {
  constructor(message, kind, code = '') {
    super(message)
    this.kind = kind
    this.code = code
  }
}

export const issuerRecovery = [
  '설정의 공개 주소가 지금 연결들이 쓰는 주소와 다릅니다. ‘설정 → 공개 주소’에서 원래 주소를 다시 넣거나, 새 주소를 넣어 연결을 옮기세요.',
  'The public address in the settings is not the one the connections use. Under “Settings → Public address”, enter that address again, or enter the new one to move the connections to it.',
]
// Its contents may be fine, so nobody is told to change them.
export const configLocked = [
  '데이터 폴더의 config.json을 지금 열 수 없습니다. 이 파일을 쓰는 프로그램을 닫고 다시 시도하세요. 그래도 안 되면 파일의 권한을 확인하세요.',
  'config.json in the data folder cannot be opened now. Close the program that is using it and try again. If that does not help, check the permissions of the file.',
]

// What stands between this PC and an MCP server on the network of a company or a hotel. A browser shows it, a program only fails.
export const WALLS = {
  certificate: ['서버의 인증서를 믿을 수 없습니다. 회사 네트워크라면 회사의 인증서가 Windows에 설치되어 있어야 합니다. 이 PC의 날짜와 시각도 확인하세요.',
    'The certificate of the server is not trusted. On a company network, the certificate of the company has to be installed in Windows. Check the date and time of this PC as well.'],
  proxy: ['이 네트워크의 프록시가 로그인을 요구합니다(407). 네트워크 관리자에게 문의하거나 다른 네트워크에서 다시 시도하세요.',
    'The proxy of this network asks for a sign-in (407). Ask the administrator of the network, or try again on another one.'],
  redirect: ['이 주소는 다른 주소나 웹 페이지로 이어집니다. MCP 주소가 맞는지, 이 네트워크에 로그인 페이지가 있는지 브라우저에서 열어 확인하세요.',
    'This address leads to another one or to a web page. Open it in a browser to check that it is the MCP address and whether this network has a sign-in page.'],
}

// The host answers { ok: false, error: <code> } and never passes on command output.
const REJECTED = {
  ...WALLS,
  busy: ['다른 변경을 처리하는 중이라 지금 누른 것은 하지 않았습니다. 끝난 뒤 다시 누르세요.',
    'Another change is still in progress, so this press was not done. Press again when it finishes.'],
  invalid_request: ['요청 형식을 받아들이지 않았습니다. 일손 버전을 확인하세요. 아무것도 바뀌지 않았습니다.',
    'The request format was not accepted. Check the Ilson version. Nothing was changed.'],
  json_required: ['요청 형식을 받아들이지 않았습니다. 일손 버전을 확인하세요. 아무것도 바뀌지 않았습니다.',
    'The request format was not accepted. Check the Ilson version. Nothing was changed.'],
  too_large: ['요청이 너무 큽니다. 아무것도 바뀌지 않았습니다.', 'The request is too large. Nothing was changed.'],
  // Why the server was not started, or an address not taken.
  public_url_missing: ['공개 HTTPS 주소가 없어 서버를 시작하지 않았습니다. 설정에서 주소를 넣은 뒤 다시 시작하세요.',
    'The server was not started because it has no public HTTPS address. Enter one in Settings, then start again.'],
  public_url_invalid: ['주소는 https://로 시작하는 서버 주소만 넣으세요. /mcp 같은 경로와 물음표 뒤는 빼세요. /mcp는 채팅 앱의 커넥터에만 붙입니다.',
    'Enter only the server address, starting with https://. Leave off paths such as /mcp and anything after a question mark. /mcp belongs in the chat app’s connector.'],
  issuer_mismatch: issuerRecovery,
  config_invalid: ['일손 데이터 폴더의 config.json을 읽을 수 없습니다. 내용을 고치거나 그 파일만 예전 사본으로 되돌리세요. state.db는 그대로 두세요.',
    'config.json in the Ilson data folder cannot be read. Correct it, or restore an earlier copy of that file only. Leave state.db in place.'],
  config_locked: configLocked,
  data_folder_denied: ['일손 데이터 폴더에 쓸 수 없습니다. 드라이브가 연결되어 있는지, 폴더의 속성 > 보안에서 지금 쓰는 Windows 계정에 폴더와 그 안의 파일을 바꿀 권한이 있는지, 파일이 읽기 전용은 아닌지 확인하세요. 폴더 위치는 ‘일손 정보’에 있습니다.',
    'Ilson cannot write to its data folder. Check that its drive is connected, that your Windows account may change the folder and everything in it (Properties > Security), and that none of its files is read-only. “About Ilson” shows where the folder is.'],
  database_incompatible: ['이 일손은 데이터 폴더의 state.db를 읽지 못합니다. 형식이 다릅니다. 그 폴더는 그대로 두고, ILSON_HOME을 새 빈 폴더로 정해 다시 연결하세요.',
    'Ilson cannot read state.db in the data folder: its format is different. Leave that folder as it is, set ILSON_HOME to a new empty folder and connect again.'],
  database_unreadable: ['데이터 폴더의 state.db가 깨져 읽을 수 없습니다. 연결과 권한이 들어 있는 파일입니다. 일손을 끝내고, 백업해 둔 데이터 폴더가 있으면 그것으로 되돌리세요. 없으면 이름이 state.db로 시작하는 파일을 모두 다른 폴더로 옮기세요. 그러면 새로 시작하며, 연결은 모두 다시 만들어야 합니다.',
    'state.db in the data folder is damaged and cannot be read. It holds the connections and permissions. Quit Ilson and restore the data folder from a backup if you have one. If not, move every file whose name begins with state.db to another folder. Ilson then starts anew, and all connections have to be made again.'],
  // Why starting at sign-in was not changed.
  logon_conflict: ['다른 폴더의 일손이 이미 로그인할 때 시작하도록 등록되어 있습니다. 그 일손에서 먼저 끄세요. 아무것도 바뀌지 않았습니다.',
    'Ilson in another folder is already set to start at sign-in. Turn it off there first. Nothing was changed.'],
  logon_too_long: ['일손 폴더의 경로가 너무 길어 Windows에 등록할 수 없습니다. 더 짧은 경로로 옮긴 뒤 다시 켜세요. 아무것도 바뀌지 않았습니다.',
    'The path of the Ilson folder is too long to register with Windows. Move it to a shorter path, then turn this on again. Nothing was changed.'],
  logon_blocked: ['Windows에서 꺼 둔 항목입니다. Windows 설정 > 앱 > 시작 프로그램에서 켠 뒤 다시 시도하세요. 아무것도 바뀌지 않았습니다.',
    'Windows turned this entry off. Turn it on in Windows Settings > Apps > Startup, then try again. Nothing was changed.'],
  logon_incomplete: ['일손 폴더에 필요한 파일이 없습니다. 설치 파일을 다시 푸세요. 아무것도 바뀌지 않았습니다.',
    'Files are missing from the Ilson folder. Extract the installation again. Nothing was changed.'],
  router_port_in_use: ['다른 프로그램이 로컬 전달 포트를 쓰고 있어 서버를 시작하지 않았습니다. 그 프로그램을 끝내거나 설정에서 다른 포트를 고르세요. 포트를 바꾸면 터널이나 프록시의 대상도 같이 바꿔야 합니다.',
    'The server was not started because another program uses the local forwarding port. End that program, or choose another port in Settings and point your tunnel or proxy to it.'],
  router_port_unavailable: ['Windows가 이 로컬 전달 포트를 열어 주지 않습니다. 설정에서 다른 포트를 고르고 터널이나 프록시의 대상도 같이 바꾸세요.',
    'Windows does not let Ilson use this local forwarding port. Choose another port in Settings and point your tunnel or proxy to it.'],
}
function hostError(code) {
  if (REJECTED[code]) return new ApiError(T(...REJECTED[code]), 'rejected', code)
  return new ApiError(T('일손 명령이 실패했습니다.', 'The Ilson command failed.'), 'server', code)
}

// How many requests were answered, whatever the answer: a refresh that saw none was talking to nobody.
export let answered = 0
async function send(path, body, session) {
  let response = null
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { ...session && { Authorization: 'Bearer ' + session }, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    })
  } catch { /* No answer, as with a manager that is closing. */ }
  if (!response || response.status === 503) {
    now('offline')
    throw new ApiError(T('이 PC의 일손 관리에 연결할 수 없습니다. 일손 서버를 시작하거나 Ilson.exe를 실행하세요.',
      'Could not reach Ilson Manager on this PC. Start the Ilson server or run Ilson.exe.'), 'offline')
  }
  answered++
  return response
}
async function ask(body) {
  const response = await send('/access', body)
  return response.ok ? (await response.json()).value : null
}

// A session for this tab: from the ticket, or else from this browser's key. What is asked meanwhile waits for it. Asked for again when
// nobody answered, or once Ilson.exe opened the manager anew.
let entering = null
export const enter = () => entering = (async () => {
  if (ticket) {
    const answer = await ask({ op: 'exchange', ticket })
    ticket = null
    if (answer) {
      token = answer.session
      // Before the first request, so a reload right away works.
      await remember(ask, token)
      return now(null)
    }
  }
  const { state, session } = await resume(ask)
  if (state === 'ok') {
    token = session
    now(null)
  } else now(state === 'none' ? 'missing' : 'expired')
})()

let renewing = null
export async function call(op, step, input) {
  await entering
  const body = { op }
  if (step !== undefined) body.step = step
  if (input !== undefined) body.input = input
  let response, used = token
  if (used !== null) response = await send('/api', body, used)
  if (response?.status === 403) {
    // Refused before anything ran, so asking once more with a new session is safe. A new manager knows this browser as well.
    if (token === used) await (renewing ??= resume(ask).then(({ session }) => { if (session) token = session }).finally(() => { renewing = null }))
    if (token !== used && token !== null) response = await send('/api', body, token)
  }
  if (!response || response.status === 403) {
    // Without a session nothing was sent: why there is none is known already.
    if (response) now('expired')
    throw new ApiError(T('이 브라우저를 더 이상 기억하지 않습니다. 일손 폴더의 Ilson.exe를 실행하세요.', 'This browser is no longer remembered. Run Ilson.exe in the Ilson folder.'), 'auth')
  }
  now(null)
  let data = null
  try { data = await response.json() } catch { /* reported below */ }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data.ok === true && response.ok) return data.value
    if (data.ok === false && typeof data.error === 'string') throw hostError(data.error)
  }
  throw new ApiError(T('응답을 해석할 수 없습니다.', 'The response could not be read.'), 'protocol')
}

// Ends the manager itself, for every tab. The server, its connections and running tasks stay as they are.
export async function quitManager() {
  let confirmed = false
  try {
    await call('close')
    confirmed = true
  } catch { /* The token is dropped here either way. */ }
  now('closed')
  return confirmed
}
