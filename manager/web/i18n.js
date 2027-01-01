// Display language and number/date formats. Korean when the browser's first language is Korean,
// English otherwise. The choice lives in this page's memory only: nothing is stored.
const listeners = new Set()
const first = globalThis.navigator?.languages?.[0] ?? globalThis.navigator?.language ?? ''
let korean = /^ko(?:-|$)/i.test(first)

export const T = (ko, en) => korean ? ko : en
export const isKorean = () => korean
export const onLanguage = listener => { listeners.add(listener) }
export function setKorean(value) {
  if (korean === !!value) return
  korean = !!value
  for (const listener of listeners) listener()
}

const locale = () => korean ? 'ko-KR' : 'en-US'
export const num = (n, digits = 2) => Number(n).toLocaleString(locale(), { maximumFractionDigits: digits })
// English counts take a plural; Korean counts take the counter the caller wrote.
export const count = (n, one, many) => num(n) + ' ' + (n === 1 ? one : many)
export const items = n => korean ? num(n) + '건' : count(n, 'item', 'items')
export const ms = n => num(n, 0) + ' ms'

const pad = n => String(n).padStart(2, '0')
const hm = d => pad(d.getHours()) + ':' + pad(d.getMinutes())
const month = d => d.toLocaleString('en-US', { month: 'short' })
// MM.dd HH:mm or Mmm d HH:mm
export function clock(at) {
  const d = new Date(at)
  return korean ? `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${hm(d)}` : `${month(d)} ${d.getDate()} ${hm(d)}`
}
// With seconds, for records.
export function stamp(at) {
  const d = new Date(at)
  const s = ':' + pad(d.getSeconds())
  return korean ? `${pad(d.getMonth() + 1)}.${pad(d.getDate())}  ${hm(d)}${s}` : `${month(d)} ${d.getDate()}  ${hm(d)}${s}`
}
export function full(at) {
  const d = new Date(at)
  return korean ? `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}  ${hm(d)}` :
    `${month(d)} ${d.getDate()}, ${d.getFullYear()}  ${hm(d)}`
}
// The expiry the server stores for a grant that lasts until the owner retires it (9999-12-31 23:59:59 UTC).
export const UNTIL_REVOKED = 253402300799000
export const untilRevoked = at => Number(at) >= UNTIL_REVOKED
export const untilText = () => T('직접 해제할 때까지', 'Until revoked')
// An expiry for display: a date, or "until revoked" for a grant without one.
export const expiryFull = at => untilRevoked(at) ? untilText() : full(at)
export const expiryClock = at => untilRevoked(at) ? untilText() : clock(at)
export const time = at => { const d = new Date(at); return hm(d) + ':' + pad(d.getSeconds()) }
export const shortTime = at => hm(new Date(at))

function unit(value, ko, one, many) {
  const text = num(value)
  return korean ? text + ko : text + ' ' + (text === '1' ? one : many)
}
// Time left until an expiry, kept short for table cells.
export function left(expires, now = Date.now()) {
  const span = expires - now
  if (span <= 0) return T('만료됨', 'expired')
  if (span >= 48 * 3600000) return unit(Math.floor(span / 86400000), '일', 'day', 'days')
  if (span >= 90 * 60000) return unit(Math.floor(span / 3600000), '시간', 'hour', 'hours')
  return unit(Math.max(1, Math.ceil(span / 60000)), '분', 'min', 'min')
}
// A period in hours as the owner chose it.
export function hours(h) {
  if (h >= 24 && h % 24 === 0) return unit(h / 24, '일', 'day', 'days')
  if (h < 1) return unit(Math.round(h * 600) / 10, '분', 'minute', 'minutes')
  return unit(Math.round(h * 100) / 100, '시간', 'hour', 'hours')
}
