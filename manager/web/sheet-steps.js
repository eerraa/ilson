// Shared sheet review, apply and error handling. No dependency on any particular settings screen.
import { T } from './i18n.js'
import { ApiError } from './api.js'
import { h, button, gate, spacer, noteBox, confirmBox } from './dom.js'
import { OperatorError, errorText } from './model.js'

// F5 in a window reads the saved state again and leaves alone what is being changed: a value nobody touched here follows what is
// saved now. was: as it was read before; mine: as it stands in the window; now: as it is saved.
export const rebase = (was, mine, now) => mine === was ? now : mine
// The same for a list. What was added here stays, and what was taken out stays out.
export function rebaseList(was, mine, now, same = (a, b) => a === b) {
  if (mine.length === was.length && mine.every((x, i) => same(x, was[i]))) return now
  const has = (list, x) => list.some(y => same(x, y))
  return [...mine.filter(x => !has(was, x) || has(now, x)), ...now.filter(x => !has(was, x) && !has(mine, x))]
}
export const keptText = () => T('상태를 새로 읽었습니다. 고치던 내용은 그대로 있습니다.', 'Read again. What you were changing is still here.')
// Asked before what was changed in a window is lost. Whether it was applied is said in the status line alone: a press may be in doubt.
export const closeText = () => T('닫으면 이 창에서 고친 내용이 사라집니다.', 'Closing discards what you changed in this window.')
export const discardBox = (body = closeText()) => confirmBox({ title: T('고친 내용을 버릴까요?', 'Discard your changes?'), verb: T('버리기', 'Discard'), danger: true,
  cancel: T('계속 고치기', 'Keep editing'), body })

// What a window says about a call that failed is decided here, for every window. s.unsure: a press got no clear answer, so it may have been
// applied. Every apply call names the state its page showed, so the same press again is refused once that has changed: it finds out, and
// nothing is applied twice. That refusal is then about the press before, never about somebody else. Until then the window says nothing
// about its steps, as that would be the opposite of what may have happened (say in dom.js).
const unsure = () => T('누른 것이 적용됐는지 모릅니다. 다시 누르면 알 수 있고, 두 번 적용되지는 않습니다.',
  'It is not known whether what you pressed was applied. Press again to find out. It is never applied twice.')
const doubt = () => T('앞서 누른 것이 적용됐을 수 있습니다. 지금 저장된 상태를 확인하세요.', 'What you pressed before may have been applied. Check what is saved now.')
// Refused by the management: what is saved is not what the page showed, or the request itself is not taken.
const managed = error => error instanceof OperatorError && error.code !== '' && error.code !== 'protocol'
// Only a refusal proves that nothing was applied: that one, or the host turning the request away before running it (busy, malformed). A
// failed command, an unreadable reply or a reply without "applied" may follow a change that went through. early: it was never asked to
// apply, as the review in the same press failed (press in connection.js).
export const refused = error => managed(error) || error instanceof ApiError && error.kind === 'rejected'
export const uncertain = error => !refused(error) && !error.early && !(error instanceof ApiError && error.kind === 'auth')

// Nobody answers, or this browser has no access any more. The window keeps what is open and typed there, and goes on once the manager is back.
const LOST = { offline: ['연결이 끊겨', '연결이 끊겼습니다.', 'The connection is lost'], auth: ['이 브라우저의 접속이 끝나', '이 브라우저의 접속이 끝났습니다.', 'The access of this browser ended'] }
function lostText(s, [because, lost, en]) {
  const typed = [...s.body.querySelectorAll('input, select, textarea')].some(el => !el.closest('.consent, .toolbar'))
  return (s.unsure ? T(because + ' 적용됐는지 모릅니다. 일손 폴더의 Ilson.exe를 실행한 뒤 이 탭에서 다시 누르세요. 두 번 적용되지는 않습니다.',
    en + ', so it is not known whether this was applied. Run Ilson.exe in the Ilson folder, then press again in this tab. It is never applied twice.') :
    T((typed ? because + ' 지금은 저장되지 않습니다.' : lost) + ' 일손 폴더의 Ilson.exe를 실행한 뒤 이 탭으로 돌아오세요.',
      en + (typed ? ', so it cannot be saved now.' : '.') + ' Run Ilson.exe in the Ilson folder, then come back to this tab.')) +
    (typed ? ' ' + T('쓰던 내용은 그대로 있습니다.', 'What you entered stays here.') : '')
}
export function tellLost(s, kind) {
  s.lost = true
  s.say(lostText(s, LOST[kind]), 'error')
}
export function tellFailed(s, error) {
  if (error instanceof ApiError && LOST[error.kind]) return tellLost(s, error.kind)
  s.lost = false
  s.say(errorText(error) + (s.unsure && !refused(error) ? ' ' + unsure() : ''), 'error')
}
// The manager answers again. A window that had nothing to show yet reads by itself.
export function tellBack(s) {
  if (s.busy || !s.lost) return
  s.lost = false
  if (s.dialog.querySelector('[data-fk="check-again"]')) return void s.onRefresh()
  s.say(T('다시 연결됐습니다. ', 'Connected again. ') + (s.unsure ? unsure() :
    T('끊긴 동안 누른 것이 있으면 다시 누르세요.', 'If you pressed anything while it was cut off, press it again.')), 'info')
}
// What the press before was for is gone from what the window shows. False when no press is in doubt.
export function doubted(s) {
  if (!s.unsure) return false
  s.unsure = null
  s.say(doubt(), 'error')
  return true
}

// F5 in a window. A press in doubt is answered by what is saved now: where the window has nothing else to say about that, it is told.
export async function readAgain(s) {
  const before = s.unsure
  await s.onRefresh()
  if (before && !s.unsure && !s.note.textContent) s.say(doubt(), 'error')
}

// Runs one backend step with the sheet locked. Returns { value } or { error }; the error is already shown. aside: beside what the window
// saves, so its answer tells nothing about a press in doubt.
export async function attempt(s, text, action, aside = false) {
  s.setBusy(true)
  s.say(text ?? T('확인 중…', 'Checking…'))
  try {
    const value = await action()
    s.lost = false
    if (!aside) s.unsure = null
    return { value }
  } catch (error) {
    if (s.unsure && !aside && managed(error)) {
      s.unsure = null
      error.message = doubt()
    }
    tellFailed(s, error)
    return { error }
  } finally { s.setBusy(false) }
}
// The error of an apply call. False for a refusal by the management, after which the caller reads again what is saved. After anything else
// the window stays as it is for the next press.
export function unsettled(s, error) {
  if (managed(error)) return false
  if (uncertain(error)) {
    s.unsure = unsure
    tellFailed(s, error)
  }
  return true
}
export const reviewedText = () => T('검토만 했습니다. 아직 적용되지 않았습니다.', 'Reviewed only. Nothing has been applied yet.')
export const agreeText = () => T('위 내용을 확인했으며 변경에 동의합니다.', 'I have checked the above and agree to the change.')
export function reviewHead(title, ...rest) {
  return h('div', { class: 'review-head' }, h('span', { class: 'unapplied' }, T('검토', 'Review')), h('strong', null, title), rest)
}
// An apply button that stays unavailable, with the reason, until every consent box is checked.
export function consented(verb, kind, boxes, onApply) {
  const go = button(verb, kind, onApply)
  const sync = () => gate(go, boxes.every(b => b.input.checked) ? null :
    T('검토 항목에 동의해야 적용할 수 있습니다.', 'Agree to the review items to apply.'))
  for (const b of boxes) b.input.addEventListener('change', sync)
  sync()
  return go
}
// Like × and Esc: a window that holds unsaved work asks first.
export const closeButton = (s, kind = 'quiet') => button(T('닫기', 'Close'), kind, () => s.request(), { 'data-fk': 'close' })
export const backButton = action => button(T('이전', 'Back'), 'quiet', action)
// A read that failed changes nothing on show, as on the screens: attempt() has said why. Only a window without anything yet, or on a step
// that cannot be read again, shows the way to try once more instead.
export function loadFailed(s, retry) {
  if (s.onRefresh && s.body.hasChildNodes()) return
  s.onRefresh = retry
  s.show([unread()], [closeButton(s), spacer(), againButton(retry)])
}
export const unread = () => noteBox(T('정보를 불러오지 못했습니다. 아래 안내를 확인한 뒤 다시 확인하세요.', 'The information could not be loaded. Check the message below, then try again.'), 'danger')
export const againButton = retry => button(T('다시 확인', 'Check again'), 'primary', retry, { 'data-fk': 'check-again' })
export function applied(result) {
  if (result?.applied !== true) throw new OperatorError(T('변경 결과를 확인하세요.', 'Check the result of the change.'))
  return result
}
