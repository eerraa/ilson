// Skills and MCP: the owner's global set on this PC. What is turned on here is synced to every connection
// automatically, except connections that an advanced setting manages on their own; there is no separate share
// or registration step. Using an item still follows each connection's run approval (commands and network
// included), and an MCP tool needs its server to be available.
// Listing reads files only. Nothing runs by itself: an MCP test starts or contacts a server only after its own
// confirmation, comparing a skill only reads its folder and origin, and saving or toggling never starts a server.
// Advanced: a reviewed copy (library.js) pinned on one connection by hand stays as reviewed until it is replaced
// there; those paths live in the "Advanced" folds, never on the main path.
import { T, num, count, clock } from './i18n.js'
import { call, ApiError } from './api.js'
import { $, h, render, button, gate, icon, sheet, spacer, confirmBox, facts, noteBox, field, setNote, busy, go, bus } from './dom.js'
import { OperatorError, errorText, uninitializedText } from './model.js'
import { attempt, closeButton, loadFailed, refused, uncertain, unknownResult } from './connection.js'
import { library, openLibrary } from './library.js'
import { openWizard } from './catalog.js'
import { openOAuth } from './oauth.js'
import { pathRow } from './pick.js'
import { homeLabel, homeName, matches, tokens, transportText } from './sources.js'

// ---------- replies ----------

const protocol = () => new OperatorError(T('응답 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The reply format is not recognized. Check the Ilson version.'), 'protocol')

// Any status but "ok" is a refusal: nothing was changed and nothing ran.
const REFUSALS = {
  stale: ['목록을 읽은 뒤 이 항목이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 새로 읽은 목록에서 다시 시도하세요.',
    'This item changed after the list was read. Nothing was changed. Try again from the refreshed list.'],
  missing: ['이 항목을 찾을 수 없습니다. 이미 제거됐을 수 있습니다. 아무것도 바뀌지 않았습니다.',
    'This item was not found. It may already be gone. Nothing was changed.'],
  invalid: ['요청을 받아들이지 않았습니다. 입력을 확인하세요. 아무것도 바뀌지 않았습니다.',
    'The request was not accepted. Check the input. Nothing was changed.'],
  unavailable: ['지금은 사용할 수 없습니다. 폴더나 설정 파일이 있는지 확인하세요. 아무것도 바뀌지 않았습니다.',
    'Not available right now. Check that the folder or settings file exists. Nothing was changed.'],
  failed: ['서버를 실행하거나 연결하지 못했습니다. 설정과 로그인을 확인하세요.',
    'The server could not be started or reached. Check its settings and sign-in.'],
  // An alias in the server's settings is what ties it to a sign-in, so a server without one needs that first.
  alias: ['로그인이 필요합니다. 먼저 ‘편집… → OAuth 계정 별칭’에 이름을 저장한 뒤, 같은 별칭으로 로그인하세요. API 키를 쓰는 서버라면 키가 든 환경 변수를 확인하세요.',
    'Sign-in is needed. First save a name under “Edit… → OAuth account alias”, then sign in with the same alias. If the server uses an API key, check the environment variable that holds it.'],
  login: ['로그인이 필요합니다. ‘로그인…’으로 로그인한 뒤 다시 시험하세요.', 'Sign-in is needed. Use “Sign in…”, then test again.'],
  timeout: ['서버가 제때 응답하지 않았습니다. 설정을 확인한 뒤 다시 시험하세요.', 'The server did not answer in time. Check its settings and test again.'],
  'origin-missing': ['원본을 찾을 수 없습니다. 옮겨졌거나 삭제됐을 수 있습니다. 아무것도 바뀌지 않았습니다.',
    'The origin cannot be found. It may have moved or been deleted. Nothing was changed.'],
  'origin-unavailable': ['지금은 원본을 읽을 수 없습니다. 원본 폴더나 드라이브에 접근할 수 있는지 확인하세요. 아무것도 바뀌지 않았습니다.',
    'The origin cannot be read right now. Check that its folder or drive is reachable. Nothing was changed.'],
  'no-origin': ['이 스킬에는 비교할 원본이나 검토 사본이 없습니다.', 'This skill has no origin or reviewed copy to compare with.'],
}
REFUSALS['not-found'] = REFUSALS.missing
REFUSALS.auth = REFUSALS.login

// noAlias: the MCP server has no OAuth account alias yet (tests only).
async function ask(op, step, input, noAlias = false) {
  const value = await call(op, step, input)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocol()
  if (value.status === 'ok') return value
  const status = typeof value.status === 'string' ? value.status : 'invalid'
  if (status === 'uninitialized') throw new OperatorError(uninitializedText(), status)
  // Why a server failed its test, in the words the agents get.
  const reason = str(value.reason)
  const known = noAlias && REFUSALS[status] === REFUSALS.login ? REFUSALS.alias : REFUSALS[status]
  throw new OperatorError(T(...(known ?? REFUSALS.invalid)) + (reason && T(' 이유: ', ' Reason: ') + reason), status)
}

const str = v => typeof v === 'string' ? v : ''
const strings = v => Array.isArray(v) ? v.filter(x => typeof x === 'string' && x) : []
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v)
const union = (...lists) => [...new Set(lists.flatMap(list => list ?? []))]
const isStale = error => error instanceof OperatorError && error.code === 'stale'
// A background read that met another change in progress keeps what is on screen.
const quietBusy = (error, poll) => poll && error instanceof ApiError && error.kind === 'rejected' && error.code === 'busy'
const byName = (a, b) => a.name.localeCompare(b.name)

// Library snapshots by id. Only an explicit true counts as in use for display.
async function readLibrary() {
  const v = await library('list', {})
  if (!Array.isArray(v.items)) throw protocol()
  return new Map(v.items.filter(x => x && typeof x.id === 'string' && x.id).map(x => [x.id, { inUse: x.inUse === true, label: str(x.label) }]))
}

// ---------- shared pieces ----------

const NS = 'http://www.w3.org/2000/svg'
function glyph(d, size = 16) {
  const svg = document.createElementNS(NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, class: 'ic', 'aria-hidden': 'true', focusable: 'false' }))
    svg.setAttribute(k, String(v))
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', d)
  svg.append(path)
  return svg
}
const FOLDER = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'
const IMPORT = 'M12 4v11M7 10l5 5 5-5M5 20h14'
const HISTORY = 'M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5M12 8v4l3 2'
const MORE = 'M5 12h.01M12 12h.01M19 12h.01'
const LINK = 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'
// An icon button that opens an item's sheet, where its less frequent actions live.
const moreButton = (label, onClick, fk) => button([glyph(MORE, 18), h('span', { class: 'sr' }, label)], 'small quiet res-more', onClick, { title: label, 'data-fk': fk })

const badge = (text, tone = 'muted', title) => h('span', { class: 'badge ' + tone, title }, text)
const mono = text => h('span', { class: 'mono' }, text)
// Advanced only: a reviewed copy that was pinned on a connection by hand.
const liveText = () => T('고급 설정에서 검토한 사본을 직접 지정한 연결은 그 사본을 계속 씁니다. 다른 연결은 여기서 바꾼 내용을 자동으로 받습니다.',
  'A connection where an advanced setting pinned a reviewed copy keeps using that copy. Other connections get the changes made here automatically.')

const inUse = (x, libs) => !!x.libraryId && !!libs?.get(x.libraryId)?.inUse
// The one rule of these screens, short: on means every connection uses it, with the usual run approval.
function syncNote(kind) {
  return h('div', { class: 'res-live res-sync', role: 'note', 'data-fk': kind + '-sync' }, icon('key', 16),
    h('span', null, kind === 'skills' ?
      T('켜 둔 스킬은 모든 연결에 자동으로 적용됩니다. ChatGPT에서는 목록을 바꾼 뒤 플러그인 설정에서 도구를 새로 고쳐야 작업자가 새 이름을 봅니다.',
        'Skills that are on apply to every connection automatically. In ChatGPT, refresh the tools in the plugin settings after a change, so that agents see the new names.') :
      T('켜 둔 MCP 서버는 모든 연결에 자동으로 적용됩니다. 실행은 각 연결의 승인 설정을 따르고, 서버가 응답할 수 있어야 합니다. ChatGPT에서는 목록을 바꾼 뒤 도구를 새로 고치세요.',
        'MCP servers that are on apply to every connection automatically. Running follows each connection\'s approval setting, and the server must be reachable. In ChatGPT, refresh the tools after a change.')),
    button(T('연결별 예외 →', 'Per-connection exceptions →'), 'small quiet', () => go('access'), {
      'data-fk': 'res-access', title: T('고급: 특정 연결에서만 빼거나 따로 정합니다.', 'Advanced: leave out or set separately on one connection.') }))
}
// The less used, hand-managed paths, folded at the bottom of each list.
function advancedFold(kind, reload) {
  return h('details', { class: 'more fold res-adv', 'data-fk': kind + '-advanced' },
    h('summary', null, T('고급 설정', 'Advanced')),
    h('div', { class: 'fold-body stack' },
      h('ul', { class: 'bullets small' },
        h('li', null, T('켜 둔 항목을 바꾸거나 지우면 모든 연결에 다시 맞춰집니다.', 'Changing or removing an item that is on is synced to every connection again.')),
        h('li', null, T('전체 접근 연결은 켜 둔 도구를 모두 쓸 수 있습니다. 다른 연결은 실행할 때마다 승인 설정(명령·네트워크 포함)을 따릅니다.',
          'A full-access connection can use every tool that is on. Other connections follow their approval setting (commands and network included) each time something runs.')),
        h('li', null, T('특정 연결에서만 빼려면 연결별 설정을 쓰세요. 검토한 사본을 고정하는 일은 수동 권한 연결에서만, ‘연결과 권한 → 고급 → 카탈로그’에서 합니다.',
          'To leave something out on one connection, use the per-connection settings. Pinning a reviewed copy is only for connections with manual grants, under “Connections and access → Advanced → Catalogs”.'))),
      h('div', { class: 'actions' },
        button(T('연결별 설정 →', 'Per-connection settings →'), 'small', () => go('access'), { 'data-fk': kind + '-adv-access' }),
        button([glyph(HISTORY), T('검토한 사본…', 'Reviewed copies…')], 'small quiet', () => history(reload), { 'data-fk': kind + '-history' }))))
}

// Advanced: whether a reviewed copy of this item is pinned on a connection. Shown only in the item's sheet.
function sharing(x, libs) {
  if (!x.libraryId) return h('span', { class: 'muted' }, T('없음', 'None'))
  if (!libs) return badge(T('확인 못 함', 'Unknown'), 'muted', T('보관함을 읽지 못했습니다.', 'The library could not be read.'))
  const lib = libs.get(x.libraryId)
  if (!lib) return h('span', { class: 'muted' }, T('없음 (삭제됨)', 'None (deleted)'))
  return lib.inUse ? badge(T('연결에 고정됨', 'Pinned on a connection'), 'ok',
    T('이 항목이 들어 있는 검토한 사본을 어떤 연결이 직접 쓰고 있습니다.', 'A connection uses a reviewed copy that holds this item directly.')) :
    h('span', { class: 'muted' }, T('있음 · 고정 안 함', 'Saved · not pinned'))
}
// Advanced, in an item's sheet: the reviewed copy that can be pinned on one connection by hand.
// review: opens that review, or null when the item cannot be reviewed now.
function copyFold(x, libs, review, fk) {
  return h('details', { class: 'more fold res-adv', open: inUse(x, libs) },
    h('summary', null, T('고급 · 연결에 고정할 검토 사본', 'Advanced · reviewed copy to pin on a connection')),
    h('div', { class: 'fold-body stack' },
      h('p', { class: 'small' }, T('보통은 필요 없습니다. 특정 연결에 지금 내용을 그대로 고정하려 할 때만 검토해 사본을 만듭니다.',
        'Usually not needed. Review into a copy only to pin exactly what is here now on one connection.')),
      facts([[T('검토한 사본', 'Reviewed copy'), sharing(x, libs)]]),
      inUse(x, libs) ? noteBox(liveText(), 'info') : null,
      h('div', { class: 'actions' }, gate(button(T('검토해 사본 만들기…', 'Review into a copy…'), 'small', review ?? (() => {}), { 'data-fk': fk }),
        review ? null : T('먼저 고쳐야 합니다.', 'Fix it first.')))))
}
const changedBadge = () => badge(T('바뀜', 'Changed'), 'warn', T('가져온 뒤 이 PC에서 내용이 바뀌었습니다.', 'The copy on this PC changed after it was imported.'))

function panelHead(title, actions) {
  return h('div', { class: 'panel-head' }, h('h1', null, title), h('div', { class: 'actions' }, actions))
}
function searchBox(fk, onInput) {
  const input = h('input', { type: 'search', maxlength: '80', autocomplete: 'off', spellcheck: 'false', class: 'res-search', 'data-fk': fk })
  input.addEventListener('input', onInput)
  return input
}
function seg(label, options, current, choose, fk) {
  return h('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([key, text, n]) =>
    h('button', { type: 'button', 'aria-pressed': String(current === key), 'data-fk': fk + ':' + key, on: { click: () => choose(key) } },
      text, n === undefined ? null : h('span', { class: 'count' }, num(n)))))
}
function failed(title, error) {
  return h('div', { class: 'empty' }, h('h2', null, title), h('p', null, errorText(error, T('잠시 뒤 다시 시도하세요. 데이터 폴더가 아직 준비되지 않았다면 ‘개요’ 화면을 확인하세요.',
    'Try again in a moment. If the data folder is not set up yet, check the Overview screen.'))))
}
const techFold = pairs => h('details', { class: 'more fold' }, h('summary', null, T('기술 정보', 'Technical details')),
  h('div', { class: 'fold-body' }, facts(pairs)))

// The shell shows these counts by the tabs. 'counts' tells it they changed; it reads them with counts().
const announced = { skills: '', mcp: '' }
function announce(kind, value) {
  const key = value ? value.total + ':' + value.attention : ''
  if (announced[kind] === key) return
  announced[kind] = key
  bus.dispatchEvent(new Event('counts'))
}

// The wizard is modal; the list is read again whatever it did.
async function wizard(options, reload) {
  try { await openWizard(null, options) } catch (error) { setNote(errorText(error), 'error') }
  finally { await reload() }
}
async function history(reload) {
  try { await openLibrary(null) } finally { await reload() }
}

// =====================================================================================
// Skills
// =====================================================================================

const SK = { data: null, libs: null, failure: null, signature: '', acting: false, filter: 'all', selected: new Set(), toggling: new Set() }
const skillSearch = searchBox('skills-search', () => drawSkillList())
const skillList = h('div', { class: 'res-list' })

function parseSkills(v) {
  if (typeof v.root !== 'string' || !Array.isArray(v.items)) throw protocol()
  const items = v.items.filter(x => x && typeof x.name === 'string' && x.name && typeof x.revision === 'string' && x.revision)
    .map(x => ({ name: x.name, description: str(x.description).trim(), revision: x.revision, origin: str(x.origin), libraryId: str(x.libraryId),
      changed: x.changed === true, valid: x.valid === true, enabled: x.enabled !== false }))
    .sort(byName)
  return { root: v.root, items }
}

async function loadSkills({ poll = false } = {}) {
  if (poll && SK.acting) return
  const [list, libs] = await Promise.allSettled([ask('skills', 'list', {}), readLibrary()])
  let data
  try {
    if (list.status === 'rejected') throw list.reason
    data = parseSkills(list.value)
  } catch (error) {
    if (quietBusy(error, poll)) return
    SK.failure = error
    SK.signature = ''
    drawSkills()
    throw error
  }
  // A library that cannot be read only hides the sharing state; a poll keeps the last one read.
  const lib = libs.status === 'fulfilled' ? libs.value : poll ? SK.libs : null
  const signature = JSON.stringify([list.value, lib ? [...lib] : null])
  const changed = signature !== SK.signature || SK.failure !== null
  Object.assign(SK, { data, libs: lib, failure: null, signature })
  for (const name of SK.selected) if (!data.items.some(x => x.name === name)) SK.selected.delete(name)
  announce('skills', skillCounts())
  if (changed || !poll) document.activeElement === skillSearch ? drawSkillList() : drawSkills()
  return ''
}
const reloadSkills = () => loadSkills().catch(error => { setNote(errorText(error), 'error') })

// A valid skill counts as on unless it was turned off; a broken one cannot be used either way.
const skillOn = x => x.valid && x.enabled
const SKILL_FILTERS = {
  all: () => true,
  on: x => skillOn(x),
  off: x => x.valid && !x.enabled,
  attention: x => !x.valid,
}
function skillShown() {
  const test = SKILL_FILTERS[SK.filter] ?? SKILL_FILTERS.all
  return SK.data.items.filter(x => test(x) && matches(skillSearch.value, x.name, x.description, x.origin))
}
const selectedSkills = () => SK.data ? SK.data.items.filter(x => SK.selected.has(x.name)) : []

function drawSkills() {
  skillSearch.placeholder = T('이름, 설명 또는 원본 검색', 'Search names, descriptions or origins')
  skillSearch.setAttribute('aria-label', T('스킬 검색', 'Search skills'))
  const d = SK.data
  render($('panel-skills'),
    panelHead(T('스킬', 'Skills'), [
      button([icon('plus', 16), T('스킬 추가…', 'Add skills…')], 'primary', () => wizard({ skills: true, importing: false }, reloadSkills), { 'data-fk': 'skills-add' }),
      button([glyph(IMPORT), T('가져오기…', 'Import…')], '', () => wizard({ skills: true, importing: true }, reloadSkills), { 'data-fk': 'skills-import' }),
    ]),
    SK.failure && !d ? failed(T('스킬 목록을 읽지 못했습니다', 'The skills could not be read'), SK.failure) :
      !d ? h('p', { class: 'muted' }, T('불러오는 중…', 'Loading…')) :
      h('div', { class: 'stack' },
        SK.failure ? noteBox(errorText(SK.failure, T('최신 목록을 읽지 못해 마지막으로 읽은 목록을 표시합니다.', 'The latest list could not be read; the last one read is shown.')), 'danger') : null,
        syncNote('skills'),
        d.items.length ? skillCard(d) : skillEmpty(),
        advancedFold('skills', reloadSkills)))
  if (d && d.items.length) drawSkillList()
}

function skillEmpty() {
  return h('div', { class: 'empty' }, h('h2', null, T('아직 스킬이 없습니다', 'No skills yet')),
    h('p', null, T('추가하거나 가져온 스킬은 바로 켜져 모든 연결에 적용됩니다. 스킬 폴더에 직접 만든 폴더도 여기에 나타납니다.',
      'Skills you add or import are on right away and apply to every connection. Folders you create in the skills folder show up here too.')),
    h('div', { class: 'actions' },
      button([glyph(FOLDER), T('스킬 폴더 열기', 'Open skills folder')], 'small quiet', () => openFolder(), { 'data-fk': 'skills-first-root' })))
}

function skillCard(d) {
  const n = key => d.items.filter(SKILL_FILTERS[key]).length
  return h('section', { class: 'card res-card', 'aria-labelledby': 'skills-h' },
    h('h2', { id: 'skills-h', class: 'res-head' }, h('span', { class: 'res-title' }, T('설치한 스킬', 'Installed skills'),
      h('span', { class: 'count' }, T(`${num(n('on'))}/${num(d.items.length)}개 켜짐`, `${num(n('on'))} of ${num(d.items.length)} on`))),
      h('span', { class: 'grow' }), button([glyph(FOLDER), T('스킬 폴더 열기', 'Open skills folder')], 'small quiet', () => openFolder(), { 'data-fk': 'skills-root' })),
    h('div', { class: 'res-toolbar' }, skillSearch,
      seg(T('스킬 거르기', 'Filter skills'), [['all', T('전체', 'All'), d.items.length], ['on', T('켜짐', 'On'), n('on')], ['off', T('꺼짐', 'Off'), n('off')],
        ['attention', T('확인 필요', 'Needs a fix'), n('attention')]],
      SK.filter, key => { SK.filter = key; drawSkills() }, 'skills-filter')),
    skillList,
    techFold([[T('스킬 폴더', 'Skills folder'), mono(d.root)]]))
}

function drawSkillList() {
  if (!SK.data) return
  const shown = skillShown()
  render(skillList, skillBulk(shown), skillTable(shown))
}

function skillBulk(shown) {
  const picked = selectedSkills()
  if (!picked.length) return null
  const hidden = picked.filter(x => !shown.includes(x)).length
  const canOn = picked.filter(x => x.valid && !x.enabled), canOff = picked.filter(x => x.valid && x.enabled)
  return h('div', { class: 'res-bulk', role: 'group', 'aria-label': T('선택한 스킬', 'Selected skills') },
    h('span', { class: 'res-bulk-count' }, h('strong', null, T(`${num(picked.length)}개 선택`, `${num(picked.length)} selected`)),
      hidden ? h('span', { class: 'small' }, T(` · ${num(hidden)}개는 검색에 가려짐`, ` · ${num(hidden)} hidden by the filter`)) : null),
    gate(button(T('켜기', 'Turn on'), 'small primary', () => toggleSkills(canOn, true), { 'data-fk': 'skills-bulk-on' }),
      canOn.length ? null : T('끈 스킬이 선택되지 않았습니다.', 'No skill that is off is selected.')),
    gate(button(T('끄기', 'Turn off'), 'small', () => toggleSkills(canOff, false), { 'data-fk': 'skills-bulk-off' }),
      canOff.length ? null : T('켠 스킬이 선택되지 않았습니다.', 'No skill that is on is selected.')),
    button([icon('trash', 16), T('제거…', 'Remove…')], 'small danger', () => removeSkills(picked), { 'data-fk': 'skills-bulk-remove' }),
    button(T('선택 해제', 'Clear selection'), 'small quiet', () => { SK.selected.clear(); drawSkillList() }, { 'data-fk': 'skills-bulk-clear' }))
}

// On or off for every connection. A broken skill shows why it cannot be turned on.
function skillSwitch(x) {
  const pending = SK.toggling.has(x.name)
  const input = h('input', { type: 'checkbox', role: 'switch', checked: skillOn(x), disabled: pending || SK.acting || !x.valid,
    'aria-label': T(`${x.name} 사용`, `Use ${x.name}`), 'data-fk': 'skill-on:' + x.name, on: { change: event => toggleSkills([x], event.target.checked) } })
  return h('label', { class: 'switch res-mini', title: x.valid ? T('켜면 모든 연결에 자동으로 적용됩니다.', 'When on, it applies to every connection automatically.') :
    T('SKILL.md를 고친 뒤 켤 수 있습니다.', 'Fix SKILL.md before turning it on.') },
    input, h('span', { class: 'res-mini-text' }, pending ? T('바꾸는 중…', 'Saving…') : !x.valid ? T('사용 불가', 'Unusable') : x.enabled ? T('켜짐', 'On') : T('꺼짐', 'Off')))
}

function skillTable(shown) {
  if (!shown.length) return h('p', { class: 'table-empty' }, T('조건에 맞는 스킬이 없습니다.', 'No skills match.'))
  const on = shown.filter(x => SK.selected.has(x.name)).length
  const all = h('input', { type: 'checkbox', checked: on === shown.length, indeterminate: on > 0 && on < shown.length,
    'aria-label': T('보이는 스킬 모두 선택', 'Select all shown skills'), 'data-fk': 'skills-all',
    on: { change: event => { for (const x of shown) event.target.checked ? SK.selected.add(x.name) : SK.selected.delete(x.name); drawSkillList() } } })
  const head = [T('선택', 'Select'), T('스킬', 'Skill'), T('원본', 'Source'), T('사용', 'Use'), T('작업', 'Actions')]
  // Columns follow the list's own width (resources.css): a fixed table when there is room, one compact card per row when not.
  // The state badges sit by the name; the source stays on one line and the full origin is in the skill's sheet.
  return h('div', { class: 'table-wrap res-wrap' }, h('table', { class: 'res-table res-skills' },
    h('thead', null, h('tr', null,
      h('th', { class: 'res-check', scope: 'col' }, h('label', { class: 'res-all' }, all,
        h('span', { class: 'res-all-text', 'aria-hidden': 'true' }, T('모두 선택', 'Select all')))),
      h('th', { class: 'res-main', scope: 'col' }, head[1]),
      h('th', { class: 'res-origin', scope: 'col' }, head[2]),
      h('th', { class: 'res-use', scope: 'col' }, head[3]),
      h('th', { class: 'res-act', scope: 'col' }, h('span', { class: 'sr' }, head[4])))),
    h('tbody', null, shown.map(x => {
      const picked = SK.selected.has(x.name)
      return h('tr', { 'aria-selected': String(picked) },
        h('td', { class: 'res-check', 'data-label': head[0] }, h('input', { type: 'checkbox', checked: picked, 'aria-label': T(`${x.name} 선택`, `Select ${x.name}`),
          'data-fk': 'skill-pick:' + x.name, on: { change: event => { event.target.checked ? SK.selected.add(x.name) : SK.selected.delete(x.name); drawSkillList() } } })),
        h('td', { 'data-label': head[1], class: 'res-main' }, h('div', { class: 'res-cell' },
          h('div', { class: 'res-line' },
            h('button', { type: 'button', class: 'link res-name', title: x.name, 'data-fk': 'skill-open:' + x.name, on: { click: () => openSkill(x) } }, x.name),
            !x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger', T('SKILL.md가 없거나 읽을 수 없습니다.', 'SKILL.md is missing or cannot be read.')) : null,
            x.changed ? changedBadge() : null),
          x.description ? h('span', { class: 'res-desc', title: x.description }, x.description) : h('span', { class: 'res-desc muted' }, T('설명 없음', 'No description')))),
        h('td', { 'data-label': head[2], class: 'res-origin' }, originCell(x)),
        h('td', { 'data-label': head[3], class: 'res-use' }, skillSwitch(x)),
        h('td', { 'data-label': head[4], class: 'res-act' }, h('div', { class: 'row-actions res-actions' },
          button([glyph(FOLDER), h('span', { class: 'sr' }, T('폴더 열기', 'Open folder'))], 'small quiet', () => openFolder(x.name),
            { title: T('파일 탐색기에서 열기', 'Open in File Explorer'), 'data-fk': 'skill-folder:' + x.name }),
          moreButton(T(`${x.name} 자세히`, `${x.name} details`), () => openSkill(x), 'skill-more:' + x.name))))
    }))))
}

// Where the copy came from, kept short: a URL's host and last part, or a path's last two folders.
function shortOrigin(origin) {
  try {
    const u = new URL(origin)
    if (/^https?:$/.test(u.protocol)) return u.host + (u.pathname.length > 1 ? ' · ' + u.pathname.split('/').filter(Boolean).at(-1) : '')
  } catch { /* a path */ }
  return origin.split(/[\\/]/).filter(Boolean).slice(-2).join('\\') || origin
}
const madeHere = () => h('span', { class: 'muted', title: T('원본 없이 이 PC에서 만든 폴더입니다.', 'A folder made on this PC, with no origin.') }, T('이 PC에서 만듦', 'Made on this PC'))
const isWeb = origin => { try { return /^https?:$/.test(new URL(origin).protocol) } catch { return false } }
// The row: one line, a folder or link mark and the short form; the whole origin shows on hover and in the sheet.
function originCell(x) {
  if (!x.origin) return h('span', { class: 'res-origin-text' }, madeHere())
  return h('span', { class: 'res-origin-text', title: x.origin }, glyph(isWeb(x.origin) ? LINK : FOLDER, 14),
    h('span', { class: 'sr' }, T('원본: ', 'Source: ')), h('span', { class: 'res-clip mono' }, shortOrigin(x.origin)))
}
// The sheet: the whole origin, wrapped at path separators where it can be.
const originFull = x => x.origin ? h('span', { class: 'mono url' }, x.origin) : madeHere()

// ---------- skill actions ----------

async function runPanel(state, text, action) {
  state.acting = true
  busy(true)
  if (text) setNote(text)
  try { return await action() } finally {
    state.acting = false
    busy(false)
  }
}

async function openFolder(name) {
  try {
    await runPanel(SK, null, () => ask('local', 'open', name ? { target: 'skills', name } : { target: 'skills' }))
    setNote(T('파일 탐색기에서 열었습니다. 보이지 않으면 작업 표시줄을 확인하세요.', 'Opened in File Explorer. If you cannot see it, check the taskbar.'))
  } catch (error) {
    setNote(errorText(error, T('폴더를 열지 못했습니다.', 'The folder could not be opened.')), 'error')
    if (isStale(error) || (error instanceof OperatorError && error.code === 'missing')) reloadSkills()
  }
}

function shareSkills(list) {
  if (!SK.data || !list.length) return
  return wizard({ skills: true, local: { root: SK.data.root, names: list.map(x => x.name) } }, reloadSkills)
}

// On or off for every connection, one at a time. A failed reply may follow a change that went through, so nothing is retried.
async function toggleSkills(list, enabled) {
  list = list.filter(x => x.valid && x.enabled !== enabled && !SK.toggling.has(x.name))
  if (!list.length || SK.acting) return drawSkillList()
  for (const x of list) SK.toggling.add(x.name)
  drawSkillList()
  const done = [], refusedNames = [], unknown = []
  let reason = null
  await runPanel(SK, list.length > 1 ? T('바꾸는 중…', 'Saving…') : null, async () => {
    for (const x of list) {
      try { await ask('skills', 'toggle', { name: x.name, revision: x.revision, enabled }); done.push(x.name) }
      catch (error) {
        if (refused(error)) { refusedNames.push(x.name); reason ??= error } else unknown.push(x.name)
        if (error instanceof ApiError && error.kind === 'auth') break
      }
    }
  }).finally(() => { for (const x of list) SK.toggling.delete(x.name) })
  await reloadSkills()
  const parts = []
  if (done.length) parts.push(enabled ?
    T(`✓ ${done.join(', ')}을(를) 켰습니다. 모든 연결에 자동으로 적용됩니다.`, `✓ Turned on ${done.join(', ')}. It applies to every connection automatically.`) :
    T(`✓ ${done.join(', ')}을(를) 껐습니다. 모든 연결에서 빠집니다.`, `✓ Turned off ${done.join(', ')}. It is left out on every connection.`))
  if (refusedNames.length) parts.push(`${refusedNames.join(', ')}: ${errorText(reason)}`)
  if (unknown.length) parts.push(T(`${unknown.join(', ')}: 결과를 확인하지 못했습니다. 바뀌었을 수도 있으니 목록을 확인하세요.`,
    `${unknown.join(', ')}: the result could not be confirmed. It may have changed; check the list.`))
  setNote(parts.join('  '), refusedNames.length || unknown.length ? 'error' : 'ok')
}

async function removeSkills(list) {
  if (!list.length || SK.acting) return
  const names = list.map(x => x.name)
  const ok = await confirmBox({ title: list.length === 1 ? T('스킬 제거', 'Remove skill') : T(`스킬 ${num(list.length)}개 제거`, `Remove ${num(list.length)} skills`),
    verb: T('제거', 'Remove'), danger: true, body: [
      h('ul', { class: 'list-plain res-names' }, names.map(n => h('li', { class: 'mono' }, n))),
      T('이 PC의 스킬 폴더에서 위 폴더를 지우고 모든 연결에서 뺍니다. 여기서는 되돌릴 수 없습니다. 원본은 그대로입니다.',
        'Deletes these folders from the skills folder on this PC and takes them off every connection. This cannot be undone here. Their origins stay.'),
      list.some(x => inUse(x, SK.libs)) ? liveText() : null].filter(Boolean) })
  if (!ok) return setNote(T('제거를 취소했습니다. 아무것도 바뀌지 않았습니다.', 'Removal cancelled. Nothing was changed.'))
  const done = [], refusedNames = [], unknown = []
  let reason = null
  await runPanel(SK, T('제거하는 중…', 'Removing…'), async () => {
    // One at a time, never retried: a failed reply may follow a removal that went through.
    for (const x of list) {
      try { await ask('skills', 'remove', { name: x.name, revision: x.revision }); done.push(x.name) }
      catch (error) {
        if (refused(error)) { refusedNames.push(x.name); reason ??= error } else unknown.push(x.name)
        if (error instanceof ApiError && error.kind === 'auth') break
      }
    }
  })
  for (const name of done) SK.selected.delete(name)
  await reloadSkills()
  const parts = []
  if (done.length) parts.push(T(`✓ ${num(done.length)}개를 제거했습니다.`, `✓ Removed ${num(done.length)}.`))
  if (refusedNames.length) parts.push(T(`${refusedNames.join(', ')}: ${errorText(reason)}`, `${refusedNames.join(', ')}: ${errorText(reason)}`))
  if (unknown.length) parts.push(T(`${unknown.join(', ')}: 결과를 확인하지 못했습니다. 제거됐을 수도 있으니 목록을 확인하세요.`,
    `${unknown.join(', ')}: the result could not be confirmed. It may have been removed; check the list.`))
  setNote(parts.join('  '), refusedNames.length || unknown.length ? 'error' : 'ok')
}

// added: files only this copy has; removed: files only the other side has.
function diffList(cmp) {
  const other = cmp.against === 'origin' ? T('원본', 'the origin') : T('검토 사본', 'the reviewed copy')
  const group = (cls, label, list) => list.length ? h('div', { class: 'res-diff-group' },
    h('h4', null, label, h('span', { class: 'count' }, ' ' + num(list.length))),
    h('ul', { class: 'res-diff ' + cls }, list.slice(0, 40).map(p => h('li', { class: 'mono' }, p)),
      list.length > 40 ? h('li', { class: 'muted' }, T(`외 ${num(list.length - 40)}개`, `and ${num(list.length - 40)} more`)) : null)) : null
  return h('div', { class: 'res-diffs' },
    group('added', T('이 사본에만 있음', 'Only in this copy'), cmp.added),
    group('changed', T('내용이 다름', 'Different'), cmp.changed),
    group('removed', T(`${other}에만 있음`, `Only in ${other}`), cmp.removed))
}

function openSkill(x) {
  const s = sheet({ title: x.name, target: T('이 PC의 스킬', 'Skill on this PC'), wide: true })
  let cmp = null
  s.onRefresh = () => show()

  async function compare() {
    const r = await attempt(s, T('원본과 비교하는 중…', 'Comparing with the origin…'), () => ask('skills', 'compare', { name: x.name, revision: x.revision }))
    if (r.error) {
      if (isStale(r.error)) reloadSkills()
      return
    }
    const v = r.value
    if (typeof v.same !== 'boolean' || (v.against !== 'origin' && v.against !== 'installed')) return s.say(errorText(protocol()), 'error')
    cmp = { same: v.same, against: v.against, added: strings(v.added), changed: strings(v.changed), removed: strings(v.removed) }
    show(cmp.same ? sameText() : T('비교만 했습니다. 아무것도 바뀌지 않았습니다.', 'Compared only. Nothing was changed.'), cmp.same ? 'ok' : '')
  }
  const sameText = () => cmp.against === 'origin' ? T('원본과 같습니다.', 'Same as the origin.') : T('검토 사본과 같습니다.', 'Same as the reviewed copy.')
  // Only a comparison with the origin can lead to an update; a legacy copy without one compares with its reviewed snapshot.
  const canUpdate = () => cmp && !cmp.same && cmp.against === 'origin' && !!x.origin
  function compareSection() {
    const title = x.origin ? T('원본과 비교', 'Compare with origin') : T('검토 사본과 비교', 'Compare with the reviewed copy')
    return h('section', { class: 'sheet-section' }, h('h3', null, title),
      !cmp ? h('div', { class: 'stack' }, h('p', { class: 'small' }, T('두 곳을 읽어 다른 파일만 보여 줍니다. 아무것도 바꾸거나 실행하지 않습니다.',
        'Reads both sides and lists the files that differ. Nothing is changed or run.')),
        h('div', { class: 'actions' }, button(T('비교', 'Compare'), '', compare, { 'data-fk': 'skill-compare' }))) :
      cmp.same ? noteBox(sameText(), 'ok') :
      h('div', { class: 'stack' }, diffList(cmp),
        canUpdate() && (x.changed || cmp.added.length) ? noteBox(T('이 PC에서 고친 내용은 원본 버전으로 바뀝니다. 업데이트 전에 검토 화면에서 다시 확인합니다.',
          'Edits made on this PC are replaced by the origin version. The update is reviewed before anything changes.'), 'warn') : null,
        cmp.against === 'installed' ? h('p', { class: 'small' }, T('원본이 기록되지 않아 마지막으로 검토한 사본과 비교했습니다. 이 PC의 내용은 켜져 있으면 모든 연결에 자동으로 적용됩니다.',
          'There is no recorded origin, so it was compared with the last reviewed copy. What is on this PC applies to every connection automatically while it is on.')) : null,
        h('div', { class: 'actions' }, canUpdate() ? button(T('원본으로 업데이트…', 'Update from origin…'), 'primary', () => {
          s.close()
          wizard({ skills: true, local: { root: x.origin, names: [x.name], replace: { [x.name]: x.revision } } }, reloadSkills)
        }, { 'data-fk': 'skill-update' }) : null, button(T('다시 비교', 'Compare again'), 'quiet', compare, { 'data-fk': 'skill-compare' }))))
  }
  function show(message, kind) {
    const state = [!x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger') : null, x.changed ? changedBadge() : null].filter(Boolean)
    const use = gate(button(skillOn(x) ? T('끄기', 'Turn off') : T('켜기', 'Turn on'), skillOn(x) || canUpdate() ? '' : 'primary',
      () => { s.close(); toggleSkills([x], !x.enabled) }, { 'data-fk': 'skill-toggle' }),
      x.valid ? null : T('SKILL.md를 고친 뒤 켤 수 있습니다.', 'Fix SKILL.md before turning it on.'))
    s.show([
      x.description ? h('p', { class: 'sub' }, x.description) : null,
      facts([
        [T('사용', 'Use'), !x.valid ? T('사용 불가', 'Unusable') : x.enabled ? T('켜짐 · 모든 연결에 적용', 'On · applies to every connection') : T('꺼짐 · 어떤 연결에도 적용 안 됨', 'Off · applies to no connection')],
        [T('원본', 'Source'), originFull(x)],
        [T('상태', 'State'), state.length ? h('span', { class: 'res-badges' }, state) : T('바뀐 것 없음', 'Unchanged')],
      ]),
      !x.valid ? noteBox(T('SKILL.md가 없거나 읽을 수 없습니다. 폴더에서 고친 뒤 새로고침하세요. 고칠 때까지 어떤 연결에서도 쓸 수 없습니다.',
        'SKILL.md is missing or cannot be read. Fix it in the folder, then refresh. No connection can use it until then.'), 'warn') : null,
      x.origin || x.libraryId ? compareSection() : h('p', { class: 'small muted' }, T('원본 없이 이 PC에서 만든 폴더입니다.', 'A folder made on this PC, with no origin.')),
      copyFold(x, SK.libs, x.valid ? () => { s.close(); shareSkills([x]) } : null, 'skill-share'),
      techFold([[T('폴더', 'Folder'), mono(SK.data.root.replace(/[\\/]+$/, '') + '\\' + x.name)],
        [T('수정 번호', 'Revision'), mono(x.revision)], [T('보관함 사본', 'Library copy'), x.libraryId ? mono(x.libraryId) : null]]),
    ], [closeButton(s), spacer(),
      button([icon('trash', 16), T('제거…', 'Remove…')], 'small danger', () => { s.close(); removeSkills([x]) }, { 'data-fk': 'skill-remove' }),
      button([glyph(FOLDER), T('폴더 열기', 'Open folder')], '', () => openFolder(x.name), { 'data-fk': 'skill-folder' }),
      use])
    s.say(message ?? '', kind)
  }
  show()
  return s.closed
}

// total: skills listed; attention: skills that need a fix (SKILL.md missing or unreadable). null before the first read.
const skillCounts = () => SK.data ? { total: SK.data.items.length, attention: SK.data.items.filter(SKILL_FILTERS.attention).length } : null

export const skills = {
  load: loadSkills,
  draw: drawSkills,
  isBusy: () => SK.acting || SK.toggling.size > 0,
  counts: skillCounts,
}

// =====================================================================================
// MCP servers
// =====================================================================================

// tests: the last test of each server while this page is open (nothing is stored): { at, ok, count, tools, revision }.
// logins: the sign-in state last confirmed in the OAuth sheet, by server name.
const MC = { data: null, libs: null, failure: null, signature: '', acting: false, filter: 'all', toggling: new Set(), tests: new Map(), logins: new Map() }
const mcpSearch = searchBox('mcp-search', () => drawMcpList())
const mcpList = h('div', { class: 'res-list' })

const homeFact = x => [homeLabel(), x.local ? homeName(x.ownHome) : null]

function parseMcp(v) {
  if (typeof v.file !== 'string' || !Array.isArray(v.items)) throw protocol()
  const items = v.items.filter(x => x && typeof x.name === 'string' && x.name && typeof x.revision === 'string' && x.revision)
    .map(x => ({ name: x.name, revision: x.revision, enabled: x.enabled === true, transport: x.transport === 'http' ? 'http' : x.transport === 'stdio' ? 'stdio' : str(x.transport),
      target: str(x.target), tools: strings(x.tools), libraryId: str(x.libraryId), changed: x.changed === true, valid: x.valid === true, oauth: str(x.oauth),
      ownHome: x.isolatedHome === false, local: typeof x.isolatedHome === 'boolean' }))
    .sort(byName)
  return { file: v.file, items }
}

async function loadMcp({ poll = false } = {}) {
  if (poll && MC.acting) return
  const [list, libs] = await Promise.allSettled([ask('mcp', 'list', {}), readLibrary()])
  let data
  try {
    if (list.status === 'rejected') throw list.reason
    data = parseMcp(list.value)
  } catch (error) {
    if (quietBusy(error, poll)) return
    MC.failure = error
    MC.signature = ''
    drawMcp()
    throw error
  }
  const lib = libs.status === 'fulfilled' ? libs.value : poll ? MC.libs : null
  const signature = JSON.stringify([list.value, lib ? [...lib] : null])
  const changed = signature !== MC.signature || MC.failure !== null
  Object.assign(MC, { data, libs: lib, failure: null, signature })
  announce('mcp', mcpCounts())
  if (changed || !poll) document.activeElement === mcpSearch ? drawMcpList() : drawMcp()
  return ''
}
const reloadMcp = () => loadMcp().catch(error => { setNote(errorText(error), 'error') })

const lastTest = x => MC.tests.get(x.name) ?? null
const MCP_FILTERS = {
  all: () => true,
  on: x => x.enabled,
  off: x => !x.enabled,
  attention: x => !x.valid || lastTest(x)?.ok === false,
}
function mcpShown() {
  const test = MCP_FILTERS[MC.filter] ?? MCP_FILTERS.all
  return MC.data.items.filter(x => test(x) && matches(mcpSearch.value, x.name, x.target, ...x.tools))
}

// The target without its details: a URL's host, or the program, and for a launcher like npx the package it runs.
const LAUNCHERS = new Set(['node', 'python', 'python3', 'py', 'uv', 'uvx', 'npx', 'npm', 'pnpm', 'bun', 'bunx', 'deno', 'java', 'dotnet', 'cmd', 'powershell', 'pwsh', 'docker', 'podman'])
function shortTarget(x) {
  if (x.transport === 'http') { try { return new URL(x.target).host } catch { return x.target } }
  const parts = tokens(x.target.split('\n')[0])
  if (!parts.length) return x.target
  const program = parts[0].split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '')
  const next = LAUNCHERS.has(program.toLowerCase()) ? parts.slice(1).find(p => !p.startsWith('-')) : null
  return next ? `${program} · ${next.split(/[\\/]/).pop()}` : program
}
const kindText = x => x.transport === 'http' || x.transport === 'stdio' ? transportText(x.transport) : x.transport || '—'
const toolsText = n => T(`도구 ${num(n)}개`, count(n, 'tool', 'tools'))

function testText(x) {
  const t = lastTest(x)
  if (!t) return h('span', { class: 'muted' }, T('시험 안 함', 'Not tested'))
  const old = t.revision !== x.revision ? h('span', { class: 'sub' }, T('설정을 바꾸기 전 결과', 'Before the last settings change')) : null
  return h('span', { class: 'res-test' }, t.ok ? badge(T(`✓ 성공 · ${num(t.count)}개`, `✓ OK · ${num(t.count)}`), 'ok') : badge(T('✕ 실패', '✕ Failed'), 'danger', t.error),
    h('span', { class: 'sub' }, clock(t.at)), old)
}
function loginText(x) {
  if (x.transport !== 'http') return h('span', { class: 'muted' }, '—')
  const saved = MC.logins.get(x.name)
  if (!x.oauth) return h('span', { class: 'muted' }, T('필요 없음', 'None'))
  return saved === true ? badge(T('로그인됨', 'Signed in'), 'ok', 'OAuth · ' + x.oauth) :
    saved === false ? badge(T('로그인 안 됨', 'Not signed in'), 'warn', 'OAuth · ' + x.oauth) :
    h('span', { title: 'OAuth · ' + x.oauth }, T('OAuth · 미확인', 'OAuth · not checked'))
}
// The full state, for the sheet.
function mcpStatus(x) {
  return h('span', { class: 'res-badges' },
    !x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger', T('설정을 읽을 수 없거나 필요한 값이 빠졌습니다.', 'The settings cannot be read or a required value is missing.')) : null,
    x.changed ? changedBadge() : null)
}
// The row: what is known. A server nobody tested here says so.
function mcpRowStatus(x) {
  const t = lastTest(x), saved = MC.logins.get(x.name)
  const parts = [
    !x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger', T('설정을 읽을 수 없거나 필요한 값이 빠졌습니다.', 'The settings cannot be read or a required value is missing.')) : null,
    t ? (t.ok ? badge(T(`✓ 시험 성공`, '✓ Test passed'), 'ok', clock(t.at) + (t.revision !== x.revision ? T(' · 설정을 바꾸기 전', ' · before the last change') : ''))
      : badge(T('✕ 시험 실패', '✕ Test failed'), 'danger', t.error)) : null,
    x.transport === 'http' && x.oauth ? (saved === true ? badge(T('로그인됨', 'Signed in'), 'ok', 'OAuth · ' + x.oauth) :
      saved === false ? badge(T('로그인 필요', 'Sign-in needed'), 'warn', 'OAuth · ' + x.oauth) : badge('OAuth', 'muted', T('로그인 상태 미확인 · ', 'Sign-in not checked · ') + x.oauth)) : null,
    x.changed ? changedBadge() : null,
  ].filter(Boolean)
  return parts.length ? h('span', { class: 'res-badges' }, parts) : h('span', { class: 'muted' }, T('아직 시험 안 함', 'Not tested yet'))
}

function drawMcp() {
  mcpSearch.placeholder = T('이름, 대상 또는 도구 검색', 'Search names, targets or tools')
  mcpSearch.setAttribute('aria-label', T('MCP 서버 검색', 'Search MCP servers'))
  const d = MC.data
  render($('panel-mcp'),
    panelHead(T('MCP 서버', 'MCP servers'), [
      button([icon('plus', 16), T('서버 추가…', 'Add server…')], 'primary', () => wizard({ skills: false, importing: false }, reloadMcp), { 'data-fk': 'mcp-add' }),
      button([glyph(IMPORT), T('가져오기…', 'Import…')], '', () => wizard({ skills: false, importing: true }, reloadMcp), { 'data-fk': 'mcp-import' }),
    ]),
    MC.failure && !d ? failed(T('MCP 서버 목록을 읽지 못했습니다', 'The MCP servers could not be read'), MC.failure) :
      !d ? h('p', { class: 'muted' }, T('불러오는 중…', 'Loading…')) :
      h('div', { class: 'stack' },
        MC.failure ? noteBox(errorText(MC.failure, T('최신 목록을 읽지 못해 마지막으로 읽은 목록을 표시합니다.', 'The latest list could not be read; the last one read is shown.')), 'danger') : null,
        syncNote('mcp'),
        d.items.length ? mcpCard(d) : mcpEmpty(),
        advancedFold('mcp', reloadMcp)))
  if (d && d.items.length) drawMcpList()
}

function mcpEmpty() {
  return h('div', { class: 'empty' }, h('h2', null, T('아직 MCP 서버가 없습니다', 'No MCP servers yet')),
    h('p', null, T('URL이나 실행 명령으로 추가하거나 다른 에이전트 환경에서 가져올 수 있습니다. 추가한 서버는 켜져 모든 연결에 적용됩니다.',
      'Add one by URL or launch command, or import one from another agent environment. A server you add is on and applies to every connection.')))
}

function mcpCard(d) {
  const n = key => d.items.filter(MCP_FILTERS[key]).length
  return h('section', { class: 'card res-card', 'aria-labelledby': 'mcp-h' },
    h('h2', { id: 'mcp-h', class: 'res-head' }, h('span', { class: 'res-title' }, T('MCP 서버', 'MCP servers'), h('span', { class: 'count' }, T(`${num(n('on'))}/${num(d.items.length)}개 켜짐`, `${num(n('on'))} of ${num(d.items.length)} on`)))),
    h('div', { class: 'res-toolbar' }, mcpSearch,
      seg(T('서버 거르기', 'Filter servers'), [['all', T('전체', 'All'), d.items.length], ['on', T('켜짐', 'On'), n('on')], ['off', T('꺼짐', 'Off'), n('off')],
        ['attention', T('확인 필요', 'Needs attention'), n('attention')]], MC.filter, key => { MC.filter = key; drawMcp() }, 'mcp-filter')),
    mcpList,
    techFold([[T('설정 파일', 'Settings file'), mono(d.file)]]))
}

function drawMcpList() {
  if (!MC.data) return
  render(mcpList, mcpTable(mcpShown()))
}

function onSwitch(x) {
  const pending = MC.toggling.has(x.name)
  const input = h('input', { type: 'checkbox', role: 'switch', checked: x.enabled, disabled: pending || MC.acting,
    'aria-label': T(`${x.name} 사용`, `Use ${x.name}`), 'data-fk': 'mcp-on:' + x.name, on: { change: event => toggle(x, event.target.checked) } })
  return h('label', { class: 'switch res-mini', title: T('켜면 모든 연결에 자동으로 적용됩니다. 지금 실행하지는 않습니다.', 'When on, it applies to every connection automatically. Nothing runs now.') },
    input, h('span', { class: 'res-mini-text' }, pending ? T('바꾸는 중…', 'Saving…') : x.enabled ? T('켜짐', 'On') : T('꺼짐', 'Off')))
}

function mcpTable(shown) {
  if (!shown.length) return h('p', { class: 'table-empty' }, T('조건에 맞는 서버가 없습니다.', 'No servers match.'))
  const head = [T('서버', 'Server'), T('도구', 'Tools'), T('상태', 'Status'), T('사용', 'Use'), T('작업', 'Actions')]
  const cls = ['res-main', 'res-count num', 'res-status', 'res-use', 'res-act']
  return h('div', { class: 'table-wrap res-wrap' }, h('table', { class: 'res-table res-mcp' },
    h('thead', null, h('tr', null, head.map((text, i) => h('th', { class: cls[i], scope: 'col' }, i === 4 ? h('span', { class: 'sr' }, text) : text)))),
    h('tbody', null, shown.map(x => h('tr', null,
      h('td', { 'data-label': head[0], class: cls[0] }, h('div', { class: 'res-cell' },
        h('div', { class: 'res-line' },
          h('button', { type: 'button', class: 'link res-name', title: x.name, 'data-fk': 'mcp-open:' + x.name, on: { click: () => openServer(x) } }, x.name)),
        h('span', { class: 'res-desc res-one', title: x.target }, h('span', { class: 'res-kind' }, kindText(x)), ' · ' + shortTarget(x)))),
      h('td', { 'data-label': head[1], class: cls[1] }, x.tools.length ? num(x.tools.length) : h('span', { class: 'muted', title: T('도구를 고르지 않아 서버가 내놓는 도구를 모두 씁니다.', 'No tools were picked, so every tool the server offers is used.') }, T('전체', 'All'))),
      h('td', { 'data-label': head[2], class: cls[2] }, mcpRowStatus(x)),
      h('td', { 'data-label': head[3], class: cls[3] }, onSwitch(x)),
      h('td', { 'data-label': head[4], class: cls[4] }, h('div', { class: 'row-actions res-actions' },
        gate(button(T('시험…', 'Test…'), 'small', () => testFromPanel(x), { 'data-fk': 'mcp-test:' + x.name }),
          x.valid ? null : T('설정을 고친 뒤 시험할 수 있습니다.', 'Fix the settings before testing.')),
        moreButton(T(`${x.name} 관리`, `Manage ${x.name}`), () => openServer(x), 'mcp-more:' + x.name))))))))
}

// ---------- MCP actions ----------

const runRights = () => T('현재 Windows 사용자 권한으로 실행되어 파일 변경과 외부 통신이 가능합니다. 도구 목록만 받고 도구는 호출하지 않습니다. 신뢰하는 서버일 때만 실행하세요.',
  'It runs with your Windows user rights and can change files and talk to outside services. Only the tool list is requested; no tool is called. Run it only if you trust it.')
function testConfirm(x) {
  const local = x.transport !== 'http'
  return { title: local ? T('서버를 실행해 시험할까요?', 'Start the server to test it?') : T('서버에 연결해 시험할까요?', 'Connect to the server to test it?'),
    verb: local ? T('실행하고 도구 목록 받기', 'Start and list tools') : T('연결하고 도구 목록 받기', 'Connect and list tools'), danger: local,
    body: [facts([[T('서버', 'Server'), x.name], [T('방식', 'Type'), kindText(x)], [local ? T('명령', 'Command') : 'URL', mono(x.target || '—')],
      homeFact(x), [T('로그인', 'Sign-in'), x.oauth ? 'OAuth · ' + x.oauth : null]]),
    local ? runRights() : T('이 주소에 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다. 신뢰하는 주소인지 확인하세요.',
      'Connects to this URL and asks only for its tool list. No tool is called. Check that you trust this address.'),
    T('저장된 설정으로 시험합니다.', 'The saved settings are used.')] }
}

// Runs one confirmed test and remembers its result. A refusal (stale, missing) is not a test result.
async function runTest(x) {
  try {
    const v = await ask('mcp', 'test', { name: x.name, revision: x.revision }, !x.oauth)
    if (!Array.isArray(v.tools)) throw protocol()
    const tools = strings(v.tools)
    MC.tests.set(x.name, { at: Date.now(), ok: true, count: tools.length, tools, revision: x.revision })
    return tools
  } catch (error) {
    if (!isStale(error) && !(error instanceof OperatorError && error.code === 'missing') && !(error instanceof ApiError && ['auth', 'rejected'].includes(error.kind)))
      MC.tests.set(x.name, { at: Date.now(), ok: false, count: 0, tools: [], revision: x.revision, error: errorText(error) })
    throw error
  } finally {
    announce('mcp', mcpCounts())
    drawMcpList()
  }
}

async function testFromPanel(x) {
  if (MC.acting) return
  if (!(await confirmBox(testConfirm(x)))) return setNote(T('시험을 취소했습니다. 아무것도 실행하지 않았습니다.', 'Test cancelled. Nothing was run.'))
  try {
    const tools = await runPanel(MC, T(`${x.name} 시험 중…`, `Testing ${x.name}…`), () => runTest(x))
    setNote(T(`✓ ${x.name}: 도구 ${num(tools.length)}개를 받았습니다. 도구는 호출하지 않았습니다.`, `✓ ${x.name}: received ${toolsText(tools.length)}. No tool was called.`), 'ok')
  } catch (error) {
    setNote(errorText(error, T('시험을 끝내지 못했습니다. 설정과 로그인을 확인하세요.', 'The test did not finish. Check the settings and sign-in.')), 'error')
    if (isStale(error)) reloadMcp()
  }
}

async function toggle(x, enabled) {
  if (MC.toggling.has(x.name)) return
  MC.toggling.add(x.name)
  drawMcpList()
  let error = null
  try { await runPanel(MC, null, () => ask('mcp', 'toggle', { name: x.name, revision: x.revision, enabled })) } catch (e) { error = e }
  MC.toggling.delete(x.name)
  await reloadMcp()
  if (!error) return setNote(enabled ? T(`✓ ${x.name}을(를) 켰습니다. 모든 연결에 자동으로 적용되며 지금 실행하지는 않습니다.`, `✓ Turned ${x.name} on. It applies to every connection automatically; nothing runs now.`) :
    T(`✓ ${x.name}을(를) 껐습니다. 모든 연결에서 빠집니다.`, `✓ Turned ${x.name} off. It is left out on every connection.`), 'ok')
  setNote(uncertain(error) ? T('변경 결과를 확인하지 못했습니다. 바뀌었을 수도 있으니 목록을 확인하세요.', 'The change could not be confirmed. It may have gone through; check the list.') :
    errorText(error), 'error')
}

async function login(x) {
  const r = await openOAuth({ url: x.transport === 'http' ? x.target : '', account: x.oauth, locked: !!x.oauth && x.transport === 'http' })
  if (r && x.oauth && r.account === x.oauth && r.url === x.target && typeof r.saved === 'boolean') MC.logins.set(x.name, r.saved)
  if (r?.saved && !x.oauth) setNote(T(`로그인을 저장했습니다. ${x.name}이(가) 쓰게 하려면 ‘편집… → OAuth 계정 별칭’에 ${r.account}을(를) 저장하세요.`,
    `The sign-in is saved. For ${x.name} to use it, save ${r.account} under “Edit… → OAuth account alias”.`))
  drawMcpList()
}

function shareServer(x) {
  return wizard({ skills: false, local: { name: x.name, revision: x.revision, target: x.target, transport: x.transport } }, reloadMcp)
}

async function removeServer(x) {
  if (MC.acting) return
  const ok = await confirmBox({ title: T('MCP 서버 제거', 'Remove MCP server'), verb: T('제거', 'Remove'), danger: true, body: [
    facts([[T('서버', 'Server'), x.name], [T('방식', 'Type'), kindText(x)], [T('대상', 'Target'), shortTarget(x)]]),
    T('이 PC의 설정 파일에서 이 서버 항목만 지우고 모든 연결에서 뺍니다. 프로그램 파일, 서비스 계정과 저장한 로그인은 그대로입니다.',
      'Deletes only this server\'s entry from the settings file on this PC and takes it off every connection. Program files, service accounts and saved sign-ins stay.'),
    inUse(x, MC.libs) ? liveText() : null].filter(Boolean) })
  if (!ok) return setNote(T('제거를 취소했습니다. 아무것도 바뀌지 않았습니다.', 'Removal cancelled. Nothing was changed.'))
  let error = null
  try { await runPanel(MC, T('제거하는 중…', 'Removing…'), () => ask('mcp', 'remove', { name: x.name, revision: x.revision })) } catch (e) { error = e }
  if (!error) MC.tests.delete(x.name)
  await reloadMcp()
  if (!error) return setNote(T(`✓ ${x.name}을(를) 제거했습니다.`, `✓ Removed ${x.name}.`), 'ok')
  setNote(uncertain(error) ? T('제거 결과를 확인하지 못했습니다. 제거됐을 수도 있으니 목록을 확인하세요.', 'The removal could not be confirmed. It may have been removed; check the list.') :
    errorText(error), 'error')
}

function openServer(x) {
  const s = sheet({ title: x.name, target: T('이 PC의 MCP 서버', 'MCP server on this PC'), wide: true })
  s.onRefresh = () => show()
  function show(message, kind) {
    const t = lastTest(x)
    const tools = t && t.ok && t.revision === x.revision ? t.tools : x.tools
    s.show([
      facts([
        [T('방식', 'Type'), kindText(x)],
        [T('대상', 'Target'), h('span', { title: x.target }, shortTarget(x))],
        [T('사용', 'Use'), x.enabled ? T('켜짐 · 모든 연결에 적용', 'On · applies to every connection') : T('꺼짐 · 어떤 연결에도 적용 안 됨', 'Off · applies to no connection')],
        homeFact(x),
        [T('상태', 'Status'), mcpStatus(x)],
        [T('마지막 시험', 'Last test'), testText(x)],
        [T('로그인', 'Sign-in'), loginText(x)],
      ]),
      !x.valid ? noteBox(T('설정을 읽을 수 없거나 필요한 값이 빠졌습니다. ‘편집…’에서 고치세요.', 'The settings cannot be read or a required value is missing. Fix them with “Edit…”.'), 'warn') : null,
      h('section', { class: 'sheet-section' }, h('h3', null, T('도구', 'Tools'), h('span', { class: 'count' }, ' ' + num(tools.length))),
        tools.length ? h('ul', { class: 'chips res-tool-list' }, tools.map(name => h('li', { class: 'badge muted mono' }, name))) :
          h('p', { class: 'small muted' }, T('알려진 도구가 없습니다. 시험하면 목록을 받습니다.', 'No tools known yet. A test gets the list.'))),
      copyFold(x, MC.libs, x.valid ? () => { s.close(); shareServer(x) } : null, 'mcp-share'),
      techFold([[T('대상', 'Target'), mono(x.target || '—')], [T('OAuth 별칭', 'OAuth alias'), x.oauth ? mono(x.oauth) : null],
        [T('수정 번호', 'Revision'), mono(x.revision)], [T('보관함 사본', 'Library copy'), x.libraryId ? mono(x.libraryId) : null],
        [T('설정 파일', 'Settings file'), MC.data ? mono(MC.data.file) : null]]),
    ], [closeButton(s), spacer(),
      button([icon('trash', 16), T('제거…', 'Remove…')], 'small danger', () => { s.close(); removeServer(x) }, { 'data-fk': 'mcp-remove' }),
      x.transport === 'http' ? button([icon('key', 16), T('로그인…', 'Sign in…')], '', () => { s.close(); login(x) }, { 'data-fk': 'mcp-login' }) : null,
      button(T('편집…', 'Edit…'), '', () => { s.close(); openEdit(x) }, { 'data-fk': 'mcp-edit' }),
      gate(button(T('시험…', 'Test…'), 'primary', test, { 'data-fk': 'mcp-test' }), x.valid ? null : T('설정을 고친 뒤 시험할 수 있습니다.', 'Fix the settings before testing.'))])
    s.say(message ?? T('시험은 확인한 뒤에만 실행합니다.', 'A test runs only after you confirm it.'), kind)
  }
  async function test() {
    if (!(await confirmBox(testConfirm(x)))) return s.say(T('시험을 취소했습니다. 아무것도 실행하지 않았습니다.', 'Test cancelled. Nothing was run.'))
    const r = await attempt(s, T('도구 목록을 받는 중…', 'Getting the tool list…'), () => runTest(x))
    if (r.error) {
      if (isStale(r.error)) reloadMcp()
      return show(errorText(r.error), 'error')
    }
    show(T(`✓ 도구 ${num(r.value.length)}개를 받았습니다. 도구는 호출하지 않았습니다.`, `✓ Received ${toolsText(r.value.length)}. No tool was called.`), 'ok')
  }
  show()
  return s.closed
}

// ---------- MCP settings editor ----------

const KEY_LABELS = {
  command: ['실행 파일', 'Program'], args: ['인자', 'Arguments'], cwd: ['작업 폴더', 'Folder'], url: ['URL', 'URL'],
  enabled_tools: ['사용할 도구', 'Tools to use'], enabled: ['사용', 'Use'], env: ['환경 변수', 'Environment'], headers: ['헤더', 'Headers'],
  oauth: ['OAuth 계정 별칭', 'OAuth account alias'], app_sandbox: ['AppSandbox', 'AppSandbox'], fixed_tools: ['고정 도구', 'Fixed tools'],
  isolated_home: ['사용자 폴더', 'User folder'],
}
// What a save changes, by setting. Environment and header values are never shown: they may hold keys.
function changes(before, after) {
  const keys = union(Object.keys(before), Object.keys(after))
  return keys.filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map(k => {
    const label = KEY_LABELS[k] ? T(...KEY_LABELS[k]) : k
    if (k === 'isolated_home') return [label, homeName(after[k] === false)]
    if (!(k in after)) return [label, k === 'enabled_tools' ? T('모든 도구', 'All tools') : T('지움', 'Removed')]
    if (k === 'enabled_tools') return [label, T(`${num(strings(after[k]).length)}개만`, `${num(strings(after[k]).length)} chosen`)]
    if (k === 'args') return [label, Array.isArray(after[k]) ? T(`${num(after[k].length)}개`, count(after[k].length, 'argument', 'arguments')) : T('바뀜', 'Changed')]
    if ((k === 'command' || k === 'cwd' || k === 'url' || k === 'oauth') && typeof after[k] === 'string') return [label, mono(after[k])]
    return [label, T('바뀜', 'Changed')]
  })
}

async function openEdit(x) {
  // kind: 'command' (program, arguments, folder), 'url' (address and an optional OAuth alias) or 'sandbox' (the local AppSandbox).
  let base = null, original = '', kind = x.transport === 'http' ? 'url' : 'command'
  let mode = 'all', chosen = new Set(), known = [], jsonEdited = false, ownHome = false
  const dirty = () => { try { return !!base && JSON.stringify(build()) !== original } catch { return true } }
  const s = sheet({ title: T('서버 설정', 'Server settings'), target: x.name, wide: true, guard: async () => !dirty() || confirmBox({
    title: T('변경을 버릴까요?', 'Discard changes?'), verb: T('버리기', 'Discard'), cancel: T('계속 고치기', 'Keep editing'), danger: true,
    body: T('저장하지 않은 변경이 사라집니다.', 'Unsaved changes will be lost.') }) })
  const text = props => h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', ...props })
  const program = text({ placeholder: 'C:\\Tools\\server.exe', 'data-fk': 'edit-program' })
  const args = h('textarea', { rows: '4', spellcheck: 'false', class: 'mono', 'data-fk': 'edit-args' })
  const cwd = text({ placeholder: 'D:\\mcp\\server', 'data-fk': 'edit-cwd' })
  const url = text({ inputmode: 'url', placeholder: 'https://example.org/mcp', 'data-fk': 'edit-url' })
  const alias = text({ maxlength: '40', placeholder: 'docs', 'data-fk': 'edit-oauth' })
  const json = h('textarea', { rows: '12', spellcheck: 'false', class: 'mono res-json', 'data-fk': 'edit-json' })
  const toolFilter = text({ type: 'search', maxlength: '80', 'data-fk': 'edit-tool-filter' })
  const fields = h('fieldset', { class: 'stack' })
  const homeBox = h('div', { class: 'stack' })
  const toolsBox = h('div', { class: 'stack' })
  const chipsBox = h('div', { class: 'res-tools' })
  const jsonState = h('div', { class: 'stack' })
  const advanced = h('details', { class: 'more fold' })
  for (const el of [program, args, cwd, url, alias]) el.addEventListener('input', syncJson)
  toolFilter.addEventListener('input', drawChips)
  json.addEventListener('input', () => { if (!jsonEdited) { jsonEdited = true; drawJsonState() } })
  advanced.addEventListener('toggle', syncJson)

  // F5 and Ctrl+R keep what was typed: reading again would drop unsaved edits.
  s.onRefresh = () => dirty() ? s.say(T('저장하지 않은 변경이 있어 다시 읽지 않았습니다. 저장하거나 닫은 뒤 새로고침하세요.',
    'Not reloaded: there are unsaved changes. Save or close first, then refresh.')) : read()

  async function read() {
    const r = await attempt(s, T('설정을 읽는 중…', 'Reading the settings…'), async () => {
      const v = await ask('mcp', 'get', { name: x.name, revision: x.revision })
      if (!plain(v.config)) throw protocol()
      return v.config
    })
    if (r.error) {
      if (isStale(r.error)) reloadMcp()
      loadFailed(s, read)
      s.onRefresh = read
      return
    }
    const config = r.value
    base = structuredClone(config)
    kind = config.app_sandbox === true ? 'sandbox' : typeof config.url === 'string' ? 'url' : typeof config.command === 'string' ? 'command' : x.transport === 'http' ? 'url' : 'command'
    program.value = str(config.command)
    args.value = Array.isArray(config.args) ? config.args.map(String).join('\n') : ''
    cwd.value = str(config.cwd)
    url.value = str(config.url)
    alias.value = str(config.oauth)
    ownHome = config.isolated_home === false
    const enabled = Array.isArray(config.enabled_tools) ? strings(config.enabled_tools) : null
    mode = enabled ? 'chosen' : 'all'
    chosen = new Set(enabled ?? [])
    known = union(enabled, x.tools, lastTest(x)?.tools)
    jsonEdited = false
    original = JSON.stringify(build())
    s.onRefresh = () => dirty() ? s.say(T('저장하지 않은 변경이 있어 다시 읽지 않았습니다. 저장하거나 닫은 뒤 새로고침하세요.',
      'Not reloaded: there are unsaved changes. Save or close first, then refresh.')) : read()
    form()
  }

  function build() {
    if (jsonEdited) {
      const v = JSON.parse(json.value)
      if (!plain(v)) throw new SyntaxError('object')
      return v
    }
    const next = structuredClone(base)
    if (kind === 'url') {
      next.url = url.value.trim()
      const account = alias.value.trim()
      if (account) next.oauth = account
      else delete next.oauth
    } else if (kind === 'command') {
      next.command = program.value.trim()
      const list = args.value.split(/\r?\n/).map(a => a.trim()).filter(Boolean)
      if (list.length || 'args' in base) next.args = list
      const folder = cwd.value.trim()
      if (folder) next.cwd = folder
      else delete next.cwd
      if (ownHome !== (base.isolated_home === false)) next.isolated_home = !ownHome
    }
    if (mode === 'all') delete next.enabled_tools
    else next.enabled_tools = union(known.filter(t => chosen.has(t)), [...chosen])
    return next
  }
  function syncJson() {
    if (!advanced.open || jsonEdited || !base) return
    try { json.value = JSON.stringify(build(), null, 2) } catch { /* fields always build */ }
  }
  function drawJsonState() {
    fields.disabled = jsonEdited
    render(jsonState, jsonEdited ? h('div', { class: 'stack' },
      noteBox(T('JSON을 고쳤습니다. 저장하면 아래 JSON을 그대로 씁니다. 위 입력란과 도구 선택은 쓰지 않습니다.',
        'The JSON was edited. Saving uses the JSON below as it is; the fields and tool choices above are not used.'), 'warn'),
      h('div', { class: 'actions' }, button(T('JSON 수정 버리기', 'Discard JSON edits'), 'small quiet', () => {
        jsonEdited = false
        drawJsonState()
        syncJson()
      }, { 'data-fk': 'edit-json-reset' }))) :
      h('p', { class: 'small' }, T('환경 변수, 헤더, 시간 제한처럼 위에 없는 설정을 고칠 때만 쓰세요. 비밀 값은 직접 넣지 말고 환경 변수 이름을 쓰세요.',
        'Use this only for settings not above, such as environment variables, headers or timeouts. Do not put secret values here; name an environment variable instead.')))
  }

  function drawChips() {
    const shown = known.filter(t => matches(toolFilter.value, t))
    render(chipsBox, shown.length ? h('div', { class: 'chips' }, shown.map(t => h('label', { class: 'chip-option' },
      h('input', { type: 'checkbox', checked: chosen.has(t), 'data-fk': 'tool:' + t, on: { change: event => {
        event.target.checked ? chosen.add(t) : chosen.delete(t)
        drawTools()
        syncJson()
      } } }), h('span', { class: 'mono' }, chosen.has(t) ? '✓ ' + t : t)))) :
      h('p', { class: 'small muted' }, T('검색에 맞는 도구가 없습니다.', 'No tools match.')))
  }
  // Its own variables or approved files point into Ilson's folder, so such a server has no choice.
  function drawHome() {
    const fixed = 'isolated_env' in base || 'assets' in base
    render(homeBox, fixed ? homeName(false) : seg(homeLabel(), [[false, homeName(false)], [true, homeName(true)]], ownHome, own => {
      ownHome = own
      drawHome()
      syncJson()
    }, 'edit-home'),
    fixed ? h('p', { class: 'hint' }, T('이 서버의 설정이 일손 전용 폴더를 가리키므로 바꿀 수 없습니다.', "This server's settings point into Ilson's own folder, so it cannot be changed.")) :
      // Both choices are explained, whichever is on.
      [[false, T('설정과 결과를 일손 안에 연결마다 따로 둡니다. 서버는 평소의 설정과 결과를 찾지 못합니다.',
        'Keeps settings and results inside Ilson, separately for each connection. The server does not find your usual ones.')],
      [true, T('Codex 같은 앱에서 쓸 때처럼 평소의 설정과 결과 폴더를 그대로 씁니다. 모든 연결이 함께 쓰며, 서버가 그 안의 파일을 바꿀 수 있습니다.',
        'Uses your usual settings and results, as in apps like Codex. All connections share them, and the server can change the files there.')]]
        .map(([own, about]) => h('p', { class: 'hint' }, h('strong', null, homeName(own) + ': '), about)))
  }
  function drawTools() {
    toolFilter.placeholder = T('도구 검색', 'Search tools')
    toolFilter.setAttribute('aria-label', T('도구 검색', 'Search tools'))
    const n = known.filter(t => chosen.has(t)).length
    render(toolsBox,
      seg(T('사용할 도구', 'Tools to use'), [['all', T('모든 도구', 'All tools')], ['chosen', T('고른 도구만', 'Only chosen')]], mode, key => {
        mode = key
        drawTools()
        syncJson()
      }, 'edit-tools-mode'),
      mode === 'all' ? h('p', { class: 'small' }, T('서버가 나중에 추가하는 도구도 함께 사용합니다.', 'Tools the server adds later are included too.')) :
        known.length ? h('div', { class: 'stack' },
          h('div', { class: 'toolbar' }, h('span', { class: 'small' }, T(`${num(known.length)}개 중 ${num(n)}개 선택`, `${num(n)} of ${num(known.length)} chosen`)),
            known.length > 12 ? toolFilter : null,
            button(T('모두 선택', 'Select all'), 'small quiet push', () => { known.forEach(t => chosen.add(t)); drawTools(); syncJson() }, { 'data-fk': 'edit-tools-all' }),
            button(T('모두 해제', 'Select none'), 'small quiet', () => { chosen.clear(); drawTools(); syncJson() }, { 'data-fk': 'edit-tools-none' })),
          chipsBox,
          n ? null : noteBox(T('도구를 하나 이상 고르거나 ‘모든 도구’를 고르세요.', 'Choose at least one tool, or choose “All tools”.'), 'warn')) :
          h('p', { class: 'small muted' }, T('아직 알려진 도구가 없습니다. ‘도구 찾기…’로 시험해 목록을 받으세요.', 'No tools are known yet. Use “Find tools…” to test and get the list.')),
      h('div', { class: 'actions' }, gate(button(T('도구 찾기…', 'Find tools…'), 'small', discover, { 'data-fk': 'edit-discover' }),
        x.valid ? null : T('저장된 설정을 고친 뒤 시험할 수 있습니다.', 'Fix the saved settings before testing.')),
        h('span', { class: 'small muted' }, T('저장된 설정으로 시험합니다. 명령이나 URL을 바꿨다면 먼저 저장하세요.',
          'Tests with the saved settings. If you changed the command or URL, save first.'))))
    if (mode === 'chosen' && known.length) drawChips()
  }

  function form() {
    fields.replaceChildren(...(kind === 'sandbox' ? [h('p', { class: 'small' }, T('이 PC에서 실행 중인 AppSandbox에 로컬 연결 정보로 연결합니다. 여기서 정할 주소나 명령은 없습니다.',
      'Connects to the AppSandbox running on this PC with its local connection details. There is no address or command to set here.'))] :
      kind === 'url' ? [field('URL', url, T('https://로 시작하는 MCP 주소', 'The MCP address, starting with https://')),
        field(T('OAuth 계정 별칭', 'OAuth account alias'), alias, T('OAuth 로그인이 필요할 때만. 비우면 로그인 없이 연결합니다.', 'Only when the server needs an OAuth sign-in. Leave empty to connect without one.'))] : [
      field(T('실행 파일', 'Program'), pathRow(program, 'program'), T('npx, uvx 같은 명령 이름이나 전체 경로', 'A command name such as npx or uvx, or a full path')),
      field(T('인자', 'Arguments'), args, T('한 줄에 하나씩', 'One per line')),
      field(T('작업 폴더', 'Folder'), pathRow(cwd, 'folder'), T('비우면 기본 폴더', 'Leave empty for the default')),
      field(homeLabel(), homeBox),
    ]))
    if (kind === 'command') drawHome()
    advanced.replaceChildren(h('summary', null, T('고급: JSON으로 편집', 'Advanced: edit as JSON')), h('div', { class: 'fold-body stack' }, jsonState, json))
    drawJsonState()
    drawTools()
    syncJson()
    s.show([
      h('p', { class: 'sub' }, T('저장해도 서버를 실행하지 않습니다.', 'Saving does not start the server.'),
        ' ', badge(kind === 'sandbox' ? 'AppSandbox' : kindText({ transport: kind === 'url' ? 'http' : 'stdio' }), 'muted')),
      h('section', { class: 'sheet-section' }, h('h3', null, kind === 'command' ? T('실행', 'Launch') : T('연결', 'Connection')), fields),
      h('section', { class: 'sheet-section' }, h('h3', null, T('도구', 'Tools')), toolsBox),
      advanced,
      inUse(x, MC.libs) ? noteBox(liveText(), 'info') : null,
    ], [closeButton(s), spacer(), button(T('저장…', 'Save…'), 'primary', save, { 'data-fk': 'edit-save' })])
    s.say(T('아직 저장하지 않았습니다.', 'Not saved yet.'))
  }

  async function discover() {
    if (!(await confirmBox(testConfirm(x)))) return s.say(T('시험을 취소했습니다. 아무것도 실행하지 않았습니다.', 'Test cancelled. Nothing was run.'))
    const r = await attempt(s, T('도구 목록을 받는 중…', 'Getting the tool list…'), () => runTest(x))
    if (r.error) return
    const added = r.value.filter(t => !known.includes(t))
    known = union(known, r.value)
    drawTools()
    syncJson()
    s.say(T(`✓ 도구 ${num(r.value.length)}개를 받았습니다${added.length ? ` · 새 도구 ${num(added.length)}개` : ''}. ` +
      (mode === 'all' ? '일부만 쓰려면 ‘고른 도구만’을 고르세요.' : '고른 뒤 저장하세요.'),
    `✓ Received ${toolsText(r.value.length)}${added.length ? ` · ${num(added.length)} new` : ''}. ` +
      (mode === 'all' ? 'To use only some, choose “Only chosen”.' : 'Choose, then save.')), 'ok')
  }

  async function save() {
    let next
    try { next = build() } catch { return s.say(T('JSON을 읽을 수 없습니다. 형식을 확인하세요. 객체({ … })여야 합니다.', 'The JSON cannot be read. Check its format; it must be an object ({ … }).'), 'error') }
    if (!jsonEdited && kind === 'url' && !/^https?:\/\/\S+$/i.test(str(next.url))) return s.say(T('http:// 또는 https://로 시작하는 URL을 넣으세요.', 'Enter a URL that starts with http:// or https://.'), 'error')
    if (!jsonEdited && kind === 'url' && str(next.oauth) && !/^[\p{L}\p{N}_.-]{1,40}$/u.test(next.oauth)) return s.say(T('OAuth 별칭은 공백 없이 40자 이하로 넣으세요.', 'Enter the OAuth alias without spaces, up to 40 characters.'), 'error')
    if (!jsonEdited && kind === 'command' && !str(next.command)) return s.say(T('실행 파일을 넣으세요.', 'Enter the program.'), 'error')
    if (jsonEdited && !str(next.url) && !str(next.command) && next.app_sandbox !== true)
      return s.say(T('JSON에 command, url 또는 app_sandbox가 있어야 합니다.', 'The JSON needs a command, a url or app_sandbox.'), 'error')
    if (Array.isArray(next.enabled_tools) && !next.enabled_tools.length) return s.say(T('도구를 하나 이상 고르거나 ‘모든 도구’를 고르세요.', 'Choose at least one tool, or choose “All tools”.'), 'error')
    if (JSON.stringify(next) === original && !jsonEdited) return s.say(T('바뀐 내용이 없습니다.', 'Nothing has changed.'))
    const list = changes(base, next)
    if (!list.length) return s.say(T('바뀐 내용이 없습니다.', 'Nothing has changed.'))
    const ok = await confirmBox({ title: T('설정을 저장할까요?', 'Save the settings?'), verb: T('저장', 'Save'),
      body: [facts(list), T('설정 파일을 바꾸고 모든 연결에 다시 맞춥니다. 서버는 실행하지 않습니다.', 'Changes the settings file and syncs every connection again. The server is not started.'), inUse(x, MC.libs) ? liveText() : null].filter(Boolean) })
    if (!ok) return s.say(T('저장을 취소했습니다. 고친 내용은 그대로 있습니다.', 'Save cancelled. Your edits are still here.'))
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), () => ask('mcp', 'save', { name: x.name, revision: x.revision, config: next }))
    if (!r.error) {
      original = JSON.stringify(next)
      jsonEdited = false
      base = structuredClone(next)
      s.close(true)
      return
    }
    if (uncertain(r.error)) return unknownResult(s, r.error)
    if (isStale(r.error)) s.say(T('읽은 뒤 설정 파일이 바뀌어 저장하지 않았습니다. 고친 내용을 복사해 두고 닫은 뒤 다시 여세요.',
      'Not saved: the settings file changed after it was read. Copy your edits, close this, and open it again.'), 'error')
  }

  read()
  const saved = await s.closed
  if (saved === true) {
    await reloadMcp()
    setNote(x.enabled ? T('✓ 저장했습니다. 모든 연결에 자동으로 다시 맞춥니다. 서버는 실행하지 않았습니다.', '✓ Saved. Every connection is synced again automatically. The server was not started.') :
      T('✓ 저장했습니다. 서버는 꺼져 있고 실행하지 않았습니다.', '✓ Saved. The server is off and was not started.'), 'ok')
  } else if (s.result === undefined) reloadMcp()
  return saved
}

// total: servers listed; attention: servers whose settings need a fix or whose last test failed. null before the first read.
const mcpCounts = () => MC.data ? { total: MC.data.items.length, attention: MC.data.items.filter(MCP_FILTERS.attention).length } : null

export const mcp = {
  load: loadMcp,
  draw: drawMcp,
  isBusy: () => MC.acting || MC.toggling.size > 0,
  counts: mcpCounts,
}
