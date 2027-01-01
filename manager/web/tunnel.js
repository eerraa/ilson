// Connects ChatGPT through an OpenAI Secure MCP Tunnel: no public address and no sign-in. Three cards: what the owner makes at
// OpenAI, the connection here, and the plugin in ChatGPT with the state of the tunnel. Whoever may use the tunnel uses the
// connection, so that is said, and agreed to, before it is made. The key goes to Ilson once and never comes back.
import { T } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, gate, spacer, consent, noteBox, field, icon, stepCard as step, topSheet } from './dom.js'
import { errorText } from './model.js'
import { connection, details, press } from './connection.js'
import { attempt, unsettled, closeButton, keptText, loadFailed } from './sheet-steps.js'
import { connectionChoices } from './choices.js'

const POLL = 2000
const TUNNELS = 'https://platform.openai.com/settings/organization/tunnels'
const KEYS = 'https://platform.openai.com/settings/organization/api-keys'
const idOk = value => /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(value)
const keyOk = value => /^sk-(?!admin-)[\w-]{16,500}$/.test(value)

const STATES = {
  online: () => ['ok', T('연결됨', 'Connected')],
  starting: () => ['muted', T('연결하는 중', 'Connecting')],
  off: () => ['muted', T('서버 꺼짐', 'Server off')],
  key: () => ['warn', T('키 거절됨', 'Key refused'), T('OpenAI가 이 키를 받지 않습니다. 지웠거나 터널 권한(Read, Use)이 없는 키입니다. 새 키를 넣으세요.',
    'OpenAI does not accept this key. It was deleted, or it lacks the Tunnels rights (Read, Use). Enter a new one.')],
  tunnel: () => ['warn', T('터널 없음', 'No such tunnel'), T('OpenAI에서 이 터널을 찾을 수 없습니다. 지웠거나 다른 조직의 터널입니다. 이 연결을 삭제하고 새 터널로 만드세요.',
    'OpenAI does not find this tunnel. It was deleted or belongs to another organization. Delete this connection and make one with a new tunnel.')],
  network: () => ['warn', T('OpenAI에 닿지 않음', 'OpenAI not reached'), T('OpenAI에 닿지 않습니다. 인터넷 연결을 확인하세요. 계속 다시 시도합니다.', 'OpenAI cannot be reached. Check the internet connection. Ilson keeps trying.')],
  service: () => ['warn', T('OpenAI 오류', 'OpenAI error'), T('OpenAI가 오류로 답했습니다. 계속 다시 시도합니다.', 'OpenAI answered with an error. Ilson keeps trying.')],
  stopped: () => ['warn', T('다시 시작하는 중', 'Restarting'), T('터널 프로그램이 멈춰 다시 시작합니다. 계속되면 백신이 막는지 확인하세요.', 'The tunnel program stopped and is started again. If this goes on, check whether your antivirus blocks it.')],
  secret: () => ['warn', T('키를 읽을 수 없음', 'Key unreadable'), T('저장한 키를 읽을 수 없습니다. 다른 PC나 다른 Windows 계정에서 저장한 키는 여기서 쓸 수 없습니다. 키를 다시 넣으세요.',
    'The stored key cannot be read. A key stored on another PC or by another Windows account does not work here. Enter it again.')],
}
// [tone, short name, what to do or undefined]
export const tunnelState = state => (STATES[state] ?? STATES.starting)()

const link = (href, text) => h('a', { class: 'btn small', href, target: '_blank', rel: 'noreferrer' }, icon('external', 16), text)
const secretInput = () => h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: '520', 'data-fk': 'tunnel-secret' })
const keyLabel = () => T('런타임 키', 'Runtime key')
const keyHint = () => T('이 PC에 암호화해 저장하고 다시 보여 주지 않습니다. 관리자 키(sk-admin-)는 받지 않습니다.', 'Stored encrypted on this PC and never shown again. Admin keys (sk-admin-) are not taken.')
const keySteps = () => h('p', { class: 'small' }, T('권한은 Restricted를 고르고, Tunnels의 Read와 Use만 켭니다.', 'Choose Restricted, and turn on only Read and Use of Tunnels.'))

// Resolves to { approved: <connection key> } after the connection was made, otherwise undefined.
// name: what the connection should be called, when another program asked for it. s: the window that leads here and goes on as this one.
export async function openTunnel(name, s = sheet()) {
  s.title(T('OpenAI 터널로 연결', 'Connect through an OpenAI tunnel'))
  const id = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'tunnel_…', 'data-fk': 'tunnel-id' }), secret = secretInput()
  const choices = connectionChoices(s)
  const agree = consent(T('위 내용을 확인했습니다. 로그인 확인 없이 이 터널을 쓰게 합니다.', 'I have read the above. This tunnel may be used without a sign-in.'), true)
  let done = null // { key, name, manual, state }
  let timer = 0, given = false
  const filled = () => idOk(id.value.trim()) && keyOk(secret.value.trim())
  for (const input of [id, secret, agree.input]) input.addEventListener('input', () => s.buttons())
  const next = (value = true) => { given = value; s.say(''); draw() }

  function openaiStep() {
    const title = T('OpenAI에서 터널 만들기', 'Make a tunnel at OpenAI')
    if (done) return step('done', title)
    if (given) return step('done', title, null, h('div', { class: 'connect-name' }, h('span', { class: 'mono' }, id.value.trim()),
      button(T('바꾸기', 'Change'), 'small quiet', () => next(false), { 'data-fk': 'tunnel-back' })))
    return step('now', title, null,
      h('p', null, T('터널을 만들고 ‘ChatGPT 워크스페이스’에 내 워크스페이스만 넣습니다. 만들어진 ID를 아래에 붙여 넣으세요.',
        'Create a tunnel and attach only your own workspace under “ChatGPT workspaces”. Paste its ID below.')),
      h('div', { class: 'actions' }, link(TUNNELS, T('터널 페이지', 'Tunnels page'))),
      field(T('터널 ID', 'Tunnel ID'), id),
      h('p', null, T('이 터널에 쓸 API 키를 새로 만듭니다.', 'Create a new API key for this tunnel.')), keySteps(),
      h('div', { class: 'actions' }, link(KEYS, T('API 키 페이지', 'API keys page'))),
      field(keyLabel(), secret, keyHint()))
  }
  function hereStep() {
    const title = T('이 PC에서 허용', 'Allow on this PC')
    if (done) return step('done', title, null, h('p', null, T(`‘${done.name}’ 연결을 만들었습니다.`, `Made the connection “${done.name}”.`)))
    if (!given) return step('later', title)
    const point = (name, text) => h('li', null, h('strong', null, name), text)
    return step('now', title, null, choices.el, h('ul', { class: 'bullets' },
      point(T('로그인 확인이 없습니다', 'There is no sign-in'), T(': ChatGPT에서 이 터널이나 플러그인을 쓸 수 있는 사람은 누구나 위 권한으로 이 PC에서 일합니다. 플러그인을 공유하지 말고, 터널에는 내 워크스페이스만 넣으세요.',
        ': everyone in ChatGPT who may use this tunnel or its plugin works on this PC with the access above. Do not share the plugin, and attach only your own workspace to the tunnel.')),
      point(T('OpenAI를 거칩니다', 'It passes through OpenAI'), T(': 주고받는 내용이 모두 OpenAI의 터널 서버를 지납니다.', ': everything sent and received goes through OpenAI\'s tunnel service.')),
      point(T('한도', 'Limits'), T(': 호출 하나에 120초와 10 MiB, 1분에 600번까지입니다. ChatGPT에서만 됩니다.', ': 120 seconds and 10 MiB for each call, 600 calls a minute. It works with ChatGPT only.'))),
    agree.label)
  }
  function chatStep() {
    const title = T('ChatGPT에서 연결', 'Connect in ChatGPT')
    if (!done) return step('later', title)
    const [tone, name, text] = tunnelState(done.state)
    return step('now', title, null,
      h('p', { class: 'connect-name' }, T('터널', 'Tunnel'), h('span', { class: 'badge ' + tone, 'data-fk': 'tunnel-state' }, name)),
      text ? noteBox(text, 'warn') : null,
      done.state === 'off' ? h('p', null, T('서버를 시작하면 터널이 열립니다.', 'The tunnel opens when the server starts.')) :
        h('p', null, T('ChatGPT의 플러그인 → 추가에서 사용자 지정 MCP 서버를 고릅니다. 연결은 ‘터널’에서 방금 만든 터널을, 인증은 ‘인증 없음’을 고르세요.',
          'In ChatGPT, choose Plugins → Add → custom MCP server. For the connection choose “Tunnel” and the tunnel you just made, for authentication “No authentication”.')),
      done.state === 'off' ? null : h('p', { class: 'small' }, T('터널이 목록에 없으면 워크스페이스를 넣었는지 확인하세요. OpenAI에서 바꾼 권한은 30분쯤 뒤에 적용될 수 있습니다.',
        'If the tunnel is not in the list, check that the workspace is attached. New rights at OpenAI can take about 30 minutes.')),
      done.manual ? h('p', { class: 'small' }, T('‘연결과 권한 → 고급’에서 작업자 권한을 부여하세요.', 'Grant agent access under “Connections and access → Advanced”.')) : null)
  }
  function draw() {
    if (!s.dialog.isConnected) return
    s.show(() => h('ol', { class: 'connect-steps' }, openaiStep(), hereStep(), chatStep()), actions, 'tunnel')
  }
  function actions() {
    const main = !given ? gate(button(T('다음', 'Next'), 'primary', () => next(), { 'data-fk': 'tunnel-next' }), filled() ? null : T('터널 ID와 런타임 키를 넣으세요.', 'Enter the tunnel ID and the runtime key.')) :
      !done ? gate(button(T('연결 만들기', 'Make the connection'), 'primary', make, { 'data-fk': 'tunnel-make' }), agree.input.checked ? null : T('안내를 확인하고 체크하세요.', 'Read the notes and tick the box.')) :
      done.state === 'off' ? button(T('서버 시작', 'Start server'), 'primary', up, { 'data-fk': 'tunnel-up' }) : null
    return main ? [closeButton(s), spacer(), main] : [spacer(), closeButton(s, 'primary')]
  }
  async function make() {
    const chosen = choices.read()
    if (s.busy || !chosen) return
    const r = await attempt(s, T('연결을 만드는 중…', 'Making the connection…'), async () => {
      const { connection: key } = await press({ action: 'tunnel', ...chosen, tunnel: id.value.trim() }, secret.value.trim())
      done = { key, name: chosen.label, manual: !chosen.preset, state: 'starting' }
      await look()
    })
    if (r.error) {
      if (!unsettled(s, r.error) && r.error.code === 'duplicate') choices.refocus()
      return
    }
    secret.value = ''
    s.result = { approved: done.key }
    s.onRefresh = null
    s.say('')
    draw()
    poll()
  }
  async function up() {
    const r = await attempt(s, T('서버를 시작하는 중…', 'Starting the server…'), async () => { await call('up'); await look() })
    if (!r.error) { s.say(''); draw() }
  }
  async function look(still = () => true) {
    try {
      const state = (await details(done.key)).tunnel?.state ?? 'starting'
      if (still()) done.state = state
    } catch { /* The next look tries again. */ }
  }
  function poll() {
    timer = setTimeout(async () => {
      if (!s.dialog.isConnected) return
      if (!s.busy && !document.hidden && topSheet() === s) {
        const before = done.state, still = s.still()
        await look(still)
        if (still() && done.state !== before) draw()
      }
      poll()
    }, POLL)
  }

  // What a new connection is to be called and may do. That is no answer to a press in doubt.
  async function load() {
    const r = await attempt(s, null, () => connection('inspect', { action: 'inspect', ...(name ? { name } : {}) }), true)
    if (r.error) return loadFailed(s, load)
    choices.propose(r.value)
    s.onRefresh = load
    draw()
    s.say(filled() ? keptText() : '')
    s.begin(id)
  }

  load()
  const result = await s.closed
  clearTimeout(timer)
  secret.value = ''
  return result
}

export async function openTunnelKey(key, label) {
  const s = sheet({ title: T(`${label} 터널 키 바꾸기`, `Change the tunnel key of ${label}`) }), secret = secretInput()
  secret.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); save() } })
  let baseline = null
  async function load(message, kind) {
    const r = await attempt(s, null, () => details(key))
    if (r.error) return loadFailed(s, () => load())
    baseline = r.value.baseline
    s.onRefresh = () => load()
    s.show([h('p', null, T('OpenAI에서 이 터널에 쓸 키를 새로 만들어 넣습니다. 이전 키는 이 PC에서 지워집니다. OpenAI에서도 지우세요.',
      'Create a new key for this tunnel at OpenAI and enter it. The key before is removed from this PC. Delete it at OpenAI too.')), keySteps(),
    h('div', { class: 'actions' }, link(KEYS, T('API 키 페이지', 'API keys page'))), field(keyLabel(), secret, keyHint())],
    [closeButton(s), spacer(), button(T('저장', 'Save'), 'primary', save, { 'data-fk': 'tunnel-save' })])
    s.say(message ?? (secret.value ? keptText() : ''), kind)
    s.begin(secret)
  }
  async function save() {
    if (s.busy) return
    if (!keyOk(secret.value.trim())) return s.say(T('sk-로 시작하는 런타임 키를 넣으세요.', 'Enter a runtime key that starts with sk-.'), 'error')
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), () => press({ action: 'tunnelKey', key, baseline }, secret.value.trim()))
    if (!r.error) return s.close(true)
    if (!unsettled(s, r.error)) load(errorText(r.error), 'error')
  }
  load()
  const result = await s.closed
  secret.value = ''
  return result
}
