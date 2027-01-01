// About Ilson: version, the program and data folders, and short guides to update, move, remove, back up and restore.
// Nothing here moves, updates or deletes anything. Opening a folder only shows it in Explorer.
import { T } from './i18n.js'
import { call } from './api.js'
import { $, h, render, button, fold, once, setNote, copyButton, icon, noteBox, go } from './dom.js'
import { errorText } from './model.js'
import { kept, readAll, reread } from './reads.js'
import { info } from './server.js'
import { logon, logonRead } from './settings.js'
import { openAddress } from './address-sheets.js'
import { readFunnel } from './funnel.js'

// Whether Tailscale still publishes Ilson: that stays on this PC when the program folder is gone.
const published = kept(async () => (await readFunnel())?.own === true)

// Nothing here changes by itself, so a poll reads only what could not be read.
export async function load({ poll = false } = {}) {
  const reads = [[T('프로그램 정보', 'the program information'), info], logonRead(), [T('Tailscale 상태', 'the state of Tailscale'), published]].filter(([, k]) => !poll || k.lost)
  if (!reads.length) return
  await readAll(reads.map(read => [read]), draw)
  return ''
}

const openFolder = target => once('folder ' + target, async () => {
  try {
    const result = await call('local', 'open', { target })
    if (result?.status !== 'ok') setNote(T('이 PC에서 폴더를 열 수 없습니다. 경로를 복사해 탐색기에서 여세요.', 'The folder cannot be opened on this PC. Copy the path and open it in Explorer.'), 'error')
  } catch (error) {
    setNote(errorText(error, T('폴더를 열지 못했습니다.', 'Could not open the folder.')), 'error')
  }
})

function folderRow(fk, label, path, target, hint) {
  return h('div', { class: 'folder-row' },
    h('div', { class: 'set-copy' }, h('span', { class: 'set-title' }, label), hint ? h('span', { class: 'set-hint' }, hint) : null,
      path ? h('span', { class: 'mono folder-path' }, path) : h('span', { class: 'muted' }, '—')),
    path ? h('div', { class: 'row-actions' },
      target ? button([icon('external', 16), T('열기', 'Open')], 'small', () => openFolder(target),
        { 'data-fk': fk + '-open', 'aria-label': T(`${label} 열기`, `Open ${label}`) }) : null,
      copyButton(path, undefined, T(`${label} 경로 복사`, `Copy ${label} path`))) : null)
}

// Shown only inside the guides that need them: what has to be turned off first, also when nobody could read whether it is on.
const warning = (text, verb, action, props) => h('div', { class: 'note warn inline-action' }, h('span', null, text), button(verb, 'small', action, props))
function logonWarning() {
  const text = logon()?.registered ? T('‘자동 시작’이 켜져 있습니다. 먼저 끄세요.', '“Automatic start” is on. Turn it off first.') :
    !logon() && logon.lost ? T('‘자동 시작’이 켜져 있는지 읽지 못했습니다. 먼저 확인하세요.', 'Could not read whether “Automatic start” is on. Check that first.') : null
  return text && warning(text, T('설정으로', 'Open Settings'), () => go('settings', { select: 'startup' }))
}
function publicWarning() {
  const [text, verb] = published() ? [T('일손이 Tailscale로 인터넷에 공개되어 있습니다. 지우기 전에 공개를 그만두세요.', 'Ilson is public on the internet through Tailscale. Stop that before you remove it.'), T('공개 그만두기…', 'Stop being public…')] :
    published() === null && published.lost ? [T('일손이 Tailscale로 공개되어 있는지 읽지 못했습니다. 지우기 전에 확인하세요.', 'Could not read whether Ilson is public through Tailscale. Check before you remove it.'), T('확인…', 'Check…')] : []
  return text && warning(text, verb, async () => { await openAddress('tailscale'); await reread('about', load) }, { 'data-fk': 'about-funnel' })
}

const steps = (...items) => h('ol', { class: 'steps' }, items.map(text => h('li', null, text)))

// ILSON_HOME may name a folder inside the program folder. Then the data goes wherever that folder goes.
function dataInside() {
  const [program, data] = [info()?.programDir, info()?.dataDir].map(path => path?.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase())
  return !!program && !!data && (data + '\\').startsWith(program + '\\')
}

function guides() {
  const program = info()?.programDir ?? T('프로그램 폴더', 'the program folder')
  const data = info()?.dataDir ?? T('데이터 폴더', 'the data folder')
  const inside = dataInside()
  const insideNote = inside ? noteBox(T(`데이터 폴더(${data})가 프로그램 폴더 안에 있습니다. 먼저 다른 곳에 복사해 두지 않으면 설정, 연결, 권한, 로그인 정보가 함께 사라집니다.`,
    `The data folder (${data}) is inside the program folder. Copy it somewhere else first, or settings, connections, grants and sign-ins are lost with it.`), 'danger') : null
  const stop = T('개요에서 서버를 종료한 뒤 위쪽에 나타나는 ‘관리 화면 끝내기’를 누릅니다.', 'Shut down the server on Overview, then press “Quit manager”, which appears at the top.')
  return h('section', { class: 'card', 'aria-labelledby': 'guide-h' },
    h('h2', { id: 'guide-h' }, T('관리 안내', 'Maintenance')),
    fold(T('업데이트', 'Update'), insideNote,
      steps([T('새 버전을 내려받아 압축을 풉니다: ', 'Download the new version and unpack it: '),
        h('a', { href: 'https://github.com/eerraa/ilson/releases/latest', target: '_blank', rel: 'noreferrer' }, 'github.com/eerraa/ilson/releases')],
      stop,
        T(`${program} 폴더 전체를 새 버전 폴더로 바꿉니다. 같은 경로를 유지하세요.`, `Replace the whole ${program} folder with the new version, at the same path.`),
        inside ? T('복사해 둔 데이터 폴더를 같은 경로에 되돌린 뒤 Ilson.exe를 실행합니다.', 'Put the copied data folder back at the same path, then run Ilson.exe.') :
          T('Ilson.exe를 실행합니다. 데이터는 그대로 이어집니다.', 'Run Ilson.exe. Your data carries over.'))),
    fold(T('옮기기', 'Move'), logonWarning(),
      steps(stop,
        T('프로그램 폴더를 새 위치로 옮기고 그곳의 Ilson.exe를 실행합니다.', 'Move the program folder and run Ilson.exe from the new place.'),
        T('필요하면 설정에서 ‘자동 시작’을 다시 켜고, 연결의 카탈로그를 확인합니다.', 'If wanted, turn “Automatic start” back on in Settings, and check each connection\'s catalog.'))),
    fold(T('제거', 'Remove'), logonWarning(), publicWarning(),
      steps(stop, inside ? T('프로그램 폴더를 지웁니다.', 'Delete the program folder.') :
        T('프로그램 폴더를 지웁니다. 데이터 폴더는 남습니다.', 'Delete the program folder. The data folder stays.')),
      insideNote?.cloneNode(true) ?? noteBox(T(`데이터 폴더(${data})까지 지우면 설정, 연결, 권한, 로그인 정보가 영구히 사라집니다.`,
        `Deleting the data folder (${data}) as well permanently loses settings, connections, grants and sign-ins.`), 'danger')),
    fold(T('백업과 복원', 'Back up and restore'),
      steps(stop,
        T('백업: 데이터 폴더 전체를 다른 곳에 복사합니다.', 'Back up: copy the whole data folder somewhere else.'),
        T('복원: 같은 버전 이상의 일손에서, 데이터 폴더를 백업 사본으로 통째로 바꿉니다.', 'Restore: with the same or a newer Ilson, replace the whole data folder with the backup.')),
      h('p', { class: 'small' }, T('데이터 폴더에는 로그인 토큰이 들어 있습니다. 백업을 안전한 곳에 두세요.', 'The data folder holds sign-in tokens. Keep backups somewhere safe.'))))
}

export function draw() {
  render($('panel-about'), () => {
    const v = info(), failed = info.lost && !v
    return [h('div', { class: 'panel-head' }, h('h1', null, T('일손 정보', 'About Ilson'))), h('div', { class: 'stack about' },
      h('section', { class: 'card', 'aria-labelledby': 'prog-h' },
        h('div', { class: 'about-id' },
          mark(),
          h('div', null, h('h2', { id: 'prog-h' }, T('일손', 'Ilson')),
            h('p', { class: 'sub' }, v?.version ? T('버전 ', 'Version ') + v.version : failed ? T('버전 미확인', 'Version unknown') : T('확인 중…', 'Checking…')))),
        failed ? noteBox(T('프로그램 정보를 읽지 못했습니다. 새로고침하세요.', 'Could not read the program information. Refresh.'), 'danger gap-top') : null,
        h('div', { class: 'folders gap-top' },
          folderRow('program', T('프로그램 폴더', 'Program folder'), v?.programDir, 'program', T('업데이트할 때 통째로 바꿉니다', 'Replaced as a whole on update')),
          folderRow('data', T('데이터 폴더', 'Data folder'), v?.dataDir, 'data', T('설정, 연결, 권한, 로그인 정보', 'Settings, connections, grants and sign-ins')),
          folderRow('skills', T('스킬 폴더', 'Skills folder'), v?.skillsDir, 'skills', null),
          folderRow('mcpfile', T('MCP 설정 파일', 'MCP settings file'), v?.mcpFile, null, null))),
      guides())]
  })
}
// The same drawing as in the top bar.
function mark() {
  const mark = $('brand-mark').cloneNode(true)
  mark.removeAttribute('id')
  mark.setAttribute('width', '40')
  mark.setAttribute('height', '40')
  return mark
}
