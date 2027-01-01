// Connection sheets: scope, rename, memo and delete. New connections are in connect.js, the address and port in address-sheets.js.
// Every change is previewed first. Applying sends the same input with the reviewed revision; if anything
// changed in between, the server refuses and nothing is applied.
import { T, num, count, stamp } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, spacer, consent, check, facts, noteBox, field, render } from './dom.js'
import { OperatorError, expectOk, errorText, parseDetails, parseConnection, summary, commandsText, allowedText,
  grantStatusText, labelOk, isLocalPath, isDriveRoot, samePath, within, toolText, untilOffText, stateText, stateTone } from './model.js'
import { pathRow } from './pick.js'
import { attempt, reviewedText, agreeText, reviewHead, consented, closeButton, backButton, discardBox, keptText, loadFailed, rebase, rebaseList,
  unsettled, applied } from './sheet-steps.js'

// kind: whose words a refusal gets (REFUSALS in model.js).
export const connection = async (step, input, kind = 'connection') => expectOk(kind, await call('connection', step, input))
export async function details(key) {
  const raw = await connection('inspect', { action: 'details', key })
  const c = parseDetails(raw)
  // Whether skills, MCP or the harness are set separately for this connection (sync.js). Unknown on an older Ilson.
  c.harness = typeof raw.harness === 'boolean' ? raw.harness : undefined
  c.syncCustom = typeof raw.syncCustom === 'boolean' ? raw.syncCustom : undefined
  if (c.key !== key || !c.baseline) throw new OperatorError(T('연결 정보 형식을 확인할 수 없습니다. 연결 목록을 새로고침하세요.',
    'The connection details are not recognized. Refresh the connection list.'), 'protocol')
  return c
}

// One press that reviews and applies. The input names the state the page showed, so once that is another nothing is applied, and the same press
// again after a lost answer is refused. secret: left out of the review.
export async function press(input, secret, kind) {
  const { revision } = await connection('preview', input, kind).catch(error => { throw Object.assign(error, { early: true }) })
  return applied(await connection('apply', { ...input, secret, revision }, kind))
}

export const taskLine = t => [t.agent, toolText(t.tool), t.ref, t.requested ? T('중단 요청 중', 'stop requested') : T('실행 중', 'running'),
  T('시작 ', 'started ') + stamp(t.started)].join('  ·  ')
const rawGrant = row => ({ agent: String(row?.agent ?? '—'), code: row?.status, reason: null, write: !!row?.write, commands: row?.commands,
  programs: typeof row?.programs === 'number' ? row.programs : Array.isArray(row?.programs) ? row.programs.length : 0, expires: Number(row?.expires), folder: null })
export const lines = (list, empty) => list.length ? h('ul', { class: 'list-plain' }, list.map(text => h('li', null, text))) :
  h('p', { class: 'muted' }, empty)
export const pathList = paths => paths.length ? h('ul', { class: 'list-plain' }, paths.map(p => h('li', { class: 'mono' }, p))) : T('없음', 'none')
// ---------- editors ----------

let editors = 0
export const driveText = () => T('드라이브 전체입니다. 보호 폴더는 파일 도구에서 계속 차단됩니다.',
  'A whole drive. Protected folders stay blocked for the file tools.')
export const driveBadge = path => isDriveRoot(path) ? h('span', { class: 'badge warn', title: driveText() }, T('드라이브 전체', 'Whole drive')) : null
// Top-level folders, typed or filled in one at a time with the PC's folder picker (pick.js); either way the
// owner still presses Add path. say(text, kind) reports in the sheet. After setPrimary(true) the first folder is
// marked as the default work folder and every other folder can be made the default. onChange runs after each redraw.
// direct: the sheet applies in one press, without a review step to mention.
export function folderEditor(initial, { say, users, label, onChange, direct = false } = {}) {
  let paths = [...initial]
  let main = false
  const id = 'folder-input-' + ++editors
  const list = h('ul', { class: 'folder-list' })
  const caution = h('p', { class: 'note warn', hidden: true })
  const input = h('input', { type: 'text', id, class: 'grow', autocomplete: 'off', spellcheck: 'false', placeholder: 'D:\\Projects', 'data-fk': id })
  const counted = () => direct ? T(`폴더 ${num(paths.length)}개`, count(paths.length, 'folder', 'folders')) : T(`폴더 ${num(paths.length)}개  ·  검토 후 확인해야 적용됩니다.`, `${count(paths.length, 'folder', 'folders')}  ·  Applies only after you review and confirm.`)
  function draw() {
    render(list, paths.length ? paths.map((path, i) => h('li', { class: main && i === 0 ? 'primary' : null },
      h('span', { class: 'mono' }, path), driveBadge(path),
      main && i === 0 ? h('span', { class: 'badge ok' }, T('기본 작업 폴더', 'Default work folder')) : null,
      users?.(path),
      main && i > 0 ? button(T('기본으로', 'Make default'), 'small', () => {
        paths.unshift(...paths.splice(i, 1))
        draw()
        say?.(T(`기본 작업 폴더: ${paths[0]}`, `Default work folder: ${paths[0]}`) + (direct ? '' : T('  ·  검토 후 적용됩니다.', '  ·  Applies after review.')))
      }, { 'data-fk': 'folder-primary:' + i }) : null,
      button(T('목록에서 제외', 'Remove from list'), 'small quiet', () => {
        paths.splice(i, 1)
        draw()
        say?.(counted())
      }, { 'data-fk': 'folder-remove:' + i }))) : h('li', { class: 'muted' }, T('추가한 폴더가 없습니다.', 'No folders added yet.')))
    const drives = paths.filter(isDriveRoot)
    caution.hidden = !drives.length
    caution.textContent = drives.length ? T(`${drives.join(', ')}: 드라이브 전체를 허용합니다. 꼭 필요한 경우에만 쓰세요. Windows와 프로그램 폴더 같은 보호 폴더는 파일 도구에서 계속 차단됩니다.`,
      `${drives.join(', ')}: allows the whole drive. Use it only when you need it. Protected folders, such as Windows and program folders, stay blocked for the file tools.`) : ''
    onChange?.()
  }
  const typed = () => input.value.trim().replace(/^"(.*)"$/, '$1').trim()
  // A typed but not yet added path is what the owner means: reviewing adds it rather than failing.
  function flush() {
    const value = typed()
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
      h('p', { class: 'hint', hidden: direct }, T('경로를 입력하거나 ‘폴더 선택…’으로 넣은 뒤 ‘경로 추가’를 누르세요. 드라이브 전체는 D:\\처럼 씁니다. 입력한 채 검토하면 목록에 추가됩니다.',
        'Type a path or fill it in with Choose folder…, then press Add path. Write a whole drive as D:\\. A path still in the box is added when you review.'))),
    paths: () => [...paths],
    set(list) { paths = [...list]; draw() },
    typed,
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
    hint.textContent = locked ? T('전체 액세스가 켜져 있어 파일 쓰기와 전체 명령으로 고정됩니다.', 'Full access is on, so file writing and all commands are fixed.') :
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
export const policyPlace = () => T('연결과 권한 → 에이전트 정책 (작업 폴더, 실행 권한, 승인)',
  'Connections and access → Agent policy (work folders, execution permissions, approvals)')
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
      h('span', { class: 'option-title' }, T('전체 액세스', 'Full access')),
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
    ] : touched && on ? noteBox(T(`끄면 전체 액세스 작업자 ${agent ?? 'main'}의 권한이 종료되고, 기본값은 읽기 전용 · 명령 없음입니다. 필요하면 아래에서 다시 고르세요.`,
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
    h('h3', null, before ? T('전체 액세스 유지', 'Full access stays on') : T('전체 액세스 켜기', 'Turn on full access')),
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
    h('h3', null, T('전체 액세스 끄기', 'Turn off full access')),
    noteBox(T(`전체 액세스 작업자 ${before}의 권한이 종료됩니다. 다른 작업자에게는 ‘권한 부여…’로 필요한 만큼만 주세요.`,
      `The full-access agent ${before}'s grant ends. Give other agents only what they need with “New grant…”.`), 'warn'))
  return null
}
const fullConsent = () => consent(T('전체 액세스의 위험을 확인했습니다. 직접 끌 때까지 이 작업자가 Windows 사용자 권한으로 모든 명령을 실행하는 데 동의합니다.',
  'I have checked the risk of full access and agree that this agent runs any command as my Windows user until I turn it off.'), true)
const driveNote = folders => {
  const drives = folders.filter(isDriveRoot)
  return drives.length ? noteBox(T(`${drives.join(', ')}: 드라이브 전체를 허용합니다. 보호 폴더는 파일 도구에서 계속 차단됩니다.`,
    `${drives.join(', ')}: allows the whole drive. Protected folders stay blocked for the file tools.`), 'warn') : null
}

// Where a request ends up for every mode that asks: without this the owner waits and the agent is refused.
export const askingHint = () => T('요청은 이 관리 화면의 ‘연결과 권한 → 승인 요청’에 5분 동안 뜹니다. 허용한 뒤 에이전트가 다시 시도해야 합니다.',
  'Requests appear here under “Connections and access → Approval requests” for 5 minutes. After you allow one, the agent has to try again.')
// ---------- scope ----------

// preset.full: true or false opens with the full-access switch already turned that way (still reviewed before it applies).
const scopeTitle = () => T('폴더·권한 편집', 'Edit folders and access')
export async function openScope(key, preset = {}) {
  const s = sheet({ title: scopeTitle(), wide: true, guard: async () => !dirty() || discardBox() })
  // c: the connection as last read. start: what the window shows for it before anything is changed here.
  let c = null, start = null, full = null
  const users = path => {
    const n = c?.grants.filter(g => (g.code === 'issued' || g.code === 'expired') && g.folder && within(path, g.folder)).length
    return n ? h('span', { class: 'badge muted' }, T(`작업자 ${num(n)}명`, count(n, 'agent', 'agents'))) : null
  }
  const editor = folderEditor([], { say: (text, k) => s.say(text, k), users, onChange: () => full?.refresh() })
  const limits = limitsEditor()
  const state = () => ({ folders: editor.paths(), full: full.on(), ...limits.value() })
  const dirty = () => !!start && (editor.typed() !== '' || JSON.stringify(state()) !== JSON.stringify(start))
  function startOf(c) {
    const on = typeof preset.full === 'boolean' ? preset.full : c.full
    return { folders: c.folders, full: on, ...(on ? { write: true, commands: 'all' } : c.full ? { write: false, commands: 'none' } : { write: c.write, commands: c.commands }) }
  }

  async function load(message, kind) {
    s.title(scopeTitle())
    const r = await attempt(s, null, () => details(key))
    if (r.error) return loadFailed(s, () => load(message, kind))
    if (!r.value.active) {
      start = null
      s.onRefresh = () => load()
      s.show([noteBox(T('활성 연결만 편집할 수 있습니다. 연결 목록을 새로고침하세요.', 'Only active connections can be edited. Refresh the connection list.'), 'warn')],
        [spacer(), closeButton(s, 'primary')])
      return s.say('')
    }
    c = r.value
    s.target(c.label + '  ·  ' + c.key)
    const now = startOf(c), was = start ?? now, mine = start ? state() : now
    // Full access fixes the limits, so whoever changes a limit here has decided about it too.
    const decided = ['full', 'write', 'commands'].some(k => mine[k] !== was[k])
    const next = { folders: rebaseList(was.folders, mine.folders, now.folders, samePath), full: decided ? mine.full : now.full,
      write: rebase(was.write, mine.write, now.write), commands: rebase(was.commands, mine.commands, now.commands) }
    start = now
    full = null
    editor.set(next.folders)
    full = fullAccessEditor({ on: c.full, agent: c.fullAgent, folder: c.fullGrant?.folder ?? null, first: c.folders[0] ?? null, folders: editor, limits })
    full.set(next.full)
    if (!next.full) limits.set(next)
    edit(message ?? (dirty() ? keptText() : undefined), kind)
  }

  function edit(message, kind) {
    s.onRefresh = () => load()
    s.title(scopeTitle())
    s.show([
      facts([[T('현재 범위', 'Current scope'), summary(c)],
        [T('전체 액세스', 'Full access'), c.full ? h('span', null, h('span', { class: 'badge danger' }, T('켜짐', 'On')), ' ', h('span', { class: 'mono' }, c.fullAgent),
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
    if (request.fullAccess === true && !request.folders.length) return s.say(T('전체 액세스에는 기본 작업 폴더가 필요합니다. 폴더를 하나 이상 추가하세요.',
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
    if (moving) boxes.push(consent(T(`전체 액세스 작업자 ${moving.agent}를 같은 ID로 새 작업 폴더로 옮기고, 실행 환경과 작업 기록을 새로 시작하며 실행 중 작업이 중단되는 데 동의합니다.`,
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
        h('h3', null, T(`전체 액세스 작업자 ${moving.agent} 이동 (같은 ID)`, `Full-access agent ${moving.agent} moves (same ID)`)),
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
    if (r.error) return unsettled(s, r.error) || load(errorText(r.error), 'error')
    // Only turning full access on or off gets next steps; any other change closes as before.
    const turned = request.fullAccess === true ? !c.full : request.fullAccess === false && c.full
    if (!turned) return s.close(true)
    s.result = true
    s.onRefresh = s.guard = null
    s.title(scopeTitle())
    const agent = typeof r.value.fullAgent === 'string' ? r.value.fullAgent : typeof plan?.fullAgent === 'string' ? plan.fullAgent : c.fullAgent ?? 'main'
    const root = fullFolderOf(plan, Array.isArray(plan?.folders) ? plan.folders : request.folders)
    if (request.fullAccess === true) s.show([
      h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('전체 액세스를 켰습니다.', 'Full access is on.'))),
      facts([[T('작업자 ID', 'Agent ID'), h('span', { class: 'mono' }, agent)],
        [T('기본 작업 폴더', 'Default work folder'), root ? h('span', { class: 'mono' }, root) : '—'], [T('기간', 'Period'), untilOffText()]]),
      h('ol', { class: 'steps' },
        h('li', null, T(`클라이언트에서 작업자 ${agent}로 바로 작업하세요. 명령은 기본 작업 폴더에서 시작합니다.`, `Work from the client as agent ${agent}. Commands start in the default work folder.`)),
        h('li', null, T('기본 폴더를 바꾸려면 ‘폴더·권한 편집…’에서 다른 폴더의 ‘기본으로’를 누르세요.', 'To change the default folder, press “Make default” on another folder in “Edit folders and access…”.')),
        h('li', null, T('다 쓰면 같은 화면에서 전체 액세스를 끄세요. 끄기 전에는 계속 유지됩니다.', 'When you are done, turn full access off on the same screen. It stays on until then.')))],
    [spacer(), closeButton(s, 'primary')])
    else s.show([
      h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('전체 액세스를 껐습니다.', 'Full access is off.')),
        h('span', { class: 'sub' }, T(`작업자 ${c.fullAgent ?? agent}의 권한이 종료됐습니다.`, `Agent ${c.fullAgent ?? agent}'s grant has ended.`))),
      h('ol', { class: 'steps' },
        h('li', null, T('필요한 작업자에게만 ‘권한 부여…’로 제한된 권한을 주세요.', 'Give limited access only to the agents that need it with “New grant…”.')),
        h('li', null, T('다시 켜려면 ‘폴더·권한 편집…’에서 전체 액세스를 켜고 검토하세요.', 'To turn it on again, switch on full access in “Edit folders and access…” and review.')))],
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
    s.begin(input)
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
    if (r.error) return unsettled(s, r.error) || edit(errorText(r.error), 'error')
    s.close(true)
  }

  edit()
  return s.closed
}

// ---------- memo ----------

// One line about the connection, such as its account. Madang's page has the same field and words.
export function memoField(label, value = '') {
  const input = h('input', { type: 'text', maxlength: '60', autocomplete: 'off', spellcheck: 'false', 'data-fk': 'memo', placeholder: T('예: 회사 계정', 'e.g. work account') })
  input.value = value
  return { input, value: () => input.value, el: field(label, input, T('이 PC에만 저장합니다.', 'Kept on this PC only.')) }
}

export async function openMemo(key, label, value) {
  const s = sheet({ title: T(`${label} 메모`, `Memo for ${label}`) })
  const memo = memoField(T('메모', 'Memo'), value), go = button(T('저장', 'Save'), 'primary', save)
  memo.input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    if (!event.repeat) go.click()
  })
  async function save() {
    if (s.busy) return
    if (memo.value() === value) return s.close(true)
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), () => press({ action: 'memo', key, before: value, memo: memo.value() }, undefined, 'memo'))
    if (!r.error) return s.close(true)
    if (!unsettled(s, r.error)) look(errorText(r.error), 'error')
  }
  // Another memo that is saved now is shown first. Only the next save replaces it.
  async function look(why, kind) {
    const r = await attempt(s, null, () => details(key))
    if (r.error) return
    const was = value
    value = r.value.memo
    memo.input.value = rebase(was, memo.value(), value)
    if (memo.value() === value) return s.say(why ?? '', kind)
    if (value === was) return s.say(why ?? keptText(), kind)
    s.say([why, T(`지금 저장된 메모: ${value || '(없음)'}`, `The memo saved now: ${value || '(none)'}`), T('저장하면 지금 쓴 글로 바뀝니다.', 'Saving replaces it with yours.')].filter(Boolean).join('\n'), kind)
    s.settle()
  }
  s.onRefresh = () => look()
  s.show([memo.el], [spacer(), closeButton(s), go])
  memo.input.focus()
  return s.closed
}

// ---------- delete ----------

// Deleting removes the connection and its own records, whatever its state (in use, waiting for sign-in or ended).
// It reviews the server's preview first and applies only the reviewed revision. It does not touch files in the work
// folders, the global settings or other connections.

const clientText = plan => typeof plan.client === 'string' && plan.client && plan.client !== '—' ?
  `${plan.client}  ` + T('(요청자 제공)', '(given by the requester)') : null
const stateBadge = c => h('span', { class: 'badge ' + stateTone(c.state) }, stateText(c.state))

const tagged = (box, fk) => { box.input.dataset.fk = fk; return box }

// Resolves to { deleted: key, cleanupPending } after a delete, otherwise undefined.
export async function openDelete(key) {
  const s = sheet({ title: T('연결 삭제', 'Delete connection'), wide: true })

  async function review(message, kind) {
    s.title(T('연결 삭제 검토', 'Review delete'))
    const r = await attempt(s, T('연결을 확인하고 있습니다.', 'Checking the connection.'), async () => {
      const plan = await connection('preview', { action: 'delete', key }, 'gone')
      return { plan, c: parseConnection(plan.connection) }
    })
    if (r.error) return loadFailed(s, () => review())
    const { plan, c } = r.value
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
    const r = await attempt(s, T('연결을 삭제하고 있습니다.', 'Deleting the connection.'), async () => applied(await connection('apply', { action: 'delete', key, revision }, 'delete')))
    if (r.error) return unsettled(s, r.error) || review(errorText(r.error), 'error')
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
