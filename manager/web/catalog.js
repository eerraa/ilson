// Catalogs: register, register a revision or unregister a reviewed manifest, and the wizards that prepare
// an MCP or skill manifest. After consent the wizard installs the reviewed selection in Ilson's private library
// (library.js). Without a connection (the Skills and MCP screens) what lands on this PC is on and synced to every
// connection automatically; pinning a reviewed copy on one connection is the advanced, separately reviewed path.
// An external manifest JSON can still be registered by its path. The MCP wizard starts from a pasted URL or command,
// from advanced manual settings, or from a server set up directly in an agent environment; the skill wizard from a skill folder found on
// this PC or a chosen one (sources.js). Every run or connection is confirmed first with its resolved target.
import { T, num, count } from './i18n.js'
import { call, ApiError } from './api.js'
import { h, sheet, button, gate, spacer, consent, check, noteBox, field, copyButton, render, confirmBox, facts, bus } from './dom.js'
import { OperatorError, expectOk, errorText, isLocalPath, samePath, catalogPattern, namespacePattern } from './model.js'
import { openOAuth, oauthPair } from './oauth.js'
import { details } from './connection.js'
import { attempt, reviewHead, consented, closeButton, backButton, doubted, loadFailed, tellFailed, unsettled, uncertain } from './sheet-steps.js'
import { installReviewed } from './library.js'
import { pathRow } from './pick.js'
import { skillFolders, mcpImports, IMPORT_PROFILES, resolveCommand, resolveText, readPasted, downloadRisk, riskText, riskBadge, commandLine, commandConfirm, connectConfirm,
  homeLabel, homeName, importConfirm, localConfirm, runRights, transportText, blockedText, folderLabel, suggestLabel, suggestNamespace, uniqueLabel, hostLabel, summaryFor, matches } from './sources.js'

const catalogStep = async (step, input) => expectOk('catalog', await call('catalog', step, input))
const wizardStep = async (step, input) => expectOk('wizard', await call('wizard', step, input))
// The host reports a step that failed while running only as "operation_failed": say what the step depends on.
async function explained(text, action) {
  try { return await action() } catch (error) {
    throw error instanceof ApiError && error.kind === 'server' ? new OperatorError(text) : error
  }
}
const mono = text => h('span', { class: 'mono' }, text)
const digestLine = (label, digest) => h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, label),
  h('span', { class: 'copyline' }, mono(digest), copyButton(digest)))
const stepper = (n, text) => h('p', { class: 'stepper' }, n ? h('span', { class: 'now' }, `${n} / 3`) : null, text)

// SHA-256 of the UTF-8 text, as lowercase hex. Null where the browser offers no Web Crypto.
async function sha256(text) {
  if (!globalThis.crypto?.subtle) return null
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

// ---------- reviewed changes ----------

const KINDS = { 'mcp-general': ['MCP · 일반 입력', 'MCP · free input'], 'mcp-fixed': ['MCP · 고정 입력', 'MCP · fixed input'],
  'skill-live': ['스킬 · 실시간 자료', 'Skill · live data'] }
const REASONS = { server: ['서버 설정', 'server settings'], declaration: ['도구 선언', 'tool declaration'], input: ['입력 조건', 'input rules'],
  folder: ['폴더', 'folder'], document: ['문서', 'document'], data: ['자료', 'data'], dependency: ['의존성', 'dependencies'] }
const CHANGES = { added: ['추가', 'Added'], removed: ['제거', 'Removed'], changed: ['변경', 'Changed'], kept: ['유지', 'Kept'] }
const TONES = { added: 'ok', removed: 'danger', changed: 'warn', kept: 'muted' }
function kindText(kind) {
  if (kind?.code === 'skill-fixed' && Number.isInteger(kind.files)) return T(`스킬 · 자료 ${num(kind.files)}개 고정`, `Skill · ${count(kind.files, 'file', 'files')} fixed`)
  return KINDS[kind?.code] ? T(...KINDS[kind.code]) : null
}
// The server sends Korean text for the CLI and codes for apps. The codes decide what is shown;
// the Korean text is shown only when a code is unknown.
function changeRow(item) {
  const fallback = { name: typeof item?.name === 'string' ? item.name : '—', change: String(item?.change ?? '—'), kind: String(item?.kind ?? '—'), code: item?.changeCode }
  const shown = CHANGES[item?.changeCode]
  const kinds = Array.isArray(item?.kinds) ? item.kinds.map(kindText) : []
  const reasons = Array.isArray(item?.reasons) ? item.reasons.map(r => REASONS[r]) : []
  if (!shown || !kinds.length || kinds.some(k => !k) || reasons.some(r => !r)) return fallback
  const scope = kinds.join(' → ')
  return { ...fallback, change: T(...shown), kind: reasons.length ? scope + '  ·  ' +
    T(reasons.map(r => r[0]).join('·') + ' 변경', 'changed: ' + reasons.map(r => r[1]).join(', ')) : scope }
}
function changesTable(rows) {
  if (!rows.length) return h('p', { class: 'muted' }, T('비교할 항목이 없습니다.', 'There are no entries to compare.'))
  return h('div', { class: 'table-wrap tall' }, h('table', { class: 'stackable' },
    h('thead', null, h('tr', null, h('th', null, T('구분', 'Change')), h('th', null, T('이름', 'Name')), h('th', null, T('공개 범위 및 변경 사항', 'Exposure and changes')))),
    h('tbody', null, rows.map(row => h('tr', null,
      h('td', { 'data-label': T('구분', 'Change') }, h('span', { class: 'badge ' + (TONES[row.code] ?? 'muted') }, row.change)),
      h('td', { 'data-label': T('이름', 'Name'), class: 'mono' }, row.name),
      h('td', { 'data-label': T('범위', 'Exposure') }, row.kind))))))
}

// ---------- register, revision, unregister ----------

// mode: 'add' | 'replace' | 'remove'. Resolves to { grant: label } when the owner goes on to grant the catalog,
// true after any applied change, otherwise undefined.
export async function openCatalog(key, mode, preset = {}) {
  // Advanced: pinning a reviewed copy (a catalog) on one connection by hand. Normal use needs none of this.
  const operation = () => ({ add: T('고정', 'Pin'), replace: T('고정한 사본 바꾸기', 'Replace pinned copy'), remove: T('고정 해제', 'Unpin') })[mode]
  const title = () => ({ add: T('연결에 사본 고정 (고급)', 'Pin a copy on the connection (advanced)'), replace: T('고정한 사본 바꾸기 (고급)', 'Replace pinned copy (advanced)'),
    remove: T('사본 고정 해제 (고급)', 'Unpin copy (advanced)') })[mode]
  const s = sheet({ title: title(), wide: true })
  let c = null
  const name = h('input', { type: 'text', maxlength: '40', autocomplete: 'off', spellcheck: 'false', placeholder: 'notes-demo', value: preset.label ?? '', 'data-fk': 'name' })
  const existing = h('select', { 'data-fk': 'existing' })
  const file = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'D:\\Private\\ilson\\notes-demo.json', value: preset.file ?? '', 'data-fk': 'file' })
  const digest = h('input', { type: 'text', maxlength: '64', autocomplete: 'off', spellcheck: 'false', class: 'mono', value: preset.digest ?? '', 'data-fk': 'digest' })

  async function load(message, kind) {
    s.title(title())
    const r = await attempt(s, null, () => details(key))
    if (r.error) return loadFailed(s, () => load())
    c = r.value
    s.target(`${c.label}  ·  ${c.key}`)
    if (!c.canPrepare) {
      s.onRefresh = () => load()
      s.show([noteBox(T('활성 연결과 명령 범위를 확인하세요. 사본은 지정 프로그램이나 전체 명령을 허용한 활성 연결에만 고정할 수 있습니다.',
        'Check that the connection is active and allows commands. A copy can be pinned only on active connections that allow named programs or all commands.'), 'warn')],
      [spacer(), closeButton(s, 'primary')])
      return s.say('')
    }
    const wanted = existing.value || preset.label
    render(existing, labels().map(label => h('option', { value: label, selected: label === wanted }, label)))
    edit(message, kind)
  }
  const labels = () => c.catalogs.map(x => x.label).filter(x => x !== '—')

  function edit(message, kind) {
    s.onRefresh = () => load()
    s.title(title())
    const none = mode !== 'add' && !labels().length
    s.show([
      h('p', { class: 'sub' }, ({
        add: T('보통은 필요 없습니다. 에이전트 정책을 켜면 켜 둔 스킬과 MCP가 자동으로 적용됩니다. 검토한 사본을 이 연결에만 그대로 고정할 때 씁니다. 검토한 사본은 경로와 SHA-256이 미리 채워지고, 외부 매니페스트 JSON은 전체 경로와 SHA-256을 넣은 뒤 같은 위치에 보관하세요.',
          'Usually not needed: with an agent policy, skills and MCP that are on apply automatically. Use this to pin a reviewed copy on this connection only. A reviewed copy comes with its path and SHA-256 filled in; for an external manifest JSON, enter its full path and SHA-256 and keep it in the same place.'),
        replace: T('같은 이름으로 고정한 사본을 새 검토 사본으로 바꿉니다.', 'Replaces the copy pinned under the same name with a new reviewed copy.'),
        remove: T('이 연결에서 고정만 해제합니다. 원본 매니페스트와 스킬 폴더는 그대로 둡니다.',
          'Only unpins it from this connection. The original manifest and skill folders stay.'),
      })[mode]),
      mode === 'add' ? field(T('새 카탈로그 이름', 'New catalog name'), name, T('영문 소문자로 시작하고 소문자·숫자·하이픈을 사용합니다.', 'Starts with a lowercase letter; lowercase letters, digits and hyphens.')) :
        none ? noteBox(T('이 연결에 고정한 사본이 없습니다.', 'No copy is pinned on this connection.'), 'warn') :
        field(T('기존 카탈로그', 'Existing catalog'), existing),
      mode === 'remove' ? null : h('div', { class: 'form-grid' },
        field(T('매니페스트 경로', 'Manifest path'), pathRow(file, 'manifest'), T('설치한 항목은 자동으로 채워집니다. 외부 파일은 로컬 폴더의 .json 전체 경로', 'Filled in for installed items. For an external file, the full path of a local .json file')),
        field(T('확인한 SHA-256', 'Confirmed SHA-256'), digest, T('64자리 16진수', '64 hexadecimal characters'))),
      h('div', { class: 'note' }, h('strong', null, T('적용 전 확인', 'Before you apply')), h('ul', { class: 'bullets gap-top-sm' },
        h('li', null, T('사용 중이거나 기간을 재설정할 수 있는 권한이 쓰는 카탈로그는 바꾸거나 고정 해제할 수 없습니다.', 'A catalog used by a grant that is in use, or whose period can still be reset, cannot be changed or unpinned.')),
        h('li', null, T('고정해도 작업자 권한은 부여되지 않습니다. 서버나 스크립트도 실행하지 않습니다.', 'Pinning grants no agent access. It does not run the server or any script.')))),
    ], [closeButton(s), spacer(), none ? null : button(T('변경 검토', 'Review changes'), 'primary', review)])
    s.say(message ?? T('검토 단계에서는 아무것도 바뀌지 않습니다.', 'Reviewing changes nothing.'), kind)
  }

  async function review() {
    if (s.busy) return
    const label = mode === 'add' ? name.value.trim() : existing.value
    if (!catalogPattern.test(label ?? '')) return s.say(T('카탈로그 이름을 확인하세요. 영문 소문자로 시작하고 소문자·숫자·하이픈을 사용합니다.',
      'Check the catalog name. It starts with a lowercase letter and uses lowercase letters, digits and hyphens.'), 'error')
    const request = { key, label, action: mode }
    if (mode !== 'remove') {
      const path = file.value.trim().replace(/^"(.*)"$/, '$1').trim(), sha = digest.value.trim().toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(sha) || !isLocalPath(path) || !/\.json$/i.test(path))
        return s.say(T('검토한 매니페스트의 전체 경로(.json)와 64자리 SHA-256을 입력하세요.', 'Enter the full path (.json) of the reviewed manifest and its 64-character SHA-256.'), 'error')
      request.file = path
      request.digest = sha
    }
    const r = await attempt(s, T('확인 중…', 'Checking…'), () => catalogStep('preview', request))
    if (r.error) return
    const reply = r.value
    const rows = Array.isArray(reply.changes) ? reply.changes.map(changeRow) : []
    const counts = new Map()
    for (const row of rows) counts.set(row.change, (counts.get(row.change) ?? 0) + 1)
    const missing = reply.unavailable === true
    const agree = consent(missing ? T('기존 파일을 확인할 수 없음을 이해하고 고정을 해제합니다.', 'I understand the current file cannot be read, and I unpin it.') :
      T(`대상 연결과 변경점을 확인했으며 ${operation()}에 동의합니다.`, `I have checked the connection and the changes, and I agree to: ${operation()}.`), mode === 'remove')
    s.onRefresh = null
    s.title(title() + T(' · 검토', ' · review'))
    s.show([
      reviewHead(`${label}   ·   ${operation()}   ·   ` + [...counts].map(([change, n]) => `${change} ${num(n)}`).join('   ')),
      h('section', { class: 'sheet-section' }, h('h3', null, T('변경점', 'Changes')), changesTable(rows)),
      missing ? noteBox(T('기존 파일을 확인할 수 없어 항목 비교가 불가능합니다.', 'The current file cannot be read, so entries cannot be compared.'), 'warn') : null,
      // The exact registered name and the files' hashes, for checking: folded away.
      h('details', { class: 'more' }, h('summary', null, T('기술 정보', 'Technical details')),
        facts([[T('등록 이름', 'Registered name'), mono(`catalog-${label}`)],
          [T('기존 SHA-256', 'Current SHA-256'), typeof reply.previous === 'string' ? mono(reply.previous) : null],
          [T('새 SHA-256', 'New SHA-256'), request.digest ? mono(request.digest) : null]].filter(([, v]) => v))),
      agree.label,
    ], [backButton(() => edit(T('입력을 고친 뒤 다시 검토하세요.', 'Correct the input and review again.'))), spacer(),
      consented(operation(), mode === 'remove' ? 'danger-filled' : 'primary', [agree], () => apply({ ...request, revision: reply.revision }))])
    s.say(missing ? T('기존 파일을 확인할 수 없어 항목 비교가 불가능합니다.', 'The current file cannot be read, so entries cannot be compared.') :
      mode === 'remove' ? T('검토만 했습니다. 파일은 그대로 두고 고정만 해제합니다.', 'Reviewed only. The files stay; only the pin is removed.') :
      T('검토만 했습니다. 작업자 권한은 바뀌지 않습니다.', 'Reviewed only. Agent grants do not change.'))
  }

  async function apply(request) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), () => catalogStep('apply', request))
    if (r.error) return unsettled(s, r.error) || load(errorText(r.error), 'error')
    s.result = true
    s.onRefresh = null
    s.title(title())
    const grantable = mode !== 'remove' && c.hasFolders
    s.show([h('div', { class: 'review-head' }, h('strong', null, `${request.label}   ·   ` + T(`${operation()} 완료`, `${operation()}: done`)))],
      [closeButton(s, grantable ? 'quiet' : 'primary'), spacer(),
        grantable ? button(T('작업자에게 부여…', 'Grant to an agent…'), 'primary', () => s.close({ grant: request.label })) : null])
    s.say(mode === 'remove' ? T('✓ 고정을 해제했습니다. 원본 파일은 그대로입니다. 닫으면 목록을 갱신합니다.', '✓ Unpinned. The original files stay. Closing refreshes the list.') :
      T('✓ 고정했습니다. 아직 어떤 작업자도 이 사본을 쓸 수 없습니다. 작업자에게 부여하거나 닫으세요.', '✓ Pinned. No agent can use this copy yet. Grant it to an agent or close.'), 'ok')
  }

  load()
  return s.closed
}

// ---------- wizards ----------

// A JSON object of string, number or true/false values with no repeated keys; null for anything else.
function flatObject(text) {
  const token = /\s*(?:("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")|([{}:,])|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false))/y
  const out = Object.create(null), keys = new Set()
  let at = 0
  const next = () => {
    token.lastIndex = at
    const m = token.exec(text)
    if (m) at = token.lastIndex
    return m
  }
  const end = () => /^\s*$/.test(text.slice(at)) ? out : null
  let m = next()
  if (m?.[2] !== '{') return null
  m = next()
  if (m?.[2] === '}') return end()
  for (;;) {
    if (m?.[1] === undefined) return null
    const key = JSON.parse(m[1])
    if (!key || key.length > 256 || keys.has(key)) return null
    keys.add(key)
    if (next()?.[2] !== ':') return null
    m = next()
    if (m?.[1] !== undefined) out[key] = JSON.parse(m[1])
    else if (m?.[3] !== undefined && Number.isFinite(Number(m[3]))) out[key] = Number(m[3])
    else if (m?.[4] !== undefined) out[key] = m[4] === 'true'
    else return null
    m = next()
    if (m?.[2] === '}') return end()
    if (m?.[2] !== ',') return null
    m = next()
  }
}

// Remembered while this page is open (nothing is stored): how the last MCP server was added, the environment imported from
// and its search, and the last skills folder. Repeated imports start where the owner left off.
const remembered = { origin: 'quick', source: '', query: '', root: '' }
// Launchers whose file name says nothing about the server: the name comes from the command or folder instead.
const GENERIC_PROGRAMS = new Set(['node', 'python', 'python3', 'py', 'pythonw', 'uv', 'uvx', 'npx', 'npm', 'pnpm', 'bun', 'bunx', 'deno',
  'java', 'javaw', 'dotnet', 'cmd', 'powershell', 'pwsh', 'docker', 'podman', 'server', 'mcp'])

// Only well-formed local options are used; anything else opens the ordinary wizard.
// Skills: { root, names, replace?, edited?, changes? }. replace maps a skill name to the revision of its copy on this PC that may be
// overwritten. edited names the copies that hold edits made on this PC (left out: all of them may). changes maps a name to the files
// that differ, seen from the copy: { added, changed, removed }.
function localSkillsOption(local) {
  if (!local || typeof local !== 'object' || typeof local.root !== 'string' || !isLocalPath(local.root.trim()) || !Array.isArray(local.names)) return null
  const names = [...new Set(local.names.filter(n => typeof n === 'string' && n.length > 0 && n.length <= 200))]
  if (!names.length) return null
  const replace = {}
  if (local.replace && typeof local.replace === 'object' && !Array.isArray(local.replace))
    for (const [n, revision] of Object.entries(local.replace)) if (names.includes(n) && typeof revision === 'string' && revision) replace[n] = revision
  const edited = Object.keys(replace).filter(n => !Array.isArray(local.edited) || local.edited.includes(n))
  const files = v => Array.isArray(v) ? v.filter(x => typeof x === 'string') : []
  const changes = {}
  for (const n of Object.keys(replace)) {
    const c = local.changes?.[n]
    if (c && typeof c === 'object') changes[n] = { added: files(c.added), changed: files(c.changed), removed: files(c.removed) }
  }
  return { root: local.root.trim(), names, replace, edited, changes }
}
// MCP: { name, revision, target, transport }. Anything but 'http' is treated as a program that runs.
function localMcpOption(local) {
  if (!local || typeof local !== 'object' || typeof local.name !== 'string' || !local.name || local.name.length > 200 || typeof local.revision !== 'string' || !local.revision) return null
  return { name: local.name, revision: local.revision, target: typeof local.target === 'string' ? local.target : '', transport: local.transport === 'http' ? 'http' : 'stdio' }
}

// skills: prepare a skill catalog instead of an MCP one. revisionOf: the registered catalog to revise.
// importing: true starts on "Import from agents" (skills: the folders found on this PC first), false always starts on
// "Add new" (skills: the folder box first, empty), and leaving it out returns to how the last server was added. local: review a skill set or an MCP server from this PC's own
// settings into a reviewed copy (see localSkillsOption and localMcpOption); the host decides namespaces and never rewrites the
// settings, and with skills replace the owner agrees to overwrite the listed copies on this PC.
// Resolves to { grant: label } when the owner registers the file and goes on to grant it, true after a registration.
export async function openWizard(key, { skills = false, revisionOf = null, importing = null, local = null } = {}) {
  const localSkills = skills && !revisionOf ? localSkillsOption(local) : null
  const localMcp = !skills && !revisionOf ? localMcpOption(local) : null
  const isLocal = !!(localSkills || localMcp)
  const overwrite = () => localSkills ? Object.keys(localSkills.replace) : []
  // Sharing wording only for a local review into a copy; updating copies on this PC reads as an install.
  const sharing = !!localMcp || (!!localSkills && !overwrite().length)
  // Added, imported or updated from the Skills and MCP screens: on, and synced to the connections automatically.
  const synced = key === null && !revisionOf && !sharing
  const title = () => revisionOf ? (skills ? T('스킬 수정본 준비', 'Prepare skills revision') : T('MCP 수정본 준비', 'Prepare MCP revision')) :
    localSkills ? (overwrite().length ? T('스킬 업데이트', 'Update skills') : T('검토한 스킬 사본 만들기 (고급)', 'Make a reviewed skill copy (advanced)')) :
    localMcp ? T('검토한 MCP 사본 만들기 (고급)', 'Make a reviewed MCP copy (advanced)') :
    skills ? (importing === true ? T('스킬 가져오기', 'Import skills') : T('스킬 추가', 'Add skills')) : T('MCP 서버 추가', 'Add MCP server')
  // Closing with Esc or × after the server answered asks first: the choices and review are not kept anywhere.
  const s = sheet({ title: title(), wide: true, guard: async () => !source || !!saved || confirmBox({
    title: T('추가를 그만둘까요?', 'Stop adding?'), verb: T('그만두기', 'Stop'), cancel: T('계속하기', 'Keep going'),
    body: T('선택과 검토 내용이 사라집니다.', 'Your choices and review will be lost.') }) })
  const text = (props = {}) => h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', ...props })
  const name = text({ maxlength: '40', placeholder: skills ? 'agents-skills' : 'notes-demo', value: revisionOf ?? '', readOnly: !!revisionOf, 'data-fk': 'name' })
  const replacing = check(T('이미 등록한 카탈로그의 수정본 준비 (같은 이름)', 'Prepare a revision of a registered catalog (same name)'),
    { checked: !!revisionOf, disabled: !!revisionOf })
  const space = text({ maxlength: '48', placeholder: skills ? 'agents_skills' : 'notes', 'data-fk': 'space' })
  const purpose = text({ maxlength: '300', 'data-fk': 'purpose' })
  const program = text({ placeholder: 'C:\\Tools\\server.exe', 'data-fk': 'program' })
  const cwd = text({ placeholder: 'D:\\Private\\mcp\\notes', 'data-fk': 'cwd' })
  const args = h('textarea', { rows: '3', spellcheck: 'false', 'data-fk': 'args' })
  const url = text({ inputmode: 'url', placeholder: 'https://example.org/mcp', 'data-fk': 'url' })
  const account = text({ maxlength: '90', 'data-fk': 'account' })
  const root = text({ placeholder: 'D:\\Private\\skills', 'data-fk': 'root' })
  // The one box most owners need: a URL, a launch command, an install line or a config JSON.
  const paste = h('textarea', { rows: '2', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', class: 'mono', 'data-fk': 'paste',
    placeholder: 'https://mcp.example.com/mcp\nnpx -y @upstash/context7-mcp' })
  // Search boxes live as long as the sheet: filtering hides rows and never rebuilds the box being typed in,
  // so the caret and an IME composition survive.
  const skillSearch = text({ type: 'search', maxlength: '80', placeholder: T('이름 또는 경로 검색', 'Search names or paths'), 'aria-label': T('스킬 검색', 'Search skills'), 'data-fk': 'skill-search' })
  const importSearch = text({ type: 'search', maxlength: '80', placeholder: T('이름, ID 또는 대상 검색', 'Search names, IDs or targets'), 'aria-label': T('가져올 서버 검색', 'Search servers to import'),
    value: remembered.query, 'data-fk': 'import-search' })
  // origin: 'quick' (paste), 'manual' (advanced settings) or 'import' (from an agent environment). lastAdd: the add mode to return to.
  let lastAdd = remembered.origin === 'manual' ? 'manual' : 'quick'
  let transport = 'stdio', auth = 'none', origin = localMcp ? 'local' : importing === true ? 'import' : importing === false ? lastAdd : remembered.origin, sourceKind = 'stdio'
  // Skills: "Add" starts from the folder box, "Import" from the folders found on this PC.
  const folderFirst = skills && importing === false && !localSkills
  // localStale: the pinned local settings changed since the list was read; this sheet cannot go on with them.
  // localMissing: chosen local skill names the folder no longer holds.
  let localStale = false, localMissing = []
  let target = null, source = null, tools = [], picks = new Map(), names = [], links = new Map(), chosen = new Set(), reviewed = null, saved = null
  let skillIndex = 0, skillView = 'scope'
  // phase: which step is on screen. Only step 1 reports the state of its inputs as they change.
  let phase = 'start', fold = null, foldSummary = null
  // imports: servers set up in the agent environments, once read. importProfiles: the environments found, with counts.
  // importState: 'idle' | 'loading' | 'failed' | 'ready'. importSource: the environment shown. sourceRef: the server chosen.
  let imports = [], importProfiles = [], importIssues = [], importState = 'idle', importSource = remembered.source, sourceRef = null, signIn = null
  let importRows = [], importShown = null
  let skillRows = [], skillShown = null, linkGroup = null
  // found: skill folders on this PC. foundState as importState.
  let found = null, foundState = 'idle', foundError = ''
  // pasted: what the paste box holds. resolved: the host's answer for one command line, { line, status, item?, source?, message? }.
  let pasted = readPasted(''), resolved = null, resolveTimer = 0, resolveSeq = 0, quickKind = null, focusPaste = true
  // used: catalog names taken on this connection or installed from this sheet. added*: what this sheet installed.
  const used = new Set(), addedRefs = new Set(), addedSkills = new Map()
  // The MCP settings on this PC. Adding a new server also adds it there under its catalog name, and the host skips that
  // when the name or namespace is taken, so suggestions avoid both and a typed name that clashes is refused here.
  // Read again before running and before installing. Not read for skills, revisions or a server set up on this PC.
  const checksLocal = !skills && !revisionOf && !localMcp
  const onPc = { names: new Set(), spaces: new Set() }
  let lastFill = null, told = ''
  const group = 'import-' + Math.random().toString(36).slice(2)
  const auto = { name: '', space: '', purpose: '', account: '' }
  const viewBox = h('div', { class: 'sheet-section' })
  const quickInfo = h('div', { class: 'stack', 'aria-live': 'polite' })
  const quickExtra = h('div', { class: 'stack' })

  // ----- inputs, suggestions and the status line -----

  const clean = value => value.trim().replace(/^"(.*)"$/, '$1').trim()
  const namespaceOk = ns => namespacePattern.test(ns) && ns !== 'ilson' && !ns.includes('__') && !ns.endsWith('_')
  const chosenItem = () => imports.find(item => item.ref === sourceRef) ?? null
  const lede = (ko, en) => h('p', { class: 'sub lede' }, T(ko, en))
  // A suggestion fills only an empty box or replaces an earlier suggestion, never what the owner typed.
  function suggest(input, slot, value) {
    if (input.readOnly || !value) return
    const current = input.value.trim()
    if (current && current !== auto[slot]) return
    input.value = value
    auto[slot] = value
  }
  const suggestSpace = () => suggest(space, 'space', suggestNamespace(name.value.trim()))
  // A name is free for a suggestion when no catalog here and no server on this PC uses it or the namespace it suggests.
  const nameFree = label => !used.has(label) && !onPc.names.has(label) && !onPc.spaces.has(suggestNamespace(label))
  // Name, namespace and description from a source. A name already taken gets a number, and the namespace follows it.
  function fill(label, ns) {
    const want = suggestLabel(label)
    if (!want) return
    lastFill = [label, ns]
    suggest(name, 'name', uniqueLabel(want, { has: label => !nameFree(label) }))
    const now = name.value.trim()
    suggest(space, 'space', ns && namespaceOk(ns) && now === want && !onPc.spaces.has(ns) ? ns : suggestNamespace(now))
    if (!skills) suggest(purpose, 'purpose', summaryFor(now || want))
    syncSummary()
  }
  // Reads the names and namespaces of the MCP servers on this PC. A failed read keeps the last one: the host still never overwrites,
  // and the result says what it skipped.
  async function readOnPc() {
    if (!checksLocal) return
    let value
    try { value = await call('mcp', 'list', {}) } catch { return }
    if (!value || !Array.isArray(value.items)) return
    const names = new Set(), spaces = new Set()
    for (const x of value.items) {
      if (!x || typeof x.name !== 'string' || !x.name) continue
      names.add(x.name)
      // As the host reads it: the namespace set on the entry, else the one a catalog name gives.
      const ns = typeof x.namespace === 'string' && x.namespace ? x.namespace :
        catalogPattern.test(x.name) ? (x.name === 'ilson' ? 'ilson_mcp' : x.name.replaceAll('-', '_')) : ''
      if (ns) spaces.add(ns)
    }
    onPc.names = names
    onPc.spaces = spaces
  }
  // After a fresh read, a suggested name or namespace that became taken is suggested again; a typed one is left for problem().
  function resuggest() {
    if (!checksLocal || !lastFill) return false
    const before = name.value.trim() + '/' + space.value.trim()
    const autoName = name.value.trim() === auto.name, autoSpace = space.value.trim() === auto.space
    if (autoName && !nameFree(auto.name)) name.value = ''
    if (autoSpace && onPc.spaces.has(auto.space)) space.value = ''
    if (!name.value.trim() || !space.value.trim()) fill(...lastFill)
    return before !== name.value.trim() + '/' + space.value.trim()
  }
  // A typed name or namespace a server on this PC already uses: the copy would be made but not added on this PC.
  function onPcProblem() {
    if (!checksLocal || replacing.input.checked) return null
    const label = name.value.trim(), ns = space.value.trim()
    if (onPc.names.has(label)) return { el: name, text: T(`이 PC의 MCP 설정에 ‘${label}’ 서버가 이미 있습니다. 다른 이름을 쓰세요. 기존 서버는 덮어쓰지 않습니다.`,
      `A server named “${label}” is already in the MCP settings on this PC. Use another name; the existing server is never overwritten.`) }
    if (onPc.spaces.has(ns)) return { el: space, text: T(`이 PC의 다른 MCP 서버가 ‘${ns}’ 네임스페이스를 이미 씁니다. 다른 네임스페이스를 쓰세요.`,
      `Another MCP server on this PC already uses the namespace “${ns}”. Use another namespace.`) }
    return null
  }
  function programLabel(path) {
    const file = clean(path).split(/[\\/]/).pop()?.replace(/\.[a-z0-9]{1,4}$/i, '') ?? ''
    return GENERIC_PROGRAMS.has(file.toLowerCase()) ? '' : file
  }
  function syncSummary() {
    if (foldSummary) foldSummary.textContent = `  ·  ${name.value.trim() || '—'}` + (localMcp ? '' : `  /  ${space.value.trim() || '—'}`)
  }
  // The status line of step 1 says what it still needs.
  const tellStatus = () => s.say(told = statusText())
  // Any edit replaces an earlier error with the current state of the inputs, so no stale error stays on screen.
  function edited() {
    if (phase !== 'setup') return
    syncSummary()
    tellStatus()
  }
  // What step 1 shows was read meanwhile. How the owner's own step goes, or went, stays in the status line.
  function arrived() {
    if (!s.dialog.isConnected || phase !== 'setup') return
    drawSetup()
    if (s.note.textContent === told) tellStatus()
  }
  name.addEventListener('input', () => { suggestSpace(); edited() })
  root.addEventListener('input', () => { fill(folderLabel(root.value)); edited() })
  program.addEventListener('input', () => { fill(programLabel(program.value)); edited() })
  url.addEventListener('input', () => { fill(hostLabel(url.value.trim())); edited() })
  paste.addEventListener('input', pastedChanged)
  // Enter on a one-line paste goes on, as in a search box. The next step always asks before anything runs.
  paste.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !paste.value.includes('\n')) { event.preventDefault(); discover() }
  })
  for (const el of [space, purpose, cwd, args, account]) el.addEventListener('input', edited)
  replacing.input.addEventListener('change', edited)
  // The status line already describes a picked path.
  for (const el of [root, program, cwd]) el.addEventListener('ilson-picked', event => event.preventDefault())
  skillSearch.addEventListener('input', filterSkills)
  importSearch.addEventListener('input', () => { remembered.query = importSearch.value; filterImports() })
  if (revisionOf) suggestSpace()

  function labelProblem() {
    const label = name.value.trim(), ns = space.value.trim()
    if (!catalogPattern.test(label)) return { el: name, text: label ? T('카탈로그 이름은 영문 소문자로 시작하고 소문자·숫자·하이픈만 씁니다.',
      'A catalog name starts with a lowercase letter and uses only lowercase letters, digits and hyphens.') : T('카탈로그 이름을 입력하세요.', 'Enter a catalog name.') }
    if (!localMcp && !namespaceOk(ns)) return { el: space, text: ns ? T('네임스페이스는 소문자로 시작하고 소문자·숫자·밑줄만 씁니다. ilson, 연속·끝 밑줄은 안 됩니다.',
      'A namespace starts with a lowercase letter and uses lowercase letters, digits and underscores. Not ilson, no double or trailing underscores.') : T('네임스페이스를 입력하세요.', 'Enter a namespace.') }
    return onPcProblem()
  }
  const purposeProblem = () => purpose.value.trim() ? null : { el: purpose, text: T('작업자에게 보일 설명을 입력하세요.', 'Enter the description shown to agents.') }
  // { config } for a URL, or { el, text } saying what is wrong with it.
  function httpConfig(address, el) {
    let u = null
    try { u = new URL(address) } catch { /* reported below */ }
    if (!u || u.username || u.password || /[?#\\\x00-\x1f\x7f]/.test(address) ||
        !(u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname))))
      return { el, text: address ? T('HTTPS 주소 또는 이 PC의 http://127.0.0.1 주소를 입력하세요. 쿼리와 비밀값은 넣지 마세요.',
        'Enter an HTTPS URL or http://127.0.0.1 on this PC, without a query or secrets.') : T('MCP 주소를 입력하세요.', 'Enter the MCP URL.') }
    const href = u.href, alias = account.value.trim()
    if (auth === 'none') return { config: { url: href } }
    if (auth === 'oauth' && /^[a-z][a-z0-9_-]{0,39}$/.test(alias)) return { config: { url: href, auth: { oauth: alias } } }
    if (auth === 'key' && (/^ILSON_MCP_[A-Z0-9_]{1,80}$/.test(alias) || (href === 'https://mcp.exa.ai/mcp' && /^EXA_API_KEY(?:_2)?$/.test(alias))))
      return { config: { url: href, auth: { apiKeyEnv: alias } } }
    return { el: account, text: T('계정 별칭 또는 환경 변수 이름을 확인하세요. 키 값은 넣지 마세요.', 'Check the account alias or environment variable name. Never enter a key.') }
  }
  const manualHttp = () => transport === 'sandbox' ? { config: { appSandbox: true } } : httpConfig(url.value.trim(), url)
  const currentResolved = () => pasted.kind === 'command' && resolved?.line === pasted.line ? resolved : null
  // The first thing step 1 still needs, as { el, text }, or null when it is ready. The source comes first:
  // the name fields are folded away and filled in from it.
  function problem() {
    if (skills) {
      const folder = clean(root.value)
      if (!folder) return { el: root, text: found?.length ? T('찾은 폴더를 누르거나 다른 폴더를 고르세요.', 'Press a folder found on this PC, or choose another folder.') :
        T('스킬 폴더를 고르세요.', 'Choose a skills folder.') }
      if (!isLocalPath(folder) || folder.length > 256) return { el: root, text: T('스킬 폴더의 전체 경로를 입력하세요. 예) D:\\skills', 'Enter the full path of the skills folder, e.g. D:\\skills') }
      return labelProblem()
    }
    if (origin === 'local') return localStale ? { el: null, text: staleText() } : labelProblem()
    if (origin === 'import') {
      if (importState === 'failed') return { el: null, text: T('설정을 읽지 못했습니다. ‘다시 확인’을 누르세요.', 'The settings could not be read. Press “Check again”.') }
      if (importState !== 'ready') return { el: null, text: T('에이전트 환경의 설정을 읽는 중…', 'Reading the agent environments\' settings…') }
      if (!chosenItem()) return { el: null, text: !importProfiles.length ? T('가져올 환경이 없습니다. ‘새로 추가’를 쓰세요.', 'There is no environment to import from. Use “Add new”.') :
        imports.some(item => item.profile === importSource && !item.blocked) ? T('가져올 서버를 하나 고르세요.', 'Choose one server to import.') :
          T('이 환경에는 가져올 수 있는 서버가 없습니다.', 'There is no server to import here.') }
      return labelProblem()
    }
    if (origin === 'quick') {
      if (pasted.kind === 'empty') return { el: paste, text: T('MCP 주소나 실행 명령을 붙여넣으세요.', 'Paste an MCP URL or a launch command.') }
      if (pasted.kind === 'bad') return { el: paste, text: pasted.problem }
      if (pasted.kind === 'url') {
        const http = httpConfig(pasted.url, paste)
        if (!http.config) return http
      } else {
        const r = currentResolved()
        if (!r || r.status === 'pending') return { el: null, text: T('명령을 확인하는 중… 아무것도 실행하지 않습니다.', 'Checking the command… nothing is run.') }
        if (r.status !== 'ok') return { el: paste, text: r.status === 'error' ? r.message : resolveText(r.status) }
      }
      return labelProblem() ?? purposeProblem()
    }
    if (transport === 'stdio') {
      if (!isLocalPath(clean(program.value)) || !/\.exe$/i.test(clean(program.value)))
        return { el: program, text: T('실행 파일의 전체 경로를 입력하세요. 예) C:\\Tools\\server.exe', 'Enter the full path of the program, e.g. C:\\Tools\\server.exe') }
      if (!isLocalPath(clean(cwd.value))) return { el: cwd, text: T('작업 폴더의 전체 경로를 입력하세요.', 'Enter the full path of the working folder.') }
    } else {
      const http = manualHttp()
      if (!http.config) return http
    }
    return labelProblem() ?? purposeProblem()
  }
  function statusText() {
    if (!skills && origin === 'quick' && pasted.kind === 'empty') return ''
    const p = problem()
    if (p) return p.text
    if (skills) return localSkills ? T('준비됨  ·  ‘계속’은 폴더 안의 스킬 이름만 읽습니다.', 'Ready  ·  “Continue” reads only the skill names in the folder.') :
      T('준비됨  ·  ‘스킬 목록 확인’은 폴더 안의 스킬 이름만 읽습니다.', 'Ready  ·  “List skills” reads only the skill names in the folder.')
    if (origin === 'local') return localMcp.transport === 'http' ? T('준비됨  ·  연결하기 전에 한 번 더 확인합니다.', 'Ready  ·  You confirm once more before connecting.') :
      T('준비됨  ·  실행하기 전에 한 번 더 확인합니다.', 'Ready  ·  You confirm once more before it runs.')
    if (origin === 'import') {
      const item = chosenItem()
      if (item.oauth && signIn?.ref === item.ref && !signIn.saved) return T(`‘${item.oauth}’ 별칭으로 저장된 일손 로그인이 없습니다. 연결 전에 로그인하세요.`,
        `No Ilson sign-in is saved for the alias “${item.oauth}”. Sign in before connecting.`)
      if (item.oauth && signIn?.ref !== item.ref) return T(`선택: ${item.label}  ·  OAuth 별칭 ‘${item.oauth}’의 일손 로그인을 확인하세요.`,
        `Chosen: ${item.label}  ·  Check the Ilson sign-in for the OAuth alias “${item.oauth}”.`)
      return T(`선택: ${item.label}  ·  ${item.transport === 'stdio' ? '실행' : '연결'}하기 전에 한 번 더 확인합니다.`,
        `Chosen: ${item.label}  ·  You confirm once more before it is ${item.transport === 'stdio' ? 'run' : 'contacted'}.`)
    }
    const running = origin === 'quick' ? pasted.kind === 'command' : transport === 'stdio'
    return running ? T('준비됨  ·  실행하기 전에 실제 실행 파일과 다운로드 여부를 한 번 더 확인합니다.', 'Ready  ·  You confirm the real program and any download before it runs.') :
      T('준비됨  ·  연결하기 전에 대상과 인증을 한 번 더 확인합니다.', 'Ready  ·  You confirm the target and sign-in before connecting.')
  }
  // Shows what is missing where it is: opens the folded name fields when the problem is there.
  function fail(p) {
    if ([name, space, purpose].includes(p.el)) openFold()
    p.el?.focus()
    s.say(p.text, 'error')
  }
  function openFold() { fold.open = true }
  function targetOf() {
    return { ns: space.value.trim(), base: { key, label: name.value.trim(), replacing: key !== null && replacing.input.checked } }
  }

  async function start() {
    // No connection (Server screen): library only. Nothing is registered or granted, so no connection is read.
    if (key === null) s.target(synced ? T('자동 적용  ·  따로 정한 연결은 제외', 'Applies automatically  ·  except on connections with their own setting') :
      T('검토한 사본만 만듦  ·  연결은 그대로', 'Makes a reviewed copy only  ·  connections unchanged'))
    else {
      const r = await attempt(s, null, () => details(key))
      if (r.error) return loadFailed(s, () => start())
      const c = r.value
      s.target(`${c.label}  ·  ${c.key}`)
      if (!c.canPrepare) {
        s.show([noteBox(T('명령 범위와 연결 상태를 확인하세요. 카탈로그는 지정 프로그램이나 전체 명령을 허용한 활성 연결에서만 준비합니다.',
          'Check the command scope and the connection state. Catalogs are prepared only for active connections that allow named programs or all commands.'), 'warn')],
        [spacer(), closeButton(s, 'primary')])
        return s.say('')
      }
      for (const catalog of c.catalogs) if (catalog.label !== '—' && catalog.label !== revisionOf) used.add(catalog.label)
    }
    // Before any suggestion: a name the servers on this PC already use would be skipped there.
    if (checksLocal) await attempt(s, null, readOnPc)
    if (localMcp) {
      // The name set up on this PC, unless it is not a catalog name or is already registered on this connection.
      const want = catalogPattern.test(localMcp.name) ? localMcp.name : suggestLabel(localMcp.name) || 'mcp-server'
      name.value = auto.name = uniqueLabel(want, used)
    } else if (localSkills) {
      root.value = localSkills.root
      const one = localSkills.names.length === 1 ? suggestLabel(localSkills.names[0]) : ''
      fill(one || folderLabel(root.value) || 'skills')
    } else if (skills && !revisionOf && !folderFirst && remembered.root) {
      root.value = remembered.root
      fill(folderLabel(root.value))
    }
    setup()
    // Local skills start on the list: reading it runs nothing. When something is missing, step 1 says what.
    if (localSkills) return problem() ? fail(problem()) : listSkills()
    // Both lists only name what exists: reading them runs nothing, so they load as soon as the step opens.
    if (skills) {
      if (folderFirst) s.begin(root)
      loadFound()
    } else if (origin === 'import') loadImports()
  }
  const staleText = () => T('이 PC의 MCP 설정이 목록을 읽은 뒤 바뀌었습니다. 아무것도 설치되지 않았습니다. 이 창을 닫고 목록을 새로 읽은 뒤 다시 시작하세요.',
    'The MCP settings on this PC changed after the list was read. Nothing was installed. Close this, reload the list, then start again.')

  // ----- step 1: settings -----

  const segment = (value, options, onPick, label) => h('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([key, text]) =>
    button(text, '', () => onPick(key), { 'aria-pressed': String(value === key), 'data-fk': 'seg-' + key })))
  // Name, namespace and (for a new MCP server) the description: filled in from the source, folded away.
  function foldBox() {
    const withPurpose = !skills && origin !== 'import' && origin !== 'local'
    foldSummary = h('span', { class: 'small' })
    fold = h('details', { class: 'more', open: fold ? fold.open : !!revisionOf },
      h('summary', null, isLocal ? T('고급  ·  등록 이름', 'Advanced  ·  registered name') : withPurpose ? T('이름과 설명', 'Name and description') : T('이름과 네임스페이스', 'Name and namespace'), foldSummary),
      h('div', { class: 'form-grid' },
        field(synced ? T('이름', 'Name') : T('카탈로그 이름', 'Catalog name'), name, T('영문 소문자·숫자·하이픈', 'Lowercase letters, digits, hyphens')),
        localMcp ? null : field(T('네임스페이스', 'Namespace'), space, T('소문자·숫자·밑줄, ilson 제외', 'Lowercase letters, digits, underscores; not ilson'))),
      withPurpose ? field(T('작업자에게 보일 설명', 'Description shown to agents'), purpose, T('한 줄, 300자 이하', 'One line, up to 300 characters')) : null,
      localSkills ? facts([[T('폴더', 'Folder'), mono(localSkills.root)]]) : null,
      localMcp ? facts([[T('설정 개정', 'Settings revision'), mono(localMcp.revision)]]) : null,
      key === null || isLocal ? null : replacing.label)
    syncSummary()
    return fold
  }
  function quickFold() {
    const box = foldBox()
    box.hidden = pasted.kind === 'empty'
    return box
  }
  function authNodes() {
    return [
      h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, T('인증', 'Sign-in')),
        segment(auth, [['none', T('없음', 'None')], ['oauth', 'OAuth'], ['key', T('API 키 (x-api-key)', 'API key (x-api-key)')]], value => {
          auth = value
          account.value = auto.account = ''
          if (value === 'oauth') suggest(account, 'account', name.value.trim())
          setup()
        }, T('인증', 'Sign-in'))),
      auth === 'none' ? null : field(auth === 'oauth' ? T('일손 계정 별칭', 'Ilson account alias') : T('Windows 환경 변수 이름 (ILSON_MCP_…)', 'Windows variable name (ILSON_MCP_…)'), account,
        auth === 'key' ? T('키 값은 넣지 마세요. 일손이 이 PC의 환경 변수에서 읽습니다.', 'Never enter the key itself. Ilson reads it from the environment variable on this PC.') :
          T('이 주소의 로그인을 일손에서 부를 이름. 예) docs', 'The name Ilson keeps this URL\'s sign-in under, e.g. docs')),
      auth === 'oauth' ? h('div', { class: 'note info' },
        T('목록을 받기 전에 이 주소와 별칭으로 이 PC에서 로그인하세요. 토큰은 이 화면에 표시되지 않습니다.',
          'Sign in on this PC with this URL and alias before listing tools. The token is never shown here.'),
        h('div', { class: 'actions gap-top-sm' }, button(T('로그인 상태와 브라우저 로그인…', 'Sign-in state and browser sign-in…'), 'small', oauthClick, { 'data-fk': 'oauth' }))) : null,
    ]
  }
  function setup(message, kind) {
    phase = 'setup'
    s.onRefresh = null
    s.title(title())
    drawSetup()
    if (message) s.say(message, kind)
    else tellStatus()
    if (focusPaste && origin === 'quick' && !skills) {
      focusPaste = false
      s.begin(paste)
    }
  }
  function drawSetup() {
    let nodes, next
    if (skills) {
      nodes = skillSetup
      next = button(localSkills ? T('계속', 'Continue') : T('스킬 목록 확인', 'List skills'), 'primary', listSkills, { 'data-fk': 'list-skills' })
    } else if (origin === 'local') {
      nodes = localNodes
      next = gate(button(localMcp.transport === 'http' ? T('연결하고 도구 목록 받기…', 'Connect and list tools…') : T('실행하고 도구 목록 받기…', 'Run and list tools…'),
        localMcp.transport === 'http' ? 'primary' : 'danger-filled', discover, { 'data-fk': 'discover' }), localStale ? staleText() : null)
    } else {
      const from = segment(origin === 'import' ? 'import' : 'add', [['add', T('새로 추가', 'Add new')], ['import', T('에이전트에서 가져오기', 'Import from agents')]], value => {
        origin = value === 'import' ? 'import' : lastAdd
        remembered.origin = origin
        setup()
        if (origin === 'import' && importState === 'idle') loadImports()
        if (origin === 'quick') paste.focus()
      }, T('추가 방법', 'How to add'))
      if (origin === 'import') {
        nodes = () => [stepper(1, T('가져올 서버', 'Server to import')), from,
          lede('직접 설정한 서버 목록만 읽고 실행하지 않습니다.', 'Only servers set up directly are listed; nothing is run.'),
          importNodes(), chosenItem() ? foldBox() : null]
      } else if (origin === 'quick') {
        quickKind = null
        drawQuick()
        nodes = () => [stepper(1, T('서버', 'Server')), from,
          field(T('MCP 주소 또는 실행 명령', 'MCP URL or launch command'), paste),
          quickInfo, quickExtra, quickFold(),
          h('div', { class: 'row' }, button(T('고급 설정: 직접 입력…', 'Advanced settings: enter it yourself…'), 'small quiet', toManual, { 'data-fk': 'to-manual' }))]
      } else {
        nodes = () => [stepper(1, T('서버 · 고급 설정', 'Server · advanced settings')), from,
          h('div', { class: 'row' }, button(T('← 붙여넣기로 돌아가기', '← Back to paste'), 'small quiet', toQuick, { 'data-fk': 'to-quick' })),
          h('div', { class: 'sheet-section' }, h('span', { class: 'field-label' }, T('서버 연결 방식', 'Server transport')),
            segment(transport, [['stdio', T('로컬 stdio 서버', 'Local stdio server')], ['http', 'Streamable HTTP'], ['sandbox', 'AppSandbox']], value => {
              transport = value
              if (value === 'sandbox') fill('appsandbox')
              setup()
            },
              T('서버 연결 방식', 'Server transport'))),
          transport === 'stdio' ? [
            h('div', { class: 'form-grid' }, field(T('실행 파일', 'Program'), pathRow(program, 'program')), field(T('작업 폴더', 'Working folder'), pathRow(cwd, 'folder'))),
            field(T('실행 인자  ·  한 줄에 하나씩, 따옴표 없이', 'Arguments  ·  one per line, no quotes'), args),
            noteBox(T('서버는 Windows 사용자 권한으로 실행되어 파일 변경과 외부 통신이 가능합니다. 신뢰하는 서버만 쓰고, 비밀 값이나 다른 에이전트의 프로필 경로는 넣지 마세요.',
              'The server runs with your Windows user rights and can change files and talk to outside services. Use only servers you trust, and enter no secrets or other agents\' profile paths.'), 'warn'),
          ] : transport === 'http' ? [
            field(T('MCP 주소', 'MCP URL'), url, T('신뢰하는 HTTPS 또는 이 PC의 HTTP 주소. 쿼리와 비밀값은 넣지 마세요.', 'A trusted HTTPS or loopback HTTP URL, without a query or secrets.')),
            authNodes(),
          ] : h('p', { class: 'sub' }, T('이 PC에서 실행 중인 AppSandbox의 로컬 연결 정보를 씁니다. 주소와 인증은 입력하지 않습니다.',
            'Uses the local connection details of the AppSandbox running on this PC. No URL or sign-in is entered.')),
          foldBox()]
      }
      const running = origin === 'import' ? chosenItem()?.transport === 'stdio' : origin === 'quick' ? pasted.kind === 'command' : transport === 'stdio'
      next = button(running ? T('실행하고 도구 목록 받기…', 'Run and list tools…') : T('연결하고 도구 목록 받기…', 'Connect and list tools…'), 'primary', discover, { 'data-fk': 'discover' })
    }
    s.show(nodes, [closeButton(s), spacer(), next], 'setup')
  }

  // A server set up in this PC's own MCP settings: its pinned settings are used as they are.
  function localNodes() {
    const stdio = localMcp.transport !== 'http'
    return [stepper(1, T('이 PC의 MCP 서버', 'MCP server on this PC')),
      lede('이 PC의 설정 그대로 도구 목록을 받습니다. 고른 도구만 검토한 사본으로 만들어 특정 연결에 고정할 수 있게 하며, 이 PC의 설정은 바꾸지 않습니다. 켜 둔 서버는 사본 없이도 자동으로 적용됩니다.',
        'Gets the tool list with the settings on this PC as they are. Only the tools you choose go into a reviewed copy that can be pinned on one connection; the settings on this PC are not changed. A server that is on applies automatically without a copy.'),
      facts([[T('서버', 'Server'), h('strong', null, localMcp.name)],
        [T('방식', 'Type'), h('span', { class: 'badge ' + (stdio ? 'warn' : 'muted') }, transportText(stdio ? 'stdio' : 'http'))],
        [stdio ? T('실행 대상', 'Runs') : T('주소', 'URL'), h('span', { class: 'mono pre-line' }, localMcp.target || '—')]]),
      stdio ? noteBox(runRights(), 'danger') : noteBox(T('이 주소에 연결해 도구 목록만 받습니다. 도구는 호출하지 않습니다.', 'Connects to this URL and asks only for the tool list. No tool is called.'), 'info'),
      localStale ? noteBox(staleText(), 'warn') : null,
      foldBox()]
  }

  // ----- paste a URL or command -----

  function pastedChanged() {
    pasted = readPasted(paste.value)
    if (pasted.kind === 'url') fill(pasted.name || hostLabel(pasted.url))
    if (pasted.kind === 'command') {
      if (pasted.name) fill(pasted.name)
      scheduleResolve()
    } else {
      clearTimeout(resolveTimer)
      resolveSeq++
    }
    drawQuick()
    // The primary button says run or connect: keep it in step with what was pasted.
    const go = s.actions.querySelector('[data-fk="discover"]')
    if (go) go.textContent = pasted.kind === 'command' ? T('실행하고 도구 목록 받기…', 'Run and list tools…') : T('연결하고 도구 목록 받기…', 'Connect and list tools…')
    edited()
  }
  // Resolving reads the PC and runs nothing, so it starts by itself shortly after typing stops.
  function scheduleResolve() {
    clearTimeout(resolveTimer)
    if (resolved?.line === pasted.line && resolved.status !== 'error') return
    const line = pasted.line
    resolved = { line, status: 'pending' }
    resolveTimer = setTimeout(() => { resolveNow(line).catch(() => {}) }, 450)
  }
  async function resolveNow(line) {
    clearTimeout(resolveTimer)
    const mine = ++resolveSeq
    resolved = { line, status: 'pending' }
    let reply
    try { reply = await resolveCommand(line) } catch (error) {
      if (mine === resolveSeq) {
        resolved = { line, status: 'error', message: errorText(error, T('명령을 확인하지 못했습니다.', 'The command could not be checked.')) }
        afterResolve()
      }
      throw error
    }
    if (mine !== resolveSeq) return
    resolved = { line, ...reply }
    if (reply.status === 'ok' && pasted.line === line) fill(pasted.name || reply.item.label || programLabel(reply.source.command), pasted.name ? '' : reply.item.namespace)
    afterResolve()
  }
  function afterResolve() {
    if (!s.dialog.isConnected || phase !== 'setup' || origin !== 'quick') return
    drawQuick()
    edited()
  }
  // What the paste box understood, under it: the resolved program, the URL's host, or what to fix.
  function drawQuick() {
    const q = pasted
    let info
    if (q.kind === 'empty') info = h('details', { class: 'more' }, h('summary', null, T('넣을 수 있는 형식', 'What you can paste')), h('ul', { class: 'bullets' },
      h('li', null, mono('https://mcp.example.com/mcp')),
      h('li', null, mono('npx -y @upstash/context7-mcp'), '  ·  ', mono('uvx mcp-server-fetch')),
      h('li', null, mono('"C:\\Tools\\my server.exe" --stdio'), T('  ·  공백이 든 값은 따옴표로', '  ·  quote values with spaces')),
      h('li', null, mono('claude mcp add …'), T('  또는 설정 JSON 한 서버', '  or one server\'s config JSON'))))
    else if (q.kind === 'bad') info = h('p', { class: 'hint error-text' }, q.problem)
    else if (q.kind === 'url') {
      const http = httpConfig(q.url, paste)
      info = http.config || http.el !== paste ? h('p', { class: 'hint' }, h('span', { class: 'badge muted' }, 'HTTP'), ' ', mono(new URL(q.url).host),
        T('  ·  연결하기 전에 한 번 더 확인합니다.', '  ·  You confirm before connecting.')) : h('p', { class: 'hint error-text' }, http.text)
    } else {
      const r = currentResolved()
      if (!r || r.status === 'pending') info = h('p', { class: 'hint' }, T('명령을 확인하는 중… 아무것도 실행하지 않습니다.', 'Checking the command… nothing is run.'))
      else if (r.status !== 'ok') info = h('p', { class: 'hint error-text' }, r.status === 'error' ? r.message : resolveText(r.status))
      else {
        const risk = downloadRisk(q.line, r.source)
        info = [h('p', { class: 'hint' }, h('span', { class: 'badge ok' }, T('찾음', 'Found')), ' ', h('span', { class: 'badge muted' }, transportText('stdio')),
          risk ? [' ', h('span', { class: 'badge warn' }, riskBadge(risk))] : null, T('  ·  아직 실행하지 않았습니다.', '  ·  Not run yet.')),
        facts([[T('확인한 대상', 'Resolved target'), r.item.target ? mono(r.item.target) : null], [T('실행 파일', 'Program'), mono(r.source.command)],
          [T('인자', 'Arguments'), r.source.args.length ? mono(commandLine(r.source.args)) : T('없음', 'none')], [T('작업 폴더', 'Folder'), mono(r.source.cwd)]]),
        risk ? h('p', { class: 'hint' }, riskText(risk)) : null]
      }
    }
    const from = q.from && q.kind !== 'bad' ? h('p', { class: 'hint' }, q.from === 'json' ? T('설정 JSON에서 읽었습니다.', 'Read from the config JSON.') :
      T('설치 명령에서 읽었습니다.', 'Read from the install command.'), q.name ? T(`  이름: ${q.name}`, `  Name: ${q.name}`) : '') : null
    render(quickInfo, info, from)
    // Name and description only matter once there is a source to fill them in from.
    if (fold && origin === 'quick') fold.hidden = q.kind === 'empty'
    if (q.kind !== quickKind) {
      quickKind = q.kind
      render(quickExtra, q.kind === 'url' ? authNodes() : null)
    }
  }
  // Advanced settings start from what was pasted, so a small change does not mean typing it all again.
  function toManual() {
    const r = currentResolved()
    if (pasted.kind === 'url') {
      transport = 'http'
      if (!url.value.trim()) url.value = pasted.url
    } else if (r?.status === 'ok') {
      transport = 'stdio'
      if (!clean(program.value)) program.value = r.source.command
      if (!clean(cwd.value)) cwd.value = r.source.cwd
      if (!args.value.trim()) args.value = r.source.args.join('\n')
    }
    origin = lastAdd = remembered.origin = 'manual'
    setup()
  }
  function toQuick() {
    origin = lastAdd = remembered.origin = 'quick'
    setup()
    paste.focus()
  }

  // ----- import from agent environments -----

  const profileOf = name => importProfiles.find(p => p.profile === name) ?? null
  // The environment shown first: the one chosen last time, else the one with the most servers that can be imported.
  function defaultSource() {
    if (profileOf(remembered.source)) return remembered.source
    let best = importProfiles[0]?.profile ?? '', most = -1
    for (const p of importProfiles) if (p.available > most) { best = p.profile; most = p.available }
    return best
  }
  // Chip count: servers, or importable / servers when some are blocked.
  const profileCount = p => !p.count ? num(0) : p.available === p.count ? num(p.count) : `${num(p.available)}/${num(p.count)}`
  const profileLine = p => T(`서버 ${num(p.count)}개  ·  가져올 수 있음 ${num(p.available)}개`, `${count(p.count, 'server', 'servers')}  ·  ${num(p.available)} importable`) +
    (p.count > p.available ? T(`  ·  차단 ${num(p.count - p.available)}개`, `  ·  ${num(p.count - p.available)} blocked`) : '')
  const anotherWay = () => T('다른 환경을 고르거나 ‘새로 추가’에서 주소나 명령을 붙여넣으세요.', 'Choose another environment, or paste a URL or command under “Add new”.')

  function importNodes() {
    importRows = []
    importShown = null
    const reload = button(T('다시 확인', 'Check again'), 'small quiet', () => loadImports(), { 'data-fk': 'import-reload', disabled: importState === 'loading' })
    const head = h('div', { class: 'toolbar' }, h('span', { class: 'field-label' }, T('이 PC에서 찾은 에이전트 환경', 'Agent environments found on this PC')), h('span', { class: 'push' }), reload)
    if (importState !== 'ready') return h('div', { class: 'sheet-section' }, head, h('p', { class: 'hint' }, importState === 'failed' ?
      T('설정을 읽지 못했습니다.', 'The settings could not be read.') : T('찾는 중…', 'Looking…')))
    const issues = importIssues.length ? h('details', { class: 'more' }, h('summary', null, T(`읽지 못한 설정 ${num(importIssues.length)}개`, count(importIssues.length, 'setting', 'settings') + ' could not be read')),
      h('ul', { class: 'bullets' }, importIssues.map(issue => h('li', null, issue)))) : null
    if (!importProfiles.length) return [h('div', { class: 'sheet-section' }, head,
      noteBox(T(`이 PC에서 ${IMPORT_PROFILES.join(', ')}의 MCP 설정을 찾지 못했습니다. ‘새로 추가’에서 주소나 명령을 붙여넣으세요.`,
        `No MCP settings for ${IMPORT_PROFILES.join(', ')} were found on this PC. Paste a URL or command under “Add new”.`), 'info')), issues]
    // One environment at a time: the same server set up in several environments would otherwise show once per environment.
    const apps = h('div', { class: 'chips', role: 'radiogroup', 'aria-label': T('가져올 환경', 'Environment to import from') }, importProfiles.map(p => {
      const input = h('input', { type: 'radio', name: group + '-app', value: p.profile, checked: p.profile === importSource, 'data-fk': 'app:' + p.profile,
        'aria-label': `${p.profile}  ·  ${profileLine(p)}` })
      input.addEventListener('change', () => { if (input.checked) chooseSource(p.profile) })
      return h('label', { class: 'chip-option' }, input, h('span', null, p.profile,
        h('span', { class: 'chip-count' + (p.count && !p.available ? ' warn' : '') }, profileCount(p))))
    }))
    const current = profileOf(importSource)
    const items = imports.filter(item => item.profile === importSource).sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked))
    const elsewhere = new Set(imports.filter(item => item.profile !== importSource && item.equivalent).map(item => item.equivalent))
    let shared = 0

    for (const item of items) {
      const input = h('input', { type: 'radio', name: group, value: item.ref, checked: item.ref === sourceRef, disabled: !!item.blocked, 'data-fk': 'import:' + item.ref })
      input.addEventListener('change', () => { if (input.checked) chooseImport(item) })
      if (item.equivalent && elsewhere.has(item.equivalent)) shared++
      const el = h('label', { class: 'option' + (item.blocked ? ' off' : '') }, input, h('span', null,
        h('span', { class: 'option-title' }, item.label, ' ', h('span', { class: 'badge muted' }, transportText(item.transport)),
          item.oauth ? [' ', h('span', { class: 'badge muted' }, 'OAuth')] : null,
          addedRefs.has(item.ref) ? [' ', h('span', { class: 'badge ok' }, T('방금 추가함', 'Just added'))] : null),
        h('span', { class: 'option-text mono' }, `${item.id}  ·  ${item.target.split('\n')[0] || '—'}`),
        item.blocked ? h('span', { class: 'option-off' }, blockedText(item.blocked)) : null))
      importRows.push({ el, item })
    }
    // Environments are listed even when empty: say why there is nothing to choose there.
    let list
    if (!items.length) list = noteBox(current?.count ? T('이 환경의 서버 목록을 읽지 못했습니다. ‘다시 확인’을 누르세요.', 'The server list of this environment could not be read. Press “Check again”.') :
      T(`${importSource}에 직접 설정한 MCP 서버가 없습니다. 다른 서버를 묶어 전달하는 게이트웨이 항목은 가져오지 않습니다. `,
        `${importSource} has no MCP servers set up directly. Gateway entries that forward other servers are not imported. `) + anotherWay(), 'info')
    else {
      importShown = items.length > 6 ? h('span', { class: 'push small' }) : null
      list = [importShown ? h('div', { class: 'toolbar' }, importSearch, importShown) : null,
        h('div', { class: 'option-list' }, importRows.map(row => row.el)),
        items.every(item => item.blocked) ? noteBox(T('이 환경의 서버는 모두 가져올 수 없습니다. 각 항목의 사유를 확인하세요. ', 'None of the servers here can be imported. See the reason under each. ') + anotherWay(), 'warn') : null]
    }
    const item = chosenItem()
    const nodes = [
      h('div', { class: 'sheet-section' }, head, apps,
        current?.count ? h('p', { class: 'hint' }, profileLine(current)) : null,
        shared ? h('p', { class: 'hint' }, T(`이 중 ${num(shared)}개는 다른 환경에도 있습니다. 한 곳에서만 고르면 됩니다.`,
          `${num(shared)} of these are also in another environment. Choose each from one place only.`)) : null),
      list,
      item ? h('div', { class: 'note info' }, h('strong', null, T('선택한 서버', 'Chosen server')),
        facts([[T('가져온 곳', 'From'), item.profile], ['ID', mono(item.id)], [transportText(item.transport), mono(item.target || '—')],
          ...(item.oauth ? [[T('OAuth 별칭', 'OAuth alias'), mono(item.oauth)]] : [])]),
        item.oauth ? [h('p', { class: 'hint' }, T('원래 환경의 로그인은 쓰지 않습니다. 이 주소와 별칭으로 일손에서 따로 로그인해야 합니다.',
          'The sign-in of the original environment is not used. Ilson needs its own sign-in with this URL and alias.')),
        h('div', { class: 'actions gap-top-sm' }, button(T('로그인 상태와 브라우저 로그인…', 'Sign-in state and browser sign-in…'), 'small', importOAuth, { 'data-fk': 'import-oauth' }))] : null) : null,
      issues,
    ]
    filterImports()
    return nodes
  }
  function filterImports() {
    const query = importShown ? importSearch.value : ''
    let shown = 0
    for (const row of importRows) {
      row.el.hidden = !(row.item.ref === sourceRef || matches(query, row.item.label, row.item.id, row.item.target))
      if (!row.el.hidden) shown++
    }
    if (importShown) importShown.textContent = query.trim() ? T(`표시 ${num(shown)} / ${num(importRows.length)}`, `Showing ${num(shown)} / ${num(importRows.length)}`) :
      T(`서버 ${num(importRows.length)}개`, count(importRows.length, 'server', 'servers'))
  }
  // Reading runs nothing, so it does not lock the sheet. A reloaded list is chosen from again: the old choice may
  // point to changed settings.
  async function loadImports() {
    if (importState === 'loading') return
    importState = 'loading'
    sourceRef = null
    signIn = null
    if (origin === 'import') arrived()
    let failed
    try {
      const reply = await mcpImports()
      imports = reply.items
      importProfiles = reply.profiles
      importIssues = reply.issues
      importState = 'ready'
      if (!profileOf(importSource)) importSource = defaultSource()
    } catch (error) {
      imports = []
      importProfiles = []
      importState = 'failed'
      failed = error
    }
    if (origin !== 'import') return
    arrived()
    if (failed && phase === 'setup') tellFailed(s, failed)
  }
  function chooseSource(profile) {
    importSource = remembered.source = profile
    if (chosenItem()?.profile !== profile) {
      sourceRef = null
      signIn = null
    }
    setup()
  }
  function chooseImport(item) {
    if (item.blocked || s.busy) return
    sourceRef = item.ref
    signIn = null
    fill(item.label || item.id, item.namespace)
    setup()
  }
  // The same sign-in sheet as a typed OAuth server, locked to the chosen item's URL and alias.
  async function importOAuth() {
    const item = chosenItem()
    if (s.busy || !item?.oauth) return
    let pair
    try { pair = oauthPair(item.target, item.oauth) } catch (error) { return s.say(errorText(error), 'error') }
    const r = await openOAuth({ ...pair, locked: true })
    if (chosenItem()?.ref !== item.ref || phase !== 'setup') return
    if (!r) return s.say(T('로그인 상태를 확인하지 않았습니다.', 'The sign-in state was not checked.'))
    signIn = { ref: item.ref, saved: r.saved }
    s.say(r.saved ? T(`‘${item.oauth}’ 별칭의 일손 로그인이 저장되어 있습니다. 연결할 수 있습니다.`, `An Ilson sign-in is saved for the alias “${item.oauth}”. You can connect.`) :
      statusText(), r.saved ? 'ok' : 'error')
  }
  // A changed setting where the server was imported from voids the list and the choice: the list is read again
  // and the owner chooses again.
  function sourceChanged(error) {
    if (skills || !(error instanceof OperatorError && error.code === 'source-changed')) return false
    // Pinned local settings that changed cannot be used again: the owner reloads the list and starts over.
    if (localMcp) {
      source = null
      tools = []
      reviewed = null
      localStale = true
      setup(staleText(), 'error')
      return true
    }
    source = null
    tools = []
    reviewed = null
    importState = 'idle'
    origin = 'import'
    setup(errorText(error), 'error')
    loadImports()
    return true
  }

  // Signs in for exactly the URL and alias entered above; the wizard's other inputs stay as they are.
  async function oauthClick() {
    if (s.busy) return
    let pair
    try { pair = oauthPair(origin === 'quick' ? pasted.url : url.value, account.value) } catch (error) { return s.say(errorText(error), 'error') }
    const r = await openOAuth({ ...pair, locked: true })
    if (!r) return s.say(T('로그인 상태를 확인하지 않았습니다.', 'The sign-in state was not checked.'))
    s.say(r.saved ? T('이 주소와 별칭의 로그인이 저장되어 있습니다. 목록을 확인할 수 있습니다.', 'A sign-in is saved for this URL and alias. You can list the tools.') :
      T('이 주소와 별칭으로 저장된 로그인이 없습니다. 목록을 받기 전에 로그인하세요.', 'No sign-in is saved for this URL and alias. Sign in before listing the tools.'), r.saved ? 'ok' : 'error')
  }

  async function discover() {
    if (s.busy || phase !== 'setup') return
    // A command still being checked is checked now, with the sheet locked. Checking runs nothing.
    if (origin === 'quick' && pasted.kind === 'command' && (!currentResolved() || ['pending', 'error'].includes(currentResolved().status))) {
      const r = await attempt(s, T('명령을 확인하는 중… 아무것도 실행하지 않습니다.', 'Checking the command… nothing is run.'), () => resolveNow(pasted.line))
      if (r.error) return
    }
    // Read this PC's MCP settings again: another window or agent may have added a server with this name meanwhile.
    if (checksLocal) {
      await attempt(s, T('이 PC의 MCP 설정을 확인하는 중…', 'Checking the MCP settings on this PC…'), readOnPc)
      if (resuggest()) syncSummary()
    }
    const p = problem()
    if (p) return fail(p)
    const t = targetOf()
    let src, confirm, failed
    const httpFailed = () => T('서버에 연결해 도구 목록을 받지 못했습니다. 주소와 인증을 확인하세요. OAuth는 이 PC에서 먼저 로그인해야 하며(‘로그인 상태와 브라우저 로그인…’), API 키는 환경 변수에 있어야 합니다.',
      'Could not connect and get the tool list. Check the address and authentication. OAuth needs a sign-in on this PC first (“Sign-in state and browser sign-in…”); an API key must be in the environment variable.')
    if (origin === 'local') {
      src = { localName: localMcp.name, revision: localMcp.revision }
      sourceKind = localMcp.transport
      confirm = localConfirm(localMcp)
      failed = T('도구 목록을 받지 못했습니다. 이 PC의 MCP 설정과 필요한 로그인을 확인하세요.', 'Could not get the tool list. Check the MCP settings on this PC and any sign-in the server needs.')
    } else if (origin === 'import') {
      const item = chosenItem()
      src = { sourceRef: item.ref, namespace: t.ns }
      sourceKind = item.transport
      confirm = importConfirm(item)
      failed = item.oauth ? T(`도구 목록을 받지 못했습니다. ${item.profile}의 서버 설정과 이 별칭의 일손 로그인을 확인하세요.`,
        `Could not get the tool list. Check the server in ${item.profile} and the Ilson sign-in for this alias.`) :
        T(`도구 목록을 받지 못했습니다. ${item.profile}의 서버 설정을 확인하세요.`, `Could not get the tool list. Check the server in ${item.profile}.`)
    } else if (origin === 'quick' && pasted.kind === 'command') {
      const r = currentResolved(), risk = downloadRisk(pasted.line, r.source)
      src = { command: r.source.command, args: r.source.args, cwd: r.source.cwd, namespace: t.ns, summary: purpose.value.trim() }
      sourceKind = 'stdio'
      confirm = commandConfirm({ ...r, item: { ...r.item, label: t.base.label } }, risk)
      failed = T('서버를 실행해 도구 목록을 받지 못했습니다. 이 명령이 MCP 서버를 stdio로 실행하는지, 필요한 로그인이 있는지 확인하세요.',
        'Could not run the server and get its tool list. Check that the command starts an MCP server over stdio and that any sign-in it needs is done.') +
        (risk ? T(' 패키지를 받지 못했을 수도 있습니다.', ' The package download may also have failed.') : '')
    } else if (origin === 'manual' && transport === 'stdio') {
      const command = clean(program.value), folder = clean(cwd.value)
      const list = args.value.replace(/\r\n?/g, '\n').split('\n').filter(line => line.length > 0)
      src = { command, cwd: folder, args: list, namespace: t.ns, summary: purpose.value.trim() }
      sourceKind = 'stdio'
      confirm = commandConfirm({ item: { label: t.base.label, target: '' }, source: { command, args: list, cwd: folder } }, downloadRisk(commandLine([command, ...list])))
      failed = T('서버를 실행해 도구 목록을 받지 못했습니다. 실행 파일과 인자, 작업 폴더를 확인하세요.', 'Could not run the server and get its tool list. Check the program, arguments and working folder.')
    } else {
      const http = origin === 'quick' ? httpConfig(pasted.url, paste).config : manualHttp().config
      src = { http, namespace: t.ns, summary: purpose.value.trim() }
      sourceKind = http.appSandbox ? 'sandbox' : 'http'
      confirm = connectConfirm(http, auth)
      failed = http.appSandbox ? T('AppSandbox에 연결해 도구 목록을 받지 못했습니다. AppSandbox가 이 PC에서 실행 중인지 확인하세요.',
        'Could not connect to AppSandbox and get the tool list. Check that AppSandbox is running on this PC.') : httpFailed()
    }
    const running = sourceKind === 'stdio'
    if (!(await confirmBox(confirm))) return s.say(running ? T('실행을 취소했습니다. 아무것도 실행하지 않았습니다.', 'Cancelled. Nothing was run.') :
      T('연결을 취소했습니다.', 'Connection cancelled.'))
    const r = await attempt(s, running ? T('서버를 실행해 도구 목록을 받는 중…', 'Running the server and getting its tool list…') :
      T('서버에 연결해 도구 목록을 받는 중…', 'Connecting and getting the tool list…'),
    () => explained(failed, () => wizardStep('discover', { ...t.base, source: src })))
    if (r.error) {
      if (sourceChanged(r.error)) return
      // The name is folded away: show it where the owner can change it.
      if (r.error instanceof OperatorError && r.error.code === 'duplicate') {
        openFold()
        name.focus()
      }
      return
    }
    if (!Array.isArray(r.value.tools) || !r.value.tools.length) return s.say(T('도구가 없거나 이름이 중복되었거나 지원되지 않습니다.', 'There are no tools, or tool names are duplicated or unsupported.'), 'error')
    target = t.base
    source = src
    tools = r.value.tools
    picks = new Map()
    choose()
  }

  // ----- skills source -----

  function skillSetup() {
    if (localSkills) {
      const replaced = overwrite()
      return [stepper(1, replaced.length ? T('업데이트할 스킬', 'Skills to update') : T('사본으로 만들 스킬', 'Skills to copy')),
        replaced.length ? lede('검토한 원본 내용으로 이 PC의 스킬 사본을 바꿉니다.',
          'Replaces the skill copies on this PC with the origin content you review.') :
          lede('이 PC의 스킬을 검토해 특정 연결에 고정할 수 있는 사본을 만듭니다. 이 PC의 스킬은 바뀌지 않습니다. 켜 둔 스킬은 사본 없이도 자동으로 적용됩니다.',
            'Reviews skills on this PC into a copy that can be pinned on one connection. The skills on this PC do not change. Skills that are on apply automatically without a copy.'),
        facts([[T('스킬', 'Skills'), h('span', { class: 'mono' }, localSkills.names.join(', '))]]),
        foldBox()]
    }
    const hint = T('SKILL.md가 든 폴더들의 상위 폴더. 예) D:\\skills\\part-check\\SKILL.md → D:\\skills', 'The folder above the folders that hold a SKILL.md, e.g. D:\\skills\\part-check\\SKILL.md → D:\\skills')
    // Add: the folder box first, the folders found on this PC as a shortcut below. Import: the found folders first.
    const folder = field(!folderFirst && found?.length ? T('다른 폴더', 'Another folder') : T('스킬 폴더', 'Skills folder'), pathRow(root, 'folder'), hint)
    return [stepper(1, T('스킬 폴더', 'Skills folder')),
      ...(folderFirst ? [lede('추가할 스킬이 든 폴더를 고르세요.', 'Choose the folder that holds the skills to add.'), folder, foundNodes()] :
        [importing === true ? lede('이 PC에서 찾은 스킬 폴더에서 가져옵니다.', 'Imports from skill folders found on this PC.') : null, foundNodes(), folder]),
      foldBox(),
      noteBox(T('공개해도 되는 문서만 있는 폴더를 고르세요. 스크립트는 실행하지 않습니다.', 'Choose a folder holding only documents you are willing to share. Scripts are not run.'), 'warn')]
  }
  const addedFor = folder => addedSkills.get(String(folder ?? '').toLowerCase()) ?? new Set()
  function foundNodes() {
    const head = h('div', { class: 'toolbar' }, h('span', { class: 'field-label' }, folderFirst ? T('또는 이 PC에서 찾은 폴더', 'Or a folder found on this PC') :
      T('이 PC에서 찾은 스킬 폴더', 'Skill folders found on this PC')), h('span', { class: 'push' }),
      button(T('다시 확인', 'Check again'), 'small quiet', loadFound, { 'data-fk': 'found-reload', disabled: foundState === 'loading' }))
    let body
    if (foundState === 'failed') body = h('p', { class: 'hint' }, foundError)
    else if (foundState !== 'ready') body = h('p', { class: 'hint' }, T('찾는 중…', 'Looking…'))
    else if (!found.length) body = h('p', { class: 'hint' }, T('스킬이 든 폴더를 찾지 못했습니다. 아래에서 직접 고르세요.', 'No folder with skills was found. Choose one below.'))
    else body = h('div', { class: 'option-list' }, found.map(item => {
      const added = addedFor(item.root).size
      return h('button', { type: 'button', class: 'option', 'aria-pressed': String(samePath(item.root, clean(root.value))), 'data-fk': 'found:' + item.id,
        on: { click: () => useFound(item) } },
      h('span', null, h('span', { class: 'option-title' }, item.label,
        item.count !== null ? [' ', h('span', { class: 'badge muted' }, T(`스킬 ${num(item.count)}개`, count(item.count, 'skill', 'skills')))] : null,
        added ? [' ', h('span', { class: 'badge ok' }, T(`방금 ${num(added)}개 추가`, `${num(added)} just added`))] : null),
      h('span', { class: 'option-text mono' }, item.root)))
    }))
    return h('div', { class: 'sheet-section' }, head, body)
  }
  async function loadFound() {
    if (foundState === 'loading') return
    foundState = 'loading'
    arrived()
    try {
      found = await skillFolders()
      foundState = 'ready'
    } catch (error) {
      foundState = 'failed'
      foundError = errorText(error)
    }
    arrived()
  }
  // One click: the folder goes in the box and its skills are listed.
  function useFound(item) {
    if (s.busy) return
    root.value = item.root
    fill(folderLabel(item.root))
    return listSkills()
  }

  async function listSkills() {
    if (s.busy) return
    const p = problem()
    if (p) return fail(p)
    const t = targetOf(), src = { namespace: t.ns, root: clean(root.value) }
    const r = await attempt(s, T('스킬 폴더를 확인하는 중…', 'Checking the skills folder…'), () => wizardStep('skills-list', { ...t.base, source: src }))
    if (r.error) {
      if (r.error instanceof OperatorError && r.error.code === 'duplicate') { openFold(); name.focus() }
      return
    }
    if (!isLocal) remembered.root = src.root
    target = t.base
    source = src
    // links: a junction's name and the folder it really resolves to. Shown before anything is chosen.
    links = new Map()
    const raw = r.value.links
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      for (const [link, path] of Object.entries(raw)) if (typeof path === 'string' && path) links.set(link, path)
    const listed = Array.isArray(r.value.names) ? r.value.names.filter(n => typeof n === 'string') : []
    names = [...new Set([...listed, ...links.keys()])].sort()
    if (localSkills) {
      // Only the skills the owner chose, links included: they start selected, with their targets shown.
      const wanted = new Set(localSkills.names)
      localMissing = localSkills.names.filter(n => !names.includes(n))
      names = names.filter(n => wanted.has(n))
      for (const link of [...links.keys()]) if (!wanted.has(link)) links.delete(link)
      if (!names.length) {
        source = null
        return setup(T('고른 스킬을 이 폴더에서 찾지 못했습니다. 목록을 새로 읽은 뒤 다시 고르세요.', 'The chosen skills were not found in this folder. Reload the list and choose again.'), 'error')
      }
      chosen = new Set(names)
      skillSearch.value = ''
      choose()
      // An update was chosen on the list already: with nothing missing and no link to check, it goes on to the review.
      return overwrite().length && !localMissing.length && !links.size ? buildReview() : undefined
    }
    // Nothing starts selected: only what the owner picks is added.
    chosen = new Set()
    skillSearch.value = ''
    choose()
  }

  // ----- step 2: choose -----

  function pick(tool) {
    let p = picks.get(tool.name)
    if (!p) {
      p = { include: false, restrict: false,
        input: h('textarea', { rows: '3', spellcheck: 'false', 'data-fk': 'input:' + tool.name }),
        description: text({ maxlength: '1024', 'data-fk': 'desc:' + tool.name }) }
      p.input.value = '{}'
      picks.set(tool.name, p)
    }
    return p
  }
  const visible = list => list.filter(n => matches(names.length > 8 ? skillSearch.value : '', n, links.get(n)))
  function skillNodes() {
    const regular = names.filter(n => !links.has(n)), linked = names.filter(n => links.has(n)), added = addedFor(source?.root)
    skillRows = []
    const rows = list => h('div', { class: 'option-list' }, list.map(skill => {
      const input = h('input', { type: 'checkbox', checked: chosen.has(skill), 'data-fk': 'skill:' + skill })
      input.addEventListener('change', () => { if (input.checked) chosen.add(skill); else chosen.delete(skill); redraw() })
      const link = links.get(skill)
      const el = h('label', { class: 'option' }, input, h('span', null, h('span', { class: 'option-title mono' }, skill,
        added.has(skill) ? [' ', h('span', { class: 'badge ok' }, T('방금 추가함', 'Just added'))] : null,
        localSkills?.replace[skill] ? [' ', h('span', { class: 'badge warn' }, localSkills.edited.includes(skill) ? T('이 PC에서 수정됨', 'Edited on this PC') : T('업데이트', 'Update'))] : null),
      link ? h('span', { class: 'option-text mono' }, T('링크 대상  ', 'Link target  ') + link) : null))
      skillRows.push({ el, skill })
      return el
    }))
    skillShown = h('span', { class: 'push small' })
    linkGroup = linked.length ? h('section', { class: 'sheet-section' },
      h('h3', null, T(`링크 ${num(linked.length)}개`, count(linked.length, 'link', 'links'))),
      noteBox(localSkills ? T('다른 위치의 폴더를 가리킵니다. 고른 대로 선택되어 있으니 대상 경로를 확인하고, 공유하지 않을 것은 해제하세요.',
        'These point to folders elsewhere. They are selected as you chose: check each target and clear any you do not want to share.') :
        T('다른 위치의 폴더를 가리킵니다. 대상 경로를 확인한 뒤 필요한 것만 고르세요.', 'These point to folders elsewhere. Check each target, then choose only what you need.'), 'warn'),
      rows(linked)) : null
    const nodes = [stepper(overwrite().length ? null : 2, T('스킬 선택', 'Choose skills')),
      h('div', { class: 'toolbar' }, names.length > 8 ? skillSearch : null,
        button(T('모두 선택', 'Select all'), 'small', () => { for (const n of visible(regular)) chosen.add(n); redraw() },
          { 'data-fk': 'skills-all', title: linked.length ? T('링크는 포함하지 않습니다', 'Links are not included') : null }),
        linked.length ? button(T('링크 모두 선택', 'Select all links'), 'small', () => { for (const n of visible(linked)) chosen.add(n); redraw() }, { 'data-fk': 'skills-links' }) : null,
        button(T('모두 해제', 'Clear all'), 'small quiet', () => { for (const n of visible(names)) chosen.delete(n); redraw() }, { 'data-fk': 'skills-none' }),
        skillShown),
      localMissing.length ? noteBox(T(`폴더에서 찾지 못해 빠진 스킬: ${localMissing.join(', ')}`, `Not found in the folder, so left out: ${localMissing.join(', ')}`), 'warn') : null,
      regular.length ? rows(regular) : null,
      linkGroup,
      h('p', { class: 'hint' }, T('다음 단계에서 문서와 공개 범위를 검토합니다. 스크립트는 실행하지 않습니다.', 'Next you review the documents and shared scope. Scripts are not run.')),
      h('details', { class: 'more' }, h('summary', null, T('작업자에게 공개될 수 있는 내용', 'What agents may be shown')), h('ul', { class: 'bullets' },
        h('li', null, T('SKILL.md 본문, references · scripts · assets의 허용된 파일 목록과 UTF-8 텍스트', 'The SKILL.md text, and the list and UTF-8 text of allowed files in references · scripts · assets')),
        h('li', null, T('나중에 추가된 파일은 공개되지 않고, 바뀐 내용은 다시 승인해야 합니다.', 'Files added later are not shown; changed content must be approved again.')),
        h('li', null, T('agents/openai.yaml의 MCP 의존성은 이름만 안내하며 권한은 생기지 않습니다.', 'MCP dependencies in agents/openai.yaml are shown by name only and grant no access.')))),
    ]
    filterSkills()
    return nodes
  }
  function filterSkills() {
    const query = names.length > 8 ? skillSearch.value : ''
    let shown = 0
    for (const row of skillRows) {
      row.el.hidden = !matches(query, row.skill, links.get(row.skill))
      if (!row.el.hidden) shown++
    }
    if (linkGroup) linkGroup.hidden = !skillRows.some(row => links.has(row.skill) && !row.el.hidden)
    const pickedLinks = [...chosen].filter(n => links.has(n)).length
    if (skillShown) skillShown.textContent = (query.trim() ? T(`표시 ${num(shown)}  ·  `, `Showing ${num(shown)}  ·  `) : '') +
      T(`선택 ${num(chosen.size)} / ${num(names.length)}`, `Selected ${num(chosen.size)} / ${num(names.length)}`) +
      (pickedLinks ? T(`  ·  링크 ${num(pickedLinks)}`, `  ·  links ${num(pickedLinks)}`) : '')
  }
  function chooseNodes() {
    if (skills) return skillNodes()
    const included = tools.filter(tool => picks.get(tool.name)?.include).length
    return [stepper(2, T('도구 선택', 'Choose tools')),
      h('p', { class: 'sub' }, T('체크한 도구만 카탈로그에 넣습니다. 도구는 호출하지 않습니다.', 'Only checked tools go into the catalog. No tool is called.')),
      h('div', { class: 'toolbar' }, button(T('모두 선택', 'Select all'), 'small', () => { for (const tool of tools) pick(tool).include = true; redraw() }, { 'data-fk': 'tools-all' }),
        button(T('모두 해제', 'Clear all'), 'small quiet', () => { for (const tool of tools) pick(tool).include = false; redraw() }, { 'data-fk': 'tools-none' }),
        h('span', { class: 'push small' }, T(`선택 ${num(included)} / ${num(tools.length)}`, `Selected ${num(included)} / ${num(tools.length)}`))),
      h('div', { class: 'stack' }, tools.map(tool => {
        const p = pick(tool)
        const include = h('input', { type: 'checkbox', checked: p.include, 'data-fk': 'tool:' + tool.name })
        include.addEventListener('change', () => { p.include = include.checked; redraw() })
        const restrict = h('input', { type: 'checkbox', checked: p.restrict, 'data-fk': 'fixed:' + tool.name })
        restrict.addEventListener('change', () => { p.restrict = restrict.checked; redraw() })
        return h('div', { class: 'tool-item' + (p.include ? ' on' : '') },
          h('label', { class: 'check' }, include, h('strong', { class: 'mono' }, String(tool.name))),
          typeof tool.description === 'string' && tool.description ? h('p', { class: 'sub' }, tool.description.length > 600 ? tool.description.slice(0, 600) + '…' : tool.description) : null,
          declaration(tool, p),
          p.include ? h('label', { class: 'check' }, restrict, h('span', null, T('지정한 입력만 허용', 'Allow only the given input'))) : null,
          p.include && p.restrict ? h('div', { class: 'form-grid' }, field(T('고정 입력 (JSON 객체)', 'Fixed input (JSON object)'), p.input),
            field(T('제한된 도구 설명', 'Description of the limited tool'), p.description)) : null,
          p.include ? h('p', { class: 'hint' }, p.restrict ? T('고정 입력과 설명은 작업자에게 공개됩니다.', 'The fixed input and description are shown to agents.') :
            T('입력 제한 없음: 서버가 받는 모든 입력을 쓸 수 있습니다.', 'No input limit: any input the server accepts can be used.')) : null)
      }))]
  }
  const declaration = (tool, p) => p.declaration = h('details', { class: 'more', open: !!p.declaration?.open },
    h('summary', null, T('서버 선언  ·  설명과 입력 형식', 'Server declaration  ·  description and input format')), h('pre', { class: 'code' }, JSON.stringify(tool, null, 2)))
  const redraw = () => render(s.body, chooseNodes)
  function choose(message, kind) {
    phase = 'choose'
    reviewed = null
    s.onRefresh = null
    s.title(title())
    s.show(chooseNodes, [backButton(() => { source = null; tools = []; names = []; links = new Map(); setup() }), spacer(),
      button(skills ? T('문서 및 공개 범위 검토', 'Review documents and shared scope') : T('선택 검토', 'Review the selection'), 'primary', buildReview, { 'data-fk': 'build-review' })])
    s.say(message ?? (skills ? (links.size && localSkills ? T(`링크 ${num(links.size)}개가 포함되어 있습니다. 대상 폴더를 확인하세요.`,
      `${count(links.size, 'link is', 'links are')} included. Check the target folders.`) : links.size ? T(`링크 ${num(links.size)}개는 선택하지 않았습니다. 대상을 확인한 뒤 직접 고르세요.`,
      `${count(links.size, 'link was', 'links were')} not selected. Check the targets and choose them yourself.`) :
      T('추가할 스킬을 고르세요. 스크립트와 MCP 서버는 실행하지 않습니다.', 'Choose the skills to add. Scripts and MCP servers are not run.')) :
      T('선택과 검토 중에는 서버를 다시 실행하지 않습니다.', 'The server is not run again while you choose and review.')), kind)
  }

  function selection(tool) {
    const p = picks.get(tool.name)
    if (!p.restrict) return tool.name
    const description = p.description.value.trim()
    if (!description) throw new OperatorError(T('고정 입력을 사용할 도구의 설명을 입력하세요.', 'Enter a description for the tool that uses a fixed input.'))
    const input = flatObject(p.input.value)
    if (!input) throw new OperatorError(T('고정 입력에는 중복 키 없이 문자열·숫자·참거짓 값으로 된 JSON 객체를 입력하세요.',
      'Enter the fixed input as a JSON object of string, number or true/false values, with no repeated keys.'))
    return { name: tool.name, input, description }
  }

  async function buildReview() {
    if (s.busy) return
    let selected, input
    try {
      if (skills) {
        selected = names.filter(skill => chosen.has(skill))
        if (selected.length < 1 || selected.length > 1024) throw new OperatorError(T('스킬을 1~1,024개 선택하세요.', 'Choose 1 to 1,024 skills.'))
        input = { ...target, source, selected }
      } else {
        const chosenTools = tools.filter(tool => picks.get(tool.name)?.include)
        if (chosenTools.length < 1 || chosenTools.length > 1024) throw new OperatorError(T('도구를 1~1,024개 선택하세요.', 'Choose 1 to 1,024 tools.'))
        selected = chosenTools.map(selection)
        input = { ...target, source, tools, selected }
      }
    } catch (error) { return s.say(errorText(error), 'error') }
    const r = await attempt(s, T('공개 범위와 매니페스트를 확인하는 중…', 'Checking the shared scope and the manifest…'),
      () => explained(T('매니페스트를 만들지 못했습니다. 선택한 항목과 고정 입력이 서버가 선언한 입력 형식에 맞는지 확인하세요.',
        'Could not make the manifest. Check that the chosen items and fixed inputs match the input format the server declared.'),
      () => wizardStep(skills ? 'skills-review' : 'review', input)))
    if (r.error) return sourceChanged(r.error)
    const value = r.value
    const mismatch = T('준비된 파일의 개수 또는 SHA-256이 일치하지 않습니다.', 'The prepared file\'s entry count or SHA-256 does not match.')
    if (typeof value.json !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest ?? '') || value.count !== selected.length) return s.say(mismatch, 'error')
    const local = await sha256(value.json)
    if (local !== null && local !== value.digest) return s.say(mismatch, 'error')
    const sorted = list => [...list].sort().join('\n')
    if (skills && (!Array.isArray(value.previews) || sorted(value.previews.map(p => String(p?.name))) !== sorted(selected))) return s.say(mismatch, 'error')
    // The opaque ticket lets the host install exactly this review. Without it this host cannot install.
    if (typeof value.ticket !== 'string' || !value.ticket) return s.say(T('일손이 설치 확인값을 보내지 않았습니다. 일손 버전을 확인하세요.',
      'Ilson sent no install ticket. Check the Ilson version.'), 'error')
    reviewed = { json: value.json, digest: value.digest, count: selected.length, checked: local !== null, ticket: value.ticket,
      previews: skills ? value.previews : null, revision: skills ? value.revision : null, selected: skills ? selected : null,
      picked: skills ? null : selected.map(x => typeof x === 'string' ? x : x.name + T('  (고정 입력)', '  (fixed input)')),
      links: skills ? selected.filter(n => links.has(n)) : [], imported: source?.sourceRef ? chosenItem() : null, kind: skills ? 'skills' : sourceKind,
      replace: localSkills ? Object.fromEntries(Object.entries(localSkills.replace).filter(([n]) => selected.includes(n))) : {} }
    skillIndex = 0
    skillView = Object.keys(reviewed.replace).some(n => localSkills.changes[n]) ? 'changes' : 'scope'
    review()
  }

  // ----- step 3: review and save -----

  function previewText(p) {
    const files = Array.isArray(p.files) ? p.files : [], mcp = Array.isArray(p.mcp) && p.mcp.length ? p.mcp.join(', ') : T('없음', 'none')
    return T(`기본 문서    SKILL.md\nMCP 의존성 안내    ${mcp}\n\n현재 자료    ${num(files.length)}개  ·  파일 이름은 표시되며 UTF-8 텍스트만 읽을 수 있습니다.\n\n`,
      `Main document    SKILL.md\nMCP dependencies (names only)    ${mcp}\n\nCurrent files    ${count(files.length, 'file', 'files')}  ·  file names are shown and only UTF-8 text can be read.\n\n`) +
      (files.length ? files.join('\n') : T('현재 공개할 하위 자료가 없습니다.', 'There are no files to share at the moment.'))
  }
  // What an update does to the copy on this PC, file by file.
  function changesText(c) {
    const rows = [...c.removed.map(f => T('추가    ', 'New        ') + f), ...c.changed.map(f => T('변경    ', 'Changed    ') + f),
      ...c.added.map(f => T('삭제    ', 'Removed    ') + f + T('   (이 PC의 사본에만 있음)', '   (only in the copy on this PC)'))]
    return rows.length ? rows.join('\n') : T('바뀌는 파일이 없습니다.', 'No file changes.')
  }
  function drawView() {
    const p = reviewed.previews[skillIndex], change = localSkills?.changes[p.name], view = skillView === 'changes' && !change ? 'scope' : skillView
    const select = h('select', { 'aria-label': T('검토할 스킬', 'Skill to review'), 'data-fk': 'skill-pick' },
      reviewed.previews.map((x, i) => h('option', { value: String(i), selected: i === skillIndex }, links.has(String(x.name)) ? x.name + T('  (링크)', '  (link)') : x.name)))
    select.addEventListener('change', () => { skillIndex = Number(select.value); drawView() })
    const link = links.get(String(p.name))
    render(viewBox,
      h('div', { class: 'toolbar' }, select, segment(view, [...(change ? [['changes', T('바뀌는 파일', 'What changes')]] : []), ['scope', T('공개 자료 목록', 'Shared files')], ['body', T('SKILL.md 원문', 'SKILL.md text')]],
        value => { skillView = value; drawView() })),
      link ? h('p', { class: 'hint' }, T('링크 대상  ', 'Link target  '), mono(link)) : null,
      h('pre', { class: 'code', tabindex: '0' }, view === 'changes' ? changesText(change) : view === 'body' ? String(p.text ?? '') : previewText(p)))
  }
  // The name in reviews and results is the plain one; the exact registered name is a technical detail.
  const shownName = () => localMcp ? localMcp.name : target.label
  // Registered name, namespace, raw manifest and SHA-256: folded away on every review and result.
  const technical = (...nodes) => h('details', { class: 'more' }, h('summary', null, T('기술 정보', 'Technical details')),
    localMcp ? null : facts([[T('등록 이름', 'Registered name'), mono(`catalog-${target.label}`)],
      [T('네임스페이스', 'Namespace'), source?.namespace ? mono(source.namespace) : null]].filter(([, v]) => v)), nodes)
  // What a typed or pasted server is, in plain view: the raw manifest is folded under Technical details.
  function serverFacts() {
    const src = source ?? {}
    if (src.command) return facts([[T('실행 파일', 'Program'), mono(src.command)],
      [T('인자', 'Arguments'), src.args?.length ? mono(commandLine(src.args)) : T('없음', 'none')], [T('작업 폴더', 'Folder'), mono(src.cwd)]])
    if (src.http?.appSandbox) return facts([[T('대상', 'Target'), 'AppSandbox (127.0.0.1)']])
    if (!src.http) return null
    const a = src.http.auth
    return facts([[T('주소', 'URL'), mono(src.http.url)], [T('인증', 'Sign-in'), a?.oauth ? T(`OAuth · 일손 계정 별칭 ${a.oauth}`, `OAuth · Ilson account alias ${a.oauth}`) :
      a?.apiKeyEnv ? T(`API 키 · 환경 변수 ${a.apiKeyEnv}`, `API key · variable ${a.apiKeyEnv}`) : T('없음', 'None')]])
  }
  function review(message, kind) {
    phase = 'review'
    s.onRefresh = null
    const linked = reviewed.links.length, item = reviewed.imported, replaced = Object.keys(reviewed.replace)
    const edited = replaced.filter(n => localSkills.edited.includes(n))
    const agree = consent(skills ? (replaced.length ? T('바뀌는 파일과 공개 범위를 검토했으며, 이 PC의 사본을 이 내용으로 바꾸는 데 동의합니다.',
      'I have reviewed what changes and the shared scope, and I agree to replace the copies on this PC with exactly this.') : sharing ? T('선택한 스킬의 문서와 공개 범위를 검토했으며, 이 내용만 검토한 사본으로 만드는 데 동의합니다.',
      'I have reviewed the documents and shared scope of the chosen skills, and I agree to make exactly this into a reviewed copy.') :
      T('선택한 스킬의 문서와 공개 범위, 매니페스트를 검토했으며 이 내용만 설치하는 데 동의합니다.',
        'I have reviewed the documents, shared scope and manifest of the chosen skills, and I agree to install exactly this.')) +
      (linked ? T(` 링크 ${num(linked)}개는 위에 표시된 대상 폴더에서 복사됩니다.`, ` ${count(linked, 'link is', 'links are')} copied from the target folders shown above.`) : '') :
      localMcp ? T('이 PC의 서버 설정, 선택한 도구와 입력 범위를 검토했으며 이 내용만 검토한 사본으로 만드는 데 동의합니다.',
        'I have reviewed the server settings on this PC, the chosen tools and input limits, and I agree to make exactly this into a reviewed copy.') :
      item ? T('가져온 서버, 선택한 도구와 입력 범위를 검토했으며 이 내용대로 MCP를 추가하는 데 동의합니다.',
        'I have reviewed the imported server, chosen tools and input limits, and I agree to add this MCP server as reviewed.') :
      reviewed.kind === 'stdio' ? T('실행 파일, 인자, 작업 폴더, 선택한 도구와 입력 범위를 검토했으며 이 내용대로 MCP를 추가하는 데 동의합니다.',
        'I have reviewed the program, arguments, working folder, chosen tools and input limits, and I agree to add this MCP server as reviewed.') :
      reviewed.kind === 'sandbox' ? T('AppSandbox 연결, 선택한 도구와 입력 범위를 검토했으며 이 내용대로 MCP를 추가하는 데 동의합니다.',
        'I have reviewed the AppSandbox connection, chosen tools and input limits, and I agree to add this MCP server as reviewed.') :
      T('주소와 인증 방식, 선택한 도구와 입력 범위를 검토했으며 이 내용대로 MCP를 추가하는 데 동의합니다.',
        'I have reviewed the URL, sign-in method, chosen tools and input limits, and I agree to add this MCP server as reviewed.'))
    // Losing edits made on this PC is agreed to on its own, naming each copy that has some.
    const overwriteAgree = edited.length ? consent(T(`이 PC에서 수정한 내용이 있는 스킬: ${edited.join(', ')}. 수정한 내용이 원본 내용으로 바뀌는 데 동의합니다.`,
      `Edited on this PC: ${edited.join(', ')}. I agree that those edits are replaced by the origin content.`), true) : null
    if (skills) drawView()
    const li = (ko, en) => h('li', null, T(ko, en))
    // A local program added here starts with Ilson's own user folder, so it does not see what the owner set up elsewhere.
    const ownFolder = !skills && !sharing && reviewed.kind === 'stdio'
    const head = shownName() + '   ·   ' + (skills ? T(`스킬 ${num(reviewed.count)}개${linked ? `, 링크 ${num(linked)}개 포함` : ''}`,
      `${count(reviewed.count, 'skill', 'skills')}${linked ? `, ${count(linked, 'link', 'links')} included` : ''}`) :
      T(`도구 ${num(reviewed.count)}개`, count(reviewed.count, 'tool', 'tools')) + (ownFolder ? `   ·   ${homeLabel()}: ${homeName(false)}` : ''))
    const digest = digestLine(skills ? T('매니페스트 SHA-256  ·  문서와 자료 목록, 파일별 해시 고정', 'Manifest SHA-256  ·  fixes the documents, the file list and each file\'s hash') :
      reviewed.kind === 'stdio' ? T('매니페스트 SHA-256  ·  실행 파일과 종속성은 별도 확인이 필요합니다.', 'Manifest SHA-256  ·  the program and its dependencies need a separate check.') :
        T('매니페스트 SHA-256  ·  원격 서버의 동작은 고정하지 않습니다.', 'Manifest SHA-256  ·  does not fix how the remote server behaves.'), reviewed.digest)
    const recheck = reviewed.checked ? null : h('p', { class: 'hint' }, T('이 브라우저에서는 SHA-256을 다시 계산할 수 없습니다. 설치와 등록 때 일손이 다시 확인합니다.',
      'This browser cannot compute SHA-256 again. Ilson checks it again when it installs and registers.'))
    const manifest = [skills ? null : noteBox(reviewed.kind === 'stdio' ? T('아래 원문에는 경로와 실행 인자가 포함됩니다. 공개 화면에서는 주의하세요.', 'The text below includes paths and arguments. Take care on shared screens.') :
      T('아래 원문에는 주소와 인증 방식 이름이 포함됩니다. 키와 토큰 값은 들어 있지 않습니다.', 'The text below includes the URL and the name of the sign-in method. No key or token value is in it.'), 'warn'),
    h('pre', { class: 'code', tabindex: '0', 'aria-label': T('매니페스트 원문', 'Manifest text') }, reviewed.json)]
    const verb = replaced.length ? T('업데이트', 'Update') :
      sharing ? T('검토한 사본 만들기', 'Make the reviewed copy') : skills ? T('스킬 설치', 'Install skills') : T('MCP 추가', 'Add MCP')
    s.show([stepper(replaced.length ? null : 3, sharing ? T('검토 및 사본 만들기', 'Review and make the copy') : replaced.length ? T('검토 및 업데이트', 'Review and update') : skills ? T('검토 및 설치', 'Review and install') : T('검토 및 추가', 'Review and add')),
      reviewHead(head),
      item ? facts([[T('가져온 곳', 'From'), `${item.profile} / ${item.id}`], [transportText(item.transport), mono(item.target || '—')]]) : null,
      localMcp ? facts([[T('서버', 'Server'), localMcp.name], [transportText(localMcp.transport), h('span', { class: 'mono pre-line' }, localMcp.target || '—')]]) : null,
      skills || item || localMcp ? null : serverFacts(),
      skills ? null : facts([[T('도구', 'Tools'), h('span', { class: 'mono' }, reviewed.picked.join(', '))]]),
      skills ? [viewBox, replaced.length ? null : h('p', { class: 'hint' }, T('새 파일은 공개되지 않으며 변경된 자료는 읽을 수 없습니다. MCP 의존성 안내는 권한을 부여하지 않습니다.',
        'New files are not shared, and changed files cannot be read. MCP dependency notes grant no access.'))] : null,
      ownFolder ? noteBox(T('이 서버는 평소의 설정과 결과를 찾지 못합니다. 추가한 뒤 ‘편집… → 사용자 폴더’에서 바꿀 수 있습니다.',
        'This server does not find your usual settings and results. You can change that after adding, under “Edit… → User folder”.'), 'info') : null,
      technical(manifest, digest, recheck),
      h('div', { class: 'note' }, h('strong', null, sharing ? T('사본을 만들면', 'Making the copy') : replaced.length ? T('업데이트하면', 'Updating') : skills ? T('설치하면', 'Installing') : T('추가하면', 'Adding')), h('ul', { class: 'bullets gap-top-sm' },
        replaced.length ? null : skills ? li('선택한 스킬의 SKILL.md와 허용된 자료만 일손 데이터 폴더에 복사합니다. 원본은 바뀌지 않고, 복사본 때문에 SHA-256이 달라질 수 있습니다.',
          'Copies only the chosen skills\' SKILL.md and allowed files into Ilson\'s data folder. The originals do not change; the copies may change the SHA-256.') :
          li('검토한 매니페스트를 그대로 일손 데이터 폴더에 저장합니다. 서버는 다시 실행하지 않습니다.', 'Stores the reviewed manifest as is in Ilson\'s data folder. The server is not run again.'),
        replaced.length ? [li(`이 PC의 스킬 ${replaced.join(', ')}을(를) 바꿉니다. 켜짐·꺼짐은 그대로이고, 그 사이 이 PC에서 바뀐 사본은 바꾸지 않습니다.`,
          `Replaces ${replaced.join(', ')} on this PC. On or off stays as it is, and a copy that changed on this PC in the meantime is left alone.`),
        li('이전 사본은 데이터 폴더의 skill-state\\trash에 남습니다.', 'The earlier copies are kept in skill-state\\trash in the data folder.')] : null,
        sharing ? null : replaced.length > 0 && replaced.length === reviewed.count ? null : replaced.length ? li('그 밖에 이 PC에 같은 이름이 있는 항목은 덮어쓰지 않고 그대로 둔 뒤 결과에 알려 드립니다.',
          'Anything else on this PC with the same name is not overwritten; it stays, and the result says so.') :
          li('이 PC에 같은 이름이 이미 있으면 덮어쓰지 않고 그대로 둔 뒤 결과에 알려 드립니다.',
            'Anything on this PC with the same name is not overwritten; it stays, and the result says so.'),
        sharing ? li('사본은 검토한 그대로 고정됩니다. 나중에 이 PC에서 고쳐도 사본과 이를 고정한 연결은 바뀌지 않습니다.',
          'The copy stays exactly as reviewed. Later edits on this PC change neither the copy nor a connection it is pinned on.') : null,
        replaced.length ? li('켜 둔 스킬은 따로 정한 연결을 빼고 자동으로 적용됩니다. 원본은 바뀌지 않습니다.',
          'Skills that are on apply automatically, except on connections with their own setting. The originals do not change.') :
        synced ? [li('이 PC에 반영된 항목은 바로 켜지고, 따로 정한 연결을 빼고 자동으로 적용됩니다.',
          'What lands on this PC is on right away and applies automatically, except on connections with their own setting.'),
        li('쓸 때는 각 연결의 실행 승인(명령·네트워크 포함)을 따르고, MCP 서버는 응답할 수 있어야 합니다.',
          'Using it follows each connection\'s run approval (commands and network included), and an MCP server must be reachable.')] :
        li('어떤 연결에도 자동으로 적용되지 않고 작업자 권한도 바뀌지 않습니다. 연결에 고정하는 것은 다음 단계에서 따로 검토합니다.',
          'Nothing applies to any connection by itself and agent grants do not change. Pinning it on a connection is reviewed separately next.'))),
      agree.label, overwriteAgree?.label],
    [backButton(() => choose()), spacer(), consented(verb, edited.length ? 'danger-filled' : 'primary', [agree, overwriteAgree].filter(Boolean), install)])
    s.say(message ?? (replaced.length ? T('아직 아무것도 바뀌지 않았습니다. 업데이트하면 켜 둔 스킬은 자동으로 적용됩니다.', 'Nothing has changed yet. Once updated, skills that are on apply automatically.') :
      sharing ? T('사본만 만듭니다. 연결은 변경되지 않습니다.', 'Only makes the copy. The connection does not change.') :
      synced ? T('추가하면 자동으로 적용됩니다.', 'Once added, it applies automatically.') :
      T('연결은 변경되지 않습니다.', 'The connection does not change.')), kind)
  }

  async function install() {
    if (s.busy || !reviewed) return
    // Last check before installing: a name or namespace taken on this PC since the review would only be skipped there.
    if (checksLocal && !target.replacing) {
      await attempt(s, T('이 PC의 MCP 설정을 확인하는 중…', 'Checking the MCP settings on this PC…'), readOnPc, true)
      if (onPc.names.has(target.label) || onPc.spaces.has(source?.namespace)) {
        source = null
        tools = []
        reviewed = null
        setup()
        const p = onPcProblem()
        // After a press in doubt it was taken by that one.
        return doubted(s) || !p ? undefined : fail(p)
      }
    }
    const r = await attempt(s, skills ? T('검토한 스킬이 그대로인지 확인하고 설치하는 중…', 'Checking that the reviewed skills are unchanged and installing them…') :
      T('검토한 MCP 서버를 추가하는 중…', 'Adding the reviewed MCP server…'),
    () => installReviewed(reviewed.ticket, { entries: reviewed.count, digest: reviewed.digest, skills, replace: reviewed.replace }))
    // Counts elsewhere (the overview) may change: also after an unconfirmed result, which may have gone through.
    if (!r.error || uncertain(r.error)) bus.dispatchEvent(new Event('counts'))
    if (!r.error) {
      saved = r.value
      // Remembered for "Add another": the name is taken, and what was just added is marked and not chosen again.
      used.add(target.label)
      if (checksLocal && saved.local?.added.includes(target.label)) {
        onPc.names.add(target.label)
        if (source?.namespace) onPc.spaces.add(source.namespace)
      }
      if (reviewed.imported) addedRefs.add(reviewed.imported.ref)
      if (skills) {
        const folder = source.root.toLowerCase()
        addedSkills.set(folder, new Set([...addedFor(folder), ...reviewed.selected]))
      }
      return done()
    }
    // The review is used up with its first install, so the same press again is refused and nothing is installed twice.
    if (unsettled(s, r.error) || sourceChanged(r.error)) return
    // It no longer matches, or a copy on this PC changed: the owner reviews again.
    if (['stale', 'skills-changed', 'source-changed', 'invalid', 'conflict'].includes(r.error.code)) {
      reviewed = null
      choose(errorText(r.error), 'error')
    }
  }

  // What the host published to this PC's own skills or MCP settings. asked: the copies the owner agreed to overwrite.
  // Only what the reply names counts as done: a missing or unclear reply never reads as an overwrite.
  function publication(local, asked) {
    const what = skills ? T('이 PC의 스킬', 'the skills on this PC') : T('이 PC의 MCP 설정', 'the MCP settings on this PC')
    if (!local) return asked.length ? noteBox(T(`일손이 ${what}을 덮어썼는지 알려 주지 않았습니다. 덮어썼다고 보지 말고 스킬 화면에서 확인하세요.`,
      `Ilson did not say whether it overwrote ${what}. Do not assume it did; check on the Skills screen.`), 'warn') : null
    const { added, skipped } = local
    const replacedNow = asked.filter(n => added.includes(n)), kept = asked.filter(n => !added.includes(n))
    const fresh = added.filter(n => !asked.includes(n)), others = skipped.filter(n => !kept.includes(n))
    const list = names => mono(names.join(', '))
    const rows = [
      fresh.length ? [T('이 PC에 추가', 'Added on this PC'), list(fresh)] : null,
      replacedNow.length ? [T('업데이트함', 'Updated'), list(replacedNow)] : null,
      kept.length ? [T('바꾸지 않음', 'Not updated'), list(kept)] : null,
      others.length ? [T('건너뜀', 'Skipped'), list(others)] : null,
    ].filter(Boolean)
    const partly = kept.length || others.length
    const quiet = ['ok', 'skipped'].includes(local.status)
    if (!rows.length) return quiet ? (isLocal ? noteBox(T(`${what}은 그대로입니다.`, `${what[0].toUpperCase() + what.slice(1)} stay as they are.`), 'info') : null) :
      noteBox(T(`사본은 만들었지만 ${what}에는 반영하지 못했습니다. (${local.status})`, `The copy was made, but ${what} were not updated. (${local.status})`), 'warn')
    return h('div', { class: 'note ' + (partly || !quiet ? 'warn' : 'ok') },
      h('strong', null, partly ? (added.length ? T('이 PC에는 일부만 반영했습니다', 'Only partly applied on this PC') : T('이 PC에는 반영하지 않았습니다', 'Not applied on this PC')) :
        asked.length ? T('이 PC의 사본을 바꿨습니다', 'The copies on this PC were replaced') : T('이 PC에도 반영했습니다', 'Also applied on this PC')),
      facts(rows),
      partly ? h('p', { class: 'hint' }, T('같은 이름이 이미 있거나 그 사이 바뀐 항목은 그대로 두었습니다. 바꾸려면 해당 화면에서 다시 시작하세요.',
        'Items whose name was already taken, or that changed in the meantime, were left as they are. To change them, start again from their screen.')) : null)
  }

  function done() {
    phase = 'done'
    s.onRefresh = null
    s.title(title())
    const li = (ko, en) => h('li', null, T(ko, en))
    const asked = Object.keys(reviewed.replace)
    const overwritten = saved.local ? asked.filter(n => saved.local.added.includes(n)) : []
    s.show([stepper(null, sharing ? T('사본 만듦   ·   연결에 고정 안 함', 'Copy made   ·   not pinned on a connection') :
      synced ? T('완료   ·   자동 적용', 'Done   ·   applies automatically') : T('완료   ·   이 연결에는 아직 적용 안 됨', 'Done   ·   not on this connection yet')),
      h('div', { class: 'review-head' }, h('strong', null, sharing ? T('검토한 사본을 만들었습니다', 'The reviewed copy is made') :
        asked.length ? (overwritten.length ? T('스킬을 업데이트했습니다', 'Skills updated') : T('이 PC의 스킬은 바뀌지 않았습니다', 'The skills on this PC did not change')) :
        skills ? T('스킬을 설치했습니다', 'Skills installed') : T('MCP 서버를 추가했습니다', 'MCP server added')),
        h('span', { class: 'sub' }, shownName() + '   ·   ' + (skills ? T(`스킬 ${num(saved.count)}개`, count(saved.count, 'skill', 'skills')) :
          T(`도구 ${num(saved.count)}개`, count(saved.count, 'tool', 'tools'))))),
      publication(saved.local, asked),
      asked.length ? null : synced ? noteBox(T('이 PC에 반영된 항목은 켜져 있고, 따로 정한 연결을 빼고 자동으로 적용됩니다. 쓸 때는 각 연결의 실행 승인을 따릅니다. 끄거나 연결별 예외를 두려면 스킬·MCP 화면이나 연결별 설정(고급)을 쓰세요.',
        'What landed on this PC is on and applies automatically, except on connections with their own setting. Using it follows each connection\'s run approval. To turn it off or set a per-connection exception, use the Skills or MCP screen or the per-connection settings (advanced).'), 'info') :
        noteBox(T('아직 어떤 연결에도 고정되지 않았고 작업자 권한도 그대로입니다.', 'It is not pinned on any connection yet, and agent grants are unchanged.'), 'info'),
      technical(digestLine(T('설치된 매니페스트 SHA-256', 'Installed manifest SHA-256'), saved.digest),
        saved.digest !== reviewed.digest ? h('p', { class: 'hint' }, T('복사한 스킬 자료의 새 파일 정보가 반영되어 검토 화면의 SHA-256과 다릅니다. 등록 검토는 위 값으로 확인합니다.',
          'It differs from the SHA-256 on the review screen because the copied skill files have new file identities. Registration is checked against the value above.')) : null),
      synced ? null : h('section', { class: 'sheet-section' }, h('h3', null, T('다음 단계  ·  고급, 별도 확인', 'Next steps  ·  advanced, each confirmed separately')), h('ol', { class: 'steps' },
        li('연결에 고정한 뒤, 필요한 작업자에게만 기간과 범위를 정해 부여합니다.', 'Pin it on a connection, then grant it only to the agents that need it, with a period and scope.'),
        li('‘검토한 사본’에서 보거나 삭제하고, 나중에 연결의 고급 설정에서 고정할 수 있습니다.',
          'See or delete it under “Reviewed copies”, and pin it later from a connection\'s advanced settings.')))],
    // Without a connection there is nothing to register on: registering starts later from a connection's library.
    [closeButton(s, key === null ? 'primary' : undefined),
      revisionOf || isLocal ? null : button(skills ? T('스킬 더 추가', 'Add more skills') : T('서버 하나 더 추가', 'Add another server'), 'quiet', addAnother, { 'data-fk': 'add-another' }),
      spacer(), key === null ? null :
      button(target.replacing ? T('고정한 사본 바꾸기…', 'Replace pinned copy…') : T('이 연결에 고정…', 'Pin on this connection…'), 'primary', register)])
    s.say(asked.length ? (overwritten.length === asked.length ? T('✓ 업데이트했습니다. 켜 둔 스킬은 자동으로 적용됩니다.', '✓ Updated. Skills that are on apply automatically.') :
      T('일부 또는 전부를 업데이트하지 못했습니다. 위 내용을 확인하세요.', 'Some or all skills were not updated; see above.')) :
      sharing ? T('✓ 사본을 만들었습니다. 연결에 고정하는 것은 별도 절차입니다.', '✓ Copy made. Pinning it on a connection is a separate step.') :
      synced ? (skills ? T('✓ 설치했습니다. 자동으로 적용됩니다.', '✓ Installed. It applies automatically.') :
        T('✓ 추가했습니다. 자동으로 적용됩니다.', '✓ Added. It applies automatically.')) :
      skills ? T('✓ 설치했습니다. 이 연결에 적용하려면 다음 단계를 진행하세요.', '✓ Installed. To use it on this connection, go on to the next step.') :
        T('✓ 추가했습니다. 이 연결에 적용하려면 다음 단계를 진행하세요.', '✓ Added. To use it on this connection, go on to the next step.'), asked.length && overwritten.length !== asked.length ? '' : 'ok')
  }

  // Back to step 1 for the next item, with the same way of adding, the same environment and search, or the same folder.
  // The installed item stays in the library; registering it is still possible later from "Pin a reviewed copy…".
  async function addAnother() {
    if (s.busy) return
    if (checksLocal) await attempt(s, T('이 PC의 MCP 설정을 확인하는 중…', 'Checking the MCP settings on this PC…'), readOnPc)
    lastFill = fold = null
    source = target = reviewed = saved = signIn = sourceRef = resolved = null
    tools = []
    picks = new Map()
    names = []
    links = new Map()
    chosen = new Set()
    for (const [slot, input] of [['name', name], ['space', space], ['purpose', purpose], ['account', account]]) {
      input.value = ''
      auto[slot] = ''
    }
    replacing.input.checked = false
    paste.value = ''
    pasted = readPasted('')
    focusPaste = true
    if (skills) fill(folderLabel(root.value))
    setup(skills ? T('같은 폴더에서 더 고르거나 다른 폴더를 누르세요.', 'Choose more from the same folder, or press another folder.') : undefined)
  }

  async function register() {
    const result = await openCatalog(key, target.replacing ? 'replace' : 'add', { label: target.label, file: saved.file, digest: saved.digest })
    if (result) s.close(result)
  }

  start()
  return s.closed
}
