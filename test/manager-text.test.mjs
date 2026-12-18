// Static checks of the manager's words, button roles and window sizes (criteria A11-A13), and of one version everywhere.
// The manager shows Korean or English. Display text lives in manager/strings/*.json ({l:T key} in XAML, Loc.Key in code)
// or in Loc.T("한국어", "English") pairs; each check below runs on the sources as they read in each language.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const manager = join(root, 'manager')
const sources = readdirSync(manager).filter(f => /\.(xaml|cs)$/.test(f))
const read = file => readFileSync(join(manager, file), 'utf8')
const windows = sources.filter(f => f.endsWith('.xaml') && read(f).startsWith('<Window'))

const tables = readdirSync(join(manager, 'strings')).filter(f => f.endsWith('.json'))
const table = new Map()
for (const file of tables) {
  for (const [key, value] of Object.entries(JSON.parse(readFileSync(join(manager, 'strings', file), 'utf8')))) {
    assert.ok(!table.has(key), `${key} is defined twice`)
    table.set(key, value)
  }
}
const literal = '\\$?"((?:[^"\\\\]|\\\\.)*)"'
const pair = new RegExp(`Loc\\.T\\(\\s*${literal}\\s*,\\s*${literal}\\s*\\)`, 'g')
// The source as it reads in one language: keys and simple pairs replaced by the chosen text.
function render(text, lang) {
  const value = key => {
    assert.ok(table.has(key), `missing string ${key}`)
    return table.get(key)[lang]
  }
  return text
    .replace(/\{l:T ([\w.]+)\}/g, (_, key) => value(key).replaceAll('"', '&quot;'))
    .replace(/Loc\.Key\("([\w.]+)"\)/g, (_, key) => JSON.stringify(value(key)))
    .replace(pair, (_, ko, en) => `"${lang === 'ko' ? ko : en}"`)
}
const hangul = /[\uAC00-\uD7A3\u3131-\u318E]/

test('every display string exists in Korean and English, and every key is used', () => {
  const used = new Set()
  for (const file of sources) {
    for (const match of read(file).matchAll(/\{l:T ([\w.]+)\}|Loc\.Key\("([\w.]+)"\)/g)) used.add(match[1] ?? match[2])
    // A key chosen in code, as in Loc.Key(a ? "x.one" : "x.two").
    for (const [, key] of read(file).matchAll(/"([a-z]+(?:\.[\w]+)+)"/g)) if (table.has(key)) used.add(key)
  }
  for (const key of used) assert.ok(table.has(key), `${key} is used but not defined`)
  for (const [key, { ko, en, ...rest }] of table) {
    assert.deepEqual(rest, {}, `${key} has fields other than ko and en`)
    assert.ok(ko?.trim() && en?.trim(), `${key} needs both languages`)
    assert.ok(!hangul.test(en), `${key}: Korean in the English text`)
    assert.ok(used.has(key), `${key} is never used`)
    // Alt+letter works the same in both languages.
    const a = /_([A-Za-z0-9])/.exec(ko)?.[1]?.toLowerCase(), b = /_([A-Za-z0-9])/.exec(en)?.[1]?.toLowerCase()
    assert.equal(a, b, `${key}: access key differs between languages`)
  }
  for (const [, ko, en] of sources.flatMap(f => [...read(f).matchAll(pair)])) {
    assert.ok(!hangul.test(en), `English text contains Korean: ${en}`)
    assert.notEqual(ko, en, `untranslated pair: ${ko}`)
  }
  // Only the language name itself is written in Korean in the XAML.
  for (const file of sources.filter(f => f.endsWith('.xaml')))
    assert.deepEqual(read(file).match(new RegExp(hangul.source + '+', 'g'))?.filter(w => w !== '한국어') ?? [], [], `${file} has fixed Korean text`)
  // The table is embedded into the manager, so both languages ship in every build and installation.
  assert.match(read('Ilson.csproj'), /<EmbeddedResource Include="strings\/\*\.json" \/>/)
})

test('manager screens use one vocabulary: no retired or ambiguous terms', () => {
  const retired = ['완전 종료', '요청 일시정지', '요청 재개', '등록 삭제', '연결 상세 · 철회', '선택 제거', '지정 수', '발급',
    '허용 닫기', '5분간 허용', '구분값', '작업자 종료', '등록 관리에서 검토', '관리 창 열기']
  const english = [/\brenew/i, /\bworkers?\b(?! process)/i, /\bdelete registration/i, /\bpause requests\b/i, /\bissue[ds]?\b/i]
  for (const file of sources) {
    const ko = render(read(file), 'ko')
    for (const word of retired) assert.ok(!ko.includes(word), `${file} still says "${word}"`)
    // "갱신" means a data refresh only, never a change of a grant's period.
    assert.ok(!/(권한|ID|기간|만료)[^"\n]{0,8}갱신|갱신 가능|갱신할 수|재사용·갱신/.test(ko), `${file} uses 갱신 for a grant`)
    // English display text only; codes such as "Worker ended" or the "renew" action are not shown.
    for (const [, , text] of read(file).matchAll(pair))
      for (const word of english) assert.ok(!word.test(text.replace(/\{[^}]*\}/g, '')), `${file} says "${text}"`)
  }
  for (const { ko, en } of table.values()) {
    for (const word of retired) assert.ok(!ko.includes(word), `strings still say "${word}"`)
    for (const word of english) assert.ok(!word.test(en), `strings say "${en}"`)
  }
})

test('danger actions are never the primary or default button, and each window has one cancel', () => {
  const danger = {
    ko: /Content="[^"]*(회수|철회|거절|중단|요청 차단|종료…|등록 해제|받기 중지)[^"]*"/,
    en: /Content="[^"]*(Retire|Revoke|Deny|Stop|Block requests|Shut down…|Unregister|Stop accepting)[^"]*"/,
  }
  for (const file of windows) {
    for (const lang of ['ko', 'en']) {
      const text = render(read(file), lang)
      for (const [button] of text.matchAll(/<Button\b[^>]*>/g)) {
        if (!danger[lang].test(button)) continue
        assert.ok(!/Style="\{StaticResource Primary\}"/.test(button), `${file}: ${button} is styled as the main action`)
        assert.ok(!/IsDefault="True"/.test(button), `${file}: ${button} runs on Enter`)
      }
    }
    const cancels = (read(file).match(/IsCancel="True"/g) ?? []).length
    if (file === 'MainWindow.xaml') assert.equal(cancels, 0, 'the main window has no cancel button')
    else assert.equal(cancels, 1, `${file} needs exactly one cancel button`)
  }
})

test('a review step and its apply step never share one label', () => {
  // A button that opens a review ends with "…" or says 검토 / Review; the apply button names the verb alone.
  const pairs = {
    ko: [['ConnectionManager', '"5분간 받기…"', 'Apply.Content = "5분간 받기"'],
      ['ConnectionManager', 'Content="승인 검토"', 'Apply.Content = "연결 승인"'],
      ['GrantAction', 'Apply.Content = "기간 검토"', 'Apply.Content = "기간 재설정"'],
      ['GrantManager', 'Content="부여 검토"', 'Next.Content = "권한 부여"'],
      ['GrantManager', 'Next.Content = "변경 검토"', 'Next.Content = "권한 변경"'],
      ['CatalogManager', 'Content="변경 검토"', 'Next.Content = Operation']],
    en: [['ConnectionManager', '"Accept for 5 minutes…"', 'Apply.Content = "Accept for 5 minutes"'],
      ['ConnectionManager', 'Content="Review approval"', 'Apply.Content = "Approve connection"'],
      ['GrantAction', 'Apply.Content = "Review period"', 'Apply.Content = "Reset period"'],
      ['GrantManager', 'Content="Review grant"', 'Next.Content = "Grant access"'],
      ['GrantManager', 'Next.Content = "Review changes"', 'Next.Content = "Change grant"'],
      ['CatalogManager', 'Content="Review changes"', 'Next.Content = Operation']],
  }
  for (const lang of ['ko', 'en']) {
    for (const [name, review, apply] of pairs[lang]) {
      const text = render(read(name + '.xaml') + read(name + '.xaml.cs'), lang)
      assert.ok(text.includes(review) && text.includes(apply), `${name} (${lang}): ${review} / ${apply}`)
    }
    assert.ok(!/Operation => [^;]*"(변경 검토|Review changes)"/s.test(render(read('CatalogManager.xaml.cs'), lang)))
  }
})

test('management replies are read the same way in both languages: setup, reviewed tasks and unclear outcomes', () => {
  const clients = read('Clients.cs')
  // Each management script can say that the Ilson home has no state yet, and each says how to set it up.
  for (const method of ['Connection', 'ManageGrant', 'ManageCatalog']) {
    const body = clients.slice(clients.indexOf(`public async Task<JsonElement> ${method}(`)).split(/\n    public /)[0]
    assert.match(body, /"uninitialized" => throw Uninitialized\(\)/, `${method} names an uninitialized home`)
  }
  assert.match(clients, /Fail\("uninitialized", "일손 홈이 아직 초기화되지 않았습니다\. 서버 화면에서 공개 주소를 설정하고 서버를 시작한 뒤 다시 시도하세요\.",\s*"This Ilson home is not set up yet\. Set the public address and start the server on the Server screen, then try again\."\)/)
  // A timed-out child is waited for, so "not applied" is said only after it has ended.
  assert.match(clients, /Code = ended \? "timeout" : "timeout-running"/)
  // Retirement and replacement send back the running tasks their review showed.
  assert.match(read('GrantAction.xaml.cs'), /request\["tasks"\] = reviewedTasks/)
  assert.match(read('GrantManager.xaml.cs'), /request\["tasks"\] = result\.GetProperty\("tasks"\)/)
  // An unclear apply is looked up; the window never sends the same change again.
  const grant = read('GrantManager.xaml.cs')
  assert.equal((grant.match(/api\.ManageGrant\("apply"/g) ?? []).length, 1)
  assert.match(grant, /if \(unresolved != null\) \{[^]*?await Settle\(unresolved, false\);[^]*?return;/)
  assert.ok(!/Loc\.T\("목록에서 확인하세요"/.test(grant), 'no success without the reviewed grant')
  // Granting a catalog opens with named programs; every other new grant starts read-only.
  assert.match(grant, /else \(catalog != null \? PresetNamed : PresetRead\)\.IsChecked = true;/)
  // The first-connection guide is redrawn on a language change.
  assert.match(read('MainWindow.xaml.cs'), /private void Relocalize\(\)[^]*?ShowFirstConnection\(\);[^]*?DisplayAccess\(\);/)
})

test('every window fits a 1366x768 screen at 100% and is limited to the work area', () => {
  for (const file of windows) {
    const text = read(file)
    const min = Number(/\bMinHeight="(\d+)"/.exec(text)?.[1] ?? 0)
    assert.ok(min <= 560, `${file} MinHeight ${min} exceeds 560`)
    assert.ok(read(file + '.cs').includes('Ui.Fit(this)'), `${file} does not fit itself to the work area`)
    // The font follows the language: Malgun Gothic for Korean, Segoe UI with a Korean fallback for English.
    assert.match(text, /FontFamily="\{Binding Font, Source=\{x:Static l:Loc\.Instance\}\}"/, `${file} keeps a fixed font`)
  }
})

test('server, manager, protocol and lockfile share one version', () => {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
  assert.match(read('Ilson.csproj'), new RegExp(`<Version>${version.replaceAll('.', '\\.')}</Version>`))
  for (const file of ['src/router.ts', 'src/worker/mcp-runtime.ts'])
    assert.ok(readFileSync(join(root, file), 'utf8').includes(`version: '${version}'`), `${file} reports another version`)
  for (const file of ['README.md', 'README.ko.md'])
    assert.ok(readFileSync(join(root, file), 'utf8').includes(`Ilson-${version}-portable-windows-x64.zip`), `${file} names another package`)
})
