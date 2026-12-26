// Project instructions (AGENTS.md files) found in a policy connection's work folders.
// The owner reads each file here as plain text and decides whether its text may be sent to the client as project
// instructions. This is separate from file and command access: no decision here changes what the agent may touch or run.
// Nothing is stored in the browser; every view is read from the server again.
import { T, num, count, full } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, consent, facts, noteBox } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { attempt, consented, closeButton, backButton, loadFailed, uncertain, unknownResult, applied } from './connection.js'
import { harnessWhere } from './sync.js'

// ---------- reading ----------

const unreadable = () => new OperatorError(T('프로젝트 지침 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The project instructions are not recognized. Check the Ilson version.'), 'protocol')

// Any status but "ok" is a refusal: no decision was saved.
const REFUSED = {
  changed: ['파일이나 저장된 결정이 바뀌었습니다. 아무것도 저장되지 않았습니다. 목록을 다시 읽었으니 다시 확인하세요.',
    'The file or the saved decision changed. Nothing was saved. The list was read again: check it again.'],
  inactive: ['활성 연결이 아닙니다. 닫고 새로고침해 연결 상태를 확인하세요.', 'The connection is not active. Close this and refresh to check its state.'],
  invalid: ['요청을 받아들이지 않았습니다. 아무것도 저장되지 않았습니다. 목록을 다시 읽었으니 다시 확인하세요.',
    'The request was not accepted. Nothing was saved. The list was read again: check it again.'],
  _: ['처리하지 못했습니다. 아무것도 저장되지 않았습니다. 목록을 다시 읽었으니 다시 확인하세요.',
    'It could not be handled. Nothing was saved. The list was read again: check it again.'],
}
async function step(name, input) {
  const value = await call('connection', name, input)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unreadable()
  if (value.status === 'ok') return value
  const status = typeof value.status === 'string' && value.status ? value.status : 'invalid'
  throw new OperatorError(T(...(REFUSED[status] ?? REFUSED._)), status)
}

const STATES = ['pending', 'allow', 'ignore']
function parseItems(v) {
  if (!Array.isArray(v.items) || typeof v.harness !== 'boolean') throw unreadable()
  const seen = new Set(), items = []
  for (const x of v.items) {
    if (!x || typeof x.id !== 'string' || !x.id || seen.has(x.id) || typeof x.path !== 'string' || !x.path ||
      !STATES.includes(x.state) || !Number.isFinite(x.updated)) throw unreadable()
    seen.add(x.id)
    items.push({ id: x.id, path: x.path, state: x.state, updated: x.updated })
  }
  // Waiting ones first, then allowed, then ignored; the newest first within each.
  const automatic = Array.isArray(v.automatic) ? v.automatic.filter(x => typeof x === 'string' && x) : []
  return { harness: v.harness, automatic, items: items.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || b.updated - a.updated) }
}
// text null: the file is gone or can no longer be read. Only its saved decision can be cleared.
function parsePreview(v) {
  if ((typeof v.text !== 'string' && v.text !== null) || typeof v.path !== 'string' || !STATES.includes(v.state) ||
    typeof v.revision !== 'string' || !v.revision || typeof v.harness !== 'boolean') throw unreadable()
  return { harness: v.harness, text: v.text, path: v.path, state: v.state, revision: v.revision }
}

// ---------- wording ----------

const stateText = state => ({ pending: T('확인 대기', 'Waiting'), allow: T('허용됨', 'Allowed'), ignore: T('무시됨', 'Ignored') })[state]
const stateTone = state => ({ pending: 'warn', allow: 'ok', ignore: 'muted' })[state]
const stateBadge = state => h('span', { class: 'badge ' + stateTone(state) }, stateText(state))

// A tools-only connection receives no project instructions, whatever was decided here.
const toolsOnly = () => T('이 연결은 ‘도구만’을 쓰므로 지금은 프로젝트 지침이 전달되지 않습니다. ',
  'This connection uses “Tools only”, so no project instructions are sent now. ') + harnessWhere()

// What allowing does, and what it leaves alone. Shown next to the decision; the list says the main point in its intro.
const effects = () => [
  T('허용하면 이 파일의 텍스트가 프로젝트 지침으로 이 연결의 클라이언트에 전달됩니다.',
    'Allowing sends this file\'s text to this connection\'s client as project instructions.'),
  T('허용한 지침은 다음에 해당 위치에서 작업할 때 전달합니다. 같은 세션에서는 반복을 줄입니다.',
    'Approved instructions are included with subsequent work here. Ilson avoids repeating them in the same session.'),
  T('‘하네스 사용’ 방식인 연결에만 전달합니다.', 'They are sent only to connections that use the harness.'),
  T('파일 내용이 바뀌면 보내기 전에 다시 확인을 받습니다.',
    'If the file\'s contents change, you are asked again before it is sent.'),
  T('파일·명령 권한과 스크립트 실행은 바뀌지 않습니다. 지침을 따른 요청도 지금의 권한과 승인 규칙을 그대로 거칩니다.',
    'File and command access and script execution do not change. Requests that follow the instructions still go through the current access and approval rules.'),
  T('‘정책 편집…’에서 설정한 지침 자동 적용은 그대로 유지됩니다.',
    'Automatic instructions configured under “Edit policy…” stay in effect.'),
]
const effectList = () => h('ul', { class: 'guidance-effects' }, effects().map(line => h('li', null, line)))

// ---------- showing untrusted text ----------

// Characters that change how text reads without showing up: direction controls, zero-width and other invisible
// characters, and control characters other than tab, line feed and carriage return. They are shown as visible markers.
const HIDDEN_RANGES = [[0x0, 0x8], [0xB, 0xC], [0xE, 0x1F], [0x7F, 0x9F], [0xAD, 0xAD], [0x34F, 0x34F], [0x61C, 0x61C], [0x115F, 0x1160],
  [0x17B4, 0x17B5], [0x180B, 0x180F], [0x200B, 0x200F], [0x2028, 0x202E], [0x2060, 0x206F], [0x3164, 0x3164], [0xFE00, 0xFE0F],
  [0xFEFF, 0xFEFF], [0xFFA0, 0xFFA0], [0xFFF9, 0xFFFB], [0xE0000, 0xE007F]]
const BIDI_RANGES = [[0x61C, 0x61C], [0x200E, 0x200F], [0x202A, 0x202E], [0x2066, 0x2069]]
const escape = n => '\\u{' + n.toString(16) + '}'
const charClass = (ranges, flags) => new RegExp('[' + ranges.map(([a, b]) => a === b ? escape(a) : escape(a) + '-' + escape(b)).join('') + ']', flags)
const HIDDEN = charClass(HIDDEN_RANGES, 'gu')
const BIDI = charClass(BIDI_RANGES, 'u')
const hex = c => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
function marked(text) {
  const out = []
  let at = 0
  for (const m of text.matchAll(HIDDEN)) {
    if (m.index > at) out.push(text.slice(at, m.index))
    out.push(h('mark', { title: T('보이지 않는 문자', 'Invisible character') }, '⟨' + hex(m[0]) + '⟩'))
    at = m.index + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}
const hiddenCount = text => (text.match(HIDDEN) ?? []).length

// A warning only: a name or a long random-looking value that may be a key, token or password.
const SECRET = /(pass(?:word|wd)?\s*[:=]|secret\s*[:=]|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|bearer\s+[\w.~+/-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.)/i

function warnings(text) {
  const hidden = hiddenCount(text)
  const out = []
  if (hidden) out.push(noteBox((BIDI.test(text) ?
    T('글자 방향을 바꾸는 문자가 들어 있습니다. 보이는 순서와 실제 순서가 다를 수 있습니다. ', 'It contains characters that change text direction: what you see may not be the real order. ') : '') +
    T(`보이지 않는 문자 ${num(hidden)}개를 ⟨U+XXXX⟩로 표시했습니다. 의도하지 않은 문자라면 허용하지 마세요.`,
      `${count(hidden, 'invisible character is', 'invisible characters are')} shown as ⟨U+XXXX⟩. Do not allow it if you did not expect them.`), 'danger'))
  if (SECRET.test(text)) out.push(noteBox(T('비밀번호, 토큰이나 키로 보이는 값이 있습니다. 허용하면 이 값도 클라이언트에 전달됩니다.',
    'It seems to hold a password, token or key. Allowing sends that value to the client too.'), 'warn'))
  return out
}
const sizeText = text => {
  const lines = text ? text.split('\n').length : 0
  return T(`${num(lines)}줄 · ${num(text.length)}자`, `${count(lines, 'line', 'lines')} · ${count(text.length, 'character', 'characters')}`)
}

// ---------- the sheet ----------

// Resolves to true when a decision was saved (or may have been), so the caller reads the count again.
export async function openGuidance(key) {
  const s = sheet({ title: T('프로젝트 지침', 'Project instructions'), wide: true })
  s.dialog.classList.add('guidance-sheet')
  s.target(key)
  let items = [], automatic = [], harness = true, current = null, sequence = 0, view = 'list'
  const done = () => { s.result = true }

  // Reads the list. A reply that arrives after a newer read is dropped.
  async function read() {
    const seq = ++sequence
    const r = await attempt(s, T('프로젝트 지침을 읽는 중…', 'Reading the project instructions…'),
      async () => parseItems(await step('inspect', { action: 'guidance', key })))
    return seq === sequence ? r : { stale: true }
  }

  async function load(message, kind) {
    const r = await read()
    if (r.stale) return
    if (r.error) return failed(r.error)
    ;({ items, automatic, harness } = r.value)
    list(message, kind)
  }

  function failed(error) {
    view = 'error'
    current = null
    if (error?.code === 'inactive') {
      s.onRefresh = () => load()
      s.show([noteBox(T('활성 연결에서만 프로젝트 지침을 확인할 수 있습니다. 닫고 새로고침해 연결 상태를 확인하세요.',
        'Project instructions can be checked only on an active connection. Close this and refresh to check the connection state.'), 'warn')],
      [spacer(), closeButton(s, 'primary')])
      return s.say(errorText(error), 'error')
    }
    loadFailed(s, () => load())
    s.say(errorText(error), 'error')
  }

  // ----- the list -----

  function list(message, kind) {
    view = 'list'
    current = null
    s.onRefresh = () => load()
    s.title(T('프로젝트 지침', 'Project instructions'))
    const waiting = items.filter(x => x.state === 'pending').length
    const intro = h('p', { class: 'sub' }, T('작업 폴더에서 찾은 AGENTS.md 파일입니다. 하나를 골라 내용을 읽은 뒤, 클라이언트에 보낼지 정하세요. 파일·명령 권한과는 별개입니다.',
      'AGENTS.md files found in the work folders. Choose one, read it, then decide whether the client receives it. This is separate from file and command access.'))
    const sent = h('p', { class: 'hint' }, T('허용한 파일은 그 폴더에서 일할 때 결과와 함께 전달됩니다. 내용이 바뀌면 다시 묻습니다.',
      'An allowed file comes with the results when work happens in its folder. If it changes, you are asked again.'))
    const auto = automatic.length ? h('section', { class: 'sheet-section', 'aria-labelledby': 'guidance-auto-h' },
      h('h3', { id: 'guidance-auto-h' }, T('자동 적용 중', 'Applied automatically')),
      h('ul', { class: 'list-plain' }, automatic.map(path => h('li', { class: 'mono' }, marked(path)))),
      h('p', { class: 'hint' }, T('파일이 있으면 연결할 때 최신 내용을 확인 없이 보냅니다. ‘정책 편집…’에서 끌 수 있습니다.',
        'If the file is there, its latest text is sent on connecting, without asking you. Turn this off under “Edit policy…”.'))) : null
    const body = !items.length ? h('div', { class: 'empty' }, h('strong', null, T('찾은 프로젝트 지침이 없습니다.', 'No project instructions were found.')),
      h('span', null, T('에이전트가 그 폴더에서 일할 때 찾은 AGENTS.md가 여기에 나타납니다.',
        'AGENTS.md files show up here once an agent works in their folder.'))) :
      h('ul', { class: 'option-list list-plain guidance-list', 'aria-label': T('프로젝트 지침 파일', 'Project instruction files') }, items.map(x =>
        h('li', null, h('button', { type: 'button', class: 'option' + (x.state === 'pending' ? ' waiting' : ''), 'data-fk': 'guidance:' + x.id,
          on: { click: () => review(x) } },
        h('span', null,
          h('span', { class: 'option-title' }, stateBadge(x.state), ' ', h('span', { class: 'mono' }, marked(x.path))),
          h('span', { class: 'option-text' }, T('변경 ', 'Changed ') + full(x.updated)))))))
    s.show([intro, sent, harness ? null : noteBox(toolsOnly(), 'info'), auto, body], [closeButton(s), spacer(),
      button(T('다시 읽기', 'Read again'), '', () => load(), { 'data-fk': 'guidance-reload', title: T('새로고침 (F5)', 'Refresh (F5)') })])
    s.say(message ?? (waiting ? T(`확인 대기 ${num(waiting)}건  ·  고른 파일만 처리합니다.`, `${count(waiting, 'file', 'files')} waiting  ·  Only the one you choose is handled.`) :
      T('목록을 읽었습니다.', 'The list was read.')), kind)
  }

  // ----- one file -----

  // Reads the file's current text and revision, then shows it with the decisions that fit its state.
  async function review(x, message, kind) {
    current = x
    view = 'loading'
    const seq = ++sequence
    const r = await attempt(s, T('파일을 읽는 중…', 'Reading the file…'),
      async () => parsePreview(await step('preview', { action: 'guidance', key, id: x.id })))
    if (seq !== sequence || current !== x) return
    if (r.error) {
      if (r.error?.code === 'inactive') return failed(r.error)
      return load(errorText(r.error), 'error')
    }
    const p = r.value
    // The ID now points at another file: never decide on what was not shown.
    if (p.path !== x.path) return load(T('파일 경로가 바뀌었습니다. 아무것도 저장되지 않았습니다. 다시 골라 확인하세요.',
      'The file path changed. Nothing was saved. Choose it again and check it.'), 'error')
    show(x, p, message, kind)
  }

  function show(x, p, message, kind) {
    view = 'review'
    // F5 reads the file again; the box is cleared.
    s.onRefresh = () => review(x, T('다시 읽었습니다. 확인란을 다시 체크하세요.', 'Read again. Check the box again.'))
    s.title(T('프로젝트 지침 확인', 'Check project instructions'))
    const missing = p.text === null
    const head = h('div', { class: 'review-head' },
      h('span', { class: 'unapplied' }, T('확인 · 아직 저장되지 않음', 'Check · not saved yet')),
      h('strong', { class: 'mono' }, marked(p.path)),
      h('span', { class: 'sub' }, stateBadge(p.state), '  ', p.state === 'allow' ? (p.harness ? T('지금 클라이언트에 전달되는 지침입니다.', 'The client receives this file now.') : toolsOnly()) :
        p.state === 'ignore' ? T('지금 클라이언트에 전달되지 않습니다.', 'The client does not receive this file now.') :
          T('아직 클라이언트에 전달되지 않습니다. 결정을 기다립니다.', 'The client does not receive this file yet. It waits for your decision.')))
    const info = facts([
      [T('파일', 'File'), h('span', { class: 'mono' }, marked(p.path))],
      [T('변경', 'Changed'), full(x.updated)],
      [T('크기', 'Size'), missing ? null : sizeText(p.text)],
    ])
    const back = backButton(() => list())
    const forget = gate(button(T('저장된 결정 지우기', 'Clear saved decision'), missing ? 'primary' : 'quiet', () => decide(x, p, 'forget'), { 'data-fk': 'guidance-forget',
      title: T('허용이나 무시 결정을 지웁니다. 다음에 파일을 발견하면 다시 확인을 요청합니다.', 'Clears the allow or ignore decision. The file will be listed again when next discovered.') }),
    !missing && p.state === 'pending' ? T('저장된 결정이 없습니다.', 'There is no saved decision.') : null)

    if (missing) {
      s.show([head,
        noteBox(T('파일이 없거나 더 이상 읽을 수 없습니다. 내용은 클라이언트에 전달되지 않습니다. 남은 결정만 지울 수 있습니다.',
          'The file is gone or can no longer be read. Its text is not sent to the client. Only the remaining decision can be cleared.'), 'warn'),
        info], [back, spacer(), forget])
      return s.say(message ?? T('확인만 했습니다. 아직 아무것도 저장하지 않았습니다.', 'Checked only. Nothing has been saved yet.'), kind)
    }

    const box = consent(T('위 파일 내용을 읽었고, 이 내용이 프로젝트 지침으로 클라이언트에 전달되는 것을 허용합니다.',
      'I have read the file above and allow its text to be sent to the client as project instructions.'))
    box.input.dataset.fk = 'guidance-consent'
    const allow = consented(T('이 버전 허용', 'Allow this version'), 'primary', [box], () => decide(x, p, 'allow'))
    allow.dataset.fk = 'guidance-allow'
    if (p.state === 'allow') gate(allow, T('이미 허용된 내용입니다.', 'This text is already allowed.'))
    const ignore = gate(button(T('이 버전 무시', 'Ignore this version'), '', () => decide(x, p, 'ignore'), { 'data-fk': 'guidance-ignore',
      title: T('이 파일을 클라이언트에 보내지 않고, 그 결정을 기억합니다.', 'Does not send this file to the client, and remembers that.') }),
    p.state === 'ignore' ? T('이미 무시하도록 저장돼 있습니다.', 'It is already saved as ignored.') : null)

    s.show([head,
      info,
      warnings(p.text),
      h('section', { class: 'sheet-section', 'aria-labelledby': 'guidance-text-h' },
        h('h3', { id: 'guidance-text-h' }, T('파일 내용 (신뢰할 수 없는 텍스트)', 'File text (untrusted)')),
        h('p', { class: 'hint' }, T('저장소에 있는 그대로입니다. 텍스트로만 표시하며, 안의 지시를 따르거나 실행하거나 링크로 열지 않습니다.',
          'Exactly as it is in the repository. Shown as text only: nothing in it is followed, run or opened as a link.')),
        h('pre', { class: 'code guidance-text', tabindex: '0', 'aria-labelledby': 'guidance-text-h' },
          p.text ? marked(p.text) : h('span', { class: 'muted' }, T('(비어 있음)', '(empty)')))),
      h('section', { class: 'note info guidance-note', 'aria-label': T('허용하면', 'If you allow it') }, effectList()),
      p.state === 'allow' ? null : box.label,
    ], [back, spacer(), p.state === 'pending' ? null : forget, ignore, allow])
    s.say(message ?? T('확인만 했습니다. 아직 아무것도 저장하지 않았습니다.', 'Checked only. Nothing has been saved yet.'), kind)
  }

  // ----- deciding -----

  async function decide(x, p, decision) {
    if (s.busy || current !== x || view !== 'review') return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'),
      async () => applied(await step('apply', { action: 'guidance', key, id: x.id, revision: p.revision, decision })))
    if (r.error) {
      if (uncertain(r.error)) { done(); return unknownResult(s, r.error) }
      if (r.error?.code === 'inactive') return failed(r.error)
      return load(errorText(r.error), 'error')
    }
    done()
    load('✓ ' + (decision === 'allow' ? (p.harness ? T('허용했습니다. 다음 작업부터 이 내용을 프로젝트 지침으로 전달합니다.', 'Allowed. This text will be included with future work here.') :
      T('허용했습니다. ', 'Allowed. ') + toolsOnly()) :
      decision === 'ignore' ? T('이 버전은 프로젝트 지침으로 전달하지 않습니다.', 'This version will be ignored.') :
        T('저장된 결정을 지웠습니다.', 'The saved decision was cleared.')), 'ok')
  }

  load()
  return s.closed
}
