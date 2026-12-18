// Browse buttons for local path inputs. A click asks Ilson.exe to open the native Windows picker on this PC
// (call('pick', kind)); nothing opens without a click. The chosen path is only put in the box: the owner still
// presses the form's own button and reviews, so picking never adds, grants or registers anything.
// Cancelling, or a failed request, leaves the typed text as it was. Typing a path keeps working as before.
//
// The host picker returns one path. The WPF manager's "common parent folder" suggestion applies only to its
// multi-select folder dialog; with one path per pick there is nothing to combine, and a suggested parent
// would only ever widen the scope, so none is offered here.
import { T } from './i18n.js'
import { call } from './api.js'
import { $, h, button, say } from './dom.js'
import { errorText } from './model.js'

// kind: 'folder' | 'program' (.exe) | 'manifest' (existing .json)
const LABELS = {
  folder: ['폴더 선택', 'Choose folder', '이 PC에서 폴더 선택 창을 엽니다', 'Opens a folder picker on this PC'],
  program: ['파일 선택', 'Choose file', '이 PC에서 실행 파일(.exe) 선택 창을 엽니다', 'Opens a program (.exe) picker on this PC'],
  manifest: ['파일 선택', 'Choose file', '이 PC에서 매니페스트(.json) 선택 창을 엽니다', 'Opens a manifest (.json) picker on this PC'],
}

// One picker at a time. A click while a window is still open on the PC says so instead of doing nothing:
// the window may be behind the browser, and a silent button looks broken.
let picking = false

// The nearest status line: the sheet's note, or the page note outside a sheet.
const noteFor = el => el.closest('dialog')?.querySelector('.sheet-note') ?? $('note')

// After a pick the input gets an "input" event, as if typed, and then a cancelable "ilson-picked" event.
// A form that reports its own status cancels the latter, and then this file leaves the status line alone.
export function browseButton(input, kind, props = {}) {
  const [ko, en, koTip, enTip] = LABELS[kind]
  const el = button(T(ko + '…', en + '…'), '', async () => {
    const note = noteFor(el)
    if (input.disabled || input.readOnly) return say(note, T('이 경로는 여기서 바꿀 수 없습니다.', 'This path cannot be changed here.'))
    if (picking) return say(note, T('선택 창이 이미 이 PC에 열려 있습니다. 작업 표시줄에서 찾아 선택하거나 취소하세요.',
      'A picker is already open on this PC. Find it on the taskbar, then choose or cancel.'))
    picking = true
    el.setAttribute('aria-busy', 'true')
    say(note, T('이 PC에 선택 창을 열었습니다. 보이지 않으면 작업 표시줄을 확인하세요.', 'A picker opened on this PC. If you cannot see it, check the taskbar.'))
    try {
      const value = await call('pick', kind, {})
      const path = typeof value?.path === 'string' ? value.path.trim() : ''
      // The sheet may have been closed while the window was open: then nothing is left to fill in.
      if (!input.isConnected) return
      if (!path) return say(note, T('선택을 취소했습니다. 입력한 내용은 그대로입니다.', 'Cancelled. What you typed stays as it was.'))
      input.value = path
      input.dispatchEvent(new Event('input', { bubbles: true }))
      const handled = !input.dispatchEvent(new CustomEvent('ilson-picked', { cancelable: true, detail: { path } }))
      input.focus({ preventScroll: true })
      if (!handled) say(note, T('선택한 경로를 넣었습니다. 아직 아무것도 적용되지 않았습니다.', 'The chosen path is in the box. Nothing has been applied yet.'))
    } catch (error) {
      if (input.isConnected) say(note, errorText(error, T('선택 창을 열지 못했습니다. 경로를 직접 입력하세요. 입력한 내용은 그대로입니다.',
        'Could not open the picker. Type the path instead. What you typed stays as it was.')), 'error')
    } finally {
      picking = false
      el.removeAttribute('aria-busy')
    }
  }, { title: T(koTip, enTip), 'data-fk': 'pick:' + (input.dataset.fk ?? kind), ...props })
  return el
}

// The input and its browse button on one line. Inside a field() label the input stays the labelled control.
export function pathRow(input, kind, ...extra) {
  input.classList.add('grow')
  return h('div', { class: 'row' }, input, browseButton(input, kind), ...extra)
}
