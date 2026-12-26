// Agent grants: grant access, edit a grant in place (same ID), change a grant (retire it and grant again under a
// new ID in one step), reset its period and retire it. Review and apply stay separate; applying repeats the reviewed input.
import { T, num, count, clock, full, left, hours as hoursText, untilRevoked, untilText, expiryFull, expiryClock } from './i18n.js'
import { call, ApiError } from './api.js'
import { h, sheet, button, gate, spacer, consent, facts, noteBox, field, copyText, render, confirmBox, icon } from './dom.js'
import { OperatorError, expectOk, errorText, summary, rightsText, rank, commandsText, nextId, agentPattern,
  isLocalPath, samePath, within, runningText, grantStatusText } from './model.js'
import { connection, details, attempt, reviewHead, consented, closeButton, backButton, loadFailed, unknownResult,
  uncertain, refused, applied, lines } from './connection.js'
import { pathRow } from './pick.js'

export const grant = async (step, input) => expectOk('grant', await call('grant', step, input))

const PERIODS = [1, 8, 12, 24, 72, 720, 8760]
const periodLabel = value => ({ 1: T('1시간', '1 hour'), 8: T('8시간', '8 hours'), 12: T('12시간', '12 hours'), 24: T('24시간', '24 hours'),
  72: T('72시간', '72 hours'), 720: T('30일', '30 days'), 8760: T('1년', '1 year') })[value]
const allWarning = () => T('전체 권한은 이 Windows 사용자 계정이 할 수 있는 일을 모두 허용합니다. 작업 폴더 밖의 파일도 읽고 쓰며 임의의 프로그램을 실행할 수 있습니다. 관리자 권한으로 올리지는 않습니다. 카탈로그 선택은 명령 실행을 제한하지 않습니다.',
  'Full access allows everything this Windows user account can do. The agent can read and write files outside the work folder and run any program. It is not elevated to administrator. Choosing catalogs does not limit commands.')
const foreverWarning = () => T('기한이 없어 자동으로 끝나지 않습니다. 필요 없어지면 직접 회수하세요.',
  'It has no expiry and never ends by itself. Retire it when it is no longer needed.')
// The connection-pairing convenience grant ("full access"). model.js carries `managed` from the inspect details.
const isManaged = g => !!g?.managed
const namedWarning = () => T('지정한 프로그램과 MCP 도구는 파일 읽기 전용 권한으로도 작업 폴더 밖에 쓰거나 외부와 통신할 수 있습니다.',
  'Named programs and MCP tools can write outside the work folder or reach the network, even with read-only file access.')
const risk = mode => mode === 'all' ? allWarning() : mode === 'named' ? namedWarning() : ''
const serverState = r => !r.live ? T('서버가 꺼져 있어 호출은 서버 시작 뒤 가능합니다. 실행 중 작업은 미확인입니다.', 'The server is off, so calls work only after it starts. Running tasks are unknown.') :
  r.paused ? T('요청 차단 중이라 호출은 요청 다시 받기 뒤 가능합니다.', 'Requests are blocked, so calls work only after requests are accepted again.') : ''
const names = list => Array.isArray(list) && list.length ? list.join(', ') : T('없음', 'none')
const rightsOf = r => rightsText(!!r.write, r.commands, (r.catalogs?.length ?? 0) + (r.programs?.length ?? 0))
const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')
const mono = text => h('span', { class: 'mono' }, text ?? '—')
const warnings = list => h('div', { class: 'note warn' }, h('ul', { class: 'bullets' }, list.filter(Boolean).map(text => h('li', null, text))))
let sheets = 0

// Chips for a period in hours and a typed value; where offered, also keeping the current expiry ('keep') or no
// expiry at all ('forever'). onChange(chipChanged) runs on every change. kind() is 'hours', 'keep' or 'forever'.
function periodPicker(onChange, initial = 12) {
  const id = 'period-' + ++sheets
  let chosen = initial
  const custom = h('input', { type: 'text', inputmode: 'decimal', maxlength: '12', value: String(typeof initial === 'number' ? initial : 12), class: 'hours',
    'aria-label': T('기간 (시간)', 'Period (hours)'), 'data-fk': id + '-hours' })
  custom.addEventListener('input', () => onChange(false))
  const chip = (value, text, off = null) => {
    const input = h('input', { type: 'radio', name: id, checked: chosen === value, disabled: !!off, 'data-fk': id + '-' + value })
    input.addEventListener('change', () => { if (input.checked) { chosen = value; onChange(true) } })
    return h('label', { class: 'chip-option' + (off ? ' off' : ''), title: off ?? undefined }, input, h('span', null, text))
  }
  return {
    get chosen() { return chosen },
    set(value) { chosen = value },
    kind: () => chosen === 'keep' || chosen === 'forever' ? chosen : 'hours',
    hours() {
      if (chosen === 'keep' || chosen === 'forever') return null
      if (chosen !== 'custom') return chosen
      const text = custom.value.trim()
      const value = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN
      return Number.isFinite(value) && value * 3600000 >= 1 ? value : null
    },
    // keep: { text, off } offers keeping the current expiry. forever offers "until revoked".
    view: (longest, { keep = null, forever = false } = {}) => [
      h('div', { class: 'chips', role: 'radiogroup', 'aria-label': T('기간', 'Period') },
        keep ? chip('keep', keep.text, keep.off) : null,
        PERIODS.filter(p => p <= 72 || longest > 72).map(p => chip(p, periodLabel(p))), chip('custom', T('직접 입력', 'Custom')),
        forever ? chip('forever', untilText()) : null),
      chosen === 'custom' ? h('label', { class: 'row gap-top-sm' }, custom, h('span', { class: 'hint' }, T('시간 (0.25 = 15분)', 'hours (0.25 = 15 minutes)'))) : null,
    ],
  }
}

function grantFacts(c, g) {
  return facts([
    [T('권한', 'Access'), rightsText(g.write, g.commands, g.programs) + '   ·   ' + (g.folder ? g.folder + T('  (하위 폴더 포함)', '  (with subfolders)') : '—')],
    [T('상태', 'Status'), grantStatusText(g) + '   ·   ' + (untilRevoked(g.expires) ? untilText() :
      T(`만료 ${full(g.expires)}`, `expires ${full(g.expires)}`) + (g.code === 'issued' ? T(` (${left(g.expires)} 남음)`, ` (${left(g.expires)} left)`) : ''))],
    [T('실행 중 작업', 'Running tasks'), runningText(g)],
  ])
}
async function loadGrant(s, key, agent) {
  const r = await attempt(s, T('권한을 확인하고 있습니다.', 'Checking the grant.'), () => details(key))
  if (r.error) return null
  const c = r.value, g = c.grants.find(x => x.agent === agent)
  if (!c.active || !g || g.masked || g.code === 'ended') {
    s.say(T('이 권한은 이미 종료됐거나 찾을 수 없습니다. 목록을 새로고침하세요.', 'This grant has already ended or cannot be found. Refresh the list.'), 'error')
    return null
  }
  s.target(`${c.label}  ·  ${c.key}`)
  return { c, g }
}

// Applied only when one owner-only snapshot shows exactly the reviewed grant. Agent IDs are never reused and a grant
// or change commits in one transaction, but this page cannot tell whether the apply process has ended, so a missing
// new ID stays "unknown", never "not applied".
// An edit keeps the ID: `before` is the grant as it was, and a snapshot that still shows exactly it (same rights and
// expiry) stays "unknown" too, because an edit that changed nothing visible cannot be told from one not applied.
function judge(row, target, retired, write, commands, scope, before = null) {
  const issued = row.grants.filter(g => g.agent === target && (!before || g.code !== 'ended'))
  if (issued.length !== 1) return null
  const g = issued[0]
  const old = retired ? row.grants.filter(x => x.agent === retired) : null
  const same = x => x.write === write && x.commands === commands && x.folder && samePath(x.folder, scope.folder) &&
    sameSet(x.catalogs, scope.catalogs) && sameSet(x.programNames, scope.programs)
  if (before && same(before) && g.expires === before.expires) return null
  return g.code === 'issued' && same(g) && (!old || (old.length === 1 && old[0].code === 'ended')) ? g : null
}

// ---------- grant and change ----------

// existing: the agent ID of a grant to change under a new ID (replace).
// edit: the agent ID of an active grant to edit in place; the ID stays. Opened right after pairing, too.
// folder and catalog preselect the draft. Resolves to the issued (or edited) agent ID, if any.
export async function openGrant(key, { existing = null, edit = null, folder = null, catalog = null } = {}) {
  const id = 'grant-' + ++sheets
  if (edit) existing = null
  const target0 = edit ?? existing
  let c = null, current = null, done = false, dirty = false, unresolved = null, expandedScope = false
  let outside = null, scopePlan = null, dropped = null, initialized = false
  const draft = { folder, preset: 'read', namedWrite: false, picked: new Set() }
  const editTitle = () => edit ? T(`권한 수정 · ${edit}`, `Edit grant · ${edit}`) :
    existing ? T(`권한 변경 · ${existing}`, `Change grant · ${existing}`) : T('권한 부여', 'Grant access')
  const s = sheet({ title: editTitle(), wide: true,
    guard: async () => !dirty || done || unresolved ? true : confirmBox({ title: T('작성 중인 내용 버리기', 'Discard this draft'),
      body: T('작성 중인 권한은 적용되지 않습니다.', 'The grant you are writing will not be applied.') +
        (expandedScope ? T(' 이미 추가한 허용 폴더는 유지됩니다.', ' Folders already added to the scope stay.') : ''), verb: T('닫기', 'Close') }) })

  const agentInput = h('input', { type: 'text', maxlength: '40', autocomplete: 'off', spellcheck: 'false', placeholder: 'codex-docs',
    readOnly: !!edit, 'aria-readonly': edit ? 'true' : null, 'data-fk': 'agent' })
  const agentState = h('p', { class: 'hint', 'aria-live': 'polite' })
  const pathInput = h('input', { type: 'text', class: 'grow', autocomplete: 'off', spellcheck: 'false', placeholder: 'D:\\Projects\\app', 'data-fk': 'path' })
  const expiry = h('p', { class: 'hint', 'aria-live': 'polite' })
  const periodBox = h('div')
  const period = periodPicker(chip => {
    dirty = true
    clampPeriod()
    if (chip) render(periodBox, periodView())
  }, edit ? 'keep' : 12)
  // Keeping the current expiry is offered only for an edit; "until revoked" for a new grant and an edit.
  const keepOff = () => !current ? T('현재 권한을 읽는 중입니다.', 'Reading the current grant.') :
    current.code === 'expired' || (!untilRevoked(current.expires) && current.expires <= Date.now()) ?
      T('이미 만료되어 현재 만료를 유지할 수 없습니다. 기간을 고르세요.', 'It has already expired, so its expiry cannot be kept. Choose a period.') : null
  const keepText = () => current && untilRevoked(current.expires) ? T('현재 유지 (직접 해제할 때까지)', 'Keep current (until revoked)') :
    current ? T(`현재 만료 유지 (${clock(current.expires)})`, `Keep current expiry (${clock(current.expires)})`) : T('현재 만료 유지', 'Keep current expiry')
  const periodView = () => period.view(longest(), { keep: edit ? { text: keepText(), off: keepOff() } : null, forever: !existing })
  // A kept finite expiry must still fit the longest period of the access chosen now.
  const keepTooLong = () => !!current && !untilRevoked(current.expires) && current.expires - Date.now() > longest() * 3600000
  const keepsForever = () => period.kind() === 'keep' && !!current && untilRevoked(current.expires)
  agentInput.addEventListener('input', () => { dirty = true; syncAgent() })
  pathInput.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); choosePath() } })

  const used = () => new Set(c.grants.map(g => g.agent).filter(a => a !== '—'))
  const mode = () => draft.preset === 'all' ? 'all' : draft.preset === 'named' ? 'named' : 'none'
  const writes = () => draft.preset === 'write' || draft.preset === 'all' || (draft.preset === 'named' && draft.namedWrite)
  const longest = () => writes() || mode() !== 'none' ? 72 : 8760
  const hasChoices = () => c.catalogs.concat(c.named).some(x => x.label !== '—')
  const choices = () => mode() === 'none' ? [] : [
    ...c.catalogs.filter(x => x.label !== '—').map(x => ({ id: 'c:' + x.label, label: x.label, catalog: true })),
    ...(mode() === 'named' ? c.named.filter(x => x.label !== '—').map(x => ({ id: 'p:' + x.label, label: x.label, catalog: false })) : []),
  ]
  const presetTitle = p => ({ read: T('읽기 전용', 'Read-only'), write: T('읽기·쓰기', 'Read and write'),
    named: T('지정 프로그램', 'Named programs'), all: T('전체 권한', 'Full access') })[p]
  const writeOff = () => T('연결 허용 범위에서 파일 쓰기가 꺼져 있습니다.', 'File writing is turned off in the connection\'s scope.')
  function presetOff(preset) {
    if (preset === 'write') return c.write ? null : writeOff() + T(' ‘폴더·권한’ 탭에서 바꿀 수 있습니다.', ' It can be changed on the “Folders & access” tab.')
    if (preset === 'named') return c.commands === 'none' ? T('이 연결의 허용 범위에서 명령 실행이 꺼져 있습니다.', 'Commands are turned off in this connection\'s scope.') :
      !hasChoices() ? T('이 연결에 등록된 카탈로그나 프로그램이 없습니다.', 'No catalogs or programs are registered on this connection.') : null
    if (preset === 'all') return !c.allowAll ? T('연결 허용 범위에서 전체 명령이 꺼져 있어 전체 권한을 쓸 수 없습니다. ‘폴더·권한’ 탭에서 바꿀 수 있습니다.', 'All commands is turned off in the connection\'s scope, so full access cannot be used. It can be changed on the “Folders & access” tab.') :
      !c.write ? T('전체 권한에는 허용 범위의 파일 쓰기가 필요합니다.', 'Full access requires file writing in the scope.') : null
    return null
  }
  const droppedText = () => T(`다음 항목은 등록이 없어졌거나 지금 선택한 권한에서 쓸 수 없어 빠졌습니다: ${dropped.join(', ')}. 선택을 확인한 뒤 다시 검토하세요.`,
    `These items were left out because their registration is gone or the chosen access cannot include them: ${dropped.join(', ')}. Check the selection, then review again.`)

  function syncAgent() {
    if (edit) {
      agentState.textContent = T(`✓ 같은 ID ${edit}를 유지합니다. 원격 에이전트는 이 ID를 계속 씁니다.`, `✓ The ID ${edit} stays. The remote agent keeps using it.`)
      agentState.className = 'hint ok-text'
      return
    }
    const value = agentInput.value.trim()
    const ids = used()
    const [text, tone] = !value ? [T('ID를 입력하세요.', 'Enter an ID.'), ''] :
      !agentPattern.test(value) ? [T('영문 소문자·숫자·하이픈 1~40자만 씁니다.', 'Use 1–40 lowercase letters, digits and hyphens only.'), 'error-text'] :
      ids.has(value) ? [T(`이 연결에서 이미 사용한 ID입니다. 예: ${nextId(value, ids)}`, `This ID was already used on this connection. For example: ${nextId(value, ids)}`), 'error-text'] :
      [T('✓ 사용할 수 있는 ID', '✓ This ID is available'), 'ok-text']
    agentState.textContent = text
    agentState.className = ('hint ' + tone).trim()
  }
  const modeName = () => mode() !== 'none' ? T('명령 실행', 'Running commands') : writes() ? T('읽기·쓰기', 'Read and write') : T('읽기 전용', 'Read-only access')
  function clampPeriod(note = '') {
    const long = longest()
    if (period.kind() === 'forever') {
      expiry.textContent = note + T('기한 없음 · 직접 회수할 때까지 유지됩니다. 검토 화면에서 따로 동의해야 합니다.',
        'No expiry · It lasts until you retire it. The review asks for a separate agreement.')
      return
    }
    if (period.kind() === 'keep') {
      expiry.textContent = note + (keepOff() ?? (keepsForever() ?
        T('현재처럼 직접 해제할 때까지 유지됩니다. 검토 화면에서 따로 동의해야 합니다.', 'It stays until revoked, as now. The review asks for a separate agreement.') :
        keepTooLong() ? T(`현재 만료 ${full(current.expires)}는 ${modeName()} 최대 ${num(long)}시간을 넘습니다. 기간을 고르세요.`,
          `The current expiry ${full(current.expires)} is beyond the ${num(long)}-hour limit of ${modeName().toLowerCase()}. Choose a period.`) :
        T(`현재 만료 ${full(current.expires)} 그대로 (${left(current.expires)} 남음)`, `Current expiry ${full(current.expires)} stays (${left(current.expires)} left)`)))
      return
    }
    let value = period.hours()
    if (value !== null && value > long && period.chosen === 'custom') {
      // A typed value is the owner's own: say why it is refused instead of replacing it.
      expiry.textContent = T(`${modeName()}는 최대 ${num(long)}시간까지 입력할 수 있습니다.`, `${modeName()} can be set to at most ${num(long)} hours.`)
      return
    }
    if (value !== null && value > long) {
      period.set(72)
      value = 72
      note = T(`${modeName()}는 최대 72시간이라 72시간으로 줄였습니다. `, `${modeName()} lasts at most 72 hours, so the period was reduced to 72 hours. `)
      render(periodBox, periodView())
    }
    expiry.textContent = note + (value !== null ?
      T(`적용 시점부터 ${hoursText(value)}   ·   예상 만료 ${clock(Date.now() + value * 3600000)}`, `${hoursText(value)} from when it applies   ·   expected expiry ${clock(Date.now() + value * 3600000)}`) :
      T('0보다 크고 최대 기간 이하인 시간을 입력하세요.', 'Enter a number of hours above 0 and within the longest period.'))
  }

  async function load(select, message, kind) {
    const r = await attempt(s, T('허용 폴더를 확인하고 있습니다.', 'Checking the allowed folders.'), () => details(key))
    if (r.error) return loadFailed(s, () => load(select))
    const row = r.value
    const old = target0 ? row.grants.find(g => g.agent === target0 && g.code !== 'ended') : null
    if (!row.active || (target0 && (!old || old.masked))) {
      s.onRefresh = null
      s.show([noteBox(T('이 연결이나 권한이 바뀌었습니다. 닫고 연결 목록을 새로고침하세요.', 'This connection or grant changed. Close this and refresh the connection list.'), 'warn')],
        [spacer(), closeButton(s, 'primary')])
      return s.say(T('허용 범위를 확인할 수 없습니다.', 'The scope cannot be read.'), 'error')
    }
    c = row
    current = old
    s.target(`${c.label}  ·  ${c.key}`)
    if (!initialized) {
      // Start from the current grant; granting a registered catalog starts with named programs; otherwise read-only.
      if (old) {
        draft.folder ??= old.folder
        draft.preset = old.commands === 'all' ? 'all' : old.commands === 'named' ? 'named' : old.write ? 'write' : 'read'
        draft.namedWrite = old.write
        for (const label of old.catalogs) draft.picked.add('c:' + label)
        for (const label of old.programNames) draft.picked.add('p:' + label)
        agentInput.value = edit ? old.agent : nextId(old.agent, used())
        // An expired grant has no expiry worth keeping: start from the usual period instead.
        if (edit && keepOff()) period.set(12)
      } else if (catalog) draft.preset = 'named'
      if (catalog) draft.picked.add('c:' + catalog)
      initialized = true
    }
    if (select) draft.folder = select
    const notes = []
    // A folder that is no longer inside the scope is shown, never selected.
    if (draft.folder && !c.folders.some(root => within(root, draft.folder))) {
      outside = draft.folder
      draft.folder = null
    }
    for (const preset of ['write', 'named', 'all']) {
      const why = presetOff(preset)
      if (why && draft.preset === preset) {
        draft.preset = 'read'
        notes.push(T(`‘${presetTitle(preset)}’ 권한을 쓸 수 없어 읽기 전용으로 바꿨습니다. ${why}`, `“${presetTitle(preset)}” cannot be used, so read-only access was chosen instead. ${why}`))
      }
    }
    if (!c.write && draft.namedWrite) {
      draft.namedWrite = false
      if (draft.preset === 'named') notes.push(T('허용 범위에서 파일 쓰기가 꺼져 ‘파일 쓰기도 허용’ 선택을 해제했습니다.', 'File writing is turned off in the scope, so “Also allow file writing” was cleared.'))
    }
    // Never drop a requested catalog or program silently: name it and make the owner look again.
    const offered = new Set(choices().map(x => x.id))
    const lost = mode() === 'none' ? [...draft.picked] : [...draft.picked].filter(item => !offered.has(item))
    if (lost.length && (mode() !== 'none' || current || catalog)) {
      dropped = [...new Set(lost.map(item => item.slice(2)))]
      notes.push(droppedText())
    }
    for (const item of lost) draft.picked.delete(item)
    syncAgent()
    clampPeriod()
    showEdit()
    if (!c.hasFolders) s.say(T('허용 폴더가 없습니다. ‘폴더·권한’ 탭에서 폴더를 추가하세요.', 'There are no allowed folders. Add a folder on the “Folders & access” tab.'), 'error')
    else if (message) s.say(message, kind)
    else if (notes.length) s.say(notes.join('\n'), 'error')
    else if (outside) s.say(T('허용 범위 밖입니다.', 'Outside the scope.'), 'error')
    else s.say(T('검토 후 동의해야 적용됩니다.', 'Applies only after you review and agree.'))
  }

  function showEdit() {
    s.onRefresh = () => scopePlan ? s.say(T('허용 범위 추가를 먼저 적용하거나 취소하세요.', 'Apply or cancel the scope addition first.'), 'error') : load()
    s.title(editTitle())
    render(periodBox, periodView())
    s.show(editNodes(), [button(T('취소', 'Cancel'), 'quiet', () => s.request()), spacer(),
      button(edit ? T('수정 검토', 'Review edit') : existing ? T('변경 검토', 'Review changes') : T('부여 검토', 'Review grant'), 'primary', review,
        { 'data-fk': 'grant-review' })])
  }
  const redraw = () => render(s.body, editNodes())

  function editNodes() {
    return [
      facts([[T('허용 범위(상한)', 'Scope (upper limit)'), summary(c)]]),
      edit && current ? noteBox(T(`같은 작업자 ID ${current.agent}를 유지한 채 폴더, 할 수 있는 일과 기간을 바로 고칩니다. 적용하면 이 작업자의 실행 환경을 새로 시작하고 작업 기록(저널)도 따로 새로 시작합니다. 실행 중 작업은 중단될 수 있습니다. 검토 후 동의해야 적용됩니다.`,
        `Changes the folder, allowed actions and period while keeping the agent ID ${current.agent}. Applying starts a fresh runtime for this agent and a separate new task journal. Running tasks may stop. It applies only after you review and agree.`), 'info') :
      current ? noteBox(T(`권한 변경은 ${current.agent}를 회수하고 새 ID로 다시 부여합니다. 같은 ID로 고치려면 ‘권한 수정’을 쓰세요. 두 동작은 한 번에 적용되며 하나라도 실패하면 둘 다 취소되어 기존 권한이 그대로 남습니다.`,
        `Change grant retires ${current.agent} and grants again under a new ID. To keep the same ID, use Edit grant. Both steps apply together; if either fails, both are cancelled and the existing grant stays.`), 'info') : null,
      edit && isManaged(current) ? noteBox(T('연결 승인 때 만든 ‘전체 권한’ 기본 권한입니다. 같은 ID로 수정할 수 있으며, 파일 쓰기나 전체 명령을 줄이거나 기한을 두면 사용자 지정 권한으로 바뀝니다.',
        'This is the “Full access” grant made when the connection was approved. You can edit it under the same ID; removing file writing or all commands, or giving it an expiry, makes it a custom grant.'), 'info') : null,
      h('section', { class: 'sheet-section' }, field(T('작업자 ID', 'Agent ID'), agentInput, edit ?
        T('수정해도 이 ID를 그대로 씁니다. 새 ID가 필요하면 회수한 뒤 ‘권한 부여…’를 쓰세요.', 'Editing keeps this ID. For a new ID, retire this grant, then use “New grant…”.') :
        T('원격 에이전트가 호출할 때 쓰는 이름입니다. 영문 소문자·숫자·하이픈 1~40자. 회수한 ID는 이 연결에서 다시 쓸 수 없습니다.',
          'The name the remote agent uses when it calls. 1–40 lowercase letters, digits and hyphens. A retired ID cannot be used again on this connection.')), agentState),
      folderSection(), accessSection(),
      h('fieldset', { class: 'sheet-section' }, h('legend', { class: 'field-label' }, T('기간', 'Period')), periodBox, expiry),
    ]
  }

  function folderSection() {
    const options = [...c.folders]
    if (draft.folder && !options.some(p => samePath(p, draft.folder))) options.push(draft.folder)
    return h('fieldset', { class: 'sheet-section' }, h('legend', { class: 'field-label' }, T('폴더', 'Folder')),
      options.length ? h('div', { class: 'option-list' }, options.map(path => {
        const input = h('input', { type: 'radio', name: id + '-folder', checked: !!draft.folder && samePath(path, draft.folder), 'data-fk': 'folder:' + path })
        input.addEventListener('change', () => {
          if (!input.checked) return
          draft.folder = path
          outside = null
          dirty = true
          redraw()
          s.say(T('검토 후 동의해야 적용됩니다.', 'Applies only after you review and agree.'))
        })
        return h('label', { class: 'option' }, input, h('span', null, h('span', { class: 'option-title mono' }, path),
          c.folders.includes(path) ? null : h('span', { class: 'option-text' }, T('허용 폴더 아래의 하위 폴더', 'A subfolder inside an allowed folder'))))
      })) : noteBox(T('허용 폴더가 없습니다. ‘폴더·권한’ 탭에서 폴더를 추가하세요.', 'There are no allowed folders. Add a folder on the “Folders & access” tab.'), 'warn'),
      h('p', { class: 'hint' }, draft.folder ? T(`${draft.folder} — 이 폴더와 모든 하위 폴더`, `${draft.folder} — this folder and all its subfolders`) :
        T('선택 없음 · 하나를 고르면 그 폴더와 모든 하위 폴더가 대상입니다.', 'None chosen · Choosing one covers that folder and all its subfolders.')),
      pathRow(pathInput, 'folder', button(T('경로로 선택', 'Choose by path'), '', choosePath)),
      h('p', { class: 'hint' }, T('허용 폴더 아래의 하위 폴더나 범위 밖 폴더는 전체 경로를 입력하거나 ‘폴더 선택…’으로 넣은 뒤 ‘경로로 선택’을 누르세요. 작업자 ID 하나에는 폴더 하나만 줄 수 있습니다.',
        'To choose a subfolder of an allowed folder, or a folder outside the scope, type its full path or fill it in with Choose folder…, then press Choose by path. One agent ID can have only one folder.')),
      outside && !scopePlan ? h('div', { class: 'note warn pre-line' },
        T(`허용 범위 밖입니다: ${outside}\n이 연결의 허용 범위에 먼저 추가해야 줄 수 있습니다.`, `Outside the scope: ${outside}\nAdd it to this connection's scope first to grant it.`),
        h('div', { class: 'actions gap-top-sm' }, button(T('허용 범위에 추가…', 'Add to scope…'), '', () => reviewScope(outside)))) : null,
      scopePlan ? scopePlan.panel : null)
  }

  function choosePath() {
    if (s.busy || scopePlan) return
    const value = pathInput.value.trim().replace(/^"(.*)"$/, '$1').trim()
    if (!value) return s.say(T('폴더 경로를 입력하세요.', 'Type a folder path.'), 'error')
    if (!isLocalPath(value)) return s.say(T('드라이브 문자로 시작하는 전체 경로를 입력하세요. 예: D:\\Projects', 'Enter a full path that starts with a drive letter, for example D:\\Projects.'), 'error')
    dirty = true
    pathInput.value = ''
    if (c.folders.some(root => within(root, value))) {
      draft.folder = c.folders.find(root => samePath(root, value)) ?? value
      outside = null
      redraw()
      return s.say(T('검토 후 동의해야 적용됩니다.', 'Applies only after you review and agree.'))
    }
    draft.folder = null
    outside = value
    redraw()
    s.say(T('허용 범위 밖입니다.', 'Outside the scope.'), 'error')
  }

  // A separate, reviewed scope change. It never widens any existing grant.
  async function reviewScope(path) {
    if (s.busy || scopePlan || !c?.baseline) return
    const request = { action: 'scope', key, baseline: c.baseline, folders: [...c.folders, path], write: c.write, commands: c.commands }
    const r = await attempt(s, T('허용 범위 추가를 검토하는 중…', 'Reviewing the scope addition…'), () => connection('preview', request))
    if (r.error) return
    const plan = r.value
    const added = Array.isArray(plan.added) ? plan.added : []
    if (!Array.isArray(plan.affected) || plan.affected.length !== 0 || added.length !== 1 || (plan.removed?.length ?? 0) !== 0)
      return s.say(T('이 변경은 다른 권한에 영향을 줍니다. ‘폴더·권한’ 탭에서 검토하세요.', 'This change affects other grants. Review it on the “Folders & access” tab.'), 'error')
    const agree = consent(T('허용 범위를 넓히는 별도 변경이며 지금 적용됨을 확인했습니다.', 'I understand this is a separate change that widens the scope and applies now.'))
    scopePlan = { path: added[0], request: { ...request, revision: plan.revision } }
    scopePlan.panel = h('section', { class: 'detail' }, h('h3', null, T('허용 범위에 폴더 추가 검토', 'Review adding a folder to the scope')),
      facts([[T('추가할 폴더', 'Folder to add'), mono(scopePlan.path)],
        [T('종료되는 권한', 'Grants that end'), T('0건  ·  다른 작업자 권한은 늘지 않습니다.', '0  ·  Other agent grants are not widened.')]]),
      h('p', { class: 'sub gap-top-sm' }, T('이 변경은 지금 별도로 적용됩니다. 이후 권한 부여를 취소해도 허용 범위는 남습니다.',
        'This change applies now, on its own. The scope stays even if you then cancel the grant.')),
      h('div', { class: 'gap-top-sm' }, agree.label),
      h('div', { class: 'actions gap-top-sm' },
        button(T('추가 취소', 'Cancel addition'), 'quiet', () => {
          scopePlan = null
          redraw()
          s.say(T('허용 범위는 바뀌지 않았습니다.', 'The scope did not change.'))
        }), consented(T('허용 범위에 추가', 'Add to scope'), 'primary', [agree], applyScope)))
    redraw()
    s.say(T('허용 범위 추가를 확인하세요. 아직 적용되지 않았습니다.', 'Confirm the scope addition. Nothing has been applied yet.'))
  }
  async function applyScope() {
    if (s.busy || !scopePlan) return
    const { path, request } = scopePlan
    const r = await attempt(s, T('허용 범위에 추가하는 중…', 'Adding to the scope…'), async () => applied(await connection('apply', request)))
    scopePlan = null
    if (r.error) {
      redraw()
      return s.say(uncertain(r.error) ? T('허용 범위 추가 결과를 확인할 수 없습니다. 새로고침(F5)해 확인하세요.', 'The result of the scope addition cannot be confirmed. Refresh (F5) to check.') :
        errorText(r.error), 'error')
    }
    expandedScope = true
    outside = null
    await load(path, T(`허용 범위에 추가했습니다: ${path}. 권한은 아직 부여되지 않았습니다.`, `Added to the scope: ${path}. No access has been granted yet.`))
  }

  function accessSection() {
    const list = choices()
    const presets = [
      ['read', T('읽기 전용   ·   최대 1년', 'Read-only   ·   up to 1 year'), T('일손 파일 도구로 읽기·검색만 합니다. 폴더 경계는 일손이 지킵니다.', 'Only reads and searches with the Ilson file tools. Ilson keeps the folder boundary.')],
      ['write', T('읽기·쓰기   ·   최대 72시간', 'Read and write   ·   up to 72 hours'), T('일손 파일 도구로 만들고 고칩니다. 폴더 경계는 일손이 지킵니다.', 'Creates and edits with the Ilson file tools. Ilson keeps the folder boundary.')],
      ['named', T('지정 프로그램   ·   최대 72시간', 'Named programs   ·   up to 72 hours'), T('고른 카탈로그(MCP·스킬)와 프로그램만 실행합니다. ⚠ 프로그램은 폴더 밖에 쓰거나 외부와 통신할 수 있습니다.',
        'Runs only the chosen catalogs (MCP and skills) and programs. ⚠ Programs can write outside the folder or talk to outside services.')],
      ['all', T('전체 권한 (파일 쓰기 + 전체 명령)   ·   최대 72시간 또는 직접 해제할 때까지', 'Full access (file writing + all commands)   ·   up to 72 hours, or until revoked'),
        T('아무 프로그램이나 실행하고 파일을 씁니다. ⚠ 이 Windows 사용자 계정의 권한 전체라 작업 폴더 밖에도 닿습니다. 관리자 권한으로 올리지는 않습니다.',
          'Runs any program and writes files. ⚠ This is everything this Windows user account can do, so it reaches beyond the work folder. It is not elevated to administrator.')],
    ]
    const fullOff = presetOff('all')
    const easy = h('div', { class: 'row gap-top-sm' },
      gate(button(draft.preset === 'all' ? T('✓ 전체 권한 선택됨', '✓ Full access chosen') : T('전체 권한으로 한 번에 설정', 'Set full access in one step'),
        draft.preset === 'all' ? 'small quiet' : 'small', setFull, { 'data-fk': 'easy-full' }), fullOff),
      h('span', { class: 'hint' }, fullOff ?? T('파일 쓰기와 전체 명령을 함께 고릅니다. 기간은 아래에서 정합니다.', 'Chooses file writing and all commands together. Set the period below.')))
    return h('fieldset', { class: 'sheet-section' }, h('legend', { class: 'field-label' }, T('할 수 있는 일', 'Allowed actions')), easy,
      h('div', { class: 'option-list' }, presets.map(([value, title, text]) => {
        const why = presetOff(value)
        const input = h('input', { type: 'radio', name: id + '-preset', checked: draft.preset === value, disabled: !!why, 'data-fk': 'preset-' + value })
        input.addEventListener('change', () => {
          if (!input.checked) return
          choosePreset(value)
        })
        return h('label', { class: 'option' + (why ? ' off' : '') }, input, h('span', null, h('span', { class: 'option-title' }, title),
          h('span', { class: 'option-text' }, text), why ? h('span', { class: 'option-off' }, why) : null))
      })),
      draft.preset === 'named' ? namedWrite() : null,
      mode() === 'none' ? null : h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, T('부여할 카탈로그와 프로그램', 'Catalogs and programs to grant')),
        list.length ? h('div', { class: 'option-list' }, list.map(item => {
          const input = h('input', { type: 'checkbox', checked: draft.picked.has(item.id), 'data-fk': 'pick-' + item.id })
          input.addEventListener('change', () => {
            if (input.checked) draft.picked.add(item.id)
            else draft.picked.delete(item.id)
            dirty = true
          })
          return h('label', { class: 'check' }, input, h('span', null, (item.catalog ? T('카탈로그   ·   ', 'Catalog   ·   ') : T('프로그램   ·   ', 'Program   ·   ')) + item.label))
        })) : null,
        h('p', { class: 'hint' }, !list.length ? T('선택 가능한 등록 항목이 없습니다.', 'No registered items can be chosen.') :
          mode() === 'all' ? T('검색에 추가할 카탈로그 (선택 사항). 전체 명령을 제한하지 않습니다.', 'Catalogs to add to search (optional). They do not limit all commands.') :
          T('허용할 카탈로그와 프로그램을 하나 이상 선택하세요.', 'Choose at least one catalog or program to allow.'))))
  }
  function choosePreset(value) {
    draft.preset = value
    dirty = true
    dropped = null
    clampPeriod()
    render(periodBox, periodView())
    redraw()
  }
  // Easy mode: one press for file writing and all commands. Nothing applies before the review.
  function setFull() {
    if (s.busy || presetOff('all')) return
    if (draft.preset !== 'all') choosePreset('all')
    s.say(T('전체 권한을 골랐습니다. 기간을 정한 뒤 검토하세요. 이 Windows 계정으로 폴더 밖에도 닿을 수 있습니다.',
      'Full access is chosen. Set the period, then review. It can reach beyond the folder as this Windows account.'))
  }
  function namedWrite() {
    const input = h('input', { type: 'checkbox', checked: draft.namedWrite, disabled: !c.write, 'data-fk': 'named-write' })
    input.addEventListener('change', () => { draft.namedWrite = input.checked; dirty = true; clampPeriod() })
    return h('label', { class: 'check' + (c.write ? '' : ' off') }, input, h('span', null, T('파일 쓰기도 허용', 'Also allow file writing'),
      c.write ? null : h('span', { class: 'hint' }, '  ' + writeOff())))
  }

  function request() {
    const agent = edit ? current.agent : agentInput.value.trim()
    const ids = used()
    if (!edit) {
      if (!agentPattern.test(agent)) throw new OperatorError(T('작업자 ID 형식을 확인하세요.', 'Check the format of the agent ID.'))
      if (ids.has(agent)) throw new OperatorError(T(`이 연결에서 이미 사용한 작업자 ID입니다. 예: ${nextId(agent, ids)}`,
        `This agent ID was already used on this connection. For example: ${nextId(agent, ids)}`))
    }
    if (!draft.folder) throw new OperatorError(T('폴더를 하나 선택하세요.', 'Choose one folder.'))
    const kind = period.kind(), long = longest()
    // keepExpiry and persistent carry a placeholder of one hour: the server reads the flag, not the hours.
    let value = 1
    if (kind === 'hours') {
      value = period.hours()
      if (value === null || value > long) throw new OperatorError(T(`기간은 0보다 크고 최대 ${num(long)}시간 이하로 정하세요.`, `Set a period above 0 and at most ${num(long)} hours.`))
    } else if (kind === 'keep') {
      if (!edit) throw new OperatorError(T('기간을 고르세요.', 'Choose a period.'))
      const why = keepOff()
      if (why) throw new OperatorError(why)
      if (keepTooLong()) throw new OperatorError(T(`현재 만료가 ${modeName()} 최대 ${num(long)}시간을 넘습니다. 기간을 고르세요.`,
        `The current expiry is beyond the ${num(long)}-hour limit. Choose a period.`))
    } else if (existing) throw new OperatorError(T('권한 변경(새 ID)에는 기간을 정해야 합니다. 기한 없이 두려면 권한 수정을 쓰세요.',
      'Change grant (new ID) needs a period. To keep it without an expiry, use Edit grant.'))
    const selected = choices().filter(x => draft.picked.has(x.id))
    if (mode() === 'named' && !selected.length) throw new OperatorError(T('허용할 카탈로그나 프로그램을 하나 이상 선택하세요.', 'Choose at least one catalog or program to allow.'))
    // Said once more before the first review after items were left out. The next press reviews the current selection.
    if (dropped) {
      const text = droppedText()
      dropped = null
      throw new OperatorError(text)
    }
    const body = { key, hours: value, folder: draft.folder, write: writes(), commands: mode(),
      catalogs: selected.filter(x => x.catalog).map(x => x.label), programs: selected.filter(x => !x.catalog).map(x => x.label) }
    if (kind === 'keep') body.keepExpiry = true
    if (kind === 'forever') body.persistent = true
    // An edit is the replace input with action 'edit' and no `next`: the agent ID stays.
    return edit ? { ...body, action: 'edit', agent } :
      current ? { ...body, action: 'replace', agent: current.agent, next: agent } : { ...body, action: 'add', agent }
  }
  // The period as reviewed: until revoked, the kept expiry, or hours from when it applies.
  const periodShown = (body, expires) => body.persistent ? T('직접 해제할 때까지 (기한 없음)', 'Until revoked (no expiry)') :
    body.keepExpiry ? T(`현재 만료 유지   ·   ${expiryFull(expires)}`, `Current expiry kept   ·   ${expiryFull(expires)}`) :
    T(`적용 시점부터 ${hoursText(body.hours)}   ·   예상 만료 ${expiryFull(expires)}`, `${hoursText(body.hours)} from when it applies   ·   expected expiry ${expiryFull(expires)}`)
  const agreeBox = (text, fk, danger = false) => {
    const box = consent(text, danger)
    box.input.dataset.fk = fk
    return box
  }

  async function review() {
    if (s.busy) return
    if (scopePlan) return s.say(T('허용 범위 추가를 먼저 적용하거나 취소하세요.', 'Apply or cancel the scope addition first.'), 'error')
    if (!c.hasFolders) return s.say(T('허용 폴더가 없습니다. ‘폴더·권한’ 탭에서 폴더를 추가하세요.', 'There are no allowed folders. Add a folder on the “Folders & access” tab.'), 'error')
    let body
    try { body = request() } catch (error) { return s.say(errorText(error), 'error') }
    const r = await attempt(s, T('검토하는 중…', 'Reviewing…'), () => grant('preview', body))
    if (r.error) return
    const result = r.value
    // The review must name exactly the catalogs and programs that were chosen, no more and no fewer.
    const granted = current ? result.next : result
    if (!granted || typeof granted.folder !== 'string' || !sameSet(granted.catalogs, body.catalogs) || !sameSet(granted.programs, body.programs))
      return s.say(T('검토 결과의 카탈로그나 프로그램이 선택과 다릅니다. 등록 목록을 새로고침한 뒤 다시 검토하세요.',
        'The catalogs or programs in the review differ from the selection. Refresh the registrations and review again.'), 'error')
    // An edit keeps the ID: a review that names another agent is not this edit.
    if (edit && granted.agent !== current.agent)
      return s.say(T('검토 결과의 작업자 ID가 수정할 ID와 다릅니다. 일손 버전을 확인하세요.', 'The agent ID in the review differs from the one being edited. Check the Ilson version.'), 'error')
    // A grant without an expiry, asked for or kept, needs its own agreement.
    const lasting = !!body.persistent || (!!body.keepExpiry && (untilRevoked(result.expires) || untilRevoked(current?.expires)))
    const foreverBox = () => agreeBox(T('이 권한은 기한 없이 직접 해제(회수)할 때까지 유지됨을 확인했습니다. 필요 없어지면 직접 회수하겠습니다.',
      'I understand this grant has no expiry and lasts until I revoke (retire) it. I will retire it when it is no longer needed.'), 'consent-forever', true)
    const allBox = () => agreeBox(T('작업자가 이 Windows 사용자 계정으로 작업 폴더 밖에서도 임의의 명령을 실행할 수 있음을 확인했습니다. 관리자 권한으로 올리지는 않습니다.',
      'I understand the agent can run any command as this Windows user account, even outside the work folder. It is not elevated to administrator.'), 'consent-all', true)
    const scope = { folder: granted.folder, catalogs: granted.catalogs, programs: granted.programs }
    const applyBody = { ...body, revision: result.revision }
    // The running tasks this review showed go back with the apply step. A task not shown here blocks the change.
    if (current) applyBody.tasks = Array.isArray(result.tasks) ? result.tasks : null
    const others = c.grants.filter(g => g.code === 'issued' && g.agent !== (current?.agent ?? '')).length
    const tools = (r, m) => m === 'none' ? null : h('details', { class: 'more', open: (r.tools?.length ?? 0) <= 12 },
      h('summary', null, T(`카탈로그 도구와 스킬 ${num(r.tools?.length ?? 0)}개`, `Catalog tools and skills: ${num(r.tools?.length ?? 0)}`)),
      lines(Array.isArray(r.tools) ? r.tools : [], T('없음', 'none')))
    const boxes = []
    let nodes, verb
    if (!current) {
      const m = result.commands
      nodes = [
        reviewHead(`${body.agent}  ·  ` + T('권한 부여 검토', 'review new grant'), facts([
          [T('대상', 'Target'), `${c.label} · ${c.key}   /   ` + T(`작업자 ${body.agent}`, `agent ${body.agent}`)],
          [T('폴더', 'Folder'), h('span', null, mono(result.folder), T('   (하위 폴더 포함)', '   (with subfolders)'))],
          [T('할 수 있는 일', 'Allowed'), `${rightsOf(result)}   ·   ${result.write ? T('파일 읽기·쓰기', 'read and write files') : T('파일 읽기 전용', 'read files only')}   ·   ${commandsText(m)}`],
          [T('기간', 'Period'), periodShown(body, result.expires)],
          [T('등록 카탈로그', 'Registered catalogs'), names(result.catalogs)],
          [T('지정 프로그램', 'Named programs'), names(result.programs)],
        ])),
        tools(result, m),
        warnings([
          T(`바뀌는 것: ${body.agent}에게 위 권한만 새로 생깁니다.`, `What changes: ${body.agent} gets only the access above.`),
          T(`바뀌지 않는 것: 다른 작업자 ${num(others)}명, 허용 범위, 다른 연결, 등록 카탈로그.`, `What does not change: the other ${count(others, 'agent', 'agents')}, the scope, other connections, registered catalogs.`),
          T('되돌리기: 회수로만 끝낼 수 있으며 회수한 ID는 다시 쓸 수 없습니다.', 'Undo: only by retiring it, and a retired ID cannot be used again.'),
          T('원격 에이전트가 할 일: 이 ID로 호출하도록 알려 주세요.', 'For the remote agent: tell it to call with this ID.'),
          lasting ? foreverWarning() : null,
          serverState(result), risk(m),
        ]),
      ]
      boxes.push(agreeBox(T('대상 연결과 작업자, 폴더와 할 수 있는 일을 확인했으며 권한 부여에 동의합니다.', 'I have checked the connection, agent, folder and allowed actions, and I agree to this grant.'), 'consent-grant'))
      if (m === 'all') boxes.push(allBox())
      if (lasting) boxes.push(foreverBox())
      verb = T('권한 부여', 'Grant access')
    } else {
      const before = result.previous ?? {}, after = result.next, m = after.commands
      const a = rank(!!before.write, before.commands), b = rank(!!after.write, m)
      const trend = b > a ? h('span', { class: 'up' }, T('   ▲ 확대', '   ▲ wider')) : b < a ? h('span', { class: 'down' }, T('   ▼ 축소', '   ▼ narrower')) : null
      const running = typeof before.running === 'number' ?
        T(`실행 중 작업 ${num(before.running)}건이 중단될 수 있습니다`, `${count(before.running, 'running task', 'running tasks')} may stop`) :
        T('실행 중 작업은 미확인입니다(서버 꺼짐 또는 확인 불가). 있으면 중단될 수 있습니다', 'Ilson cannot check for running tasks. Any running tasks may stop')
      // Shortening a grant that had no expiry is said out loud.
      const shortened = untilRevoked(before.current) && !lasting
      // Full access means file writing, all commands and no expiry: losing any of them makes it a custom grant.
      const unmanaged = isManaged(current) && (!(after.write && m === 'all') || shortened)
      nodes = [
        reviewHead(edit ? `${current.agent}  ·  ` + T('권한 수정 검토 (같은 ID)', 'review edit (same ID)') :
          `${current.agent} → ${after.agent}  ·  ` + T('권한 변경 검토', 'review grant change')),
        h('div', { class: 'compare' },
          h('div', null, h('h4', null, (edit ? T('수정 전  ', 'Before  ') : T('기존  ', 'Now  ')) + current.agent), facts([
            [T('폴더 (하위 포함)', 'Folder (with subfolders)'), mono(before.folder)],
            [T('권한', 'Access'), rightsOf(before)],
            [T('만료', 'Expiry'), before.wasExpired ? T('만료됨', 'Expired') : expiryFull(before.current)]])),
          h('div', { class: 'next' }, h('h4', null, (edit ? T('수정 후  ', 'After  ') : T('새  ', 'New  ')) + after.agent), facts([
            [T('폴더 (하위 포함)', 'Folder (with subfolders)'), before.folder === after.folder ? T('같음', 'same') : h('span', null, mono(after.folder), T('   ● 변경', '   ● changed'))],
            [T('권한', 'Access'), h('span', null, rightsOf(after), trend)],
            [T('기간', 'Period'), edit ? h('span', null, periodShown(body, result.expires), shortened ? h('span', { class: 'down' }, T('   ▼ 기한 생김', '   ▼ now expires')) : null) :
              T(`${hoursText(body.hours)} (만료 ${expiryFull(result.expires)})`, `${hoursText(body.hours)} (expires ${expiryFull(result.expires)})`)]]))),
        facts([[T('새 권한의 등록 카탈로그', 'Registered catalogs of the new grant'), names(after.catalogs)],
          [T('새 권한의 지정 프로그램', 'Named programs of the new grant'), names(after.programs)],
          [T('기존 권한의 카탈로그', 'Catalogs of the current grant'), names(before.catalogs)],
          [T('기존 권한의 지정 프로그램', 'Named programs of the current grant'), names(before.programs)]]),
        tools(after, m),
        edit ? warnings([
          T(`같은 작업자 ID ${current.agent}를 유지합니다. 원격 에이전트는 ID를 바꾸지 않고 계속 호출합니다.`,
            `The agent ID ${current.agent} stays. The remote agent keeps calling with the same ID.`),
          T(`적용하면 ${current.agent}의 실행 환경을 새로 시작하고 작업 기록(저널)도 따로 새로 시작합니다. ${running}. 작업 기록은 약 1초 간격으로 갱신되어 방금 시작한 작업은 빠질 수 있습니다. 검토 뒤 새 작업이 확인되면 적용하지 않고 다시 검토하게 합니다.`,
            `Applying starts a fresh runtime for ${current.agent} and a separate new task journal. ${running}. Task records update about once a second, so a task that just started may be missing. If a new task appears after the review, nothing is applied and you review again.`),
          shortened ? T(`지금은 기한이 없지만 수정 후에는 ${expiryFull(result.expires)}에 만료됩니다.`, `It has no expiry now; after the edit it expires on ${expiryFull(result.expires)}.`) : null,
          unmanaged ? T('연결 승인 때 만든 ‘전체 권한’(파일 쓰기, 전체 명령, 기한 없음)이 아니게 되어 사용자 지정 권한으로 바뀝니다.',
            'It no longer has the full access made at approval (file writing, all commands, no expiry), so it becomes a custom grant.') : null,
          lasting ? foreverWarning() : null,
          T(`다른 작업자 ${num(others)}명, 허용 범위, 등록 카탈로그, 이미 바뀐 파일은 그대로입니다.`,
            `The other ${count(others, 'agent', 'agents')}, the scope, registered catalogs and files already changed stay as they are.`),
          T('한 번에 적용합니다. 실패하거나 검토 뒤 상태가 바뀌면 아무것도 바뀌지 않고 기존 권한이 남습니다.',
            'It applies in one step. If it fails or the reviewed settings change, nothing changes and the current grant stays.'),
          serverState(result), b > a ? T('권한이 넓어집니다. ', 'Access becomes wider. ') + risk(m) : risk(m),
        ]) : warnings([
          T(`${current.agent}는 회수되어 이 연결에서 다시 쓸 수 없습니다. 기존 ID를 다시 쓰지 않고 새 ID ${after.agent}로 바뀝니다.`,
            `Applying this change permanently retires ${current.agent} on this connection and grants access to ${after.agent}.`),
          T(`${current.agent}의 ${running}. 작업 기록은 약 1초 간격으로 갱신되어 방금 시작한 작업은 빠질 수 있습니다. 검토 뒤 새 작업이 확인되면 적용하지 않고 다시 검토하게 합니다.`,
            `For ${current.agent}, ${running}. Task records update about once a second, so a task that just started may be missing. If a new task appears after the review, nothing is applied and you review again.`),
          T(`원격 에이전트가 앞으로 ${after.agent}로 호출해야 합니다.`, `After the change, the remote agent must use ${after.agent} for every call.`),
          T(`다른 작업자 ${num(others)}명, 허용 범위, 등록 카탈로그, 이미 바뀐 파일은 그대로입니다.`,
            `The other ${count(others, 'agent', 'agents')}, the scope, registered catalogs and files already changed stay as they are.`),
          T('한 번에 적용합니다. 회수와 부여가 함께 성공하거나 함께 취소됩니다. 검토 뒤 상태가 바뀌면 아무것도 바뀌지 않고 기존 권한이 남습니다.',
            'Both steps must succeed together. If either fails or the reviewed settings change, Ilson keeps the current grant.'),
          serverState(result), b > a ? T('권한이 넓어집니다. ', 'Access becomes wider. ') + risk(m) : risk(m),
        ]),
      ]
      boxes.push(edit ?
        agreeBox(T(`위 내용을 확인했으며 같은 ID ${current.agent}의 권한 수정에 동의합니다. 실행 환경이 새로 시작되고 실행 중 작업이 중단될 수 있습니다.`,
          `I have checked the above and agree to edit ${current.agent} under the same ID. Its runtime starts fresh and running tasks may stop.`), 'consent-edit') :
        agreeBox(T('위 내용을 확인했으며 권한 변경(기존 ID 회수와 새 ID 부여)에 동의합니다.', 'I have checked the above and agree to the change (retire the current ID and grant the new ID).'), 'consent-replace'))
      if (m === 'all') boxes.push(allBox())
      if (lasting) boxes.push(foreverBox())
      verb = edit ? T('권한 수정', 'Edit grant') : T('권한 변경', 'Change grant')
    }
    s.onRefresh = null
    s.title(editTitle() + T(' · 검토', ' · review'))
    s.show([nodes, boxes.map(x => x.label)], [backButton(() => {
      showEdit()
      s.say(T('입력값을 고친 뒤 다시 검토하세요.', 'Correct the input and review again.'))
    }), spacer(), consented(verb, 'primary', boxes, () => apply(applyBody, scope))])
    s.say(T('아직 적용되지 않았습니다.', 'Nothing has been applied yet.'))
  }

  async function apply(body, scope) {
    if (s.busy) return
    const target = edit ? body.agent : current ? body.next : body.agent
    s.setBusy(true)
    s.say(edit ? T(`${target} 권한을 수정하는 중…`, `Editing ${target}…`) :
      current ? T(`${current.agent}를 ${target}로 바꾸는 중…`, `Replacing ${current.agent} with ${target}…`) : T(`${target}에게 권한을 부여하는 중…`, `Granting access to ${target}…`))
    let result = null, failure = null
    try { result = await grant('apply', body) } catch (error) { failure = error }
    s.setBusy(false)
    if (!failure) return finish(target, Number(result.expires))
    if (failure instanceof ApiError && failure.kind === 'auth') return
    if (refused(failure)) {
      // The server answered with a refusal. Its transaction rolled back.
      showEdit()
      return s.say(errorText(failure), 'error')
    }
    // An unclear apply: look the outcome up, never apply again by itself.
    await settle(body, scope, target)
  }

  async function settle(body, scope, target) {
    unresolved = { body, scope, target }
    const r = await attempt(s, T('적용 여부를 확인하는 중…', 'Checking whether it was applied…'), () => details(key))
    const g = r.value ? judge(r.value, target, edit ? null : current?.agent ?? null, body.write, body.commands, scope, edit ? current : null) : null
    if (g) {
      unresolved = null
      return finish(target, g.expires)
    }
    s.onRefresh = null
    s.show([noteBox(T('적용 여부를 확인하지 못했습니다. 다시 적용하지 마세요. ‘적용 여부 다시 확인’을 누르거나 닫은 뒤 새로고침해 작업자 권한을 확인하세요.',
      'Ilson could not confirm whether it applied. Do not apply it again. Press “Check again” or close this and refresh to check the agent grants.'), 'warn')],
    [closeButton(s), spacer(), button(T('적용 여부 다시 확인', 'Check again'), 'primary', () => settle(body, scope, target))])
    s.say(T('적용 여부를 확인하지 못했습니다.', 'Could not confirm whether it applied.'), 'error')
  }

  function finish(target, expires) {
    done = true
    s.result = target
    s.onRefresh = null
    s.title(editTitle())
    const copy = button([icon('copy', 16), T('ID 복사', 'Copy ID')], '', async () =>
      s.say(await copyText(target) ? T(`${target}를 복사했습니다.`, `Copied ${target}.`) : T('클립보드를 사용할 수 없습니다. ID를 직접 입력하세요.', 'The clipboard is not available. Type the ID yourself.')))
    s.show([h('div', { class: 'review-head' },
      h('strong', null, edit ? T(`✓ ${target} 권한을 수정했습니다 (같은 ID)`, `✓ ${target} edited (same ID)`) :
        current ? T(`✓ ${current.agent}를 회수하고 ${target}에게 부여했습니다`, `✓ ${current.agent} retired and access granted to ${target}`) :
        T(`✓ ${target}에게 권한을 부여했습니다`, `✓ Access granted to ${target}`)),
      h('span', { class: 'sub', 'data-fk': 'grant-expiry' }, !Number.isFinite(expires) ? T('만료 —', 'Expires —') :
        untilRevoked(expires) ? untilText() : T('만료 ', 'Expires ') + full(expires))),
    h('p', { class: 'copyline' }, mono(target), copy),
    h('p', null, (edit ? T(`원격 에이전트는 계속 ${target} ID로 호출하면 됩니다. 실행 환경이 새로 시작되어 진행 중이던 작업은 다시 요청해야 할 수 있습니다. `,
      `The remote agent keeps calling with the ID ${target}. Its runtime started fresh, so work that was running may need to be asked for again. `) :
      T(`원격 에이전트가 ${target} ID로 호출하도록 알려 주세요. `, `Tell the remote agent to call with the ID ${target}. `)) +
      (current && !edit ? T(`${current.agent}로 호출하면 거부됩니다. `, `Calls as ${current.agent} are refused. `) : '') +
      T('ID는 비밀이 아니며 복사하면 ID만 클립보드에 들어갑니다.', 'The ID is not a secret; copying puts only the ID on the clipboard.'))],
    [current ? null : button(T('다른 권한 부여', 'Grant another'), 'quiet', another), spacer(), closeButton(s, 'primary')])
    s.say(T('닫으면 목록을 새로고침합니다.', 'Closing refreshes the list.'))
  }

  function another() {
    if (s.busy || current) return
    done = dirty = false
    dropped = outside = scopePlan = null
    agentInput.value = ''
    draft.folder = null
    draft.preset = 'read'
    draft.namedWrite = false
    draft.picked.clear()
    period.set(12)
    load()
  }

  load()
  return s.closed
}

// ---------- reset period ----------

export async function openRenew(key, agent) {
  const s = sheet({ title: T('기간 재설정', 'Reset period') })
  let c = null, g = null, review = null
  const compare = h('p', { class: 'sub', 'aria-live': 'polite' })
  const shrink = h('p', { class: 'unapplied', hidden: true })
  const periodBox = h('div')
  const period = periodPicker(chip => {
    if (chip) render(periodBox, period.view(longest()))
    sync()
  })
  const longest = () => g.write || g.commands !== 'none' ? 72 : 8760
  const reviewButton = button(T('기간 검토', 'Review period'), 'primary', () => preview())

  function showCompare(at, reviewed) {
    compare.textContent = T(`기존 만료 ${expiryClock(g.expires)}   →   ${reviewed ? '검토한' : '예상'} 만료 ${clock(at)}`,
      `Current expiry ${expiryClock(g.expires)}   →   ${reviewed ? 'reviewed' : 'expected'} expiry ${clock(at)}`)
    if (untilRevoked(g.expires)) {
      // A grant without an expiry gets one: say so instead of an hour count.
      shrink.hidden = false
      shrink.textContent = T('지금은 기한이 없지만 재설정하면 위 시각에 만료됩니다.', 'It has no expiry now; after the reset it expires at the time above.')
      return
    }
    const lost = g.expires - at
    shrink.hidden = !(lost > 60000 && g.code === 'issued')
    shrink.textContent = T(`남은 시간이 ${hoursText(Math.round(lost / 36000) / 100)} 줄어듭니다.`, `The time left gets ${hoursText(Math.round(lost / 36000) / 100)} shorter.`)
  }
  function sync() {
    const value = period.hours(), long = longest()
    if (value === null || value > long) {
      const why = T(`기간은 0보다 크고 ${num(long)}시간 이하여야 합니다.`, `The period must be above 0 and at most ${num(long)} hours.`)
      compare.textContent = why
      shrink.hidden = true
      return gate(reviewButton, why)
    }
    gate(reviewButton, null)
    showCompare(Date.now() + value * 3600000, false)
  }

  async function load(message, kind) {
    const found = await loadGrant(s, key, agent)
    if (!found) return loadFailed(s, () => load())
    ;({ c, g } = found)
    edit(message, kind)
  }
  function edit(message, kind) {
    review = null
    s.onRefresh = () => load()
    s.title(T('기간 재설정', 'Reset period'))
    render(periodBox, period.view(longest()))
    s.show([h('div', { class: 'review-head' }, h('strong', null, `${g.agent}   ·   ${c.label} (${c.key})`), grantFacts(c, g)),
      h('fieldset', { class: 'sheet-section' }, h('legend', { class: 'field-label' }, T('새 기간 (적용 시점부터)', 'New period (from when it applies)')), periodBox, compare, shrink),
      noteBox(T(`같은 ID와 같은 권한을 유지하고 만료 시각만 적용 시점부터 다시 계산합니다. 남은 시간이 줄 수 있습니다. 작업 프로세스와 실행 중 작업은 중단되지 않습니다. 최대 ${num(longest())}시간입니다. 권한 내용을 바꾸려면 ‘편집…’을 쓰세요.`,
        `Keeps the same ID and the same access, and only recalculates the expiry from when it applies. The time left can get shorter. The agent process and running tasks do not stop. The longest period is ${num(longest())} hours. To change the access itself, use “Edit…”.`), 'info')],
    [closeButton(s), spacer(), reviewButton])
    sync()
    s.say(message ?? T('검토 후 동의해야 적용됩니다.', 'Applies only after you review and agree.'), kind)
  }

  async function preview() {
    if (s.busy) return
    const value = period.hours()
    if (value === null || value > longest()) return
    const body = { key, agent, action: 'renew', hours: value }
    const r = await attempt(s, T('검토하는 중…', 'Reviewing…'), () => grant('preview', body))
    if (r.error) return
    review = { ...body, revision: r.value.revision }
    const at = Number(r.value.expires)
    const agree = consent(T('기존 만료와 새 만료를 비교했으며 기간 재설정에 동의합니다.', 'I have compared the current and new expiry and agree to reset the period.'))
    showCompare(at, true)
    s.onRefresh = null
    s.title(T('기간 재설정 · 검토', 'Reset period · review'))
    s.show([reviewHead(`${g.agent}   ·   ` + T('기간 재설정', 'reset period'), facts([
      [T('기존 만료', 'Current expiry'), expiryFull(g.expires) + (g.code === 'expired' ? T('  (만료됨)', '  (expired)') : '')],
      [T('새 기간', 'New period'), T(`적용 시점부터 ${hoursText(value)}`, `${hoursText(value)} from when it applies`)],
      [T('검토한 만료', 'Reviewed expiry'), full(at)],
    ])), compare, shrink, serverState(r.value) ? noteBox(serverState(r.value), 'warn') : null, agree.label],
    [backButton(() => edit()), spacer(), consented(T('기간 재설정', 'Reset period'), 'primary', [agree], () => apply())])
    s.say(T('아직 적용되지 않았습니다. 확인란을 선택하세요.', 'Nothing has been applied yet. Select the check box.'))
  }

  async function apply() {
    if (s.busy || !review) return
    const r = await attempt(s, T(`${agent} 기간을 재설정하는 중…`, `Resetting the period of ${agent}…`), () => grant('apply', review))
    if (r.error) return uncertain(r.error) ? unknownResult(s, r.error) : edit(errorText(r.error), 'error')
    s.result = true
    s.onRefresh = null
    s.title(T('기간 재설정', 'Reset period'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T(`새 만료 ${full(Number(r.value.expires))}`, `New expiry ${full(Number(r.value.expires))}`)),
      h('span', { class: 'sub' }, T('같은 ID와 권한이 유지되며 작업은 계속 실행됩니다.', 'The same ID and access stay, and tasks keep running.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('기간을 재설정했습니다.', 'The period was reset.'), 'ok')
  }

  load()
  return s.closed
}

// ---------- retire ----------

export async function openRetire(key, agent) {
  const s = sheet({ title: T('권한 회수', 'Retire grant') })

  async function review(message, kind) {
    s.title(T('권한 회수', 'Retire grant'))
    const found = await loadGrant(s, key, agent)
    if (!found) return loadFailed(s, () => review())
    const { c, g } = found
    const r = await attempt(s, T('검토하는 중…', 'Reviewing…'), () => grant('preview', { key, agent, action: 'end' }))
    if (r.error) return loadFailed(s, () => review())
    const result = r.value
    // The running tasks this review showed go back with the apply step.
    const tasks = Array.isArray(result.tasks) ? result.tasks : null
    const known = typeof result.running === 'number'
    const agree = consent(T(`확인했습니다. ${agent} 권한을 영구 종료합니다.`, `I understand. This ends the ${agent} grant for good.`), true)
    s.onRefresh = () => review()
    s.show([h('div', { class: 'review-head' }, h('strong', null, `${agent}   ·   ${c.label} (${c.key})`), grantFacts(c, g)),
      noteBox(known ? T(`서버 확인: 실행 중 작업 ${num(result.running)}건이 중단될 수 있습니다. 작업 기록은 약 1초 간격으로 갱신됩니다.`,
        `Server check: ${count(result.running, 'running task', 'running tasks')} may stop. Task records update about once a second.`) :
        T('서버 확인: 실행 중 작업 미확인(서버 꺼짐 또는 확인 불가).', 'Server check: running tasks unknown (server off or not readable).'), known && result.running > 0 ? 'warn' : ''),
      noteBox(T(`회수하면 새 호출은 거부되고 실행 중 작업은 중단될 수 있습니다. 이미 바뀐 파일은 되돌리지 않습니다. 이 연결에서 ${agent} ID는 다시 쓸 수 없습니다. 다른 작업자, 허용 범위와 등록은 그대로입니다.`,
        `After retiring, new calls are refused and running tasks may stop. Files already changed are not restored. The ID ${agent} cannot be used again on this connection. Other agents, the scope and registrations stay as they are.`), 'danger'),
      agree.label],
    [button(T('취소', 'Cancel'), 'quiet', () => s.close()), spacer(),
      consented(T('권한 회수', 'Retire grant'), 'danger-filled', [agree], () => apply(result.revision, tasks))])
    s.say(message ?? T('아직 적용되지 않았습니다. 확인란을 선택하세요.', 'Nothing has been applied yet. Select the check box.'), kind)
  }

  async function apply(revision, tasks) {
    if (s.busy) return
    const r = await attempt(s, T(`${agent} 권한을 회수하는 중…`, `Retiring ${agent}…`), () => grant('apply', { key, agent, action: 'end', revision, tasks }))
    if (r.error) {
      if (uncertain(r.error)) return unknownResult(s, r.error)
      // A retirement refused because its running tasks or the server changed is reviewed again at once,
      // so an urgent retirement needs only a fresh consent. Nothing is applied by this.
      return review(errorText(r.error) + (r.error.code === 'stale' ? T(' 새 검토 결과를 확인하고 다시 확인란을 선택하세요.', ' Check the new review and select the check box again.') : ''), 'error')
    }
    s.result = true
    s.onRefresh = null
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T(`${agent} 권한을 회수했습니다.`, `${agent} retired.`)),
      h('span', { class: 'sub' }, T('이 ID는 다시 쓸 수 없습니다. 작업 결과는 활동 화면에서 확인하세요.', 'This ID cannot be used again. See task results on the Activity screen.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('회수했습니다.', 'Retired.'), 'ok')
  }

  review()
  return s.closed
}
