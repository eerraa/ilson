// Ilson.exe opens this page with a session token in the fragment (#<token>). The page reads it into
// memory once and erases it from the address bar and history at once. Nothing is stored: no cookie,
// no web storage, no URL. Every request carries it as a bearer token. Reloading the page loses it,
// so access then comes back only by starting Ilson.exe again.
import { T } from './i18n.js'

let token = null
let lost = null // why this tab has no access: 'missing' | 'expired' | 'closed'
const listeners = new Set()
{
  const raw = location.hash.slice(1)
  history.replaceState(null, '', location.pathname + location.search)
  if (/^[\x21-\x7e]{8,4096}$/.test(raw)) token = raw
  else lost = 'missing'
}

export const hasAccess = () => token !== null
export const accessState = () => lost
export const onAccessLost = listener => { listeners.add(listener) }
function lose(kind) {
  if (lost) return
  lost = kind
  token = null
  for (const listener of listeners) listener(kind)
}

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
  '공개 모드로 처음 시작한 데이터 폴더라면 원래 HTTPS 주소를 복원하세요. 처음에 --local로 시작했다면 이 폴더는 그대로 두고 공개 서버에는 별도의 빈 ILSON_HOME을 사용하세요.',
  'If this data folder first ran in public mode, restore its original HTTPS address. If it first ran with --local, keep this folder and use a separate empty ILSON_HOME for the public server.',
]

// The host answers { ok: false, error: <code> } and never passes on command output.
const REJECTED = {
  busy: ['다른 변경을 처리하는 중입니다. 끝난 뒤 다시 시도하세요. 아무것도 바뀌지 않았습니다.',
    'Another change is still in progress. Try again when it finishes. Nothing was changed.'],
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
  database_incompatible: ['이 프로그램 버전은 지금의 state.db를 읽지 못합니다. 데이터 폴더는 그대로 두고 마지막으로 잘 되던 일손 버전으로 되돌리세요.',
    'This program version cannot read the current state.db. Keep the data folder as it is and go back to the last Ilson version that worked.'],
  router_port_in_use: ['다른 프로그램이 로컬 전달 포트를 쓰고 있어 서버를 시작하지 않았습니다. 그 프로그램을 끝내거나 설정에서 다른 포트를 고르세요. 포트를 바꾸면 터널이나 프록시의 대상도 같이 바꿔야 합니다.',
    'The server was not started because another program uses the local forwarding port. End that program, or choose another port in Settings and point your tunnel or proxy to it.'],
  router_port_unavailable: ['Windows가 이 로컬 전달 포트를 열어 주지 않습니다. 설정에서 다른 포트를 고르고 터널이나 프록시의 대상도 같이 바꾸세요.',
    'Windows does not let Ilson use this local forwarding port. Choose another port in Settings and point your tunnel or proxy to it.'],
}
function hostError(code) {
  if (REJECTED[code]) return new ApiError(T(...REJECTED[code]), 'rejected', code)
  return new ApiError(T('일손 명령이 실패했습니다.', 'The Ilson command failed.'), 'server', code)
}

export async function call(op, step, input) {
  if (token === null) throw new ApiError(T('관리 세션이 없습니다.', 'There is no manager session.'), 'auth')
  const body = { op }
  if (step !== undefined) body.step = step
  if (input !== undefined) body.input = input
  let response
  try {
    response = await fetch('/api', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    })
  } catch {
    throw new ApiError(T('이 PC의 일손 관리에 연결할 수 없습니다. Ilson.exe가 실행 중인지 확인하세요.',
      'Could not reach Ilson Manager on this PC. Check that Ilson.exe is running.'), 'offline')
  }
  if (response.status === 401 || response.status === 403) {
    lose('expired')
    throw new ApiError(T('관리 세션이 끝났습니다.', 'The manager session has ended.'), 'auth')
  }
  let data = null
  try { data = await response.json() } catch { /* reported below */ }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data.ok === true && response.ok) return data.value
    if (data.ok === false && typeof data.error === 'string') throw hostError(data.error)
  }
  throw new ApiError(T('응답을 해석할 수 없습니다.', 'The response could not be read.'), 'protocol')
}

// Ends this web session only. The server, its connections and running tasks stay as they are.
export async function endSession() {
  let confirmed = false
  try {
    await call('close')
    confirmed = true
  } catch { /* The token is dropped here either way. */ }
  lose('closed')
  return confirmed
}
