// DOM helpers. Text always goes in as text nodes: no HTML strings, no inline handlers or styles.
import { T, time } from './i18n.js'

export const $ = id => document.getElementById(id)
export const bus = new EventTarget()
// Ask the shell to show a screen, optionally with a filter: go('activity', { connection, agent }).
export const go = (tab, detail = {}) => bus.dispatchEvent(new CustomEvent('go', { detail: { ...detail, tab } }))

const SAFE_URL = /^(?:https?:|ms-settings:|blob:)/i
const PROPERTIES = new Set(['checked', 'value', 'disabled', 'hidden', 'readOnly', 'selected', 'indeterminate'])
export function h(tag, props, ...children) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class') el.className = value
    else if (key === 'text') el.textContent = value
    else if (key === 'on') for (const [type, listener] of Object.entries(value)) el.addEventListener(type, listener)
    else if (PROPERTIES.has(key)) el[key] = value
    else if (key === 'href') { if (SAFE_URL.test(value)) el.setAttribute('href', value) }
    else if (/^on/i.test(key) || key === 'style' || key === 'srcdoc') throw new Error('Unsafe attribute ' + key)
    else el.setAttribute(key, value === true ? '' : String(value))
  }
  add(el, children)
  return el
}
function add(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === '') continue
    if (Array.isArray(child)) add(el, child)
    else if (typeof child === 'function') add(el, [child()])
    else el.append(child instanceof Node ? child : String(child))
  }
}

const PATHS = {
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7',
  warn: 'M12 4l9 16H3zM12 10v4M12 17v.5',
  plus: 'M12 5v14M5 12h14',
  power: 'M12 3v8M6.3 6.6a8 8 0 1 0 11.4 0',
  pause: 'M9 5v14M15 5v14',
  play: 'M8 5l11 7-11 7z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  back: 'M15 6l-6 6 6 6',
  exit: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l-4-4 4-4M6 12h10',
  trash: 'M5 7h14M10 11v6M14 11v6M7 7l1 12h8l1-12M9 7V4h6v3',
  stop: 'M7 7h10v10H7z',
  key: 'M14 10a4 4 0 1 0-1.2 2.8L20 20M17 17l2-2',
}
export function icon(name, size = 18) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, class: 'ic', 'aria-hidden': 'true', focusable: 'false' }))
    svg.setAttribute(k, String(v))
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', PATHS[name])
  svg.append(path)
  return svg
}

export function button(label, kind, onClick, props = {}) {
  const el = h('button', { type: 'button', class: ('btn ' + (kind ?? '')).trim(), ...props }, label)
  if (onClick) el.addEventListener('click', onClick)
  return el
}

// A control that cannot be used now stays focusable and says why, to the mouse, keyboard and screen readers.
// Its own title comes back once it can be used.
const titles = new WeakMap()
export function gate(el, why) {
  if (why) {
    if (el.dataset.why === undefined) titles.set(el, el.title)
    el.setAttribute('aria-disabled', 'true')
    el.title = why
    el.dataset.why = why
  } else {
    el.removeAttribute('aria-disabled')
    if (el.dataset.why === undefined) return el
    delete el.dataset.why
    if (titles.get(el)) el.title = titles.get(el)
    else el.removeAttribute('title')
  }
  return el
}
document.addEventListener('click', event => {
  const el = event.target instanceof Element ? event.target.closest('[aria-disabled="true"]') : null
  if (!el) return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (el.dataset.why) near(el).say(el.dataset.why, 'info')
}, true)
// What a control tells its owner stands in the line of its window, or else in that of the screen. kind 'info': an answer to what was just done.
export const near = el => stack.find(s => s.dialog.contains(el)) ?? { note: $('note'), say: setNote }

const errorPrefix = () => T('오류: ', 'Error: ')
export function say(el, text, kind = '') {
  if (!el) return
  const error = kind === 'error'
  el.textContent = error && text && !text.startsWith(errorPrefix()) ? errorPrefix() + text : text ?? ''
  el.classList.toggle('error', error)
  el.classList.toggle('ok', kind === 'ok')
  el.setAttribute('aria-live', error ? 'assertive' : 'polite')
}
export const setNote = (text, kind) => say($('note'), text, kind)
// How reading a screen went, and what it says. The line is about the screen on show: once the owner has gone to another one, nothing is
// told. note: the text of a success is shown too. The text of a failure goes with the next success; any other note stays.
let failure = null
export function tellRead(screen, ok, text, note = false) {
  if ($('panel-' + screen).hidden) return
  const el = $('stamp')
  el.textContent = ok ? time(Date.now()) + T('  갱신', '  updated') : T('갱신 실패', 'Update failed')
  el.classList.toggle('error', !ok)
  if (!ok) setNote(text, 'error')
  else if (note && text || failure !== null && $('note').textContent === failure) setNote(text)
  failure = ok ? null : $('note').textContent
}
let working = 0
export function busy(on) {
  working = Math.max(0, working + (on ? 1 : -1))
  $('busy').hidden = working === 0
}

// ---------- drawing again ----------

// What a person is in the middle of holds a redraw back until it is done: a press, which would lose its control between the pointer
// going down and the click (the space bar works on key up, so it is one too), a word that an input method still puts together, and a
// drop-down list that is open. It is drawn right after that, from the state as it is then: what a container shows is therefore handed
// over as a function wherever it is drawn by itself. A press alone never holds back a window, as its steps must change at once. In one
// that waits to be drawn it is still for what is on show, so that stays until the press is over.
let pressed = null, pressedAt = 0, composing = null, later = 0
const held = new Map() // what waits to be drawn → how
const listOpen = el => CSS.supports('selector(:open)') && (el.matches('select:open') || !!el.querySelector('select:open'))
const engaged = whole => !!composing && composing.isConnected && whole.contains(composing) || listOpen(whole) ||
  !!pressed && pressed.isConnected && Date.now() - pressedAt < 10000 && whole.contains(pressed) && (held.has(whole) || !!whole.closest('[role="tabpanel"]'))
// Draws what stands together, all of it at once: now, or when the person is done there. Tells whether it was now, and draw() whether it is late.
export function whenFree(whole, draw, late = false) {
  if (engaged(whole)) {
    held.set(whole, draw)
    // A drop-down list tells nobody when it closes.
    clearTimeout(later)
    later = setTimeout(catchUp, 200)
    return false
  }
  held.delete(whole)
  draw(late)
  return true
}
const catchUp = () => { for (const [whole, draw] of [...held]) whenFree(whole, draw, true) }
// After the click that follows a release.
const soon = () => { if (held.size) setTimeout(catchUp) }
document.addEventListener('pointerdown', event => {
  const el = pressed = event.target instanceof Element ? event.target : null
  pressedAt = Date.now()
  // A drop-down list that opened takes the release. From then on it holds the redraw itself.
  setTimeout(() => { if (el && pressed === el && listOpen(el)) pressed = null })
}, true)
document.addEventListener('keydown', event => {
  if (event.key !== ' ' || event.repeat || !(event.target instanceof Element) || !event.target.matches('button, summary, [type="checkbox"], [type="radio"]')) return
  pressed = event.target
  pressedAt = Date.now()
}, true)
document.addEventListener('keyup', event => { if (event.key === ' ') release() }, true)
document.addEventListener('compositionstart', event => { composing = event.target }, true)
document.addEventListener('compositionend', () => { composing = null; soon() }, true)
function release() {
  pressed = null
  soon()
}
// A native drop-down list may take the pointerup: a changed value ends the press too.
for (const type of ['pointerup', 'pointercancel', 'change', 'input']) document.addEventListener(type, release, true)
window.addEventListener('blur', release)

// The control the keyboard was on last, also when it lost that without the owner going elsewhere: locked while its own action runs, or
// drawn again. It is owed the focus until the owner goes elsewhere.
let owed = null
const focused = () => document.activeElement === document.body ? owed : document.activeElement
document.addEventListener('focusin', event => { owed = event.target }, true)
document.addEventListener('pointerdown', () => { owed = null }, true)
document.addEventListener('click', () => { owed = focused() }, true)
function focusOn(el) {
  if (!el) return
  el.focus({ preventScroll: true })
  owed = el
}

// How a part of a container is known again once that is drawn anew: by the name it has (data-fk), or by what it is and says. Of several
// alike, by which one it is.
const CONTROLS = 'button, a, input, select, textarea, summary, [tabindex]'
const said = el => el.dataset.fk ?? el.tagName + ' ' + (el.getAttribute('aria-label') ?? (el.labels?.[0] ?? el).textContent)
function parts(container, selector, name = said) {
  const found = new Map(), times = new Map()
  for (const el of container.querySelectorAll(selector)) {
    const key = name(el), n = (times.get(key) ?? 0) + 1
    times.set(key, n)
    found.set(key + ' ' + n, el)
  }
  return found
}
const keyIn = (found, el) => [...found].find(entry => entry[1] === el)?.[0]

// What a redraw must leave as it is. Each of these looks at a container before and returns what puts that back after.
const drawnOpen = new WeakMap()
const KEEP = [
  // What was unfolded or folded, unless what is drawn now begins otherwise than before.
  function folds(container) {
    const all = () => parts(container, 'details > summary'), before = new Map([...all()].map(([key, { parentElement: fold }]) => [key, [fold.open, drawnOpen.get(fold)]]))
    return () => {
      for (const [key, { parentElement: fold }] of all()) {
        const [open, began] = before.get(key) ?? []
        drawnOpen.set(fold, fold.open)
        if (began === fold.open) fold.open = open
      }
    }
  },
  // The keyboard, with the cursor and what is marked in a text box.
  function focus(container) {
    const el = focused()
    if (!(el instanceof HTMLElement)) return () => {}
    const key = container.contains(el) && keyIn(parts(container, CONTROLS), el), { value, selectionStart: start, selectionEnd: end, selectionDirection: way } = el
    return () => {
      const next = container.contains(el) ? el : key && parts(container, CONTROLS).get(key)
      if (!next) return
      focusOn(next)
      if (Number.isInteger(start) && next.value === value) next.setSelectionRange(start, end, way)
    }
  },
  // A box with its own scroll bar, as long as it shows the same. A list with rows ([data-row]) stays at the row being read, also when newer
  // rows came in above it. At its top it shows the newest.
  function boxes(container) {
    const at = (box, row) => row.getBoundingClientRect().top - box.getBoundingClientRect().top
    const all = () => parts(container, '*', el => [el.closest('[data-row]')?.dataset.row, el.tagName, el.className].join(' '))
    if (![...container.querySelectorAll('*')].some(el => el.scrollTop || el.scrollLeft)) return () => {}
    const before = [...all()].filter(([, el]) => el.scrollTop || el.scrollLeft).map(([key, box]) => {
      const row = [...box.querySelectorAll('[data-row]')].find(row => at(box, row) >= 0)
      return { key, top: box.scrollTop, left: box.scrollLeft, text: box.textContent, row: row?.dataset.row, at: row && at(box, row) }
    })
    return () => {
      const now = all()
      for (const k of before) {
        const box = now.get(k.key), row = box && k.row && [...box.querySelectorAll('[data-row]')].find(row => row.dataset.row === k.row)
        if (!row && box?.textContent !== k.text) continue
        box.scrollLeft = k.left
        box.scrollTop = k.top
        if (row && k.top) box.scrollTop += at(box, row) - k.at
      }
    }
  },
  // The page around it and its own scroll bar.
  function place(container) {
    const x = window.scrollX, y = window.scrollY, top = container.scrollTop
    return () => {
      container.scrollTop = top
      window.scrollTo(x, y)
    }
  },
  // Text marked with the mouse, say to copy it: the same words, nearest to where they were.
  function marked(container) {
    const now = getSelection()
    if (now.isCollapsed || !container.contains(now.anchorNode) || !container.contains(now.focusNode)) return () => {}
    const range = now.getRangeAt(0), text = range.toString(), before = document.createRange()
    before.selectNodeContents(container)
    before.setEnd(range.startContainer, range.startOffset)
    const was = before.toString().length
    return () => {
      const parts = [], walk = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
      let all = '', best = -1
      while (walk.nextNode()) {
        parts.push([all.length, walk.currentNode])
        all += walk.currentNode.data
      }
      for (let i = all.indexOf(text); i >= 0; i = all.indexOf(text, i + 1)) if (best < 0 || Math.abs(i - was) < Math.abs(best - was)) best = i
      if (best < 0 || !text) return
      const [from, start] = parts.findLast(([at]) => at <= best), [to, end] = parts.findLast(([at]) => at < best + text.length)
      now.setBaseAndExtent(start, best - from, end, best + text.length - to)
    }
  },
]

// Replaces what a container shows. What a person is doing there goes on: see KEEP. A control whose words change has a name (data-fk).
function replace(container, ...nodes) {
  const back = KEEP.map(keep => keep(container))
  container.replaceChildren()
  add(container, nodes)
  for (const put of back) put()
}
export const render = (container, ...nodes) => { whenFree(container, () => replace(container, ...nodes)) }

// Static page text: Korean in the markup, English in data-en, data-en-label (aria-label) and data-en-title.
export function translateStatic(korean) {
  document.documentElement.lang = korean ? 'ko' : 'en'
  for (const [en, ko, apply] of [
    ['en', 'ko', (el, v) => { el.textContent = v }],
    ['enLabel', 'koLabel', (el, v) => el.setAttribute('aria-label', v)],
    ['enTitle', 'koTitle', (el, v) => { el.title = v }],
  ]) {
    const attr = 'data-' + en.replace(/[A-Z]/g, c => '-' + c.toLowerCase())
    for (const el of document.querySelectorAll('[' + attr + ']')) {
      if (el.dataset[ko] === undefined) {
        el.dataset[ko] = en === 'en' ? el.textContent : en === 'enLabel' ? el.getAttribute('aria-label') ?? '' : el.title
      }
      apply(el, korean ? el.dataset[ko] : el.dataset[en])
    }
  }
}

// ---------- modal sheets ----------

const stack = []
export const modalOpen = () => stack.length > 0
export const topSheet = () => stack.at(-1)
export const sheets = () => [...stack]

// Escape asks the window on top to close. Never the browser: at the second press in a row it closes a dialog whatever that says, also one
// that is working or holds what was typed.
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || !stack.length) return
  event.preventDefault()
  if (!event.repeat) topSheet().request()
})

// For a press that opens another program: until that has answered, the same press does not count again. A window needs none of this. It is
// there at once and waits for its answers itself.
const opening = new Set()
export async function once(name, action) {
  if (opening.has(name)) return
  opening.add(name)
  busy(true)
  try { await action() } finally {
    opening.delete(name)
    busy(false)
  }
}

// Takes the keyboard back later to where it is now. A redraw may have replaced that control: then to its successor, else to the
// selected tab, so it never ends on the page body.
export function comeBack() {
  const now = () => document.activeElement === document.body ? null : document.activeElement
  const from = now(), area = from?.closest('[role="tabpanel"], dialog'), key = area && keyIn(parts(area, CONTROLS), from)
  const shown = el => !!el && el.isConnected && !el.closest('[inert], [hidden]') && el.getClientRects().length > 0
  return () => {
    // The browser or the caller already placed it (for example on another screen's tab), or the control works and is owed it.
    if (shown(now()) || shown(owed)) return
    if (stack.length) return void stack.at(-1).dialog.querySelector('h2')?.focus()
    focusOn([from, key && parts(area, CONTROLS).get(key), document.querySelector('[role="tab"][aria-selected="true"]')].find(shown))
  }
}

let sequence = 0
// Buttons rest this long after a window changed by itself, so a press meant for what stood there before does not count for the new.
// Close (sheet-steps.js) always works.
const SETTLE = 1000, RESTING = ':is(.sheet-actions, .connect-request) .btn:not([data-fk="close"])'
// guard: async () => boolean, asked before closing (for example to discard a draft).
export function sheet({ title, target, wide = false, guard = null } = {}) {
  const id = 'sheet-' + ++sequence
  const heading = h('h2', { id, tabindex: '-1' }, title)
  const closer = h('button', { type: 'button', class: 'icon-btn', 'aria-label': T('닫기', 'Close'), title: T('닫기 (Esc)', 'Close (Esc)') }, icon('close'))
  const targetLine = h('div', { class: 'sheet-target', hidden: !target }, target ?? '')
  const body = h('div', { class: 'sheet-body' })
  const note = h('p', { class: 'sheet-note', 'aria-live': 'polite' })
  const actions = h('div', { class: 'sheet-actions' })
  const dialog = h('dialog', { class: 'sheet' + (wide ? ' wide' : ''), 'aria-labelledby': id, closedby: 'none' },
    h('header', { class: 'sheet-head' }, heading, closer), targetLine, body, h('footer', { class: 'sheet-foot' }, note, actions))
  let resolve, resting = 0, shown, turn = 0, lift = 0, foot = []
  // How far the window stands above the middle of the screen, as far as there is room.
  const raise = by => {
    lift = by
    dialog.style.translate = `0 ${Math.max(-dialog.offsetTop, Math.min(dialog.offsetTop, -lift))}px`
  }
  const back = comeBack()
  function bottom(buttons) {
    replace(actions, foot = buttons)
    if (s.busy) for (const el of actions.querySelectorAll('button')) el.disabled = true
  }
  const s = {
    dialog, body, note, actions, guard, busy: false, unsure: null, onRefresh: null, result: undefined,
    closed: new Promise(r => { resolve = r }),
    title(text) { heading.textContent = text },
    target(text) { targetLine.textContent = text ?? ''; targetLine.hidden = !text },
    // The buttons below stay where they are however long this line gets: the window grows upwards for it. unsure: what is said while it is
    // not known what the last press did (sheet-steps.js). It stands for every line without a kind, as those are only about the step on show.
    say(text, kind) {
      if (s.unsure && !s.busy && !kind) [text, kind] = [s.unsure(), 'error']
      const end = () => dialog.offsetTop + dialog.offsetHeight, before = end()
      say(note, text, kind)
      raise(lift + end() - before)
    },
    setBusy(on) {
      if (on && dialog.contains(document.activeElement)) owed = document.activeElement
      if (on) turn++
      s.busy = on
      body.inert = on
      dialog.classList.toggle('is-busy', on)
      for (const el of actions.querySelectorAll('button')) el.disabled = on
      closer.disabled = on
      if (on) return
      if (dialog.contains(owed)) focusOn(owed)
      // The step that follows may have no such control. Then the title gets the focus.
      setTimeout(() => { if (topSheet() === s && !s.busy && document.activeElement === document.body) heading.focus() })
    },
    async request() {
      if (s.busy) { s.say(T('처리 중입니다. 끝난 뒤 닫을 수 있습니다.', 'Working on it. You can close this when it finishes.')); return }
      if (s.guard && !(await s.guard())) return
      s.close()
    },
    close(result) {
      if (!dialog.isConnected) return
      if (result !== undefined) s.result = result
      dialog.close()
      dialog.remove()
      stack.splice(stack.indexOf(s), 1)
      // After the caller's redraw, which runs once the result resolves.
      setTimeout(() => {
        back()
        if (!stack.length) bus.dispatchEvent(new Event('closed'))
      })
      resolve(s.result)
    },
    settle() {
      clearTimeout(resting)
      dialog.classList.add('settling')
      resting = setTimeout(() => dialog.classList.remove('settling'), SETTLE)
    },
    // Replaces the body and the buttons, always both at once, as a button is for what stands above it. A step that is drawn again stays
    // where it was scrolled to; another one starts at its top. It is the same one while the title and the buttons are, or else by the name
    // it is given.
    show(nodes, buttons = [], step) {
      const now = whenFree(dialog, late => {
        const before = shown
        bottom(buttons)
        shown = step ?? [heading, ...actions.querySelectorAll('button')].map(el => el.textContent).join('\n')
        replace(body, nodes)
        // The next press may still be meant for what stood there until now.
        if (late) s.settle()
        if (shown === before) return
        turn++
        body.scrollTop = 0
        raise(0)
      })
      // An answer for the step before comes too late all the same.
      if (!now && step !== shown) turn++
    },
    // The buttons again, as what is typed or ticked changes what they say or allow. A window that waits to be drawn does that itself.
    buttons() { if (!held.has(dialog)) bottom(foot) },
    // For what a window reads by itself, while its steps and presses go on. Taken when it is asked for, it tells whether the answer still
    // belongs here: nothing was done since, and the same step is on show.
    still() {
      const mine = turn
      return () => mine === turn && !s.busy && dialog.isConnected
    },
    // Where the keyboard begins in a step, unless the owner has it elsewhere in this window by now.
    begin(el) {
      const now = document.activeElement
      if (!dialog.contains(now) || now === heading) el.focus()
    },
  }
  closer.addEventListener('click', () => s.request())
  dialog.addEventListener('click', event => {
    if (dialog.matches('.settling') && event.target.closest(RESTING)) event.stopPropagation()
  }, true)
  document.body.append(dialog)
  stack.push(s)
  dialog.showModal()
  heading.focus()
  return s
}
// One step of a window that goes on by itself (connect.css): now, done or later. A number stands in front, or a check.
export const stepCard = (state, title, aside, ...body) => h('li', { class: 'connect-step ' + state, 'aria-current': state === 'now' ? 'step' : null },
  h('div', { class: 'connect-head' }, h('h3', null, title,
    h('span', { class: 'sr' }, state === 'done' ? T(' (끝남)', ' (done)') : state === 'later' ? T(' (다음 단계)', ' (later)') : '')), aside),
  body.some(Boolean) ? h('div', { class: 'connect-body' }, body) : null)
export const spacer = () => h('span', { class: 'spacer' })
// What is one click away: an explanation, or what is rarely needed.
export const fold = (label, ...body) => h('details', { class: 'more fold' }, h('summary', null, label), h('div', { class: 'fold-body' }, body))

// Confirmation with the focus on Cancel. Enter never runs the action by itself.
export function confirmBox({ title, body, verb, danger = false, cancel }) {
  const s = sheet({ title })
  const no = button(cancel ?? T('취소', 'Cancel'), 'quiet', () => s.close(false))
  const yes = button(verb, danger ? 'danger-filled' : 'primary', () => s.close(true))
  s.show([body].flat().map(line => typeof line === 'string' ? h('p', { class: 'pre-line' }, line) : line), [no, spacer(), yes])
  no.focus()
  return s.closed.then(value => value === true)
}

export function consent(text, danger = false) {
  const input = h('input', { type: 'checkbox' })
  const label = h('label', { class: 'check consent' + (danger ? ' danger' : '') }, input, h('span', null, text))
  return { label, input }
}
export function check(text, props = {}) {
  const input = h('input', { type: 'checkbox', ...props })
  return { label: h('label', { class: 'check' }, input, h('span', null, text)), input }
}
export function facts(pairs) {
  const dl = h('dl', { class: 'facts' })
  for (const [term, value] of pairs) if (value !== null && value !== undefined && value !== false) dl.append(h('dt', null, term), h('dd', null, value))
  return dl
}
export const noteBox = (text, kind = '') => h('p', { class: ('note pre-line ' + kind).trim() }, text)
// A single input, select or textarea is wrapped in its label. A row that also holds buttons is not: a label around
// a button would make clicks on the row's text hit the button or the input in browser-specific ways. Its caption
// is a separate label tied to the row's first control by id.
let fieldSequence = 0
export function field(label, control, hint) {
  const note = hint ? h('span', { class: 'hint' }, hint) : null
  if (control instanceof Element && control.matches('input, select, textarea')) return h('label', { class: 'field' }, h('span', null, label), control, note)
  const target = control instanceof Element ? control.querySelector('input, select, textarea') : null
  if (target && !target.id) target.id = 'field-' + ++fieldSequence
  return h('div', { class: 'field' }, h(target ? 'label' : 'span', { class: 'field-label', for: target?.id }, label), control, note)
}

// The clipboard holds one text, so only the button for that one says "Copied", also when it is drawn again. A later copy takes that back,
// and so does another screen.
let copied = null, uncopied = () => {}
export function forgetCopy() {
  uncopied()
  uncopied = () => {}
  copied = null
}
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text) } catch { return false }
  forgetCopy()
  copied = text
  return true
}
// A copy button that shows success on itself and a failure in the nearest status line. copy() copies without a press and
// only returns whether it worked. name: what a screen reader calls it where several have the same label.
export function copyButton(text, label = T('복사', 'Copy'), name) {
  const show = done => {
    if (done) uncopied = () => show(false)
    el.classList.toggle('copied', done)
    if (name && !done) el.setAttribute('aria-label', name)
    else el.removeAttribute('aria-label')
    el.replaceChildren(icon(done ? 'check' : 'copy', 16), done ? T('복사했습니다', 'Copied') : label)
  }
  const el = button(null, 'small', async () => {
    const at = near(el), trouble = T('클립보드를 사용할 수 없습니다. 직접 선택해 복사하세요.', 'The clipboard is not available. Select the text and copy it yourself.')
    if (!await el.copy()) at.say(trouble, 'info')
    else if (at.note.textContent === trouble) at.say('')
  }, { 'data-fk': 'copy:' + text })
  el.copy = async () => {
    const done = await copyText(text)
    if (done) show(true)
    return done
  }
  show(text === copied)
  return el
}
