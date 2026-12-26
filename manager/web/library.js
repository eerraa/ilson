// Reviewed copies (the catalog library), an advanced path: skill snapshots and MCP manifests fixed as reviewed in Ilson's
// private home. Connections normally follow the global skills and MCP that are on, with nothing to register; a copy is
// only for pinning exactly what was reviewed on one connection. Later edits on this PC do not change a copy.
// Installing copies only what the owner reviewed and runs nothing. It does not register anything: registering
// on a connection stays a separate, reviewed step (openCatalog). Removing deletes only the library copy; the
// original skill folders and servers are never touched, and the host refuses an item that a connection uses.
import { T, num, count, full } from './i18n.js'
import { call, ApiError } from './api.js'
import { h, sheet, button, gate, spacer, noteBox, copyButton, confirmBox, bus } from './dom.js'
import { OperatorError, errorText, uninitializedText } from './model.js'
import { details, attempt, closeButton, loadFailed, uncertain } from './connection.js'
import { openCatalog } from './catalog.js'

const hex64 = /^[a-f0-9]{64}$/
const protocol = () => new OperatorError(T('응답 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The reply is not recognized. Check the Ilson version.'), 'protocol')

// Library refusals: nothing was changed.
const REFUSALS = {
  stale: ['검토가 만료되었거나 그 사이 다른 변경이 있었습니다. 아무것도 바뀌지 않았습니다. 다시 검토하세요.',
    'The review expired or something changed in the meantime. Nothing was changed. Review again.'],
  'in-use': ['연결에 고정된 사본은 삭제할 수 없습니다. 먼저 그 연결에서 고정을 해제하세요. 아무것도 바뀌지 않았습니다.',
    'A copy pinned on a connection cannot be deleted. Unpin it on that connection first. Nothing was changed.'],
  invalid: ['요청을 받아들이지 않았습니다. 아무것도 바뀌지 않았습니다. 목록을 새로고침하거나 다시 검토하세요.',
    'The request was not accepted. Nothing was changed. Refresh the list or review again.'],
  'skills-changed': ['검토한 뒤 스킬 문서나 자료가 바뀌었습니다. 아무것도 설치되지 않았습니다. 다시 검토하세요.',
    'The skill documents or files changed after the review. Nothing was installed. Review again.'],
  unavailable: ['지금은 설치하거나 사본을 다룰 수 없습니다. 데이터 폴더가 준비되었는지 확인하세요. 아무것도 바뀌지 않았습니다.',
    'Installing and copies are not available right now. Check that the data folder is set up. Nothing was changed.'],
  conflict: ['이 PC의 스킬 사본이 검토한 뒤 바뀌어 덮어쓰지 않았습니다. 아무것도 바뀌지 않았습니다. 다시 검토하세요.',
    'The skill copy on this PC changed after the review, so it was not overwritten. Nothing was changed. Review again.'],
}

export async function library(step, input) {
  const value = await call('library', step, input)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocol()
  if (value.status === 'ok') return value
  const status = typeof value.status === 'string' ? value.status : 'invalid'
  if (status === 'uninitialized') throw new OperatorError(uninitializedText(), status)
  throw new OperatorError(T(...(REFUSALS[status] ?? REFUSALS.invalid)), status)
}

// Installs the reviewed selection behind a wizard ticket. A reply that does not match the review is reported
// with the code 'protocol': the install may have happened, so the caller treats it as an unknown result.
// MCP manifests are stored as reviewed (same SHA-256); a skill snapshot gets its own SHA-256.
// replace: { skillName: localRevision } for local skill copies the owner explicitly agreed to overwrite; sent only when
// not empty. The reply may say what was published on this PC: local { status, added, skipped }, or null when it says nothing.
export async function installReviewed(ticket, { entries, digest, skills, replace = null }) {
  const input = { ticket }
  if (replace && Object.keys(replace).length) input.replace = replace
  const r = await library('install', input)
  if (typeof r.file !== 'string' || !r.file || !hex64.test(r.digest ?? '') || r.count !== entries || (!skills && r.digest !== digest))
    throw new OperatorError(T('결과가 검토한 내용과 맞지 않습니다. 쓰기 전에 목록에서 확인하세요.',
      'The result does not match the review. Check the list before using it.'), 'protocol')
  return { file: r.file, digest: r.digest, count: r.count, local: localResult(r.local) }
}
// What the host published to this PC's own skills or MCP settings after an install. Unknown shapes count as unsaid.
function localResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.status !== 'string') return null
  const names = list => Array.isArray(list) ? [...new Set(list.filter(x => typeof x === 'string' && x))] : []
  return { status: value.status, added: names(value.added), skipped: names(value.skipped) }
}

function parseItems(value) {
  if (!Array.isArray(value.items)) throw protocol()
  return value.items
    .filter(x => x && typeof x.id === 'string' && x.id && typeof x.label === 'string' && (x.kind === 'skills' || x.kind === 'mcp') &&
      typeof x.file === 'string' && x.file && hex64.test(x.digest ?? '') && Number.isInteger(x.count))
    // Anything but an explicit false counts as in use, so a doubtful reply never offers removal.
    .map(x => ({ id: x.id, label: x.label, kind: x.kind, file: x.file, digest: x.digest, count: x.count, inUse: x.inUse !== false, created: Number(x.created) }))
    .sort((a, b) => (Number.isFinite(b.created) ? b.created : 0) - (Number.isFinite(a.created) ? a.created : 0))
}

const kindText = kind => kind === 'skills' ? T('스킬', 'Skills') : 'MCP'
const entriesText = x => x.kind === 'skills' ? T(`스킬 ${num(x.count)}개`, count(x.count, 'skill', 'skills')) : T(`도구 ${num(x.count)}개`, count(x.count, 'tool', 'tools'))
const short = digest => digest.slice(0, 12) + '…'
// Shown on this sheet only while it is open: file paths and hashes are for checking, not for everyday use.
let technical = false

// The reviewed copies (snapshots) that external connections use. key: the connection selected on the Connections screen,
// or null. Listing and removal work without one; registering needs an active connection that allows named programs or all commands.
// Resolves to { grant: label } when the owner registers an item and goes on to grant it, true after a registration.
export async function openLibrary(key = null) {
  const s = sheet({ title: T('검토한 사본 (고급)', 'Reviewed copies (advanced)'), wide: true })
  let items = [], c = null, why = null

  async function load(message, kind) {
    s.onRefresh = () => load()
    const r = await attempt(s, T('검토한 사본을 읽는 중…', 'Reading the reviewed copies…'), async () => {
      let list
      try { list = parseItems(await library('list', {})) } catch (error) {
        throw error instanceof ApiError && error.kind === 'server' ? new OperatorError(T('검토한 사본을 읽지 못했습니다. 데이터 폴더가 준비되었는지 확인한 뒤 다시 시도하세요.',
          'The reviewed copies could not be read. Check that the data folder is set up, then try again.')) : error
      }
      let conn = null, reason = null
      if (key) {
        try {
          conn = await details(key)
          reason = conn.canPrepare ? null : T('이 연결에는 사본을 고정할 수 없습니다. 활성 연결이고 명령 범위가 지정 프로그램 또는 전체 명령이어야 합니다.',
            'A copy cannot be pinned on this connection. It must be active and allow named programs or all commands.')
        } catch (error) {
          reason = errorText(error, T('연결 상세를 읽지 못했습니다. 새로고침(F5)하세요.', 'The connection details could not be read. Refresh (F5).'))
        }
      }
      return { list, conn, reason }
    })
    if (r.error) return loadFailed(s, () => load())
    items = r.value.list
    c = r.value.conn
    why = key ? r.value.reason : T('사본을 연결에 고정하려면 연결과 권한 화면에서 그 연결의 고급 설정을 여세요.',
      'To pin a copy on a connection, open that connection\'s advanced settings in Connections and access.')
    draw(message, kind)
  }

  function draw(message, kind) {
    s.target(c ? c.label : key ? key : T('선택한 연결 없음', 'No connection selected'))
    const toggle = h('input', { type: 'checkbox', checked: technical, 'data-fk': 'lib-tech', on: { change: event => { technical = event.target.checked; draw() } } })
    s.show([
      h('p', { class: 'sub' }, T('고급 설정입니다. 보통은 필요 없습니다. 켜 둔 스킬과 MCP는 사본 없이 모든 연결에 자동으로 적용됩니다.',
        'An advanced setting, usually not needed. Skills and MCP that are on apply to every connection automatically, without a copy.')),
      h('p', { class: 'hint' }, T('사본은 검토한 그대로 고정되어, 특정 연결에 직접 지정했을 때만 그 연결이 씁니다. 이 PC에서 고쳐도 사본은 바뀌지 않습니다.',
        'A copy stays exactly as reviewed and is used only by a connection it was pinned on by hand. Edits on this PC do not change it.')),
      why ? noteBox(why, key ? 'warn' : 'info') : null,
      items.length ? h('div', { class: 'toolbar' }, h('label', { class: 'check' }, toggle, h('span', null, T('기술 정보 표시 (이름 · SHA-256 · 파일)', 'Show technical details (name · SHA-256 · file)'))),
        h('span', { class: 'push small' }, T(`사본 ${num(items.length)}개`, count(items.length, 'copy', 'copies')))) : null,
      table(),
    ], [closeButton(s), spacer(), button(T('다시 읽기', 'Reload'), '', () => load(), { 'data-fk': 'lib-reload' })])
    s.say(message ?? (items.length ? T('지정과 삭제는 각각 확인한 뒤 진행합니다.', 'Pinning and deleting are each confirmed first.') :
      T('검토한 사본이 없습니다. 기본 사용에는 필요 없습니다.', 'There are no reviewed copies. They are not needed for normal use.')), kind)
  }

  function table() {
    if (!items.length) return h('p', { class: 'table-empty' }, T('검토한 사본이 없습니다.', 'There are no reviewed copies.'))
    const head = [T('이름', 'Name'), T('내용', 'Contents'), technical ? 'SHA-256' : null, T('만든 시각', 'Made'), T('연결', 'Connection'), T('작업', 'Actions')]
    const existing = c ? c.catalogs.map(x => x.label).filter(x => x !== '—') : []
    return h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
      h('thead', null, h('tr', null, head.filter(Boolean).map(text => h('th', null, text)))),
      h('tbody', null, items.map(x => h('tr', null,
        h('td', { 'data-label': head[0] }, h('strong', { class: technical ? 'mono' : null }, technical ? 'catalog-' + x.label : x.label), ' ', h('span', { class: 'badge muted' }, kindText(x.kind)),
          technical ? h('span', { class: 'sub mono' }, x.file) : null),
        h('td', { 'data-label': head[1] }, entriesText(x)),
        technical ? h('td', { 'data-label': head[2] }, h('span', { class: 'copyline' }, h('span', { class: 'mono', title: x.digest }, short(x.digest)), copyButton(x.digest))) : null,
        h('td', { 'data-label': head[3], class: 'nowrap' }, Number.isFinite(x.created) && x.created > 0 ? full(x.created) : '—'),
        h('td', { 'data-label': head[4] }, h('span', { class: 'badge ' + (x.inUse ? 'ok' : 'muted') }, x.inUse ? T('연결에 고정됨', 'Pinned on a connection') : T('고정 안 함', 'Not pinned'))),
        h('td', { 'data-label': head[5] }, h('div', { class: 'row-actions' },
          gate(button(T('이 연결에 고정…', 'Pin here…'), 'small', () => register(x, 'add'), { 'data-fk': 'lib-add:' + x.id,
            title: T('이 연결에 이 사본을 고정합니다. 고정 전에 변경점을 검토합니다.', 'Pins this copy on this connection. The changes are reviewed first.') }), why),
          gate(button(T('고정한 사본 바꾸기…', 'Replace pinned copy…'), 'small', () => register(x, 'replace'), { 'data-fk': 'lib-rev:' + x.id }),
            why ?? (existing.length ? null : T('이 연결에 고정한 사본이 없습니다.', 'No copy is pinned on this connection.'))),
          gate(button(T('삭제…', 'Delete…'), 'small danger', () => remove(x), { 'data-fk': 'lib-del:' + x.id }),
            x.inUse ? T('연결에 고정되어 있어 삭제할 수 없습니다. 먼저 그 연결에서 고정을 해제하세요.', 'It is pinned on a connection, so it cannot be deleted. Unpin it on that connection first.') : null))))))))
  }

  async function register(x, mode) {
    if (s.busy) return
    const result = await openCatalog(key, mode, { label: x.label, file: x.file, digest: x.digest })
    if (result) return s.close(result)
    load()
  }

  async function remove(x) {
    if (s.busy) return
    const ok = await confirmBox({ title: T('검토한 사본 삭제', 'Delete reviewed copy'), verb: T('삭제', 'Delete'), danger: true,
      body: T(`${x.label}  ·  ${kindText(x.kind)}  ·  ${entriesText(x)}\n\n이 사본만 삭제합니다. 이 PC의 스킬과 MCP 설정, 원본 폴더와 서버는 그대로이고 모든 연결의 자동 적용도 그대로입니다. 되돌릴 수 없습니다.`,
        `${x.label}  ·  ${kindText(x.kind)}  ·  ${entriesText(x)}\n\nDeletes only this copy. Skills and MCP settings on this PC, the original folders and servers, and what every connection gets automatically all stay. This cannot be undone.`) })
    if (!ok) return s.say(T('삭제를 취소했습니다. 아무것도 바뀌지 않았습니다.', 'Deletion cancelled. Nothing was changed.'))
    const r = await attempt(s, T('삭제하는 중…', 'Deleting…'), () => library('remove', { id: x.id, digest: x.digest }))
    if (!r.error || uncertain(r.error)) bus.dispatchEvent(new Event('counts'))
    if (!r.error) return load(T('✓ 사본을 삭제했습니다. 이 PC의 설정과 원본은 그대로입니다.', '✓ Copy deleted. The settings on this PC and the originals stay.'), 'ok')
    // Never retried by itself: a failed or unreadable reply may follow a removal that went through.
    load(uncertain(r.error) ? T('삭제 결과를 확인하지 못했습니다. 삭제됐을 수도 있습니다. 아래 목록에서 확인하세요.',
      'The deletion could not be confirmed. It may have been deleted. Check the list below.') : errorText(r.error), 'error')
  }

  load()
  return s.closed
}
