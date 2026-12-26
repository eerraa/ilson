// Connections and access: the connection list and, for one connection, its scope, agent grants and tools.
// This screen only reads. Every change opens a sheet that reviews it first and applies the reviewed revision.
import { T, num, count, clock, left } from './i18n.js'
import { call, ApiError } from './api.js'
import { $, h, render, button, gate, icon, noteBox, facts, go, sheet, busy, setNote, setStamp, modalOpen } from './dom.js'
import { OperatorError, parseInventory, errorText, isUninitialized, uninitializedText, stateText, stateTone, statusTone, statusText,
  summary, actual, rightsText, grantStatusText, runningText, order, within, samePath, relativePath, commandsText, allowedText,
  forever, leftText, untilOffText, sandboxText, approvalText, sandboxTone, policyEffects, waitingText } from './model.js'
import { readWaiting, waitingOf } from './server.js'
import { details, openEnrollment, openScope, openRename, openDelete, closeButton, driveBadge } from './connection.js'
import { openGrant, openRenew, openRetire } from './grant.js'
import { openCatalog, openWizard } from './catalog.js'
import { openLibrary } from './library.js'
import { openTrust } from './trust.js'
import { openSync, syncTitle, syncedText, customText, manualSyncText } from './sync.js'
import { openPolicy, instructionsUnsent } from './policy.js'
import { openApprovals } from './approvals.js'
import { openGuidance } from './guidance.js'
import { openSent } from './sent.js'

let rows = null, listError = null
let selected = null, wanted = null
let detail = null, detailError = null, detailLoading = false
let sub = 'grants', byFolder = false, showEnded = false, toolKind = 'catalogs'
let sequence = 0, opening = false
// Per connection: whether the advanced (manual grants) section is open. Unset means the default for its state.
const advanced = new Map()
// This PC's own skills and MCP servers, read when the Skills & MCP tab opens. state: 'idle' | 'loading' | 'ready' | 'failed'.
// picked: local skill names checked for sharing; server: the local MCP server chosen.
const local = { state: 'idle', skills: null, mcp: null, skillsError: '', mcpError: '', picked: new Set(), server: null }

const WHY = {
  revoked: () => T('사용이 종료된 연결입니다. 기록을 보거나 삭제만 할 수 있습니다.', 'This connection has ended. Its record can only be viewed or deleted.'),
  inactive: () => T('클라이언트 로그인이 끝나지 않은 연결입니다. 로그인 후 새로고침(F5)하세요.',
    'The client has not finished signing in on this connection. Refresh (F5) after it signs in.'),
  noFolders: () => T('허용 폴더가 없습니다. ‘폴더·권한 편집…’에서 폴더를 추가하세요.', 'There are no allowed folders. Add one in “Edit folders and access…”.'),
  forever: () => T('직접 해제할 때까지 유지되는 권한이라 기간을 재설정하지 않습니다.', 'This grant lasts until you turn it off, so there is no period to reset.'),
  masked: () => T('이름이 가려진 작업자는 CLI에서 관리하세요.', 'Manage agents with masked names in the CLI.'),
  ended: () => T('종료된 권한은 다시 쓸 수 없습니다.', 'An ended grant cannot be used again.'),
  blocked: () => T('차단된 권한은 기간을 재설정할 수 없습니다. ‘편집…’이나 ‘회수…’를 쓰세요.', 'A blocked grant\'s period cannot be reset. Use “Edit…” or “Retire…”.'),
  noDetail: () => T('연결 상세를 읽지 못했습니다. 새로고침(F5)하세요.', 'The connection details could not be read. Refresh (F5).'),
  tools: () => T('명령 범위가 지정 프로그램 또는 전체 명령인 연결에서만 씁니다. ‘폴더·권한 편집…’에서 바꿀 수 있습니다.',
    'Only for connections whose command limit is named programs or all commands. Change it in “Edit folders and access…”.'),
  maskedTool: () => T('가려진 이름은 CLI에서 관리하세요.', 'Manage masked names in the CLI.'),
  policy: () => T('에이전트 정책이 켜져 있어 수동 권한은 일시 중지됐습니다. 정책에서 바꾸거나, 정책을 끈 뒤 쓰세요.',
    'The agent policy is on, so manual grants are paused. Change the policy, or turn it off first.'),
  policyAgent: () => T('에이전트 정책의 작업자입니다. ‘정책 편집…’에서 바꾸거나 끄세요.', 'This is the agent policy\'s agent. Change or turn it off in “Edit policy…”.'),
}
// Manual grant and scope changes would not take effect while the policy is on: they stay closed until it is off.
const manualWhy = c => c.policy ? WHY.policy() : null
const isPolicyAgent = (c, g) => !!c.policy?.agent && g.agent === c.policy.agent
// A grant the policy holds back. The server's list when the details carry one, otherwise every other grant in use.
const isPaused = (c, g) => !!c.policy && !isPolicyAgent(c, g) && (c.paused ? c.paused.includes(g.agent) : g.code === 'issued')
const listFailed = () => T('연결 목록을 읽지 못했습니다. 데이터 폴더가 아직 준비되지 않았다면 설정 화면에서 공개 주소를 정하고 개요 화면에서 서버를 시작하세요. 그 밖에는 잠시 뒤 다시 시도하세요.',
  'The connection list could not be read. If the data folder is not set up yet, set the public address under Settings and start the server on Overview. Otherwise try again in a moment.')

// Select this connection on the next load (after an approval, or from another screen).
export const want = key => { wanted = key }

// ---------- loading ----------

export async function load() {
  const seq = ++sequence
  let list
  try { list = parseInventory(await call('inventory')) }
  catch (error) {
    if (seq !== sequence) return
    rows = null
    listError = error
    detail = detailError = null
    draw()
    // The host reports a failed command only as "operation_failed": say what probably went wrong.
    throw error instanceof ApiError && error.kind === 'server' ? new OperatorError(listFailed()) : error
  }
  if (seq !== sequence) return
  rows = list
  listError = null
  // Asked for by key (another screen, an approval). A deleted or vanished connection falls back to the first in the list.
  if (wanted && rows.some(r => r.key === wanted)) selected = wanted
  wanted = null
  if (!rows.some(r => r.key === selected)) selected = fallback()
  await Promise.all([readDetail(seq), readWaiting()])
  if (seq !== sequence) return
  draw()
  return rows.length ? T('모든 변경은 검토한 뒤 적용합니다.', 'Every change is reviewed before it applies.') :
    T('아직 연결이 없습니다.', 'No connections yet.')
}

async function readDetail(seq) {
  detail = detailError = null
  if (!selected) return
  detailLoading = true
  try {
    const value = await details(selected)
    if (seq === sequence) detail = value
  } catch (error) {
    if (seq === sequence) detailError = error
  } finally {
    if (seq === sequence) detailLoading = false
  }
}

async function choose(key) {
  if (key === selected && (detail || detailLoading)) return
  selected = key
  const seq = ++sequence
  detail = detailError = null
  detailLoading = true
  draw()
  busy(true)
  try { await readDetail(seq) } finally { busy(false) }
  if (seq !== sequence) return
  draw()
}

// Every connection is listed, in use first. The one to select when the current choice is gone: the first in that order.
const stateOrder = c => c.active ? 0 : c.revoked ? 2 : 1
const sortedRows = () => (rows ?? []).map((c, i) => ({ c, i })).sort((a, b) => stateOrder(a.c) - stateOrder(b.c) || a.i - b.i).map(x => x.c)
const fallback = () => sortedRows()[0]?.key ?? null

const countOf = value => Number.isSafeInteger(value) && value >= 0 ? value : null

// Reload after a sheet closes: what it changed, or what changed meanwhile, shows at once.
async function reload() {
  busy(true)
  try {
    const text = await load()
    if (text) setStamp(true)
  } catch (error) {
    setStamp(false)
    setNote(errorText(error), 'error')
  } finally { busy(false) }
}

async function open(action) {
  if (opening) return
  opening = true
  try { await action() } finally {
    opening = false
    await reload()
  }
}

// A sheet may end with { grant: label }: the owner registered a catalog and goes on to grant it.
async function grantAfter(key, result) {
  if (!result?.grant) return
  await load().catch(() => {})
  const c = detail?.key === key ? detail : rows?.find(r => r.key === key)
  if (c?.policy) setNote(T('카탈로그를 고정했습니다. 에이전트 정책이 켜져 있어 수동 권한은 부여하지 않습니다.',
    'The catalog is pinned. The agent policy is on, so no manual grant is made.'), 'ok')
  else if (c?.active && c.hasFolders) await openGrant(key, { catalog: result.grant })
  else setNote(T('카탈로그를 고정했지만 지금은 권한을 부여할 수 없습니다. 연결 상태와 허용 폴더를 확인하세요.',
    'The catalog is pinned, but access cannot be granted now. Check the connection state and the allowed folders.'), 'error')
}

const act = {
  enroll: () => open(async () => {
    const result = await openEnrollment()
    if (result?.approved) wanted = result.approved
  }),
  grant: (key, options) => open(() => openGrant(key, options)),
  change: (key, agent) => open(() => openGrant(key, { existing: agent })),
  // Same-ID edit of one grant's folder and access (grant.js).
  edit: (key, agent) => open(() => openGrant(key, { edit: agent })),
  renew: (key, agent) => open(() => openRenew(key, agent)),
  retire: (key, agent) => open(() => openRetire(key, agent)),
  // options.full: open with the full-access switch already turned on (true) or off (false); it still needs review.
  scope: (key, options) => open(() => openScope(key, options)),
  rename: key => open(() => openRename(key)),
  // Delete: the only way to end a connection here. Reviewed first; the list is read again afterwards.
  delete: async key => {
    let result
    await open(async () => { result = await openDelete(key) })
    if (result?.deleted) advanced.delete(result.deleted)
    if (result?.deleted) setNote(result.cleanupPending ? T('연결을 삭제했습니다. 작업 기록 일부는 실행 중이던 작업자가 끝나면 자동으로 정리됩니다.',
      'The connection was deleted. Some task records are cleaned up automatically once the running workers end.') :
      T('연결을 삭제했습니다. 작업 폴더의 파일은 그대로입니다.', 'The connection was deleted. Files in the work folders are unchanged.'), 'ok')
  },
  catalog: (key, mode, label) => open(async () => grantAfter(key, await openCatalog(key, mode, { label }))),
  wizard: (key, options) => open(async () => grantAfter(key, await openWizard(key, options))),
  // Reviews items from this PC into a reviewed copy; the lists are read again afterwards (copies change libraryId).
  share: (key, options) => open(async () => {
    const result = await openWizard(key, options)
    local.state = 'idle'
    if (result?.grant) { local.picked.clear(); local.server = null }
    await grantAfter(key, result)
  }),
  // Without a connection the library only lists and removes; registering needs the selected connection.
  library: key => open(async () => {
    const result = await openLibrary(key ?? null)
    if (key) await grantAfter(key, result)
  }),
  // The agent policy editor; options.off opens straight on the review for turning it off.
  policy: (key, options) => open(() => openPolicy(key, options)),
  approvals: key => open(() => openApprovals(key)),
  // Project instructions (AGENTS.md) waiting for a decision; separate from file and command access.
  guidance: key => open(() => openGuidance(key)),
  // Per-connection skills, MCP and harness (advanced; the default follows the global settings).
  sync: (key, options) => open(() => openSync(key, options)),
  sent: key => open(() => openSent(key)),
  trust: (key, options) => open(() => openTrust(key, options)),
  revision: (key, label) => open(async () => {
    const skills = await chooseKind(label)
    if (skills !== undefined) await grantAfter(key, await openWizard(key, { skills, revisionOf: label }))
  }),
}

// The inventory does not say whether a catalog holds MCP tools or skills: the owner picks.
function chooseKind(label) {
  const s = sheet({ title: T('수정본 준비', 'Prepare revision') })
  s.target('catalog-' + label)
  const option = (title, text, skills) => h('button', { type: 'button', class: 'option', on: { click: () => s.close(skills) } },
    h('span', null, h('span', { class: 'option-title' }, title), h('span', { class: 'option-text' }, text)))
  s.show([h('p', { class: 'sub' }, T('이 카탈로그에 든 것을 고르세요. 목록에는 MCP 도구인지 스킬인지 표시되지 않습니다.',
    'Choose what this catalog holds. The list does not say whether it holds MCP tools or skills.')),
  h('div', { class: 'option-list' },
    option(T('MCP 카탈로그 수정본…', 'MCP catalog revision…'), T('stdio 또는 Streamable HTTP 서버의 도구', 'Tools of a stdio or Streamable HTTP server'), false),
    option(T('스킬 카탈로그 수정본…', 'Skill catalog revision…'), T('스킬 폴더의 문서와 자료', 'Documents and files of a skills folder'), true))],
  [closeButton(s)])
  return s.closed
}

// ---------- drawing ----------

export function draw() {
  render($('panel-access'),
    h('div', { class: 'panel-head' },
      h('div', null, h('h1', null, T('연결과 권한', 'Connections and access')),
        h('p', { class: 'lede' }, T('연결마다 에이전트 정책을 켜면 됩니다. 스킬·MCP·하네스는 이 PC의 전체 설정과 동기화됩니다.',
          'Turn on the agent policy for each connection. Skills, MCP and the harness sync with this PC\'s global settings.'))),
      h('div', { class: 'actions' },
        button([icon('plus'), T('새 연결 받기…', 'Accept a connection…')], '', act.enroll,
          { 'data-fk': 'enroll', title: T('신규 연결을 5분간 받고 로그인 코드로 승인합니다.', 'Accepts new connections for 5 minutes and approves one by its sign-in code.') }))),
    listError ? failure() : !rows ? h('p', { class: 'muted' }, T('불러오는 중…', 'Loading…')) : !rows.length ? first() :
      h('div', { class: 'split' }, listCard(), detailCard()))
  watchPending()
}

// ---------- pending approval requests ----------

// While the selected connection has a policy, its count of pending approval requests is read every few seconds.
// Like the shell's own polls it skips while a sheet is open, the screen or tab is hidden, or nobody has touched the
// page for a while, so a tab left alone does not keep the manager session open.
const PENDING_PERIOD = 6000, QUIET = 10 * 60000
let pendingTimer = null, pendingKey = null, pendingBusy = false, lastInput = Date.now()
for (const type of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(type, () => { lastInput = Date.now() }, { capture: true, passive: true })

function watchPending() {
  const key = detail?.active && detail.policy ? detail.key : null
  if (key === pendingKey) return
  clearInterval(pendingTimer)
  pendingTimer = null
  pendingKey = key
  if (key) pendingTimer = setInterval(pollPending, PENDING_PERIOD)
}

async function pollPending() {
  const key = pendingKey
  if (!key || pendingBusy || opening || modalOpen() || $('panel-access')?.hidden || document.visibilityState !== 'visible' ||
    Date.now() - lastInput > QUIET) return
  pendingBusy = true
  try {
    const v = await call('connection', 'inspect', { action: 'policy', key })
    if (!v || v.status !== 'ok' || key !== pendingKey || detail?.key !== key) return
    // The policy was turned off or changed elsewhere: read everything again.
    if (v.policy === null || (v.policy?.agent ?? null) !== (detail.policy?.agent ?? null)) return void reload()
    const n = Number.isInteger(v.pending) && v.pending >= 0 ? v.pending : null
    const guidance = countOf(v.guidancePending)
    if (n === detail.pending && guidance === countOf(detail.guidancePending)) return
    detail.guidancePending = guidance
    readWaiting()
    const before = detail.pending ?? 0
    detail.pending = n
    if (Array.isArray(v.paused)) detail.paused = v.paused.filter(x => typeof x === 'string')
    draw()
    if (n && n > before) setNote(T(`승인 요청 ${num(n)}건이 기다리고 있습니다. ‘승인 요청’에서 처리하세요.`,
      `${count(n, 'approval request is', 'approval requests are')} waiting. Handle them under Approval requests.`))
  } catch { /* A refresh, or the next poll, reports problems. */ } finally { pendingBusy = false }
}

function failure() {
  return h('div', { class: 'empty' },
    h('h2', null, T('연결 목록을 읽지 못했습니다', 'The connection list could not be read')),
    h('p', null, isUninitialized(listError) ? uninitializedText() : errorText(listError, listFailed())),
    h('div', { class: 'actions' }, button(T('다시 시도', 'Try again'), 'primary', reload, { 'data-fk': 'retry' }),
      button(T('개요 열기', 'Open Overview'), '', () => go('server')), button(T('설정 열기', 'Open Settings'), '', () => go('settings'))))
}

function first() {
  return h('section', { class: 'card', 'aria-labelledby': 'first-h' },
    h('h2', { id: 'first-h' }, T('첫 연결 만들기', 'Make the first connection')),
    h('ol', { class: 'steps' },
      h('li', null, T('설정에서 공개 주소 설정 · 개요에서 서버 시작', 'Set the public address under Settings · start the server on Overview')),
      h('li', null, T('클라이언트에 MCP 주소 등록 · 로그인 시작', 'Add the MCP address to the client, start signing in')),
      h('li', null, T('‘새 연결 받기…’에서 코드 입력 · 리디렉션 대상과 허용 범위 확인 후 승인',
        'In “Accept a connection…”: enter the code, check the redirect target and scope, approve')),
      h('li', null, T('에이전트 정책 확인 · 스킬·MCP·하네스는 전체 설정과 자동 동기화', 'Check the agent policy · skills, MCP and the harness sync with the global settings'))),
    h('div', { class: 'actions gap-top' }, button(T('설정 열기', 'Open Settings'), '', () => go('settings')), button(T('개요 열기', 'Open Overview'), '', () => go('server')),
      button([icon('plus'), T('새 연결 받기…', 'Accept a connection…')], 'primary', act.enroll)),
    // Advanced, for manual grants: the reviewed-copy library and its wizards work without a connection.
    h('details', { class: 'first-advanced gap-top' },
      h('summary', { 'data-fk': 'first-advanced' }, T('고급 · 수동 권한용 카탈로그', 'Advanced · catalogs for manual grants')),
      h('p', { class: 'small' }, T('수동 권한 작업자에게 줄 스킬과 MCP 사본을 미리 검토해 둘 수 있습니다. 에이전트 정책을 쓰면 필요 없습니다.',
        'Review skill and MCP copies ahead for manually granted agents. Not needed with the agent policy.')),
      h('div', { class: 'actions gap-top-sm' },
        button([icon('plus'), T('MCP 추가…', 'Add MCP…')], 'small', () => open(() => openWizard(null, {})), { 'data-fk': 'first-mcp' }),
        button([icon('plus'), T('스킬 추가…', 'Add skills…')], 'small', () => open(() => openWizard(null, { skills: true })), { 'data-fk': 'first-skills' }),
        button(T('검토한 사본…', 'Reviewed copies…'), 'small quiet', () => act.library(null), { 'data-fk': 'library' }))))
}

const deleteTitle = () => T('연결과 전용 기록을 영구히 삭제합니다. 작업 폴더의 파일은 그대로입니다. 검토한 뒤 적용됩니다.',
  'Deletes the connection and its own records for good. Files in the work folders stay. Applies after review.')

// What waits for the owner on a connection that is not on show, too.
const waitingLine = w => w && (w.approvals || w.instructions) ? h('span', { class: 'conn-waiting', 'data-fk': 'conn-waiting:' + w.key },
  ['approvals', 'instructions'].map(kind => w[kind] ? h('span', { class: 'badge ' + (kind === 'approvals' ? 'warn' : 'muted') }, waitingText(kind, w[kind])) : null)) : null

// Every connection, in use first. Each row selects on click; its delete link sits beside it, not inside it.
function listCard() {
  const sorted = sortedRows()
  return h('section', { class: 'card', 'aria-labelledby': 'conn-h' },
    h('h2', { id: 'conn-h' }, T('연결 목록', 'Connections'), h('span', { class: 'count', 'data-fk': 'conn-count' }, num(sorted.length))),
    h('ul', { class: 'conn-list list-plain' }, sorted.map(c => {
      const inUse = c.grants.filter(g => g.code === 'issued').length
      return h('li', { class: 'conn-item' + (c.active ? '' : ' conn-off') },
        h('button', { type: 'button', class: 'conn', 'aria-current': c.key === selected ? 'true' : 'false', 'data-fk': 'conn:' + c.key,
          on: { click: () => choose(c.key) } },
        h('span', { class: 'conn-top' }, h('span', { class: 'conn-name' }, c.label), h('span', { class: 'badge ' + stateTone(c.state) }, stateText(c.state))),
        h('span', { class: 'conn-meta' }, c.active && c.sandbox ? T(`에이전트 정책 · ${sandboxText(c.sandbox)}`, `Agent policy · ${sandboxText(c.sandbox)}`) : c.active ? T(`사용 중 작업자 ${num(inUse)}명  ·  ${commandsText(c.commands)}`, `${count(inUse, 'agent', 'agents')} in use  ·  ${commandsText(c.commands)}`) :
          c.revoked ? T('사용 종료 · 기록만 남음', 'Ended · record only') : T('로그인 대기', 'Waiting for sign-in')),
        waitingLine(waitingOf(c.key)),
        h('span', { class: 'conn-meta mono' }, c.key)),
        h('button', { type: 'button', class: 'conn-delete', 'data-fk': 'delete:' + c.key, title: deleteTitle(),
          'aria-label': T(`${c.label} 연결 삭제…`, `Delete connection ${c.label}…`), on: { click: () => act.delete(c.key) } },
        T('삭제…', 'Delete…')))
    })))
}

// Why connection-wide changes are unavailable, or null.
const baseWhy = c => c.revoked ? WHY.revoked() : !c.active ? WHY.inactive() : null

function detailCard() {
  const row = rows.find(r => r.key === selected)
  if (!row) return h('section', { class: 'card' }, h('p', { class: 'muted' }, T('연결을 선택하세요.', 'Select a connection.')))
  const c = detail ?? row
  const base = baseWhy(c)
  return h('section', { class: 'card', 'aria-labelledby': 'detail-h' },
    h('div', { class: 'detail-head' },
      h('h2', { id: 'detail-h' }, h('span', { class: 'detail-name' }, c.label), h('span', { class: 'badge ' + stateTone(c.state) }, stateText(c.state))),
      button([icon('trash'), T('연결 삭제…', 'Delete connection…')], 'danger', () => act.delete(c.key), { 'data-fk': 'delete', title: deleteTitle() })),
    facts([
      [T('연결 키', 'Connection key'), h('span', { class: 'mono' }, c.key)],
      [T('클라이언트', 'Client'), detail?.client && detail.client !== '—' ? detail.client : null],
      // Both are about manual grants, which are paused while the policy is on.
      ...(c.policy || c.sandbox ? [] : [[T('허용 범위 (상한)', 'Scope (upper limit)'), summary(c)], [T('실제 부여', 'Actually granted'), actual(c)]]),
    ]),
    detailLoading ? h('p', { class: 'small gap-top-sm' }, T('연결 상세를 확인하는 중…', 'Checking the connection details…')) : null,
    detailError ? noteBox(errorText(detailError, WHY.noDetail()), 'danger gap-top') : null,
    policyCard(c, base),
    syncRow(c, base),
    c.revoked ? null : h('div', { class: 'actions gap-top' },
      button(T('이름 변경…', 'Rename…'), '', () => act.rename(c.key), { 'data-fk': 'rename' })),
    base ? h('p', { class: 'why' }, base) : null,
    advancedSection(c, base))
}

// ----- skills, MCP and harness -----

// One compact row: by default everything follows this PC's global settings. Changing one connection is advanced.
function syncRow(c, base) {
  if (c.revoked) return null
  const custom = c.syncCustom
  const state = c.policy === null && !custom ? T('정책 꺼짐', 'Policy off') : custom === true ? customText() : custom === false ? syncedText() :
    detailLoading ? T('확인 중…', 'Checking…') : T('상태 미확인', 'State unknown')
  return h('section', { class: 'sync-row' + (custom ? ' custom' : ''), 'aria-labelledby': 'sync-row-h', 'data-fk': 'sync-row',
    'data-sync': custom === true ? 'custom' : custom === false ? 'synced' : 'unknown' },
  h('span', { class: 'sync-copy' },
    h('strong', { id: 'sync-row-h' }, syncTitle()),
    h('span', { class: 'small' },
      c.harness === undefined ? null : h('strong', null, T('지금: ', 'Now: '), c.harness ? T('하네스 사용', 'uses the harness') : T('도구만', 'tools only'), '. '),
      c.policy === null ? T('에이전트 정책이 꺼져 있어 스킬과 MCP는 받지 않습니다.', 'The agent policy is off, so it gets no skills or MCP servers.') :
        custom ? T('이 연결에만 예외가 있습니다. 나머지는 전체 설정을 따릅니다.', 'This connection has exceptions. The rest follows the global settings.') :
          T('켜 둔 스킬과 MCP를 모두 받습니다.', 'It gets every skill and MCP server that is on.'))),
  h('span', { class: 'badge ' + (custom ? 'warn' : custom === false && c.policy !== null ? 'ok' : 'muted') }, state),
  gate(button(T('연결별 설정…', 'Per-connection settings…'), 'small quiet', () => act.sync(c.key, { manual: c.policy === null }), { 'data-fk': 'sync-open',
    title: T('고급: 이 연결만 스킬·MCP를 빼거나 하네스를 따로 정합니다. 검토한 뒤 적용됩니다.',
      'Advanced: leave out skills or MCP, or set the harness, for this connection only. Applies after review.') }), base),
  gate(button(T('받는 내용 보기…', 'See what it receives…'), 'small quiet', () => act.sent(c.key), { 'data-fk': 'sent-open',
    title: T('일손이 이 연결에 보내는 글을 그대로 봅니다.', 'Shows the exact text Ilson sends to this connection.') }), base))
}

// ----- agent policy -----

// The primary way to give a connection access: its current policy at a glance, the editor, and pending approvals.
function policyCard(c, base) {
  if (c.revoked) return null
  const head = (badge, ...rest) => h('div', { class: 'policy-card-head' },
    h('h3', { id: 'policy-card-h' }, T('에이전트 정책', 'Agent policy')), badge, ...rest)
  if (c.policy === undefined) {
    // Unknown until the details are read; an older Ilson that does not report a policy shows no card.
    if (!detailLoading || detail) return null
    return h('section', { class: 'policy-card off', 'aria-labelledby': 'policy-card-h', 'aria-busy': 'true' },
      head(null), h('p', { class: 'sub' }, T('정책을 확인하는 중…', 'Checking the policy…')))
  }
  if (!c.policy) return h('section', { class: 'policy-card off', 'aria-labelledby': 'policy-card-h', 'data-fk': 'policy-card' },
    head(h('span', { class: 'badge muted' }, T('꺼짐', 'Off'))),
    h('p', { class: 'sub' }, T('이 연결이 할 수 있는 일을 한 번에 정합니다. 기본은 전체 접근이며, 이 연결의 첫 허용 폴더에서 시작하고 작업자 ID는 자동으로 정해집니다. 검토 화면에서 위험을 확인한 뒤 켭니다.',
      'Sets what this connection may do in one place. It starts at full access from this connection\'s first allowed folder, and the agent ID is chosen automatically. You check the risk on the review before it turns on.')),
    h('div', { class: 'actions' },
      gate(button(T('정책 켜기…', 'Turn on policy…'), 'primary', () => act.policy(c.key), { 'data-fk': 'policy-open',
        title: T('방식과 기본 작업 폴더를 확인하고 검토한 뒤 켭니다. 켜 있는 동안 다른 수동 권한은 일시 중지됩니다.',
          'Check the mode and the default work folder, review, then turn it on. Other manual grants are paused while it is on.') }), base)))
  const p = c.policy
  const full = p.sandbox === 'danger-full-access'
  const trusted = p.projects.filter(x => x.trusted).length
  const paused = c.grants.filter(g => g.code !== 'ended' && isPaused(c, g)).length
  const e = policyEffects(p.sandbox, p.approval)
  const n = c.pending
  const tag = (k, v, props) => h('li', null, h('span', { class: 'policy-tag', ...props }, h('span', { class: 'k' }, k), v))
  const note = [
    e.commands === 'ask' && !full ? T('명령은 작업 폴더 안에서도 승인 후 실행됩니다.', 'Commands run only after approval, even inside the work folders.') :
      e.commands === 'refuse' ? T('명령은 실행하지 않습니다.', 'Commands are refused.') : null,
    paused ? T(`수동 권한 ${num(paused)}건 일시 중지.`, `${count(paused, 'manual grant', 'manual grants')} paused.`) : null,
    c.harness === false && (trusted || c.guidancePending) ? instructionsUnsent() : null].filter(Boolean).join('  ')
  const pendingLabel = n === null ? T('승인 요청', 'Approval requests') : n ? waitingText('approvals', n) :
    T('승인 요청 없음', 'No approval requests')
  const g = countOf(c.guidancePending)
  const guidanceName = T('프로젝트 지침 (AGENTS.md)', 'Project instructions (AGENTS.md)')
  const guidanceLabel = g ? guidanceName + ' · ' + waitingText('instructions', g) : guidanceName
  return h('section', { class: 'policy-card' + (full ? ' full' : ''), 'aria-labelledby': 'policy-card-h', 'data-fk': 'policy-card' },
    head(h('span', { class: 'badge ok' }, T('켜짐', 'On')), h('span', { class: 'small' }, untilOffText())),
    h('ul', { class: 'policy-tags', 'aria-label': T('현재 정책', 'Current policy') },
      tag(T('실행 권한', 'Execution permissions'), h('span', { class: 'badge ' + sandboxTone(p.sandbox) }, sandboxText(p.sandbox))),
      tag(T('승인', 'Approvals'), approvalText(p.approval)),
      tag(T('기본 폴더', 'Default folder'), [h('span', { class: 'mono' }, p.projects[0]?.path ?? '—'),
        p.projects.length > 1 ? T(` 외 ${num(p.projects.length - 1)}개`, ` + ${num(p.projects.length - 1)}`) : null]),
      trusted ? tag(T('지침 자동 적용', 'Automatic instructions'), c.harness === false ? num(trusted) + T(' · 보내지 않음', ' · not sent') : num(trusted)) : null,
      p.agent ? tag(T('작업자', 'Agent'), h('span', { class: 'mono' }, p.agent)) : null),
    note ? h('p', { class: 'small' }, note) : null,
    h('div', { class: 'actions' },
      gate(button(T('정책 편집…', 'Edit policy…'), 'primary', () => act.policy(c.key), { 'data-fk': 'policy-open',
        title: T('작업 폴더, 지침 자동 적용, 실행 권한과 승인 방식을 바꿉니다. 검토한 뒤 적용됩니다.',
          'Changes the work folders, automatic instructions, execution permissions and approval mode. Applies after review.') }), base),
      gate(button([T('승인 요청', 'Approval requests'), n === null ? null : h('span', { class: 'pending-count' + (n ? '' : ' zero'), 'aria-hidden': 'true' }, num(n))],
        'pending' + (n ? '' : ' quiet'), () => act.approvals(c.key), { 'data-fk': 'approvals', 'aria-label': pendingLabel,
          title: T('클라이언트가 기다리는 승인 요청을 보고 허용하거나 거부합니다.', 'Shows the requests the client is waiting on, to allow or refuse them.') }), base),
      gate(button([guidanceName, g ? h('span', { class: 'pending-count', 'aria-hidden': 'true' }, num(g)) : null],
        'pending' + (g ? '' : ' quiet'), () => act.guidance(c.key), { 'data-fk': 'guidance', 'data-pending': g === null ? 'unknown' : String(g), 'aria-label': guidanceLabel,
          title: T('작업 폴더의 AGENTS.md를 읽어 보고 클라이언트에 보낼지 정합니다. 파일·명령 권한과는 별개입니다.',
            'Read the AGENTS.md files in the work folders and decide whether the client receives them. Separate from file and command access.') }), base),
      h('span', { class: 'push' }),
      gate(button(T('정책 끄기…', 'Turn off…'), 'small danger', () => act.policy(c.key, { off: true }), { 'data-fk': 'policy-off',
        title: T('검토 후 정책을 끄고, 일시 중지된 수동 권한 가운데 만료되지 않은 것을 다시 씁니다.',
          'After review, turns the policy off and resumes the paused manual grants that have not expired.') }), base)))
}

// The manual way (folder limits, per-agent grants, the full-access switch), shown as advanced.
// With the policy on it stays visible for reference, but nothing in it can be changed.
function advancedSection(c, base) {
  if (c.revoked) return null
  const live = c.grants.some(g => g.code === 'issued' && !isPolicyAgent(c, g))
  // A manual connection (policy off) opens it by default: that is where its grants live.
  const expanded = advanced.has(c.key) ? advanced.get(c.key) : c.policy === null || (!c.policy && (live || c.full))
  const manual = manualWhy(c)
  const bodyId = 'advanced-body'
  const toggle = h('button', { type: 'button', class: 'advanced-toggle', 'aria-expanded': String(expanded), 'aria-controls': bodyId, 'data-fk': 'advanced',
    on: { click: () => { advanced.set(c.key, !expanded); draw() } } },
  h('span', { class: 'chev', 'aria-hidden': 'true' }),
  h('span', { class: 'grow' }, T('고급 · 수동 권한', 'Advanced · manual grants')),
  h('span', { class: 'small' }, c.policy ? T('정책을 켠 동안 일시 중지', 'Paused while the policy is on') :
    T('작업자별 권한, 카탈로그, 고정 파일 권한', 'Per-agent grants, catalogs, persistent file access')))
  return h('div', { class: 'advanced' }, toggle,
    h('div', { class: 'advanced-body', id: bodyId, hidden: !expanded },
      c.policy ? noteBox(T('에이전트 정책이 켜져 있는 동안 수동 권한과 고정 파일 권한은 지워지지 않고 일시 중지됩니다. 정책을 끄면 만료되지 않은 권한이 다시 쓰입니다. 새로 부여하거나 편집하려면 먼저 정책을 끄세요.',
        'While the agent policy is on, manual grants and persistent file access are paused, not removed. Turning the policy off resumes those that have not expired. To grant or edit them, turn the policy off first.'), 'info') :
        h('p', { class: 'sub' }, T('에이전트 정책 대신 쓰는 기존 방식입니다. 연결의 상한을 정하고 작업자 ID마다 폴더와 권한을 따로 줍니다.',
          'The earlier way, instead of the agent policy: set the connection\'s limits and give each agent ID its own folder and access.')),
      h('p', { class: 'small' }, manualSyncText()),
      h('div', { class: 'actions' },
        gate(button(T('폴더·권한 편집…', 'Edit folders and access…'), '', () => act.scope(c.key), { 'data-fk': 'scope',
          title: T('허용 폴더, 파일 쓰기·명령 범위와 전체 권한을 바로 바꿉니다. 검토한 뒤 적용됩니다.',
            'Changes the allowed folders, the file and command limits and full access. Applies after review.') }), base ?? manual),
        gate(button([icon('plus'), T('권한 부여…', 'New grant…')], '', () => act.grant(c.key), { 'data-fk': 'grant',
          title: T('작업자 ID 하나에 폴더 하나와 할 수 있는 일을 줍니다.', 'Gives one agent ID one folder and what it may do there.') }),
        base ?? manual ?? (c.hasFolders ? null : WHY.noFolders())),
        // With the policy on, persistent file access is paused: the sheet then only offers stopping it (trust.js).
        gate(button([icon('key'), T('고정 파일 권한…', 'Persistent file access…')], '', () => act.trust(c.key, { policy: !!c.policy }), { 'data-fk': 'trust',
          title: T('폴더별 고정 파일 권한(읽기·쓰기, 직접 끌 때까지)을 추가·편집합니다.',
            'Adds or edits persistent file access per folder (read and write, until you stop it).') }), base)),
      c.policy ? null : fullBanner(c, base),
      subtabs(c),
      h('div', { role: 'tabpanel', id: 'sub-panel', 'aria-labelledby': 'sub-' + sub },
        c.policy && sub !== 'tools' ? h('p', { class: 'why' }, WHY.policy()) : null,
        sub === 'grants' ? grantsView(c) : sub === 'scope' ? scopeView(c) : toolsView(c))))
}

// Full access at a glance, with the one-step way to turn it on or off. Both open the reviewed folders and access sheet.
function fullBanner(c, base) {
  // Until the details are read, the inventory may not say whether full access is on: say nothing rather than "off".
  if (c.revoked || (!c.detailed && !c.full)) return null
  if (c.full) {
    const g = c.fullGrant
    return h('div', { class: 'full-banner on', role: 'status', 'data-fk': 'full-banner' },
      h('span', { class: 'full-copy' },
        h('strong', null, h('span', { class: 'badge danger' }, T('수동 전체 권한 켜짐', 'Manual full access on')), ' ', h('span', { class: 'mono' }, g.agent)),
        h('span', { class: 'small' }, [T('기본 작업 폴더 ', 'Default folder '), h('span', { class: 'mono' }, g.folder ?? '—'), driveBadge(g.folder) ? [' ', driveBadge(g.folder)] : null,
          '  ·  ', T('파일 쓰기와 전체 명령', 'file writing and all commands'), '  ·  ', untilOffText()])),
      h('span', { class: 'actions' },
        gate(button(T('기본 폴더 바꾸기…', 'Change default folder…'), 'small', () => act.scope(c.key), { 'data-fk': 'full-folder' }), base),
        gate(button(T('전체 권한 끄기…', 'Turn off full access…'), 'small danger', () => act.scope(c.key, { full: false }), { 'data-fk': 'full-off',
          title: T('검토 후 전체 권한 작업자를 종료하고 읽기 전용·명령 없음으로 돌아갑니다.', 'After review, ends the full-access agent and goes back to read only with no commands.') }), base)))
  }
  return h('div', { class: 'full-banner', 'data-fk': 'full-banner' },
    h('span', { class: 'full-copy' }, h('strong', null, T('수동 전체 권한 꺼짐', 'Manual full access off')),
      h('span', { class: 'small' }, T('편하게 쓰려면 켜세요: 파일 쓰기와 전체 명령, 첫 폴더에서 작업, 직접 끌 때까지 유지. 한 번 검토한 뒤 적용됩니다.',
        'Turn it on for hands-off use: file writing and all commands from the first folder, until you turn it off. Applies after one review.'))),
    h('span', { class: 'actions' }, gate(button(T('전체 권한 켜기…', 'Turn on full access…'), 'small', () => act.scope(c.key, { full: true }), { 'data-fk': 'full-on' }), base)))
}

function subtabs(c) {
  const tabs = [
    ['grants', T('작업자 권한', 'Agent grants'), c.grants.filter(g => g.code !== 'ended').length],
    ['scope', T('폴더·권한', 'Folders & access'), c.folderCount],
    ['tools', T('카탈로그', 'Catalogs'), c.catalogs.length + c.named.length],
  ]
  const pick = key => { sub = key; draw(); $('sub-' + key)?.focus() }
  const list = h('div', { class: 'seg subtabs', role: 'tablist', 'aria-label': T('수동 권한 상세', 'Manual grant details') },
    tabs.map(([key, label, n]) => h('button', { type: 'button', role: 'tab', id: 'sub-' + key, 'aria-selected': String(sub === key),
      'aria-controls': 'sub-panel', tabindex: sub === key ? '0' : '-1', 'data-fk': 'sub-' + key, on: { click: () => pick(key) } },
    label, h('span', { class: 'count' }, ' ' + num(n)))))
  list.addEventListener('keydown', event => {
    const i = tabs.findIndex(t => t[0] === sub)
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    pick(tabs[(next + tabs.length) % tabs.length][0])
  })
  return list
}

function segment(value, options, onPick, label) {
  return h('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([key, text]) =>
    h('button', { type: 'button', 'aria-pressed': String(value === key), 'data-fk': 'seg-' + key, on: { click: () => { onPick(key); draw() } } }, text)))
}

// ----- agent grants -----

function grantActions(c, g) {
  const activity = gate(button(T('활동 보기', 'View activity'), 'small quiet', () => go('activity', { connection: c.key, agent: g.agent }),
    { title: T('활동 화면을 이 연결과 작업자로 좁혀 엽니다.', 'Opens the Activity screen filtered to this connection and agent.'), 'data-fk': 'grant-activity:' + g.agent }),
  g.masked ? WHY.masked() : null)
  if (g.code === 'ended') return activity
  const why = baseWhy(c) ?? (g.masked ? WHY.masked() : null)
  // The policy's own agent is changed through the policy; the others are paused and cannot be edited meanwhile.
  const held = isPolicyAgent(c, g) ? WHY.policyAgent() : manualWhy(c)
  return [
    editButton(c, g, why ?? held),
    gate(button(T('기간 재설정…', 'Reset time…'), 'small', () => act.renew(c.key, g.agent), { 'data-fk': 'grant-renew:' + g.agent,
      title: T('같은 ID와 권한을 유지하고 만료 시각만 다시 정합니다.', 'Keeps the same ID and access and sets only a new expiry.') }),
    why ?? held ?? (g.code === 'blocked' ? WHY.blocked() : g.code === 'issued' && forever(g.expires) ? WHY.forever() : null)),
    // Retiring a paused grant for good stays possible: it removes, it does not widen anything.
    gate(button(T('회수…', 'Retire…'), 'small danger', () => act.retire(c.key, g.agent), { 'data-fk': 'grant-retire:' + g.agent,
      title: g.managed ? T('전체 권한 작업자를 영구 종료합니다. 전체 권한도 꺼집니다.', 'Ends the full-access agent for good. Full access turns off too.') :
        T('이 작업자만 영구 종료합니다. 다른 작업자는 그대로입니다.', 'Ends this agent\'s grant for good. Other agents are unchanged.') }),
    why ?? (isPolicyAgent(c, g) ? WHY.policyAgent() : null)),
    activity,
  ]
}
// The status cell: the grant's own status, plus whether the policy holds it back or carries it.
function statusCell(c, g) {
  return [h('span', { class: 'badge ' + statusTone(g.code) }, grantStatusText(g)),
    isPolicyAgent(c, g) && g.code !== 'ended' ? [' ', h('span', { class: 'badge ok', title: T('에이전트 정책이 쓰는 작업자입니다.', 'The agent the agent policy uses.') }, T('에이전트 정책', 'Agent policy'))] : null,
    g.code !== 'ended' && isPaused(c, g) ? [' ', h('span', { class: 'badge paused', title: T('정책을 끄면 만료되지 않은 경우 다시 쓰입니다.', 'Resumes when the policy is turned off, unless it has expired.') },
      T('일시 중지', 'Paused'))] : null]
}
// Edits the folder and access of this grant under the same agent ID.
const editButton = (c, g, why) => gate(button(T('편집…', 'Edit…'), 'small', () => act.edit(c.key, g.agent), { 'data-fk': 'grant-edit:' + g.agent,
  title: T('같은 작업자 ID로 폴더와 권한을 바로 바꿉니다. 검토한 뒤 적용됩니다.', 'Changes the folder and access under the same agent ID. Applies after review.') }), why)

function expiryCell(g) {
  if (g.code === 'ended' || !Number.isFinite(g.expires)) return '—'
  if (forever(g.expires)) return [untilOffText(), g.code === 'issued' ? null : h('span', { class: 'sub' }, statusText(g.code))]
  return [clock(g.expires), h('span', { class: 'sub' }, g.code === 'issued' ? T(`${left(g.expires)} 남음`, `${left(g.expires)} left`) : statusText(g.code))]
}

function grantsView(c) {
  const all = c.grants
  const hidden = all.filter(g => g.code === 'ended').length
  const shown = all.map((g, i) => ({ g, i })).filter(x => showEnded || x.g.code !== 'ended')
    .sort((a, b) => order(a.g.code) - order(b.g.code) || a.i - b.i).map(x => x.g)
  const ended = h('input', { type: 'checkbox', checked: showEnded, 'data-fk': 'ended', on: { change: event => { showEnded = event.target.checked; draw() } } })
  const toolbar = h('div', { class: 'toolbar' },
    segment(byFolder ? 'folders' : 'list', [['list', T('목록', 'List')], ['folders', T('폴더별', 'By folder')]], key => { byFolder = key === 'folders' }, T('보기', 'View')),
    byFolder ? null : h('label', { class: 'check' }, ended, h('span', null, showEnded || !hidden ? T('종료된 ID 표시', 'Show ended IDs') :
      T(`종료된 ID 표시 (${num(hidden)}개 숨김)`, `Show ended IDs (${num(hidden)} hidden)`))),
    h('span', { class: 'push small' }, byFolder ? T(`허용 폴더 ${num(c.folders.length)}개`, count(c.folders.length, 'allowed folder', 'allowed folders')) :
      T(`${num(shown.length)}건`, count(shown.length, 'grant', 'grants'))))
  if (byFolder) return [toolbar, folderTable(c)]
  if (!all.length) return [toolbar, h('p', { class: 'table-empty' }, T('작업자 권한 없음 · ‘권한 부여…’로 시작하세요.', 'No agent grants · Start with “New grant…”.'))]
  if (!shown.length) return [toolbar, h('p', { class: 'table-empty' }, T('사용 중인 권한 없음', 'No grants in use'))]
  const head = [T('작업자 ID', 'Agent ID'), T('상태', 'Status'), T('권한', 'Access'), T('폴더 (하위 포함)', 'Folder tree'), T('만료', 'Expires'),
    T('실행 중 작업', 'Running tasks'), T('작업', 'Actions')]
  return [toolbar, h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
    h('thead', null, h('tr', null, head.map(text => h('th', null, text)))),
    h('tbody', null, shown.map(g => h('tr', null,
      h('td', { 'data-label': head[0] }, h('strong', { class: 'mono' }, g.agent),
        g.managed && g.code !== 'ended' ? [' ', h('span', { class: 'badge danger', title: T('전체 권한 스위치로 관리하는 작업자입니다.', 'Managed by the full-access switch.') }, T('전체 권한', 'Full access'))] : null),
      h('td', { 'data-label': head[1] }, statusCell(c, g)),
      h('td', { 'data-label': head[2] }, rightsText(g.write, g.commands, g.programs),
        g.catalogs.length || g.programNames.length ? h('span', { class: 'sub' }, [...g.catalogs.map(x => 'catalog-' + x), ...g.programNames].join(', ')) : null),
      h('td', { 'data-label': head[3] }, h('span', { class: 'mono' }, g.folder ?? '—'), g.folder ? [' ', driveBadge(g.folder)] : null),
      h('td', { 'data-label': head[4], class: 'nowrap' }, expiryCell(g)),
      h('td', { 'data-label': head[5] }, runningText(g)),
      h('td', { 'data-label': head[6] }, h('div', { class: 'row-actions' }, grantActions(c, g)))))))),
  detail ? null : h('p', { class: 'small gap-top-sm' }, T('폴더와 실행 중 작업은 연결 상세를 읽은 뒤 표시됩니다.', 'Folders and running tasks show once the connection details are read.'))]
}

function folderTable(c) {
  if (!detail) return h('p', { class: 'table-empty' }, detailLoading ? T('연결 상세를 확인하는 중…', 'Checking the connection details…') : WHY.noDetail())
  const live = c.grants.filter(g => g.code !== 'ended')
  const base = baseWhy(c) ?? manualWhy(c)
  const head = [T('허용 폴더', 'Allowed folder'), T('작업자', 'Agent'), T('범위', 'Coverage'), T('권한 · 상태', 'Access · status'), T('남은 기간', 'Time left'), T('작업', 'Actions')]
  const rights = g => rightsText(g.write, g.commands, g.programs) + (g.code === 'issued' ? '' : '  ·  ' + grantStatusText(g))
  const timeLeft = g => g.code === 'issued' ? leftText(g.expires) : '—'
  const out = []
  for (const root of c.folders) {
    const users = live.filter(g => g.folder && within(root, g.folder))
    const add = gate(button(T('이 폴더 권한 부여…', 'New grant for this folder…'), 'small', () => act.grant(c.key, { folder: root })), base)
    if (!users.length) out.push(h('tr', null, h('td', { 'data-label': head[0], class: 'mono' }, root),
      h('td', { 'data-label': head[1], class: 'muted' }, live.some(g => g.masked) ? T('확인 가능한 권한 없음', 'No visible grants') : T('권한 없음', 'No grants')),
      h('td', { 'data-label': head[2] }, '—'), h('td', { 'data-label': head[3] }, '—'), h('td', { 'data-label': head[4] }, '—'),
      h('td', { 'data-label': head[5] }, add)))
    users.forEach((g, i) => out.push(h('tr', null,
      h('td', { 'data-label': head[0], class: 'mono' }, i === 0 ? root : ''),
      h('td', { 'data-label': head[1] }, h('strong', { class: 'mono' }, g.agent)),
      h('td', { 'data-label': head[2] }, samePath(g.folder, root) ? T('이 폴더 전체', 'This whole folder') : T('하위: ', 'Subfolder: ') + relativePath(root, g.folder)),
      h('td', { 'data-label': head[3] }, rights(g)),
      h('td', { 'data-label': head[4] }, timeLeft(g)),
      h('td', { 'data-label': head[5] }, h('div', { class: 'row-actions' }, editButton(c, g, base ?? (g.masked ? WHY.masked() : null)), i === 0 ? add : null)))))
  }
  for (const g of live.filter(g => !c.folders.some(root => g.folder && within(root, g.folder)))) out.push(h('tr', null,
    h('td', { 'data-label': head[0] }, h('span', { class: 'badge warn' }, g.masked ? T('폴더 미확인', 'Folder unknown') : T('허용 범위 밖', 'Outside scope'))),
    h('td', { 'data-label': head[1] }, h('strong', { class: 'mono' }, g.agent)),
    h('td', { 'data-label': head[2], class: 'mono' }, g.folder ?? '—'),
    h('td', { 'data-label': head[3] }, rights(g)), h('td', { 'data-label': head[4] }, timeLeft(g)),
    h('td', { 'data-label': head[5] }, editButton(c, g, base ?? (g.masked ? WHY.masked() : null)))))
  if (!out.length) return h('p', { class: 'table-empty' }, T('허용 폴더 없음 · 작업자 권한을 부여할 수 없습니다.', 'No allowed folders · Agent access cannot be granted.'))
  return h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
    h('thead', null, h('tr', null, head.map(text => h('th', null, text)))), h('tbody', null, out)))
}

// ----- scope -----

function scopeView(c) {
  const base = baseWhy(c) ?? manualWhy(c)
  const masked = c.grants.some(g => g.masked && g.code !== 'ended') ? T(' (가려진 작업자 제외)', ' (masked agents not counted)') : ''
  const users = root => c.grants.filter(g => (g.code === 'issued' || g.code === 'expired') && g.folder && within(root, g.folder)).length
  return [
    h('p', { class: 'sub' }, T('부여할 수 있는 상한입니다. 넓혀도 기존 권한은 늘지 않습니다.', 'The most that can be granted. Widening it does not widen existing grants.')),
    facts([
      [T('파일 쓰기', 'File writing'), allowedText(c.write)],
      [T('명령', 'Commands'), commandsText(c.commands)],
      [T('수동 전체 권한', 'Manual full access'), c.full ? T(`켜짐 · ${c.fullAgent} · 직접 해제할 때까지`, `On · ${c.fullAgent} · until you turn it off`) : T('꺼짐', 'Off')],
      [T('등록 프로그램', 'Registered programs'), T(`${num(c.programCount)}개`, num(c.programCount))],
    ]),
    h('h3', { class: 'section-title gap-top' }, T('허용 폴더 (각 폴더의 하위 폴더 포함)', 'Allowed folders (each with its subfolders)')),
    !detail ? h('p', { class: 'muted' }, detailLoading ? T('연결 상세를 확인하는 중…', 'Checking the connection details…') : WHY.noDetail()) :
      !c.folders.length ? h('p', { class: 'muted' }, T('허용 폴더 없음 · 작업자 권한을 부여할 수 없습니다.', 'No allowed folders · Agent access cannot be granted.')) :
      h('ul', { class: 'folder-list' }, c.folders.map((root, i) => h('li', null, h('span', { class: 'mono' }, root), driveBadge(root),
        c.full && i === 0 ? h('span', { class: 'badge ok' }, T('기본 작업 폴더', 'Default work folder')) : null,
        h('span', { class: 'small nowrap' }, T(`작업자 ${num(users(root))}명`, count(users(root), 'agent', 'agents')) + masked),
        gate(button(T('이 폴더 권한 부여…', 'New grant for this folder…'), 'small', () => act.grant(c.key, { folder: root })), base)))),
    h('div', { class: 'actions gap-top' }, gate(button(T('폴더·권한 편집…', 'Edit folders and access…'), 'primary', () => act.scope(c.key), { 'data-fk': 'scope-edit',
      title: T('폴더와 파일 쓰기·명령 상한, 전체 권한을 바꿉니다. 벗어나는 권한은 검토 후 종료됩니다.', 'Changes the folders, the limits for file writing and commands, and full access. Grants outside the new scope end after review.') }), base)),
  ]
}

// ----- tools -----

function toolsView(c) {
  const base = baseWhy(c) ?? (c.canPrepare ? null : WHY.tools())
  const catalogs = toolKind === 'catalogs'
  // One row per step: what it does on the left, its actions on the right.
  const step = (title, text, ...actions) => h('li', null,
    h('span', { class: 'step-copy' }, h('strong', null, title), h('span', { class: 'step-text' }, text)),
    h('span', { class: 'actions' }, actions))
  return [
    h('p', { class: 'sub' }, T('수동 권한 작업자에게 줄 스킬과 MCP를 사본으로 검토해 고정하고 부여합니다. 에이전트 정책 작업자는 전체 설정과 동기화되므로 이 단계가 필요 없습니다.',
      'Review skills and MCP into copies, pin and grant them to manually granted agents. Agent policy agents sync with the global settings and do not need these steps.')),
    h('ol', { class: 'step-rows', 'aria-label': T('수동 권한 작업자가 쓰기까지', 'Until a manually granted agent can use it') },
      step(T('추가', 'Add'), T('검토 후 설치 · 원본은 그대로', 'Review, then install · originals stay'),
        gate(button([icon('plus'), T('MCP 추가…', 'Add MCP…')], 'primary', () => act.wizard(c.key, {}), { title: T('실행 명령이나 HTTPS 주소, 또는 감지된 에이전트 설정의 서버 도구를 검토해 추가합니다. 이 연결에 고정하는 것은 다음 단계입니다.',
          'Reviews the tools of a launch command, an HTTPS URL or a server from a detected agent setup, and adds it. Pinning it on this connection is the next step.'), 'data-fk': 'tools-mcp' }), base),
        gate(button([icon('plus'), T('스킬 추가…', 'Add skills…')], 'primary', () => act.wizard(c.key, { skills: true }), { 'data-fk': 'tools-skills', title: T('SKILL.md가 든 폴더의 스킬과 공개할 자료를 검토해 설치합니다. 원본은 바뀌지 않으며, 이 연결에 고정하는 것은 다음 단계입니다.',
          'Reviews the skills in a folder with SKILL.md files and the files to share, and installs them. The originals stay; pinning on this connection is the next step.') }), base)),
      step(T('고정', 'Pin'), T('검토한 사본을 이 연결에 고정', 'Pin a reviewed copy on this connection'),
        button(T('검토한 사본 고정…', 'Pin a reviewed copy…'), '', () => act.library(c.key), { 'data-fk': 'tools-library',
          title: T('검토한 사본을 보고 이 연결에 고정하거나 삭제합니다.', 'Shows the reviewed copies, to pin them on this connection or delete them.') }),
        gate(button(T('외부 JSON 고정…', 'Pin external JSON…'), 'quiet', () => act.catalog(c.key, 'add'), { title: T('직접 준비한 매니페스트 JSON을 경로와 SHA-256으로 이 연결에 고정합니다. 작업자 권한은 바뀌지 않습니다.',
          'Pins a manifest JSON you prepared yourself, by its path and SHA-256, on this connection. Agent grants do not change.') }), base)),
      step(T('부여', 'Grant'), T('고정한 카탈로그를 작업자 권한에 포함 · 아래 표의 ‘작업자에게 부여…’', 'Include a pinned catalog in an agent grant · “Grant to an agent…” below'))),
    base ? h('p', { class: 'why' }, base) : null,
    localShare(c, base),
    h('div', { class: 'toolbar gap-top' }, segment(toolKind, [['catalogs', T(`고정한 카탈로그 ${num(c.catalogs.length)}`, `Pinned catalogs ${num(c.catalogs.length)}`)],
      ['named', T(`일반 프로그램 ${num(c.named.length)}`, `Regular programs ${num(c.named.length)}`)]], key => { toolKind = key }, T('실행 도구 종류', 'Tool type'))),
    catalogs ? catalogTable(c, base) : namedTable(c),
  ]
}

// ----- share from this PC -----

const short = (text, max) => text.length > max ? text.slice(0, max - 1) + '…' : text
const strings = value => Array.isArray(value) ? value.filter(x => typeof x === 'string') : []
function parseLocalSkills(value) {
  if (!value || value.status !== 'ok' || typeof value.root !== 'string' || !value.root || !Array.isArray(value.items)) throw new Error('protocol')
  const seen = new Set(), items = []
  for (const x of value.items) {
    if (!x || typeof x.name !== 'string' || !x.name || seen.has(x.name)) continue
    seen.add(x.name)
    items.push({ name: x.name, description: typeof x.description === 'string' ? x.description : '', changed: x.changed === true,
      valid: x.valid === true, shared: typeof x.libraryId === 'string' && !!x.libraryId })
  }
  return { root: value.root, items: items.sort((a, b) => a.name.localeCompare(b.name)) }
}
function parseLocalMcp(value) {
  if (!value || value.status !== 'ok' || !Array.isArray(value.items)) throw new Error('protocol')
  const seen = new Set(), items = []
  for (const x of value.items) {
    if (!x || typeof x.name !== 'string' || !x.name || seen.has(x.name) || typeof x.revision !== 'string' || !x.revision) continue
    seen.add(x.name)
    items.push({ name: x.name, revision: x.revision, enabled: x.enabled === true, valid: x.valid === true, changed: x.changed === true,
      transport: x.transport === 'http' ? 'http' : 'stdio', target: typeof x.target === 'string' ? x.target : '', tools: strings(x.tools),
      oauth: typeof x.oauth === 'string' && x.oauth ? x.oauth : null, shared: typeof x.libraryId === 'string' && !!x.libraryId })
  }
  return { items: items.sort((a, b) => a.name.localeCompare(b.name)) }
}
// Reading lists names only: nothing runs. A reload keeps the checks that still name something on the list.
async function loadLocal() {
  if (local.state === 'loading') return
  local.state = 'loading'
  draw()
  const unreadable = T('이 PC의 목록을 읽지 못했습니다. ‘다시 읽기’를 누르세요.', 'The list on this PC could not be read. Press “Reload”.')
  const [skills, mcp] = await Promise.allSettled([call('skills', 'list', {}), call('mcp', 'list', {})])
  try { local.skills = parseLocalSkills(skills.status === 'fulfilled' ? skills.value : null); local.skillsError = '' } catch {
    local.skills = null
    local.skillsError = skills.status === 'rejected' ? errorText(skills.reason, unreadable) : unreadable
  }
  try { local.mcp = parseLocalMcp(mcp.status === 'fulfilled' ? mcp.value : null); local.mcpError = '' } catch {
    local.mcp = null
    local.mcpError = mcp.status === 'rejected' ? errorText(mcp.reason, unreadable) : unreadable
  }
  const names = new Set((local.skills?.items ?? []).filter(x => x.valid).map(x => x.name))
  for (const n of [...local.picked]) if (!names.has(n)) local.picked.delete(n)
  if (!local.mcp?.items.some(x => x.name === local.server && x.enabled && x.valid)) local.server = null
  local.state = 'ready'
  draw()
}

function localShare(c, base) {
  if (local.state === 'idle') setTimeout(() => { if (sub === 'tools' && local.state === 'idle') loadLocal() })
  const loading = local.state !== 'ready' && local.state !== 'failed'
  const reload = button(T('다시 읽기', 'Reload'), 'small quiet', () => loadLocal(), { 'data-fk': 'local-reload', disabled: loading })
  return h('section', { class: 'sheet-section gap-top', 'aria-labelledby': 'local-h' },
    h('div', { class: 'toolbar' }, h('h3', { id: 'local-h', class: 'section-title' }, T('이 PC에서 공유', 'Share from this PC')), h('span', { class: 'push' }), reload),
    h('p', { class: 'sub' }, T('고른 스킬이나 서버를 검토해 사본을 만들고 이 연결에 고정합니다. 사본은 검토한 그대로 고정되어, 이 PC에서 고쳐도 연결에는 반영되지 않습니다.',
      'Reviews the skills or server you choose into a copy and pins it on this connection. The copy stays as reviewed: edits on this PC do not reach the connection.')),
    loading ? h('p', { class: 'hint' }, T('이 PC의 스킬과 MCP 서버를 읽는 중…', 'Reading the skills and MCP servers on this PC…')) :
      h('div', { class: 'stack' }, localSkillsBlock(c, base), localMcpBlock(c, base)))
}

function localSkillsBlock(c, base) {
  const head = (...rest) => h('div', { class: 'toolbar' }, h('span', { class: 'field-label' }, T('스킬', 'Skills')), ...rest)
  if (!local.skills) return h('div', null, head(), h('p', { class: 'hint' }, local.skillsError))
  const items = local.skills.items
  if (!items.length) return h('div', null, head(), h('p', { class: 'hint' }, T('이 PC에 스킬이 없습니다.', 'There are no skills on this PC.')))
  const usable = items.filter(x => x.valid)
  const picked = usable.filter(x => local.picked.has(x.name)).map(x => x.name)
  const go = gate(button(picked.length ? T(`선택한 스킬 ${num(picked.length)}개 검토·공유…`, `Review and share ${count(picked.length, 'skill', 'skills')}…`) : T('검토·공유…', 'Review and share…'),
    'primary', () => act.share(c.key, { skills: true, local: { root: local.skills.root, names: picked } }), { 'data-fk': 'local-skills-go' }),
  base ?? (picked.length ? null : T('공유할 스킬을 하나 이상 고르세요.', 'Choose at least one skill to share.')))
  return h('div', null,
    head(h('span', { class: 'push small' }, T(`선택 ${num(picked.length)} / ${num(usable.length)}`, `Selected ${num(picked.length)} / ${num(usable.length)}`)),
      picked.length ? button(T('모두 해제', 'Clear all'), 'small quiet', () => { local.picked.clear(); draw() }, { 'data-fk': 'local-skills-none' }) : null),
    h('div', { class: 'option-list' }, items.map(x => {
      const input = h('input', { type: 'checkbox', checked: local.picked.has(x.name), disabled: !x.valid, 'data-fk': 'local-skill:' + x.name,
        on: { change: event => { if (event.target.checked) local.picked.add(x.name); else local.picked.delete(x.name); draw() } } })
      return h('label', { class: 'option' + (x.valid ? '' : ' off') }, input, h('span', null,
        h('span', { class: 'option-title' }, h('span', { class: 'mono' }, x.name),
          x.shared ? [' ', h('span', { class: 'badge muted', title: T('이 스킬로 만든 사본이 있습니다.', 'A copy was made from this skill.') }, T('사본 있음', 'Copy exists'))] : null,
          x.changed ? [' ', h('span', { class: 'badge warn', title: T('사본을 만든 뒤 이 PC에서 고쳤습니다. 공유하려면 다시 검토하세요.', 'Edited on this PC after its copy was made. Review again to share the edits.') },
            T('이 PC에서 고침', 'Edited here'))] : null),
        x.description ? h('span', { class: 'option-text' }, short(x.description, 160)) : null,
        x.valid ? null : h('span', { class: 'option-off' }, T('SKILL.md를 읽을 수 없어 공유할 수 없습니다.', 'SKILL.md cannot be read, so it cannot be shared.'))))
    })),
    h('div', { class: 'actions gap-top-sm' }, go))
}

function localMcpBlock(c, base) {
  const head = (...rest) => h('div', { class: 'toolbar' }, h('span', { class: 'field-label' }, T('MCP 서버', 'MCP servers')), ...rest)
  if (!local.mcp) return h('div', null, head(), h('p', { class: 'hint' }, local.mcpError))
  const items = local.mcp.items
  if (!items.length) return h('div', null, head(), h('p', { class: 'hint' }, T('이 PC에 설정한 MCP 서버가 없습니다.', 'No MCP servers are set up on this PC.')))
  const chosen = items.find(x => x.name === local.server && x.enabled && x.valid) ?? null
  const group = 'local-mcp-' + c.key
  const go = gate(button(chosen ? T(`${chosen.name} 검토·공유…`, `Review and share ${chosen.name}…`) : T('검토·공유…', 'Review and share…'), 'primary',
    () => act.share(c.key, { local: { name: chosen.name, revision: chosen.revision, target: chosen.target, transport: chosen.transport } }), { 'data-fk': 'local-mcp-go' }),
  base ?? (chosen ? null : T('공유할 서버를 하나 고르세요.', 'Choose one server to share.')))
  return h('div', null,
    head(h('span', { class: 'push small' }, T(`켜짐 ${num(items.filter(x => x.enabled).length)} / ${num(items.length)}`, `On ${num(items.filter(x => x.enabled).length)} / ${num(items.length)}`))),
    h('div', { class: 'option-list' }, items.map(x => {
      const off = !x.enabled ? T('이 PC에서 꺼져 있습니다.', 'Turned off on this PC.') : !x.valid ? T('설정을 읽을 수 없어 공유할 수 없습니다.', 'The settings cannot be read, so it cannot be shared.') : null
      const input = h('input', { type: 'radio', name: group, value: x.name, checked: chosen?.name === x.name, disabled: !!off, 'data-fk': 'local-mcp:' + x.name,
        on: { change: event => { if (event.target.checked) { local.server = x.name; draw() } } } })
      return h('label', { class: 'option' + (off ? ' off' : '') }, input, h('span', null,
        h('span', { class: 'option-title' }, h('span', { class: 'mono' }, x.name), ' ',
          h('span', { class: 'badge ' + (x.transport === 'stdio' ? 'warn' : 'muted') }, x.transport === 'stdio' ? T('로컬 실행', 'Local program') : 'HTTP'),
          x.oauth ? [' ', h('span', { class: 'badge muted' }, 'OAuth')] : null,
          x.shared ? [' ', h('span', { class: 'badge muted' }, T('사본 있음', 'Copy exists'))] : null,
          x.changed ? [' ', h('span', { class: 'badge warn', title: T('사본을 만든 뒤 이 PC에서 바꿨습니다. 공유하려면 다시 검토하세요.', 'Changed on this PC after its copy was made. Review again to share the change.') },
            T('이 PC에서 바꿈', 'Changed here'))] : null),
        h('span', { class: 'option-text mono' }, short(x.target.split('\n')[0] || '—', 120)),
        x.tools.length ? h('span', { class: 'option-text' }, T(`도구 ${num(x.tools.length)}개`, count(x.tools.length, 'tool', 'tools'))) : null,
        off ? h('span', { class: 'option-off' }, off) : null))
    })),
    chosen?.transport === 'stdio' ? h('p', { class: 'hint' }, T('다음 단계에서 실행 대상을 확인한 뒤에만 서버를 실행합니다.', 'The server runs only after you confirm what it runs in the next step.')) : null,
    h('div', { class: 'actions gap-top-sm' }, go))
}

// Grants that still hold a catalog: in use, expired but resettable, or blocked. Ended grants no longer count.
const holders = (c, label) => detail ? c.grants.filter(g => g.code !== 'ended' && g.catalogs.includes(label)) : null

function catalogTable(c, base) {
  if (!c.catalogs.length) return h('p', { class: 'table-empty' }, T('고정한 카탈로그가 없습니다.', 'No catalogs are pinned.'))
  const head = [T('이름', 'Name'), T('이 카탈로그를 쓰는 권한', 'Grants using it'), T('작업', 'Actions')]
  return h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
    h('thead', null, h('tr', null, head.map(text => h('th', null, text)))),
    h('tbody', null, c.catalogs.map(x => {
      const users = holders(c, x.label)
      const names = users ? users.map(g => `${g.agent} (${statusText(g.code)})`) : x.agents
      const masked = x.label === '—' ? WHY.maskedTool() : null
      const inUse = (users ?? x.agents).length ? T(`이 카탈로그를 쓰는 권한이 ${num((users ?? x.agents).length)}건 있습니다. 해당 권한을 회수한 뒤 바꾸거나 고정 해제하세요.`,
        `${count((users ?? x.agents).length, 'grant uses', 'grants use')} this catalog. Retire them before you replace or unpin it.`) : null
      return h('tr', null,
        h('td', { 'data-label': head[0] }, h('strong', { class: 'mono' }, x.label === '—' ? '—' : 'catalog-' + x.label)),
        h('td', { 'data-label': head[1] }, names.length ? names.join(', ') : h('span', { class: 'muted' }, T('없음', 'none'))),
        h('td', { 'data-label': head[2] }, h('div', { class: 'row-actions' },
          gate(button(T('작업자에게 부여…', 'Grant to an agent…'), 'small', () => act.grant(c.key, { catalog: x.label }), {
            title: T('이 카탈로그를 미리 고른 권한 부여 창을 엽니다.', 'Opens a new grant with this catalog already chosen.') }),
          base ?? manualWhy(c) ?? masked ?? (c.hasFolders ? null : WHY.noFolders())),
          gate(button(T('수정본 준비…', 'Prepare revision…'), 'small', () => act.revision(c.key, x.label)), base ?? masked),
          gate(button(T('고정한 사본 바꾸기…', 'Replace pinned copy…'), 'small', () => act.catalog(c.key, 'replace', x.label)), base ?? masked ?? inUse),
          gate(button(T('고정 해제…', 'Unpin…'), 'small danger', () => act.catalog(c.key, 'remove', x.label), {
            title: T('이 연결에서 고정만 해제합니다. 파일은 그대로 둡니다.', 'Only unpins it from this connection. The file stays.') }), base ?? masked ?? inUse))))
    }))))
}

function namedTable(c) {
  if (!c.named.length) return h('p', { class: 'table-empty' }, T('등록된 일반 프로그램이 없습니다. 명령줄의 program set으로 등록합니다.', 'No regular programs are registered. Register one with program set on the command line.'))
  const head = [T('이름', 'Name'), T('사용 중 작업자', 'Agents using it')]
  return [h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
    h('thead', null, h('tr', null, head.map(text => h('th', null, text)))),
    h('tbody', null, c.named.map(x => h('tr', null,
      h('td', { 'data-label': head[0] }, h('strong', { class: 'mono' }, x.label)),
      h('td', { 'data-label': head[1] }, x.agents.length ? x.agents.join(', ') : h('span', { class: 'muted' }, T('없음', 'none')))))))),
  h('p', { class: 'small gap-top-sm' }, T('여기서 바꾸지 않습니다 · ‘권한 부여…’의 지정 프로그램으로 줍니다.', 'Not changed here · Give them as named programs in “New grant…”.'))]
}
