// Skills, MCP and harness for one connection. By default a connection follows this PC's global settings, including
// skills and servers added later. Only owners who want it change a connection here (advanced):
//   default  follows the global settings, including future additions
//   custom   follows the global settings except the excluded names (turned-off or broken global items never turn on)
//   off      none for this connection
// The harness follows the global setting by default, or is turned on or off for this connection.
// Agents of the agent policy follow this. Manual grants keep their explicit catalogs and programs and are not synced.
// Editing only reads names: no MCP server runs here. Every change is previewed and applied with the reviewed revision.
import { T, num, count } from './i18n.js'
import { call } from './api.js'
import { harnessFlow, harnessLimits, readGuide } from './harness.js'
import { h, sheet, button, gate, spacer, facts, noteBox } from './dom.js'
import { OperatorError, brokenServer, brokenSkill, expectOk, errorText } from './model.js'
import { attempt, reviewHead, closeButton, backButton, discardBox, keptText, loadFailed, rebase, rebaseList, unsettled, applied, reviewedText } from './sheet-steps.js'

const MODES = ['default', 'custom', 'off']
const HARNESS = ['default', 'on', 'off']

// Refusals in this sheet's own words. Anything else uses the shared wording.
const REFUSED = {
  changed: ['검토한 뒤 연결이나 전체 설정이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 현재 상태를 다시 읽었으니 다시 검토하세요.',
    'The connection or the global settings changed after the review. Nothing was changed. The current state was read again: review again.'],
  stale: ['검토한 뒤 연결이나 전체 설정이 바뀌었습니다. 아무것도 바뀌지 않았습니다. 현재 상태를 다시 읽었으니 다시 검토하세요.',
    'The connection or the global settings changed after the review. Nothing was changed. The current state was read again: review again.'],
  unchanged: ['현재 설정과 같습니다. 바꿀 내용을 고르세요.', 'This is the same as the current setting. Choose something to change.'],
  inactive: ['활성 연결이 아닙니다. 닫고 새로고침해 연결 상태를 확인하세요.', 'The connection is not active. Close this and refresh to check its state.'],
}
async function step(name, input) {
  const value = await call('connection', name, input)
  const status = value && typeof value === 'object' ? value.status : undefined
  if (typeof status === 'string' && status !== 'ok' && REFUSED[status]) throw new OperatorError(T(...REFUSED[status]), status)
  return expectOk('connection', value)
}

const unreadable = () => new OperatorError(T('동기화 설정 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The sync settings are not recognized. Check the Ilson version.'), 'protocol')
function items(list) {
  if (!Array.isArray(list)) throw unreadable()
  const seen = new Set(), out = []
  for (const x of list) {
    if (!x || typeof x.name !== 'string' || !x.name || seen.has(x.name)) continue
    seen.add(x.name)
    const clash = names(x.clash)?.join(', ')
    out.push({ name: x.name, usable: x.enabled === true && x.valid === true && !clash, enabled: x.enabled === true, valid: x.valid === true, link: x.link === true, clash })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}
const names = list => Array.isArray(list) ? [...new Set(list.filter(x => typeof x === 'string' && x))] : null
export function parseSync(v) {
  const excludeSkills = names(v?.excludeSkills), excludeMcp = names(v?.excludeMcp)
  if (!v || typeof v.baseline !== 'string' || !v.baseline || !MODES.includes(v.skillMode) || !MODES.includes(v.mcpMode) ||
    !excludeSkills || !excludeMcp || !HARNESS.includes(v.harness) || typeof v.effective !== 'boolean' || typeof v.global !== 'boolean' ||
    typeof v.skillsAvailable !== 'boolean' || typeof v.mcpAvailable !== 'boolean') throw unreadable()
  // A list that could not be read is null, never empty.
  return { baseline: v.baseline, skills: v.skillsAvailable ? items(v.skills) : null, mcp: v.mcpAvailable ? items(v.mcp) : null, skillMode: v.skillMode, mcpMode: v.mcpMode,
    excludeSkills, excludeMcp, harness: v.harness, effective: v.effective, global: v.global }
}

// ---------- wording shared with the connection screen ----------

export const syncTitle = () => T('스킬 · MCP · 하네스', 'Skills · MCP · Harness')
export const syncedText = () => T('전체 설정과 동기화', 'Synced with global settings')
export const customText = () => T('이 연결만 따로 설정됨', 'Set separately for this connection')
// Where the harness of a connection is changed: here, or for every connection at once.
export const harnessWhere = () => T('‘연결별 설정…’ 또는 ‘설정 → 모든 연결의 기본값’에서 바꿉니다.', 'Change it under “Per-connection settings…” or “Settings → Defaults for every connection”.')
export const manualSyncText = () => T('수동 권한 작업자는 동기화하지 않습니다. 직접 등록해 부여한 카탈로그와 프로그램만 쓰며, 작업자마다 폴더와 권한이 따로 유지됩니다.',
  'Manual grants are not synced. Those agents use only the catalogs and programs registered and granted to them, and each keeps its own folder and access.')

const modeName = mode => ({ default: T('전체 설정 따름', 'Follow global'), custom: T('일부 제외', 'Exclude some'), off: T('사용 안 함', 'None') })[mode]
const harnessName = (mode, global) => mode === 'on' ? T('하네스 사용', 'Use the harness') : mode === 'off' ? T('도구만', 'Tools only') :
  T(`전체 설정 따름 (지금 ${global ? '하네스 사용' : '도구만'})`, `Follow global (now ${global ? 'using the harness' : 'tools only'})`)
const harnessEffect = (mode, global) => mode === 'on' ? true : mode === 'off' ? false : global
// What a category gives this connection, in one line.
function reach(list, mode, excluded) {
  if (mode === 'off') return modeName(mode)
  if (!list) return modeName(mode) + T(' · 목록을 읽지 못함', ' · the list could not be read')
  const usable = list.filter(x => x.usable)
  if (mode === 'default') return T(`전체 설정 따름 · 지금 ${num(usable.length)}개 · 새로 추가되는 것 포함`, `Follow global · ${num(usable.length)} now · including new ones`)
  const n = usable.filter(x => !excluded.has(x.name)).length
  return T(`일부 제외 · ${num(usable.length)}개 중 ${num(n)}개`, `Exclude some · ${num(n)} of ${num(usable.length)}`)
}

// Returns true when something was applied (or may have been), so the caller reads the connection again.
export async function openSync(key, { manual = false } = {}) {
  const s = sheet({ title: syncTitle(), wide: true, guard: async () => !p || !changed() || discardBox() })
  s.dialog.classList.add('policy-sheet')
  let p = null, d = null, customGuide = null

  const draftOf = v => ({ skillMode: v.skillMode, mcpMode: v.mcpMode, harness: v.harness,
    excludeSkills: new Set(v.excludeSkills), excludeMcp: new Set(v.excludeMcp) })
  const same = (a, b) => a.size === b.size && [...a].every(x => b.has(x))
  const changed = () => d.skillMode !== p.skillMode || d.mcpMode !== p.mcpMode || d.harness !== p.harness ||
    (d.skillMode === 'custom' && !same(d.excludeSkills, new Set(p.excludeSkills))) ||
    (d.mcpMode === 'custom' && !same(d.excludeMcp, new Set(p.excludeMcp)))
  const allDefault = v => v.skillMode === 'default' && v.mcpMode === 'default' && v.harness === 'default'

  // Read again, what is being changed stays. The rest follows what is saved now.
  async function load(message, kind) {
    s.title(syncTitle())
    const r = await attempt(s, null, () => Promise.all([step('inspect', { action: 'sync', key }).then(parseSync), readGuide().catch(() => null)]))
    if (r.error) {
      if (r.error.code === 'inactive') return inactive()
      return loadFailed(s, () => load(message, kind))
    }
    const [read, guide] = r.value, now = draftOf(read), was = p ? draftOf(p) : now, mine = p ? d : now
    p = read
    customGuide = guide?.custom ?? null
    d = Object.fromEntries(Object.entries(now).map(([k, v]) => [k, v instanceof Set ? new Set(rebaseList([...was[k]], [...mine[k]], [...v])) : rebase(was[k], mine[k], v)]))
    main(message ?? (changed() ? keptText() : undefined), kind)
  }

  function inactive() {
    p = null
    s.onRefresh = () => load()
    s.show([noteBox(T('활성 연결에서만 바꿀 수 있습니다. 닫고 새로고침해 연결 상태를 확인하세요.',
      'Only active connections can be changed. Close this and refresh to check the connection state.'), 'warn')], [spacer(), closeButton(s, 'primary')])
    s.say('')
  }

  // ----- edit -----

  function main(message, kind) {
    s.onRefresh = () => load()
    s.title(syncTitle())
    s.target(key)
    const dirty = changed()
    const reset = gate(button(T('모두 전체 설정으로', 'Reset all to global'), 'small', () => {
      d.skillMode = d.mcpMode = d.harness = 'default'
      main(T('모두 전체 설정을 따르도록 바꿨습니다. 검토 후 적용됩니다.', 'Everything now follows the global settings. Applies after review.'))
    }, { 'data-fk': 'sync-reset' }), allDefault(d) ? T('이미 모두 전체 설정을 따릅니다.', 'Everything already follows the global settings.') : null)
    const review = gate(button(T('변경 검토', 'Review changes'), 'primary', () => preview(), { 'data-fk': 'sync-review' }),
      dirty ? null : T('바뀐 내용이 없습니다.', 'Nothing has changed.'))
    s.show([
      h('div', { class: 'sync-status' + (allDefault(p) ? '' : ' custom') },
        h('span', { class: 'grow' }, h('strong', null, allDefault(p) ? syncedText() : customText()),
          h('span', { class: 'small' }, T('전체 설정은 ‘스킬’과 ‘MCP 서버’ 화면, 그리고 ‘설정 → 모든 연결의 기본값’입니다. 꼭 필요할 때만 이 연결을 따로 바꾸세요.',
            'The global settings are the Skills and MCP servers screens and “Settings → Defaults for every connection”. Change this connection only when you need to.'))),
        reset),
      group('skills', T('스킬', 'Skills'), p.skills, 'skillMode', 'excludeSkills'),
      group('mcp', T('MCP 서버', 'MCP servers'), p.mcp, 'mcpMode', 'excludeMcp'),
      harnessGroup(),
      h('p', { class: 'hint' }, T('목록은 이름만 읽습니다. 여기서 MCP 서버를 실행하지 않습니다. 바뀐 내용은 클라이언트가 다음에 연결하거나 도구 목록을 새로 고칠 때 반영됩니다.',
        'Only names are read: no MCP server runs here. Changes reach the client the next time it connects or refreshes its tool list.')),
      manual ? noteBox(manualSyncText(), 'info') : null,
    ], [closeButton(s), spacer(), review])
    s.say(message ?? (dirty ? T('바꾼 내용은 검토한 뒤 적용됩니다.', 'Your changes apply after review.') : ''), kind)
  }

  function segment(fk, value, options, onPick, label) {
    return h('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([key, text]) =>
      h('button', { type: 'button', 'aria-pressed': String(value === key), 'data-fk': fk + ':' + key, on: { click: () => onPick(key) } }, text)))
  }

  function group(id, title, list, modeKey, excludeKey) {
    const mode = d[modeKey], excluded = d[excludeKey], skills = id === 'skills', known = list ?? []
    const usable = known.filter(x => x.usable)
    const pick = value => { d[modeKey] = value; main() }
    const toggle = (name, on) => { if (on) excluded.delete(name); else excluded.add(name); main() }
    const missing = [...excluded].filter(n => !known.some(x => x.name === n))
    return h('section', { class: 'sheet-section sync-group', 'aria-labelledby': 'sync-' + id + '-h', 'data-fk': 'sync-group:' + id },
      h('div', { class: 'toolbar' }, h('h3', { id: 'sync-' + id + '-h', class: 'grow' }, title),
        h('span', { class: 'small' }, reach(list, mode, excluded))),
      segment('sync-' + id, mode, MODES.map(m => [m, modeName(m)]), pick, title),
      mode === 'custom' ? (known.length ? h('div', { class: 'option-list sync-items' }, known.map(x => {
        const why = !x.enabled ? (skills ? T('‘스킬’ 화면에서 꺼져 있습니다. 거기서 먼저 켜세요.', 'Off on the Skills screen. Turn it on there first.') :
          T('‘MCP 서버’ 화면에서 꺼져 있습니다. 거기서 먼저 켜세요.', 'Off on the MCP servers screen. Turn it on there first.')) :
          !x.valid ? (skills ? brokenSkill(x) : brokenServer()) :
          x.clash ? T(`${x.clash}와(과) 네임스페이스가 같아 켤 수 없습니다. ‘MCP 서버’ 화면에서 먼저 고치세요.`,
            `Same namespace as ${x.clash}, so it cannot be on. Fix that on the MCP servers screen first.`) : null
        const input = h('input', { type: 'checkbox', role: 'switch', checked: x.usable && !excluded.has(x.name), disabled: !x.usable,
          'data-fk': 'sync-' + (skills ? 'skill' : 'mcp') + ':' + x.name, on: { change: event => toggle(x.name, event.target.checked) } })
        return h('label', { class: 'option' + (x.usable ? '' : ' off') }, input, h('span', null,
          h('span', { class: 'option-title mono' }, x.name), why ? h('span', { class: 'option-off' }, why) : null))
      })) : !list ? noteBox(skills ? T('스킬 목록을 읽지 못했습니다. 까닭은 ‘스킬’ 화면에 나옵니다.', 'The list of skills could not be read. The Skills screen says why.') :
        T('MCP 서버 목록을 읽지 못했습니다. 까닭은 ‘MCP 서버’ 화면에 나옵니다.', 'The list of MCP servers could not be read. The MCP servers screen says why.'), 'warn') :
        h('p', { class: 'muted' }, skills ? T('이 PC에 스킬이 없습니다. ‘스킬’ 화면에서 추가하세요.', 'There are no skills on this PC. Add them on the Skills screen.') :
          T('이 PC에 MCP 서버가 없습니다. ‘MCP 서버’ 화면에서 추가하세요.', 'There are no MCP servers on this PC. Add them on the MCP servers screen.'))) : null,
      mode === 'custom' && usable.length ? h('div', { class: 'actions' },
        gate(button(T('모두 켜기', 'Turn all on'), 'small quiet', () => { for (const x of usable) excluded.delete(x.name); main() }, { 'data-fk': 'sync-' + id + '-all' }),
          usable.some(x => excluded.has(x.name)) ? null : T('모두 켜져 있습니다.', 'All are on.'))) : null,
      mode === 'custom' && missing.length ? h('p', { class: 'hint' }, !list ? [T('계속 제외하는 항목: ', 'Still left out: '), h('span', { class: 'mono' }, missing.join(', '))] :
        T(`전체 설정에서 사라진 제외 항목 ${num(missing.length)}개도 계속 제외됩니다.`,
          `${count(missing.length, 'excluded item that left', 'excluded items that left')} the global settings stay excluded.`)) : null,
      mode === 'default' && usable.length ? h('p', { class: 'small' }, T('지금 받는 것: ', 'Receives now: '), h('span', { class: 'mono' }, usable.slice(0, 12).map(x => x.name).join(', ')),
        usable.length > 12 ? T(` 외 ${num(usable.length - 12)}개`, ` + ${num(usable.length - 12)}`) : null) : null,
      h('p', { class: 'hint' }, mode === 'default' ? T('전체 설정에서 켠 항목을 모두 쓰고, 나중에 추가되는 항목도 따라옵니다.', 'Uses every item turned on globally, and follows items added later.') :
        mode === 'custom' ? T('끈 항목만 빼고 전체 설정을 따릅니다. 새로 추가되는 항목은 켜진 채 따라옵니다.', 'Follows the global settings except the items you turn off. New items follow, turned on.') :
          T('이 연결에서는 쓰지 않습니다.', 'Not used on this connection.')))
  }

  function harnessGroup() {
    return h('section', { class: 'sheet-section sync-group', 'aria-labelledby': 'sync-harness-h', 'data-fk': 'sync-group:harness' },
      h('div', { class: 'toolbar' }, h('h3', { id: 'sync-harness-h', class: 'grow' }, T('하네스', 'Harness')),
        h('span', { class: 'small' }, T('이 연결: ', 'In effect: ') + harnessName(harnessEffect(d.harness, p.global) ? 'on' : 'off'))),
      segment('sync-harness', d.harness, HARNESS.map(m => [m, harnessName(m, p.global)]), value => { d.harness = value; main() }, T('하네스', 'Harness')),
      harnessFlow(harnessEffect(d.harness, p.global), customGuide, T('이 연결', 'This connection')), harnessLimits())
  }

  // ----- review and apply -----

  const requestOf = () => ({ action: 'sync', key, baseline: p.baseline, skillMode: d.skillMode, mcpMode: d.mcpMode,
    excludeSkills: d.skillMode === 'custom' ? [...d.excludeSkills].sort() : [],
    excludeMcp: d.mcpMode === 'custom' ? [...d.excludeMcp].sort() : [], harness: d.harness })

  async function preview() {
    if (s.busy || !changed()) return
    const request = requestOf()
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => step('preview', request))
    if (r.error) return refusal(r.error)
    const plan = r.value
    if (typeof plan.revision !== 'string' || !plan.revision) return s.say(T('검토 결과 형식을 확인할 수 없습니다. 새로고침 후 다시 검토하세요.',
      'The review is not recognized. Refresh and review again.'), 'error')
    const before = { skills: reach(p.skills, p.skillMode, new Set(p.excludeSkills)), mcp: reach(p.mcp, p.mcpMode, new Set(p.excludeMcp)) }
    const after = { skills: reach(p.skills, d.skillMode, d.excludeSkills), mcp: reach(p.mcp, d.mcpMode, d.excludeMcp) }
    const row = (title, a, b) => [title, a === b ? h('span', null, b, h('span', { class: 'muted' }, T('  ·  그대로', '  ·  unchanged'))) :
      h('span', null, h('span', { class: 'muted' }, a), '  →  ', h('strong', null, b))]
    const off = (list, mode, excluded) => mode === 'custom' ? list ? list.filter(x => x.usable && excluded.has(x.name)).map(x => x.name) : [...excluded] : []
    const offSkills = off(p.skills, d.skillMode, d.excludeSkills), offMcp = off(p.mcp, d.mcpMode, d.excludeMcp)
    s.onRefresh = null
    s.title(syncTitle() + T(' · 검토', ' · review'))
    s.show([
      reviewHead(allDefault(d) ? T('모두 전체 설정과 동기화', 'Sync everything with global settings') : T('이 연결만 따로 설정', 'Set this connection separately'), facts([
        row(T('스킬', 'Skills'), before.skills, after.skills),
        row(T('MCP 서버', 'MCP servers'), before.mcp, after.mcp),
        row(T('하네스', 'Harness'), harnessName(p.harness, p.global), harnessName(d.harness, p.global)),
        offSkills.length ? [T('뺄 스킬', 'Skills left out'), h('span', { class: 'mono' }, offSkills.join(', '))] : null,
        offMcp.length ? [T('뺄 MCP 서버', 'MCP servers left out'), h('span', { class: 'mono' }, offMcp.join(', '))] : null,
      ].filter(Boolean))),
      noteBox(T('이 연결이 받는 도구 목록과 지침만 바뀝니다. 적용해도 MCP 서버를 바로 실행하지 않고, 실행 중 작업은 그대로입니다. 클라이언트가 다음에 연결하거나 도구 목록을 새로 고칠 때 반영됩니다.',
        'Only the tool list and guidance this connection receives change. Applying does not start any MCP server, and running tasks stay as they are. It reaches the client the next time it connects or refreshes its tool list.'), 'info'),
      manual ? noteBox(manualSyncText(), 'info') : null,
    ], [backButton(() => main()), spacer(),
      button(T('적용', 'Apply'), 'primary', () => apply({ ...request, revision: plan.revision }), { 'data-fk': 'sync-apply' })])
    s.say(reviewedText())
  }

  // A stale baseline or an inactive connection means the saved state moved: read it again.
  function refusal(error) {
    if (error.code === 'changed' || error.code === 'stale') return load(errorText(error), 'error')
    if (error.code === 'inactive') return inactive()
    if (error.code && error.code !== 'protocol') return main(errorText(error), 'error')
  }

  async function apply(request) {
    if (s.busy) return
    const r = await attempt(s, T('적용하는 중…', 'Applying…'), async () => applied(await step('apply', request)))
    if (r.error) return unsettled(s, r.error) || refusal(r.error)
    s.result = true
    p = null
    await load('✓ ' + (allDefault(request) ? T('모두 전체 설정과 동기화합니다.', 'Everything is synced with the global settings.') :
      T('이 연결의 설정을 바꿨습니다.', 'This connection\'s settings were changed.')), 'ok')
  }

  load()
  return s.closed
}
