// Public address, address move and MCP forwarding port sheets.
import { T } from './i18n.js'
import { issuerRecovery } from './api.js'
import { h, sheet, button, gate, spacer, consent, confirmBox, facts, noteBox, field } from './dom.js'
import { configFix, errorText } from './model.js'
import { connection } from './connection.js'
import { attempt, reviewedText, agreeText, reviewHead, consented, closeButton, backButton, loadFailed, unsettled, applied } from './sheet-steps.js'
import { funnelPanel, isFunnel } from './funnel.js'
import { openTunnel } from './tunnel.js'
import { openConnect } from './connect.js'

const serverText = info => !info.live ? T('서버 꺼짐', 'Server off') : info.paused ? T('요청 차단 중', 'Requests blocked') : T('서버 실행 중', 'Server running')

// ---------- public address ----------

function addressProblem(address) {
  let url = null
  try { url = new URL(address) } catch { /* reported below */ }
  return url && url.protocol === 'https:' && url.href === url.origin + '/' ? null :
    T('https://로 시작하는 도메인만 입력하세요. 경로와 /mcp는 제외합니다.', 'Enter a domain that starts with https:// only, without a path or /mcp.')
}

// The address is part of every client's sign-in. With connections, a new address moves them: they keep everything else and
// each one is connected again. Until the owner finishes, the address before and its sign-ins can come back.
export const moveOpenText = () => T('주소 옮기기를 아직 끝내지 않았습니다.', 'The move to the new address is still open.')
const nameList = names => names.length ? names.join(', ') : T('없음', 'none')
const mono = text => h('span', { class: 'mono' }, text)

// How the address comes about. Ilson sets up only the first; for the others it stores and checks the address.
const WAYS = {
  tailscale: () => [T('Tailscale Funnel (추천)', 'Tailscale Funnel (recommended)'), T('도메인 없이 주소를 받습니다. 여기서 차례대로 설정합니다.', 'Gives you an address without a domain. It is set up here, step by step.')],
  cloudflare: () => [T('Cloudflare Tunnel (고급)', 'Cloudflare Tunnel (advanced)'), T('Cloudflare에 등록한 도메인이 있어야 합니다. 터널은 Cloudflare에서 직접 만듭니다.', 'Needs a domain registered with Cloudflare. You create the tunnel at Cloudflare yourself.')],
  own: () => [T('내 HTTPS 주소', 'My own HTTPS address'), T('이미 이 PC로 전달되는 https:// 주소가 있을 때 고릅니다.', 'For an https:// address that already leads to this PC.')],
  openai: () => ['OpenAI Secure MCP Tunnel', T('공개 주소를 만들 수 없거나 원하지 않을 때 고릅니다. ChatGPT에서만 됩니다.', 'For when you cannot or do not want to publish an address. Works with ChatGPT only.')],
}

// Saving an address leads on to the window for a new connection. inConnect: that window is open already and goes on itself.
export async function openAddress(way = null, inConnect = false) {
  const s = sheet({ title: T('공개 주소 설정', 'Public address') })
  const input = h('input', { type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://pc.example.com', 'data-fk': 'address' })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); review(input.value) } })
  let panel = null, first = false, info = null

  async function edit(message, kind) {
    const r = await attempt(s, null, () => connection('inspect', { action: 'inspect' }))
    if (r.error) return loadFailed(s, () => edit())
    info = r.value
    form(message, kind)
  }
  function form(message, kind) {
    panel?.end()
    s.title(T('공개 주소 설정', 'Public address'))
    s.onRefresh = () => edit()
    const port = Number.isInteger(info.port) ? info.port : null
    const endpoint = typeof info.endpoint === 'string' ? info.endpoint : null
    const why = info.invalid ? T('설정 오류가 있습니다. ', 'The settings have an error. ') + configFix(info) :
      info.live ? T('주소는 서버를 종료한 뒤에만 바꿀 수 있습니다.', 'The address can be changed only after the server shuts down.') :
      Number.isFinite(info.until) ? T('신규 연결 받기를 중지한 뒤 바꿀 수 있습니다.', 'It can be changed after you stop accepting new connections.') : null
    const current = facts([
      [T('서버', 'Server'), serverText(info)],
      [T('공개 주소', 'Public address'), endpoint ? h('span', { class: 'mono' }, endpoint.replace(/\/mcp$/, '')) :
        info.pinned ? T('고정 주소와 다름', 'Does not match the fixed address') : T('설정 안 됨', 'Not set')],
      [T('로컬 전달 대상', 'Local forwarding target'), port ? h('span', { class: 'mono' }, 'http://127.0.0.1:' + port) : '—'],
    ])
    if (info.move && !info.invalid) return openMove(info, message, kind)
    // Nothing depends on an address before the first one, so that one is saved at once.
    first = !endpoint && !info.fixed
    way ??= !endpoint || isFunnel(endpoint) ? 'tailscale' : 'own'
    const ways = info.invalid ? null : h('fieldset', { class: 'field ways' }, h('legend', null, T('연결 방법', 'How to connect')),
      h('div', { class: 'chips' }, Object.keys(WAYS).map(id => h('label', { class: 'chip-option' },
        h('input', { type: 'radio', name: 'address-way', value: id, checked: way === id, 'data-fk': 'way:' + id, on: { change: () => { way = id; form() } } }), h('span', null, WAYS[id]()[0])))),
      h('p', { class: 'access-text' }, WAYS[way]()[1]))
    if (way === 'openai' && !info.invalid) {
      s.show([ways, h('p', null, T('이 PC가 OpenAI로 나가는 연결만 엽니다. 주소도 로그인도 없으므로, 터널을 쓸 수 있는 사람은 누구나 이 PC를 씁니다. 터널마다 연결 하나를 새로 만듭니다.',
        'This PC only opens a connection out to OpenAI. There is no address and no sign-in, so whoever may use the tunnel uses this PC. Each tunnel is a new connection of its own.')),
      endpoint ? h('p', { class: 'sub' }, T('지금 공개 주소와 연결은 그대로 둡니다.', 'Your public address and its connections stay as they are.')) : null],
      [closeButton(s), spacer(), button(T('터널로 연결…', 'Connect through a tunnel…'), 'primary', async () => { const made = await openTunnel(); if (made) s.close(made) }, { 'data-fk': 'way-tunnel' })])
      return s.say(message ?? '', kind)
    }
    if (way === 'tailscale' && !info.invalid) {
      panel ??= funnelPanel(s, review)
      return panel.show([ways, info.fixed && !info.configured ? noteBox(T(...issuerRecovery), 'warn') : null], info, message, kind)
    }
    if (why) {
      s.show([ways, current, noteBox(why, 'warn')], [spacer(), closeButton(s, 'primary')])
      return s.say(message ?? why, kind)
    }
    s.show([ways, current,
      info.fixed && info.configured ? noteBox(T('새 주소를 저장하면 지금 연결들도 그 주소로 옮깁니다. 무엇이 바뀌는지 먼저 보여 줍니다.',
        'Saving a new address also moves the connections you have. You see first what changes.'), 'info') : null,
      info.fixed && !info.configured ? noteBox(T(...issuerRecovery), 'warn') : null,
      field(T('공개 HTTPS 주소', 'Public HTTPS address'), input, T('https://로 시작하는 도메인만 입력하세요. 경로와 /mcp는 제외합니다.',
        'Enter a domain that starts with https:// only, without a path or /mcp.')),
      h('p', { class: 'sub' }, way === 'cloudflare' ? [T('터널의 서비스 주소로 ', 'Enter '), mono('http://127.0.0.1:' + port), T('을 넣고, 터널의 공개 이름을 위에 적으세요. ', ' as the service address of the tunnel, and the public name of the tunnel above. '),
        h('a', { href: 'https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/', target: '_blank', rel: 'noreferrer' }, T('Cloudflare 안내', 'Cloudflare’s guide'))] :
        [T('이 주소로 들어온 HTTPS 요청이 ', 'HTTPS requests for this address have to reach '), mono('http://127.0.0.1:' + port), T('로 전달되어야 합니다.', '.')])],
    [closeButton(s), spacer(), button(first ? T('주소 저장', 'Save address') : T('주소 저장 검토', 'Review address'), 'primary', () => review(input.value))])
    s.say(message ?? T('주소는 서버가 꺼져 있을 때만 바꿀 수 있습니다.', 'The address can be changed only while the server is off.'), kind)
    s.begin(input)
  }

  function openMove({ move, live, configured }, message, kind) {
    const waiting = move.waiting
    s.title(T('공개 주소 옮기기', 'Move to a new address'))
    s.show([
      noteBox(moveOpenText(), 'info'),
      facts([[T('이전 주소', 'Previous address'), mono(move.previous)], [T('새 주소', 'New address'), mono(move.next)],
        [T('아직 로그인 안 한 연결', 'Not signed in yet'), nameList(waiting)]]),
      configured ? null : noteBox(T('설정 파일의 주소가 새 주소와 다릅니다. 되돌린 뒤 다시 옮기세요.', 'The address in the settings file is not the new one. Undo the move, then start it again.'), 'warn'),
      waiting.length && configured ? h('p', { class: 'sub' }, T('‘연결과 권한’에서 연결을 고르고 ‘다시 연결…’을 누르세요. ChatGPT에는 새 주소로 커넥터를 새로 만듭니다.',
        'Under “Connections and access”, choose the connection and press “Reconnect…”. In ChatGPT, create a new connector with the new address.')) : null,
      h('ul', { class: 'bullets' },
        h('li', null, h('strong', null, T('되돌리기', 'Undo')), T(': 이전 주소와 그때의 로그인으로 돌아갑니다. 새 주소에서 한 로그인은 끝납니다.', ': back to the previous address and its sign-ins. Sign-ins made at the new address end.')),
        h('li', null, h('strong', null, T('끝내기', 'Finish')), T(': 이전 로그인을 지웁니다. 그 뒤에는 되돌릴 수 없습니다.', ': deletes the previous sign-ins. After that there is no undo.'))),
    ], [closeButton(s), spacer(),
      gate(button(T('되돌리기…', 'Undo…'), '', () => endMove('undo'), { 'data-fk': 'move-undo' }), live ? T('서버를 종료한 뒤에 되돌릴 수 있습니다.', 'It can be undone after the server shuts down.') : null),
      gate(button(T('끝내기…', 'Finish…'), waiting.length ? '' : 'primary', () => endMove('finish'), { 'data-fk': 'move-finish' }), configured ? null : T('먼저 되돌리세요.', 'Undo it first.'))])
    s.say(message ?? '', kind)
  }
  async function endMove(action) {
    if (s.busy) return
    const r = await attempt(s, null, () => connection('preview', { action }))
    if (r.error) return
    const { previous, next, waiting, revision } = r.value, undo = action === 'undo'
    s.say('')
    if (!await confirmBox(undo ? { title: T('이전 주소로 되돌리기', 'Undo the move'), verb: T('되돌리기', 'Undo'),
      body: [facts([[T('돌아갈 주소', 'Back to'), mono(previous)]]),
        T('이전 로그인을 다시 쓰고, 새 주소에서 한 로그인은 끝냅니다. 연결, 권한, 기록은 그대로입니다. 공개 주소의 HTTPS 전달이 살아 있어야 합니다.',
          'The previous sign-ins are used again and those made at the new address end. Connections, access and records stay. HTTPS forwarding for that address must still work.')] } :
      { title: T('주소 옮기기 끝내기', 'Finish the move'), verb: T('끝내기', 'Finish'), danger: waiting.length > 0,
        body: [facts([[T('쓰는 주소', 'Address in use'), mono(next)], [T('아직 로그인 안 한 연결', 'Not signed in yet'), nameList(waiting)]]),
          T('이전 주소의 로그인을 지우므로 되돌릴 수 없습니다. 아직 로그인 안 한 연결은 나중에도 다시 연결할 수 있습니다.',
            'Deletes the sign-ins of the previous address, so there is no undo. A connection that is not signed in yet can still be reconnected later.')] })) return
    const end = await attempt(s, T('저장하는 중…', 'Saving…'), async () => applied(await connection('apply', { action, revision })))
    if (end.error) return unsettled(s, end.error) || edit(errorText(end.error), 'error')
    s.result = true
    edit(undo ? T('✓ 이전 주소로 되돌렸습니다. 개요에서 서버를 시작하세요.', '✓ Back at the previous address. Start the server on the Overview.') :
      T('✓ 주소 옮기기를 끝냈습니다.', '✓ The move is finished.'), 'ok')
  }

  async function review(value) {
    if (s.busy) return
    const address = value.trim().replace(/\/$/, ''), forwarded = way === 'tailscale'
    const problem = addressProblem(address)
    if (problem) { s.say(problem, 'error'); input.focus(); return }
    const asked = { action: 'address', address, ...first && { before: null } }
    const r = await attempt(s, first ? T('저장하는 중…', 'Saving…') : T('검토 중…', 'Reviewing…'), () => connection('preview', asked))
    if (r.error) return r.error.code === 'stale' ? edit(errorText(r.error), 'error') : undefined
    const plan = r.value, moved = plan.connections, request = { ...asked, address: plan.address, revision: plan.revision }
    if (first && !moved) return apply(request)
    s.onRefresh = null
    s.title(moved ? T('공개 주소 옮기기 · 검토', 'Move to a new address · review') : T('공개 주소 설정 · 검토', 'Public address · review'))
    const agree = consent(agreeText())
    if (moved) {
      s.show([
        reviewHead(T('연결을 새 주소로 옮기기', 'Move the connections to the new address'), facts([
          [T('지금 주소', 'Address now'), mono(plan.previous)], [T('새 주소', 'New address'), mono(plan.address)],
          [T('옮길 연결', 'Connections'), nameList(moved)]])),
        h('ul', { class: 'bullets' },
          h('li', null, T('연결, 권한, 작업 폴더, 스킬·MCP 선택과 작업 기록은 그대로입니다.', 'Connections, access, work folders, skill and MCP choices and task records stay.')),
          h('li', null, T('지금 주소의 로그인은 멈춥니다. 연결마다 새 주소로 한 번 다시 연결해야 합니다.', 'Sign-ins at the present address stop. Each connection has to be reconnected once at the new one.')),
          h('li', null, T('끝내기 전까지는 되돌릴 수 있습니다. 지금 상태의 사본도 데이터 폴더의 backups에 남깁니다.', 'You can undo it until you finish. A copy of the present state is also kept under backups in the data folder.'))),
        forwarded ? null : noteBox(T('새 주소의 HTTPS 전달을 먼저 준비하고 주소의 철자를 확인하세요.', 'Set up HTTPS forwarding for the new address first, and check its spelling.'), 'warn'),
        agree.label,
      ], [backButton(() => form()), spacer(), consented(T('연결 옮기기', 'Move the connections'), 'primary', [agree],
        () => apply(request, moved))])
      return s.say(reviewedText())
    }
    s.show([
      reviewHead(T('공개 HTTPS 주소 저장', 'Save the public HTTPS address'), facts([
        [T('공개 주소', 'Public address'), h('span', { class: 'mono' }, plan.address)],
        [T('MCP 주소', 'MCP address'), h('span', { class: 'mono' }, plan.address + '/mcp')],
        [T('로컬 전달 대상', 'Local forwarding target'), h('span', { class: 'mono' }, 'http://127.0.0.1:' + plan.port)],
      ])),
      noteBox(forwarded ? T('나중에 주소를 바꾸면 연결마다 다시 로그인해야 합니다.', 'If the address changes later, every connection has to sign in again.') :
        T('철자를 확인하세요. 나중에 주소를 바꾸면 연결마다 다시 로그인해야 합니다. HTTPS 전달과 서버 시작은 별도입니다.',
        'Check the spelling: if the address changes later, every connection has to sign in again. HTTPS forwarding and starting the server are separate steps.'), 'warn'),
      agree.label,
    ], [backButton(() => form()), spacer(), consented(T('주소 저장', 'Save address'), 'primary', [agree],
      () => apply(request))])
    s.say(reviewedText())
  }

  async function apply(request, moved) {
    if (s.busy) return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), async () => applied(await connection('apply', request)))
    if (r.error) return unsettled(s, r.error) || edit(errorText(r.error), 'error')
    s.result = true
    s.onRefresh = null
    s.title(moved ? T('공개 주소 옮기기', 'Move to a new address') : T('공개 주소 설정', 'Public address'))
    const saved = h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('주소를 저장했습니다.', 'The address was saved.')), h('span', { class: 'sub' }, mono(request.address)))
    const forward = T('공개 주소에서 로컬 전달 대상으로 HTTPS 전달을 구성하세요.', 'Set up HTTPS forwarding from the public address to the local forwarding target.')
    if (!moved) {
      s.show([saved, way === 'tailscale' ? null : noteBox(forward, 'warn'),
        h('p', null, T('이어서 ChatGPT를 연결합니다. 서버를 켜고 ChatGPT에 넣을 주소를 복사한 뒤, 5분 동안 새 연결을 받습니다.',
          'Next, connect ChatGPT. This starts the server, copies the address for ChatGPT and accepts a new connection for five minutes.'))],
      [closeButton(s), spacer(), button(T('서버 시작하고 ChatGPT 연결', 'Start the server and connect ChatGPT'), 'primary', () => s.close({ connect: true }), { 'data-fk': 'address-connect' })])
      return s.say('')
    }
    s.show([saved,
      h('ol', { class: 'steps' },
        way === 'tailscale' ? null : h('li', null, forward),
        h('li', null, T('개요에서 서버를 시작하세요.', 'Start the server on the Overview.')),
        h('li', null, T(`‘연결과 권한’에서 ${moved.join(', ')}마다 ‘다시 연결…’을 누르세요.`, `Under “Connections and access”, press “Reconnect…” for each of ${moved.join(', ')}.`)),
        h('li', null, T('모두 되면 이 창을 다시 열어 ‘끝내기…’를 누르세요. 그 전까지는 되돌릴 수 있습니다.', 'When all of them work, open this window again and press “Finish…”. Until then you can undo it.')))],
    [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('주소를 저장했습니다. 개요에서 서버를 시작하세요.', 'The address was saved. Start the server on the Overview.'), 'ok')
  }

  edit()
  const result = await s.closed
  return result?.connect && !inConnect ? openConnect({ start: true }) : result
}

// ---------- MCP forwarding port ----------

// Only the local port the MCP server listens on changes. The public address, sign-ins, connections and every other
// setting stay, and Ilson never touches the tunnel or proxy: the owner moves the external forwarding themselves.
const SUGGESTED_PORT = 24026
export const RESERVED_PORT = 24025
const pagePort = () => {
  const value = Number(globalThis.location?.port)
  return Number.isInteger(value) && value > 0 ? value : null
}
const target = port => 'http://127.0.0.1:' + port

function portProblem(value, current) {
  if (!/^\d{1,5}$/.test(value)) return T('1024에서 65535 사이의 숫자를 입력하세요.', 'Enter a number from 1024 to 65535.')
  const port = Number(value)
  if (port < 1024 || port > 65535) return T('1024에서 65535 사이의 포트를 입력하세요.', 'Enter a port from 1024 to 65535.')
  if (port === RESERVED_PORT || port === pagePort()) return T(`${port}번은 이 관리 화면이 쓰는 포트입니다. 다른 포트를 입력하세요.`,
    `Port ${port} belongs to this manager page. Enter another port.`)
  if (port === current) return T('현재 포트와 같습니다. 새 포트를 입력하세요.', 'That is the current port. Enter a new port.')
  return null
}
export async function openPort() {
  const s = sheet({ title: T('MCP 전달 포트', 'MCP forwarding port') })
  const input = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', maxlength: '5',
    placeholder: String(SUGGESTED_PORT), class: 'mono', 'data-fk': 'port' })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); review() } })
  let current = null, endpoint = null
  const funnel = () => endpoint && isFunnel(endpoint)

  async function edit(message, kind) {
    s.title(T('MCP 전달 포트', 'MCP forwarding port'))
    const r = await attempt(s, null, () => connection('inspect', { action: 'inspect' }))
    if (r.error) return loadFailed(s, () => edit())
    s.onRefresh = () => edit()
    const info = r.value
    current = Number.isInteger(info.port) ? info.port : null
    endpoint = typeof info.endpoint === 'string' ? info.endpoint.replace(/\/mcp$/, '') : null
    const why = info.invalid || current === null ? T('설정 오류가 있습니다. ', 'The settings have an error. ') + configFix(info) :
      info.live ? T('포트는 서버를 종료한 뒤에만 바꿀 수 있습니다.', 'The port can be changed only after the server shuts down.') :
      Number.isFinite(info.until) ? T('신규 연결 받기를 중지한 뒤 바꿀 수 있습니다.', 'It can be changed after you stop accepting new connections.') : null
    const now = facts([
      [T('서버', 'Server'), serverText(info)],
      [T('로컬 전달 대상', 'Local forwarding target'), current ? h('span', { class: 'mono' }, target(current)) : '—'],
      [T('공개 주소 (유지)', 'Public address (kept)'), endpoint ? h('span', { class: 'mono' }, endpoint) : T('설정 안 됨', 'Not set')],
    ])
    if (why) {
      s.show([now, noteBox(why, 'warn')], [spacer(), closeButton(s, 'primary')])
      return s.say(message ?? why, kind)
    }
    const suggest = current === SUGGESTED_PORT ? null : button(T(`${SUGGESTED_PORT} 사용`, `Use ${SUGGESTED_PORT}`), 'small', () => {
      input.value = String(SUGGESTED_PORT)
      input.focus()
    }, { 'data-fk': 'port-suggest' })
    s.show([now,
      field(T('새 로컬 포트 (1024~65535)', 'New local port (1024 to 65535)'), h('div', { class: 'row' }, input, suggest),
        T(`MCP 서버가 이 PC에서 듣는 포트만 바뀝니다. ${RESERVED_PORT}번과 이 관리 화면 포트는 쓸 수 없습니다.`,
          `Only the port the MCP server listens on here changes. Port ${RESERVED_PORT} and this manager page's port cannot be used.`)),
      noteBox(funnel() ? T('Tailscale Funnel은 바꾼 뒤에도 이전 포트로 이어집니다. 저장한 다음 화면에서 새 포트로 이을 수 있습니다.',
        'Tailscale Funnel still leads to the previous port after the change. The screen after saving offers to use the new one.') :
        T('일손은 터널이나 프록시를 바꾸지 않습니다. 바꾼 뒤 외부 전달 대상을 새 포트로 직접 옮기세요.',
        'Ilson does not change your tunnel or proxy. After the change, move the external forwarding to the new port yourself.'), 'info')],
    [closeButton(s), spacer(), button(T('포트 변경 검토', 'Review port'), 'primary', review)])
    s.say(message ?? T('공개 주소와 연결, 로그인은 그대로 유지됩니다.', 'The public address, connections and sign-ins are kept.'), kind)
    s.begin(input)
  }

  async function review() {
    if (s.busy) return
    const value = input.value.trim()
    const problem = portProblem(value, current)
    if (problem) { s.say(problem, 'error'); input.focus(); return }
    const port = Number(value)
    const r = await attempt(s, T('검토 중…', 'Reviewing…'), () => connection('preview', { action: 'port', port }, 'port'))
    if (r.error) return ['running', 'stale', 'config', 'locked', 'unchanged'].includes(r.error.code) ? edit(errorText(r.error), 'error') : undefined
    const plan = r.value
    if (plan.port !== port || !Number.isInteger(plan.previous)) return s.say(T('검토 결과 형식을 확인할 수 없습니다. 새로고침 후 다시 검토하세요.',
      'The review is not recognized. Refresh and review again.'), 'error')
    const address = typeof plan.address === 'string' ? plan.address : null
    const agree = consent(agreeText())
    const forward = consent(funnel() ? T('저장한 뒤 Tailscale Funnel도 새 포트로 잇겠습니다.', 'After saving I will point Tailscale Funnel to the new port too.') :
      T(`서버를 시작하기 전에 외부 전달 대상을 ${target(port)}로 직접 바꾸겠습니다.`,
      `I will point the external forwarding to ${target(port)} myself before starting the server.`))
    s.onRefresh = null
    s.title(T('MCP 전달 포트 · 검토', 'MCP forwarding port · review'))
    s.show([
      reviewHead(T('MCP 서버 로컬 포트 변경', 'Change the MCP server\'s local port'), facts([
        [T('현재', 'Now'), h('span', { class: 'mono' }, target(plan.previous))],
        [T('변경', 'New'), h('span', { class: 'mono' }, target(port))],
        [T('공개 주소', 'Public address'), address ? h('span', null, h('span', { class: 'mono' }, address), T('  ·  바뀌지 않음', '  ·  unchanged')) :
          T('설정 안 됨 · 바뀌지 않음', 'Not set · unchanged')],
      ])),
      noteBox(T(`config.json의 port 값만 바꿉니다. 공개 주소${plan.pinned ? '(고정됨)' : ''}, 연결, 로그인과 다른 설정은 그대로입니다. 외부 전달을 ${target(port)}로 옮기기 전에는 공개 주소로 서버에 닿지 않습니다.`,
        `Only the port value in config.json changes. The public address${plan.pinned ? ' (fixed)' : ''}, connections, sign-ins and other settings stay. The public address does not reach the server until the external forwarding leads to ${target(port)}.`), 'warn'),
      agree.label, forward.label,
    ], [backButton(() => edit()), spacer(), consented(T('포트 변경', 'Change port'), 'primary', [agree, forward],
      () => apply({ action: 'port', port, revision: plan.revision }))])
    s.say(reviewedText())
  }

  async function apply(request) {
    if (s.busy) return
    const r = await attempt(s, T('저장하는 중…', 'Saving…'), async () => applied(await connection('apply', request, 'port')))
    if (r.error) return unsettled(s, r.error) || edit(errorText(r.error), 'error')
    s.result = true
    s.onRefresh = null
    s.title(T('MCP 전달 포트', 'MCP forwarding port'))
    s.show([h('div', { class: 'review-head' }, h('strong', null, '✓ ' + T('포트를 저장했습니다.', 'The port was saved.')),
      h('span', { class: 'sub' }, T('새 로컬 전달 대상 ', 'New local forwarding target '), h('span', { class: 'mono' }, target(request.port)))),
    h('ol', { class: 'steps' },
      h('li', null, funnel() ? T('‘Funnel 잇기…’를 눌러 새 포트로 잇습니다.', 'Press “Point Funnel here…” to use the new port.') :
        T(`터널이나 프록시의 전달 대상을 ${target(request.port)}로 바꾸세요.`, `Change the tunnel or proxy to forward to ${target(request.port)}.`)),
      h('li', null, T('개요에서 서버를 시작하세요.', 'Start the server on the Overview.')),
      h('li', null, T('클라이언트의 MCP 주소와 연결은 그대로 씁니다.', 'Clients keep the same MCP address and connections.')))],
    funnel() ? [closeButton(s), spacer(), button(T('Funnel 잇기…', 'Point Funnel here…'), 'primary', () => { s.close(true); openAddress() }, { 'data-fk': 'port-funnel' })] :
      [spacer(), closeButton(s, 'primary')])
    s.say('✓ ' + T('포트를 저장했습니다. 외부 전달을 옮긴 뒤 서버를 시작하세요.', 'The port was saved. Move the external forwarding, then start the server.'), 'ok')
  }

  edit()
  return s.closed
}
