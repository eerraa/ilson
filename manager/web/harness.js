// What the two working modes give an agent, step by step, and the guide text that goes along with the harness.
// The comparison is shown for the global default (Settings) and for one connection (sync.js). The owner can replace the
// guide with their own text; it is saved for every connection that uses the harness.
import { T, num } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, noteBox, confirmBox, go } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { attempt, closeButton, discardBox, keptText, loadFailed, uncertain, unsettled } from './sheet-steps.js'

const REFUSED = {
  changed: ['그사이 다른 창에서 안내문이 바뀌어 저장하지 않았습니다. 지금 저장된 글을 보여 줍니다.',
    'Not saved: the guide was changed in another window meanwhile. The text saved now is shown.'],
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

// `on` marks the mode in effect, `custom` tells whether the owner wrote the guide. Both are null while unknown.
export function harnessFlow(on, custom, nowText) {
  const head = (active, text) => h('th', { scope: 'col', class: active ? 'now' : null }, h('span', { class: 'flow-mode' }, text,
    active ? h('span', { class: 'badge ok' }, nowText) : null))
  const cell = (active, label, ...content) => h('td', { class: active ? 'now' : null }, h('span', { class: 'flow-label' }, label), content)
  const tools = T('도구만', 'Tools only'), harness = T('하네스 사용', 'Use the harness')
  const row = (when, left, right) => h('tr', null, h('th', { scope: 'row' }, when), cell(on === false, tools, left), cell(on === true, harness, right))
  const both = (when, ...content) => h('tr', { class: 'same' }, h('th', { scope: 'row' }, when), h('td', { colspan: '2' }, content))
  const same = text => [h('strong', null, T('같음', 'Same')), ' ', text]
  const finishing = T('4. 확인하고 마칠 때', '4. Checking and finishing'), usual = same(T('무엇을 얼마나 확인할지 에이전트가 정합니다.', 'The agent decides what to check and how much.'))
  return h('table', { class: 'harness-flow' },
    h('caption', null, T('도구만 쓸 때와 하네스를 쓸 때의 차이', 'How tools only and the harness differ')),
    h('thead', null, h('tr', null, h('td', null), head(on === false, tools), head(on === true, harness))),
    h('tbody', null,
      row(T('1. 연결할 때', '1. On connecting'), T('도구와 권한 안내를 받습니다.', 'Gets the tools and their access rules.'),
        [T('도구와 권한 안내를 받습니다.', 'Gets the tools and their access rules.'), added(h('strong', null, T('안내문', 'The guide')), T('도 받습니다.', ' comes with them.'))]),
      row(T('2. 폴더에서 일할 때', '2. Working in a folder'), T('AGENTS.md가 있어도 알려 주지 않습니다. 에이전트가 스스로 찾아야 합니다.', 'Hears nothing about an AGENTS.md. The agent has to find it.'),
        added(h('strong', null, T('그 폴더에 적용되는 AGENTS.md', 'The AGENTS.md files for that folder')), T('의 내용을 결과와 함께 받습니다. 에이전트 정책이 꺼진 연결에는 보내지 않습니다.',
          ' come with the results. They are not sent to a connection whose agent policy is off.'))),
      both(T('3. 고치고 실행할 때', '3. Editing and running'), same(T('도구, 권한, 추론 수준이 바뀌지 않습니다.', 'Tools, access and reasoning effort do not change.'))),
      custom ? row(finishing, T('에이전트가 정합니다.', 'The agent decides.'),
        added(T('내가 쓴 안내문의 방식을 따르도록 부탁받습니다.', 'Is asked to follow what you wrote in the guide.'))) :
        // Until the guide is known the row has the height of the usual answer, so that nothing below it moves.
        both(finishing, custom === null ? h('span', { class: 'flow-unknown' }, h('span', null, T('안내문에 따라 다릅니다.', 'It depends on the guide.')), h('span', { 'aria-hidden': 'true' }, usual)) : usual)))
}

// What the harness does not do, in plain view next to what it does.
export const harnessLimits = () => h('p', { class: 'hint' }, T('하네스는 에이전트에게 부탁하는 글입니다. 따랐는지 일손이 확인하지는 않습니다. 끝난 결과를 다른 작업자가 확인하게 할지는 일손이 아니라 마당에서 정합니다: 이 PC 설정 → Dot → 완료 후 확인.',
  'The harness is what the agent is asked to do. Ilson does not check whether it was followed. Whether another worker checks a finished result is set in Madang, not in Ilson: This PC settings → Dot → Check when done.'))
// When a saved change reaches a client. Shown before and after saving.
export const guideReach = () => T('이미 연결된 클라이언트도 다음 작업부터 받습니다. 도구를 새로고침하지 않아도 됩니다.', 'A client that is already connected gets this from its next task on, without refreshing its tools.')
export const modeReach = () => T('이미 연결된 클라이언트에도 다음 작업부터 반영됩니다. 도구를 새로고침하지 않아도 됩니다.', 'A client that is already connected follows a change here from its next task on, without refreshing its tools.')

const guideBadge = guide => h('span', { class: 'badge ' + (guide.custom ? 'warn' : 'muted') }, guide.custom ? T('내가 고침', 'Your text') : T('기본', 'Built in'))
// The exact text, so that the difference is not only described.
export function guideBlock(on, guide, error, onEdit) {
  const editable = guide ? null : error ? errorText(error) : T('확인 중…', 'Checking…')
  return h('section', { class: 'harness-guide', 'aria-labelledby': 'harness-guide-h' },
    h('div', { class: 'toolbar' }, h('h3', { id: 'harness-guide-h', class: 'grow' }, T('안내문', 'The guide'), ' ',
      guide ? guideBadge(guide) : null),
    gate(button(T('안내문 고치기…', 'Edit the guide…'), 'small', onEdit, { 'data-fk': 'harness-guide-edit' }), editable)),
    guide ? h('pre', { class: 'code guide-text', tabindex: '0', 'aria-labelledby': 'harness-guide-h' }, guide.text) : h('p', { class: 'hint' }, editable),
    guide && !guide.custom ? h('p', { class: 'hint' }, T('뜻: 프로젝트를 고치기 전에 맨 위 폴더부터 손댈 폴더까지 있는 AGENTS.md를 모두 읽고 따르세요. 서로 다르면 더 안쪽 폴더의 것을 따릅니다.',
      'This is all the built-in guide says. How to work is left to the agent.')) : null,
    h('p', { class: 'hint' }, on === false ? T('지금은 ‘도구만’이라 이 글을 보내지 않습니다. ', 'Not sent now, because the mode is “Tools only”. ') : null,
      T('프로젝트마다 다른 규칙은 그 폴더의 AGENTS.md에 적으세요. 저절로 전달됩니다. 보내지 않을 파일은 연결의 ‘전달되는 지침’에서 고릅니다.', 'Put rules for a single project in its AGENTS.md. They are sent without asking you. To leave a file out, use “Instructions sent” on the connection.'),
      ' ', button(T('연결과 권한 →', 'Connections and access →'), 'small quiet', () => go('access'), { 'data-fk': 'harness-projects' })))
}

// ---------- the editor ----------

// Resolves to { guide, saved }: the guide as last read here, null once a save got no clear answer, and whether this window saved it.
export async function openGuide() {
  let guide, other = false, sure = true
  const area = h('textarea', { id: 'guide-area', rows: '10', spellcheck: 'false', 'aria-describedby': 'guide-count guide-help', 'data-fk': 'guide-area', on: { input: () => sync() } })
  const count = h('span', { class: 'hint', id: 'guide-count' })
  const save = button(T('저장', 'Save'), 'primary', () => apply(area.value), { 'data-fk': 'guide-save' })
  const dirty = () => !!guide && area.value.trim() !== guide.text
  const s = sheet({ title: T('안내문 고치기', 'Edit the guide'), wide: true,
    guard: async () => !dirty() || discardBox() })
  const sync = () => {
    const n = area.value.trim().length
    count.textContent = T(`${num(n)} / ${num(guide.limit)}자`, `${num(n)} / ${num(guide.limit)} characters`)
    count.classList.toggle('error-text', n > guide.limit)
    gate(save, !n ? T('안내문을 적으세요.', 'Write the guide first.') : n > guide.limit ? T('글자 수를 줄이세요.', 'Shorten the text.') : dirty() ? null : T('바뀐 내용이 없습니다.', 'Nothing has changed.'))
  }

  // A text nobody touched here follows the saved one. Next to a draft, what another window saved meanwhile is shown until one of the
  // two is chosen.
  async function load(refusal) {
    const r = await attempt(s, null, readGuide)
    if (r.error) return r.error.code === 'uninitialized' ? s.show([noteBox(errorText(r.error), 'warn')], [spacer(), closeButton(s, 'primary')]) : loadFailed(s, () => load(refusal))
    const draft = dirty()
    other ||= draft && r.value.text !== guide.text
    guide = r.value
    if (!draft) area.value = guide.text
    other &&= dirty()
    edit(refusal)
  }

  function edit(refusal) {
    s.onRefresh = () => load()
    const reset = gate(button(T('기본으로 되돌리기', 'Return to the built-in guide'), 'quiet', async () => {
      if (await confirmBox({ title: T('기본 안내문으로 되돌릴까요?', 'Return to the built-in guide?'), body: T('내가 쓴 안내문은 지워집니다.', 'The text you wrote is deleted.'),
        verb: T('되돌리기', 'Return'), danger: true, cancel: T('취소', 'Cancel') })) apply(null)
    }, { 'data-fk': 'guide-reset' }), guide.custom ? null : T('이미 기본 안내문입니다.', 'It is the built-in guide already.'))
    s.show([
      other ? h('section', { class: 'harness-guide', 'aria-labelledby': 'guide-other-h' },
        noteBox(T('저장된 안내문이 처음 읽은 글과 다릅니다. 지금 저장된 글을 먼저 보세요. 저장하면 내 글로 바뀝니다.',
          'The saved guide is not the one you started from. Look at the text saved now first. Saving replaces it with yours.'), 'warn'),
        h('div', { class: 'toolbar' }, h('h3', { id: 'guide-other-h' }, T('지금 저장된 안내문', 'The guide saved now'), ' ', guideBadge(guide)),
          button(T('이 글로 고치기', 'Edit this one instead'), 'small', async () => {
            if (!await discardBox(T('이 창에서 쓴 글이 사라집니다.', 'What you wrote in this window will be lost.'))) return
            area.value = guide.text
            other = false
            edit()
          }, { 'data-fk': 'guide-take' })),
        h('pre', { class: 'code guide-text', tabindex: '0', 'aria-labelledby': 'guide-other-h' }, guide.text)) :
        h('p', { class: 'sub' }, T('일하는 순서, 확인 방법, 보고 방식처럼 에이전트에게 바라는 것을 적으세요. 하네스를 쓰는 모든 연결이 받습니다.',
          'Write what you want from the agent: the order of work, how to check, how to report. Every connection that uses the harness receives it.'), ' ', guideReach()),
      h('div', { class: 'field' }, h('label', { for: 'guide-area' }, other ? T('내 글 (아직 저장하지 않음)', 'Your text (not saved yet)') : T('안내문', 'The guide')), area, count),
      h('div', { class: 'guide-help', id: 'guide-help' },
        h('p', { class: 'hint' }, h('strong', null, T('예: ', 'Examples: ')), T('“고치기 전에 계획을 세 줄로 알려 주세요.” · “끝내기 전에 관련 시험을 돌리세요.” · “바꾼 파일과 남은 문제만 보고하세요.”',
          '“Tell me your plan in three lines before you change anything.” · “Run the related tests before you finish.” · “Report only the changed files and open problems.”')),
        h('p', { class: 'hint' }, T('기본 문장을 지우면 AGENTS.md를 찾아 읽으라는 부탁도 빠집니다.', 'If you delete the built-in sentence, the request to look for AGENTS.md goes with it.'))),
      h('details', { class: 'fold' }, h('summary', { 'data-fk': 'guide-fixed' }, T('앞에 늘 붙는 안전 안내', 'The safety note that always comes first')),
        h('pre', { class: 'code guide-text' }, guide.fixed), h('p', { class: 'hint' }, T('연결할 때 안내문 앞에 붙습니다. 고칠 수 없습니다.', 'Sent before the guide on connecting. It cannot be changed.'))),
      noteBox(T('안내문은 부탁이며 강제가 아닙니다. 파일·명령 권한은 바뀌지 않습니다. 에이전트의 서비스로 보내지는 글이니 비밀을 적지 마세요.',
        'The guide is a request, not a lock. File and command access do not change. It is sent to the agent\'s service, so keep secrets out of it.'), 'info'),
    ], [closeButton(s), reset, spacer(), save])
    sync()
    s.say(refusal ?? (dirty() ? keptText() : ''), refusal ? 'error' : '')
    if (other) s.settle()
  }

  async function apply(text) {
    if (s.busy) return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), () => step('apply', { text, baseline: guide.baseline }))
    if (!r.error) {
      guide = r.value
      sure = true
      return s.close(true)
    }
    if (unsettled(s, r.error)) sure &&= !uncertain(r.error)
    else if (r.error.code === 'changed') load(errorText(r.error))
  }

  load()
  const saved = await s.closed === true
  return { guide: sure ? guide : null, saved }
}
