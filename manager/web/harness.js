// What the two working modes give an agent, step by step, and the guide text that goes along with the harness.
// The comparison is shown for the global default (Settings) and for one connection (sync.js). The owner can replace the
// guide with their own text; it is saved for every connection that uses the harness.
import { T, num } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, noteBox, confirmBox, go } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { attempt, loadFailed, uncertain, unknownResult } from './connection.js'

const REFUSED = {
  changed: ['다른 창에서 안내문이 바뀌었습니다. 저장하지 않았습니다. 지금 안내문을 아래에서 확인한 뒤 다시 저장하세요.',
    'The guide was changed in another window. Nothing was saved. Check the current guide below, then save again.'],
  too_long: ['안내문이 너무 깁니다. 저장하지 않았습니다.', 'The guide is too long. Nothing was saved.'],
  empty: ['안내문이 비어 있습니다. 저장하지 않았습니다.', 'The guide is empty. Nothing was saved.'],
  invalid: ['저장할 수 없는 문자가 있습니다. 저장하지 않았습니다.', 'It contains characters that cannot be saved. Nothing was saved.'],
  uninitialized: ['서버를 한 번 시작한 뒤 안내문을 고칠 수 있습니다.', 'The guide can be changed after the server has started once.'],
  _: ['안내문을 처리하지 못했습니다. 저장하지 않았습니다.', 'The guide could not be handled. Nothing was saved.'],
}
async function step(name, input) {
  const v = await call('harnessGuide', name, input)
  if (v?.status !== 'ok') throw new OperatorError(T(...(REFUSED[v?.status] ?? REFUSED._)), v?.status ?? 'protocol')
  if (typeof v.text !== 'string' || typeof v.builtin !== 'string' || typeof v.fixed !== 'string' || typeof v.custom !== 'boolean' ||
    typeof v.baseline !== 'string' || !Number.isInteger(v.limit)) throw new OperatorError(T('안내문 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
    'The guide is not recognized. Check the Ilson version.'), 'protocol')
  return v
}
export const readGuide = () => step('inspect')

// ---------- the comparison ----------

const added = (...content) => h('span', { class: 'flow-added' }, h('span', { class: 'flow-plus', 'aria-hidden': 'true' }, '+'), h('span', null, content))

// `on` marks the mode in effect; null while it is unknown. `custom` tells whether the owner wrote the guide.
export function harnessFlow(on, custom, nowText) {
  const head = (active, text) => h('th', { scope: 'col', class: active ? 'now' : null }, h('span', { class: 'flow-mode' }, text,
    active ? h('span', { class: 'badge ok' }, nowText) : null))
  const cell = (active, label, ...content) => h('td', { class: active ? 'now' : null }, h('span', { class: 'flow-label' }, label), content)
  const tools = T('도구만', 'Tools only'), harness = T('하네스 사용', 'Use the harness')
  const row = (when, left, right) => h('tr', null, h('th', { scope: 'row' }, when), cell(on === false, tools, left), cell(on === true, harness, right))
  const same = (when, text) => h('tr', { class: 'same' }, h('th', { scope: 'row' }, when), h('td', { colspan: '2' },
    h('strong', null, T('같음', 'Same')), ' ', text))
  return h('table', { class: 'harness-flow' },
    h('caption', null, T('도구만 쓸 때와 하네스를 쓸 때의 차이', 'How tools only and the harness differ')),
    h('thead', null, h('tr', null, h('td', null), head(on === false, tools), head(on === true, harness))),
    h('tbody', null,
      row(T('1. 연결할 때', '1. On connecting'), T('도구와 권한 안내를 받습니다.', 'Gets the tools and their access rules.'),
        [T('도구와 권한 안내를 받습니다.', 'Gets the tools and their access rules.'), added(h('strong', null, T('안내문', 'The guide')), T('도 받습니다.', ' comes with them.'))]),
      row(T('2. 폴더에서 일할 때', '2. Working in a folder'), T('AGENTS.md가 있어도 알려 주지 않습니다. 에이전트가 스스로 찾아야 합니다.', 'Hears nothing about an AGENTS.md. The agent has to find it.'),
        [added(h('strong', null, T('허용한 AGENTS.md', 'AGENTS.md files you allowed')), T('의 내용을 결과와 함께 받습니다.', ' come with the results.')),
          added(T('검토를 기다리는 파일이 있으면 그렇다고 듣습니다.', 'Is told when a file waits for your review.'))]),
      same(T('3. 고치고 실행할 때', '3. Editing and running'), T('도구, 권한, 추론 수준이 바뀌지 않습니다.', 'Tools, access and reasoning effort do not change.')),
      custom ? row(T('4. 확인하고 마칠 때', '4. Checking and finishing'), T('에이전트가 정합니다.', 'The agent decides.'),
        added(T('내가 쓴 안내문의 방식을 따르도록 부탁받습니다.', 'Is asked to follow what you wrote in the guide.'))) :
        same(T('4. 확인하고 마칠 때', '4. Checking and finishing'), T('무엇을 얼마나 확인할지 에이전트가 정합니다.', 'The agent decides what to check and how much.'))))
}

// What the harness does not do, in plain view next to what it does.
export const harnessLimits = () => h('p', { class: 'hint' }, T('하네스는 에이전트에게 부탁하는 글입니다. 따랐는지 일손이 확인하지는 않습니다. 끝낸 결과를 새 작업자에게 넘기는 일은 일손이 아니라 마당에서 정합니다: 이 PC 설정 → Dot → 완료 후 인계.',
  'The harness is what the agent is asked to do. Ilson does not check whether it was followed. Handing a finished result to a new worker is set in Madang, not in Ilson: This PC settings → Dot → Handover when done.'))
// When a saved change reaches a client. Shown before and after saving.
export const guideReach = () => T('이미 연결된 클라이언트는 도구를 새로고침하거나 다시 연결한 뒤 받습니다.', 'A client that is already connected gets this after it refreshes its tools or reconnects.')
export const modeReach = () => T('이미 연결된 클라이언트에는 도구를 새로고침하거나 다시 연결한 뒤 반영됩니다.', 'A client that is already connected follows a change here after it refreshes its tools or reconnects.')

// The exact text, so that the difference is not only described.
export function guideBlock(on, guide, error, onEdit) {
  const editable = guide ? null : error ? errorText(error) : T('확인 중…', 'Checking…')
  return h('section', { class: 'harness-guide', 'aria-labelledby': 'harness-guide-h' },
    h('div', { class: 'toolbar' }, h('h3', { id: 'harness-guide-h', class: 'grow' }, T('안내문', 'The guide'), ' ',
      guide ? h('span', { class: 'badge ' + (guide.custom ? 'warn' : 'muted') }, guide.custom ? T('내가 고침', 'Your text') : T('기본', 'Built in')) : null),
    gate(button(T('안내문 고치기…', 'Edit the guide…'), 'small', onEdit, { 'data-fk': 'harness-guide-edit' }), editable)),
    guide ? h('pre', { class: 'code guide-text', tabindex: '0', 'aria-labelledby': 'harness-guide-h' }, guide.text) : h('p', { class: 'hint' }, editable),
    guide && !guide.custom ? h('p', { class: 'hint' }, T('뜻: 프로젝트를 고치기 전에 맨 위 폴더부터 손댈 폴더까지 있는 AGENTS.md를 모두 읽고 따르세요. 서로 다르면 더 안쪽 폴더의 것을 따릅니다.',
      'This is all the built-in guide says. How to work is left to the agent.')) : null,
    h('p', { class: 'hint' }, on === false ? T('지금은 ‘도구만’이라 이 글을 보내지 않습니다. ', 'Not sent now, because the mode is “Tools only”. ') : null,
      T('프로젝트마다 다른 규칙은 그 폴더의 AGENTS.md에 적고 연결의 ‘프로젝트 지침’에서 허용하세요.', 'Put rules for a single project in its AGENTS.md and allow it under “Project instructions” of the connection.'),
      ' ', button(T('연결과 권한 →', 'Connections and access →'), 'small quiet', () => go('access'), { 'data-fk': 'harness-projects' })))
}

// ---------- the editor ----------

// Resolves to true when the guide was saved (or may have been), so the caller reads it again.
export async function openGuide() {
  let guide = null, area = null
  const dirty = () => !!guide && !!area && area.value.trim() !== guide.text
  const s = sheet({ title: T('안내문 고치기', 'Edit the guide'), wide: true, guard: async () => !dirty() || confirmBox({
    title: T('고친 내용을 버릴까요?', 'Discard your changes?'), body: T('저장하지 않은 안내문이 사라집니다.', 'The text you have not saved will be lost.'),
    verb: T('버리기', 'Discard'), danger: true, cancel: T('계속 고치기', 'Keep editing') }) })

  async function load(text, message, kind) {
    const r = await attempt(s, null, readGuide)
    if (r.error) return r.error.code === 'uninitialized' ? s.show([noteBox(errorText(r.error), 'warn')], [spacer(), button(T('닫기', 'Close'), 'primary', () => s.close())]) : loadFailed(s, () => load(text))
    guide = r.value
    edit(text ?? guide.text, message, kind)
  }

  function edit(text, message, kind) {
    s.onRefresh = null
    const count = h('span', { class: 'hint', id: 'guide-count' })
    const save = button(T('저장', 'Save'), 'primary', () => apply(area.value), { 'data-fk': 'guide-save' })
    const reset = gate(button(T('기본으로 되돌리기', 'Return to the built-in guide'), 'quiet', async () => {
      if (await confirmBox({ title: T('기본 안내문으로 되돌릴까요?', 'Return to the built-in guide?'), body: T('내가 쓴 안내문은 지워집니다.', 'The text you wrote is deleted.'),
        verb: T('되돌리기', 'Return'), danger: true, cancel: T('취소', 'Cancel') })) apply(null)
    }, { 'data-fk': 'guide-reset' }), guide.custom ? null : T('이미 기본 안내문입니다.', 'It is the built-in guide already.'))
    area = h('textarea', { id: 'guide-area', rows: '10', spellcheck: 'false', 'aria-describedby': 'guide-count guide-help', 'data-fk': 'guide-area' })
    area.value = text
    const sync = () => {
      const n = area.value.trim().length
      count.textContent = T(`${num(n)} / ${num(guide.limit)}자`, `${num(n)} / ${num(guide.limit)} characters`)
      count.classList.toggle('error-text', n > guide.limit)
      gate(save, !n ? T('안내문을 적으세요.', 'Write the guide first.') : n > guide.limit ? T('글자 수를 줄이세요.', 'Shorten the text.') : dirty() ? null : T('바뀐 내용이 없습니다.', 'Nothing has changed.'))
    }
    area.addEventListener('input', sync)
    s.show([
      h('p', { class: 'sub' }, T('일하는 순서, 확인 방법, 보고 방식처럼 에이전트에게 바라는 것을 적으세요. 하네스를 쓰는 모든 연결이 받습니다.',
        'Write what you want from the agent: the order of work, how to check, how to report. Every connection that uses the harness receives it.'), ' ', guideReach()),
      message ? noteBox(message, kind) : null,
      h('div', { class: 'field' }, h('label', { for: 'guide-area' }, T('안내문', 'The guide')), area, count),
      h('div', { class: 'guide-help', id: 'guide-help' },
        h('p', { class: 'hint' }, h('strong', null, T('예: ', 'Examples: ')), T('“고치기 전에 계획을 세 줄로 알려 주세요.” · “끝내기 전에 관련 시험을 돌리세요.” · “바꾼 파일과 남은 문제만 보고하세요.”',
          '“Tell me your plan in three lines before you change anything.” · “Run the related tests before you finish.” · “Report only the changed files and open problems.”')),
        h('p', { class: 'hint' }, T('기본 문장을 지우면 AGENTS.md를 찾아 읽으라는 부탁도 빠집니다.', 'If you delete the built-in sentence, the request to look for AGENTS.md goes with it.'))),
      h('details', { class: 'fold' }, h('summary', { 'data-fk': 'guide-fixed' }, T('앞에 늘 붙는 안전 안내', 'The safety note that always comes first')),
        h('pre', { class: 'code guide-text' }, guide.fixed), h('p', { class: 'hint' }, T('연결할 때 안내문 앞에 붙습니다. 고칠 수 없습니다.', 'Sent before the guide on connecting. It cannot be changed.'))),
      noteBox(T('안내문은 부탁이며 강제가 아닙니다. 파일·명령 권한은 바뀌지 않습니다. 에이전트의 서비스로 보내지는 글이니 비밀을 적지 마세요.',
        'The guide is a request, not a lock. File and command access do not change. It is sent to the agent\'s service, so keep secrets out of it.'), 'info'),
    ], [button(T('닫기', 'Close'), 'quiet', () => s.request()), reset, spacer(), save])
    sync()
    s.say('')
  }

  async function apply(text) {
    if (s.busy) return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), () => step('apply', { text, baseline: guide.baseline }))
    if (r.error) {
      if (r.error.code === 'changed') return load(text ?? undefined, errorText(r.error), 'warn')
      if (uncertain(r.error)) { s.result = true; return unknownResult(s, r.error) }
      return
    }
    s.close(true)
  }

  load()
  return s.closed
}
