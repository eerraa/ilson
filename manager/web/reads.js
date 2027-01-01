// Reading what a screen shows. One rule for every screen: an answer that does not come changes nothing on show. The last value
// stays, the status line names what could not be read, and that refresh is not called updated. What was never read says so in its
// place. Nothing unread is shown as none, as zero or as still being checked.
import { T } from './i18n.js'
import { ApiError, answered } from './api.js'
import { busy, tellRead } from './dom.js'
import { OperatorError, errorText } from './model.js'

// One value as last read: value() is null until the first answer, `at` its time, `reading` whether one is on its way, and `lost` the
// error while the last try got no answer. changed() runs after every try.
export function kept(get, changed = () => {}) {
  let value = null, turn = 0
  const k = () => value
  Object.assign(k, { at: 0, lost: null, reading: false, settled: Promise.resolve(),
    // Known without reading: the answer to a change, or null for a change nobody confirmed.
    set(next) {
      turn++
      value = next
      k.at = Date.now()
      k.lost = null
      k.reading = false
      k.settled = Promise.resolve()
      changed()
    },
    read() {
      // When another read began meanwhile, its answer is the newer one, and it tells how this one went too.
      const newer = () => k.settled.then(() => { if (k.lost) throw k.lost })
      const mine = ++turn, answer = Promise.resolve().then(get).then(next => mine === turn ? k.set(next) : newer(), error => {
        if (mine !== turn) return newer()
        k.lost = error
        k.reading = false
        changed()
        throw error
      })
      // For a value that depends on this one. It never fails.
      k.settled = answer.catch(() => {})
      k.reading = true
      return answer
    } })
  return k
}

export const unreadText = (names, before) => T(`읽지 못했습니다: ${names.join(', ')}.`, `Could not read: ${names.join(', ')}.`) +
  (before ? ' ' + T('전에 읽은 값은 그대로 보입니다.', 'What was read before stays on show.') : '')

// Reads the values of a screen side by side. groups: lists of [name for the owner, value]; what is in one group is drawn together.
// The first group is what the screen is built from, and nothing is drawn before it: a screen fills once, then its controls stay put.
export async function readAll(groups, draw = () => {}) {
  const ask = group => Promise.all(group.map(([name, k]) => k.read().then(() => null, error => ({ name, error, before: k() !== null }))))
  const before = answered, first = ask(groups[0]), failed = (await Promise.all(groups.map(async (group, i) => {
    const lost = await (i ? ask(group) : first)
    await first
    draw()
    return lost
  }))).flat().filter(Boolean)
  if (!failed.length) return
  const is = (error, kind) => error instanceof ApiError && error.kind === kind
  // The session ended, or nobody is there: that is about the manager, not about what it was asked.
  const whole = failed.find(f => is(f.error, 'auth')) ?? (answered === before ? failed[0] : null)
  if (whole) throw whole.error
  // An answer that says in words what is wrong comes first.
  const words = failed.filter(f => f.error instanceof OperatorError || is(f.error, 'rejected')).map(f => f.error.message)
  throw new OperatorError([...new Set(words), unreadText(failed.map(f => f.name), failed.some(f => f.before))].join(' '), 'unread')
}

// Reads a screen again without a press on refresh: after a window closed, or on "Try again". False when not all of it could be read.
export async function reread(screen, load) {
  busy(true)
  try {
    const text = await load()
    if (text !== undefined) tellRead(screen, true, text)
    return true
  } catch (error) {
    tellRead(screen, false, errorText(error))
    return false
  } finally { busy(false) }
}
