// Connection sheets: public address, MCP forwarding port, new connections (accept, stop, deny, approve), scope, rename,
// disconnect (revoke) and delete.
// Every change is previewed first. Applying sends the same input with the reviewed revision; if anything
// changed in between, the server refuses and nothing is applied.
import { T, num, count, clock, stamp, time, shortTime } from './i18n.js'
import { call, ApiError } from './api.js'
import { h, sheet, button, gate, spacer, consent, check, facts, noteBox, field, copyButton, render, topSheet } from './dom.js'
import { OperatorError, expectOk, errorText, parseDetails, parseConnection, summary, commandsText, allowedText,
  grantStatusText, rightsText, labelOk, isLocalPath, isDriveRoot, samePath, within, toolText, expiryText, untilOffText,
  parsePolicy, sandboxText, approvalText, stateText, stateTone } from './model.js'
import { pathRow } from './pick.js'

export const connection = async (step, input) => expectOk('connection', await call('connection', step, input))
export async function details(key) {
  const raw = await connection('inspect', { action: 'details', key })
  const c = parseDetails(raw)
  // Whether skills, MCP or the harness are set separately for this connection (sync.js). Unknown on an older Ilson.
  c.syncCustom = typeof raw.syncCustom === 'boolean' ? raw.syncCustom : undefined
  c.guidancePending = Number.isSafeInteger(raw.guidancePending) ? raw.guidancePending : undefined
  if (c.key !== key || !c.baseline) throw new OperatorError(T('연결 정보 형식을 확인할 수 없습니다. 연결 목록을 새로고침하세요.',
    'The connection details are not recognized. Refresh the connection list.'), 'protocol')
  return c
}

// ---------- shared sheet steps (also used by the grant and catalog sheets) ----------

// Runs one backend step with the sheet locked. Returns { value } or { error }; the error is already shown.
export async function attempt(s, text, action) {
  s.setBusy(true)
  s.say(text ?? T('확인 중…', 'Checking…'))
  try { return { value: await action() } }
  catch (error) {
    s.say(errorText(error), 'error')
    return { error }
  } finally { s.setBusy(false) }
}
export const reviewedText = () => T('검토만 했습니다. 아직 적용되지 않았습니다.', 'Reviewed only. Nothing has been applied yet.')
export const agreeText = () => T('위 내용을 확인했으며 변경에 동의합니다.', 'I have checked the above and agree to the change.')
export function reviewHead(title, ...rest) {
  return h('div', { class: 'review-head' }, h('span', { class: 'unapplied' }, T('검토 · 아직 적용되지 않음', 'Review · not applied yet')),
    h('strong', null, title), rest)
}
// An apply button that stays unavailable, with the reason, until every consent box is checked.
export function consented(verb, kind, boxes, onApply) {
  const go = button(verb, kind, onApply)
  const sync = () => gate(go, boxes.every(b => b.input.checked) ? null :
    T('검토 항목에 동의해야 적용할 수 있습니다.', 'Agree to the review items to apply.'))
  for (const b of boxes) b.input.addEventListener('change', sync)
  sync()
  return go
}
export const closeButton = (s, kind = 'quiet') => button(T('닫기', 'Close'), kind, () => s.close())
export const backButton = action => button(T('이전', 'Back'), 'quiet', action)
export function loadFailed(s, retry) {
  s.onRefresh = retry
  s.show([noteBox(T('정보를 불러오지 못했습니다. 아래 안내를 확인한 뒤 다시 확인하세요.',
    'The information could not be loaded. Check the message below, then try again.'), 'danger')],
  [closeButton(s), spacer(), button(T('다시 확인', 'Check again'), 'primary', retry)])
}
// After an apply call, only a refusal proves that nothing was applied: a management status, or the host turning the
// request away before running it (busy, malformed). A failed command, an unreadable reply or a reply without
// "applied" may follow a change that went through: never retry blindly.
export const refused = error => (error instanceof OperatorError && error.code !== '' && error.code !== 'protocol') ||
  (error instanceof ApiError && error.kind === 'rejected')
export const uncertain = error => !refused(error) && !(error instanceof ApiError && error.kind === 'auth')
export function unknownResult(s, error) {
  s.onRefresh = null
  s.show([noteBox(T('적용 결과를 확인하지 못했습니다. 적용됐을 수도 있습니다. 닫은 뒤 새로고침해 현재 상태를 확인하고, 필요하면 다시 검토하세요.',
    'The result could not be confirmed. The change may have been applied. Close this, refresh to check the current state, and review again if needed.'), 'warn')],
  [spacer(), closeButton(s, 'primary')])
  s.say(errorText(error), 'error')
}
export function applied(result) {
  if (result?.applied !== true) throw new OperatorError(T('변경 결과를 확인하세요.', 'Check the result of the change.'))
  return result
}

export const taskLine = t => [t.agent, toolText(t.tool), t.ref, t.requested ? T('중단 요청 중', 'stop requested') : T('실행 중', 'running'),
  T('시작 ', 'started ') + stamp(t.started)].join('  ·  ')
const rawGrant = row => ({ agent: String(row?.agent ?? '—'), code: row?.status, reason: null, write: !!row?.write, commands: row?.commands,
  programs: typeof row?.programs === 'number' ? row.programs : Array.isArray(row?.programs) ? row.programs.length : 0, expires: Number(row?.expires), folder: null })
export const grantLine = g => [g.agent, grantStatusText(g), rightsText(g.write, g.commands, g.programs), g.folder,
  Number.isFinite(g.expires) ? T('만료 ', 'expires ') + expiryText(g.expires) : null].filter(Boolean).join('  ·  ')
export const lines = (list, empty) => list.length ? h('ul', { class: 'list-plain' }, list.map(text => h('li', null, text))) :
  h('p', { class: 'muted' }, empty)
export const pathList = paths => paths.length ? h('ul', { class: 'list-plain' }, paths.map(p => h('li', { class: 'mono' }, p))) : T('없음', 'none')
const serverText = info => !info.live ? T('서버 꺼짐', 'Server off') : info.paused ? T('요청 차단 중', 'Requests blocked') : T('서버 실행 중', 'Server running')
const checkSetup = () => T('공개 주소 설정과 서버 시작, 요청 차단 여부를 확인하세요.',
  'Check the public address setup, that the server is started, and whether requests are blocked.')

// ---------- editors ----------

let editors = 0
export const driveText = () => T('드라이브 전체입니다. 보호 폴더는 파일 도구에서 계속 차단됩니다.',
  'A whole drive. Protected folders stay blocked for the file tools.')
export const driveBadge = path => isDriveRoot(path) ? h('span', { class: 'badge warn', title: driveText() }, T('드라이브 전체', 'Whole drive')) : null
// Top-level folders, typed or filled in one at a time with the PC's folder picker (pick.js); either way the
// owner still presses Add path. say(text, kind) reports in the sheet. After setPrimary(true) the first folder is
// marked as the default work folder and every other folder can be made the default. onChange runs after each redraw.
export function folderEditor(initial, { say, users, label, onChange } = {}) {
  const paths = [...initial]
  let main = false
  const id = 'folder-input-' + ++editors
  const list = h('ul', { class: 'folder-list' })
  const caution = h('p', { class: 'note warn', hidden: true })
  const input = h('input', { type: 'text', id, class: 'grow', autocomplete: 'off', spellcheck: 'false', placeholder: 'D:\\Projects', 'data-fk': id })
  const counted = () => T(`폴더 ${num(paths.length)}개  ·  검토 후 확인해야 적용됩니다.`, `${count(paths.length, 'folder', 'folders')}  ·  Applies only after you review and confirm.`)
  function draw() {
    list.replaceChildren(...(paths.length ? paths.map((path, i) => h('li', { class: main && i === 0 ? 'primary' : null },
      h('span', { class: 'mono' }, path), driveBadge(path),
      main && i === 0 ? h('span', { class: 'badge ok' }, T('기본 작업 폴더', 'Default work folder')) : null,
      users?.(path),
      main && i > 0 ? button(T('기본으로', 'Make default'), 'small', () => {
        paths.unshift(...paths.splice(i, 1))
        draw()
        say?.(T(`기본 작업 폴더: ${paths[0]}  ·  검토 후 적용됩니다.`, `Default work folder: ${paths[0]}  ·  Applies after review.`))
      }, { 'data-fk': 'folder-primary:' + i }) : null,
      button(T('목록에서 제외', 'Remove from list'), 'small quiet', () => {
        paths.splice(i, 1)
        draw()
        say?.(counted())
      }, { 'data-fk': 'folder-remove:' + i }))) : [h('li', { class: 'muted' }, T('추가한 폴더가 없습니다.', 'No folders added yet.'))]))
    const drives = paths.filter(isDriveRoot)
    caution.hidden = !drives.length
    caution.textContent = drives.length ? T(`${drives.join(', ')}: 드라이브 전체를 허용합니다. 꼭 필요한 경우에만 쓰세요. Windows와 프로그램 폴더 같은 보호 폴더는 파일 도구에서 계속 차단됩니다.`,
      `${drives.join(', ')}: allows the whole drive. Use it only when you need it. Protected folders, such as Windows and program folders, stay blocked for the file tools.`) : ''
    onChange?.()
  }
  // A typed but not yet added path is what the owner means: reviewing adds it rather than failing.
  function flush() {
    const value = input.value.trim().replace(/^"(.*)"$/, '$1').trim()
    if (!value) return null
    if (!isLocalPath(value)) return /^[a-z]:$/i.test(value) ?
      T(`드라이브 전체는 ${value}\\ 처럼 끝에 \\를 붙여 입력하세요.`, `For a whole drive, end it with \\, as in ${value}\\.`) :
      T('드라이브 문자로 시작하는 전체 경로를 입력하세요. 예: D:\\Projects 또는 드라이브 전체 D:\\',
        'Enter a full path that starts with a drive letter, for example D:\\Projects, or D:\\ for a whole drive.')
    input.value = ''
    if (!paths.some(p => samePath(p, value))) paths.push(value)
    draw()
    return null
  }
  const add = button(T('경로 추가', 'Add path'), '', () => {
    const problem = flush()
    say?.(problem ?? counted(), problem ? 'error' : '')
    input.focus()
  }, { 'data-fk': id + '-add' })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); add.click() } })
  draw()
  return {
    el: h('div', { class: 'sheet-section' },
      h('label', { class: 'field-label', for: id }, label ?? T('허용할 최상위 폴더 (각 폴더의 하위 폴더 포함)', 'Top-level folders to allow (each with its subfolders)')),
      list, caution, pathRow(input, 'folder', add),
      h('p', { class: 'hint' }, T('경로를 입력하거나 ‘폴더 선택…’으로 넣은 뒤 ‘경로 추가’를 누르세요. 드라이브 전체는 D:\\처럼 씁니다. 입력한 채 검토하면 목록에 추가됩니다.',
        'Type a path or fill it in with Choose folder…, then press Add path. Write a whole drive as D:\\. A path still in the box is added when you review.'))),
    paths: () => [...paths],
    focus: () => input.focus(),
    redraw: draw,
    setPrimary(value) { main = !!value; draw() },
    flush,
  }
}

export function limitsEditor(initial = { write: false, commands: 'none' }) {
  const name = 'commands-' + ++editors
  const write = check(T('파일 쓰기 허용', 'Allow file writing'), { checked: initial.write, 'data-fk': 'write' })
  let locked = false
  const hint = h('p', { class: 'hint' })
  const options = [
    ['none', T('명령 없음', 'No commands'), T('작업자는 허용 폴더의 파일만 다룹니다.', 'Agents work only with files in the allowed folders.')],
    ['named', T('지정 프로그램만 (MCP·스킬 카탈로그 포함)', 'Named programs only (with MCP and skill catalogs)'),
      T('이 연결에 등록한 프로그램과 카탈로그만 실행합니다.', 'Only programs and catalogs registered on this connection run.')],
    ['all', T('전체 명령', 'All commands'), T('작업 폴더 밖에서도 모든 명령을 실행할 수 있습니다.', 'Any command can run, also outside the work folders.')],
  ].map(([value, title, text]) => {
    const input = h('input', { type: 'radio', name, value, checked: initial.commands === value, 'data-fk': 'commands-' + value })
    return { value, input, el: h('label', { class: 'option' }, input,
      h('span', null, h('span', { class: 'option-title' }, title), h('span', { class: 'option-text' }, text))) }
  })
  const commands = () => options.find(o => o.input.checked)?.value ?? 'none'
  function sync() {
    const all = commands() === 'all'
    if (all) write.input.checked = true
    write.input.disabled = all || locked
    write.label.classList.toggle('off', all || locked)
    for (const o of options) {
      o.input.disabled = locked
      o.el.classList.toggle('off', locked && !o.input.checked)
    }
    hint.textContent = locked ? T('전체 권한이 켜져 있어 파일 쓰기와 전체 명령으로 고정됩니다.', 'Full access is on, so file writing and all commands are fixed.') :
      all ? T('전체 명령은 파일 쓰기 허용이 필요합니다.', 'All commands requires file writing.') :
      commands() === 'named' ? T('실행 도구는 파일 읽기 전용이어도 외부에 쓰거나 통신할 수 있습니다.', 'Tools can write elsewhere or reach the network even with read-only file access.') : ''
    hint.hidden = !hint.textContent
  }
  for (const o of options) o.input.addEventListener('change', sync)
  sync()
  return {
    el: h('fieldset', { class: 'sheet-section' }, h('legend', { class: 'field-label' }, T('파일과 명령 범위', 'File and command limits')),
      write.label, h('div', { class: 'option-list' }, options.map(o => o.el)), hint),
    value: () => ({ write: write.input.checked, commands: commands() }),
    set(value) {
      write.input.checked = !!value.write
      for (const o of options) o.input.checked = o.value === value.commands
      sync()
    },
    lock(on) {
      locked = !!on
      sync()
    },
  }
}

// ---------- full access ----------

// One switch for owners who do not want to manage limits: file writing and all commands for one managed agent that works
// from the first allowed folder and stays until it is turned off. It is never on unless the owner turns it on, or it
// already is. Turning it off ends that agent's grant and starts the limits again from read only with no commands.
// value() is { fullAccess: true } while on, { fullAccess: false } after an explicit off, and {} if never touched.
const fullRisk = () => T('전체 명령은 이 PC의 Windows 사용자 권한으로 실행되어 허용 폴더 밖에도 닿습니다. 직접 끌 때까지 유지되고, 관리자 권한으로 올라가지는 않습니다. 보호 폴더는 파일 도구에서 계속 차단됩니다. 검토 화면에서 한 번 명시적으로 확인합니다.',
  'All commands run as your Windows user on this PC and reach beyond the allowed folders. It stays until you turn it off and never elevates to administrator. Protected folders stay blocked for the file tools. You confirm it once, explicitly, in the review.')
const agentName = agent => agent ? h('span', { class: 'mono' }, agent) : T('main (자동)', 'main (automatic)')
// Where the policy mode lives once the connection is active.
export const policyPlace = () => T('연결과 권한 → 에이전트 정책 (작업 폴더, 프로젝트 지침, 샌드박스, 승인)',
  'Connections and access → Agent policy (work folders, project instructions, sandbox, approvals)')
const policyText = () => T(`여러 드라이브나 폴더별 규칙이 필요하면 연결 승인 뒤 ‘${policyPlace()}’을 쓰세요.`,
  `For several drives or per-folder rules, use “${policyPlace()}” after the connection is approved.`)

// folder is the saved full-access folder and first the saved first folder: a custom folder set by editing the grant
// stays while the first folder stays and the custom folder is still allowed (the review shows the server's answer).
export function fullAccessEditor({ on = false, agent = null, folder = null, first = null, folders, limits } = {}) {
  const input = h('input', { type: 'checkbox', role: 'switch', checked: on, 'data-fk': 'full-access' })
  let touched = false
  const body = h('div', { class: 'full-body' })
  const el = h('section', { class: 'sheet-section full-access' },
    h('label', { class: 'switch' }, input, h('span', null,
      h('span', { class: 'option-title' }, T('전체 권한', 'Full access')),
      h('span', { class: 'option-text' }, T('기존 방식: 작업 폴더 하나에서 명령 제한 없이 쓰는 모드. 파일 쓰기와 전체 명령, 첫 폴더가 기본 작업 폴더, 직접 끌 때까지 유지',
        'The existing mode: one work folder with unrestricted commands. File writing and all commands, the first folder as the default work folder, kept until you turn it off')),
      h('span', { class: 'option-text' }, policyText()))),
    body)
  function refresh() {
    const full = input.checked
    el.classList.toggle('on', full)
    const paths = folders.paths()
    const custom = on && folder && first && !samePath(folder, first)
    const kept = custom && paths[0] && samePath(paths[0], first) && paths.some(p => within(p, folder))
    const root = kept ? folder : paths[0]
    render(body, full ? [
      facts([
        [T('작업자 ID', 'Agent ID'), agentName(agent)],
        [T('기본 작업 폴더', 'Default work folder'), root ? h('span', null, h('span', { class: 'mono' }, root), ' ', driveBadge(root)) :
          h('span', { class: 'muted' }, T('아래에 폴더를 추가하세요', 'Add a folder below'))],
        [T('기간', 'Period'), untilOffText()],
      ]),
      custom ? noteBox(T(`권한 수정으로 정한 작업 폴더 ${folder}는 첫 폴더가 바뀌거나 그 폴더가 더 이상 허용되지 않을 때까지 유지됩니다. 그때는 같은 ID로 새 첫 폴더로 옮겨지고 실행 환경이 새로 시작됩니다.`,
        `The work folder ${folder} set by editing the grant is kept unless the first folder changes or that folder is no longer allowed. Then the agent moves to the new first folder under the same ID, and its runtime starts fresh.`), 'info') : null,
      noteBox(fullRisk(), 'danger'),
    ] : touched && on ? noteBox(T(`끄면 전체 권한 작업자 ${agent ?? 'main'}의 권한이 종료되고, 기본값은 읽기 전용 · 명령 없음입니다. 필요하면 아래에서 다시 고르세요.`,
      `Turning it off ends the full-access agent ${agent ?? 'main'}'s grant, and the default becomes read only with no commands. Choose again below if needed.`), 'warn') :
      h('p', { class: 'hint' }, T('꺼 두면 아래에서 폴더와 파일·명령 범위를 직접 고릅니다. 작업자 권한은 따로 부여합니다.',
        'While off, choose the folders and file and command limits below. Agent access is granted separately.')))
  }
  function sync() {
    const full = input.checked
    limits.lock(full)
    if (full) limits.set({ write: true, commands: 'all' })
    folders.setPrimary(full)
    refresh()
  }
  input.addEventListener('change', () => {
    touched = true
    if (!input.checked) limits.set({ write: false, commands: 'none' })
    sync()
  })
  sync()
  return {
    el, refresh,
    on: () => input.checked,
    set(value) {
      if (input.checked === !!value) return
      input.checked = !!value
      input.dispatchEvent(new Event('change'))
    },
    value: () => input.checked ? { fullAccess: true } : touched ? { fullAccess: false } : {},
  }
}

// The resulting full-access folder: the server's answer (it may be a custom subfolder), else the first folder.
const fullFolderOf = (plan, folders) => typeof plan?.fullFolder === 'string' && plan.fullFolder ? plan.fullFolder : folders?.[0]
// What full access will be after a reviewed change: its agent, default folder and effects, or what turning it off ends.
function fullReview(plan, request, before) {
  const folders = Array.isArray(plan.folders) ? plan.folders : request.folders ?? []
  const agent = typeof plan.fullAgent === 'string' ? plan.fullAgent : null
  const root = fullFolderOf(plan, folders)
  if (request.fullAccess === true) return h('section', { class: 'sheet-section full-access on' },
    h('h3', null, before ? T('전체 권한 유지', 'Full access stays on') : T('전체 권한 켜기', 'Turn on full access')),
    facts([
      [T('작업자 ID', 'Agent ID'), agentName(agent)],
      [T('기본 작업 폴더', 'Default work folder'), root ? h('span', null, h('span', { class: 'mono' }, root), ' ', driveBadge(root)) : '—'],
      [T('파일', 'Files'), T('읽기·쓰기', 'Read and write')],
      [T('명령', 'Commands'), T('전체 명령 · 허용 폴더 밖 포함', 'All commands · also outside the allowed folders')],
      [T('기간', 'Period'), untilOffText()],
      [T('관리자 권한', 'Administrator'), T('상승 없음', 'Never elevated')],
    ]),
    noteBox(fullRisk(), 'danger'))
  if (request.fullAccess === false && before) return h('section', { class: 'sheet-section' },
    h('h3', null, T('전체 권한 끄기', 'Turn off full access')),
    noteBox(T(`전체 권한 작업자 ${before}의 권한이 종료됩니다. 다른 작업자에게는 ‘권한 부여…’로 필요한 만큼만 주세요.`,
      `The full-access agent ${before}'s grant ends. Give other agents only what they need with “New grant…”.`), 'warn'))
  return null
}
const fullConsent = () => consent(T('전체 권한의 위험을 확인했습니다. 직접 끌 때까지 이 작업자가 Windows 사용자 권한으로 모든 명령을 실행하는 데 동의합니다.',
  'I have checked the risk of full access and agree that this agent runs any command as my Windows user until I turn it off.'), true)
const driveNote = folders => {
  const drives = folders.filter(isDriveRoot)
  return drives.length ? noteBox(T(`${drives.join(', ')}: 드라이브 전체를 허용합니다. 보호 폴더는 파일 도구에서 계속 차단됩니다.`,
    `${drives.join(', ')}: allows the whole drive. Protected folders stay blocked for the file tools.`), 'warn') : null
}

// ---------- pairing presets ----------

// A new connection starts with an agent policy (one agent, ID chosen by the server) unless the owner picks Manual.
// The connection's own limits stay read only with no commands for a policy (dormant manual rights).
// Folders are optional for every preset. A policy preset without folders gets a new work folder that the server
// creates on apply: the preview already names its absolute path (plan.autoWorkspace). Manual without folders
// approves a connection with no scope and no agent.
const PAIRS = ['full', 'auto', 'read', 'manual']
const SANDBOX_OF = { full: 'danger-full-access', auto: 'workspace-write', read: 'read-only' }
const pairTitle = id => ({ full: T('전체 접근', 'Full access'), auto: T('작업 폴더', 'Workspace'), read: T('읽기 전용', 'Read only'), manual: T('수동', 'Manual') })[id]
const pairText = id => ({
  full: T('묻지 않고 모든 로컬 드라이브에서 읽고 쓰며 어떤 명령이든 실행합니다.', 'Reads, writes and runs any command on every local drive, without asking.'),
  auto: T('작업 폴더 안에서 읽고 씁니다. 폴더 밖과 명령은 먼저 묻습니다.', 'Reads and writes in the work folder. Asks before anything outside it and before commands.'),
  read: T('읽기만 합니다. 쓰기, 폴더 밖, 명령은 먼저 묻습니다.', 'Reads only. Asks before writes, anything outside the folder, and commands.'),
  manual: T('고급: 폴더와 작업자 권한을 승인 뒤 직접 정합니다. 스킬·MCP는 동기화하지 않습니다.',
    'Advanced: set folders and agent access yourself after approval. Skills and MCP are not synced.'),
})[id]
function pairPicker(onChange) {
  const name = 'pair-' + ++editors
  const options = PAIRS.map(id => {
    const input = h('input', { type: 'radio', name, value: id, checked: id === 'full', 'data-fk': 'pair:' + id })
    input.addEventListener('change', () => onChange?.())
    return h('label', { class: 'option' }, input, h('span', null,
      h('span', { class: 'option-title' }, pairTitle(id), id === 'full' ? [' ', h('span', { class: 'badge muted' }, T('기본', 'Default'))] : null),
      h('span', { class: 'option-text' }, pairText(id))))
  })
  const el = h('fieldset', { class: 'sheet-section' }, h('legend', { class: 'field-label' }, T('에이전트 정책', 'Agent policy')),
    h('div', { class: 'option-list' }, options))
  return { el, value: () => el.querySelector('input:checked')?.value ?? 'full' }
}
const pairRisk = drives => T(`전체 접근: 이 에이전트가 ${drives.length ? drives.join(', ') : '모든 로컬 NTFS 드라이브'}에서 묻지 않고 읽고 쓰며 어떤 명령이든 이 PC의 Windows 사용자 권한으로 실행합니다. 관리자 권한으로 올라가지 않으며 보호 폴더는 파일 도구에서 계속 차단됩니다. 나중에 ‘에이전트 정책’에서 낮출 수 있습니다.`,
  `Full access: this agent reads and writes on ${drives.length ? drives.join(', ') : 'every local NTFS drive'} without asking and runs any command as your Windows user on this PC. It never elevates to administrator, and protected folders stay blocked for the file tools. You can lower it later in Agent policy.`)

// ---------- public address ----------

function addressProblem(address) {
  let url = null
  try { url = new URL(address) } catch { /* reported below */ }
  return url && url.protocol === 'https:' && url.origin === address ? null :
    T('https://로 시작하는 도메인만 입력하세요. 경로와 /mcp는 제외합니다.', 'Enter a domain that starts with https:// only, without a path or /mcp.')
}

export async function openAddress() {
  const s = sheet({ title: T('공개 주소 설정', 'Public address') })
  const input = h('input', { type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://pc.example.com', 'data-fk': 'address' })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); review() } })

  async function edit(message, kind) {
    s.title(T('공개 주소 설정', 'Public address'))
    const r = await attempt(s, null, () => connection('inspect', { action: 'inspect' }))
    if (r.error) return loadFailed(s, () => edit())
    s.onRefresh = () => edit()
    const info = r.value
    const port = Number.isInteger(info.port) ? info.port : null
    const endpoint = typeof info.endpoint === 'string' ? info.endpoint : null
    const why = info.invalid ? T('설정 오류가 있습니다. 일손 홈의 config.json을 확인하세요.', 'The settings have an error. Check config.json in the Ilson home.') :
      info.live ? T('주소는 서버를 종료한 뒤에만 바꿀 수 있습니다.', 'The address can be changed only after the server shuts down.') :
      Number.isFinite(info.until) ? T('신규 연결 받기를 중지한 뒤 바꿀 수 있습니다.', 'It can be changed after you stop accepting new connections.') :
      info.pinned && info.configured ? T('이 일손 홈의 주소는 첫 서버 시작 때 고정되었습니다.', 'This Ilson home\'s address was fixed at the first server start.') : null
    const current = facts([
      [T('서버', 'Server'), serverText(info)],
      [T('공개 주소', 'Public address'), endpoint ? h('span', { class: 'mono' }, endpoint.replace(/\/mcp$/, '')) :
        info.pinned ? T('고정 주소와 다름 · 복원 필요', 'Differs from the fixed address · restore it') : T('설정 안 됨', 'Not set')],
      [T('로컬 전달 대상', 'Local forwarding target'), port ? h('span', { class: 'mono' }, 'http://127.0.0.1:' + port) : '—'],
    ])
    if (why) {
      s.show([current, noteBox(why, 'warn')], [spacer(), closeButton(s, 'primary')])
      return s.say(message ?? why, kind)
    }
    s.show([current,
      info.pinned && !info.configured ? noteBox(T('이 일손 홈에서 처음 사용한 공개 주소를 복원하세요. 다른 주소로는 서버를 시작할 수 없습니다.',
        'Restore the public address this Ilson home first used. The server cannot start with another address.'), 'warn') : null,
      field(T('공개 HTTPS 주소', 'Public HTTPS address'), input, T('https://로 시작하는 도메인만 입력하세요. 경로와 /mcp는 제외합니다.',
        'Enter a domain that starts with https:// only, without a path or /mcp.')),
      h('p', { class: 'sub' }, T(`이 주소로 들어온 HTTPS 요청을 ${port ? 'http://127.0.0.1:' + port : '로컬 서버'}로 전달하는 터널이나 프록시는 따로 구성합니다.`,
        `A tunnel or proxy that forwards HTTPS requests for this address to ${port ? 'http://127.0.0.1:' + port : 'the local server'} is set up separately.`))],
    [closeButton(s), spacer(), button(T('주소 저장 검토', 'Review address'), 'primary', review)])
    s.say(message ?? T('주소는 서버가 꺼져 있을 때만 바꿀 수 있습니다.', 'The address can be changed only while the server is off.'), kind)
    input.focus()
  }

  async function review() {
    if (s.busy) return
    const address = input.value.trim().replace(/\/$/, '')
    const problem = addressProblem(address)
    if (problem) { s.say(problem, 'error'); input.focus(); return }
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'address', address }))
    if (r.error) return
    const plan = r.value
    s.onRefresh = null
    s.title(T('공개 주소 설정 · 검토', 'Public address · review'))
    const agree = consent(agreeText())
    s.show([
      reviewHead(T('공개 HTTPS 주소 저장', 'Save the public HTTPS address'), facts([
        [T('공개 주소', 'Public address'), h('span', { class: 'mono' }, plan.address)],
        [T('MCP 주소', 'MCP address'), h('span', { class: 'mono' }, plan.address + '/mcp')],
        [T('로컬 전달 대상', 'Local forwarding target'), h('span', { class: 'mono' }, 'http://127.0.0.1:' + plan.port)],
      ])),
      noteBox(T('첫 서버 시작 후 이 일손 홈의 주소가 고정됩니다. HTTPS 전달과 서버 시작은 별도입니다.',
        'After the first server start, this Ilson home\'s address is fixed. HTTPS forwarding and starting the server are separate steps.'), 'warn'),
      agree.label,
    ], [backButton(() => edit()), spacer(), consented(T('주소 저장', 'Save address'), 'primary', [agree],
      () => apply({ action: 'address', address, revision: plan.revision }))])
    s.say(reviewedText())
  }

  async function apply(request) {
    if (s.busy) return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), async () => applied(await connection('apply', request)))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) : edit(errorText(r.error), 'error')
    s.result = true
    s.onRefresh = null
    s.title(T('공개 주소 설정', 'Public address'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('주소를 저장했습니다.', 'The address was saved.'))),
      h('ol', { class: 'steps' },
        h('li', null, T('공개 주소에서 로컬 전달 대상으로 HTTPS 전달을 구성하세요.', 'Set up HTTPS forwarding from the public address to the local forwarding target.')),
        h('li', null, T('개요에서 서버를 시작하세요. 첫 시작 후 이 주소가 고정됩니다.', 'Start the server on the Overview. The address is fixed after the first start.')),
        h('li', null, T('‘새 연결 받기…’에서 클라이언트 연결을 승인하세요.', 'Approve the client\'s connection in “Accept a connection…”.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('주소를 저장했습니다. 개요에서 서버를 시작하세요.', 'The address was saved. Start the server on the Overview.'), 'ok')
  }

  edit()
  return s.closed
}

// ---------- MCP forwarding port ----------

// Only the local port the MCP server listens on changes. The public address, sign-ins, connections and every other
// setting stay, and Ilson never touches the tunnel or proxy: the owner moves the external forwarding themselves.
const SUGGESTED_PORT = 24026
const RESERVED_PORT = 24025
const pagePort = () => {
  const value = Number(globalThis.location?.port)
  return Number.isInteger(value) && value > 0 ? value : null
}
const target = port => 'http://127.0.0.1:' + port

function portProblem(value, current) {
  if (!/^\d{1,5}$/.test(value)) return T('1024에서 65535 사이의 숫자를 입력하세요.', 'Enter a number from 1024 to 65535.')
  const port = Number(value)
  if (port < 1024 || port > 65535) return T('1024에서 65535 사이의 포트를 입력하세요.', 'Enter a port from 1024 to 65535.')
  if (port === RESERVED_PORT || port === pagePort()) return T(`${port}번은 이 관리 화면이 쓰는 포트입니다. 다른 포트를 입력하세요.`,
    `Port ${port} belongs to this manager page. Enter another port.`)
  if (port === current) return T('현재 포트와 같습니다. 새 포트를 입력하세요.', 'That is the current port. Enter a new port.')
  return null
}
// The shared connection wording speaks about addresses and names; these refusals get port wording.
function portError(error) {
  const text = error instanceof OperatorError ? {
    running: T('서버를 종료하고 신규 연결 받기를 중지한 뒤 포트를 바꾸세요.', 'Shut down the server and stop accepting new connections before you change the port.'),
    port: T('1024에서 65535 사이의 포트를 입력하세요.', 'Enter a port from 1024 to 65535.'),
    reserved: T(`${RESERVED_PORT}번은 관리 화면 포트입니다. 다른 포트를 입력하세요.`, `Port ${RESERVED_PORT} is the manager page's port. Enter another port.`),
    unchanged: T('현재 포트와 같습니다. 새 포트를 입력하세요.', 'That is the current port. Enter a new port.'),
    invalid: T('포트 입력을 확인하세요.', 'Check the port you entered.'),
    stale: T('검토한 뒤 서버 상태나 설정이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 다시 검토하세요.',
      'The server state or settings changed after the review. Nothing was changed. Review again.'),
  }[error.code] : null
  return text ?? errorText(error)
}

export async function openPort() {
  const s = sheet({ title: T('MCP 전달 포트', 'MCP forwarding port') })
  const input = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', maxlength: '5',
    placeholder: String(SUGGESTED_PORT), class: 'mono', 'data-fk': 'port' })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); review() } })
  let current = null, endpoint = null

  async function edit(message, kind) {
    s.title(T('MCP 전달 포트', 'MCP forwarding port'))
    const r = await attempt(s, null, () => connection('inspect', { action: 'inspect' }))
    if (r.error) return loadFailed(s, () => edit())
    s.onRefresh = () => edit()
    const info = r.value
    current = Number.isInteger(info.port) ? info.port : null
    endpoint = typeof info.endpoint === 'string' ? info.endpoint.replace(/\/mcp$/, '') : null
    const why = info.invalid || current === null ? T('설정 오류가 있습니다. 일손 홈의 config.json을 확인하세요.', 'The settings have an error. Check config.json in the Ilson home.') :
      info.live ? T('포트는 서버를 종료한 뒤에만 바꿀 수 있습니다.', 'The port can be changed only after the server shuts down.') :
      Number.isFinite(info.until) ? T('신규 연결 받기를 중지한 뒤 바꿀 수 있습니다.', 'It can be changed after you stop accepting new connections.') : null
    const now = facts([
      [T('서버', 'Server'), serverText(info)],
      [T('로컬 전달 대상', 'Local forwarding target'), current ? h('span', { class: 'mono' }, target(current)) : '—'],
      [T('공개 주소 (유지)', 'Public address (kept)'), endpoint ? h('span', { class: 'mono' }, endpoint) : T('설정 안 됨', 'Not set')],
    ])
    if (why) {
      s.show([now, noteBox(why, 'warn')], [spacer(), closeButton(s, 'primary')])
      return s.say(message ?? why, kind)
    }
    const suggest = current === SUGGESTED_PORT ? null : button(T(`${SUGGESTED_PORT} 사용`, `Use ${SUGGESTED_PORT}`), 'small', () => {
      input.value = String(SUGGESTED_PORT)
      input.focus()
    }, { 'data-fk': 'port-suggest' })
    s.show([now,
      field(T('새 로컬 포트 (1024~65535)', 'New local port (1024 to 65535)'), h('div', { class: 'row' }, input, suggest),
        T(`MCP 서버가 이 PC에서 듣는 포트만 바뀝니다. ${RESERVED_PORT}번과 이 관리 화면 포트는 쓸 수 없습니다.`,
          `Only the port the MCP server listens on here changes. Port ${RESERVED_PORT} and this manager page's port cannot be used.`)),
      noteBox(T('일손은 터널이나 프록시를 바꾸지 않습니다. 바꾼 뒤 외부 전달 대상을 새 포트로 직접 옮기세요.',
        'Ilson does not change your tunnel or proxy. After the change, move the external forwarding to the new port yourself.'), 'info')],
    [closeButton(s), spacer(), button(T('포트 변경 검토', 'Review port'), 'primary', review)])
    s.say(message ?? T('공개 주소와 연결, 로그인은 그대로 유지됩니다.', 'The public address, connections and sign-ins are kept.'), kind)
    input.focus()
  }

  async function review() {
    if (s.busy) return
    const value = input.value.trim()
    const problem = portProblem(value, current)
    if (problem) { s.say(problem, 'error'); input.focus(); return }
    const port = Number(value)
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'port', port }))
    if (r.error) {
      if (['running', 'stale', 'config', 'unchanged'].includes(r.error.code)) return edit(portError(r.error), 'error')
      return s.say(portError(r.error), 'error')
    }
    const plan = r.value
    if (plan.port !== port || !Number.isInteger(plan.previous)) return s.say(T('검토 결과 형식을 확인할 수 없습니다. 새로고침 후 다시 검토하세요.',
      'The review is not recognized. Refresh and review again.'), 'error')
    const address = typeof plan.address === 'string' ? plan.address : null
    const agree = consent(agreeText())
    const forward = consent(T(`서버를 시작하기 전에 외부 전달 대상을 ${target(port)}로 직접 바꾸겠습니다.`,
      `I will point the external forwarding to ${target(port)} myself before starting the server.`))
    s.onRefresh = null
    s.title(T('MCP 전달 포트 · 검토', 'MCP forwarding port · review'))
    s.show([
      reviewHead(T('MCP 서버 로컬 포트 변경', 'Change the MCP server\'s local port'), facts([
        [T('현재', 'Now'), h('span', { class: 'mono' }, target(plan.previous))],
        [T('변경', 'New'), h('span', { class: 'mono' }, target(port))],
        [T('공개 주소', 'Public address'), address ? h('span', null, h('span', { class: 'mono' }, address), T('  ·  바뀌지 않음', '  ·  unchanged')) :
          T('설정 안 됨 · 바뀌지 않음', 'Not set · unchanged')],
      ])),
      noteBox(T(`config.json의 port 값만 바꿉니다. 공개 주소${plan.pinned ? '(고정됨)' : ''}, 연결, 로그인과 다른 설정은 그대로입니다. 일손은 터널이나 프록시를 바꾸지 않으므로, 외부 전달을 ${target(port)}로 옮기기 전에는 공개 주소로 서버에 닿지 않습니다.`,
        `Only the port value in config.json changes. The public address${plan.pinned ? ' (fixed)' : ''}, connections, sign-ins and other settings stay. Ilson does not change your tunnel or proxy, so the public address does not reach the server until you move the external forwarding to ${target(port)}.`), 'warn'),
      agree.label, forward.label,
    ], [backButton(() => edit()), spacer(), consented(T('포트 변경', 'Change port'), 'primary', [agree, forward],
      () => apply({ action: 'port', port, revision: plan.revision }))])
    s.say(reviewedText())
  }

  async function apply(request) {
    if (s.busy) return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), async () => applied(await connection('apply', request)))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) : edit(portError(r.error), 'error')
    s.result = true
    s.onRefresh = null
    s.title(T('MCP 전달 포트', 'MCP forwarding port'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('포트를 저장했습니다.', 'The port was saved.')),
      h('span', { class: 'sub' }, T('새 로컬 전달 대상 ', 'New local forwarding target '), h('span', { class: 'mono' }, target(request.port)))),
    h('ol', { class: 'steps' },
      h('li', null, T(`터널이나 프록시의 전달 대상을 ${target(request.port)}로 바꾸세요.`, `Change the tunnel or proxy to forward to ${target(request.port)}.`)),
      h('li', null, T('개요에서 서버를 시작하세요.', 'Start the server on the Overview.')),
      h('li', null, T('클라이언트의 MCP 주소와 연결은 그대로 씁니다.', 'Clients keep the same MCP address and connections.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('포트를 저장했습니다. 외부 전달을 옮긴 뒤 서버를 시작하세요.', 'The port was saved. Move the external forwarding, then start the server.'), 'ok')
  }

  edit()
  return s.closed
}

// ---------- new connections ----------

const targetFacts = t => facts([
  [T('클라이언트가 밝힌 이름', 'Name given by the client'), t.client],
  [T('리디렉션 대상', 'Redirect target'), h('span', { class: 'mono' }, 'https://' + t.host)],
  [T('요청 시각', 'Requested'), time(t.created) + T(`  ·  ${time(t.expires)}까지 유효`, `  ·  valid until ${time(t.expires)}`)],
])

// Resolves to { approved: <connection key> } after an approval, otherwise undefined.
export async function openEnrollment() {
  const s = sheet({ title: T('새 연결 받기', 'Accept a connection'), wide: true })
  const code = h('input', { type: 'password', autocomplete: 'off', maxlength: '10', spellcheck: 'false', placeholder: 'XXXX-XXXX', 'data-fk': 'code' })
  const label = h('input', { type: 'text', autocomplete: 'off', maxlength: '40', spellcheck: 'false', placeholder: 'laptop-codex', 'data-fk': 'label' })
  // The folder editor sits in an optional, collapsed section: empty is a valid choice for every preset.
  let pair = null
  const folderLabel = h('span')
  const folderTitle = h('span')
  const folderState = h('span', { class: 'small' })
  const folderHint = h('p', { class: 'hint' })
  // Assigned after construction: the editor's first draw already calls onChange.
  let folders = null
  folders = folderEditor([], { say: (text, kind) => s.say(text, kind), label: folderLabel, onChange: () => syncFolders() })
  const folderBox = h('details', { class: 'more pair-folders' },
    h('summary', { 'data-fk': 'pair-folders' }, folderTitle, folderState),
    h('div', { class: 'pair-folders-body' }, folderHint, folders.el))
  const limits = limitsEditor()
  const pairHint = h('p', { class: 'hint' })
  function syncFolders() {
    const manual = pair?.value() === 'manual'
    const paths = folders?.paths() ?? []
    folderTitle.textContent = manual ? T('허용 폴더 지정 (선택)', 'Set allowed folders (optional)') :
      T('기본 작업 폴더 변경 (선택)', 'Change the default work folder (optional)')
    folderState.textContent = paths.length ? '  ·  ' + (manual ? T(`폴더 ${num(paths.length)}개`, count(paths.length, 'folder', 'folders')) : paths[0] +
      (paths.length > 1 ? T(` 외 ${num(paths.length - 1)}개`, ` + ${num(paths.length - 1)}`) : '')) :
      '  ·  ' + (manual ? T('없음', 'none') : T('자동으로 만듦', 'created automatically'))
    folderLabel.textContent = manual ? T('허용할 최상위 폴더 (하위 폴더 포함)', 'Top-level folders to allow (with subfolders)') :
      T('프로젝트 폴더 (하위 폴더 포함 · 첫 폴더가 기본 작업 폴더)', 'Project folders (with subfolders · the first is the default work folder)')
    folderHint.textContent = manual ? T('폴더 없이 승인하면 파일 범위와 작업자가 없는 연결이 됩니다. 나중에 ‘폴더·권한 편집…’에서 추가할 수 있습니다.',
      'Approved without folders, the connection has no file scope and no agent. You can add folders later with “Edit folders and access…”.') :
      T('비워 두면 승인할 때 일손이 새 작업 폴더를 만들어 기본 작업 폴더로 씁니다. 그 경로는 검토 화면에서 먼저 보여 줍니다.',
        'Left empty, Ilson creates a new work folder on approval and uses it as the default work folder. The review shows its path first.')
  }
  function syncPair() {
    const manual = pair.value() === 'manual'
    limits.el.hidden = !manual
    folders.setPrimary(!manual)
    syncFolders()
    pairHint.textContent = manual ? T('수동: 아래 범위만 저장합니다. 승인 뒤 ‘연결과 권한’에서 작업자 권한을 부여하세요.',
      'Manual: only the limits below are saved. Grant agent access in Connections and access after approval.') :
      T('에이전트 ID는 자동으로 정해지며 따로 권한을 부여하지 않아도 됩니다. 스킬·MCP·하네스는 이 PC의 전체 설정을 따릅니다. 프로젝트 지침 자동 적용은 꺼진 채 시작합니다.',
        'The agent ID is chosen automatically; no separate grant is needed. Skills, MCP and the harness follow this PC\'s global settings. Applying project instructions automatically starts off.')
  }
  pair = pairPicker(syncPair)
  syncPair()
  const statusBox = h('div', { class: 'sheet-section' })
  const pendingBox = h('section', { class: 'sheet-section' })
  const approvalBox = h('section', { class: 'sheet-section' },
    h('h3', null, T('로그인 코드로 연결 승인', 'Approve a connection by its sign-in code')),
    h('div', { class: 'form-grid' },
      field(T('내 로그인 화면의 코드 (XXXX-XXXX)', 'Code on my sign-in screen (XXXX-XXXX)'), code,
        T('이 PC에서만 입력하세요. 코드는 검토에만 쓰이고 화면에 다시 표시되지 않습니다.', 'Enter it on this PC only. It is used for the review and not shown again.')),
      field(T('새 연결 이름 (문자, 숫자, 하이픈, 밑줄)', 'New connection name (letters, digits, hyphens, underscores)'), label,
        T('1~40자. 비밀 정보는 넣지 마세요.', '1 to 40 characters. Do not put secrets in it.'))),
    pair.el, pairHint, folderBox, limits.el,
    h('div', { class: 'actions' }, button(T('승인 검토', 'Review approval'), 'primary', () => approveReview(), { 'data-fk': 'approve-review' })))
  let info = null, view = 'main', timer = 0
  s.closed.then(() => { clearTimeout(timer); code.value = '' })

  function fill() {
    const enrolling = Number.isFinite(info.until)
    const list = Array.isArray(info.items) ? info.items : []
    const ready = info.ready === true
    const endpoint = typeof info.endpoint === 'string' ? info.endpoint : null
    render(statusBox,
      facts([
        [T('서버', 'Server'), serverText(info)],
        [T('MCP 주소', 'MCP address'), endpoint ? h('span', { class: 'copyline' }, h('span', { class: 'mono' }, endpoint), copyButton(endpoint)) : T('설정 안 됨', 'Not set')],
        [T('신규 연결', 'New connections'), enrolling ? h('strong', null, T(`받는 중  ·  ${shortTime(info.until)}까지`, `Accepting  ·  until ${shortTime(info.until)}`)) : T('닫힘', 'Closed')],
      ]),
      info.invalid ? noteBox(T('설정 오류가 있습니다. 대기 요청 거절과 받기 중지만 가능합니다.',
        'The settings have an error. Only denying pending requests and stopping acceptance are possible.'), 'danger') : null,
      h('p', { class: 'sub' }, !ready && !enrolling ? checkSetup() : enrolling ?
        T('클라이언트에서 로그인을 시작하세요. 대기 요청은 몇 초 안에 아래에 나타납니다. 이름은 클라이언트가 직접 지정합니다.',
          'Start signing in from the client. Pending requests show up below within seconds. The client chooses its own name.') :
        T('로그인할 준비가 되면 5분간 받으세요. 연결 한 건을 승인하면 즉시 닫힙니다.',
          'When you are ready to sign in, accept for 5 minutes. Accepting closes as soon as one connection is approved.')))
    pendingBox.hidden = !enrolling
    if (enrolling) render(pendingBox,
      h('h3', { class: 'section-title' }, T('대기 요청', 'Pending requests'), h('span', { class: 'count' }, T(`${num(list.length)}건`, num(list.length)))),
      list.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
        h('thead', null, h('tr', null, h('th', null, T('클라이언트가 밝힌 이름', 'Name given by the client')), h('th', null, T('리디렉션 대상', 'Redirect target')),
          h('th', null, T('요청 시각', 'Requested')), h('th', null, T('유효 시각', 'Valid until')), h('th', null, h('span', { class: 'sr' }, T('거절', 'Deny'))))),
        h('tbody', null, list.map(item => h('tr', null,
          h('td', { 'data-label': T('클라이언트', 'Client') }, item.client),
          h('td', { 'data-label': T('리디렉션', 'Redirect'), class: 'mono' }, 'https://' + item.host),
          h('td', { 'data-label': T('요청 시각', 'Requested'), class: 'nowrap' }, time(item.created)),
          h('td', { 'data-label': T('유효 시각', 'Valid until'), class: 'nowrap' }, time(item.expires)),
          h('td', { 'data-label': '' }, button(T('요청 거절…', 'Deny request…'), 'small danger', () => denyReview(item), { 'data-fk': 'deny-' + item.key }))))))) :
        h('div', { class: 'empty' }, h('strong', null, T('대기 중인 요청이 없습니다.', 'No pending requests.')),
          h('span', null, T('클라이언트에 MCP 주소를 등록하고 로그인을 시작하세요.', 'Add the MCP address to the client and start signing in.'))))
    approvalBox.hidden = !(enrolling && ready && list.length > 0)
    const toggle = enrolling ?
      button(list.length ? T(`받기 중지 · 대기 ${num(list.length)}건 거절…`, `Stop accepting · deny ${count(list.length, 'pending request', 'pending requests')}…`) :
        T('받기 중지…', 'Stop accepting…'), 'danger', () => closeReview(), { 'data-fk': 'toggle' }) :
      gate(button(T('5분간 받기…', 'Accept for 5 minutes…'), 'primary', () => openReview(), { 'data-fk': 'toggle' }), ready ? null : checkSetup())
    return [button(T('다시 확인', 'Check again'), 'quiet', () => main(), { 'data-fk': 'reload' }), toggle, spacer(), closeButton(s)]
  }

  async function main(message, kind) {
    view = 'main'
    s.title(T('새 연결 받기', 'Accept a connection'))
    const r = await attempt(s, null, () => connection('inspect', { action: 'inspect' }))
    if (r.error) { view = 'error'; return loadFailed(s, () => main()) }
    info = r.value
    s.onRefresh = () => main()
    s.show([statusBox, pendingBox, approvalBox], fill())
    s.say(message ?? (approvalBox.hidden ? T('검토 후 확인해야 변경이 적용됩니다.', 'Changes apply only after you review and confirm them.') :
      T('승인은 입력한 코드로, 거절은 각 요청의 버튼으로 요청을 구분합니다.', 'Approval finds the request by the code you enter; denial by the button on each request.')), kind)
    schedule()
  }

  // While accepting, pending requests appear by themselves. Only the status parts redraw; typed values stay.
  const signature = v => JSON.stringify([v.live, v.paused, v.ready, v.until, v.invalid, v.endpoint, (v.items ?? []).map(i => i.key)])
  function schedule() {
    clearTimeout(timer)
    timer = s.dialog.isConnected && Number.isFinite(info?.until) ? setTimeout(poll, 4000) : 0
  }
  async function poll() {
    if (!s.dialog.isConnected) return
    if (view === 'main' && !s.busy && !document.hidden && topSheet() === s) {
      try {
        const value = await connection('inspect', { action: 'inspect' })
        if (view === 'main' && !s.busy && s.dialog.isConnected && signature(value) !== signature(info)) {
          info = value
          render(s.actions, fill())
        } else info = value
      } catch { /* "Check again" shows the error. */ }
    }
    schedule()
  }

  function showReview(title, nodes, buttons) {
    view = 'review'
    s.onRefresh = null
    s.title(title)
    s.show(nodes, buttons)
    s.say(reviewedText())
  }
  const backToMain = r => { if (['stale', 'unavailable', 'config'].includes(r.error?.code)) main(errorText(r.error), 'error') }

  async function openReview() {
    if (s.busy) return
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'open' }))
    if (r.error) return backToMain(r)
    const endpoint = typeof info.endpoint === 'string' ? info.endpoint : null
    const agree = consent(agreeText())
    showReview(T('새 연결 받기 · 검토', 'Accept a connection · review'), [
      reviewHead(T('신규 연결을 5분간 받기', 'Accept new connections for 5 minutes'),
        facts([[T('MCP 주소', 'MCP address'), endpoint ? h('span', { class: 'copyline' }, h('span', { class: 'mono' }, endpoint), copyButton(endpoint)) : '—']]),
        h('span', { class: 'sub' }, T('클라이언트에 위 주소를 등록하고 로그인을 시작하세요.', 'Add this address to the client and start signing in.'))),
      noteBox(T('받는 동안에는 외부 클라이언트가 연결을 요청할 수 있습니다. 이 화면을 닫아도 받기 시간은 유지됩니다. 직접 시작한 요청만 승인하세요.',
        'While accepting, outside clients can request a connection. Closing this does not end the acceptance time. Approve only requests you started yourself.'), 'warn'),
      agree.label,
    ], [backButton(() => main()), spacer(), consented(T('5분간 받기', 'Accept for 5 minutes'), 'primary', [agree],
      () => apply({ action: 'open', revision: r.value.revision }, 'open'))])
  }

  async function closeReview() {
    if (s.busy) return
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'close' }))
    if (r.error) return backToMain(r)
    const n = Number(r.value.count) || 0
    const agree = consent(agreeText())
    showReview(T('새 연결 받기 · 검토', 'Accept a connection · review'), [
      reviewHead(T('신규 연결 받기 중지', 'Stop accepting new connections'),
        facts([[T('거절될 대기 요청', 'Pending requests to deny'), T(`${num(n)}건`, num(n))]])),
      noteBox(T('모든 대기 요청을 거절합니다. 이미 승인한 연결과 작업자 권한은 유지됩니다.', 'Denies every pending request. Approved connections and agent grants are kept.'), 'warn'),
      agree.label,
    ], [backButton(() => main()), spacer(), consented(n > 0 ? T(`받기 중지 · 대기 ${num(n)}건 거절`, `Stop accepting · deny ${count(n, 'pending request', 'pending requests')}`) :
      T('받기 중지', 'Stop accepting'), 'danger-filled', [agree], () => apply({ action: 'close', revision: r.value.revision }, 'close'))])
  }

  async function denyReview(item) {
    if (s.busy) return
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'deny', key: item.key }))
    if (r.error) return backToMain(r)
    const agree = consent(agreeText())
    showReview(T('새 연결 받기 · 검토', 'Accept a connection · review'), [
      reviewHead(T('선택한 로그인 요청 거절', 'Deny the selected sign-in request'), targetFacts(r.value.target)),
      noteBox(T('이 요청만 거절합니다. 받기 시간과 다른 요청은 유지됩니다.', 'Denies only this request. The acceptance time and other requests stay.'), 'warn'),
      agree.label,
    ], [backButton(() => main()), spacer(), consented(T('요청 거절', 'Deny request'), 'danger-filled', [agree],
      () => apply({ action: 'deny', key: item.key, revision: r.value.revision }, 'deny'))])
  }

  async function approveReview() {
    if (s.busy) return
    const typed = code.value.trim(), name = label.value.trim()
    const fail = (text, el) => { s.say(text, 'error'); el?.focus() }
    if (!typed) return fail(T('로그인 화면의 코드를 입력하세요.', 'Enter the code from the sign-in screen.'), code)
    if (typed.length > 10) return fail(T('로그인 코드는 10자 이하입니다. 로그인 화면의 코드를 그대로 입력하세요.', 'The sign-in code has at most 10 characters. Enter it exactly as shown.'), code)
    if (!labelOk(name)) return fail(T('연결 이름은 문자, 숫자, 하이픈, 밑줄로 1~40자까지 입력하세요.', 'Use 1 to 40 letters, digits, hyphens or underscores for the connection name.'), label)
    // A path still in the box is what the owner means: it is added, or the section opens on the problem.
    const problem = folders.flush()
    if (problem) {
      folderBox.open = true
      s.say(problem, 'error')
      return folders.focus()
    }
    // No folders is valid for every preset: a policy gets an automatic work folder, Manual gets no scope.
    const paths = folders.paths()
    const preset = pair.value()
    const manual = preset === 'manual'
    const request = manual ? { action: 'approve', code: typed, label: name, folders: paths, ...limits.value() } :
      { action: 'approve', code: typed, label: name, folders: paths, preset, write: false, commands: 'none' }
    code.value = ''
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', request))
    if (r.error) return backToMain(r)
    const plan = r.value
    const policy = manual ? null : parsePolicy(plan.policy)
    if (!manual && (policy?.sandbox !== SANDBOX_OF[preset] || !policy.projects.length)) return s.say(T('검토 결과에 에이전트 정책이나 작업 폴더가 없습니다. 일손 버전을 확인한 뒤 다시 검토하세요.',
      'The review has no agent policy or work folder. Check the Ilson version, then review again.'), 'error')
    const auto = !manual && plan.autoWorkspace === true
    const drives = Array.isArray(plan.drives) ? plan.drives.filter(d => typeof d === 'string') : []
    const planned = Array.isArray(plan.folders) ? plan.folders.filter(d => typeof d === 'string') : paths
    const boxes = [consent(T('직접 시작한 로그인 요청이며 리디렉션 대상과 허용 범위를 확인했습니다.', 'I started this sign-in myself and have checked the redirect target and the scope.'))]
    // Full access is opted into once, here, explicitly.
    if (preset === 'full') boxes.push(consent(T('전체 접근의 위험을 확인했으며, 이 에이전트가 위 드라이브에서 묻지 않고 Windows 사용자 권한으로 어떤 명령이든 실행하는 데 동의합니다.',
      'I have checked the risk of full access and agree that this agent runs any command as my Windows user on the drives above without asking.'), true))
    else if (manual && plan.commands === 'all') boxes.push(consent(T('전체 명령이 작업 폴더 밖에서도 실행될 수 있음을 확인했습니다.', 'I understand that all commands can run outside the work folders.'), true))
    const projects = policy ? h('ul', { class: 'list-plain' }, policy.projects.map((x, i) => h('li', null, h('span', { class: 'mono' }, x.path), ' ', driveBadge(x.path),
      i === 0 ? [' ', h('span', { class: 'badge ok' }, T('기본 작업 폴더', 'Default work folder'))] : null,
      i === 0 && auto ? [' ', h('span', { class: 'badge muted', 'data-fk': 'pair-auto-workspace' }, T('승인 시 새로 만듦', 'Created on approval'))] : null))) : null
    showReview(T('새 연결 받기 · 승인 검토', 'Accept a connection · review approval'), [
      reviewHead(T('입력한 로그인 코드와 일치하는 요청', 'The request that matches the sign-in code'), targetFacts(plan.target)),
      h('section', { class: 'sheet-section' + (preset === 'full' ? ' full-access on' : '') }, h('h3', null, T('승인할 연결', 'Connection to approve')), facts(policy ? [
        [T('연결 이름', 'Connection name'), plan.label],
        [T('에이전트 정책', 'Agent policy'), h('span', null, h('strong', null, pairTitle(preset)), '  ·  ' + sandboxText(policy.sandbox) + '  ·  ' + approvalText(policy.approval))],
        [T('에이전트 ID', 'Agent ID'), policy.agent ? h('span', null, h('span', { class: 'mono' }, policy.agent), T('  ·  자동', '  ·  automatic')) : T('자동', 'Automatic')],
        [policy.projects.length > 1 ? T('프로젝트 폴더', 'Project folders') : T('기본 작업 폴더', 'Default work folder'), projects],
        preset === 'full' ? [T('드라이브', 'Drives'), drives.length ? pathList(drives) : T('모든 로컬 NTFS 드라이브', 'Every local NTFS drive')] : null,
        preset === 'full' ? [T('관리자 권한', 'Administrator'), T('상승 없음', 'Never elevated')] : null,
      ].filter(Boolean) : [
        [T('연결 이름', 'Connection name'), plan.label],
        [T('에이전트 정책', 'Agent policy'), T('수동 · 자동 권한 없음', 'Manual · no automatic access')],
        [T('파일 쓰기', 'File writing'), allowedText(plan.write)],
        [T('명령 실행', 'Commands'), commandsText(plan.commands)],
        [T('최상위 폴더 (하위 폴더 포함)', 'Top-level folders (with subfolders)'), planned.length ? pathList(planned) :
          h('span', { 'data-fk': 'pair-no-scope' }, T('없음 · 파일 범위와 작업자 없음', 'None · no file scope and no agent'))],
      ])),
      auto ? noteBox(T(`승인하면 ${policy.projects[0].path} 폴더를 새로 만들어 기본 작업 폴더로 씁니다. 나중에 ‘에이전트 정책’에서 바꿀 수 있습니다.`,
        `Approving creates the folder ${policy.projects[0].path} and uses it as the default work folder. You can change it later in Agent policy.`), 'info') : null,
      manual && !planned.length ? noteBox(T('폴더 없이 승인합니다. 이 연결은 파일이나 명령을 쓸 수 없고 작업자도 없습니다. 나중에 ‘폴더·권한 편집…’에서 폴더를 추가하고 작업자 권한을 부여하세요.',
        'Approving without folders. This connection cannot use files or commands and has no agent. Add folders later with “Edit folders and access…” and grant agent access.'), 'info') : null,
      preset === 'full' ? noteBox(pairRisk(drives), 'danger') : driveNote(planned),
      noteBox(T(`승인하면 받기가 중지되고 다른 대기 요청 ${num(plan.others)}건이 거절됩니다. `,
        `Approving stops acceptance and denies the other pending requests (${num(plan.others)}). `) +
        (policy ? T('에이전트 정책이 함께 켜지므로 따로 권한을 부여할 필요가 없습니다. 스킬·MCP·하네스는 전체 설정과 동기화됩니다.',
          'The agent policy turns on with it, so no separate grant is needed. Skills, MCP and the harness sync with the global settings.') :
          T('작업자 권한은 별도로 부여합니다.', 'Agent access is granted separately.') +
          (plan.commands === 'none' ? '' : T(' 실행 도구는 파일 읽기 전용이어도 외부에 쓰거나 통신할 수 있습니다.', ' Tools can write elsewhere or reach the network even with read-only file access.'))), 'warn'),
      boxes.map(b => b.label),
    ], [backButton(() => main()), spacer(), consented(T('연결 승인', 'Approve connection'), preset === 'full' ? 'danger-filled' : 'primary', boxes,
      () => apply({ ...request, revision: plan.revision }, 'approve', { ...plan, preset, parsed: policy, auto, scoped: planned.length > 0 }))])
  }

  async function apply(request, kind, plan) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), async () => applied(await connection('apply', request)))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) : main(errorText(r.error), 'error')
    if (kind !== 'approve') return main('✓ ' + ({
      open: T('5분간 받습니다. 클라이언트에서 로그인을 시작하세요.', 'Accepting for 5 minutes. Start signing in from the client.'),
      deny: T('요청 한 건을 거절했습니다.', 'One request was denied.'),
      close: T('신규 연결 받기를 중지했습니다.', 'Stopped accepting new connections.'),
    })[kind], 'ok')
    const key = typeof r.value.connection === 'string' ? r.value.connection : null
    const policy = plan?.parsed ? parsePolicy(r.value.policy) ?? plan.parsed : null
    s.result = key ? { approved: key } : undefined
    view = 'done'
    clearTimeout(timer)
    s.onRefresh = null
    s.title(T('새 연결 받기', 'Accept a connection'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + (policy ? T(`연결을 승인하고 ‘${pairTitle(plan.preset)}’ 에이전트 정책을 켰습니다.`,
      `The connection was approved with the “${pairTitle(plan.preset)}” agent policy.`) : T('연결을 승인했습니다.', 'The connection was approved.'))),
      key ? h('span', { class: 'sub' }, T('연결 키 ', 'Connection key '), h('span', { class: 'mono' }, key)) : null),
    policy ? facts([[T('에이전트 ID', 'Agent ID'), policy.agent ? h('span', { class: 'mono' }, policy.agent) : T('자동', 'Automatic')],
      [T('기본 작업 폴더', 'Default work folder'), policy.projects[0] ? h('span', null, h('span', { class: 'mono' }, policy.projects[0].path),
        plan.auto ? [' ', h('span', { class: 'badge muted' }, T('자동으로 만듦', 'Created automatically'))] : null) : '—']]) : null,
    h('ol', { class: 'steps' },
      h('li', null, T('클라이언트에서 로그인을 마치세요.', 'Finish signing in on the client.')),
      policy ? [
        h('li', null, T('클라이언트에서 일손 도구 목록을 새로고침하거나 새 채팅을 여세요. 에이전트 ID는 자동으로 쓰입니다.',
          'Refresh Ilson\'s tools in the client or open a new chat. The agent ID is used automatically.')),
        h('li', null, T(`바꾸려면 ‘${policyPlace()}’을 여세요. 스킬·MCP·하네스는 전체 설정을 따르며, 이 연결만 바꾸려면 같은 화면의 ‘연결별 설정…’을 쓰세요.`,
          `To change it, open “${policyPlace()}”. Skills, MCP and the harness follow the global settings; to change only this connection, use “Per-connection settings…” on the same screen.`)),
      ] : [
        plan?.scoped ? null : h('li', null, T('이 연결에는 아직 폴더가 없습니다. 연결과 권한 → 고급 → ‘폴더·권한 편집…’에서 폴더를 추가하세요.',
          'This connection has no folders yet. Add them under Connections and access → Advanced → “Edit folders and access…”.')),
        h('li', null, T('연결과 권한 → 고급에서 이 연결에 작업자 권한을 부여하세요. 스킬·MCP는 직접 등록해 부여한 것만 씁니다.',
          'Grant agent access on this connection under Connections and access → Advanced. Only skills and MCP you register and grant are used.'))])],
    [closeButton(s), spacer(), key ? button(T('연결과 권한에서 보기', 'Show in Connections and access'), 'primary', () => s.close()) : null])
    s.say('✓ ' + T('승인했습니다. 클라이언트 로그인을 마친 뒤 도구 목록을 새로고침하세요.', 'Approved. Finish signing in on the client, then refresh its tools.'), 'ok')
  }

  main()
  return s.closed
}

// ---------- scope ----------

// preset.full: true or false opens with the full-access switch already turned that way (still reviewed before it applies).
const scopeTitle = () => T('폴더·권한 편집', 'Edit folders and access')
export async function openScope(key, preset = {}) {
  const s = sheet({ title: scopeTitle(), wide: true })
  let c = null, editor = null, limits = null, full = null
  let wantFull = typeof preset?.full === 'boolean' ? preset.full : null

  async function load(message, kind) {
    s.title(scopeTitle())
    const r = await attempt(s, null, () => details(key))
    if (r.error) return loadFailed(s, () => load())
    if (!r.value.active) {
      s.onRefresh = () => load()
      s.show([noteBox(T('활성 연결만 편집할 수 있습니다. 연결 목록을 새로고침하세요.', 'Only active connections can be edited. Refresh the connection list.'), 'warn')],
        [spacer(), closeButton(s, 'primary')])
      return s.say('')
    }
    c = r.value
    s.target(c.label + '  ·  ' + c.key)
    // The editors start from the saved scope each time it is loaded, as after any refusal.
    const users = path => {
      const n = c.grants.filter(g => (g.code === 'issued' || g.code === 'expired') && g.folder && within(path, g.folder)).length
      return n ? h('span', { class: 'badge muted' }, T(`작업자 ${num(n)}명`, count(n, 'agent', 'agents'))) : null
    }
    full = null
    editor = folderEditor(c.folders, { say: (text, k) => s.say(text, k), users, onChange: () => full?.refresh() })
    limits = limitsEditor({ write: c.write, commands: c.commands })
    full = fullAccessEditor({ on: c.full, agent: c.fullAgent, folder: c.fullGrant?.folder ?? null, first: c.folders[0] ?? null, folders: editor, limits })
    if (wantFull !== null) full.set(wantFull)
    wantFull = null
    edit(message, kind)
  }

  function edit(message, kind) {
    s.onRefresh = () => load()
    s.title(scopeTitle())
    s.show([
      facts([[T('현재 범위', 'Current scope'), summary(c)],
        [T('전체 권한', 'Full access'), c.full ? h('span', null, h('span', { class: 'badge danger' }, T('켜짐', 'On')), ' ', h('span', { class: 'mono' }, c.fullAgent),
          T('  ·  직접 해제할 때까지', '  ·  until you turn it off')) : T('꺼짐', 'Off')]]),
      full.el, editor.el, limits.el,
      noteBox(T('허용 범위를 넓혀도 기존 작업자 권한은 늘어나지 않습니다. 허용 범위를 벗어나는 작업자 권한은 검토 후 영구 종료됩니다. 모든 폴더를 제외하면 이 연결에 작업자 권한을 부여할 수 없습니다.',
        'Widening the scope does not widen existing agent grants. Agent grants outside the scope end for good after review. With every folder removed, no agent access can be granted on this connection.'), 'info'),
    ], [closeButton(s), spacer(), button(T('변경 검토', 'Review changes'), 'primary', review)])
    s.say(message ?? T('변경 검토에서 종료되는 권한과 작업을 확인하세요.', 'Check the grants and tasks that would end in the review.'), kind)
  }

  async function review() {
    if (s.busy) return
    const problem = editor.flush()
    if (problem) return s.say(problem, 'error')
    const request = { action: 'scope', key, baseline: c.baseline, folders: editor.paths(), ...limits.value(), ...full.value() }
    if (request.fullAccess === true && !request.folders.length) return s.say(T('전체 권한에는 기본 작업 폴더가 필요합니다. 폴더를 하나 이상 추가하세요.',
      'Full access needs a default work folder. Add at least one folder.'), 'error')
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', request))
    if (r.error) return r.error.code === 'changed' ? load(errorText(r.error), 'error') : undefined
    const plan = r.value
    // affected lists only grants that end for good; moving is the full-access agent that keeps its ID in a new folder.
    // tasks covers both, so the stop count and consent cover the move too.
    const affected = (Array.isArray(plan.affected) ? plan.affected : []).map(rawGrant)
    const moving = plan.moving && typeof plan.moving === 'object' ? {
      agent: String(plan.moving.agent ?? c.fullAgent ?? '—'), from: String(plan.moving.from ?? '—'), to: String(plan.moving.to ?? '—') } : null
    const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
    const stopping = affected.length || moving
    const added = new Set(plan.added ?? []), removed = Array.isArray(plan.removed) ? plan.removed : []
    const folders = Array.isArray(plan.folders) ? plan.folders : []
    const masked = c.grants.some(g => g.masked && g.code !== 'ended')
    const users = path => {
      const n = c.grants.filter(g => (g.code === 'issued' || g.code === 'expired') && g.folder && within(path, g.folder)).length
      return n ? T(`  ·  이 폴더를 쓰는 작업자 ${num(n)}명`, `  ·  agents using this folder: ${num(n)}`) + (masked ? T(' (가려진 작업자 제외)', ' (masked agents not counted)') : '') : ''
    }
    const boxes = [consent(agreeText())]
    // The explicit full-access review is asked once: when it is turned on, not again while it only stays on.
    if (request.fullAccess === true && !c.full) boxes.push(fullConsent())
    else if (plan.commands === 'all' && request.fullAccess !== true) boxes.push(consent(T('전체 명령이 작업 폴더 밖에서도 실행될 수 있음을 확인했습니다.', 'I understand that all commands can run outside the work folders.'), true))
    if (affected.length) boxes.push(consent(T(`작업자 권한 ${num(affected.length)}건의 영구 종료와 그 작업자의 실행 중 작업 중단에 동의합니다.`,
      `I agree to end ${count(affected.length, 'agent grant', 'agent grants')} for good and to stop those agents' running tasks.`), true))
    if (moving) boxes.push(consent(T(`전체 권한 작업자 ${moving.agent}를 같은 ID로 새 작업 폴더로 옮기고, 실행 환경과 작업 기록을 새로 시작하며 실행 중 작업이 중단되는 데 동의합니다.`,
      `I agree to move the full-access agent ${moving.agent} to its new work folder under the same ID, start its runtime and task journal fresh, and stop its running tasks.`), true))
    s.onRefresh = null
    s.title(scopeTitle() + T(' · 검토', ' · review'))
    s.show([
      reviewHead(`${c.label}  ·  ${c.key}  ·  ` + T('폴더·권한 변경', 'folders and access change'), facts([
        [T('현재', 'Now'), summary(c)],
        [T('변경', 'New'), T(`폴더 ${num(folders.length)}개`, count(folders.length, 'folder', 'folders')) + T('  ·  파일 쓰기 ', '  ·  file writing ') +
          allowedText(plan.write) + '  ·  ' + commandsText(plan.commands)],
      ])),
      h('section', { class: 'sheet-section' }, h('h3', null, T('폴더', 'Folders')),
        folders.length || removed.length ? h('ul', { class: 'list-plain' },
          folders.map(p => h('li', null, h('span', { class: added.has(p) ? 'badge ok' : 'badge muted' }, added.has(p) ? T('추가', 'Add') : T('유지', 'Keep')),
            h('span', { class: 'mono' }, p), added.has(p) ? null : h('span', { class: 'small' }, users(p)))),
          removed.map(p => h('li', null, h('span', { class: 'badge danger' }, T('제외', 'Remove')), h('span', { class: 'mono' }, p), h('span', { class: 'small' }, users(p))))) :
          h('p', { class: 'muted' }, T('허용 폴더 없음', 'No allowed folders'))),
      fullReview(plan, request, c.full ? c.fullAgent : null),
      driveNote(folders),
      affected.length ? h('section', { class: 'sheet-section' },
        h('h3', null, T(`영구 종료할 권한 ${num(affected.length)}건`, `Grants to end for good: ${num(affected.length)}`)),
        lines(affected.map(g => [g.agent, grantStatusText(g), T('파일 ', 'files ') + (g.write ? T('읽기·쓰기', 'read and write') : T('읽기 전용', 'read only')),
          T('명령 ', 'commands ') + commandsText(g.commands)].join('  ·  ')), '')) : null,
      moving ? h('section', { class: 'sheet-section' },
        h('h3', null, T(`전체 권한 작업자 ${moving.agent} 이동 (같은 ID)`, `Full-access agent ${moving.agent} moves (same ID)`)),
        facts([[T('이전 작업 폴더', 'Work folder before'), h('span', { class: 'mono' }, moving.from)],
          [T('새 작업 폴더', 'Work folder after'), h('span', { class: 'mono' }, moving.to)]]),
        noteBox(T(`ID ${moving.agent}와 권한은 그대로이며 원격 에이전트는 같은 ID로 계속 호출합니다. 적용하면 실행 환경과 작업 기록(저널)을 따로 새로 시작하고 실행 중 작업은 중단됩니다. 영구 종료가 아닙니다.`,
          `The ID ${moving.agent} and its access stay, and the remote agent keeps calling with the same ID. Applying starts a fresh runtime and a separate new task journal, and running tasks stop. It does not end for good.`), 'warn')) : null,
      stopping ? h('section', { class: 'sheet-section' },
        plan.available ? [h('h3', null, T(`중단 대상 작업 ${num(tasks.length)}건`, `Tasks to stop: ${num(tasks.length)}`)), lines(tasks.map(taskLine), T('없음', 'None'))] :
          h('p', { class: 'muted' }, T('실행 중인 작업 상태 미확인', 'Running task state unknown'))) : null,
      noteBox((folders.length ? '' : T('허용 폴더가 없어 작업자 권한을 부여할 수 없습니다. ', 'With no allowed folders, agent access cannot be granted. ')) +
        (affected.length ? T('종료된 ID는 다시 쓰거나 기간을 재설정할 수 없습니다. 작업 표시가 늦을 수 있고 이미 발생한 변경은 되돌릴 수 없습니다. ',
          'Ended IDs cannot be used again or reset. Tasks may show up late, and changes already made cannot be undone. ') : T('종료할 권한이 없습니다. ', 'No grants will end. ')) +
        (moving ? T('이동하는 작업자의 이미 바뀐 파일은 그대로입니다. ', 'Files the moving agent already changed stay as they are. ') : '') +
        T('등록 프로그램과 카탈로그는 유지되며 기존 작업자 권한은 확대되지 않습니다.', 'Registered programs and catalogs are kept, and existing agent grants are not widened.') +
        (plan.commands === 'none' ? '' : T(' 실행 도구는 폴더 밖에 쓰거나 외부와 통신할 수 있습니다.', ' Tools can write outside the folders or reach the network.')),
      affected.length ? 'danger' : 'warn'),
      boxes.map(b => b.label),
    ], [backButton(() => edit(T('수정한 범위를 다시 검토하세요.', 'Review the edited scope again.'))), spacer(),
      consented(affected.length ? T(`범위 변경 · 권한 ${num(affected.length)}건 종료`, `Change scope · end ${count(affected.length, 'grant', 'grants')}`) : T('범위 변경', 'Change scope'),
        affected.length ? 'danger-filled' : 'primary', boxes, () => apply({ ...request, revision: plan.revision }, plan))])
    s.say(T(`종료할 권한 ${num(affected.length)}건  ·  `, `Grants to end: ${num(affected.length)}  ·  `) +
      (moving ? T(`${moving.agent} 이동(같은 ID)  ·  `, `${moving.agent} moves (same ID)  ·  `) : '') + (!stopping ? T('아직 적용되지 않았습니다.', 'Nothing has been applied yet.') :
      plan.available ? T(`중단 대상 작업 ${num(tasks.length)}건`, `tasks to stop: ${num(tasks.length)}`) : T('실행 상태 미확인', 'run state unknown')))
  }

  async function apply(request, plan) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), async () => applied(await connection('apply', request)))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) : load(errorText(r.error), 'error')
    // Only turning full access on or off gets next steps; any other change closes as before.
    const turned = request.fullAccess === true ? !c.full : request.fullAccess === false && c.full
    if (!turned) return s.close(true)
    s.result = true
    s.onRefresh = null
    s.title(scopeTitle())
    const agent = typeof r.value.fullAgent === 'string' ? r.value.fullAgent : typeof plan?.fullAgent === 'string' ? plan.fullAgent : c.fullAgent ?? 'main'
    const root = fullFolderOf(plan, Array.isArray(plan?.folders) ? plan.folders : request.folders)
    if (request.fullAccess === true) s.show([
      h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('전체 권한을 켰습니다.', 'Full access is on.'))),
      facts([[T('작업자 ID', 'Agent ID'), h('span', { class: 'mono' }, agent)],
        [T('기본 작업 폴더', 'Default work folder'), root ? h('span', { class: 'mono' }, root) : '—'], [T('기간', 'Period'), untilOffText()]]),
      h('ol', { class: 'steps' },
        h('li', null, T(`클라이언트에서 작업자 ${agent}로 바로 작업하세요. 명령은 기본 작업 폴더에서 시작합니다.`, `Work from the client as agent ${agent}. Commands start in the default work folder.`)),
        h('li', null, T('기본 폴더를 바꾸려면 ‘폴더·권한 편집…’에서 다른 폴더의 ‘기본으로’를 누르세요.', 'To change the default folder, press “Make default” on another folder in “Edit folders and access…”.')),
        h('li', null, T('다 쓰면 같은 화면에서 전체 권한을 끄세요. 끄기 전에는 계속 유지됩니다.', 'When you are done, turn full access off on the same screen. It stays on until then.')))],
    [spacer(), closeButton(s, 'primary')])
    else s.show([
      h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('전체 권한을 껐습니다.', 'Full access is off.')),
        h('span', { class: 'sub' }, T(`작업자 ${c.fullAgent ?? agent}의 권한이 종료됐습니다.`, `Agent ${c.fullAgent ?? agent}'s grant has ended.`))),
      h('ol', { class: 'steps' },
        h('li', null, T('필요한 작업자에게만 ‘권한 부여…’로 제한된 권한을 주세요.', 'Give limited access only to the agents that need it with “New grant…”.')),
        h('li', null, T('다시 켜려면 ‘폴더·권한 편집…’에서 전체 권한을 켜고 검토하세요.', 'To turn it on again, switch on full access in “Edit folders and access…” and review.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('적용했습니다.', 'Applied.'), 'ok')
  }

  load()
  return s.closed
}

// ---------- rename ----------

export async function openRename(key) {
  const s = sheet({ title: T('연결 이름 변경', 'Rename connection') })
  const input = h('input', { type: 'text', maxlength: '40', autocomplete: 'off', spellcheck: 'false', 'data-fk': 'name' })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); review() } })
  let c = null

  async function edit(message, kind) {
    s.title(T('연결 이름 변경', 'Rename connection'))
    const r = await attempt(s, null, () => details(key))
    if (r.error) return loadFailed(s, () => edit())
    s.onRefresh = () => edit()
    c = r.value
    s.target(c.label + '  ·  ' + c.key)
    if (!c.active) {
      s.show([noteBox(T('활성 연결만 이름을 바꿀 수 있습니다.', 'Only active connections can be renamed.'), 'warn')], [spacer(), closeButton(s, 'primary')])
      return s.say('')
    }
    s.show([facts([[T('현재 이름', 'Current name'), c.label], [T('연결 키', 'Connection key'), h('span', { class: 'mono' }, c.key)]]),
      field(T('새 연결 이름', 'New connection name'), input, T('새 이름은 문자, 숫자, 하이픈, 밑줄로 1~40자까지 입력하세요. 비밀 정보는 넣지 마세요.',
        'Use 1 to 40 letters, digits, hyphens or underscores. Do not put secrets in it.'))],
    [closeButton(s), spacer(), button(T('이름 검토', 'Review name'), 'primary', review)])
    s.say(message ?? T('권한, 로그인과 실행 중인 작업은 유지됩니다.', 'Grants, the sign-in and running tasks are kept.'), kind)
    input.focus()
  }

  async function review() {
    if (s.busy || !c) return
    const label = input.value.trim()
    if (!labelOk(label)) { s.say(T('새 이름은 문자, 숫자, 하이픈, 밑줄로 1~40자까지 입력하세요.', 'Use 1 to 40 letters, digits, hyphens or underscores for the new name.'), 'error'); return input.focus() }
    if (label === c.label) { s.say(T('현재 이름과 같습니다. 새 이름을 입력하세요.', 'That is the current name. Enter a new name.'), 'error'); return input.focus() }
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'relabel', key, baseline: c.baseline, label }))
    if (r.error) return r.error.code === 'changed' ? edit(errorText(r.error), 'error') : undefined
    const plan = r.value
    s.onRefresh = null
    s.title(T('연결 이름 변경 · 검토', 'Rename connection · review'))
    s.show([reviewHead(T('연결 이름 변경', 'Rename connection'), facts([
      [T('이전 이름', 'Previous name'), plan.previous], [T('새 이름', 'New name'), plan.label], [T('연결 키', 'Connection key'), h('span', { class: 'mono' }, key)]])),
    noteBox(T('CLI에서 기존 이름을 쓰고 있으면 새 이름으로 바꾸세요. 연결 키, 권한, 로그인과 실행 중인 작업은 유지됩니다.',
      'If you use the old name in the CLI, switch to the new one. The connection key, grants, sign-in and running tasks are kept.'), 'info')],
    [backButton(() => edit()), spacer(), button(T('이름 변경', 'Rename'), 'primary', () => apply({ action: 'relabel', key, baseline: c.baseline, label, revision: plan.revision }))])
    s.say(reviewedText())
  }

  async function apply(request) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), async () => applied(await connection('apply', request)))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) : edit(errorText(r.error), 'error')
    s.close(true)
  }

  edit()
  return s.closed
}

// ---------- disconnect and delete ----------

// Disconnecting (revoke) ends a connection for good and keeps its record, listed under "Show disconnected".
// Deleting removes the connection and its own records, revoked or not. Both review the server's preview first and
// apply only the reviewed revision. Neither touches files in the work folders, the global settings or other connections.

const clientText = plan => typeof plan.client === 'string' && plan.client && plan.client !== '—' ?
  `${plan.client}  ` + T('(요청자 제공)', '(given by the requester)') : null
const stateBadge = c => h('span', { class: 'badge ' + stateTone(c.state) }, stateText(c.state))

// Running tasks the change stops. Only shown when there is something to stop, or when the list cannot be read.
function tasksSection(plan) {
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
  if (plan.available && !tasks.length) return null
  return h('section', { class: 'sheet-section' },
    h('h3', null, plan.available ? T(`중단될 작업 ${num(tasks.length)}건`, `Tasks to stop: ${num(tasks.length)}`) : T('실행 상태 미확인', 'Run state unknown')),
    plan.available ? lines(tasks.map(taskLine), '') :
      h('p', { class: 'small' }, T('현재 작업 목록을 읽지 못했습니다. 실행 중인 작업이 있으면 중단됩니다.', 'The current task list cannot be read. Any running task is stopped.')))
}

// Reads the preview for action ('revoke' or 'delete'). Returns { plan, c } or null after showing why.
async function preview(s, action, key, retry) {
  const r = await attempt(s, T('연결을 확인하고 있습니다.', 'Checking the connection.'), () => connection('preview', { action, key }))
  if (r.error) {
    if (r.error.code === 'changed') s.say(action === 'delete' ?
      T('연결을 찾을 수 없습니다. 이미 삭제됐을 수 있습니다. 연결 목록을 새로고침하세요.', 'The connection cannot be found. It may already be deleted. Refresh the connection list.') :
      T('이미 끊겼거나 찾을 수 없는 연결입니다. 연결 목록을 새로고침하세요.', 'This connection is already disconnected or cannot be found. Refresh the connection list.'), 'error')
    loadFailed(s, retry)
    return null
  }
  const plan = r.value
  try { return { plan, c: parseConnection(plan.connection) } } catch (error) {
    s.say(errorText(error), 'error')
    loadFailed(s, retry)
    return null
  }
}

const tagged = (box, fk) => { box.input.dataset.fk = fk; return box }

export async function openRevoke(key) {
  const s = sheet({ title: T('연결 끊기', 'Disconnect'), wide: true })

  async function review(message, kind) {
    s.title(T('연결 끊기 검토', 'Review disconnect'))
    const read = await preview(s, 'revoke', key, () => review())
    if (!read) return
    const { plan, c } = read
    s.onRefresh = () => review()
    s.target(c.label + '  ·  ' + key)
    const grants = c.grants.filter(g => g.code !== 'ended')
    const agree = tagged(consent(T('이 연결을 영구히 끊으며 되돌릴 수 없음을 확인했습니다.', 'I understand this disconnects the connection for good and cannot be undone.'), true), 'revoke-agree')
    const go = consented(T('연결 끊기', 'Disconnect'), 'danger-filled', [agree], () => apply(plan.revision))
    go.dataset.fk = 'revoke-apply'
    s.show([
      reviewHead(T('연결 끊기 · 되돌릴 수 없음', 'Disconnect · cannot be undone'), facts([
        [T('클라이언트', 'Client'), clientText(plan)],
        [T('허용 범위', 'Scope'), summary(c)],
      ])),
      h('section', { class: 'sheet-section' }, h('h3', null, T(`종료될 권한 ${num(grants.length)}건`, `Grants to end: ${num(grants.length)}`)),
        lines(grants.map(grantLine), T('종료될 권한이 없습니다.', 'No grants will end.'))),
      tasksSection(plan),
      noteBox(T('로그인, 모든 작업자 권한, 에이전트 정책과 이 연결만의 스킬·MCP·하네스 설정이 끝나며 다시 켤 수 없습니다. 연결 기록은 ‘종료된 연결 보기’에 남고 나중에 삭제할 수 있습니다. 다시 쓰려면 새 연결을 승인하세요.',
        'The sign-in, every agent grant, the agent policy and this connection\'s own skill, MCP and harness settings end and cannot be turned back on. The record stays under “Show disconnected” and can be deleted later. To use the client again, approve a new connection.'), 'danger'),
      agree.label,
    ], [button(T('취소', 'Cancel'), 'quiet', () => s.close()), spacer(), go])
    s.say(message ?? reviewedText(), kind)
  }

  async function apply(revision) {
    if (s.busy) return
    const r = await attempt(s, T('연결을 끊고 있습니다.', 'Disconnecting.'), async () => applied(await connection('apply', { action: 'revoke', key, revision })))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) :
      review(errorText(r.error) + T(' 연결은 그대로입니다.', ' The connection is unchanged.'), 'error')
    s.result = { revoked: key }
    s.onRefresh = null
    s.title(T('연결 끊기 완료', 'Disconnected'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('연결을 끊었습니다.', 'The connection was disconnected.')),
      h('span', { class: 'sub' }, T('기록은 ‘종료된 연결 보기’에 남습니다. 작업 결과는 활동 화면에서 확인하세요.',
        'The record stays under “Show disconnected”. See task results on the Activity screen.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('연결을 끊었습니다.', 'Disconnected.'), 'ok')
  }

  review()
  return s.closed
}

// Resolves to { deleted: key, cleanupPending } after a delete, otherwise undefined.
export async function openDelete(key) {
  const s = sheet({ title: T('연결 삭제', 'Delete connection'), wide: true })

  async function review(message, kind) {
    s.title(T('연결 삭제 검토', 'Review delete'))
    const read = await preview(s, 'delete', key, () => review())
    if (!read) return
    const { plan, c } = read
    s.onRefresh = () => review()
    s.target(c.label + '  ·  ' + key)
    const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
    const folders = Array.isArray(plan.folders) ? plan.folders.filter(p => typeof p === 'string') : []
    const item = text => h('li', null, text)
    const agree = tagged(consent(T('이 연결과 기록을 영구히 삭제하며 되돌릴 수 없음을 확인했습니다.', 'I understand this deletes the connection and its records for good and cannot be undone.'), true), 'delete-agree')
    const go = consented(T('연결 삭제', 'Delete connection'), 'danger-filled', [agree], () => apply(plan.revision))
    go.dataset.fk = 'delete-apply'
    s.show([
      reviewHead(T('연결 삭제 · 되돌릴 수 없음', 'Delete connection · cannot be undone'), facts([
        [T('상태', 'State'), stateBadge(c)],
        [T('클라이언트', 'Client'), clientText(plan)],
      ])),
      h('div', { class: 'effect-grid' },
        h('section', { class: 'effect gone', 'aria-labelledby': 'delete-gone-h' },
          h('h3', { id: 'delete-gone-h' }, T('삭제됨', 'Deleted')),
          h('ul', null,
            item([plan.available ? T(`실행 중인 작업 중단 · ${num(tasks.length)}건`, `Running tasks are stopped · ${num(tasks.length)}`) :
              T('실행 중인 작업 중단 · 현황 미확인', 'Running tasks are stopped · current list unknown'),
            tasks.length ? h('ul', { class: 'effect-tasks list-plain' }, tasks.map(t => h('li', null, taskLine(t)))) : null]),
            c.revoked ? null : item(T('로그인, 작업자 권한, 에이전트 정책', 'Sign-in, agent grants, agent policy')),
            item(T('이 연결의 정보와 설정', 'This connection\'s data and settings')),
            item(T('이 연결 전용 작업 기록', 'Task records kept only for this connection')))),
        h('section', { class: 'effect kept', 'aria-labelledby': 'delete-kept-h' },
          h('h3', { id: 'delete-kept-h' }, T('그대로 유지', 'Kept')),
          h('ul', null,
            item([T('작업 폴더의 모든 실제 파일 · 자동으로 만든 작업 폴더 포함', 'Every actual file in the work folders, including an automatically created one'),
              folders.length ? h('span', { class: 'effect-paths' }, folders.map(p => h('span', { class: 'mono' }, p))) : null]),
            item(T('전체 스킬·MCP·설정', 'Global skills, MCP and settings')),
            item(T('다른 연결', 'Other connections'))))),
      agree.label,
    ], [button(T('취소', 'Cancel'), 'quiet', () => s.close()), spacer(), go])
    s.say(message ?? reviewedText(), kind)
  }

  async function apply(revision) {
    if (s.busy) return
    const r = await attempt(s, T('연결을 삭제하고 있습니다.', 'Deleting the connection.'), async () => applied(await connection('apply', { action: 'delete', key, revision })))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) :
      review(errorText(r.error) + T(' 삭제되지 않았습니다.', ' Nothing was deleted.'), 'error')
    // Anything but an explicit false: do not claim that every record is gone.
    const pending = r.value.cleanupPending !== false
    s.result = { deleted: key, cleanupPending: pending }
    s.onRefresh = null
    s.title(T('연결 삭제 완료', 'Connection deleted'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('연결을 삭제했습니다.', 'The connection was deleted.')),
      h('span', { class: 'sub' }, T('작업 폴더의 파일은 그대로입니다.', 'Files in the work folders are unchanged.'))),
    pending ? noteBox(T('접근 권한과 연결 정보는 삭제했습니다. 이 연결의 로컬 작업 기록 일부는 실행 중이던 작업자가 끝나면 자동으로 정리됩니다.',
      'Access and the connection data are deleted. Some of this connection\'s local task records are cleaned up automatically once the workers that were running end.'), 'info') : null],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + (pending ? T('삭제했습니다. 작업 기록 일부는 정리 대기 중입니다.', 'Deleted. Some task records are waiting for cleanup.') : T('삭제했습니다.', 'Deleted.')), 'ok')
  }

  review()
  return s.closed
}
