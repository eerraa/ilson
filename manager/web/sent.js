// What one connection's client is told: the exact text Ilson sends when it connects and next to its tools. Read only.
import { T, num } from './i18n.js'
import { call } from './api.js'
import { h, sheet, button, spacer, noteBox } from './dom.js'
import { OperatorError } from './model.js'
import { attempt, closeButton, loadFailed } from './sheet-steps.js'
import { harnessWhere } from './sync.js'

async function read(key) {
  const v = await call('connection', 'inspect', { action: 'sent', key })
  if (v?.status !== 'ok' || typeof v.instructions !== 'string' || typeof v.tool !== 'string' || typeof v.harness !== 'boolean' || typeof v.policy !== 'boolean')
    throw new OperatorError(v?.status === 'inactive' ? T('활성 연결이 아닙니다. 닫고 새로고침하세요.', 'The connection is not active. Close this and refresh.') :
      T('보내는 내용을 읽지 못했습니다.', 'What is sent could not be read.'), v?.status ?? 'protocol')
  return v
}

export function openSent(key) {
  const s = sheet({ title: T('클라이언트가 받는 내용', 'What the client receives'), wide: true })
  s.target(key)
  const block = (id, title, about, text, empty) => h('section', { class: 'sheet-section', 'aria-labelledby': id },
    h('div', { class: 'toolbar' }, h('h3', { id, class: 'grow' }, title), text ? h('span', { class: 'small' }, T(`${num(text.length)}자`, `${num(text.length)} characters`)) : null),
    h('p', { class: 'hint' }, about),
    text ? h('pre', { class: 'code guide-text', tabindex: '0', 'aria-labelledby': id }, text) : h('p', { class: 'muted' }, empty))
  async function load() {
    const r = await attempt(s, null, () => read(key))
    if (r.error) return loadFailed(s, load)
    const v = r.value
    s.onRefresh = load
    s.show([
      noteBox(v.harness ? T('이 연결은 하네스를 씁니다.', 'This connection uses the harness.') :
        T('이 연결은 ‘도구만’을 씁니다. 안내문과 프로젝트 지침은 보내지 않습니다. ', 'This connection uses “Tools only”. The guide and project instructions are not sent. ') + harnessWhere(), 'info'),
      block('sent-connect', T('1. 연결할 때', '1. On connecting'), T('안전 안내와 안내문이 들어갑니다.', 'The safety note and the guide.'),
        v.instructions, T('보내는 글이 없습니다.', 'No text is sent.')),
      block('sent-tool', T('2. pc_code 도구 설명의 끝', '2. At the end of the pc_code description'), T('안내문이 들어갑니다. 켜 둔 MCP 서버·스킬 이름은 묻지 않는 전체 액세스 연결에만 넣습니다. 클라이언트가 도구 목록을 읽을 때 받습니다.',
        'The guide. Names of MCP servers and skills that are on are added only for full-access connections that do not ask. The client gets it when it reads the tool list.'),
        v.tool, T('덧붙이는 글이 없습니다.', 'Nothing is added.')),
      v.policy ? null : noteBox(T('에이전트 정책이 꺼져 있어 켜 둔 스킬과 MCP 서버를 받지 않습니다. AGENTS.md도 보내지 않으므로 에이전트가 직접 찾아 읽어야 합니다.',
        'The agent policy is off, so skills and MCP servers that are on are not given to it. AGENTS.md files are not sent either: the agent has to find and read them.'), 'warn'),
      h('p', { class: 'hint' }, T('도구마다 붙는 기본 설명과 권한 안내는 뺐습니다. 클라이언트가 도구 목록을 읽은 뒤 2번이 바뀌면, 다음 작업의 첫 결과와 함께 바뀐 내용을 보냅니다.',
        'The standard description and access rules of each tool are left out. If part 2 changes after a client has read its tool list, the new text goes along with the first result of its next task.'),
      v.policy && v.harness ? T(' AGENTS.md는 그 폴더에서 일할 때 결과와 함께 보냅니다.', ' AGENTS.md files come with the results when work happens in their folder.') : null),
    ], [button(T('다시 읽기', 'Read again'), 'quiet', load, { 'data-fk': 'sent-reload' }), spacer(), closeButton(s, 'primary')])
    s.say('')
  }
  load()
  return s.closed
}
