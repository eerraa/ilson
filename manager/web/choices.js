// What the owner sets for a new connection: its name, a memo and the access. Used by the window for a sign-in (connect.js)
// and by the one for a tunnel (tunnel.js).
import { T } from './i18n.js'
import { h, field, render, whenFree } from './dom.js'
import { labelOk } from './model.js'
import { folderEditor, limitsEditor, memoField } from './connection.js'

const ACCESS = {
  full: () => [T('전체 액세스', 'Full access'), T('묻지 않고 이 PC의 모든 드라이브에서 읽고 쓰며 어떤 명령이든 실행합니다.',
    'Reads, writes and runs any command on every drive of this PC, without asking.')],
  auto: () => [T('작업 폴더', 'Workspace'), T('작업 폴더 안에서 읽고 씁니다. 폴더 밖과 명령은 먼저 묻습니다.',
    'Reads and writes in the work folder. Asks before anything outside it and before commands.')],
  read: () => [T('읽기 전용', 'Read only'), T('읽기만 합니다. 쓰기, 폴더 밖, 명령은 먼저 묻습니다.',
    'Only reads. Asks before writes, anything outside the folder, and commands.')],
  manual: () => [T('수동', 'Manual'), T('아래에서 폴더와 범위를 정하고, 작업자 권한은 나중에 직접 부여합니다.',
    'Set the folders and limits below, and grant agent access yourself later.')],
}
function accessPicker(onChange) {
  const text = h('p', { class: 'access-text', 'aria-live': 'polite' })
  const inputs = Object.keys(ACCESS).map(id => h('input', { type: 'radio', name: 'connect-access', value: id, 'data-fk': 'access:' + id,
    on: { change: sync } }))
  const value = () => inputs.find(input => input.checked)?.value ?? 'full'
  function sync() {
    text.textContent = ACCESS[value()]()[1]
    text.classList.toggle('risk', value() === 'full')
    onChange(value())
  }
  return {
    el: h('fieldset', { class: 'field' }, h('legend', null, T('권한', 'Access')),
      h('div', { class: 'chips' }, inputs.map(input => h('label', { class: 'chip-option' }, input, h('span', null, ACCESS[input.value]()[0])))), text),
    value,
    set(id) { for (const input of inputs) input.checked = input.value === id; sync() },
  }
}

// The name: a list of the free ones, as in Madang's window, and a line of its own for any other. Not every app here is a Dot.
function namePicker(onName) {
  let chosen = false, listed = ''
  const list = h('select', { 'data-fk': 'label', on: { change: () => { chosen = true; sync(); if (!list.value) text.focus(); onName?.() } } })
  const text = h('input', { type: 'text', autocomplete: 'off', maxlength: '40', spellcheck: 'false', 'data-fk': 'label-text', 'aria-label': T('직접 입력한 연결 이름', 'Your own connection name'),
    placeholder: T('예: claude', 'e.g. claude'), on: { input: () => { chosen = true; onName?.() } } })
  const sync = () => { text.hidden = !!list.value }
  const value = () => list.value || text.value.trim()
  sync()
  return {
    value,
    el: field(T('연결 이름', 'Connection name'), h('div', { class: 'name-pick' }, list, text)),
    // An open list stays as it is, with what it has chosen.
    propose: (name, names) => whenFree(list, () => {
      const before = list.value, shown = value(), next = names.join()
      if (next !== listed) {
        listed = next
        render(list, names.map(name => h('option', { value: name }, name)), h('option', { value: '' }, T('직접 입력…', 'Type a name…')))
        list.value = names.includes(before) ? before : ''
      }
      // A name picked from the list that has been taken since gives way to the proposal, too.
      if (!chosen || (before && !list.value)) {
        list.value = names.includes(name) ? name : ''
        if (!list.value) text.value = name
      }
      sync()
      if (value() !== shown) onName?.()
    }),
    focus() { if (list.value) list.focus(); else { text.focus(); text.select() } },
  }
}

// onName: called when the name is chosen or typed.
export function connectionChoices(s, onName) {
  let chosen = false
  const label = namePicker(onName)
  const memo = memoField(T('메모 (선택)', 'Memo (optional)'))
  const folderTitle = h('span'), folderHint = h('p', { class: 'hint' })
  const folders = folderEditor([], { say: (text, kind) => s.say(text, kind), label: folderTitle, direct: true })
  const limits = limitsEditor()
  const access = accessPicker(value => {
    const manual = value === 'manual'
    limits.el.hidden = !manual
    folders.setPrimary(!manual)
    folderTitle.textContent = manual ? T('허용할 폴더 (하위 폴더 포함)', 'Folders to allow (with subfolders)') :
      T('작업 폴더 (하위 폴더 포함, 첫 폴더가 기본)', 'Work folders (with subfolders; the first is the default)')
    folderHint.textContent = manual ? T('비워 두면 폴더 없이 연결됩니다. 나중에 넣을 수 있습니다.', 'Left empty, the connection has no folders. You can add them later.') :
      T('비워 두면 새 작업 폴더를 만들어 씁니다.', 'Left empty, a new work folder is created and used.')
    if (manual) more.open = true
  })
  const more = h('details', { class: 'more' }, h('summary', { 'data-fk': 'connect-more' }, T('자세히', 'Advanced')),
    h('div', { class: 'connect-more' }, folders.el, folderHint, limits.el))
  access.set('full')
  return {
    el: h('div', { class: 'connect-choices' }, label.el, memo.el, access.el, more),
    name: label.value,
    // What Ilson proposes, until the owner chose something else.
    propose({ name, names, access: id }) {
      // Settings that cannot be read leave nothing to propose.
      if (!names) return
      label.propose(name, names)
      if (!chosen) { access.set(id); chosen = true }
    },
    refocus: label.focus,
    // What to send, or undefined after saying what is wrong.
    read() {
      const name = label.value(), preset = access.value()
      if (!labelOk(name)) {
        s.say(T('이름은 문자, 숫자, -, _로 1~40자까지 넣으세요.', 'Use 1 to 40 letters, digits, - or _ for the name.'), 'error')
        label.focus()
        return
      }
      const problem = folders.flush()
      if (problem) {
        more.open = true
        s.say(problem, 'error')
        folders.focus()
        return
      }
      return { label: name, memo: memo.value(), folders: folders.paths(), ...(preset === 'manual' ? limits.value() : { preset, write: false, commands: 'none' }) }
    },
  }
}
