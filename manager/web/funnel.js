// Tailscale Funnel in the address window: three cards, of which one is current, and in it the one thing that is missing.
// Reading never changes Tailscale. Ilson publishes or withdraws only its own entry, each on a press of the owner;
// installing, signing in and the approval in the browser stay with them. The rules are in src/tailscale.ts.
import { T, num } from './i18n.js'
import { call } from './api.js'
import { h, button, gate, spacer, consent, confirmBox, copyButton, icon, noteBox, stepCard, topSheet } from './dom.js'
import { OperatorError, errorText } from './model.js'
import { againButton, attempt, closeButton, unread, unsettled } from './sheet-steps.js'

const POLL = 4000
export const readFunnel = () => call('tailscale', 'inspect')
export const isFunnel = address => typeof address === 'string' && new URL(address).hostname.endsWith('.ts.net')
const link = (href, text, kind = '') => h('a', { class: ('btn ' + kind).trim(), href, target: '_blank', rel: 'noreferrer' }, icon('external', 16), text)

// What is wrong with a saved Funnel address, in one sentence, or null.
export function funnelTrouble(t, address) {
  if (!t || !isFunnel(address) || t.step === 'starting') return null
  if (t.address && t.address !== new URL(address).origin) return T('이 PC의 Tailscale 이름이 바뀌어 저장한 주소로는 닿지 않습니다. 새 주소로 공개한 뒤 저장하세요.',
    'This PC has another name in Tailscale now, so the saved address no longer leads here. Publish the new address and save it.')
  if (t.step === 'renew') return T('공개 주소가 아직 이전 포트로 이어집니다.', 'The public address still leads to the previous port.')
  if (t.step !== 'public') return T('저장한 주소가 지금은 인터넷에 공개되어 있지 않습니다.', 'The saved address is not public right now.')
  const days = t.expires ? Math.ceil((t.expires - Date.now()) / 86_400_000) : Infinity
  return days <= 14 ? T(`Tailscale 로그인이 ${num(days)}일 안에 끝납니다. 그 전에 Tailscale에서 다시 로그인하세요.`,
    `The Tailscale sign-in ends within ${num(days)} days. Sign in to Tailscale again before that.`) : null
}

// The one thing only the user can do: what to say, and where to do it.
const MISSING = {
  install: () => [T('Tailscale을 설치하고 로그인하세요. 도메인 없이 https:// 주소를 받을 수 있는 프로그램입니다.',
    'Install Tailscale and sign in. It is a program that gives you an https:// address without a domain.'),
  link('https://tailscale.com/download/windows', T('Tailscale 내려받기', 'Download Tailscale'), 'primary')],
  update: () => [T('설치된 Tailscale이 너무 오래되었습니다. 새 버전을 설치하세요.', 'The installed Tailscale is too old. Install the current version.'),
    link('https://tailscale.com/download/windows', T('Tailscale 내려받기', 'Download Tailscale'), 'primary')],
  service: () => [T('Tailscale이 응답하지 않습니다. 시작 메뉴에서 Tailscale을 여세요.', 'Tailscale does not answer. Open Tailscale from the Start menu.')],
  signin: () => [T('시작 메뉴에서 Tailscale을 열고 로그인하세요. 계정이 없으면 그때 만들 수 있습니다.',
    'Open Tailscale from the Start menu and sign in. You can create an account there.')],
  machine: () => [T('이 PC를 Tailscale 관리 화면에서 승인해야 합니다.', 'This PC has to be approved in the Tailscale admin console.'),
    link('https://login.tailscale.com/admin/machines', T('관리 화면 열기', 'Open the admin console'), 'primary')],
  off: () => [T('Tailscale 연결이 꺼져 있습니다. 시계 옆의 Tailscale 아이콘을 눌러 연결을 켜세요.',
    'Tailscale is disconnected. Click its icon next to the clock and connect.')],
  starting: () => [T('Tailscale이 연결하는 중입니다…', 'Tailscale is connecting…')],
  dns: () => [T('Tailscale 관리 화면의 DNS에서 MagicDNS를 켜세요. 이 PC의 이름이 주소가 됩니다.',
    'Turn on MagicDNS under DNS in the Tailscale admin console. The name of this PC becomes the address.'),
  link('https://login.tailscale.com/admin/dns', T('관리 화면 열기', 'Open the admin console'), 'primary')],
  rule: () => [T('이 Tailscale 네트워크의 규칙이 Funnel에 443번 포트를 허용하지 않습니다. 관리자가 규칙의 Funnel 포트에 443을 넣어야 합니다.',
    'The rules of this Tailscale network do not let Funnel use port 443. An administrator has to add 443 to the Funnel ports in the rules.'),
  link('https://login.tailscale.com/admin/acls', T('규칙 열기', 'Open the rules'), 'primary')],
  unreadable: () => [T('이 Tailscale의 상태를 읽을 수 없어 아무것도 바꾸지 않습니다. Tailscale과 일손을 최신 버전으로 올리거나 위에서 다른 방법을 고르세요.',
    'The state of this Tailscale cannot be read, so nothing is changed. Update Tailscale and Ilson, or choose another way above.')],
}
const missing = t => Object.hasOwn(MISSING, t.step)

const RESULT = {
  changed: () => T('그사이 Tailscale 설정이 바뀌었습니다. 지금 상태를 보고 다시 하세요.', 'The Tailscale settings changed in the meantime. Look at the present state and try again.'),
  occupied: () => T('일손이 아닌 다른 프로그램이 전달 포트를 쓰고 있어 공개하지 않았습니다. 공개하면 그 프로그램이 인터넷에 드러납니다.',
    'Not published: another program is using the forwarding port, and that program would become public.'),
  denied: () => T('Windows가 이 계정으로는 Tailscale 설정을 바꾸지 못하게 합니다. Tailscale에 로그인한 Windows 계정으로 하거나 관리자에게 맡기세요.',
    'Windows does not let this account change Tailscale. Use the Windows account that is signed in to Tailscale, or ask an administrator.'),
  failed: () => T('Tailscale이 끝내지 못했습니다. 잠시 뒤 다시 하세요.', 'Tailscale did not finish. Try again in a moment.'),
  mixed: () => T('같은 순간에 다른 프로그램이 443번 포트를 썼습니다. 그 페이지도 지금 인터넷에 공개되었을 수 있으니 그 프로그램의 설정을 확인하세요.',
    'Another program took port 443 at the same moment. Its page may be public now too, so check that program\'s settings.'),
}

// review: goes on with an address.
export function funnelPanel(s, review) {
  let head = null, info = null, saved = null, t = null, failed = false, approve = null, timer = 0, over = false
  const agree = consent(T('위 내용을 확인했고 일손을 인터넷에 공개합니다.', 'I have read the above and make Ilson public on the internet.'))
  agree.input.addEventListener('change', draw)
  const mono = text => h('span', { class: 'mono' }, text)

  function readyCard() {
    const title = T('Tailscale 준비', 'Get Tailscale ready')
    if (failed) return stepCard('now', title, null, unread())
    if (!t) return stepCard('now', title, null, h('p', null, T('Tailscale을 확인하는 중…', 'Checking Tailscale…')))
    if (missing(t)) {
      const [text, action] = MISSING[t.step]()
      return stepCard('now', title, null, h('p', null, text), action ? h('div', { class: 'actions' }, action) : null,
        h('p', { class: 'small' }, T('끝나면 이 창이 저절로 넘어갑니다.', 'This window goes on by itself when that is done.')))
    }
    const item = (ok, text) => h('li', { class: ok ? 'ok' : null }, ok ? icon('check', 16) : null, h('span', null, text))
    return stepCard('done', title, null, h('details', { class: 'more' }, h('summary', { 'data-fk': 'funnel-checked' }, T('확인한 내용', 'What was checked')),
      h('ul', { class: 'connect-tasks' },
        item(true, T(`Tailscale ${t.version} 설치됨`, `Tailscale ${t.version} is installed`)),
        item(true, T('로그인되어 연결됨', 'Signed in and connected')),
        item(true, T('이름으로 찾기 (MagicDNS) 켜짐', 'Names (MagicDNS) are on')),
        item(t.approved, t.approved ? T('HTTPS와 Funnel 승인됨', 'HTTPS and Funnel are approved') : T('HTTPS와 Funnel은 공개할 때 브라우저에서 한 번 승인', 'HTTPS and Funnel: approved once in the browser when you publish')),
        item(t.step !== 'taken', t.step === 'taken' ? T('443번 포트를 다른 프로그램이 씀', 'Port 443 belongs to another program') :
          t.own ? T('443번 포트를 일손이 씀', 'Port 443 is used by Ilson') : T('443번 포트가 비어 있음', 'Port 443 is free')),
        item(info.live, info.live ? T('일손 서버 실행 중', 'Ilson\'s server is running') : T('일손 서버는 주소를 저장한 뒤 시작', 'Ilson\'s server starts after the address is saved')))))
  }

  function publicCard() {
    const title = T('인터넷에 공개', 'Make it public')
    if (!t || missing(t)) return stepCard('later', title)
    if (t.step === 'taken') return stepCard('now', title, null,
      noteBox(t.open ? T('다른 프로그램이 443번 포트를 이미 인터넷에 공개하고 있어 일손은 멈춥니다.', 'Another program has already made port 443 public, so Ilson stops here.') :
        T('다른 프로그램이 내 기기끼리 쓰는 페이지를 443번 포트에 두었습니다. 여기에 공개하면 그 페이지까지 인터넷에 드러나므로 일손은 멈춥니다.',
          'Another program keeps a page for your own devices on port 443. Publishing here would put that page on the internet too, so Ilson stops.'), 'warn'),
      t.by?.length ? h('p', null, T('이어진 곳 ', 'It leads to '), t.by.map((to, i) => [i ? ', ' : null, mono(to)])) : null,
      h('p', null, t.open ? T('그 프로그램이 443번을 꼭 써야 하면 위에서 다른 방법을 고르세요. 아니면 그 프로그램을 8443번 포트로 옮기세요.',
        'If that program needs port 443, choose another way above. Otherwise move it to port 8443.') :
        T('그 페이지는 어느 포트에서나 됩니다. 그 프로그램의 설정에서 8443번으로 옮기면 여기서 이어집니다. T3 Code는 ', 'That page works on any port. Move it to 8443 in that program\'s settings, and this goes on. In T3 Code it is '),
      t.open ? null : [mono('--tailscale-serve-port 8443'), T('입니다.', '.')]))
    const point = (name, text) => h('li', null, h('strong', null, name), text)
    if (approve) return stepCard('now', title, null, noteBox(T('Tailscale이 HTTPS와 Funnel을 켜도 되는지 묻습니다. 브라우저에서 승인한 뒤 ‘인터넷에 공개’를 다시 누르세요.',
        'Tailscale asks whether HTTPS and Funnel may be turned on. Approve it in the browser, then press “Make public” again.'), 'info'),
      h('div', { class: 'actions' }, link(approve, T('브라우저에서 승인', 'Approve in the browser'), 'primary')))
    if (t.step === 'publish') return stepCard('now', title, null,
      h('div', { class: 'copyline' }, mono(t.address)),
      h('ul', { class: 'bullets' },
        point(T('공개되는 것', 'What becomes public'), T(': 일손의 로그인 화면과 연결 주소. 인터넷의 누구나 열 수 있지만, 이 PC에서 허용한 연결만 안으로 들어옵니다. 이 관리 화면은 공개되지 않습니다.',
          ': Ilson\'s sign-in page and connection address. Anyone on the internet can open them, but only connections allowed on this PC get in. This manager stays private.')),
        point(T('이름', 'The name'), T(': 위 주소에 든 PC 이름이 누구나 보는 인증서 기록에 영원히 남습니다. 싫으면 Tailscale에서 이름을 먼저 바꾸세요.',
          ': the PC name in the address above stays in public certificate records for ever. If you mind, rename the PC in Tailscale first.')),
        point(T('계속 공개', 'It stays public'), T(': 일손을 끄거나 PC를 다시 켜도 유지됩니다. 일손이 꺼진 동안 다른 프로그램이 같은 포트를 쓰면 그것이 공개됩니다.',
          ': also when Ilson is shut down or the PC restarts. If another program takes the same port while Ilson is off, that program is public.')),
        point(T('조건', 'Terms'), [T(': Funnel은 베타이고 전송량 제한이 있습니다. 무료 요금제는 비상업용입니다. ', ': Funnel is in beta and its bandwidth is limited. The free plan is for non-commercial use. '),
          h('a', { href: 'https://tailscale.com/pricing', target: '_blank', rel: 'noreferrer' }, T('요금제', 'Plans')), ' · ',
          h('a', { href: 'https://tailscale.com/terms', target: '_blank', rel: 'noreferrer' }, T('약관', 'Terms'))])),
      agree.label)
    const renew = t.step === 'renew'
    return stepCard(renew ? 'now' : 'done', title, null,
      renew ? noteBox(T(`전달 포트를 바꿨지만 공개 주소는 아직 이전 포트로 이어집니다. ${t.target}로 바꾸세요.`,
        `The forwarding port was changed, but the public address still leads to the previous one. Point it to ${t.target}.`), 'warn') :
        h('p', null, T('인터넷에서 이 PC의 일손으로 이어집니다. 처음에는 새 주소가 퍼지는 데 10분쯤 걸릴 수 있습니다.',
          'The internet leads to Ilson on this PC. A new address can take about 10 minutes to spread.')),
      h('div', { class: 'actions' }, button(T('공개 그만두기…', 'Stop being public…'), 'small', stop, { 'data-fk': 'funnel-stop' })))
  }

  function saveCard() {
    const title = T('일손에 주소 저장', 'Save the address in Ilson')
    if (saved && saved === t?.address) return stepCard('done', title, null,
      h('p', null, T('ChatGPT에 넣을 주소', 'The address for ChatGPT')), h('div', { class: 'copyline' }, mono(info.endpoint), copyButton(info.endpoint)))
    if (t?.step !== 'public') return stepCard('later', title)
    return stepCard('now', title, null, h('div', { class: 'copyline' }, mono(t.address)),
      h('p', null, info.fixed ? T('저장하면 지금 연결들도 이 주소로 옮깁니다. 무엇이 바뀌는지 먼저 보여 줍니다.', 'Saving it also moves the connections you have. You see first what changes.') :
        T('이 주소로 ChatGPT를 연결합니다.', 'ChatGPT connects through this address.')),
      blocked() ? noteBox(blocked(), 'warn') : null)
  }
  const blocked = () => info.live ? T('주소는 서버를 종료한 뒤에 저장할 수 있습니다. 개요에서 서버를 종료하고 다시 여세요.', 'The address can be saved after the server shuts down. Shut it down on the Overview, then open this again.') :
    Number.isFinite(info.until) ? T('신규 연결 받기를 중지한 뒤 저장할 수 있습니다.', 'It can be saved after you stop accepting new connections.') : null

  // The button carries the address it shows: what Tailscale says by the time of the press may be another one.
  function main() {
    if (failed) return againButton(() => read())
    const { step, address, target } = t ?? {}
    if (step === 'publish') return gate(button(T('인터넷에 공개', 'Make public'), approve ? '' : 'primary', () => publish(address, target), { 'data-fk': 'funnel-publish' }),
      agree.input.checked ? null : T('공개되는 내용을 확인하고 체크하세요.', 'Read what becomes public and tick the box.'))
    if (step === 'renew') return button(T('새 포트로 잇기', 'Use the new port'), 'primary', () => publish(address, target), { 'data-fk': 'funnel-publish' })
    if (step === 'public' && saved !== address) return gate(button(saved || info.fixed ? T('주소 저장 검토', 'Review address') : T('주소 저장', 'Save address'), 'primary', () => { end(); review(address) }, { 'data-fk': 'funnel-save' }), blocked())
    return null
  }
  function draw() {
    if (!s.dialog.isConnected) return
    const trouble = saved && t && !missing(t) && t.step !== 'renew' ? funnelTrouble(t, saved) : null
    s.show(() => [head, trouble ? noteBox(trouble, 'warn') : null, h('ol', { class: 'connect-steps' }, readyCard(), publicCard(), saveCard())],
      () => [closeButton(s, t?.step === 'public' && saved === t.address ? 'primary' : 'quiet'), spacer(), main()], 'funnel')
  }

  const end = () => { over = true; clearTimeout(timer) }
  // While something is left to do outside this window, look again by itself.
  function again() {
    clearTimeout(timer)
    timer = setTimeout(async () => {
      const still = s.still(), value = !s.busy && !document.hidden && topSheet() === s ? await readFunnel().catch(() => null) : null
      if (over || !s.dialog.isConnected) return
      if (value && still() && JSON.stringify(value) !== JSON.stringify(t)) take(value)
      wait()
    }, POLL)
  }
  const wait = () => { if (t && (missing(t) || t.step === 'taken' || approve)) again() }
  function take(value) {
    if (value.address !== t?.address) agree.input.checked = false
    t = value
    if (approve && (t.approved || t.step !== 'publish')) {
      approve = null
      if (t.step === 'publish') s.say(T('승인됐습니다. 이제 공개할 수 있습니다.', 'Approved. You can publish now.'), 'ok')
    }
    draw()
  }
  async function read(message, kind) {
    const r = await attempt(s, T('Tailscale을 확인하는 중…', 'Checking Tailscale…'), readFunnel)
    // As in every window: what is on show stays, and attempt() has said why.
    failed = !!r.error && !t
    if (r.error) draw()
    else {
      s.say(message, kind)
      take(r.value)
    }
    wait()
  }
  async function change(step, text, input, done) {
    if (s.busy) return
    const r = await attempt(s, text, async () => {
      const value = await call('tailscale', step, input)
      if (value.status === 'changed') throw new OperatorError(RESULT.changed(), 'changed')
      return value
    })
    if (r.error) return unsettled(s, r.error) || read(errorText(r.error), 'error')
    const { status, state, link: url } = r.value
    s.result = true
    approve = url ?? null
    s.say(status === 'ok' ? done : RESULT[status]?.() ?? '', status === 'ok' ? 'ok' : status === 'approval' ? '' : 'error')
    take(state)
    wait()
  }
  const publish = (address, target) => change('publish', T('공개하는 중… 30초쯤 걸릴 수 있습니다.', 'Publishing… This can take about 30 seconds.'), { address, target }, T('✓ 공개했습니다.', '✓ It is public now.'))
  async function stop() {
    if (s.busy || !await confirmBox({ title: T('공개 그만두기', 'Stop being public'), verb: T('공개 그만두기', 'Stop being public'), danger: true,
      body: T('인터넷에서 이 PC의 일손으로 들어오는 길을 닫습니다. 다시 공개할 때까지 ChatGPT가 일손을 쓸 수 없습니다.\n연결, 권한, 기록과 저장한 주소는 그대로입니다. Tailscale의 다른 설정도 건드리지 않습니다.',
        'Closes the way from the internet to Ilson on this PC. ChatGPT cannot use Ilson until you publish again.\nConnections, access, records and the saved address stay. Nothing else in Tailscale is touched.') })) return
    change('stop', T('공개를 그만두는 중…', 'Withdrawing…'), {}, T('✓ 더 이상 인터넷에 공개되지 않습니다.', '✓ No longer public on the internet.'))
  }

  // The window read the state of the connections, for the first time or again. above: what stands above the cards. What is on show stays
  // until Tailscale has answered too, and then the message is told.
  function show(above, state, message, kind) {
    head = above
    info = state
    saved = typeof info.endpoint === 'string' ? info.endpoint.replace(/\/mcp$/, '') : null
    over = false
    draw()
    return read(message, kind)
  }
  return { show, end }
}
