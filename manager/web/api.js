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

// The host answers { ok: false, error: <code> } and never passes on command output.
const REJECTED = {
  busy: ['다른 변경을 처리하는 중입니다. 끝난 뒤 다시 시도하세요. 아무것도 바뀌지 않았습니다.',
    'Another change is still in progress. Try again when it finishes. Nothing was changed.'],
  invalid_request: ['요청 형식을 받아들이지 않았습니다. 일손 버전을 확인하세요. 아무것도 바뀌지 않았습니다.',
    'The request format was not accepted. Check the Ilson version. Nothing was changed.'],
  json_required: ['요청 형식을 받아들이지 않았습니다. 일손 버전을 확인하세요. 아무것도 바뀌지 않았습니다.',
    'The request format was not accepted. Check the Ilson version. Nothing was changed.'],
  too_large: ['요청이 너무 큽니다. 아무것도 바뀌지 않았습니다.', 'The request is too large. Nothing was changed.'],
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
