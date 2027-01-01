// Skills and MCP: the owner's global set on this PC. What is turned on here is synced to the connections automatically, except
// where one has its own setting; there is no separate share or registration step. Using an item still follows each connection's
// run approval (commands and network included), and an MCP tool needs its server to be available.
// Listing reads files only. Nothing runs by itself: an MCP test starts or contacts a server only after its own
// confirmation, comparing a skill only reads its folder and origin, and saving or toggling never starts a server.
// Advanced: a reviewed copy (library.js) pinned on one connection by hand stays as reviewed until it is replaced
// there; those paths live in the "Advanced" folds, never on the main path.
import { T, num, count, clock } from './i18n.js'
import { call, ApiError, WALLS } from './api.js'
import { $, h, render, button, gate, icon, sheet, spacer, confirmBox, facts, noteBox, field, fold, modalOpen, once, setNote, tellRead, busy, go, bus } from './dom.js'
import { OperatorError, brokenServer, brokenSkill, errorText, uninitializedText } from './model.js'
import { kept, readAll, reread, unreadText } from './reads.js'
import { attempt, closeButton, discardBox, keptText, loadFailed, refused, uncertain, unsettled } from './sheet-steps.js'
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
  conflict: ['다른 서버가 같은 네임스페이스를 씁니다. 다른 namespace를 넣으세요. 아무것도 바뀌지 않았습니다.',
    'Another server uses the same namespace. Enter another one. Nothing was changed.'],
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
  if (WALLS[value.wall]) throw new OperatorError(T(...WALLS[value.wall]), status)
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
const byName = (a, b) => a.name.localeCompare(b.name)

// Library snapshots by id, for the sheets of both lists. Only an explicit true counts as in use for display.
const libs = kept(async () => {
  const v = await library('list', {})
  if (!Array.isArray(v.items)) throw protocol()
  return new Map(v.items.filter(x => x && typeof x.id === 'string' && x.id).map(x => [x.id, { inUse: x.inUse === true, label: str(x.label) }]))
})
// The connections that do not get everything that is on: the names each leaves out, or true for all.
const exceptions = kept(async () => {
  const v = await call('connection', 'inspect', { action: 'exceptions' })
  // Without a data folder there are no connections.
  if (v?.status === 'uninitialized') return []
  if (v?.status !== 'ok' || !Array.isArray(v.items)) throw protocol()
  return v.items.map(x => ({ label: str(x.label) || '—', policy: x.policy === true, skills: x.skills === true || strings(x.skills), mcp: x.mcp === true || strings(x.mcp) }))
})
const leaving = (kind, names) => exceptions().filter(c => c[kind] === true || c[kind].some(name => names.includes(name)))
const labels = list => list.slice(0, 12).map(c => c.label + (c.policy ? '' : T(' (에이전트 정책 꺼짐)', ' (agent policy off)'))).join(', ') +
  (list.length > 12 ? T(` 외 ${num(list.length - 12)}개`, ` + ${num(list.length - 12)}`) : '')
// What both screens read besides their own list.
const alsoRead = () => [[T('검토한 사본', 'the reviewed copies'), libs], [T('연결별 예외', 'the exceptions by connection'), exceptions]]
// Where an item that is on goes, for its window. The switch alone does not tell.
function reach(kind, x) {
  if (!x.valid) return T('켜짐 · 고칠 때까지 적용 안 됨', 'On · not applied until it is fixed')
  if (x.clash) return T('켜짐 · 네임스페이스가 겹쳐 적용 안 됨', 'On · not applied: the namespace is shared')
  if (!exceptions()) return T('켜짐 · 제외한 연결이 있는지 읽지 못함', 'On · could not read whether a connection leaves it out')
  const out = leaving(kind, [x.name])
  return !out.length ? T('켜짐 · 모든 연결에 적용', 'On · applies to every connection') :
    T(`켜짐 · 연결 ${num(out.length)}개는 제외: `, `On · left out on ${count(out.length, 'connection', 'connections')}: `) + labels(out)
}
// The same after a switch, for the items as the list now has them.
function reached(kind, items) {
  if (items.some(x => !x.valid || x.clash)) return T('고칠 때까지 적용되지 않습니다.', 'It does not apply until it is fixed.')
  if (!exceptions()) return T('자동으로 적용됩니다. 제외한 연결이 있는지는 읽지 못했습니다.', 'It applies automatically. Whether a connection leaves it out could not be read.')
  const out = leaving(kind, items.map(x => x.name))
  return !out.length ? T('모든 연결에 자동으로 적용됩니다.', 'It applies to every connection automatically.') :
    T('자동으로 적용됩니다. 예외가 있는 연결은 그대로입니다: ', 'It applies automatically. Connections with exceptions stay as they are: ') + labels(out) + '.'
}
// What a change came to. When the list could not be read again, it may still show how it was before.
const outcome = (text, good, list) => setNote(!list.lost ? text : text + '  ' + T('목록은 다시 읽지 못해 바뀌기 전 모습일 수 있습니다.',
  'The list could not be read again and may show how it was before.'), good && !list.lost ? 'ok' : 'error')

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

const inUse = x => !!x.libraryId && !!libs()?.get(x.libraryId)?.inUse
// The one rule of these screens, short: on means the connections use it, with the usual run approval, except where one has its own setting.
function syncNote(kind) {
  return h('div', { class: 'res-live res-sync', role: 'note', 'data-fk': kind + '-sync' }, icon('key', 16),
    h('span', null, kind === 'skills' ?
      T('켜 둔 스킬은 따로 정한 연결을 빼고 자동으로 적용됩니다. ChatGPT에서는 목록을 바꾼 뒤 플러그인 설정에서 도구를 새로 고쳐야 작업자가 새 이름을 봅니다.',
        'Skills that are on apply automatically, except on connections with their own setting. In ChatGPT, refresh the tools in the plugin settings after a change, so that agents see the new names.') :
      T('켜 둔 MCP 서버는 따로 정한 연결을 빼고 자동으로 적용됩니다. 실행은 각 연결의 승인 설정을 따르고, 서버가 응답할 수 있어야 합니다. ChatGPT에서는 목록을 바꾼 뒤 도구를 새로 고치세요.',
        'MCP servers that are on apply automatically, except on connections with their own setting. Running follows each connection\'s approval setting, and the server must be reachable. In ChatGPT, refresh the tools after a change.')),
    button(T('연결별 예외 →', 'Per-connection exceptions →'), 'small quiet', () => go('access'), {
      'data-fk': 'res-access', title: T('고급: 특정 연결에서만 빼거나 따로 정합니다.', 'Advanced: leave out or set separately on one connection.') }))
}
// The less used, hand-managed paths, folded at the bottom of each list.
function advancedFold(kind, reload) {
  return h('details', { class: 'more fold res-adv' },
    h('summary', { 'data-fk': kind + '-advanced' }, T('고급 설정', 'Advanced')),
    h('div', { class: 'fold-body stack' },
      h('ul', { class: 'bullets small' },
        h('li', null, T('켜 둔 항목을 바꾸거나 지우면 그 항목을 쓰는 연결에 다시 맞춰집니다.', 'Changing or removing an item that is on is synced again to the connections that use it.')),
        h('li', null, T('전체 액세스 연결은 켜 둔 도구를 모두 쓸 수 있습니다. 다른 연결은 실행할 때마다 승인 설정(명령·네트워크 포함)을 따릅니다.',
          'A full-access connection can use every tool that is on. Other connections follow their approval setting (commands and network included) each time something runs.')),
        h('li', null, T('특정 연결에서만 빼려면 연결별 설정을 쓰세요. 검토한 사본을 고정하는 일은 수동 권한 연결에서만, ‘연결과 권한 → 고급 → 카탈로그’에서 합니다.',
          'To leave something out on one connection, use the per-connection settings. Pinning a reviewed copy is only for connections with manual grants, under “Connections and access → Advanced → Catalogs”.'))),
      h('div', { class: 'actions' },
        button(T('연결별 설정 →', 'Per-connection settings →'), 'small', () => go('access'), { 'data-fk': kind + '-adv-access' }),
        button([glyph(HISTORY), T('검토한 사본…', 'Reviewed copies…')], 'small quiet', () => history(reload), { 'data-fk': kind + '-history' }))))
}

// Advanced: whether a reviewed copy of this item is pinned on a connection. Shown only in the item's sheet.
function sharing(x) {
  if (!x.libraryId) return h('span', { class: 'muted' }, T('없음', 'None'))
  if (!libs()) return badge(T('확인 못 함', 'Unknown'), 'muted', T('보관함을 읽지 못했습니다.', 'The library could not be read.'))
  const lib = libs().get(x.libraryId)
  if (!lib) return h('span', { class: 'muted' }, T('없음 (삭제됨)', 'None (deleted)'))
  return lib.inUse ? badge(T('연결에 고정됨', 'Pinned on a connection'), 'ok',
    T('이 항목이 들어 있는 검토한 사본을 어떤 연결이 직접 쓰고 있습니다.', 'A connection uses a reviewed copy that holds this item directly.')) :
    h('span', { class: 'muted' }, T('있음 · 고정 안 함', 'Saved · not pinned'))
}
// Advanced, in an item's sheet: the reviewed copy that can be pinned on one connection by hand.
// review: opens that review, or null when the item cannot be reviewed now.
function copyFold(x, review, fk) {
  return h('details', { class: 'more fold res-adv', open: inUse(x) },
    h('summary', { 'data-fk': 'copy-fold' }, T('고급 · 연결에 고정할 검토 사본', 'Advanced · reviewed copy to pin on a connection')),
    h('div', { class: 'fold-body stack' },
      h('p', { class: 'small' }, T('보통은 필요 없습니다. 특정 연결에 지금 내용을 그대로 고정하려 할 때만 검토해 사본을 만듭니다.',
        'Usually not needed. Review into a copy only to pin exactly what is here now on one connection.')),
      facts([[T('검토한 사본', 'Reviewed copy'), sharing(x)]]),
      inUse(x) ? noteBox(liveText(), 'info') : null,
      h('div', { class: 'actions' }, gate(button(T('검토해 사본 만들기…', 'Review into a copy…'), 'small', review ?? (() => {}), { 'data-fk': fk }),
        review ? null : T('먼저 고쳐야 합니다.', 'Fix it first.')))))
}
const changedBadge = () => badge(T('이 PC에서 수정됨', 'Edited on this PC'), 'muted', T('가져온 뒤 일손에 든 사본의 내용이 바뀌었습니다.', 'Ilson\'s copy changed after it was imported.'))
const newerText = () => T('가져온 뒤 원본이 바뀌었습니다. 이 PC의 사본은 아직 이전 내용입니다.', 'The origin changed after the import. The copy on this PC still has the earlier content.')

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
      text, n === undefined ? null : h('span', { class: 'count' }, typeof n === 'number' ? num(n) : n))))
}
function failed(title, error) {
  return h('div', { class: 'empty' }, h('h2', null, title), h('p', null, errorText(error, T('잠시 뒤 다시 시도하세요. 데이터 폴더가 아직 준비되지 않았다면 ‘개요’ 화면을 확인하세요.',
    'Try again in a moment. If the data folder is not set up yet, check the Overview screen.'))))
}
// The window of one item shows it as it is now: after F5, and when it changed since the list was read. show(x, lost) gets what else could
// not be read. Resolves to true when the item is still there.
async function lookAgain(s, state, load, name, show) {
  const { error } = await attempt(s, null, load), x = state.list.lost ? null : state.list().items.find(x => x.name === name)
  if (x) await show(x, error && errorText(error))
  else if (!state.list.lost) {
    s.show([noteBox(T('목록에 더 이상 없습니다. 그사이 지워졌거나 이름이 바뀌었습니다.', 'It is no longer on the list: it was removed or renamed meanwhile.'), 'warn')],
      [spacer(), closeButton(s, 'primary')])
    s.say('')
  }
  return !!x
}
const techFold = pairs => fold(T('기술 정보', 'Technical details'), facts(pairs))

// The Overview reads its own totals from the host when a list changes size.
const announced = { skills: null, mcp: null }
function announceSize(kind, list) {
  const size = list?.items.length ?? null
  if (announced[kind] === size) return
  announced[kind] = size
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

// origins: each copy against its original as it is now, by name. Read after the list, which it never holds up. What it adds to the
// screen moves nothing: by then the owner may be about to press a switch, which acts at once.
const SK = { list: kept(async () => parseSkills(await ask('skills', 'list', {}))), acting: false, filter: 'all', selected: new Set(), toggling: new Set(),
  origins: kept(async () => {
    const v = await ask('skills', 'origins', {})
    if (!Array.isArray(v.items)) throw protocol()
    return new Map(v.items.filter(x => x && typeof x.name === 'string').map(x => [x.name, { revision: str(x.revision), state: str(x.state),
      same: x.same === true, newer: x.newer === true, added: strings(x.added), changed: strings(x.changed), removed: strings(x.removed) }]))
  }) }
const skillSearch = searchBox('skills-search', () => drawSkillList())
const skillList = h('div', { class: 'res-list' })

function parseSkills(v) {
  if (typeof v.root !== 'string' || !Array.isArray(v.items)) throw protocol()
  const items = v.items.filter(x => x && typeof x.name === 'string' && x.name && typeof x.revision === 'string' && x.revision)
    .map(x => ({ name: x.name, description: str(x.description).trim(), revision: x.revision, origin: str(x.origin), libraryId: str(x.libraryId),
      changed: x.changed === true, valid: x.valid === true, link: x.link === true, enabled: x.enabled !== false }))
    .sort(byName)
  return { root: v.root, items }
}

const skillsRead = () => [T('스킬 목록', 'the list of skills'), SK.list]

async function loadSkills({ poll = false } = {}) {
  if (poll && SK.acting) return
  try {
    await readAll([[skillsRead(), ...alsoRead()]], () => {
      for (const name of SK.selected) if (!SK.list()?.items.some(x => x.name === name)) SK.selected.delete(name)
      announceSize('skills', SK.list())
      drawSkills()
    })
  } finally { if (!poll || Date.now() - SK.origins.at > ORIGINS_EVERY) loadOrigins() }
  return ''
}
// How often an open screen looks at the originals again by itself; a refresh looks at once. Reading them all can take long, so the
// refresh does not wait, and a failure is told when it comes, unless that refresh has failed already. Comparing in a skill's sheet
// says why one original cannot be read.
const ORIGINS_EVERY = 60_000
async function loadOrigins() {
  try {
    await SK.origins.read()
    if (SK.filter === 'newer' && !SK.list()?.items.some(isNewer)) SK.filter = 'all'
  } catch {
    if (![SK.list, libs, exceptions].some(k => k.lost)) tellRead('skills', false, unreadText([T('스킬 원본', 'the origins of the skills')], SK.origins() !== null))
  }
  drawSkills()
}
const originOf = x => SK.origins()?.get(x.name)
const isNewer = x => originOf(x)?.newer === true
// A copy that was edited into exactly what the original is now has nothing left to say.
const isEdited = x => x.changed && !originOf(x)?.same
const skillBadges = x => [!x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger', brokenSkill(x)) : null,
  isEdited(x) ? changedBadge() : null].filter(Boolean)

const reloadSkills = () => reread('skills', loadSkills)

// A valid skill counts as on unless it was turned off; a broken one cannot be used either way.
const skillOn = x => x.valid && x.enabled
const SKILL_FILTERS = {
  all: () => true,
  on: x => skillOn(x),
  off: x => x.valid && !x.enabled,
  attention: x => !x.valid,
  newer: x => isNewer(x),
}
function skillShown() {
  const test = SKILL_FILTERS[SK.filter] ?? SKILL_FILTERS.all
  return SK.list().items.filter(x => test(x) && matches(skillSearch.value, x.name, x.description, x.origin))
}
const selectedSkills = () => SK.list() ? SK.list().items.filter(x => SK.selected.has(x.name)) : []

function drawSkills() {
  skillSearch.placeholder = T('이름, 설명 또는 원본 검색', 'Search names, descriptions or origins')
  skillSearch.setAttribute('aria-label', T('스킬 검색', 'Search skills'))
  render($('panel-skills'), () => [
    panelHead(T('스킬', 'Skills'), [
      button([icon('plus', 16), T('스킬 추가…', 'Add skills…')], 'primary', () => wizard({ skills: true, importing: false }, reloadSkills), { 'data-fk': 'skills-add' }),
      button([glyph(IMPORT), T('가져오기…', 'Import…')], '', () => wizard({ skills: true, importing: true }, reloadSkills), { 'data-fk': 'skills-import' }),
    ]),
    !SK.list() && SK.list.lost ? failed(T('스킬 목록을 읽지 못했습니다', 'The skills could not be read'), SK.list.lost) :
      !SK.list() ? h('p', { class: 'muted' }, T('불러오는 중…', 'Loading…')) :
      h('div', { class: 'stack' },
        syncNote('skills'),
        SK.list().items.length ? skillCard(SK.list()) : skillEmpty(),
        advancedFold('skills', reloadSkills)),
  ])
  if (SK.list()?.items.length) drawSkillList()
}

function skillEmpty() {
  return h('div', { class: 'empty' }, h('h2', null, T('아직 스킬이 없습니다', 'No skills yet')),
    h('p', null, T('추가하거나 가져온 스킬은 바로 켜져 자동으로 적용됩니다. 스킬 폴더에 직접 만든 폴더도 여기에 나타납니다.',
      'Skills you add or import are on right away and apply automatically. Folders you create in the skills folder show up here too.')),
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
        ['attention', T('확인 필요', 'Needs a fix'), n('attention')], ['newer', T('업데이트', 'Updates'), SK.origins() ? n('newer') : SK.origins.lost ? '?' : '–']],
      SK.filter, key => { SK.filter = key; drawSkills() }, 'skills-filter')),
    skillList,
    newerNote(d.items.filter(isNewer)),
    techFold([[T('스킬 폴더', 'Skills folder'), mono(d.root)]]))
}

function newerNote(list) {
  if (!list.length) return null
  return h('div', { class: 'res-live res-newer' }, h('span', null, h('strong', null, T(`원본이 새로워진 스킬이 ${num(list.length)}개 있습니다.`, `${count(list.length, 'skill has', 'skills have')} a newer origin.`)),
    ' ', T('에이전트는 아직 이전 내용을 읽습니다.', 'Agents still read the earlier content.')),
  button(list.length > 1 ? T('모두 업데이트…', 'Update all…') : T('업데이트…', 'Update…'), 'small primary', () => updateSkills(list), { 'data-fk': 'skills-update-all' }))
}

function drawSkillList() {
  if (!SK.list()) return
  render(skillList, () => [skillBulk(skillShown()), skillTable(skillShown())])
}

function skillBulk(shown) {
  const picked = selectedSkills()
  if (!picked.length) return null
  const hidden = picked.filter(x => !shown.includes(x)).length
  const newer = picked.filter(isNewer)
  const canOn = picked.filter(x => x.valid && !x.enabled), canOff = picked.filter(x => x.valid && x.enabled)
  return h('div', { class: 'res-bulk', role: 'group', 'aria-label': T('선택한 스킬', 'Selected skills') },
    h('span', { class: 'res-bulk-count' }, h('strong', null, T(`${num(picked.length)}개 선택`, `${num(picked.length)} selected`)),
      hidden ? h('span', { class: 'small' }, T(` · ${num(hidden)}개는 검색에 가려짐`, ` · ${num(hidden)} hidden by the filter`)) : null),
    gate(button(T('켜기', 'Turn on'), 'small primary', () => toggleSkills(canOn, true), { 'data-fk': 'skills-bulk-on' }),
      canOn.length ? null : T('끈 스킬이 선택되지 않았습니다.', 'No skill that is off is selected.')),
    gate(button(T('끄기', 'Turn off'), 'small', () => toggleSkills(canOff, false), { 'data-fk': 'skills-bulk-off' }),
      canOff.length ? null : T('켠 스킬이 선택되지 않았습니다.', 'No skill that is on is selected.')),
    newer.length ? button(T('원본으로 업데이트…', 'Update from origin…'), 'small', () => updateSkills(newer), { 'data-fk': 'skills-bulk-update' }) : null,
    button([icon('trash', 16), T('제거…', 'Remove…')], 'small danger', () => removeSkills(picked), { 'data-fk': 'skills-bulk-remove' }),
    button(T('선택 해제', 'Clear selection'), 'small quiet', () => { SK.selected.clear(); drawSkillList() }, { 'data-fk': 'skills-bulk-clear' }))
}

// On or off on this PC. A broken skill shows why it cannot be turned on.
function skillSwitch(x) {
  const pending = SK.toggling.has(x.name)
  const input = h('input', { type: 'checkbox', role: 'switch', checked: skillOn(x), disabled: pending || SK.acting || !x.valid,
    'aria-label': T(`${x.name} 사용`, `Use ${x.name}`), 'data-fk': 'skill-on:' + x.name, on: { change: event => toggleSkills([x], event.target.checked) } })
  return h('label', { class: 'switch res-mini', title: x.valid ? T('켜면 따로 정한 연결을 빼고 자동으로 적용됩니다.', 'When on, it applies automatically, except on connections with their own setting.') : brokenSkill(x) },
    input, h('span', { class: 'res-mini-text' }, pending ? T('바꾸는 중…', 'Saving…') : !x.valid ? T('사용 불가', 'Unusable') : x.enabled ? T('켜짐', 'On') : T('꺼짐', 'Off')))
}

// Opens the folder of a skill in File Explorer, which a link does not have here.
const folderButton = (x, label, cls, props) => gate(button([glyph(FOLDER), label], cls, () => openFolder(x.name), props), x.link ? brokenSkill(x) : null)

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
            skillBadges(x)),
          x.description ? h('span', { class: 'res-desc', title: x.description }, x.description) : h('span', { class: 'res-desc muted' }, x.valid ? T('설명 없음', 'No description') : brokenSkill(x)))),
        h('td', { 'data-label': head[2], class: 'res-origin' }, originCell(x)),
        h('td', { 'data-label': head[3], class: 'res-use' }, skillSwitch(x)),
        h('td', { 'data-label': head[4], class: 'res-act' }, h('div', { class: 'row-actions res-actions' },
          folderButton(x, h('span', { class: 'sr' }, T('폴더 열기', 'Open folder')), 'small quiet',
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
const noOrigin = x => x.link ? h('span', { class: 'muted' }, T('링크', 'Link')) :
  h('span', { class: 'muted', title: T('원본 없이 이 PC에서 만든 폴더입니다.', 'A folder made on this PC, with no origin.') }, T('이 PC에서 만듦', 'Made on this PC'))
const isWeb = origin => { try { return /^https?:$/.test(new URL(origin).protocol) } catch { return false } }
// The row: one line, a folder or link mark and the short form, and the update there is; the whole origin shows on hover and in the sheet.
function originCell(x) {
  if (!x.origin) return h('span', { class: 'res-origin-text' }, noOrigin(x))
  return h('span', { class: 'res-origin-text', title: x.origin }, glyph(isWeb(x.origin) ? LINK : FOLDER, 14),
    h('span', { class: 'sr' }, T('원본: ', 'Source: ')), h('span', { class: 'res-clip mono' }, shortOrigin(x.origin)),
    isNewer(x) ? button(T('업데이트…', 'Update…'), 'small res-update', () => updateSkills([x]),
      { title: newerText(), 'aria-label': T(`${x.name} 업데이트`, `Update ${x.name}`), 'data-fk': 'skill-newer:' + x.name }) : null)
}
// The sheet: the whole origin, wrapped at path separators where it can be.
const originFull = x => x.origin ? h('span', { class: 'mono url' }, x.origin) : noOrigin(x)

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

const openFolder = name => once('skill ' + (name ?? ''), async () => {
  try {
    await ask('local', 'open', name ? { target: 'skills', name } : { target: 'skills' })
    setNote(T('파일 탐색기에서 열었습니다. 보이지 않으면 작업 표시줄을 확인하세요.', 'Opened in File Explorer. If you cannot see it, check the taskbar.'))
  } catch (error) {
    setNote(errorText(error, T('폴더를 열지 못했습니다.', 'The folder could not be opened.')), 'error')
    if (isStale(error) || (error instanceof OperatorError && error.code === 'missing')) reloadSkills()
  }
})

function shareSkills(list) {
  if (!SK.list() || !list.length) return
  return wizard({ skills: true, local: { root: SK.list().root, names: list.map(x => x.name) } }, reloadSkills)
}

// From the originals, after a review. Skills of one source folder share a review; the next folder follows once the last one is done.
// What is reviewed is what is there now, not what the marks said a while ago, and that takes a moment: the last press counts then, unless
// the owner has opened another window.
let updating = 0
async function updateSkills(list) {
  const mine = ++updating
  let left = list.map(x => x.name), group = null
  for (;;) {
    busy(true)
    // A window that closes reads it again by itself.
    if (!group) await reloadSkills()
    await SK.origins.settled
    busy(false)
    const newer = SK.list()?.items.filter(x => left.includes(x.name) && isNewer(x)) ?? []
    // Closed without updating: that ends it.
    if (mine !== updating || modalOpen() || !newer.length || newer.some(x => group?.includes(x.name))) return
    const from = newer.filter(x => samePlace(x, newer[0]))
    group = from.map(x => x.name)
    left = newer.map(x => x.name)
    await updateFrom(from)
  }
}
const samePlace = (a, b) => a.origin.toLowerCase() === b.origin.toLowerCase()
// compared: how each copy differs from its original.
function updateFrom(group, compared = SK.origins()) {
  const by = value => Object.fromEntries(group.map(x => [x.name, value(x)]))
  return wizard({ skills: true, local: { root: group[0].origin, names: group.map(x => x.name), replace: by(x => x.revision),
    edited: group.filter(isEdited).map(x => x.name), changes: by(x => compared.get(x.name)) } }, reloadSkills)
}

// On or off on this PC, one at a time. A failed reply may follow a change that went through, so nothing is retried.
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
    T(`✓ ${done.join(', ')}을(를) 켰습니다.`, `✓ Turned on ${done.join(', ')}.`) + ' ' + reached('skills', SK.list().items.filter(x => done.includes(x.name))) :
    T(`✓ ${done.join(', ')}을(를) 껐습니다. 모든 연결에서 빠집니다.`, `✓ Turned off ${done.join(', ')}. It is left out on every connection.`))
  if (refusedNames.length) parts.push(`${refusedNames.join(', ')}: ${errorText(reason)}`)
  if (unknown.length) parts.push(T(`${unknown.join(', ')}: 결과를 확인하지 못했습니다. 바뀌었을 수도 있으니 목록을 확인하세요.`,
    `${unknown.join(', ')}: the result could not be confirmed. It may have changed; check the list.`))
  outcome(parts.join('  '), !refusedNames.length && !unknown.length, SK.list)
}

async function removeSkills(list) {
  if (!list.length || SK.acting) return
  const names = list.map(x => x.name)
  const ok = await confirmBox({ title: list.length === 1 ? T('스킬 제거', 'Remove skill') : T(`스킬 ${num(list.length)}개 제거`, `Remove ${num(list.length)} skills`),
    verb: T('제거', 'Remove'), danger: true, body: [
      h('ul', { class: 'list-plain res-names' }, names.map(n => h('li', { class: 'mono' }, n))),
      T('이 PC의 스킬 폴더에서 위 폴더를 지우고 모든 연결에서 뺍니다. 여기서는 되돌릴 수 없습니다. 원본은 그대로입니다.',
        'Deletes these folders from the skills folder on this PC and takes them off every connection. This cannot be undone here. Their origins stay.'),
      list.some(inUse) ? liveText() : null].filter(Boolean) })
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
  outcome(parts.join('  '), !refusedNames.length && !unknown.length, SK.list)
}

// added: files only this copy has; removed: files only the other side has.
function diffList(cmp) {
  const group = (cls, label, list) => list.length ? h('div', { class: 'res-diff-group' },
    h('h4', null, label, h('span', { class: 'count' }, ' ' + num(list.length))),
    h('ul', { class: 'res-diff ' + cls }, list.slice(0, 40).map(p => h('li', { class: 'mono' }, p)),
      list.length > 40 ? h('li', { class: 'muted' }, T(`외 ${num(list.length - 40)}개`, `and ${num(list.length - 40)} more`)) : null)) : null
  // Against the origin the marks say what an update does here.
  if (cmp.against === 'origin') return h('div', { class: 'res-diffs' },
    group('added', T('원본에만 있음 · 업데이트하면 추가됩니다', 'Only in the origin · an update adds it'), cmp.removed),
    group('changed', T('내용이 다름 · 업데이트하면 원본 내용이 됩니다', 'Different · an update takes the origin content'), cmp.changed),
    group('removed', T('이 사본에만 있음 · 업데이트하면 빠집니다', 'Only in this copy · an update removes it'), cmp.added))
  return h('div', { class: 'res-diffs' },
    group('added', T('이 사본에만 있음', 'Only in this copy'), cmp.added),
    group('changed', T('내용이 다름', 'Different'), cmp.changed),
    group('removed', T('검토 사본에만 있음', 'Only in the reviewed copy'), cmp.removed))
}

function openSkill(x) {
  const s = sheet({ title: x.name, target: T('이 PC의 스킬', 'Skill on this PC'), wide: true })
  let known, cmp
  // The list already compared this copy: its result is shown at once, unless the copy changed since.
  function take(next) {
    x = next
    known = originOf(x)
    cmp = known?.state === 'read' && known.revision === x.revision ? { ...known, against: 'origin' } : null
  }
  const again = (message, kind) => lookAgain(s, SK, loadSkills, x.name, (next, lost) => { take(next); show(lost ?? message, lost ? 'error' : kind) })
  s.onRefresh = async () => {
    const compared = !!cmp
    if (await again() && compared) await compare()
  }

  async function compare() {
    const r = await attempt(s, T('원본과 비교하는 중…', 'Comparing with the origin…'), () => ask('skills', 'compare', { name: x.name, revision: x.revision }))
    if (r.error) return isStale(r.error) && again(errorText(r.error), 'error')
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
        canUpdate() && (isEdited(x) || cmp.added.length) ? noteBox(T('이 PC에서 고친 내용은 원본 버전으로 바뀝니다. 업데이트 전에 검토 화면에서 다시 확인합니다.',
          'Edits made on this PC are replaced by the origin version. The update is reviewed before anything changes.'), 'warn') : null,
        cmp.against === 'installed' ? h('p', { class: 'small' }, T('원본이 기록되지 않아 마지막으로 검토한 사본과 비교했습니다. 이 PC의 내용은 켜져 있으면 자동으로 적용됩니다.',
          'There is no recorded origin, so it was compared with the last reviewed copy. What is on this PC applies automatically while it is on.')) : null,
        h('div', { class: 'actions' }, canUpdate() ? button(isEdited(x) && !isNewer(x) ? T('원본으로 되돌리기…', 'Restore from origin…') : T('원본으로 업데이트…', 'Update from origin…'), 'primary', () => {
          s.close()
          updateFrom([x], new Map([[x.name, cmp]]))
        }, { 'data-fk': 'skill-update' }) : null, button(T('다시 비교', 'Compare again'), 'quiet', compare, { 'data-fk': 'skill-compare' }))))
  }
  function show(message, kind) {
    const item = x // the one on show: its buttons are for that
    const state = skillBadges(x)
    if (isNewer(x)) state.push(badge(T('원본이 새로워짐', 'Origin is newer'), 'warn', newerText()))
    if (known?.state === 'missing') state.push(badge(T('원본 없음', 'Origin not found'), 'muted', T('원본 폴더가 옮겨졌거나 삭제됐습니다. 이 PC의 사본은 계속 쓸 수 있습니다.', 'The origin was moved or deleted. The copy on this PC keeps working.')))
    const use = gate(button(skillOn(x) ? T('끄기', 'Turn off') : T('켜기', 'Turn on'), skillOn(x) || canUpdate() ? '' : 'primary',
      () => { s.close(); toggleSkills([item], !item.enabled) }, { 'data-fk': 'skill-toggle' }),
      x.valid ? null : brokenSkill(x))
    s.show([
      x.description ? h('p', { class: 'sub' }, x.description) : null,
      facts([
        [T('사용', 'Use'), !x.valid ? T('사용 불가', 'Unusable') : x.enabled ? reach('skills', x) : T('꺼짐 · 어떤 연결에도 적용 안 됨', 'Off · applies to no connection')],
        [T('원본', 'Source'), originFull(x)],
        [T('상태', 'State'), state.length ? h('span', { class: 'res-badges' }, state) : cmp?.against !== 'origin' ? T('바뀐 것 없음', 'Unchanged') :
          cmp.same ? T('원본과 같음', 'Same as the origin') : T('원본과 다름', 'Different from the origin')],
      ]),
      !x.valid ? noteBox(brokenSkill(x) + ' ' + T('고친 뒤 새로고침하세요. 고칠 때까지 어떤 연결에서도 쓸 수 없습니다.',
        'Refresh after fixing it. No connection can use it until then.'), 'warn') : null,
      x.origin || x.libraryId ? compareSection() : x.link ? null : h('p', { class: 'small muted' }, T('원본 없이 이 PC에서 만든 폴더입니다.', 'A folder made on this PC, with no origin.')),
      copyFold(x, x.valid ? () => { s.close(); shareSkills([item]) } : null, 'skill-share'),
      techFold([[T('폴더', 'Folder'), mono(SK.list().root.replace(/[\\/]+$/, '') + '\\' + x.name)],
        [T('수정 번호', 'Revision'), mono(x.revision)], [T('보관함 사본', 'Library copy'), x.libraryId ? mono(x.libraryId) : null]]),
    ], [closeButton(s), spacer(),
      button([icon('trash', 16), T('제거…', 'Remove…')], 'small danger', () => { s.close(); removeSkills([item]) }, { 'data-fk': 'skill-remove' }),
      folderButton(x, T('폴더 열기', 'Open folder'), '', { 'data-fk': 'skill-folder' }),
      use])
    s.say(message ?? '', kind)
  }
  take(x)
  show()
  return s.closed
}

export const skills = {
  load: loadSkills,
  draw: drawSkills,
  isBusy: () => SK.acting || SK.toggling.size > 0,
}

// =====================================================================================
// MCP servers
// =====================================================================================

// tests: the last test of each server while this page is open (nothing is stored): { at, ok, count, tools, revision }.
// logins: the sign-in state last confirmed in the OAuth sheet, by server name.
const MC = { list: kept(async () => parseMcp(await ask('mcp', 'list', {}))), acting: false, filter: 'all', toggling: new Set(), tests: new Map(), logins: new Map() }
const mcpSearch = searchBox('mcp-search', () => drawMcpList())
const mcpList = h('div', { class: 'res-list' })

const homeFact = x => [homeLabel(), x.local ? homeName(x.ownHome) : null]

function parseMcp(v) {
  if (typeof v.file !== 'string' || !Array.isArray(v.items)) throw protocol()
  const items = v.items.filter(x => x && typeof x.name === 'string' && x.name && typeof x.revision === 'string' && x.revision)
    .map(x => ({ name: x.name, revision: x.revision, enabled: x.enabled === true, transport: x.transport === 'http' ? 'http' : x.transport === 'stdio' ? 'stdio' : str(x.transport),
      target: str(x.target), tools: strings(x.tools), libraryId: str(x.libraryId), changed: x.changed === true, valid: x.valid === true, oauth: str(x.oauth),
      namespace: str(x.namespace), clash: strings(x.clash).join(', '),
      ownHome: x.isolatedHome === false, local: typeof x.isolatedHome === 'boolean' }))
    .sort(byName)
  return { file: v.file, items }
}

const mcpRead = () => [T('MCP 서버 목록', 'the list of MCP servers'), MC.list]
// What is on this PC, for a connection that is given some of it by hand.
export const onThisPc = { skills: SK.list, mcp: MC.list, reads: () => [skillsRead(), mcpRead()] }

async function loadMcp({ poll = false } = {}) {
  if (poll && MC.acting) return
  await readAll([[mcpRead(), ...alsoRead()]], () => {
    announceSize('mcp', MC.list())
    drawMcp()
  })
  return ''
}
const reloadMcp = () => reread('mcp', loadMcp)

const lastTest = x => MC.tests.get(x.name) ?? null
const MCP_FILTERS = {
  all: () => true,
  on: x => x.enabled,
  off: x => !x.enabled,
  attention: x => !x.valid || x.clash || lastTest(x)?.ok === false,
}
function mcpShown() {
  const test = MCP_FILTERS[MC.filter] ?? MCP_FILTERS.all
  return MC.list().items.filter(x => test(x) && matches(mcpSearch.value, x.name, x.target, ...x.tools))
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
const clashText = x => T(`${x.clash}와(과) 네임스페이스(${x.namespace})가 같습니다. 이대로는 에이전트가 어느 것도 쓰지 못하며, 하나를 꺼도 마찬가지입니다. ‘편집… → 고급’의 JSON에서 한쪽의 "namespace"를 바꾸거나 한쪽을 제거하세요.`,
  `It has the same namespace (${x.namespace}) as ${x.clash}. As it is, agents can use none of these servers, even if one is turned off. Change the "namespace" of one of them in the JSON under “Edit… → Advanced”, or remove one.`)
const clashBadge = x => x.clash ? badge(T('네임스페이스 겹침: ', 'Same namespace: ') + x.clash, 'danger', clashText(x)) : null
// The full state, for the sheet.
function mcpStatus(x) {
  return h('span', { class: 'res-badges' },
    !x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger', brokenServer()) : null,
    clashBadge(x), x.changed ? changedBadge() : null)
}
// The row: what is known. A server nobody tested here says so.
function mcpRowStatus(x) {
  const t = lastTest(x), saved = MC.logins.get(x.name)
  const parts = [
    !x.valid ? badge(T('고쳐야 함', 'Needs a fix'), 'danger', brokenServer()) : null,
    clashBadge(x),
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
  render($('panel-mcp'), () => [
    panelHead(T('MCP 서버', 'MCP servers'), [
      button([icon('plus', 16), T('서버 추가…', 'Add server…')], 'primary', () => wizard({ skills: false, importing: false }, reloadMcp), { 'data-fk': 'mcp-add' }),
      button([glyph(IMPORT), T('가져오기…', 'Import…')], '', () => wizard({ skills: false, importing: true }, reloadMcp), { 'data-fk': 'mcp-import' }),
    ]),
    !MC.list() && MC.list.lost ? failed(T('MCP 서버 목록을 읽지 못했습니다', 'The MCP servers could not be read'), MC.list.lost) :
      !MC.list() ? h('p', { class: 'muted' }, T('불러오는 중…', 'Loading…')) :
      h('div', { class: 'stack' },
        syncNote('mcp'),
        MC.list().items.length ? mcpCard(MC.list()) : mcpEmpty(),
        advancedFold('mcp', reloadMcp)),
  ])
  if (MC.list()?.items.length) drawMcpList()
}

function mcpEmpty() {
  return h('div', { class: 'empty' }, h('h2', null, T('아직 MCP 서버가 없습니다', 'No MCP servers yet')),
    h('p', null, T('URL이나 실행 명령으로 추가하거나 다른 에이전트 환경에서 가져올 수 있습니다. 추가한 서버는 바로 켜져 자동으로 적용됩니다.',
      'Add one by URL or launch command, or import one from another agent environment. A server you add is on right away and applies automatically.')))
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
  if (!MC.list()) return
  render(mcpList, () => mcpTable(mcpShown()))
}

function onSwitch(x) {
  const pending = MC.toggling.has(x.name)
  const input = h('input', { type: 'checkbox', role: 'switch', checked: x.enabled, disabled: pending || MC.acting,
    'aria-label': T(`${x.name} 사용`, `Use ${x.name}`), 'data-fk': 'mcp-on:' + x.name, on: { change: event => toggle(x, event.target.checked) } })
  return h('label', { class: 'switch res-mini', title: T('켜면 따로 정한 연결을 빼고 자동으로 적용됩니다. 지금 실행하지는 않습니다.', 'When on, it applies automatically, except on connections with their own setting. Nothing runs now.') },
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
  if (!error) return outcome(enabled ? T(`✓ ${x.name}을(를) 켰습니다.`, `✓ Turned ${x.name} on.`) + ' ' + reached('mcp', MC.list().items.filter(i => i.name === x.name)) + ' ' + T('지금 실행하지는 않습니다.', 'Nothing runs now.') :
    T(`✓ ${x.name}을(를) 껐습니다. 모든 연결에서 빠집니다.`, `✓ Turned ${x.name} off. It is left out on every connection.`), true, MC.list)
  outcome(uncertain(error) ? T('변경 결과를 확인하지 못했습니다. 바뀌었을 수도 있으니 목록을 확인하세요.', 'The change could not be confirmed. It may have gone through; check the list.') :
    errorText(error), false, MC.list)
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
    inUse(x) ? liveText() : null].filter(Boolean) })
  if (!ok) return setNote(T('제거를 취소했습니다. 아무것도 바뀌지 않았습니다.', 'Removal cancelled. Nothing was changed.'))
  let error = null
  try { await runPanel(MC, T('제거하는 중…', 'Removing…'), () => ask('mcp', 'remove', { name: x.name, revision: x.revision })) } catch (e) { error = e }
  if (!error) MC.tests.delete(x.name)
  await reloadMcp()
  if (!error) return outcome(T(`✓ ${x.name}을(를) 제거했습니다.`, `✓ Removed ${x.name}.`), true, MC.list)
  outcome(uncertain(error) ? T('제거 결과를 확인하지 못했습니다. 제거됐을 수도 있으니 목록을 확인하세요.', 'The removal could not be confirmed. It may have been removed; check the list.') :
    errorText(error), false, MC.list)
}

function openServer(x) {
  const s = sheet({ title: x.name, target: T('이 PC의 MCP 서버', 'MCP server on this PC'), wide: true })
  const again = (message, kind) => lookAgain(s, MC, loadMcp, x.name, (next, lost) => { x = next; show(lost ?? message, lost ? 'error' : kind) })
  s.onRefresh = () => again()
  function show(message, kind) {
    const item = x // the one on show: its buttons are for that
    const t = lastTest(x)
    const tools = t && t.ok && t.revision === x.revision ? t.tools : x.tools
    s.show([
      facts([
        [T('방식', 'Type'), kindText(x)],
        [T('대상', 'Target'), h('span', { title: x.target }, shortTarget(x))],
        [T('사용', 'Use'), !x.enabled ? T('꺼짐 · 어떤 연결에도 적용 안 됨', 'Off · applies to no connection') :
          reach('mcp', x)],
        homeFact(x),
        [T('상태', 'Status'), mcpStatus(x)],
        [T('마지막 시험', 'Last test'), testText(x)],
        [T('로그인', 'Sign-in'), loginText(x)],
      ]),
      !x.valid ? noteBox(brokenServer() + ' ' + T('‘편집…’에서 고치세요.', 'Fix it with “Edit…”.'), 'warn') : null,
      x.clash ? noteBox(clashText(x), 'warn') : null,
      h('section', { class: 'sheet-section' }, h('h3', null, T('도구', 'Tools'), h('span', { class: 'count' }, ' ' + num(tools.length))),
        tools.length ? h('ul', { class: 'chips res-tool-list' }, tools.map(name => h('li', { class: 'badge muted mono' }, name))) :
          h('p', { class: 'small muted' }, T('알려진 도구가 없습니다. 시험하면 목록을 받습니다.', 'No tools known yet. A test gets the list.'))),
      copyFold(x, x.valid ? () => { s.close(); shareServer(item) } : null, 'mcp-share'),
      techFold([[T('대상', 'Target'), mono(x.target || '—')], [T('OAuth 별칭', 'OAuth alias'), x.oauth ? mono(x.oauth) : null],
        [T('수정 번호', 'Revision'), mono(x.revision)], [T('보관함 사본', 'Library copy'), x.libraryId ? mono(x.libraryId) : null],
        [T('설정 파일', 'Settings file'), mono(MC.list().file)]]),
    ], [closeButton(s), spacer(),
      button([icon('trash', 16), T('제거…', 'Remove…')], 'small danger', () => { s.close(); removeServer(item) }, { 'data-fk': 'mcp-remove' }),
      x.transport === 'http' ? button([icon('key', 16), T('로그인…', 'Sign in…')], '', () => { s.close(); login(item) }, { 'data-fk': 'mcp-login' }) : null,
      button(T('편집…', 'Edit…'), '', () => { s.close(); openEdit(item) }, { 'data-fk': 'mcp-edit' }),
      gate(button(T('시험…', 'Test…'), 'primary', () => test(item), { 'data-fk': 'mcp-test' }), x.valid ? null : T('설정을 고친 뒤 시험할 수 있습니다.', 'Fix the settings before testing.'))])
    s.say(message ?? T('시험은 확인한 뒤에만 실행합니다.', 'A test runs only after you confirm it.'), kind)
  }
  async function test(item) {
    if (!(await confirmBox(testConfirm(item)))) return s.say(T('시험을 취소했습니다. 아무것도 실행하지 않았습니다.', 'Test cancelled. Nothing was run.'))
    const r = await attempt(s, T('도구 목록을 받는 중…', 'Getting the tool list…'), () => runTest(item))
    if (r.error) return (isStale(r.error) ? again : show)(errorText(r.error), 'error')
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
  let mode = 'all', chosen = new Set(), known = [], jsonEdited = false, ownHome = false, shownArgs = ''
  const dirty = () => { try { return !!base && JSON.stringify(build()) !== original } catch { return true } }
  const s = sheet({ title: T('서버 설정', 'Server settings'), target: x.name, wide: true,
    guard: async () => !dirty() || discardBox() })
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

  const holds = config => { try { return !changes(config, build()).length } catch { return false } }
  // F5 keeps what is being changed. Once what is saved is something else than that and than before, only one of the two can be shown.
  const again = () => lookAgain(s, MC, loadMcp, x.name, next => dirty() && next.revision === x.revision ? s.say(keptText()) : read(next))

  async function read(next) {
    const r = await attempt(s, T('설정을 읽는 중…', 'Reading the settings…'), async () => {
      const v = await ask('mcp', 'get', { name: next.name, revision: next.revision })
      if (!plain(v.config)) throw protocol()
      return v.config
    })
    if (r.error) return loadFailed(s, again)
    const config = r.value
    if (dirty() && !holds(config)) {
      s.say('')
      if (!await discardBox(T('저장된 설정이 처음 읽은 것과 다릅니다. 다시 읽으면 고친 내용이 사라집니다.', 'The saved settings are not the ones you started from. Reading them again loses your changes.'))) return
    }
    x = next
    base = structuredClone(config)
    kind = config.app_sandbox === true ? 'sandbox' : typeof config.url === 'string' ? 'url' : typeof config.command === 'string' ? 'command' : x.transport === 'http' ? 'url' : 'command'
    program.value = str(config.command)
    args.value = Array.isArray(config.args) ? config.args.map(String).join('\n') : ''
    shownArgs = args.value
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
    s.onRefresh = again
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
      // An argument may be empty or have spaces around it: those that were there stay as they are.
      if (args.value !== shownArgs) {
        const had = new Set(base.args), list = args.value.split(/\r?\n/).map(a => had.has(a) ? a : a.trim()).filter(a => a || had.has(a))
        if (list.length || 'args' in base) next.args = list
      }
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
    render(toolsBox, () => [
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
          'Tests with the saved settings. If you changed the command or URL, save first.'))),
    ])
    if (mode === 'chosen' && known.length) drawChips()
  }

  function form() {
    // The parts are filled while the window is drawn, as that keeps the keyboard, the cursor and the place in all of it.
    s.show(() => {
      render(fields, kind === 'sandbox' ? h('p', { class: 'small' }, T('이 PC에서 실행 중인 AppSandbox에 로컬 연결 정보로 연결합니다. 여기서 정할 주소나 명령은 없습니다.',
        'Connects to the AppSandbox running on this PC with its local connection details. There is no address or command to set here.')) :
        kind === 'url' ? [field('URL', url, T('https://로 시작하는 MCP 주소', 'The MCP address, starting with https://')),
          field(T('OAuth 계정 별칭', 'OAuth account alias'), alias, T('OAuth 로그인이 필요할 때만. 비우면 로그인 없이 연결합니다.', 'Only when the server needs an OAuth sign-in. Leave empty to connect without one.'))] : [
          field(T('실행 파일', 'Program'), pathRow(program, 'program'), T('npx, uvx 같은 명령 이름이나 전체 경로', 'A command name such as npx or uvx, or a full path')),
          field(T('인자', 'Arguments'), args, T('한 줄에 하나씩', 'One per line')),
          field(T('작업 폴더', 'Folder'), pathRow(cwd, 'folder'), T('비우면 기본 폴더', 'Leave empty for the default')),
          field(homeLabel(), homeBox),
        ])
      if (kind === 'command') drawHome()
      render(advanced, h('summary', { 'data-fk': 'edit-advanced' }, T('고급: JSON으로 편집', 'Advanced: edit as JSON')), h('div', { class: 'fold-body stack' }, jsonState, json))
      drawJsonState()
      drawTools()
      syncJson()
      return [h('p', { class: 'sub' }, T('저장해도 서버를 실행하지 않습니다.', 'Saving does not start the server.'),
        ' ', badge(kind === 'sandbox' ? 'AppSandbox' : kindText({ transport: kind === 'url' ? 'http' : 'stdio' }), 'muted')),
      h('section', { class: 'sheet-section' }, h('h3', null, kind === 'command' ? T('실행', 'Launch') : T('연결', 'Connection')), fields),
      h('section', { class: 'sheet-section' }, h('h3', null, T('도구', 'Tools')), toolsBox),
      advanced,
      inUse(x) ? noteBox(liveText(), 'info') : null]
    }, [closeButton(s), spacer(), button(T('저장…', 'Save…'), 'primary', save, { 'data-fk': 'edit-save' })])
    s.say('')
  }

  async function discover() {
    if (!(await confirmBox(testConfirm(x)))) return s.say(T('시험을 취소했습니다. 아무것도 실행하지 않았습니다.', 'Test cancelled. Nothing was run.'))
    const r = await attempt(s, T('도구 목록을 받는 중…', 'Getting the tool list…'), () => runTest(x), true)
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
      body: [facts(list), T('설정 파일을 바꾸고 이 서버를 쓰는 연결에 다시 맞춥니다. 서버는 실행하지 않습니다.', 'Changes the settings file and syncs the connections that use this server again. The server is not started.'), inUse(x) ? liveText() : null].filter(Boolean) })
    if (!ok) return s.say(T('저장을 취소했습니다. 고친 내용은 그대로 있습니다.', 'Save cancelled. Your edits are still here.'))
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), () => ask('mcp', 'save', { name: x.name, revision: x.revision, config: next }).catch(error => {
      if (isStale(error)) error.message = T('읽은 뒤 설정 파일이 바뀌어 저장하지 않았습니다.', 'Not saved: the settings file changed after it was read.')
      throw error
    }))
    if (!r.error) {
      original = JSON.stringify(next)
      jsonEdited = false
      base = structuredClone(next)
      s.close(true)
      return
    }
    if (!unsettled(s, r.error) && isStale(r.error)) s.say(errorText(r.error) + ' ' + T('고친 내용을 복사해 두고 F5를 눌러 다시 읽으세요.', 'Copy your edits, then press F5 to read it again.'), 'error')
  }

  read(x)
  const saved = await s.closed
  if (saved === true) {
    await reloadMcp()
    outcome(x.enabled ? T('✓ 저장했습니다. 이 서버를 쓰는 연결에 자동으로 다시 맞춥니다. 서버는 실행하지 않았습니다.', '✓ Saved. The connections that use it are synced again automatically. The server was not started.') :
      T('✓ 저장했습니다. 서버는 꺼져 있고 실행하지 않았습니다.', '✓ Saved. The server is off and was not started.'), true, MC.list)
  } else if (s.result === undefined) reloadMcp()
  return saved
}

export const mcp = {
  load: loadMcp,
  draw: drawMcp,
  isBusy: () => MC.acting || MC.toggling.size > 0,
}
