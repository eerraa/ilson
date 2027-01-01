// Pending approval requests for one connection in policy mode.
// An agent's call that the policy holds back waits here. The owner reads the exact arguments and either allows that one
// exact call to be retried once, or denies it. Approving runs nothing: the agent has to retry the same call in the same
// session before the request expires. Nothing is stored in the browser; every view is read from the server again.
import { T, num, count, time, left } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, consent, facts, noteBox } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { attempt, consented, closeButton, backButton, loadFailed, unsettled, applied } from './sheet-steps.js'
import { untrustedText } from './untrusted-text.js'

// ---------- reading ----------

const unreadable = () => new OperatorError(T('승인 요청 형식을 확인할 수 없습니다. 일손 버전을 확인하세요.',
  'The approval requests are not recognized. Check the Ilson version.'), 'protocol')

// Any status but "ok" is a refusal: nothing was approved or denied. The wording is this sheet's own.
const REFUSED = {
  inactive: ['활성 연결이 아닙니다. 닫고 새로고침해 연결 상태를 확인하세요.', 'The connection is not active. Close this and refresh to check its state.'],
  changed: ['요청이 바뀌었거나 이미 처리됐습니다. 이 창에서 승인한 것은 없습니다. 목록을 다시 읽었으니 다시 확인하세요.',
    'The request changed or was already handled. Nothing was approved here. The list was read again: check it again.'],
  expired: ['요청이 만료됐습니다. 아무것도 승인되지 않았습니다. 에이전트가 다시 호출하면 새 요청이 생깁니다.',
    'The request expired. Nothing was approved. A new request appears when the agent calls again.'],
  _: ['요청을 처리하지 못했습니다. 아무것도 승인되지 않았습니다. 목록을 다시 읽었으니 다시 확인하세요.',
    'The request could not be handled. Nothing was approved. The list was read again: check it again.'],
}
async function step(name, input) {
  const value = await call('connection', name, input)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unreadable()
  if (value.status === 'ok') return value
  const status = typeof value.status === 'string' && value.status ? value.status : 'invalid'
  throw new OperatorError(T(...(REFUSED[status] ?? REFUSED._)), status)
}

function parseItems(v) {
  if (!Array.isArray(v.items)) throw unreadable()
  const seen = new Set(), items = []
  for (const x of v.items) {
    if (!x || typeof x.id !== 'string' || !x.id || seen.has(x.id) || typeof x.agent !== 'string' || typeof x.tool !== 'string' ||
      typeof x.reason !== 'string' || !Number.isFinite(x.created) || !Number.isFinite(x.expires) || typeof x.detail !== 'string') throw unreadable()
    seen.add(x.id)
    items.push({ id: x.id, agent: x.agent, tool: x.tool, reason: x.reason, created: x.created, expires: x.expires, detail: x.detail })
  }
  // Oldest first: those expire first.
  return items.sort((a, b) => a.created - b.created || a.expires - b.expires)
}
// Two reads show the same request only when every field matches, not just the ID.
const print = x => JSON.stringify([x.id, x.agent, x.tool, x.reason, x.created, x.expires, x.detail])

// ---------- wording ----------

const REASONS = {
  outside: [() => T('허용 폴더 밖', 'Outside allowed folders'), () => T('허용 폴더 밖의 경로를 다루는 호출입니다.', 'The call touches a path outside the allowed folders.'), 'warn'],
  readonly: [() => T('읽기 전용 폴더에 쓰기', 'Write in read-only folder'), () => T('읽기 전용으로 허용한 폴더에 쓰려는 호출입니다.', 'The call writes in a folder allowed as read only.'), 'warn'],
  command: [() => T('명령 실행', 'Runs a command'), () => T('명령을 실행하는 호출입니다.', 'The call runs a command.'), 'danger'],
  always: [() => T('항상 승인', 'Always asks'), () => T('승인 정책이 이 도구를 매번 묻도록 정했습니다.', 'The approval policy asks for this tool every time.'), 'muted'],
}
const reasonBadge = code => {
  const known = REASONS[code]
  return h('span', { class: 'badge ' + (known?.[2] ?? 'muted') }, known ? known[0]() : marked(code || '—'))
}
const reasonLine = code => REASONS[code]?.[1]() ?? T('정책이 승인을 요구한 호출입니다.', 'The policy requires approval for this call.')
const isCommand = x => x.reason === 'command'
const expired = x => x.expires <= Date.now()
const leftText = x => expired(x) ? T('만료됨', 'Expired') : T(`${left(x.expires)} 남음`, `${left(x.expires)} left`)

const commandRisk = () => T('승인한 명령은 OS 샌드박스 없이 이 PC의 Windows 사용자 권한으로 실행되며, 허용 폴더 밖의 파일과 네트워크에도 닿을 수 있습니다. 관리자 권한으로 올라가지는 않습니다.',
  'An approved command runs as your Windows user on this PC without an OS sandbox, and can reach files outside the allowed folders and the network. It never elevates to administrator.')
const retryRule = () => T('승인해도 지금 실행되지 않습니다. 에이전트가 같은 세션에서 5분 안에, 요청 만료 전에 같은 호출을 다시 시도해야 하며, 정확히 같은 인수로 한 번만 통과합니다.',
  'Approving runs nothing now. The agent has to retry the same call in the same session within 5 minutes, before the request expires, and it passes once, with exactly the same arguments.')

// A skill or an MCP tool runs through a program named by a digest. Its first argument says what the agent asked for.
function catalogCall(x) {
  try {
    const { program, args } = JSON.parse(x.detail)
    if (x.tool !== 'pc_exec' || !program.startsWith('catalog-sync-')) return null
    const { namespace, name } = JSON.parse(args[0])
    return typeof namespace === 'string' && typeof name === 'string' ? { namespace, name } : null
  } catch { return null }
}
const titleOf = x => {
  const c = catalogCall(x)
  return c ? [T('스킬·MCP ', 'Skill or MCP '), h('span', { class: 'mono' }, marked(c.namespace + ' / ' + c.name))] : h('span', { class: 'mono' }, marked(x.tool || '—'))
}

// ---------- showing untrusted text ----------

const { marked, hiddenCount, hasBidi } = untrustedText({ showCarriageReturn: true })

// A warning only: a name or a long random-looking value that may be a key, token or password.
const SECRET = /(pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|bearer\s+[\w.~+/-]{8,}|cookie|session[_-]?id|-----BEGIN [A-Z ]*PRIVATE KEY|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.)/i

function warnings(x) {
  const all = x.agent + x.tool + x.detail
  const hidden = hiddenCount(all)
  const out = []
  if (hidden) out.push(noteBox((hasBidi(all) ?
    T('글자 방향을 바꾸는 문자가 들어 있습니다. 보이는 순서와 실제 순서가 다를 수 있습니다. ', 'It contains characters that change text direction: what you see may not be the real order. ') : '') +
    T(`보이지 않는 문자 ${num(hidden)}개를 ⟨U+XXXX⟩로 표시했습니다. 의도하지 않은 문자라면 거절하세요.`,
      `${count(hidden, 'invisible character is', 'invisible characters are')} shown as ⟨U+XXXX⟩. Deny it if you did not expect them.`), 'danger'))
  if (SECRET.test(x.detail)) out.push(noteBox(T('인수에 비밀번호, 토큰이나 키로 보이는 값이 있습니다. 화면을 공유하거나 캡처하지 마세요. 에이전트가 이 값을 어디로 보내는지 확인하세요.',
    'The arguments seem to hold a password, token or key. Do not share or capture this screen. Check where the agent sends the value.'), 'warn'))
  return out
}

// ---------- the sheet ----------

export async function openApprovals(key) {
  const s = sheet({ title: T('승인 요청', 'Approval requests'), wide: true })
  s.target(key)
  let items = [], current = null
  // Remaining-time lines and the approve button follow the clock while the sheet is open.
  let clocks = [], onTick = null
  const ticker = setInterval(() => {
    for (const c of clocks) if (c.el.isConnected) c.el.textContent = leftText(c.item)
    onTick?.()
  }, 15000)
  s.closed.then(() => clearInterval(ticker))

  const reading = () => T('승인 요청을 읽는 중…', 'Reading the approval requests…')
  const read = async () => parseItems(await step('inspect', { action: 'approvals', key }))
  // Refused when what waits now is not exactly the request on show.
  async function still(x) {
    const now = (await read()).find(i => i.id === x.id)
    if (!now || print(now) !== print(x)) throw new OperatorError(T(...REFUSED.changed), 'changed')
    return now
  }

  async function load(message, kind) {
    const r = await attempt(s, reading(), read)
    if (r.error) return failed(r.error)
    items = r.value
    list(message, kind)
  }

  function failed(error) {
    if (error?.code === 'inactive') {
      clocks = []; onTick = null
      s.onRefresh = () => load()
      s.show([noteBox(T('활성 연결에서만 승인 요청을 처리할 수 있습니다. 닫고 새로고침해 연결 상태를 확인하세요.',
        'Approval requests can be handled only on an active connection. Close this and refresh to check the connection state.'), 'warn')],
      [spacer(), closeButton(s, 'primary')])
      return s.say(errorText(error), 'error')
    }
    loadFailed(s, () => load())
  }

  // ----- the list -----

  function list(message, kind) {
    current = null
    clocks = []; onTick = null
    s.onRefresh = () => load()
    s.title(T('승인 요청', 'Approval requests'))
    const intro = h('p', { class: 'sub' }, T('정책이 멈춰 둔 호출입니다. 하나를 골라 정확한 인수를 확인한 뒤 한 번만 다시 시도하도록 승인하거나 거절하세요.',
      'Calls the policy held back. Choose one, check its exact arguments, then allow one retry or deny it.'))
    const body = !items.length ? h('div', { class: 'empty' }, h('strong', null, T('대기 중인 승인 요청이 없습니다.', 'No approval requests are waiting.')),
      h('span', null, T('에이전트가 정책에 걸리는 호출을 하면 여기에 나타납니다. 새로고침(F5)으로 다시 읽습니다.',
        'A request shows up here when an agent makes a call the policy holds back. Refresh (F5) to read again.'))) :
      h('ul', { class: 'option-list list-plain', 'aria-label': T('승인 요청 목록', 'Approval requests') }, items.map(x => {
        const remaining = h('span', null, leftText(x))
        clocks.push({ el: remaining, item: x })
        return h('li', null, h('button', { type: 'button', class: 'option', 'data-fk': 'approval:' + x.id, on: { click: () => review(x) } },
          h('span', null,
            h('span', { class: 'option-title' }, titleOf(x), ' ', reasonBadge(x.reason)),
            h('span', { class: 'option-text' }, T('작업자 ', 'Agent '), h('span', { class: 'mono' }, marked(x.agent || '—')),
              '  ·  ', T('요청 ', 'requested ') + time(x.created), '  ·  ', remaining))))
      }))
    s.show([intro, body], [closeButton(s), spacer(),
      button(T('다시 읽기', 'Read again'), '', () => load(), { 'data-fk': 'approvals-reload', title: T('새로고침 (F5)', 'Refresh (F5)') })])
    s.say(message ?? (items.length ? T(`대기 ${num(items.length)}건  ·  고른 요청만 처리합니다.`, `${count(items.length, 'request', 'requests')} waiting  ·  Only the one you choose is handled.`) :
      T('목록을 읽었습니다.', 'The list was read.')), kind)
  }

  // ----- one request -----

  function review(x, message, kind) {
    current = x
    clocks = []
    // F5 reads again. The same request stays open with its boxes cleared; a changed or missing one goes back to the list.
    s.onRefresh = () => recheck()
    s.title(T('승인 요청 확인', 'Check approval request'))
    const remaining = h('span', null, leftText(x))
    clocks.push({ el: remaining, item: x })
    const command = isCommand(x)
    const boxes = [consent(T('위 원문 인수를 확인했고, 이 정확한 호출 하나가 한 번 다시 시도되는 것을 허용합니다.',
      'I have checked the raw arguments above and allow this exact call to be retried once.'), command)]
    if (command) boxes.push(consent(T('이 명령이 OS 샌드박스 없이 내 Windows 사용자 권한으로, 허용 폴더 밖에서도 실행될 수 있음을 이해합니다.',
      'I understand this command can run as my Windows user, without an OS sandbox, also outside the allowed folders.'), true))
    const approve = consented(T('한 번 다시 시도 승인', 'Allow one retry'), command ? 'danger-filled' : 'primary', boxes, () => decide(x, true))
    approve.dataset.fk = 'approval-allow'
    // consented() gates until every box is checked; expiry gates on top of that.
    const sync = () => {
      if (expired(x)) gate(approve, T('요청이 만료됐습니다. 승인할 수 없습니다.', 'The request expired. It cannot be approved.'))
    }
    for (const b of boxes) b.input.addEventListener('change', sync)
    sync()
    onTick = sync
    const deny = button(T('거절', 'Deny'), 'danger', () => decide(x, false), { 'data-fk': 'approval-deny',
      title: T('이 요청을 거절합니다. 에이전트의 호출은 실행되지 않습니다.', 'Denies this request. The agent\'s call does not run.') })
    s.show([
      h('div', { class: 'review-head' }, h('span', { class: 'unapplied' }, T('확인', 'Check')),
        h('strong', null, titleOf(x), ' ', reasonBadge(x.reason)),
        h('span', { class: 'sub' }, reasonLine(x.reason))),
      facts([
        [T('작업자 ID', 'Agent ID'), h('span', { class: 'mono' }, marked(x.agent || '—'))],
        [T('도구', 'Tool'), h('span', { class: 'mono' }, marked(x.tool || '—'))],
        [T('요청 시각', 'Requested'), time(x.created)],
        [T('요청 만료', 'Request expires'), h('span', null, time(x.expires), '  ·  ', remaining)],
        [T('요청 ID', 'Request ID'), h('span', { class: 'mono' }, marked(x.id))],
      ]),
      warnings(x),
      h('section', { class: 'sheet-section', 'aria-labelledby': 'approval-raw-h' },
        h('h3', { id: 'approval-raw-h' }, T('원문 인수 (JSON 그대로)', 'Raw arguments (exact JSON)')),
        h('p', { class: 'hint' }, T('에이전트가 보낸 그대로입니다. 텍스트로만 표시하며 실행하거나 링크로 열지 않습니다. 긴 줄은 줄바꿈되고 칸 안에서 스크롤됩니다.',
          'Exactly as the agent sent it. Shown as text only: nothing runs or opens as a link. Long lines wrap, and the box scrolls.')),
        h('pre', { class: 'code', tabindex: '0', 'aria-labelledby': 'approval-raw-h' }, x.detail ? marked(x.detail) : h('span', { class: 'muted' }, T('(비어 있음)', '(empty)')))),
      noteBox(command ? commandRisk() : T('승인하면 이 호출 하나가 정책을 한 번 통과합니다. 정책과 다른 호출은 그대로입니다.',
        'Approving lets this one call pass the policy once. The policy and other calls stay as they are.'), command ? 'danger' : 'info'),
      noteBox(retryRule(), 'warn'),
      boxes.map(b => b.label),
    ], [backButton(() => list()), spacer(), deny, approve])
    s.say(message ?? T('확인만 했습니다. 아직 승인하거나 거절하지 않았습니다.', 'Checked only. Nothing has been approved or denied yet.'), kind)
  }

  // Reads the list again while one request is open.
  async function recheck() {
    const r = await attempt(s, reading(), () => still(current))
    if (r.error) return r.error.code === 'changed' ? load(errorText(r.error), 'error') : failed(r.error)
    review(r.value, T('다시 읽었습니다. 같은 요청입니다. 확인란을 다시 체크하세요.', 'Read again: the same request. Check the boxes again.'))
  }

  // ----- deciding -----

  async function decide(x, allow) {
    if (s.busy || current !== x) return
    if (allow && expired(x)) return s.say(T('요청이 만료됐습니다. 승인할 수 없습니다.', 'The request expired. It cannot be approved.'), 'error')
    const r = await attempt(s, allow ? T('승인하는 중…', 'Approving…') : T('거절하는 중…', 'Denying…'), async () => {
      // Approve only what was reviewed.
      if (allow) await still(x).catch(error => { throw Object.assign(error, { early: true }) })
      return applied(await step('apply', { action: 'decide', key, id: x.id, allow }))
    })
    if (r.error) return unsettled(s, r.error) || load(errorText(r.error), 'error')
    if (!allow) return load('✓ ' + T('요청을 거절했습니다. 이 호출은 실행되지 않습니다.', 'The request was denied. This call does not run.'), 'ok')
    clocks = []; onTick = null
    s.onRefresh = null
    s.title(T('승인 요청', 'Approval requests'))
    s.show([
      h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('한 번 다시 시도를 승인했습니다.', 'One retry is allowed.')),
        h('span', { class: 'sub' }, T('작업자 ', 'Agent '), h('span', { class: 'mono' }, marked(x.agent || '—')), '  ·  ', h('span', { class: 'mono' }, marked(x.tool || '—')))),
      h('ol', { class: 'steps' },
        h('li', null, T('아직 아무것도 실행되지 않았습니다.', 'Nothing has run yet.')),
        h('li', null, T('에이전트가 같은 세션에서 5분 안에 같은 호출을 다시 시도해야 합니다. 에이전트에게 다시 시도하라고 알려 주세요.',
          'The agent has to retry the same call in the same session within 5 minutes. Tell the agent to retry.')),
        h('li', null, T('인수가 조금이라도 다르거나 시간이 지나면 다시 승인 요청이 생깁니다.', 'If any argument differs or time runs out, a new approval request appears.'))),
      isCommand(x) ? noteBox(commandRisk(), 'danger') : null,
    ], [closeButton(s), spacer(), button(T('목록으로', 'Back to the list'), 'primary', () => load(), { 'data-fk': 'approvals-list' })])
    s.say('✓ ' + T('승인했습니다. 에이전트의 다시 시도를 기다립니다.', 'Approved. Waiting for the agent to retry.'), 'ok')
  }
  load()
  return s.closed
}
