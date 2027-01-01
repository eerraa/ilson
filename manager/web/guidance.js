// The AGENTS.md files that go along with the results of a policy connection. They are sent without asking; here the owner
// sees which ones, reads their text and leaves single files out. No choice here changes what the agent may touch or run.
// Nothing is stored in the browser; every view is read from the server again.
import { T, num, count, full } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, spacer, noteBox } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { attempt, closeButton, loadFailed, unsettled, applied } from './sheet-steps.js'
import { untrustedText } from './untrusted-text.js'
import { harnessWhere } from './sync.js'

const unreadable = () => new OperatorError(T('지침 목록 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The list of instructions is not recognized. Check the Ilson version.'), 'protocol')
// Any status but "ok" is a refusal: nothing was saved.
const REFUSED = {
  changed: ['목록이 바뀌었습니다. 다시 읽었으니 다시 골라 주세요.', 'The list changed. It was read again: choose again.'],
  inactive: ['에이전트 정책이 켜진 활성 연결이 아닙니다. 닫고 새로고침하세요.', 'This is not an active connection with an agent policy. Close this and refresh.'],
  _: ['처리하지 못했습니다. 아무것도 저장되지 않았습니다.', 'It could not be handled. Nothing was saved.'],
}
async function step(name, input) {
  const value = await call('connection', name, { action: 'guidance', ...input })
  if (value?.status === 'ok') return value
  if (typeof value?.status !== 'string') throw unreadable()
  throw new OperatorError(T(...(REFUSED[value.status] ?? REFUSED._)), value.status)
}
function parseList(v) {
  if (!Array.isArray(v.items) || typeof v.harness !== 'boolean' || !v.items.every(x => typeof x?.id === 'string' && typeof x.path === 'string' &&
    typeof x.send === 'boolean' && typeof x.readable === 'boolean' && (x.changed === null || Number.isFinite(x.changed)))) throw unreadable()
  return v
}

// ---------- showing untrusted text ----------

const { marked, hiddenCount, hasBidi } = untrustedText()

// A warning only: a name or a long random-looking value that may be a key, token or password.
const SECRET = /(pass(?:word|wd)?\s*[:=]|secret\s*[:=]|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|bearer\s+[\w.~+/-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.)/i

function warnings(text) {
  const hidden = hiddenCount(text)
  const out = []
  if (hidden) out.push(noteBox((hasBidi(text) ?
    T('글자 방향을 바꾸는 문자가 들어 있습니다. 보이는 순서와 실제 순서가 다를 수 있습니다. ', 'It contains characters that change text direction: what you see may not be the real order. ') : '') +
    T(`보이지 않는 문자 ${num(hidden)}개를 ⟨U+XXXX⟩로 표시했습니다.`,
      `${count(hidden, 'invisible character is', 'invisible characters are')} shown as ⟨U+XXXX⟩.`), 'danger'))
  if (SECRET.test(text)) out.push(noteBox(T('비밀번호, 토큰이나 키로 보이는 값이 있습니다. 이 값도 함께 전달됩니다.',
    'It seems to hold a password, token or key. That value is sent too.'), 'warn'))
  return out
}

// ---------- the sheet ----------

const unsendable = () => T('비었거나 32 KiB를 넘거나 링크이거나 작업 폴더 밖에 있습니다.', 'It is empty, larger than 32 KiB, a link or outside the work folders.')

export async function openGuidance(key) {
  const s = sheet({ title: T('전달되는 지침', 'Instructions sent'), wide: true })
  s.dialog.classList.add('guidance-sheet')
  let list = null
  // The text of each file on show, by ID.
  const texts = new Map()

  async function load(message, kind) {
    const r = await attempt(s, T('지침을 읽는 중…', 'Reading the instructions…'), async () => {
      const next = parseList(await step('inspect', { key }))
      // The texts on show are read again with it.
      const open = await Promise.all(next.items.filter(x => x.readable && texts.has(x.id)).map(async x => [x.id, (await step('preview', { key, id: x.id })).text]))
      return { next, open }
    })
    if (r.error) return loadFailed(s, () => load())
    list = r.value.next
    texts.clear()
    for (const [id, text] of r.value.open) if (typeof text === 'string') texts.set(id, text)
    draw()
    s.say(message ?? T(`파일 ${num(list.items.length)}개`, count(list.items.length, 'file', 'files')), kind)
  }

  function draw() {
    s.onRefresh = () => load()
    s.show([
      h('p', { class: 'sub' }, T('에이전트가 일하는 위치에 적용되는 AGENTS.md입니다. 묻지 않고 작업 결과와 함께 보내며, 내용이 바뀌면 다시 보냅니다.',
        'The AGENTS.md files that apply where the agent works. They go along with its results without asking you, and again when they change.')),
      h('p', { class: 'hint' }, T('보내지 않기로 한 파일은 내용이 바뀌어도 보내지 않고, 따르지 말라고 알립니다. 파일과 명령 권한은 그대로입니다.',
        'A file you leave out stays out when it changes, and the agent is told not to follow it. File and command access stay the same.')),
      list.harness ? null : noteBox(T('이 연결은 ‘도구만’을 쓰므로 지금은 아무 지침도 보내지 않습니다. ', 'This connection uses “Tools only”, so no instructions are sent now. ') + harnessWhere(), 'info'),
      list.items.length ? h('ul', { class: 'guidance-list list-plain', 'aria-label': T('지침 파일', 'Instruction files') }, list.items.map(row)) :
        h('div', { class: 'empty' }, h('strong', null, T('아직 찾은 지침이 없습니다.', 'No instructions were found yet.')),
          h('span', null, T('에이전트가 일하는 폴더에 AGENTS.md가 있으면 여기에 나타납니다.', 'An AGENTS.md shows up here once an agent works in its folder.'))),
    ], [button(T('다시 읽기', 'Read again'), 'quiet', s.onRefresh, { 'data-fk': 'guidance-reload', title: T('새로고침 (F5)', 'Refresh (F5)') }), spacer(), closeButton(s, 'primary')])
  }

  const state = x => !x.send ? h('span', { class: 'badge muted' }, T('보내지 않음', 'Not sent')) :
    !x.readable ? h('span', { class: 'badge warn' }, T('보낼 수 없음', 'Cannot be sent')) :
      list.harness ? h('span', { class: 'badge ok' }, T('보냄', 'Sent')) : null

  function row(x) {
    const text = texts.get(x.id), open = texts.has(x.id)
    return h('li', { class: x.send ? null : 'off' },
      h('div', { class: 'guidance-row' },
        h('div', { class: 'guidance-file' }, h('span', { class: 'mono' }, marked(x.path)),
          h('span', { class: 'small' }, state(x), ' ', x.changed === null ? T('지금은 파일이 없습니다.', 'The file is not there now.') : T('변경 ', 'Changed ') + full(x.changed),
            x.changed !== null && !x.readable ? '  ·  ' + unsendable() : null)),
        h('div', { class: 'row-actions' },
          x.readable ? button(open ? T('내용 접기', 'Hide text') : T('내용 보기', 'Show text'), 'small quiet', () => show(x), { 'data-fk': 'guidance-text:' + x.id, 'aria-expanded': String(open) }) : null,
          button(x.send ? T('보내지 않기', 'Do not send') : T('다시 보내기', 'Send again'), 'small', () => choose(x), { 'data-fk': 'guidance-send:' + x.id }))),
      open ? [warnings(text), h('pre', { class: 'code guidance-text', tabindex: '0', 'aria-label': x.path, 'data-fk': 'guidance-pre:' + x.id }, marked(text))] : null)
  }

  async function show(x) {
    if (texts.delete(x.id)) return draw()
    const r = await attempt(s, T('파일을 읽는 중…', 'Reading the file…'), () => step('preview', { key, id: x.id }), true)
    if (r.error) return load(errorText(r.error), 'error')
    // It was changed or removed a moment ago.
    if (typeof r.value.text !== 'string') return load(T('지금은 이 파일을 읽을 수 없습니다.', 'This file cannot be read now.'), 'error')
    texts.set(x.id, r.value.text)
    draw()
    s.say('')
  }

  async function choose(x) {
    const send = !x.send
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), async () => applied(await step('apply', { key, id: x.id, send })))
    if (r.error) return unsettled(s, r.error) || load(errorText(r.error), 'error')
    await load(send ? T('이제 이 파일을 보냅니다.', 'This file is sent from now on.') : T('이제 이 파일을 보내지 않습니다.', 'This file is no longer sent.'), 'ok')
  }

  load()
  return s.closed
}
