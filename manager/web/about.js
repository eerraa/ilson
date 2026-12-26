// About Ilson: version, the program and data folders, and short guides to update, move, remove, back up and restore.
// Nothing here moves, updates or deletes anything. Opening a folder only shows it in Explorer.
import { T } from './i18n.js'
import { call } from './api.js'
import { $, h, render, button, setNote, copyButton, icon, noteBox, go } from './dom.js'
import { errorText } from './model.js'
import { programInfo, readInfo, more } from './server.js'
import { logonState, readLogon } from './settings.js'

let opening = false

export const isBusy = () => opening

export async function load({ poll = false } = {}) {
  if (poll) return ''
  await Promise.all([readInfo(), logonState() ? null : readLogon().catch(() => {})])
  draw()
  if (programInfo().failed && !programInfo().info) throw new Error(T('프로그램 정보를 읽지 못했습니다.', 'Could not read the program information.'))
  return ''
}

async function openFolder(target) {
  if (opening) return
  opening = true
  try {
    const result = await call('local', 'open', { target })
    if (result?.status !== 'ok') setNote(T('이 PC에서 폴더를 열 수 없습니다. 경로를 복사해 탐색기에서 여세요.', 'The folder cannot be opened on this PC. Copy the path and open it in Explorer.'), 'error')
  } catch (error) {
    setNote(errorText(error, T('폴더를 열지 못했습니다.', 'Could not open the folder.')), 'error')
  } finally { opening = false }
}

function folderRow(fk, label, path, target, hint) {
  return h('div', { class: 'folder-row' },
    h('div', { class: 'set-copy' }, h('span', { class: 'set-title' }, label), hint ? h('span', { class: 'set-hint' }, hint) : null,
      path ? h('span', { class: 'mono folder-path' }, path) : h('span', { class: 'muted' }, '—')),
    path ? h('div', { class: 'row-actions' },
      target ? button([icon('external', 16), T('열기', 'Open')], 'small', () => openFolder(target), { 'data-fk': fk + '-open' }) : null,
      copyButton(path)) : null)
}

// Shown only inside the guides that need it, and only while sign-in start is registered.
function logonWarning() {
  if (!logonState()?.registered) return null
  return h('div', { class: 'note warn inline-action' },
    h('span', null, T('‘로그인하면 서버 시작’이 켜져 있습니다. 먼저 끄세요.', '“Start the server at sign-in” is on. Turn it off first.')),
    button(T('설정으로', 'Open Settings'), 'small', () => go('settings', { select: 'startup' })))
}

const steps = (...items) => h('ol', { class: 'steps' }, items.map(text => h('li', null, text)))

function guides(info) {
  const program = info?.programDir ?? T('프로그램 폴더', 'the program folder')
  const data = info?.dataDir ?? T('데이터 폴더', 'the data folder')
  const stop = T('서버를 종료하고 ‘세션 끝내기’를 누릅니다.', 'Shut down the server and press “End session”.')
  return h('section', { class: 'card', 'aria-labelledby': 'guide-h' },
    h('h2', { id: 'guide-h' }, T('관리 안내', 'Maintenance')),
    more(T('업데이트', 'Update'),
      steps([T('새 버전을 내려받아 압축을 풉니다: ', 'Download the new version and unpack it: '),
        h('a', { href: 'https://github.com/eerraa/ilson/releases/latest', target: '_blank', rel: 'noreferrer' }, 'github.com/eerraa/ilson/releases')],
      stop,
        T(`${program} 폴더 전체를 새 버전 폴더로 바꿉니다. 같은 경로를 유지하세요.`, `Replace the whole ${program} folder with the new version, at the same path.`),
        T('Ilson.exe를 실행합니다. 데이터는 그대로 이어집니다.', 'Run Ilson.exe. Your data carries over.'))),
    more(T('옮기기', 'Move'), logonWarning(),
      steps(stop,
        T('프로그램 폴더를 새 위치로 옮기고 그곳의 Ilson.exe를 실행합니다.', 'Move the program folder and run Ilson.exe from the new place.'),
        T('필요하면 설정에서 ‘로그인하면 서버 시작’을 다시 켜고, 연결의 카탈로그를 확인합니다.', 'If wanted, turn sign-in start back on in Settings, and check each connection\'s catalog.'))),
    more(T('제거', 'Remove'), logonWarning(),
      steps(stop, T('프로그램 폴더를 지웁니다. 데이터 폴더는 남습니다.', 'Delete the program folder. The data folder stays.')),
      noteBox(T(`데이터 폴더(${data})까지 지우면 설정, 연결, 권한, 로그인 정보가 영구히 사라집니다.`,
        `Deleting the data folder (${data}) as well permanently loses settings, connections, grants and sign-ins.`), 'danger')),
    more(T('백업과 복원', 'Back up and restore'),
      steps(stop,
        T('백업: 데이터 폴더 전체를 다른 곳에 복사합니다.', 'Back up: copy the whole data folder somewhere else.'),
        T('복원: 같은 버전 이상의 일손에서, 데이터 폴더를 백업 사본으로 통째로 바꿉니다.', 'Restore: with the same or a newer Ilson, replace the whole data folder with the backup.')),
      h('p', { class: 'small' }, T('데이터 폴더에는 로그인 토큰이 들어 있습니다. 백업을 안전한 곳에 두세요.', 'The data folder holds sign-in tokens. Keep backups somewhere safe.'))))
}

export function draw() {
  const { info, failed } = programInfo()
  render($('panel-about'),
    h('div', { class: 'panel-head' }, h('h1', null, T('일손 정보', 'About Ilson'))),
    h('div', { class: 'stack about' },
      h('section', { class: 'card', 'aria-labelledby': 'prog-h' },
        h('div', { class: 'about-id' },
          h('span', { class: 'about-mark' }),
          h('div', null, h('h2', { id: 'prog-h' }, T('일손', 'Ilson')),
            h('p', { class: 'sub' }, info?.version ? T('버전 ', 'Version ') + info.version : failed ? T('버전 미확인', 'Version unknown') : T('확인 중…', 'Checking…')))),
        failed && !info ? noteBox(T('프로그램 정보를 읽지 못했습니다. 새로고침하세요.', 'Could not read the program information. Refresh.'), 'danger gap-top') : null,
        h('div', { class: 'folders gap-top' },
          folderRow('program', T('프로그램 폴더', 'Program folder'), info?.programDir, 'program', T('업데이트할 때 통째로 바꿉니다', 'Replaced as a whole on update')),
          folderRow('data', T('데이터 폴더', 'Data folder'), info?.dataDir, 'data', T('설정, 연결, 권한, 로그인 정보', 'Settings, connections, grants and sign-ins')),
          folderRow('skills', T('스킬 폴더', 'Skills folder'), info?.skillsDir, 'skills', null),
          folderRow('mcpfile', T('MCP 설정 파일', 'MCP settings file'), info?.mcpFile, null, null))),
      guides(info)))
  // The mark: the same drawing as the top bar, built here because h() makes HTML elements only.
  const slot = $('panel-about').querySelector('.about-mark')
  const mark = $('brand-mark')?.cloneNode(true)
  if (slot && mark) {
    mark.removeAttribute('id')
    mark.setAttribute('width', '40')
    mark.setAttribute('height', '40')
    slot.replaceWith(mark)
  }
}
