// Agent policy for one active connection: three independent settings, as in Codex.
//   1. Work folders, the first being the default work folder.
//   2. Sandbox: read-only, workspace-write or danger-full-access (every local NTFS drive, any command, no elevation).
//   3. Approvals: on-request, never or always.
// The main view stays short: a preset and the default work folder. Further folders, the sandbox and approvals sit in
// one collapsible section. A new policy starts at full access with the connection's first allowed folder; an existing
// policy opens exactly as it is.
// The server picks the agent ID. While the policy is on, other manual grants on the connection are paused, not
// removed; turning it off resumes those that have not expired. Every change is previewed and applied with the
// reviewed revision, like every other sheet. A change review lists only what changes, and asks for consent only
// where access widens, approvals drop, or running tasks may stop.
import { T, num, count } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, consent, facts, noteBox, field } from './dom.js'
import { OperatorError, expectOk, samePath, isLocalPath, isDriveRoot, parsePolicy, SANDBOXES, APPROVALS, errorText,
  POLICY_DEFAULT, PRESETS, presetOf, sandboxText, approvalText, sandboxTone, policyEffects, effectText, effectTone,
  widenedEffects } from './model.js'
import { askingHint, driveBadge } from './connection.js'
import { attempt, reviewHead, reviewedText, agreeText, consented, closeButton, backButton, discardBox, keptText, loadFailed, rebaseList, unsettled, applied } from './sheet-steps.js'
import { pathRow } from './pick.js'

const step = async (name, input) => expectOk('policy', await call('connection', name, input))
const unreadable = () => new OperatorError(T('정책 설정 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The policy settings are not recognized. Check the Ilson version.'), 'protocol')
const strings = value => Array.isArray(value) ? value.filter(x => typeof x === 'string' && x) : []
const cleanPath = value => String(value ?? '').trim().replace(/^"(.*)"$/, '$1').trim()

function parseInspect(v) {
  if (typeof v.baseline !== 'string' || !v.baseline || !('policy' in v)) throw unreadable()
  const policy = v.policy === null ? null : parsePolicy(v.policy)
  if (v.policy !== null && !policy) throw unreadable()
  return { baseline: v.baseline, policy, folders: strings(v.folders), paused: strings(v.paused), unusable: strings(v.unusable), damaged: v.damaged === true,
    pending: Number.isInteger(v.pending) && v.pending >= 0 ? v.pending : null }
}

// ---------- wording ----------

const PRESET_TEXT = {
  full: () => [T('전체 액세스', 'Full access'), T('묻지 않고 이 PC의 로컬 드라이브 전체 파일과 어떤 명령이든 씁니다. 가장 편하지만 위험이 큽니다.',
    'Uses any file on this PC\'s local drives and any command, without asking. The most hands-off, and the riskiest.')],
  auto: () => [T('작업 폴더에서 작업', 'Work in folders'), T('작업 폴더 안에서 읽고 씁니다. 폴더 밖과 명령은 먼저 묻습니다.',
    'Reads and writes inside the work folders. Asks before anything outside them and before commands.')],
  read: () => [T('읽기 전용', 'Read only'), T('작업 폴더를 읽기만 합니다. 바꾸거나 명령을 실행하기 전에 묻습니다.',
    'Reads the work folders. Asks before any change or command.')],
}
const SANDBOX_TEXT = {
  'read-only': () => T('작업 폴더를 읽기만 합니다. 쓰기는 승인 방식에 따라 묻거나 거부합니다.',
    'Reads the work folders only. Writing is asked for or refused, depending on the approval mode.'),
  'workspace-write': () => T('작업 폴더 안에서 읽고 씁니다. 폴더 밖과 명령은 승인 방식을 따릅니다.',
    'Reads and writes inside the work folders. Anything outside them, and commands, follow the approval mode.'),
  'danger-full-access': () => T('이 PC의 로컬 NTFS 드라이브 전체를 읽고 쓰며 어떤 명령이든 실행합니다. 관리자 권한으로 올리지는 않으며, 파일 도구는 보호 폴더를 계속 제외합니다.',
    'Reads and writes every local NTFS drive on this PC and runs any command. No administrator elevation; the file tools still exclude protected folders.'),
}
const APPROVAL_TEXT = {
  'on-request': () => T('작업 폴더 밖 읽기·쓰기, 읽기 전용에서의 쓰기, 모든 명령은 먼저 묻습니다. 전체 액세스에서는 묻지 않습니다.',
    'Asks before reading or writing outside the work folders, before writing in read only, and before every command. Asks nothing in full access.'),
  always: () => T('모든 변경과 명령, 작업 폴더 밖 읽기를 매번 묻습니다.', 'Asks every time before any change or command, and before reading outside the work folders.'),
  never: () => T('묻지 않습니다. 승인이 필요한 일은 거부합니다. 전체 액세스에서는 모두 허용됩니다.',
    'Never asks. Anything that would need approval is refused; in full access everything is allowed.'),
}
const EFFECT_ROWS = () => [
  ['read', T('작업 폴더 읽기', 'Read work folders')],
  ['write', T('작업 폴더 쓰기', 'Write in work folders')],
  ['outside', T('작업 폴더 밖 읽기·쓰기', 'Read or write outside them')],
  ['commands', T('명령 실행', 'Run commands')],
]
// The client keeps the tools and IDs it read before the policy was on.
const refreshClient = () => T('클라이언트에서 일손 도구를 새로고침하거나 새 채팅을 여세요.', 'Refresh Ilson\'s tools in the client or open a new chat.')
const autoIdText = () => T('자동으로 정함', 'Chosen automatically')
// The record itself cannot be repaired. Saving the policy again starts a new one.
export const damagedNote = () => noteBox(T('작업 기록이 깨져 이 연결의 모든 호출이 거절됩니다. 새 기록으로 시작하면 다시 쓸 수 있습니다. 파일과 정책은 그대로이고, 지난 작업을 다시 찾아보는 기록만 없어집니다.',
  'Every call on this connection is refused, because its task record is damaged. Start a new record to use it again. Files and the policy stay as they are. Only the record of what it did before is lost.'), 'danger')
// One missing work folder stops the whole policy, so the screens say which one.
export const unusableNote = paths => paths.length ? noteBox(T(`다음 작업 폴더를 쓸 수 없어 이 연결의 모든 호출이 거절됩니다: ${paths.join(', ')}\n원래 폴더를 제자리로 되돌리거나 정책에서 폴더를 바꾸세요. 같은 이름으로 새로 만든 폴더라면 정책을 다시 검토해 적용하세요.`,
  `Every call on this connection is refused, because this work folder cannot be used: ${paths.join(', ')}\nPut the original folder back, or change the folder in the policy. If you made a new folder with the same name, review and apply the policy again.`), 'danger') : null
// One risk statement per combination: full access, or commands that run once approved. Never both.
function riskText(sandbox, approval) {
  const e = policyEffects(sandbox, approval)
  if (sandbox === 'danger-full-access') return approval === 'always' ?
    T('전체 액세스: 승인한 작업은 이 PC의 로컬 드라이브 전체에 닿습니다. 명령은 Windows 샌드박스 없이 현재 Windows 사용자로 실행됩니다.',
      'Full access: an approved action can reach every local drive on this PC. Commands run as the current Windows user, without a Windows sandbox.') :
    T('전체 액세스: 클라이언트가 묻지 않고 이 PC의 로컬 드라이브 전체 파일을 읽고 쓰며 어떤 명령이든 실행합니다. 명령은 Windows 샌드박스 없이 현재 Windows 사용자로 실행됩니다. 관리자 권한으로 올리지는 않으며, 파일 도구는 보호 폴더를 계속 제외합니다.',
      'Full access: without asking, the client can read and write any file on this PC\'s local drives and run any command. Commands run as the current Windows user, without a Windows sandbox. There is no administrator elevation, and the file tools still exclude protected folders.')
  if (e.commands === 'ask') return T('명령은 작업 폴더 안에서도 승인해야 실행됩니다. 승인한 명령은 Windows 샌드박스 없이 현재 Windows 사용자로 실행되어 작업 폴더 밖에도 영향을 줄 수 있습니다.',
    'Commands need approval even inside the work folders. An approved command runs as the current Windows user, without a Windows sandbox, and can reach beyond the work folders.')
  return null
}
// The short form of the risk, shown under the editor while the draft has one. The review gives the full statement.
function editorRisk(sandbox, approval) {
  if (sandbox === 'danger-full-access') return approval === 'always' ?
    T('전체 액세스: 승인한 작업은 이 PC의 로컬 드라이브 전체에 닿습니다.', 'Full access: an approved action can reach every local drive on this PC.') :
    T('전체 액세스: 묻지 않고 이 PC의 로컬 드라이브 전체 파일과 어떤 명령이든 내 Windows 사용자 권한으로 씁니다.',
      'Full access: uses any file on this PC\'s local drives and any command as your Windows user, without asking.')
  if (policyEffects(sandbox, approval).commands === 'ask') return T('승인한 명령은 샌드박스 없이 실행되어 작업 폴더 밖에도 영향을 줄 수 있습니다.',
    'An approved command runs without a sandbox and can reach beyond the work folders.')
  return null
}
// A combination by its preset name when it has one, otherwise sandbox and approvals.
function modeName(x) {
  const preset = presetOf(x)
  return preset ? PRESET_TEXT[preset]()[0] : [sandboxText(x.sandbox), approvalText(x.approval)].join(' · ')
}

// What a combination allows, one row per kind of action.
export function effectsList(sandbox, approval) {
  const e = policyEffects(sandbox, approval)
  return h('ul', { class: 'policy-effects list-plain', 'aria-label': T('이 조합으로 할 수 있는 일', 'What this combination allows') },
    EFFECT_ROWS().map(([k, label]) => h('li', null, h('span', null, label), h('span', { class: 'badge ' + effectTone(e[k]) }, effectText(e[k])))))
}

let sequence = 0

// options.off: open straight on the review for turning the policy off. options.record: on the one for a new task record.
// Resolves true when something was applied (or may have been), so the caller reads the connection again.
export async function openPolicy(key, { off = false, record = false } = {}) {
  const id = 'policy-' + ++sequence
  // start: what the window shows for the policy as last read, before anything is changed here.
  let p = null, draft = null, start = null, addText = '', editing = null, editText = '', more = false
  const s = sheet({ title: T('에이전트 정책', 'Agent policy'), wide: true, guard: async () => !dirty() || discardBox() })
  s.dialog.classList.add('policy-sheet')
  // A path typed over a folder counts as a change without its own button, like one typed to add.
  const retyped = () => editing && !samePath(cleanPath(editText), editing.path) ? editText.trim() : ''
  const typed = () => !!(addText.trim() || retyped())
  const dirty = () => !!start && (typed() || JSON.stringify(draft) !== JSON.stringify(start))
  // An existing policy as it is; a new one at the default preset with the first allowed folder.
  const fresh = (policy, folders) => policy ? { sandbox: policy.sandbox, approval: policy.approval, projects: policy.projects.map(x => ({ ...x })) } :
    { ...POLICY_DEFAULT, projects: folders.length ? [{ path: folders[0] }] : [] }
  const same = (a, b) => !!a && !!b && a.sandbox === b.sandbox && a.approval === b.approval && a.projects.length === b.projects.length &&
    a.projects.every((x, i) => samePath(x.path, b.projects[i].path))
  const projects = () => draft.projects

  // Read again, what is being changed stays. The rest follows what is saved now.
  async function load(message, kind, first = false) {
    s.title(T('에이전트 정책', 'Agent policy'))
    const r = await attempt(s, null, async () => parseInspect(await step('inspect', { action: 'policy', key })))
    if (r.error) {
      if (r.error.code === 'inactive') {
        start = null
        s.onRefresh = () => load()
        s.show([noteBox(T('정책은 활성 연결에서만 정할 수 있습니다. 닫고 새로고침해 연결 상태를 확인하세요.',
          'A policy can only be set on an active connection. Close this and refresh to check the connection state.'), 'warn')], [spacer(), closeButton(s, 'primary')])
        return
      }
      return loadFailed(s, () => load(message, kind, first))
    }
    p = r.value
    const now = fresh(p.policy, p.folders)
    if (!start) {
      draft = fresh(p.policy, p.folders)
      addText = ''
      editing = null
    } else {
      // The two settings are one choice: together they are the mode. A folder being replaced keeps the list as it is.
      if (draft.sandbox === start.sandbox && draft.approval === start.approval) Object.assign(draft, { sandbox: now.sandbox, approval: now.approval })
      if (!retyped()) {
        draft.projects = rebaseList(start.projects, draft.projects, now.projects, (a, b) => samePath(a.path, b.path)).map(x => ({ ...x }))
        editing &&= draft.projects.find(x => samePath(x.path, editing.path))
      }
    }
    start = now
    // A policy that no preset describes, or with several folders, opens with its details shown.
    if (first) more = !!p.policy && (!presetOf(p.policy) || p.policy.projects.length > 1)
    if (first && off && p.policy) return reviewOff()
    if (first && record && p.damaged) return review()
    main(message ?? (dirty() ? keptText() : undefined), kind)
  }

  // ---------- main view ----------

  function main(message, kind) {
    s.onRefresh = () => load()
    s.title(T('에이전트 정책', 'Agent policy'))
    s.target(key)
    paint()
    s.say(message ?? (p.policy ? T('바꿀 설정을 고른 뒤 검토하세요. 검토한 뒤 확인해야 적용됩니다.', 'Choose what to change, then review. It applies only after you review and confirm.') :
      T('방식과 기본 작업 폴더를 확인한 뒤 검토하세요.', 'Check the mode and the default work folder, then review.')), kind)
  }
  const paint = () => s.show(view, buttons)

  function view() {
    const risk = editorRisk(draft.sandbox, draft.approval)
    return [status(), p.damaged ? damagedNote() : null, unusableNote(p.unusable), presets(), defaultFolder(),
      risk ? noteBox(risk, draft.sandbox === 'danger-full-access' ? 'danger' : 'warn') : null,
      details()]
  }

  function buttons() {
    const problem = !projects().length && !typed() ? T('기본 작업 폴더를 정하세요.', 'Choose the default work folder.') :
      p.policy && same(draft, p.policy) && !typed() && !p.unusable.length && !p.damaged ? T('현재 정책과 같습니다. 바꿀 설정을 고르세요.', 'This is the current policy. Choose a setting to change.') : null
    const go = gate(button(p.policy ? T('변경 검토', 'Review changes') : T('검토 후 켜기', 'Review and turn on'), 'primary', () => review(), { 'data-fk': 'policy-review' }), problem)
    return [closeButton(s),
      p.policy ? button(T('정책 끄기…', 'Turn off…'), 'danger', () => reviewOff(), { 'data-fk': 'policy-off',
        title: T('검토 후 정책을 끄고 일시 중지된 수동 권한을 다시 씁니다.', 'After review, turns the policy off and resumes the paused manual grants.') }) : null,
      spacer(), go].filter(Boolean)
  }

  function status() {
    if (!p.policy) return h('div', { class: 'policy-status' },
      h('div', { class: 'policy-status-head' }, h('span', { class: 'badge muted' }, T('꺼짐', 'Off')),
        h('strong', null, T('정책을 켜면 이 설정으로 씁니다', 'Turned on, the connection works with these settings'))),
      h('p', { class: 'sub' }, T('기본은 전체 액세스이며, 작업자 ID는 자동으로 정해지고 직접 끌 때까지 유지됩니다. 켜 있는 동안 다른 수동 권한은 지워지지 않고 일시 중지되며, 끄면 만료되지 않은 권한이 다시 쓰입니다.',
        'It starts at full access. The agent ID is chosen automatically, and the policy lasts until you turn it off. While it is on, other manual grants are paused, not removed; turning it off resumes those that have not expired.')))
    return h('div', { class: 'policy-status on' },
      h('div', { class: 'policy-status-head' }, h('span', { class: 'badge ok' }, T('켜짐', 'On')),
        h('strong', null, [sandboxText(p.policy.sandbox), approvalText(p.policy.approval)].join('  ·  ')),
        h('span', { class: 'small' }, T('직접 끌 때까지 유지', 'Until you turn it off'))),
      facts([
        [T('작업자 ID', 'Agent ID'), p.policy.agent ? h('span', { class: 'mono' }, p.policy.agent) : autoIdText()],
        [T('일시 중지된 수동 권한', 'Paused manual grants'), p.paused.length ? h('span', { class: 'mono' }, p.paused.join(', ')) : null],
        [T('대기 중인 승인 요청', 'Pending approval requests'), p.pending ?
          h('span', { class: 'badge warn' }, T(`${num(p.pending)}건`, count(p.pending, 'request', 'requests'))) : null],
      ]))
  }

  // ----- presets -----

  function presets() {
    const now = presetOf(draft)
    const name = id + '-preset'
    return h('section', { class: 'sheet-section', 'aria-labelledby': `${id}-hp` },
      h('h3', { id: `${id}-hp`, class: 'policy-h' }, h('span', { class: 'grow' }, T('사용 방식', 'Mode')),
        now ? null : h('span', { class: 'badge muted' }, T('세부 설정에서 직접 고름', 'Set in detailed settings'))),
      h('div', { class: 'preset-grid', role: 'radiogroup', 'aria-labelledby': `${id}-hp` }, PRESETS.map(x => {
        const [title, text] = PRESET_TEXT[x.id]()
        const input = h('input', { type: 'radio', name, value: x.id, checked: now === x.id, 'data-fk': 'preset:' + x.id,
          on: { change: () => { draft.sandbox = x.sandbox; draft.approval = x.approval; paint(); s.say(T(`‘${title}’을 골랐습니다. 아직 적용되지 않았습니다.`, `Chose “${title}”. Nothing has been applied yet.`)) } } })
        const isDefault = x.sandbox === POLICY_DEFAULT.sandbox && x.approval === POLICY_DEFAULT.approval
        return h('label', { class: 'option preset' + (x.id === 'full' ? ' danger' : '') }, input, h('span', null,
          h('span', { class: 'option-title' }, title, isDefault ? [' ', h('span', { class: 'badge muted' }, T('기본값', 'Default'))] : null),
          h('span', { class: 'option-text' }, text)))
      })),
      Object.values(policyEffects(draft.sandbox, draft.approval)).includes('ask') ? h('p', { class: 'hint gap-top-sm' }, askingHint()) : null)
  }

  // ----- default work folder -----

  function defaultFolder() {
    const main = projects()[0]
    return h('section', { class: 'sheet-section', 'aria-labelledby': `${id}-hf` },
      h('h3', { id: `${id}-hf`, class: 'policy-h' }, h('span', { class: 'grow' }, T('기본 작업 폴더', 'Default work folder'))),
      !main ? [h('p', { class: 'sub' }, T('작업을 시작하는 폴더입니다. 하위 폴더도 포함합니다.', 'Where work starts. Subfolders are included.')), addField(true)] :
        h('ul', { class: 'project-list compact list-plain' }, editing === main ? editRow(main, 0) : projectRow(main, 0)))
  }

  // ----- advanced settings: further folders, sandbox, approvals -----

  function details() {
    const bodyId = id + '-more'
    const extra = projects().length - 1
    const toggle = h('button', { type: 'button', class: 'advanced-toggle', 'aria-expanded': String(more), 'aria-controls': bodyId, 'data-fk': 'policy-more',
      on: { click: () => { more = !more; paint() } } },
    h('span', { class: 'chev', 'aria-hidden': 'true' }),
    h('span', { class: 'grow' }, T('고급 설정', 'Advanced settings')),
    h('span', { class: 'small' }, [sandboxText(draft.sandbox), approvalText(draft.approval),
      extra > 0 ? T(`폴더 ${num(extra)}개 더`, `${num(extra)} more ${extra === 1 ? 'folder' : 'folders'}`) : null].filter(Boolean).join('  ·  ')))
    return h('div', { class: 'advanced policy-more' }, toggle,
      h('div', { class: 'advanced-body', id: bodyId, hidden: !more },
        otherFolders(), sandbox(), approvals(),
        h('section', { class: 'sheet-section', 'aria-labelledby': `${id}-hs` },
          h('h3', { id: `${id}-hs`, class: 'policy-h' }, T('이 조합으로 할 수 있는 일', 'What this combination allows')),
          effectsList(draft.sandbox, draft.approval))))
  }

  function otherFolders() {
    const list = projects()
    const rest = list.slice(1)
    return h('section', { class: 'sheet-section', 'aria-labelledby': `${id}-ho` },
      h('h3', { id: `${id}-ho`, class: 'policy-h' }, h('span', { class: 'grow' }, T('다른 작업 폴더', 'Other work folders')), h('span', { class: 'count' }, num(rest.length))),
      h('p', { class: 'sub' }, T('기본 작업 폴더와 같은 규칙을 따릅니다.', 'They follow the same rules as the default work folder.')),
      rest.length ? h('ul', { class: 'project-list compact list-plain' }, rest.map((x, j) => editing === x ? editRow(x, j + 1) : projectRow(x, j + 1))) : null,
      list.length ? addField(false) : null)
  }

  // The review button follows what is typed.
  const typing = (input, keep) => input.addEventListener('input', () => {
    const had = typed()
    keep(input.value)
    if (had !== typed()) s.buttons()
  })

  // The path box for adding a folder, with the PC's picker and the connection's allowed folders to pick from.
  function addField(first) {
    const quick = p.folders.filter(f => !projects().some(x => samePath(x.path, f)))
    const input = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'D:\\Projects', value: addText, 'data-fk': 'policy-add-path',
      'aria-label': first ? T('기본 작업 폴더의 전체 경로', 'Full path of the default work folder') : T('추가할 작업 폴더의 전체 경로', 'Full path of the work folder to add') })
    typing(input, value => { addText = value })
    input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); add(input.value) } })
    // A folder chosen in the PC's picker is added at once: it is still only a draft until reviewed.
    input.addEventListener('ilson-picked', event => { event.preventDefault(); add(event.detail.path) })
    const addButton = button(T('추가', 'Add'), '', () => add(input.value), { 'data-fk': 'policy-add' })
    return [
      field(first ? T('폴더 경로', 'Folder path') : T('폴더 추가', 'Add a folder'), pathRow(input, 'folder', addButton),
        T('‘폴더 선택…’으로 고르면 바로 들어갑니다. 드라이브 전체는 D:\\처럼 씁니다.', 'A folder chosen with Choose folder… goes straight in. Write a whole drive as D:\\.')),
      quick.length ? field(T('허용 폴더에서 고르기', 'Pick from allowed folders'), h('div', { class: 'chips policy-quick', role: 'group' },
        quick.map(f => button([h('span', { class: 'mono' }, f)], 'small quiet', () => add(f), { 'data-fk': 'policy-quick:' + f,
          title: T('이 폴더를 작업 폴더에 넣습니다.', 'Puts this folder in the work folders.') })))) : null]
  }

  // A work folder on one line: its path and badge, then its actions.
  function projectRow(x, i) {
    return h('li', { class: i === 0 ? 'primary' : null },
      h('div', { class: 'project-path' }, h('span', { class: 'mono' }, x.path), driveBadge(x.path)),
      h('div', { class: 'row-actions' },
        i > 0 ? button(T('기본으로', 'Make default'), 'small', () => {
          projects().unshift(...projects().splice(i, 1))
          paint()
          s.say(T(`기본 작업 폴더: ${x.path}  ·  아직 적용되지 않았습니다.`, `Default work folder: ${x.path}  ·  Nothing has been applied yet.`))
        }, { 'data-fk': 'policy-primary:' + i }) : null,
        button(T('바꾸기…', 'Change…'), 'small', () => {
          if (retyped() && !replace(editText)) return
          editing = x
          editText = x.path
          paint()
          s.body.querySelector('[data-fk="policy-edit-path"]').focus()
        }, { 'data-fk': 'policy-edit:' + i,
          title: T('이 폴더를 다른 폴더로 바꿉니다.', 'Replaces this folder with another.') }),
        i > 0 || projects().length > 1 ? button(T('제거', 'Remove'), 'small quiet', () => {
          projects().splice(i, 1)
          paint()
          s.say(T(`목록에서 뺐습니다: ${x.path}  ·  아직 적용되지 않았습니다.`, `Removed from the list: ${x.path}  ·  Nothing has been applied yet.`))
        }, { 'data-fk': 'policy-remove:' + i, 'aria-label': T(`${x.path} 제거`, `Remove ${x.path}`) }) : null))
  }

  function editRow(x, i) {
    const input = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', value: editText, 'data-fk': 'policy-edit-path',
      'aria-label': T('바꿀 폴더의 전체 경로', 'Full path of the replacement folder') })
    typing(input, value => { editText = value })
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); replace(input.value) }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRow() }
    })
    input.addEventListener('ilson-picked', event => { event.preventDefault(); replace(event.detail.path) })
    const quick = p.folders.filter(f => !projects().some(y => samePath(y.path, f)))
    return h('li', { class: 'editing' + (i === 0 ? ' primary' : '') },
      h('div', { class: 'project-path' }, h('span', { class: 'small' }, T('지금: ', 'Now: ')), h('span', { class: 'mono' }, x.path)),
      pathRow(input, 'folder'),
      quick.length ? h('div', { class: 'chips policy-quick', role: 'group', 'aria-label': T('허용 폴더에서 고르기', 'Pick from allowed folders') },
        quick.map(f => button([h('span', { class: 'mono' }, f)], 'small quiet', () => replace(f), { 'data-fk': 'policy-edit-quick:' + f }))) : null,
      h('div', { class: 'row-actions' },
        button(T('바꾸기', 'Change'), 'small primary', () => replace(input.value), { 'data-fk': 'policy-edit-save' }),
        button(T('취소', 'Cancel'), 'small quiet', closeRow, { 'data-fk': 'policy-edit-cancel' })))
  }

  function pathProblem(value, except) {
    if (!value) return T('폴더의 전체 경로를 입력하거나 ‘폴더 선택…’으로 고르세요.', 'Enter the folder\'s full path, or use Choose folder….')
    if (!isLocalPath(value)) return /^[a-z]:$/i.test(value) ?
      T(`드라이브 전체는 ${value}\\ 처럼 끝에 \\를 붙여 입력하세요.`, `For a whole drive, end it with \\, as in ${value}\\.`) :
      T('드라이브 문자로 시작하는 전체 경로를 입력하세요. 예: D:\\Projects 또는 드라이브 전체 D:\\', 'Enter a full path that starts with a drive letter, for example D:\\Projects, or D:\\ for a whole drive.')
    if (projects().some(x => x !== except && samePath(x.path, value))) return T('이미 목록에 있는 폴더입니다.', 'That folder is already on the list.')
    return null
  }

  // Says what is wrong with a typed path in its box, which can be in the closed section.
  function wrong(problem, fk) {
    const box = () => s.body.querySelector(`[data-fk="${fk}"]`)
    if (box().closest('[hidden]')) { more = true; paint() }
    s.say(problem, 'error')
    box().focus()
    return false
  }
  // The row is itself again, and the keyboard is on the button that had opened it.
  function closeRow() {
    const i = projects().indexOf(editing)
    editing = null
    paint()
    s.body.querySelector(`[data-fk="policy-edit:${i}"]`)?.focus({ preventScroll: true })
  }
  function replace(raw) {
    const value = cleanPath(raw)
    const problem = pathProblem(value, editing)
    if (problem) return wrong(problem, 'policy-edit-path')
    editing.path = value
    closeRow()
    s.say(T(`폴더를 바꿨습니다: ${value}  ·  아직 적용되지 않았습니다.`, `Folder changed: ${value}  ·  Nothing has been applied yet.`))
    return true
  }
  function add(raw) {
    const value = cleanPath(raw)
    const problem = pathProblem(value)
    if (problem) return wrong(problem, 'policy-add-path')
    projects().push({ path: value })
    addText = ''
    paint()
    s.say(projects().length === 1 ? T(`기본 작업 폴더: ${value}  ·  아직 적용되지 않았습니다.`, `Default work folder: ${value}  ·  Nothing has been applied yet.`) :
      T(`작업 폴더를 추가했습니다: ${value}  ·  아직 적용되지 않았습니다.`, `Added a work folder: ${value}  ·  Nothing has been applied yet.`))
    s.body.querySelector('[data-fk="policy-add-path"]')?.focus({ preventScroll: true })
    return true
  }

  function choice(key, title, sub, values, value, nameOf, textOf, pick) {
    const name = `${id}-${key}`
    return h('section', { class: 'sheet-section', 'aria-labelledby': `${id}-h-${key}` },
      h('h3', { id: `${id}-h-${key}`, class: 'policy-h' }, title),
      h('p', { class: 'sub' }, sub),
      h('div', { class: 'option-list', role: 'radiogroup', 'aria-labelledby': `${id}-h-${key}` }, values.map(v => {
        const input = h('input', { type: 'radio', name, value: v, checked: value === v, 'data-fk': `${key}:${v}`, on: { change: () => { pick(v); paint() } } })
        return h('label', { class: 'option' + (v === 'danger-full-access' ? ' danger' : '') }, input, h('span', null,
          h('span', { class: 'option-title' }, nameOf(v), v === 'danger-full-access' ? [' ', h('span', { class: 'badge danger' }, T('위험', 'Risky'))] : null),
          h('span', { class: 'option-text' }, textOf[v]())))
      })))
  }
  const sandbox = () => choice('sandbox', T('실행 권한', 'Execution permissions'), T('파일과 명령이 닿을 수 있는 범위입니다.', 'How far files and commands can reach.'),
    SANDBOXES, draft.sandbox, sandboxText, SANDBOX_TEXT, v => { draft.sandbox = v })
  const approvals = () => choice('approval', T('승인', 'Approvals'), T('클라이언트가 먼저 물어야 하는 때입니다. 요청은 연결 화면의 ‘승인 요청’에서 처리합니다.',
    'When the client must ask first. Requests are handled under Approval requests on the connection screen.'),
  APPROVALS, draft.approval, approvalText, APPROVAL_TEXT, v => { draft.approval = v })

  // ---------- review ----------

  const mono = path => path ? h('span', { class: 'mono' }, path) : '—'
  const runningOf = plan => typeof plan.running === 'number' && Number.isFinite(plan.running) ? plan.running : null
  const stopConsent = running => consent(T(`실행 중인 작업 ${num(running)}건이 중단될 수 있음을 확인했습니다.`,
    `I understand that ${count(running, 'running task', 'running tasks')} may stop.`), true)
  const stopNote = running => noteBox(T(`이 연결에서 실행 중인 작업 ${num(running)}건이 적용과 함께 중단될 수 있습니다.`,
    `${count(running, 'running task', 'running tasks')} on this connection may stop when this applies.`), 'warn')
  const fullConsent = approval => consent(T(`전체 액세스의 위험을 확인했습니다. 클라이언트가 ${approval === 'always' ? '승인을 받아' : '묻지 않고'} 이 PC의 로컬 드라이브 전체 파일을 읽고 쓰며 어떤 명령이든 내 Windows 사용자로, 샌드박스 없이 실행할 수 있음에 동의합니다.`,
    `I have checked the risk of full access and agree that the client can, ${approval === 'always' ? 'once approved' : 'without asking'}, read and write any file on this PC's local drives and run any command as my Windows user, without a sandbox.`), true)
  // message: why this one takes the place of the review before. A press meant for that one does not count.
  async function review(message, kind) {
    if (s.busy) return
    // What is still in a box is meant too.
    if (retyped() && !replace(editText) || addText.trim() && !add(addText)) return
    editing = null
    const policy = { sandbox: draft.sandbox, approval: draft.approval, projects: projects().map(x => ({ path: x.path })) }
    const request = { action: 'policy', key, baseline: p.baseline, policy }
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => step('preview', request))
    if (r.error) return refusal(r.error)
    const plan = r.value
    const next = parsePolicy(plan.policy) ?? { agent: null, ...policy }
    s.onRefresh = null
    if (p.policy) reviewChange(request, plan, next)
    else reviewEnable(request, plan, next)
    if (message) s.settle()
    s.say(message ?? reviewedText(), kind)
  }

  // Turning the policy on: everything is new, so the whole policy, its risk and its consents are shown.
  function reviewEnable(request, plan, next) {
    const paused = strings(plan.paused), drives = strings(plan.drives)
    const running = runningOf(plan)
    const full = next.sandbox === 'danger-full-access'
    const risk = riskText(next.sandbox, next.approval)
    const title = T('에이전트 정책 켜기', 'Turn on the agent policy')
    const boxes = [full ? fullConsent(next.approval) : consent(risk ? T('위 내용을 확인했으며, 승인한 명령은 샌드박스 없이 내 Windows 사용자로 실행되어 작업 폴더 밖에도 영향을 줄 수 있음을 이해하고 동의합니다.',
      'I have checked the above and understand that an approved command runs as my Windows user, without a sandbox, and can affect files outside the work folders.') : agreeText())]
    if (running) boxes.push(stopConsent(running))
    s.title(title + T(' · 검토', ' · review'))
    s.show([
      reviewHead(title, facts([
        [T('사용 방식', 'Mode'), [h('span', { class: 'badge ' + sandboxTone(next.sandbox) }, modeName(next)),
          presetOf(next) ? h('span', { class: 'small' }, '  ' + [sandboxText(next.sandbox), approvalText(next.approval)].join(' · ')) : null]],
        [T('작업자 ID', 'Agent ID'), next.agent ? [h('span', { class: 'mono' }, next.agent), h('span', { class: 'small' }, T('  ·  자동으로 정함', '  ·  chosen automatically'))] : autoIdText()],
        [T('기본 작업 폴더', 'Default work folder'), [mono(next.projects[0]?.path), ' ', driveBadge(next.projects[0]?.path)]],
        [T('다른 작업 폴더', 'Other work folders'), next.projects.length > 1 ? h('ul', { class: 'list-plain' }, next.projects.slice(1).map(x => h('li', { class: 'mono' }, x.path))) : null],
        [full ? T('닿는 드라이브', 'Drives reached') : T('승인하면 닿는 드라이브', 'Drives reached once approved'), drives.length ? h('span', { class: 'mono' }, drives.join('  ')) : null],
        [T('유지 기간', 'Lasts'), T('직접 끌 때까지', 'Until you turn it off')],
      ])),
      risk ? noteBox(risk, full ? 'danger' : 'warn') : null,
      h('section', { class: 'sheet-section' }, h('h3', null, T('켠 뒤 할 수 있는 일', 'Allowed once on')), effectsList(next.sandbox, next.approval)),
      paused.length ? h('section', { class: 'sheet-section' },
        h('h3', null, T('일시 중지되는 수동 권한', 'Manual grants that pause'), h('span', { class: 'count' }, ' ' + num(paused.length))),
        h('ul', { class: 'chips list-plain' }, paused.map(a => h('li', { class: 'badge muted mono' }, a))),
        h('p', { class: 'hint' }, T('지워지지 않습니다. 정책을 끄면 만료되지 않은 권한이 다시 쓰입니다.', 'They are not removed. Turning the policy off resumes those that have not expired.'))) : null,
      next.projects.some(x => isDriveRoot(x.path)) && !full ? noteBox(T('드라이브 전체가 작업 폴더에 들어 있습니다. 보호 폴더를 뺀 그 드라이브의 파일이 작업 폴더 규칙을 따릅니다.',
        'A whole drive is a work folder. Every file on it, except protected folders, follows the work folder rules.'), 'warn') : null,
      running ? stopNote(running) : null,
      noteBox(T('켠 뒤 ', 'After turning it on: ') + refreshClient(), 'info'),
      boxes.map(b => b.label),
    ], [backButton(() => main()), spacer(),
      consented(full ? T('전체 액세스로 켜기', 'Turn on with full access') : T('정책 켜기', 'Turn on policy'), full ? 'danger-filled' : 'primary', boxes,
        () => apply({ ...request, revision: plan.revision }, T('에이전트 정책을 켰습니다. 다른 수동 권한은 일시 중지됐습니다. ', 'The agent policy is on. Other manual grants are paused. ') + refreshClient()))])
  }

  // Changing an existing policy: only what changes. Risk and consent appear only for what needs them.
  function reviewChange(request, plan, next) {
    const before = p.policy
    const running = runningOf(plan)
    const full = next.sandbox === 'danger-full-access'
    const has = (list, path) => list.some(y => samePath(y.path, path))

    // What changes, one line each.
    const rows = []
    const row = (label, from, to, fk) => rows.push(h('li', { 'data-fk': fk ?? null }, h('span', { class: 'change-label' }, label),
      h('span', { class: 'change-value' }, from === undefined ? to : [from, h('span', { class: 'change-arrow' }, ' → '), to])))
    if (p.damaged) row(T('작업 기록', 'Task record'), undefined, T('새로 시작 · 지난 기록은 볼 수 없음', 'starts anew · the old one can no longer be read'), 'change-record')
    if (before.sandbox !== next.sandbox || before.approval !== next.approval)
      row(T('사용 방식', 'Mode'), modeName(before), h('strong', null, modeName(next)), 'change-mode')
    const main0 = before.projects[0]?.path, main1 = next.projects[0]?.path
    if (!samePath(main0, main1)) row(T('기본 작업 폴더', 'Default work folder'), mono(main0), mono(main1), 'change-default')
    // A folder made anew under the name of a lost one is another folder.
    const again = x => p.unusable.some(path => samePath(path, x.path))
    const added = next.projects.filter(x => !has(before.projects, x.path) || again(x))
    const removed = before.projects.filter(x => !has(next.projects, x.path))
    for (const x of added) if (again(x)) row(T('작업 폴더 다시 지정', 'Work folder set again'), undefined, mono(x.path), 'change-again')
      else if (!samePath(x.path, main1)) row(T('작업 폴더 추가', 'Work folder added'), undefined, [mono(x.path), ' ', driveBadge(x.path)], 'change-add')
    for (const x of removed) if (!samePath(x.path, main0)) row(T('작업 폴더 제외', 'Work folder removed'), undefined, mono(x.path), 'change-remove')
    const newDrives = strings(plan.newDrives), lostDrives = strings(plan.drives).length ? strings(plan.lostDrives) : []
    if (newDrives.length) row(T('새로 닿는 드라이브', 'Newly reached drives'), undefined, h('span', { class: 'mono' }, newDrives.join('  ')), 'change-drives')
    if (lostDrives.length) row(T('더는 닿지 않는 드라이브', 'Drives no longer reached'), undefined, h('span', { class: 'mono' }, lostDrives.join('  ')), 'change-drives-lost')
    if (!rows.length) row(T('작업 폴더', 'Work folders'), undefined, T('순서만 바뀜', 'Order changed only'), 'change-order')

    const title = T('에이전트 정책 변경', 'Change the agent policy')
    const lead = h('ul', { class: 'policy-changes list-plain', 'aria-label': T('바뀌는 설정', 'What changes') }, rows)

    // Wider access: full access newly on, any action asked less or refused less, new drives under full access,
    // or new folders where the workspace rules now apply.
    const becameFull = full && before.sandbox !== 'danger-full-access'
    const widened = becameFull ? [] : widenedEffects(before, next)
    const newFolders = full || before.sandbox === 'danger-full-access' ? [] : added
    const wider = becameFull || widened.length > 0 || newFolders.length > 0 || (full && newDrives.length > 0)
    const boxes = []
    const risky = []
    if (becameFull) {
      risky.push(noteBox(riskText(next.sandbox, next.approval), 'danger'))
      boxes.push(fullConsent(next.approval))
    } else if (wider) {
      const labels = Object.fromEntries(EFFECT_ROWS())
      const before0 = policyEffects(before.sandbox, before.approval), after0 = policyEffects(next.sandbox, next.approval)
      risky.push(h('section', { class: 'sheet-section' }, h('h3', null, T('넓어지는 권한', 'Wider access')),
        h('ul', { class: 'policy-effects list-plain' },
          widened.map(k => h('li', null, h('span', null, labels[k]), h('span', null,
            h('span', { class: 'badge ' + effectTone(before0[k]) }, effectText(before0[k])), ' → ',
            h('span', { class: 'badge ' + effectTone(after0[k]) }, effectText(after0[k]))))),
          newFolders.map(x => h('li', null, h('span', { class: 'mono' }, x.path),
            h('span', { class: 'small' }, T('작업 폴더 규칙 적용', 'Work folder rules apply')))),
          full ? newDrives.map(d => h('li', null, h('span', { class: 'mono' }, d), h('span', { class: 'badge danger' }, T('묻지 않고 접근', 'Reached without asking')))) : null)))
      const risk = widened.includes('commands') || full ? riskText(next.sandbox, next.approval) : null
      if (risk) risky.push(noteBox(risk, full ? 'danger' : 'warn'))
      if (newFolders.some(x => isDriveRoot(x.path))) risky.push(noteBox(T('드라이브 전체가 작업 폴더에 들어갑니다. 보호 폴더를 뺀 그 드라이브의 파일이 작업 폴더 규칙을 따릅니다.',
        'A whole drive becomes a work folder. Every file on it, except protected folders, follows the work folder rules.'), 'warn'))
      boxes.push(consent(T('넓어지는 권한을 확인했으며 동의합니다.', 'I have checked the wider access and agree.'), full))
    }
    if (running) boxes.push(stopConsent(running))
    // Consent is asked only where there is something to consent to; otherwise reviewing was enough.
    const verb = T('변경 적용', 'Apply changes')
    const save = () => apply({ ...request, revision: plan.revision }, p.damaged ? T('새 작업 기록으로 시작했습니다.', 'A new task record was started.') : T('정책을 바꿨습니다.', 'The policy was changed.'))

    s.title(title + T(' · 검토', ' · review'))
    s.show([
      reviewHead(title, lead),
      risky,
      running ? stopNote(running) : null,
      boxes.map(b => b.label),
    ], [backButton(() => main()), spacer(),
      boxes.length ? consented(verb, becameFull || (full && newDrives.length) ? 'danger-filled' : 'primary', boxes, save) :
        button(verb, 'primary', save, { 'data-fk': 'policy-apply' })])
  }

  async function reviewOff() {
    if (s.busy || !p.policy) return
    const request = { action: 'policy', key, baseline: p.baseline, policy: null }
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => step('preview', request))
    if (r.error) return refusal(r.error)
    const plan = r.value
    const resumed = strings(plan.paused).length ? strings(plan.paused) : p.paused
    const running = typeof plan.running === 'number' && Number.isFinite(plan.running) ? plan.running : null
    const boxes = [consent(agreeText() + (running ? T(` 정책 작업자의 실행 중 작업 ${num(running)}건이 중단될 수 있습니다.`,
      ` ${count(running, 'running task', 'running tasks')} of the policy agent may stop.`) : ''), !!running)]
    s.onRefresh = null
    s.title(T('에이전트 정책 끄기 · 검토', 'Turn off the agent policy · review'))
    s.show([
      reviewHead(T('에이전트 정책 끄기', 'Turn off the agent policy'), facts([
        [T('작업자 ID', 'Agent ID'), p.policy.agent ? h('span', { class: 'mono' }, p.policy.agent) : null],
        [T('지금', 'Now'), [sandboxText(p.policy.sandbox), approvalText(p.policy.approval)].join('  ·  ')],
        [T('대기 중인 승인 요청', 'Pending approval requests'), p.pending ? T(`${num(p.pending)}건`, count(p.pending, 'request', 'requests')) : null],
        [T('실행 중 작업', 'Running tasks'), running === null ? T('미확인', 'unknown') : running ? T(`${num(running)}건 · 중단될 수 있음`, `${count(running, 'task', 'tasks')} · may stop`) : T('없음', 'none')],
      ])),
      h('section', { class: 'sheet-section' },
        h('h3', null, T('다시 쓰는 수동 권한', 'Manual grants that resume'), h('span', { class: 'count' }, ' ' + num(resumed.length))),
        resumed.length ? h('ul', { class: 'chips list-plain' }, resumed.map(a => h('li', { class: 'badge muted mono' }, a))) : h('p', { class: 'muted' }, T('없음', 'none')),
        h('p', { class: 'hint' }, T('일시 중지됐던 권한 가운데 만료되지 않은 것만 다시 쓰입니다. 기간은 늘어나지 않습니다.',
          'Of the paused grants, only those that have not expired resume. Their time is not extended.'))),
      noteBox(T('이 정책을 통한 접근이 멈춥니다. 다시 켜려면 새로 검토해야 합니다. 연결 이름, 하네스, 스킬·MCP 등록은 그대로입니다.',
        'Access through this policy stops. Turning it on again needs a new review. The connection name, harness and skill and MCP registrations stay as they are.'), 'warn'),
      boxes.map(b => b.label),
    ], [backButton(() => main()), spacer(),
      consented(T('정책 끄기', 'Turn off policy'), 'danger-filled', boxes,
        () => apply({ ...request, revision: plan.revision }, T('에이전트 정책을 껐습니다. 만료되지 않은 수동 권한은 다시 쓰입니다.', 'The agent policy is off. Manual grants that have not expired resume.')))])
    s.say(reviewedText())
  }

  // ---------- shared ----------

  // Something changed meanwhile: read it again, or only the drives: review them again. Other refusals go back to the form. A window that
  // opened on a review and did not get it has nothing on show yet.
  function refusal(error) {
    if (error.code === 'changed' || error.code === 'inactive') return load(errorText(error), 'error')
    if (error.code === 'drives') return review(errorText(error), 'error')
    if (error.code && error.code !== 'protocol') return main(errorText(error), 'error')
    loadFailed(s, () => load(undefined, undefined, true))
  }

  async function apply(request, message) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), async () => applied(await step('apply', request)))
    if (r.error) return unsettled(s, r.error) || refusal(r.error)
    s.result = true
    start = null
    await load('✓ ' + message, 'ok')
  }

  load(undefined, undefined, true)
  return s.closed
}
