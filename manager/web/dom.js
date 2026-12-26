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
  const note = el.closest('dialog')?.querySelector('.sheet-note') ?? $('note')
  if (el.dataset.why) say(note, el.dataset.why)
}, true)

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
export function setStamp(ok) {
  const el = $('stamp')
  el.textContent = ok ? time(Date.now()) + T('  갱신', '  updated') : T('갱신 실패', 'Update failed')
  el.classList.toggle('error', !ok)
}
let working = 0
export function busy(on) {
  working = Math.max(0, working + (on ? 1 : -1))
  $('busy').hidden = working === 0
}

// A screen redrawn between pointerdown and click would swap the pressed control and lose the click.
// Such a redraw is skipped; after the release the shell draws the screen again from its current state.
// Sheets are never held back: their steps must change at once.
let pressed = null, pressedAt = 0, skipped = false
document.addEventListener('pointerdown', event => {
  pressed = event.target instanceof Node ? event.target : null
  pressedAt = Date.now()
}, true)
function release() {
  pressed = null
  if (!skipped) return
  skipped = false
  // After the click that follows the release.
  setTimeout(() => bus.dispatchEvent(new CustomEvent('redraw')))
}
// A native drop-down list may take the pointerup: a changed value ends the press too.
for (const type of ['pointerup', 'pointercancel', 'change', 'input']) document.addEventListener(type, release, true)
window.addEventListener('blur', release)
const holding = container => !!pressed && pressed.isConnected && Date.now() - pressedAt < 10000 &&
  container.contains(pressed) && !!container.closest('[role="tabpanel"]')

// Replace a container's content, keeping keyboard focus on the same logical control ([data-fk]) and the scroll position.
export function render(container, ...nodes) {
  if (holding(container)) { skipped = true; return }
  const active = document.activeElement
  const key = active instanceof HTMLElement && container.contains(active) ? active.dataset.fk : undefined
  const x = window.scrollX, y = window.scrollY, top = container.scrollTop
  container.replaceChildren()
  add(container, nodes)
  if (key) [...container.querySelectorAll('[data-fk]')].find(el => el.dataset.fk === key)?.focus({ preventScroll: true })
  container.scrollTop = top
  window.scrollTo(x, y)
}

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
let sequence = 0
// guard: async () => boolean, asked before closing (for example to discard a draft).
export function sheet({ title, target, wide = false, guard } = {}) {
  const id = 'sheet-' + ++sequence
  const heading = h('h2', { id, tabindex: '-1' }, title)
  const closer = h('button', { type: 'button', class: 'icon-btn', 'aria-label': T('닫기', 'Close'), title: T('닫기 (Esc)', 'Close (Esc)') }, icon('close'))
  const targetLine = h('div', { class: 'sheet-target', hidden: !target }, target ?? '')
  const body = h('div', { class: 'sheet-body' })
  const note = h('p', { class: 'sheet-note', 'aria-live': 'polite' })
  const actions = h('div', { class: 'sheet-actions' })
  const dialog = h('dialog', { class: 'sheet' + (wide ? ' wide' : ''), 'aria-labelledby': id },
    h('header', { class: 'sheet-head' }, heading, closer), targetLine, body, h('footer', { class: 'sheet-foot' }, note, actions))
  let resolve
  // Focus goes back where it was when the sheet closes. A redraw may have replaced that control: then its
  // successor with the same data-fk, else the selected tab, so the keyboard never lands on the page body.
  const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
  const openerKey = opener?.dataset.fk
  const openerPanel = opener?.closest('[role="tabpanel"], dialog')
  function restoreFocus() {
    // The browser or the caller already placed focus (for example on another screen's tab): leave it.
    const now = document.activeElement
    if (now && now !== document.body && now.isConnected) return
    if (stack.length) return void stack.at(-1).dialog.querySelector('h2')?.focus()
    const shown = el => !!el && el.isConnected && !el.closest('[inert], [hidden]') && el.getClientRects().length > 0
    const same = openerKey && openerPanel?.isConnected ? [...openerPanel.querySelectorAll('[data-fk]')].find(el => el.dataset.fk === openerKey) : null
    const target = [opener, same, document.querySelector('[role="tab"][aria-selected="true"]')].find(shown)
    target?.focus({ preventScroll: true })
  }
  const s = {
    dialog, body, note, actions, busy: false, onRefresh: null, result: undefined,
    closed: new Promise(r => { resolve = r }),
    title(text) { heading.textContent = text },
    target(text) { targetLine.textContent = text ?? ''; targetLine.hidden = !text },
    say(text, kind) { say(note, text, kind) },
    setBusy(on) {
      s.busy = on
      body.inert = on
      dialog.classList.toggle('is-busy', on)
      for (const el of actions.querySelectorAll('button')) el.disabled = on
      closer.disabled = on
    },
    async request() {
      if (s.busy) { s.say(T('처리 중입니다. 끝난 뒤 닫을 수 있습니다.', 'Working on it. You can close this when it finishes.')); return }
      if (guard && !(await guard())) return
      s.close()
    },
    close(result) {
      if (!dialog.isConnected) return
      if (result !== undefined) s.result = result
      dialog.close()
      dialog.remove()
      stack.splice(stack.indexOf(s), 1)
      // After the caller's redraw, which runs once the result resolves.
      setTimeout(() => { if (!document.querySelector('#gate:not([hidden])')) restoreFocus() })
      resolve(s.result)
    },
    // Replace the body and the action row in one step.
    show(nodes, buttons = []) {
      render(body, nodes)
      actions.replaceChildren()
      add(actions, buttons)
      body.scrollTop = 0
    },
  }
  closer.addEventListener('click', () => s.request())
  dialog.addEventListener('cancel', event => { event.preventDefault(); s.request() })
  document.body.append(dialog)
  stack.push(s)
  dialog.showModal()
  heading.focus()
  return s
}
export const spacer = () => h('span', { class: 'spacer' })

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

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch { return false }
}
// A copy button that reports in the nearest status line.
export function copyButton(text, label = T('복사', 'Copy')) {
  return button([icon('copy', 16), label], 'small', async event => {
    const note = event.currentTarget.closest('dialog')?.querySelector('.sheet-note') ?? $('note')
    say(note, await copyText(text) ? T('복사했습니다.', 'Copied.') : T('클립보드를 사용할 수 없습니다. 직접 선택해 복사하세요.',
      'The clipboard is not available. Select the text and copy it yourself.'), '')
  })
}
