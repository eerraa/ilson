// Persistent file access per folder for one connection (advanced). The harness is set in the sync sheet (sync.js).
// Persistent file access (stored by the server as a "trusted" folder) gives one dedicated agent ID read and write
// under that folder until the owner stops it: no commands, protected folders stay excluded. It is a file grant, and
// not the agent policy's project trust, which only sends a folder's AGENTS.md as guidance (policy.js).
// With options.policy (the agent policy is on) these grants are paused: adding and moving are closed, stopping stays
// available. Every change is previewed first and applied with the reviewed revision.
import { T, num, count } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, consent, facts, noteBox, field } from './dom.js'
import { OperatorError, expectOk, errorText, samePath, isLocalPath, isDriveRoot } from './model.js'
import { attempt, reviewHead, agreeText, consented, closeButton, backButton, loadFailed, uncertain, unknownResult, applied } from './connection.js'
import { pathRow } from './pick.js'

// Refusals of the trust and guide steps, in this sheet's own words. Anything else uses the shared wording.
const REFUSED = {
  changed: ['검토한 뒤 연결이나 설정이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 현재 상태를 다시 읽었으니 다시 검토하세요.',
    'The connection or its settings changed after the review. Nothing was changed. The current state was read again: review again.'],
  folder: ['이 폴더에는 고정 파일 권한을 줄 수 없습니다. 존재하는 폴더인지, 보호 폴더와 겹치지 않는지 확인하세요.',
    'This folder cannot be given persistent file access. Check that it exists and does not overlap a protected folder.'],
  duplicateFolder: ['이미 고정 파일 권한이 있는 폴더입니다. 다른 폴더를 고르거나 기존 항목을 옮기세요.',
    'This folder already has persistent file access. Choose another folder or move the existing entry.'],
  unchanged: ['현재 설정과 같습니다. 바꿀 내용을 고르세요.', 'This is the same as the current setting. Choose something to change.'],
  inactive: ['활성 연결이 아닙니다. 닫고 새로고침해 연결 상태를 확인하세요.', 'The connection is not active. Close this and refresh to check its state.'],
}
async function step(name, input) {
  const value = await call('connection', name, input)
  const status = value && typeof value === 'object' ? value.status : undefined
  if (typeof status === 'string' && status !== 'ok' && REFUSED[status]) throw new OperatorError(T(...REFUSED[status]), status)
  return expectOk('connection', value)
}

const unreadable = () => new OperatorError(T('고정 파일 권한 설정 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The persistent file access settings are not recognized. Check the Ilson version.'), 'protocol')
const strings = value => Array.isArray(value) ? value.filter(x => typeof x === 'string' && x) : null

function parsePreferences(v) {
  const folders = strings(v.folders)
  if (typeof v.baseline !== 'string' || !v.baseline || !folders || !Array.isArray(v.trusted)) throw unreadable()
  const trusted = []
  for (const x of v.trusted) {
    if (!x || typeof x.agent !== 'string' || !x.agent || typeof x.folder !== 'string' || !x.folder) throw unreadable()
    trusted.push({ agent: x.agent, folder: x.folder })
  }
  return { baseline: v.baseline, folders, trusted }
}

const cleanPath = value => value.trim().replace(/^"(.*)"$/, '$1').trim()
const pathProblem = value => !value ? T('파일 권한을 줄 폴더의 전체 경로를 입력하거나 ‘폴더 선택…’으로 고르세요.', 'Enter the full path of the folder to give access to, or use Choose folder….') :
  isLocalPath(value) ? null : T('드라이브 문자로 시작하는 전체 경로를 입력하세요. 예: D:\\Projects 또는 D:\\',
    'Enter a full path that starts with a drive letter, for example D:\\Projects or D:\\.')

// Returns true when something was applied (or may have been), so the caller reads the connection again.
const sheetTitle = () => T('고정 파일 권한', 'Persistent file access')

export async function openTrust(key, { policy = false } = {}) {
  const s = sheet({ title: sheetTitle(policy), wide: true })
  let p = null, draft = ''
  const done = () => { s.result = true }

  async function load(message, kind) {
    s.title(sheetTitle(policy))
    const r = await attempt(s, null, async () => parsePreferences(await step('inspect', { action: 'preferences', key })))
    if (r.error) {
      if (r.error.code === 'inactive') {
        s.onRefresh = () => load()
        s.show([noteBox(T('활성 연결에서만 바꿀 수 있습니다. 닫고 새로고침해 연결 상태를 확인하세요.',
          'Only active connections can be changed. Close this and refresh to check the connection state.'), 'warn')], [spacer(), closeButton(s, 'primary')])
        return
      }
      return loadFailed(s, () => load())
    }
    p = r.value
    main(message, kind)
  }

  // ----- the main view: the persistent file access folders -----

  function main(message, kind) {
    s.onRefresh = () => load()
    s.title(sheetTitle(policy))
    s.target(key)
    const form = policy ? null : folderForm(draft, value => { draft = value }, null)
    const add = form ? button(T('추가 검토', 'Review adding'), 'primary', () => review({ folder: form.value() }, form), { 'data-fk': 'trust-add' }) : null
    form?.whenEnter(() => add.click())
    const files = h('section', { class: 'sheet-section', 'aria-labelledby': 'trust-h' },
      h('h3', { id: 'trust-h' }, T('고정 파일 권한 폴더', 'Persistent file access folders'), h('span', { class: 'count' }, ' ' + num(p.trusted.length)),
        policy ? [' ', h('span', { class: 'badge paused' }, T('일시 중지', 'Paused'))] : null),
      h('p', { class: 'sub' }, T('폴더마다 전용 작업자 ID가 하위 폴더까지 읽기·쓰기를 씁니다. 중지할 때까지 유지되며 명령은 포함하지 않습니다. 보호 폴더는 계속 제외됩니다.',
        'Each folder gets a dedicated agent ID that reads and writes there, subfolders included. It lasts until you stop it and includes no commands. Protected folders stay excluded.')),
      policy ? noteBox(T('에이전트 정책이 켜져 있어 고정 파일 권한은 지워지지 않고 일시 중지됐습니다. 정책을 끄면 다시 쓰입니다. 추가와 이동은 정책을 끈 뒤에 할 수 있습니다. 작업 폴더와 지침 자동 적용는 ‘정책 편집…’에서 정하세요.',
        'The agent policy is on, so persistent file access is paused, not removed. It resumes when the policy is turned off. Adding and moving are available once the policy is off. Set work folders and automatic instructions in “Edit policy…”.'), 'info') : null,
      trustedList(),
      form ? h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, T('폴더 추가', 'Add a folder')), form.el, h('div', { class: 'actions gap-top-sm' }, add)) : null)
    s.show([files,
      h('p', { class: 'hint' }, T('스킬·MCP·하네스는 이 화면이 아니라 연결 화면의 ‘스킬 · MCP · 하네스’에서 정합니다.',
        'Skills, MCP and the harness are set under “Skills · MCP · Harness” on the connection screen, not here.')),
      policy ? null : noteBox(T('전체 권한(전체 명령)은 여기서 주지 않습니다. 필요하면 ‘권한 부여…’에서 따로 검토하세요.',
        'Full access (all commands) is not given here. If needed, review it separately in “New grant…”.'), 'info'),
    ], [closeButton(s)])
    s.say(message ?? T('모든 변경은 검토한 뒤 확인해야 적용됩니다.', 'Every change applies only after you review and confirm it.'), kind)
  }

  function trustedList() {
    if (!p.trusted.length) return h('p', { class: 'muted' }, policy ? T('고정 파일 권한이 없습니다.', 'No persistent file access.') :
      T('고정 파일 권한이 없습니다. 아래에서 추가하세요.', 'No persistent file access yet. Add one below.'))
    return h('ul', { class: 'folder-list' }, p.trusted.map(t => h('li', null,
      h('span', { class: 'mono' }, t.folder),
      h('span', { class: 'badge muted', title: T('이 폴더 전용 작업자 ID', 'The agent ID dedicated to this folder') }, h('span', { class: 'mono' }, t.agent)),
      h('span', { class: 'row-actions' },
        policy ? null : button(T('편집…', 'Edit…'), 'small', () => edit(t), { 'data-fk': 'trust-edit:' + t.agent,
          title: T('같은 작업자 ID를 다른 폴더로 옮깁니다.', 'Moves the same agent ID to another folder.') }),
        button(T('권한 중지…', 'Stop access…'), 'small danger', () => review({ folder: null, agent: t.agent }), { 'data-fk': 'trust-stop:' + t.agent,
          title: T('이 작업자 ID를 종료합니다. 허용 범위의 폴더는 그대로 둡니다.', 'Ends this agent ID. The allowed folder stays in the scope.') })))))
  }

  // A path box with the PC's folder picker and, when there are any, the connection's allowed folders to pick from.
  function folderForm(initial, remember, current) {
    const input = h('input', { type: 'text', class: 'grow', autocomplete: 'off', spellcheck: 'false', placeholder: 'D:\\Projects', value: initial,
      'data-fk': current ? 'trust-path-edit' : 'trust-path', 'aria-label': T('파일 권한을 줄 폴더의 전체 경로', 'Full path of the folder to give access to') })
    input.addEventListener('input', () => remember(input.value))
    const quick = p.folders.filter(f => !p.trusted.some(t => samePath(t.folder, f)) && !(current && samePath(current, f)))
    const chips = quick.length ? h('div', { class: 'chips', role: 'group', 'aria-label': T('허용 폴더에서 고르기', 'Pick from allowed folders') },
      quick.map(f => button(h('span', { class: 'mono' }, f), 'small quiet', () => {
        input.value = f
        remember(f)
        input.focus()
        s.say(T('경로를 넣었습니다. 아직 아무것도 적용되지 않았습니다.', 'The path is in the box. Nothing has been applied yet.'))
      }, { 'data-fk': 'trust-quick:' + f, title: T('이 허용 폴더를 경로 칸에 넣습니다.', 'Puts this allowed folder in the path box.') }))) : null
    return {
      el: h('div', { class: 'stack' },
        field(T('폴더 경로 (드라이브 전체는 D:\\처럼)', 'Folder path (a whole drive as D:\\)'), pathRow(input, 'folder')),
        chips ? field(T('허용 폴더에서 고르기', 'Pick from allowed folders'), chips, T('이미 이 연결의 허용 범위에 있는 폴더입니다.', 'Folders already in this connection\'s scope.')) : null),
      value: () => cleanPath(input.value),
      focus: () => input.focus(),
      whenEnter: action => input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); action() } }),
    }
  }

  function edit(t, message, kind) {
    s.onRefresh = null
    s.title(T('고정 파일 권한 폴더 옮기기', 'Move persistent file access'))
    const form = folderForm(t.folder, () => {}, t.folder)
    const go = button(T('이동 검토', 'Review move'), 'primary', () => review({ folder: form.value(), agent: t.agent }, form, t), { 'data-fk': 'trust-move' })
    form.whenEnter(() => go.click())
    s.show([
      facts([[T('작업자 ID', 'Agent ID'), h('span', { class: 'mono' }, t.agent)], [T('현재 폴더', 'Current folder'), h('span', { class: 'mono' }, t.folder)]]),
      h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, T('새 폴더', 'New folder')), form.el),
      noteBox(T('같은 작업자 ID가 새 폴더로 옮겨갑니다. 이전 폴더에서 진행 중이던 작업은 중단될 수 있습니다.',
        'The same agent ID moves to the new folder. Work in progress in the previous folder may stop.'), 'info'),
    ], [backButton(() => main()), spacer(), go])
    s.say(message ?? T('새 폴더를 정한 뒤 검토하세요.', 'Choose the new folder, then review.'), kind)
    form.focus()
  }

  // ----- trust review and apply -----

  async function review(change, form, editing) {
    if (s.busy) return
    const stop = change.folder === null
    if (!stop) {
      const problem = pathProblem(change.folder)
      if (problem) { s.say(problem, 'error'); return form?.focus() }
    }
    const request = { action: 'trust', key, baseline: p.baseline, folder: change.folder }
    if (change.agent) request.agent = change.agent
    const back = editing ? (m, k) => edit(editing, m, k) : (m, k) => main(m, k)
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => step('preview', request))
    if (r.error) return refusal(r.error, back)
    const plan = r.value
    const folder = typeof plan.folder === 'string' ? plan.folder : null
    const previous = typeof plan.previous === 'string' ? plan.previous : p.trusted.find(t => t.agent === change.agent)?.folder ?? null
    const running = typeof plan.running === 'number' && Number.isFinite(plan.running) ? plan.running : null
    const agent = typeof plan.agent === 'string' && plan.agent ? plan.agent : change.agent ?? '—'
    const kindOf = stop ? 'stop' : change.agent ? 'move' : 'add'
    const title = { add: T('고정 파일 권한 추가', 'Add persistent file access'), move: T('고정 파일 권한 옮기기', 'Move persistent file access'),
      stop: T('고정 파일 권한 중지', 'Stop persistent file access') }[kindOf]
    const effects = []
    if (plan.addsFolder === true) effects.push(T('이 폴더를 연결의 허용 범위(상한)에 추가합니다.', 'Adds this folder to the connection\'s scope (upper limit).'))
    if (plan.enablesWrite === true) effects.push(T('연결의 파일 쓰기 상한을 켭니다. 기존 작업자 권한은 넓어지지 않습니다.', 'Turns on the connection\'s file writing limit. Existing agent grants are not widened.'))
    const stopping = kindOf !== 'add'
    const runText = !stopping ? null : running === null ? T('실행 중 작업 미확인', 'Running tasks unknown') :
      running ? T(`실행 중 작업 ${num(running)}건이 중단될 수 있습니다.`, `${count(running, 'running task', 'running tasks')} may stop.`) : T('실행 중 작업 없음', 'No running tasks')
    const boxes = [consent(agreeText())]
    if (stopping && running) boxes.push(consent(T('이 작업자의 실행 중 작업이 중단될 수 있음을 확인했습니다.', 'I understand this agent\'s running tasks may stop.'), true))
    s.onRefresh = null
    s.title(title + T(' · 검토', ' · review'))
    s.show([
      reviewHead(title, facts([
        [T('작업자 ID', 'Agent ID'), h('span', { class: 'mono' }, agent)],
        [T('이전 폴더', 'Previous folder'), kindOf === 'move' && previous ? h('span', { class: 'mono' }, previous) : null],
        [stop ? T('권한을 중지할 폴더', 'Folder to stop') : T('파일 권한을 줄 폴더', 'Folder to give access to'), h('span', { class: 'mono' }, (stop ? previous : folder) ?? '—')],
        [T('권한', 'Access'), stop ? T('종료 (다시 쓸 수 없음)', 'Ends (cannot be used again)') : T('읽기·쓰기 · 명령 없음 · 중지할 때까지', 'Read and write · no commands · until you stop it')],
        [T('실행 중 작업', 'Running tasks'), runText],
      ])),
      effects.length ? h('section', { class: 'sheet-section' }, h('h3', null, T('연결 상한 변경', 'Scope changes')),
        h('ul', { class: 'list-plain' }, effects.map(text => h('li', null, h('span', { class: 'badge warn' }, T('변경', 'Change')), text)))) : null,
      !stop && isDriveRoot(folder ?? change.folder) ? noteBox(T('드라이브 전체에 파일 권한을 줍니다. 보호 폴더를 뺀 이 드라이브의 모든 파일을 읽고 쓸 수 있습니다.',
        'This gives file access to a whole drive. Every file on it, except protected folders, can be read and written.'), 'warn') : null,
      noteBox(stop ? T('중지하면 이 작업자 ID가 종료됩니다. 폴더는 허용 범위(상한)에 그대로 남습니다. 허용 범위는 부여할 수 있는 최대치일 뿐 그 자체로 권한을 주지 않습니다. 상한에서도 빼려면 ‘허용 범위 편집…’을 쓰세요.',
        'Stopping ends this agent ID. The folder stays in the scope (upper limit). The scope is only the most that can be granted and gives no access by itself. To remove it from the scope too, use “Edit scope…”.') :
        T('보호 폴더는 계속 제외됩니다. 이 연결의 다른 권한은 바뀌지 않습니다. 전체 권한(전체 명령)은 별개입니다.',
          'Protected folders stay excluded. Other grants on this connection do not change. Full access (all commands) is separate.'), stop ? 'warn' : 'info'),
      boxes.map(b => b.label),
    ], [backButton(() => back()), spacer(),
      consented({ add: T('권한 추가', 'Add access'), move: T('폴더 옮기기', 'Move folder'), stop: T('권한 중지', 'Stop access') }[kindOf],
        stop ? 'danger-filled' : 'primary', boxes, () => apply({ ...request, revision: plan.revision }, back))])
    s.say(T('검토만 했습니다. 아직 적용되지 않았습니다.', 'Reviewed only. Nothing has been applied yet.'))
  }

  // ----- shared -----

  // A stale baseline means the saved state moved: read it again. Other refusals return to the form with the reason.
  function refusal(error, back) {
    if (error.code === 'changed' || error.code === 'inactive') return load(errorText(error), 'error')
    if (error.code && error.code !== 'protocol') return back(errorText(error), 'error')
  }

  async function apply(request, back) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), async () => applied(await step('apply', request)))
    if (r.error) {
      if (uncertain(r.error)) { done(); return unknownResult(s, r.error) }
      return refusal(r.error, back)
    }
    done()
    if (request.action === 'trust' && request.folder !== null && !request.agent) draft = ''
    await load('✓ ' + (request.folder === null ? T('고정 파일 권한을 중지했습니다. 폴더는 허용 범위에 남아 있습니다.', 'Persistent file access stopped. The folder stays in the scope.') :
        request.agent ? T('고정 파일 권한을 옮겼습니다.', 'Persistent file access was moved.') : T('고정 파일 권한을 추가했습니다.', 'Persistent file access was added.')), 'ok')
  }

  load()
  return s.closed
}
