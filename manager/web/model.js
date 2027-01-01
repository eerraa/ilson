// What the backend replies mean, in one vocabulary for every screen (same glossary as MANAGER.md).
import { T, count, num, clock, left } from './i18n.js'
import { ApiError, configLocked, issuerRecovery } from './api.js'

// ---------- errors ----------

export class OperatorError extends Error {
  constructor(message, code = '') {
    super(message)
    this.code = code
  }
}
// Where the owner corrects a settings error: no screen can write a config.json it cannot read.
const CONFIG_FIX = ['데이터 폴더의 config.json을 고치세요. ‘일손 정보 → 데이터 폴더 → 열기’로 찾을 수 있습니다.',
  'Correct config.json in the data folder. Open it from “About Ilson → Data folder → Open”.']
export const configFix = info => T(...info.locked ? configLocked : CONFIG_FIX)
// What waits for the owner, in two separate words: a request to allow, or an AGENTS.md to read.
export const waitingText = n => T(`승인 요청 ${num(n)}건 대기`, `${count(n, 'approval request', 'approval requests')} waiting`)
export const uninitializedText = () => T('데이터 폴더가 아직 준비되지 않았습니다. 설정 화면에서 공개 주소를 정하고 개요 화면에서 서버를 시작한 뒤 다시 시도하세요.',
  'The data folder is not set up yet. Set the public address under Settings and start the server on Overview, then try again.')
export const isUninitialized = error => (error instanceof OperatorError && error.code === 'uninitialized') ||
  (error instanceof ApiError && /uninitiali[sz]ed/i.test(error.message))

// What works for an expired grant: only a reset makes it editable, and one that cannot be reset needs a new ID.
const RESET_FIRST = ['만료된 권한은 바로 편집할 수 없습니다. 먼저 ‘기간 재설정…’을 하세요.', 'An expired grant cannot be edited. Use “Reset time…” first.']
export const expiredWhy = g => T(...g.renewable === false ? ['작업 폴더, 지정 프로그램이나 작업 기록이 없어졌거나 바뀌어 기간을 재설정할 수 없습니다. 되돌릴 수 없으면 ‘회수…’한 뒤 새 작업자 ID로 부여하세요.',
  'Its period cannot be reset: its work folder, a named program or its task records are gone or changed. If you cannot put them back, use “Retire…”, then grant a new agent ID.'] : RESET_FIRST)

// Refusal statuses of the management calls and what the owner reads for each.
const REFUSALS = {
  connection: {
    config: ['기존 설정을 읽을 수 없습니다. ' + CONFIG_FIX[0], 'The existing settings cannot be read. ' + CONFIG_FIX[1]],
    locked: configLocked,
    address: ['https://로 시작하는 도메인만 입력하세요. 경로와 /mcp는 제외합니다.', 'Enter a domain that starts with https:// only, without a path or /mcp.'],
    pinned: issuerRecovery,
    moving: ['주소를 옮기는 중입니다. 먼저 끝내거나 되돌리세요.', 'A move of the address is still open. Finish or undo it first.'],
    backup: ['지금 상태를 데이터 폴더에 복사하지 못해 주소를 바꾸지 않았습니다. 디스크 여유 공간을 확인하세요.',
      'The current state could not be copied in the data folder, so the address was not changed. Check the free disk space.'],
    running: ['신규 연결 받기를 중지하고 서버를 종료한 뒤 주소를 설정하세요.', 'Stop accepting new connections and shut down the server before you set the address.'],
    unavailable: ['서버 실행 여부, 공개 주소와 요청 차단 상태를 확인하세요.', 'Check that the server is running, the public address, and whether requests are blocked.'],
    stale: ['서버, 설정 또는 대기 요청이 바뀌었습니다. 지금 상태를 확인하고 다시 검토하세요.', 'The server, settings or pending requests changed. Check how things stand now and review again.'],
    changed: ['연결, 권한 또는 작업 상태가 바뀌었습니다. 지금 상태를 확인하고 다시 검토하세요.', 'The connection, grants or task state changed. Check how things stand now and review again.'],
    request: ['이 요청은 끝났습니다. ChatGPT에서 다시 연결하세요.', 'This request is over. Connect again in ChatGPT.'],
    redirect: ['현재 허용된 리디렉션 대상이 아닙니다.', 'The redirect target is not currently allowed.'],
    duplicate: ['이미 쓰는 이름입니다. 다른 이름을 넣으세요.', 'That connection name is already in use. Enter a new name.'],
    tunnelTaken: ['이 터널은 이미 다른 연결이 씁니다. 연결마다 터널을 따로 만드세요.', 'Another connection already uses this tunnel. Make a tunnel for each connection.'],
    protect: ['Windows가 키를 암호화하지 못해 아무것도 저장하지 않았습니다. 다시 하세요.', 'Windows could not encrypt the key, so nothing was stored. Try again.'],
    write: ['전체 명령은 파일 쓰기 허용이 필요합니다.', 'All commands requires file writing to be allowed.'],
    folder: ['사용 가능한 작업 폴더를 선택하세요. 보호 폴더와 겹칠 수 없습니다.', 'Choose a usable work folder. It cannot overlap a protected folder.'],
    duplicateFolder: ['같은 폴더를 두 번 선택했습니다. 중복된 항목을 제거하세요.', 'The same folder was chosen twice. Remove the duplicate.'],
    replaced: ['기존 폴더가 교체됐습니다. 해당 경로를 먼저 제외하여 적용한 뒤 새 폴더를 검토하세요.', 'An existing folder was replaced. Remove that path and apply first, then review the new folder.'],
    unchanged: ['현재 허용 범위와 같습니다. 변경할 폴더나 파일·명령 범위를 선택하세요.', 'This is the same as the current scope. Choose folders or file and command limits to change.'],
    _: ['연결 이름과 폴더, 입력 내용을 확인하세요.', 'Check the connection name, folders and input.'],
  },
  grant: {
    duplicate: ['이 연결에서 이미 사용한 작업자 ID입니다. 새 ID를 입력하세요.', 'This agent ID was already used on this connection. Enter a new ID.'],
    inactive: ['연결이 활성 상태가 아닙니다. 닫고 새로고침해 확인하세요.', 'The connection is not active. Close this and refresh to check.'],
    stale: ['검토한 뒤 연결, 권한, 폴더, 실행 중 작업 또는 서버 상태가 바뀌었습니다. 아무것도 바뀌지 않았습니다. 다시 검토하세요.',
      'The connection, grants, folders, running tasks or server state changed after the review. Nothing was changed. Review again.'],
    folder: ['폴더를 쓸 수 없습니다. 존재하는 폴더인지, 보호 폴더나 지정 프로그램 폴더와 겹치지 않는지 확인하세요.',
      'The folder cannot be used. Check that it exists and does not overlap a protected folder or a named program\'s folder.'],
    ended: ['이미 종료됐거나 찾을 수 없는 권한입니다.', 'This grant has already ended or cannot be found.'],
    expired: RESET_FIRST,
    blocked: ['기간을 재설정할 수 없습니다. 권한이 종료됐거나 작업 폴더, 지정 프로그램, 작업 기록이 없어졌거나 바뀌었습니다. 만료 전이면 ‘편집…’으로 고치고, 만료됐으면 ‘회수…’한 뒤 새 작업자 ID로 부여하세요.',
      'The period cannot be reset: the grant has ended, or its work folder, a named program or its task records are gone or changed. Before its expiry, fix it with “Edit…”. After it, use “Retire…”, then grant a new agent ID.'],
    duration: ['파일 읽기 전용은 최대 8,760시간, 쓰기 또는 명령 사용 시 최대 72시간입니다.', 'Read-only access lasts at most 8,760 hours; with writing or commands, at most 72 hours.'],
    selection: ['선택한 항목과 등록 상태를 확인하세요. 가려진 이름은 CLI에서 확인하세요.', 'Check the selected items and their registrations. Check masked names in the CLI.'],
    catalog: ['카탈로그의 파일과 해시, 네임스페이스 중복 및 크기 제한을 확인하세요.', 'Check the catalog\'s file, hash, namespace conflicts and size limits.'],
    ceiling: ['연결에서 허용한 폴더와 파일·명령 범위를 확인하세요.', 'Check the folders and file and command limits allowed for the connection.'],
    _: ['작업자 ID, 폴더와 연결 허용 범위를 확인하세요. 보호 폴더는 사용할 수 없습니다.', 'Check the agent ID, the folder and the connection\'s scope. Protected folders cannot be used.'],
  },
  catalog: {
    duplicate: ['이미 등록된 이름입니다. 바꾸려면 ‘수정본 등록…’을 쓰세요.', 'That name is already registered. To change it, use “Register revision…”.'],
    missing: ['해당 등록을 찾을 수 없습니다. 일반 프로그램은 변경할 수 없습니다.', 'That registration was not found. Regular programs cannot be changed here.'],
    'in-use': ['이 카탈로그를 참조하는 권한이 남아 있습니다. 기간 재설정이 불가능한 만료 권한도 포함됩니다. 회수 전에 관련 권한을 확인하세요.',
      'A grant still refers to this catalog. This includes expired grants even if they cannot be reset. Check the affected grants before retiring them.'],
    'same-file': ['수정본은 내용이 다른 새 파일로 준비하세요.', 'Prepare a revision as a new file with different content.'],
    'old-file': ['기존 매니페스트를 검증할 수 없습니다. 원본을 복구한 후 다시 비교하세요.', 'The existing manifest cannot be verified. Restore the original and compare again.'],
    'skills-changed': ['스킬 자료가 변경되었습니다. 마법사에서 다시 준비하세요.', 'The skill files changed. Prepare them again in the wizard.'],
    inactive: ['연결 또는 등록이 변경되었습니다. 지금 상태를 확인하고 다시 검토하세요.', 'The connection or registration changed. Check how things stand now and review again.'],
    _: ['파일과 SHA-256, 설치 경로를 확인하세요. 이 버전의 마법사에서 준비한 파일이 필요합니다.',
      'Check the file, SHA-256 and installation path. The file must be prepared with this version\'s wizard.'],
  },
  wizard: {
    duplicate: ['이미 등록된 이름입니다. 다른 카탈로그 이름을 사용하세요.', 'That name is already registered. Use another catalog name.'],
    missing: ['수정할 등록을 찾을 수 없습니다. 기존 카탈로그 이름을 확인하세요.', 'The registration to revise was not found. Check the existing catalog name.'],
    inactive: ['연결 상태 또는 명령 범위가 바뀌었습니다. 닫고 새로고침해 확인하세요.', 'The connection state or command limit changed. Close this and refresh to check.'],
    'invalid-list': ['도구가 없거나 이름이 중복되었거나 지원되지 않습니다.', 'There are no tools, or tool names are duplicated or unsupported.'],
    'empty-folder': ['SKILL.md가 있는 하위 폴더가 없습니다. 스킬의 상위 폴더를 입력하세요.', 'No subfolder contains a SKILL.md. Enter the folder that contains the skills.'],
    'invalid-skills': ['고른 스킬을 함께 추가할 수 없습니다. 이름이 비슷한 스킬이 있는지 확인하세요.', 'The chosen skills cannot be added together. Check for skills with similar names.'],
    'invalid-folder': ['이 폴더를 읽을 수 없습니다. 드라이브의 실제 폴더 경로를 넣으세요. 바로가기나 링크 폴더 안은 쓸 수 없습니다.',
      'This folder cannot be read. Enter the path of a real folder on a drive, not one inside a link.'],
    'source-changed': ['가져온 환경의 설정이 바뀌었습니다. 목록을 다시 읽었으니 다시 고르세요.',
      'The settings of the environment you imported from changed. The list was read again: choose again.'],
    'skills-limit': ['검토 한도를 넘었습니다. 더 작은 폴더를 선택하거나 스킬 수를 줄이세요.', 'The review limit was exceeded. Choose a smaller folder or fewer skills.'],
    'skills-changed': ['문서 또는 자료가 바뀌었거나 확인할 수 없습니다. 이전 단계에서 다시 검토하세요.', 'Documents or files changed or cannot be checked. Review them again from the previous step.'],
    'inside-root': ['스킬 상위 폴더 밖의 개인 폴더에 저장하세요.', 'Save in a private folder outside the skills folder.'],
    _: ['서버 정보와 네임스페이스를 확인하세요.', 'Check the server details and the namespace.'],
  },
}
// Windows whose words for some of these are their own (connection.js, address-sheets.js).
REFUSALS.memo = { ...REFUSALS.connection, changed: ['그사이 다른 곳에서 메모가 바뀌었습니다.', 'The memo was changed elsewhere meanwhile.'] }
REFUSALS.gone = { ...REFUSALS.connection, changed: ['연결을 찾을 수 없습니다. 이미 삭제됐을 수 있습니다. 연결 목록을 새로고침하세요.',
  'The connection cannot be found. It may already be deleted. Refresh the connection list.'] }
REFUSALS.delete = { ...REFUSALS.connection, changed: ['검토한 뒤 연결이나 작업이 바뀌어 삭제하지 않았습니다. 다시 읽었으니 다시 확인하세요.',
  'Not deleted: the connection or its tasks changed after the review. It was read again: check it again.'] }
REFUSALS.port = { ...REFUSALS.connection,
  running: ['서버를 종료하고 신규 연결 받기를 중지한 뒤 포트를 바꾸세요.', 'Shut down the server and stop accepting new connections before you change the port.'],
  port: ['1024에서 65535 사이의 포트를 입력하세요.', 'Enter a port from 1024 to 65535.'],
  reserved: ['관리 화면이 쓰는 포트입니다. 다른 포트를 입력하세요.', "That is the manager page's port. Enter another port."],
  unchanged: ['현재 포트와 같습니다. 새 포트를 입력하세요.', 'That is the current port. Enter a new port.'],
  invalid: ['포트 입력을 확인하세요.', 'Check the port you entered.'],
  stale: ['검토한 뒤 서버 상태나 설정이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 다시 검토하세요.',
    'The server state or settings changed after the review. Nothing was changed. Review again.'],
}
// The agent policy sheet (policy.js).
REFUSALS.policy = {
  changed: ['검토한 뒤 연결이나 정책이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 현재 상태를 다시 읽었으니 다시 검토하세요.',
    'The connection or its policy changed after the review. Nothing was changed. The current state was read again: review again.'],
  invalid: ['정책 설정을 확인하세요. 기본 작업 폴더가 하나 있어야 하고, 실행 권한과 승인 방식은 목록의 값이어야 합니다.',
    'Check the policy settings. There must be a default work folder, and the sandbox and approval mode must be values from the list.'],
  folder: ['쓸 수 없는 작업 폴더가 있습니다. 존재하는 로컬 폴더인지, 보호 폴더와 겹치지 않는지 확인하세요.',
    'A work folder cannot be used. Check that it is an existing local folder and does not overlap a protected folder.'],
  duplicateFolder: ['같은 작업 폴더가 두 번 들어 있습니다. 중복된 항목을 제거하세요.', 'The same work folder is listed twice. Remove the duplicate.'],
  drives: ['검토한 뒤 이 PC에 연결된 드라이브(USB 포함)가 바뀌어 적용하지 않았습니다. 새 목록으로 다시 검토했으니 확인하고 적용하세요.',
    'Not applied: the drives connected to this PC, USB too, changed after the review. This is a new review with the present list. Check it, then apply.'],
  unchanged: ['현재 정책과 같습니다. 바꿀 설정을 고르세요.', 'This is the same as the current policy. Choose a setting to change.'],
  inactive: ['활성 연결이 아닙니다. 닫고 새로고침해 연결 상태를 확인하세요.', 'The connection is not active. Close this and refresh to check its state.'],
}
REFUSALS.policy._ = REFUSALS.policy.invalid
REFUSALS.catalog.restricted = REFUSALS.catalog.stale = REFUSALS.catalog.inactive
REFUSALS.wizard.restricted = REFUSALS.wizard.inactive

// Management replies carry a status; anything but "ok" is a refusal and nothing was changed.
export function expectOk(kind, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new OperatorError(T('응답 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.', 'The reply format is not recognized. Check the Ilson version.'), 'protocol')
  if (value.status === 'ok') return value
  const status = typeof value.status === 'string' ? value.status : 'invalid'
  if (status === 'uninitialized') throw new OperatorError(uninitializedText(), status)
  if (status === 'invalid-skills' && Array.isArray(value.names)) {
    const names = value.names.join(', ')
    throw new OperatorError(T(`읽을 수 없는 스킬: ${names}. SKILL.md가 UTF-8 글인지 확인하거나 선택을 해제하세요.`,
      `Cannot be read: ${names}. Check that SKILL.md is UTF-8 text, or clear the choice.`), status)
  }
  const [ko, en] = REFUSALS[kind][status] ?? REFUSALS[kind]._
  throw new OperatorError(T(ko, en), status)
}

// What to show for a failed call. Backend error text is shown only as a short detail.
export function errorText(error, fallback) {
  if (error instanceof OperatorError) return error.message
  if (error instanceof ApiError) {
    // The host sends only a code: the caller's own wording says more than "operation_failed".
    if (error.kind === 'server') return fallback ?? error.message
    if (error.kind === 'protocol') return (fallback ? fallback + ' ' : '') + error.message
    return error.message
  }
  return fallback ?? T('결과를 확인할 수 없습니다. 새로고침 후 상태를 확인하세요.', 'The result cannot be confirmed. Refresh and check the state.')
}

// ---------- vocabulary ----------

export const statusText = code => ({
  issued: T('사용 중', 'In use'), expired: T('만료', 'Expired'),
  ended: T('종료', 'Ended'), blocked: T('차단', 'Blocked'),
})[code] ?? code
export const statusTone = code => ({ issued: 'ok', expired: 'warn', blocked: 'danger', ended: 'muted' })[code] ?? 'muted'
export const commandsText = code => ({
  none: T('명령 없음', 'No commands'), named: T('지정 프로그램만', 'Named programs only'), all: T('전체 명령', 'All commands'),
})[code] ?? code
export const stateText = code => ({ active: T('활성', 'Active'), inactive: T('미활성', 'Inactive'), revoked: T('사용 종료', 'Ended') })[code] ?? code
export const stateTone = code => ({ active: 'ok', inactive: 'warn', revoked: 'muted' })[code] ?? 'muted'
// Why a skill or an MCP server of this PC cannot be used, in the same words wherever it is listed.
export const brokenSkill = x => x.link ? T('링크 폴더는 쓸 수 없습니다. 폴더를 복사해 넣으세요.', 'A linked folder is not used. Copy the folder in instead.') :
  T('SKILL.md가 없거나 읽을 수 없습니다.', 'SKILL.md is missing or cannot be read.')
export const brokenServer = () => T('설정을 읽을 수 없거나, 필요한 값이나 프로그램·폴더가 없습니다.', 'The settings cannot be read, or a required value, the program or its folder is missing.')
export const connectionBadge = c => c.active && c.damaged ? ['danger', T('작업 기록 손상', 'Task record damaged')] : c.active && c.tunnel && c.tunnel.state !== 'off' && c.tunnel.state !== 'starting' && c.tunnel.state !== 'online' ? ['warn', T('터널 확인 필요', 'Check the tunnel')] : c.signedOut ? ['warn', T('다시 연결 필요', 'Reconnect needed')] : [stateTone(c.state), stateText(c.state)]
export const allowedText = yes => yes ? T('허용', 'allowed') : T('금지', 'not allowed')
export const filesText = write => write ? T('읽기·쓰기', 'read and write') : T('읽기 전용', 'read only')
// The preset name for a grant, in risk order.
export function rightsText(write, commands, named) {
  if (commands === 'all') return T('전체 명령', 'All commands')
  if (commands === 'named') return T(`지정 프로그램 ${num(named)}개`, count(named, 'named program', 'named programs')) + (write ? T(' · 쓰기', ' · write') : '')
  return write ? T('읽기·쓰기', 'Read and write') : T('읽기 전용', 'Read only')
}
export const rank = (write, commands) => commands === 'all' ? 3 : commands === 'named' ? 2 : write ? 1 : 0
export const reasonText = code => code === null || code === undefined ? '' : ({
  owner: T('직접 회수', 'retired by owner'), expired: T('만료', 'expired'), ceiling: T('허용 범위 밖', 'outside scope'),
  revoked: T('연결 사용 종료', 'connection ended'), program: T('지정 프로그램 변경', 'named program changed'),
  folder: T('보호 폴더이거나 폴더 없음', 'protected or missing folder'),
})[code] ?? T('기타', 'other')
// Grants that last until the owner turns them off carry this expiry (9999-12-31T23:59:59Z) instead of a date.
export const FOREVER = 253402300799000
export const forever = at => Number(at) >= FOREVER
export const untilOffText = () => T('직접 해제할 때까지', 'Until you turn it off')
export const expiryText = at => forever(at) ? untilOffText() : clock(at)
export const leftText = at => forever(at) ? untilOffText() : left(at)
export const order = code => ({ issued: 0, expired: 1, blocked: 2 })[code] ?? 3
export const toolText = tool => tool === 'pc_exec' ? T('명령', 'command') : tool === 'pc_code' ? T('스크립트', 'script') : tool

// ---------- inventory and connection details ----------

export const nameOk = value => typeof value === 'string' && /^[\p{L}\p{N}_-]{1,40}$/u.test(value)
const nameOf = value => nameOk(value) ? value : '—'
const KEY = /^[A-Za-z0-9_-]{12}$/
const STATES = new Set(['active', 'inactive', 'revoked'])
const COMMANDS = new Set(['none', 'named', 'all'])
const GRANT_STATES = new Set(['issued', 'expired', 'ended', 'blocked'])
const bad = () => new OperatorError(T('연결 목록 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The connection list format is not recognized. Check the Ilson version.'), 'protocol')

function grantRow(row) {
  if (!row || !GRANT_STATES.has(row.status) || !COMMANDS.has(row.commands) || !Number.isFinite(Number(row.expires))) throw bad()
  return {
    agent: nameOf(row.agent), code: row.status, write: !!row.write, commands: row.commands,
    programs: typeof row.programs === 'number' ? row.programs : Array.isArray(row.programs) ? row.programs.length : 0,
    expires: Number(row.expires), detailed: false, folder: null, running: null, reason: null, renewable: null, catalogs: [], programNames: [],
    get masked() { return this.agent === '—' },
  }
}
const toolRow = row => ({ label: nameOf(row?.label), agents: Array.isArray(row?.agents) ? row.agents.map(nameOf) : [] })

// A connection through an OpenAI tunnel: its ID and state. null for one with a sign-in.
const tunnelRow = value => typeof value?.id === 'string' && typeof value.state === 'string' ? { id: value.id, state: value.state } : null
export function parseConnection(row) {
  if (!row || typeof row !== 'object' || !KEY.test(row.key) || !STATES.has(row.state) || !COMMANDS.has(row.commands) ||
      !Array.isArray(row.grants) || !Array.isArray(row.catalogs) || !Array.isArray(row.named)) throw bad()
  const c = {
    key: row.key, label: nameOf(row.label), state: row.state, folderCount: Number(row.folders) || 0, write: !!row.write,
    memo: typeof row.memo === 'string' ? row.memo : '', tunnel: tunnelRow(row.tunnel),
    commands: row.commands, programCount: Number(row.programs) || 0, grants: row.grants.map(grantRow),
    catalogs: row.catalogs.map(toolRow), named: row.named.map(toolRow),
    detailed: false, folders: [], client: '', baseline: null, tasks: [], available: false,
    fullAgent: nameOk(row.fullAgent) ? row.fullAgent : null,
    // Agent policy: unknown (undefined) until the details are read, then null (off) or the policy.
    policy: undefined, pending: null, paused: null,
    // Its sandbox is known from the list already: null when off, undefined from an older Ilson.
    sandbox: row.sandbox === null || SANDBOXES.includes(row.sandbox) ? row.sandbox : undefined,
    damaged: row.damaged === true,
  }
  c.active = c.state === 'active'
  // Approved once, but no client is signed in now. Unknown (false) from an older Ilson.
  c.signedOut = c.active && row.signedIn === false
  c.revoked = c.state === 'revoked'
  c.hasFolders = c.folderCount > 0
  c.allowAll = c.commands === 'all'
  c.canPrepare = c.active && c.commands !== 'none'
  markFull(c)
  return c
}
export function parseInventory(value) {
  if (!Array.isArray(value)) throw bad()
  return value.map(parseConnection)
}
// connection inspect details: one snapshot of the inventory row, folders, tasks and per-grant details in the same order.
export function parseDetails(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.grants) || !Array.isArray(value.folders)) throw bad()
  const c = parseConnection(value.connection)
  if (value.grants.length !== c.grants.length) throw bad()
  c.grants = c.grants.map((g, i) => {
    const d = value.grants[i]
    if (nameOf(d?.agent) !== g.agent || d.status !== g.code) throw bad()
    g.detailed = true
    g.folder = g.masked || typeof d.root !== 'string' ? null : d.root
    g.running = !g.masked && typeof d.running === 'number' ? d.running : null
    g.reason = typeof d.reason === 'string' ? d.reason : null
    g.renewable = typeof d.renewable === 'boolean' ? d.renewable : null
    g.catalogs = Array.isArray(d.catalogs) ? d.catalogs.map(nameOf) : []
    g.programNames = Array.isArray(d.programs) ? d.programs.map(nameOf) : []
    return g
  })
  c.detailed = true
  c.signedOut = c.active && value.signedIn === false
  c.kept = value.kept
  c.memo = typeof value.memo === 'string' ? value.memo : ''
  c.tunnel = tunnelRow(value.tunnel)
  c.folders = value.folders.filter(p => typeof p === 'string')
  c.client = typeof value.client === 'string' ? value.client : ''
  c.baseline = typeof value.baseline === 'string' ? value.baseline : null
  c.tasks = Array.isArray(value.tasks) ? value.tasks : []
  c.available = value.available === true
  if (nameOk(value.fullAgent)) c.fullAgent = value.fullAgent
  else if (value.fullAgent === null) c.fullAgent = null
  markFull(c)
  // The agent policy: null when off. A reply without the field (older Ilson) leaves it unknown (undefined).
  if (value.policy === null) c.policy = null
  else if (value.policy !== undefined) c.policy = parsePolicy(value.policy) ?? undefined
  c.unusable = Array.isArray(value.unusable) ? value.unusable.filter(x => typeof x === 'string') : []
  c.pending = Number.isInteger(value.pending) && value.pending >= 0 ? value.pending : null
  c.paused = Array.isArray(value.paused) ? value.paused.filter(x => typeof x === 'string') : null
  return c
}

// ---------- agent policy ----------
// Three independent settings, as in Codex: which folders are the workspace, the sandbox, and when to ask for approval.
// One agent ID, chosen by the server, carries it.

export const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']
export const APPROVALS = ['on-request', 'never', 'always']
// A new policy starts at full access (the owner's choice for hands-off use); an existing policy is never changed by this.
export const POLICY_DEFAULT = Object.freeze({ sandbox: 'danger-full-access', approval: 'never' })
// One-click combinations, the default first. Folders are never part of a preset.
export const PRESETS = [
  { id: 'full', sandbox: 'danger-full-access', approval: 'never' },
  { id: 'auto', sandbox: 'workspace-write', approval: 'on-request' },
  { id: 'read', sandbox: 'read-only', approval: 'on-request' },
]
export const presetOf = p => PRESETS.find(x => x.sandbox === p.sandbox && x.approval === p.approval)?.id ?? null

export function parsePolicy(v) {
  if (!v || typeof v !== 'object' || !SANDBOXES.includes(v.sandbox) || !APPROVALS.includes(v.approval) || !Array.isArray(v.projects)) return null
  const projects = []
  for (const x of v.projects) {
    if (!x || typeof x.path !== 'string' || !x.path) return null
    projects.push({ path: x.path })
  }
  return { agent: typeof v.agent === 'string' && v.agent ? v.agent : null, sandbox: v.sandbox, approval: v.approval, projects }
}

// A name with the Korean ending for "as": dot5로, dot3으로.
export function asName(name) {
  const code = name.charCodeAt(name.length - 1) - 0xac00, end = code >= 0 && code < 11172 ? code % 28 : /[036]$|dot$/i.test(name) ? 1 : 0
  return name + (end && end !== 8 ? '으로' : '로')
}

export const sandboxText = code => ({
  'read-only': T('읽기 전용', 'Read only'),
  'workspace-write': T('작업 폴더 쓰기', 'Workspace write'),
  'danger-full-access': T('전체 액세스', 'Full access'),
})[code] ?? code
export const approvalText = code => ({
  'on-request': T('필요할 때 묻기', 'Ask when needed'),
  never: T('묻지 않음', 'Never ask'),
  always: T('항상 묻기', 'Always ask'),
})[code] ?? code
export const sandboxTone = code => code === 'danger-full-access' ? 'danger' : code === 'workspace-write' ? 'warn' : 'ok'

// What a combination does, per kind of action: 'allow' | 'ask' | 'refuse'. Matches the server's rules:
// on-request asks for reads and writes outside the workspace, for writes in read-only and for every command,
// except that full access asks nothing; always also asks for every change and command; never refuses whatever
// would need asking.
export function policyEffects(sandbox, approval) {
  const full = sandbox === 'danger-full-access'
  const gated = approval === 'never' ? 'refuse' : 'ask'
  if (full) {
    const ask = approval === 'always' ? 'ask' : 'allow'
    return { read: 'allow', write: ask, outside: ask, commands: ask }
  }
  return {
    read: 'allow',
    write: sandbox === 'read-only' ? gated : approval === 'always' ? 'ask' : 'allow',
    outside: gated,
    commands: gated,
  }
}
// How freely an action runs, lowest first. A change widens access when any kind of action moves up.
export const EFFECT_RANK = Object.freeze({ refuse: 0, ask: 1, allow: 2 })
export function widenedEffects(before, after) {
  const a = policyEffects(before.sandbox, before.approval), b = policyEffects(after.sandbox, after.approval)
  return Object.keys(b).filter(k => EFFECT_RANK[b[k]] > EFFECT_RANK[a[k]])
}
export const effectText = e => ({ allow: T('허용', 'Allowed'), ask: T('승인 후', 'After approval'), refuse: T('거부', 'Refused') })[e]
export const effectTone = e => ({ allow: 'ok', ask: 'warn', refuse: 'muted' })[e]
export function policySummary(p) {
  const main = p.projects[0]?.path ?? '—'
  return [sandboxText(p.sandbox), approvalText(p.approval), T('기본 폴더 ', 'default folder ') + main,
    p.projects.length > 1 ? T(`작업 폴더 ${num(p.projects.length)}개`, count(p.projects.length, 'work folder', 'work folders')) : null].filter(Boolean).join('  ·  ')
}
// Full access: one managed agent with file writing and all commands that lasts until the owner turns it off.
// c.fullGrant is that agent's grant while it is in use; c.full says whether full access is on now.
function markFull(c) {
  c.fullGrant = c.fullAgent ? c.grants.find(g => g.agent === c.fullAgent && g.code === 'issued' && g.commands === 'all') ?? null : null
  c.full = !!c.fullGrant
  for (const g of c.grants) g.managed = !!c.fullAgent && g.agent === c.fullAgent
}

export const summary = c => T(`폴더 ${num(c.folderCount)}개`, count(c.folderCount, 'folder', 'folders')) +
  T('  ·  파일 쓰기 ', '  ·  file writing ') + allowedText(c.write) + '  ·  ' + commandsText(c.commands) +
  T(`  ·  등록 프로그램 ${num(c.programCount)}개`, '  ·  ' + count(c.programCount, 'registered program', 'registered programs'))
export function actual(c) {
  const live = c.grants.filter(g => g.code === 'issued')
  const write = live.filter(g => g.write).length, named = live.filter(g => g.commands === 'named').length
  const all = live.filter(g => g.commands === 'all').length
  return T(`사용 중 작업자 ${num(live.length)}명  ·  쓰기 ${num(write)}  ·  지정 프로그램 ${num(named)}  ·  전체 명령 ${num(all)}`,
    `Agents in use ${num(live.length)}  ·  write ${num(write)}  ·  named programs ${num(named)}  ·  all commands ${num(all)}`)
}
export const runningText = g => g.code === 'ended' ? '—' : g.running === null ? T('미확인', 'unknown') :
  g.running === 0 ? T('없음', 'none') : T(`${num(g.running)}건`, count(g.running, 'task', 'tasks'))
export const grantStatusText = g => g.code === 'ended' && g.reason ? T('종료', 'Ended') + ' · ' + reasonText(g.reason) :
  typeof g.renewable !== 'boolean' ? statusText(g.code) : g.renewable ? T('만료(재설정 가능)', 'Expired (can be reset)') : T('만료(재설정 불가)', 'Expired (cannot be reset)')

// ---------- Windows paths (preflight only; the server checks real folder identities) ----------

export function normPath(value) {
  const match = /^([a-zA-Z]):[\\/](.*)$/.exec(String(value ?? '').trim())
  if (!match) return null
  const parts = []
  for (const part of match[2].split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return match[1].toUpperCase() + ':\\' + parts.join('\\')
}
export function samePath(a, b) {
  const x = normPath(a), y = normPath(b)
  return !!x && !!y && x.toLowerCase() === y.toLowerCase()
}
export function within(parent, path) {
  const a = normPath(parent)?.toLowerCase(), b = normPath(path)?.toLowerCase()
  if (!a || !b) return false
  return a === b || b.startsWith(a.endsWith('\\') ? a : a + '\\')
}
export function relativePath(root, path) {
  const a = normPath(root), b = normPath(path)
  if (!a || !b) return path
  return b.slice(a.endsWith('\\') ? a.length : a.length + 1) || '.'
}
// A full local path as the management scripts accept it: drive letter, no further colon, no control characters.
// A whole drive is written D:\ or D:/ (never D: alone, which means that drive's current folder).
export const isLocalPath = value => /^[a-z]:[\\/][^:\x00-\x1f]*$/i.test(value)
export const isDriveRoot = value => /^[a-z]:[\\/]+$/i.test(String(value ?? '').trim())
export function nextId(agent, used) {
  const stem = agent.replace(/-\d+$/, '')
  for (let i = 2; ; i++) {
    const suffix = '-' + i
    const candidate = stem.slice(0, 40 - suffix.length).replace(/-+$/, '') + suffix
    if (!used.has(candidate)) return candidate
  }
}
export const agentPattern = /^[a-z0-9-]{1,40}$/
export const catalogPattern = /^[a-z][a-z0-9-]{0,39}$/
export const namespacePattern = /^[a-z][a-z0-9_]{0,47}$/
// Connection names as the server shows them: no dash placeholder and nothing that looks like an internal identifier.
export const labelOk = value => nameOk(value) && value !== '—' && !/^[0-9a-f-]{32,40}$/i.test(value)
