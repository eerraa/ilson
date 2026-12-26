// Activity: running commands and scripts, each of which can be stopped, and recent tool calls and task results.
// Only display fields leave the server: no command lines, arguments, paths or output.
import { T, num, count, stamp, ms } from './i18n.js'
import { call } from './api.js'
import { $, h, render, button, gate, noteBox, confirmBox, setNote, busy } from './dom.js'
import { OperatorError, errorText, parseInventory } from './model.js'

let report = null, failure = null, signature = ''
let labels = new Map()
let stopping = false
const filters = { connection: '', agent: '', tool: '', source: '', result: '' }

export const isBusy = () => stopping
// "View activity" from a grant narrows the lists once to that connection and agent.
export function want({ connection = '', agent = '' } = {}) {
  Object.assign(filters, { connection, agent, tool: '', source: '', result: '' })
}

// ---------- reading ----------

function parse(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.rows) || !Array.isArray(value.tasks))
    throw new OperatorError(T('활동 기록 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.', 'The activity format is not recognized. Check the Ilson version.'), 'protocol')
  const row = r => {
    const time = Date.parse(r?.time)
    if (!Number.isFinite(time)) return null
    const text = v => typeof v === 'string' && v ? v : '—'
    return {
      time, connection: text(r.connection), agent: text(r.agent), chat: typeof r.chat === 'string' ? r.chat : '', event: String(r.event ?? ''),
      target: typeof r.target === 'string' ? r.target : '', result: typeof r.result === 'string' ? r.result : 'unknown',
      source: r.source === 'inner' || r.source === 'task' ? r.source : 'direct',
      ms: Number.isFinite(r.ms) ? r.ms : null, ref: typeof r.ref === 'string' ? r.ref : '',
      key: typeof r.key === 'string' ? r.key : null, requested: r.requested === true,
    }
  }
  const rows = value.rows.map(row).filter(Boolean)
  // A task belongs to the conversation that started it. Whoever only asked about it later has the same reference in another call.
  const chats = new Map(rows.filter(r => r.ref && r.chat && r.target === 'pc_exec').map(r => [r.ref, r.chat]))
  const tasks = value.tasks.map(row).filter(Boolean).map(t => ({ ...t, chat: t.chat || chats.get(t.ref) || '' }))
  return {
    running: tasks.filter(t => t.key),
    // Calls and finished task results, newest first.
    history: [...rows, ...tasks.filter(t => !t.key)].sort((a, b) => b.time - a.time),
    available: value.available === true,
    skipped: Number.isSafeInteger(value.skipped) ? value.skipped : 0,
  }
}

// The shell calls this on entry, on refresh (F5) and every 5 seconds while this screen is in front.
export async function load({ poll = false } = {}) {
  const [activity, inventory] = await Promise.allSettled([call('activity', 'inspect'), poll ? null : call('inventory')])
  // Connection names are a convenience: the keys still identify everything if they cannot be read.
  if (!poll && inventory.status === 'fulfilled') {
    try {
      labels = distinctNames(parseInventory(inventory.value), c => c.key, c => c.label === '—' ? c.key : c.label, c => c.key)
    } catch { /* keep the last known labels */ }
  }
  try {
    if (activity.status === 'rejected') throw activity.reason
    const next = JSON.stringify(activity.value)
    const changed = next !== signature || failure !== null
    report = parse(activity.value)
    failure = null
    signature = next
    if (changed || !poll) draw()
  } catch (error) {
    failure = error
    signature = ''
    draw()
    throw error
  }
  return T('5초마다 갱신 · pc_exec 호출이 성공해도 명령은 실패할 수 있으니 작업 결과를 확인하세요.',
    'Refreshes every 5 s · A pc_exec call can succeed while its command fails; check the task result.')
}

// ---------- wording ----------

const toolKey = r => r.target || r.event || '—'
const toolLabel = key => key === 'Other call' ? T('기타 호출', 'Other call') : key
const tool = r => toolLabel(toolKey(r))
// Include context only when different underlying choices have the same visible name.
function distinctNames(rows, keyOf, nameOf, detailOf) {
  const byKey = new Map(rows.map(row => [keyOf(row), row])), counts = new Map()
  for (const row of byKey.values()) {
    const name = nameOf(row)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return new Map(Array.from(byKey, ([key, row]) => {
    const name = nameOf(row)
    return [key, counts.get(name) > 1 ? `${name} · ${detailOf(row)}` : name]
  }))
}
const connectionText = key => labels.get(key) ?? key
// Keep filter values independent of the display language. Windows in one conversation can have distinct caller tags.
const agentKey = r => /^policy-[0-9a-f]{12}$/.test(r.agent) ? r.agent + ':' + r.chat : r.agent
function agentLabel(key) {
  const [, caller] = key.split(':')
  return caller === undefined ? key : caller ? T('대화 ', 'Chat ') + caller : T('에이전트 정책', 'Agent policy')
}
const agentText = r => agentLabel(agentKey(r))
const SOURCES = { direct: ['직접 호출', 'Direct call'], inner: ['내부 호출', 'Inner call'], task: ['작업 결과', 'Task result'] }
const CATEGORIES = { ok: ['성공', 'Succeeded'], denied: ['권한 거부', 'Access denied'], cancelled: ['취소', 'Cancelled'],
  unknown: ['미확인', 'Unknown'], failed: ['실패', 'Failed'] }
const TONES = { ok: 'ok', denied: 'danger', cancelled: 'muted', unknown: 'warn', failed: 'danger' }
const category = r => r.result === 'ok' ? 'ok' : r.result === 'denied' || r.result === 'withheld' ? 'denied' : r.result === 'cancelled' ? 'cancelled' :
  ['unknown', 'unknown_outcome', 'worker_lost'].includes(r.result) ? 'unknown' : 'failed'
const SUMMARIES = {
  running: ['실행 중', 'Running'], requested: ['중단 요청 중', 'Stop requested'], withheld: ['거부됨 · 파일이 이미 바뀌었을 수 있음', 'Denied · a change may already have been made'],
  timed_out: ['시간 초과', 'Timed out'], deadline: ['시간 초과', 'Timed out'], failed_to_start: ['시작 실패', 'Failed to start'],
  busy: ['사용 중', 'Busy'], not_found: ['찾을 수 없음', 'Not found'], script_error: ['스크립트 오류', 'Script error'],
  invalid: ['입력 오류', 'Invalid input'], refused_path: ['경로 거부', 'Path refused'],
}
function summary(r) {
  if (SUMMARIES[r.result]) return T(...SUMMARIES[r.result])
  if (r.result === 'ok' && r.event === 'pc_exec' && r.source !== 'task') return T('호출 성공', 'Call succeeded')
  return T(...CATEGORIES[category(r)])
}

// ---------- stopping a task ----------

async function stop(r) {
  if (stopping || !r.key || r.requested) return
  const target = `${connectionText(r.connection)}  ·  ${agentText(r)}  ·  ${tool(r)}  ·  ${r.ref}`
  const warning = r.event === 'pc_code' ? T('이미 시작된 하위 명령은 별도로 중단해야 합니다.\n', 'Commands the script already started must be stopped separately.\n') : ''
  const ok = await confirmBox({ title: T('작업 중단', 'Stop task'), verb: T('작업 중단', 'Stop task'), danger: true,
    body: T(`대상: ${target}\n${stamp(r.time)}에 시작한 이 작업 하나만 중단합니다. 권한과 다른 작업은 그대로입니다.\n\n${warning}이미 발생한 변경은 되돌릴 수 없습니다.`,
      `Target: ${target}\nStops only this task, started ${stamp(r.time)}. Grants and other tasks stay as they are.\n\n${warning}Changes already made cannot be undone.`) })
  if (!ok) return
  stopping = true
  busy(true)
  draw()
  setNote(T('중단을 요청하는 중…', 'Requesting the stop…'))
  let accepted = null, error = null
  try { accepted = (await call('activity', 'stop', { key: r.key }))?.accepted === true } catch (e) { error = e }
  try { await load() } catch { /* shown on the screen */ }
  stopping = false
  busy(false)
  draw()
  if (error) setNote(errorText(error, T('중단 요청 결과를 확인하지 못했습니다. 작업 상태를 확인하세요.', 'The stop request could not be confirmed. Check the task state.')), 'error')
  else if (accepted) setNote(T(`✓ 작업 ${r.ref} 중단 요청을 접수했습니다. 작업 결과에서 최종 상태를 확인하세요.`,
    `✓ The stop request for task ${r.ref} was accepted. Check the final state in the task results.`), 'ok')
  else setNote(T('이미 종료됐거나 중단 요청을 받았거나 서버가 바뀌었습니다. 최신 상태를 확인하세요.',
    'The task already ended, a stop was already requested, or the server changed. Check the latest state.'), 'error')
}

// ---------- drawing ----------

export function draw() {
  render($('panel-activity'),
    h('div', { class: 'panel-head' }, h('div', null, h('h1', null, T('활동', 'Activity')),
      h('p', { class: 'lede' }, T('명령 내용, 경로, 출력은 표시하지 않습니다.', 'Command text, paths and output are not shown.')))),
    failure && !report ? h('div', { class: 'empty' }, h('h2', null, T('활동 기록을 읽지 못했습니다', 'The activity could not be read')),
      h('p', null, errorText(failure, T('잠시 뒤 다시 시도하세요. 데이터 폴더가 아직 준비되지 않았다면 설정 화면의 공개 주소와 개요 화면의 서버 상태를 확인하세요.',
        'Try again in a moment. If the data folder is not set up yet, check the public address under Settings and the server on Overview.')))) :
      !report ? h('p', { class: 'muted' }, T('불러오는 중…', 'Loading…')) :
      h('div', { class: 'stack' }, failure ? noteBox(errorText(failure, T('최신 기록을 읽지 못해 마지막으로 읽은 기록을 표시합니다.',
        'The latest records could not be read; the last ones read are shown.')), 'danger') : null, runningCard(), historyCard()))
}

function runningCard() {
  const list = report.running
  const head = [T('시작', 'Started'), T('연결', 'Connection'), T('작업자', 'Agent'), T('도구', 'Tool'), T('참조', 'Ref'), T('상태', 'State'), T('작업', 'Action')]
  return h('section', { class: 'card', 'aria-labelledby': 'run-h' },
    h('h2', { id: 'run-h' }, T('실행 중인 작업', 'Running tasks'),
      h('span', { class: 'count' }, report.available ? T(`${num(list.length)}건`, count(list.length, 'task', 'tasks')) : T('실행 상태 미확인', 'Run state unknown'))),
    !report.available ? h('p', { class: 'table-empty' }, T('서버 실행 상태와 활동 관리 지원 여부를 확인하세요.', 'Check whether the server is running and supports activity management.')) :
      !list.length ? h('p', { class: 'table-empty' }, T('실행 중인 명령이나 스크립트가 없습니다.', 'No commands or scripts are running.')) :
      h('div', { class: 'table-wrap' }, h('table', { class: 'stackable' },
        h('thead', null, h('tr', null, head.map(text => h('th', null, text)))),
        h('tbody', null, list.map(r => {
          const action = gate(button(T('작업 중단…', 'Stop task…'), 'small danger', () => stop(r), { 'data-fk': 'stop:' + r.ref }),
            r.requested ? T('이미 중단을 요청했습니다. 작업 결과에서 최종 상태를 확인하세요.', 'A stop was already requested. Check the final state in the task results.') : null)
          if (stopping) action.disabled = true
          return h('tr', null,
            h('td', { 'data-label': head[0], class: 'nowrap' }, stamp(r.time)),
            h('td', { 'data-label': head[1] }, connectionText(r.connection)),
            h('td', { 'data-label': head[2] }, agentText(r)),
            h('td', { 'data-label': head[3], class: 'mono' }, tool(r)),
            h('td', { 'data-label': head[4], class: 'mono' }, r.ref || '—'),
            h('td', { 'data-label': head[5] }, h('span', { class: 'badge ' + (r.requested ? 'warn' : 'ok') }, summary({ ...r, result: r.requested ? 'requested' : 'running' }))),
            h('td', { 'data-label': head[6] }, action))
        })))),
    list.length ? h('p', { class: 'small gap-top-sm' }, T('중단은 작업 하나에만 적용되며 이미 발생한 변경은 되돌릴 수 없습니다.',
      'A stop applies to one task only; changes already made cannot be undone.')) : null)
}

function choices(key, all, values, text = v => v) {
  const list = [...new Set(values)].sort((a, b) => String(text(a)).localeCompare(String(text(b))))
  if (filters[key] && !list.includes(filters[key])) list.push(filters[key])
  const select = h('select', { 'data-fk': 'filter-' + key, 'aria-label': all, on: { change: event => { filters[key] = event.target.value; draw() } } },
    h('option', { value: '', selected: !filters[key] }, all),
    list.map(v => h('option', { value: v, selected: filters[key] === v }, text(v))))
  return select
}

function historyCard() {
  const all = report.history
  const agents = distinctNames(all, agentKey, agentText, r => connectionText(r.connection))
  const shown = all.filter(r => (!filters.connection || r.connection === filters.connection) && (!filters.agent || r.agent === filters.agent || agentKey(r) === filters.agent) &&
    (!filters.tool || toolKey(r) === filters.tool) && (!filters.source || r.source === filters.source) && (!filters.result || category(r) === filters.result))
  const head = [T('시각', 'Time'), T('연결', 'Connection'), T('작업자', 'Agent'), T('도구', 'Tool'), T('구분', 'Type'), T('결과', 'Result'), T('소요', 'Duration'), T('참조', 'Ref')]
  const filtered = Object.values(filters).some(Boolean)
  return h('section', { class: 'card', 'aria-labelledby': 'his-h' },
    h('h2', { id: 'his-h' }, T('최근 기록', 'Recent records'), h('span', { class: 'count' },
      T(`${num(shown.length)}건 / 최근 ${num(all.length)}건`, `${num(shown.length)} of the latest ${num(all.length)}`) +
      (report.skipped ? T(`   ·   읽기 누락 ${num(report.skipped)}건`, `   ·   ${num(report.skipped)} unreadable`) : ''))),
    h('div', { class: 'filters' },
      choices('connection', T('전체 연결', 'All connections'), all.map(r => r.connection), connectionText),
      choices('agent', T('전체 작업자', 'All agents'), [...agents.keys()], key => agents.get(key) ?? agentLabel(key)),
      choices('tool', T('전체 도구', 'All tools'), all.map(toolKey), toolLabel),
      choices('source', T('전체 구분', 'All types'), Object.keys(SOURCES), v => T(...SOURCES[v])),
      choices('result', T('전체 결과', 'All results'), Object.keys(CATEGORIES), v => T(...CATEGORIES[v]))),
    filtered ? h('div', { class: 'toolbar' }, button(T('필터 지우기', 'Clear filters'), 'small quiet', () => { want(); draw() }, { 'data-fk': 'clear' })) : null,
    !shown.length ? h('p', { class: 'table-empty' }, T('표시할 기록이 없습니다.', 'No records to show.')) :
      h('div', { class: 'table-wrap tall' }, h('table', { class: 'stackable' },
        h('thead', null, h('tr', null, head.map(text => h('th', null, text)))),
        h('tbody', null, shown.map(r => h('tr', null,
          h('td', { 'data-label': head[0], class: 'nowrap' }, stamp(r.time)),
          h('td', { 'data-label': head[1] }, connectionText(r.connection)),
          h('td', { 'data-label': head[2], class: 'nowrap', title: r.agent }, agentText(r)),
          h('td', { 'data-label': head[3], class: 'mono' }, tool(r)),
          h('td', { 'data-label': head[4], class: 'nowrap' }, T(...SOURCES[r.source])),
          h('td', { 'data-label': head[5] }, h('span', { class: 'badge ' + TONES[category(r)], title: r.result }, summary(r)),
            r.requested ? h('span', { class: 'sub' }, T('관리 화면에서 중단을 요청했습니다.', 'A stop was requested from the manager.')) : null),
          h('td', { 'data-label': head[6], class: 'num' }, r.ms === null ? '—' : ms(r.ms)),
          h('td', { 'data-label': head[7], class: 'mono nowrap' }, r.ref || '—')))))),
    h('details', { class: 'more fold' }, h('summary', null, T('구분 설명', 'About the types')),
      h('div', { class: 'fold-body' }, h('ul', { class: 'bullets' },
        h('li', null, T('직접 호출: 원격 에이전트의 도구 요청', 'Direct call: a tool request from the remote agent')),
        h('li', null, T('내부 호출: 스크립트 안에서 요청한 도구', 'Inner call: a tool requested inside a script')),
        h('li', null, T('작업 결과: 명령·스크립트가 끝난 결과', 'Task result: how a command or script finished'))))))
}
