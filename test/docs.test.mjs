import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { installedManagerDoc, managerDocs } from '../manager/install.mjs'
import { checkDocs, installedDocs, installedGuide, sourceDocs, serverDocs } from '../scripts/doc-links.mjs'

const root = resolve(import.meta.dirname, '..')
const read = file => readFileSync(join(root, file), 'utf8')

function folder(t) {
  const temp = join(root, '.tmp')
  mkdirSync(temp, { recursive: true })
  const path = mkdtempSync(join(temp, 'docs-'))
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }))
  return path
}

// The same layout install.mjs --manager produces for the documents.
function stageGuides(t) {
  const target = folder(t)
  mkdirSync(join(target, 'docs'), { recursive: true })
  for (const file of ['LICENSE', 'LICENSE.pi']) copyFileSync(join(root, file), join(target, file))
  for (const file of serverDocs.flat()) writeFileSync(join(target, file), installedGuide(read(file), true))
  return target
}

function install(t) {
  const target = stageGuides(t)
  for (const [source, name] of managerDocs) writeFileSync(join(target, name), installedManagerDoc(read('manager/' + source)))
  return target
}

test('the drawing page shows every original of December 17 unchanged', () => {
  const folder = 'svg/2026-12-17/', { runs } = JSON.parse(read('research/' + folder + 'results.json'))
  assert.equal(runs.length, 36)
  assert.deepEqual(runs.map(r => r.name + '.svg').sort(), readdirSync(join(root, 'research', folder)).filter(f => f.endsWith('.svg')).sort())
  for (const run of runs) {
    const file = folder + run.name + '.svg'
    assert.equal(createHash('sha256').update(readFileSync(join(root, 'research', file))).digest('hex'), run.svgSHA256)
    assert.equal(run.checks.length, run.renders)
    assert.ok(run.elapsedMs > 0)
    for (const page of ['research/drawing.md', 'research/drawing.ko.md']) assert.ok(read(page).includes('](' + file + ')'))
  }
})

test('the research pages quote the numbers their script computes, and every drawing is there', () => {
  const out = execFileSync(process.execPath, [join(root, 'research/analyse.mjs')], { encoding: 'utf8', windowsHide: true })
  const found = pattern => { const m = pattern.exec(out); assert.ok(m, String(pattern)); return m.slice(1) }
  const quoted = (pages, cells) => { for (const page of pages) for (const cell of cells) assert.ok(read(page).replaceAll('*', '').includes(cell), page + ': ' + cell) }
  const pages = ['research/handover.md', 'research/handover.ko.md']
  for (const pattern of [/a new worker takes over, against the first result +(\d+) pairs +better +(\d+) +worse +(\d+) +p (\S+) +loss removed (\S+)/,
    /same worker looks again, against its first result +(\d+) pairs +better +(\d+) +worse +(\d+) +p (\S+) +loss removed (\S+)/,
    /told only to go on if something is left +(\d+) pairs +better +(\d+) +worse +(\d+) +p (\S+) +loss removed (\S+)/]) quoted(pages, ['| ' + found(pattern).join(' | ') + ' |'])
  const rows = file => read('research/data/' + file).trim().split('\n').length - 1
  quoted(['research/README.md', 'research/README.ko.md', 'README.md', 'README.ko.md'], [String(rows('runs.csv'))])
  const drawings = read('research/data/drawings.csv').trim().split('\n').slice(1).map(line => line.split(',')[0] + '.svg').sort()
  assert.deepEqual(readdirSync(join(root, 'research/svg/2026-12-24')).sort(), drawings)
})

test('every user document has an English and a matching Korean version that link to each other', () => {
  assert.deepEqual(checkDocs(root, sourceDocs), [])
  for (const [english, korean] of sourceDocs) {
    assert.match(read(english), /^# .+\n\n\*\*English\*\* \| \[한국어\]\(\S+\.ko\.md\)\n/)
    assert.match(read(korean), /^# .+\n\n\[English\]\(\S+\.md\) \| \*\*한국어\*\*\n/)
  }
})

test('no line has two single tildes, which GitHub shows as struck-through text', () => {
  for (const file of sourceDocs.flat()) for (const [i, line] of read(file).replace(/^```[^]*?^```/gm, b => b.replace(/[^\n]/g, '')).split('\n').entries())
    assert.ok((line.replace(/`[^`]*`/g, '').match(/(?<![~\\])~(?!~)/g) ?? []).length < 2, file + ':' + (i + 1))
})

test('the installed guides link to the installed files and sections in both languages', t => {
  const target = install(t)
  assert.deepEqual(checkDocs(target, installedDocs), [])
  assert.match(readFileSync(join(target, 'MANAGER.md'), 'utf8'), /\[한국어\]\(MANAGER\.ko\.md\)/)
  assert.match(readFileSync(join(target, 'MANAGER.ko.md'), 'utf8'), /\[English\]\(MANAGER\.md\)/)
  for (const file of ['MANAGER.md', 'MANAGER.ko.md']) assert.doesNotMatch(readFileSync(join(target, file), 'utf8'), /\]\(README/)
  // The source layout would point the manager guide at the server README instead.
  const unrewritten = stageGuides(t)
  for (const [source, name] of managerDocs) copyFileSync(join(root, 'manager', source), join(unrewritten, name))
  assert.ok(checkDocs(unrewritten, installedDocs).some(problem => problem.startsWith('MANAGER')))
})

test('the manager links use local guides when bundled and GitHub when the manager is optional', () => {
  const source = '[First run](../manager/README.ko.md#처음-실행할-때)'
  assert.equal(installedGuide(source, true), '[First run](../MANAGER.ko.md#처음-실행할-때)')
  assert.equal(installedGuide(source, false), '[First run](https://github.com/eerraa/ilson/blob/main/manager/README.ko.md#처음-실행할-때)')
  assert.equal(installedGuide('[a](research/cad.md) [b](../research/cad.ko.md#x) <a href="research/cad.md"><img src="research/images/a.webp"></a>', true),
    '[a](https://github.com/eerraa/ilson/blob/main/research/cad.md) [b](https://github.com/eerraa/ilson/blob/main/research/cad.ko.md#x) ' +
    '<a href="https://github.com/eerraa/ilson/blob/main/research/cad.md"><img src="https://raw.githubusercontent.com/eerraa/ilson/main/research/images/a.webp"></a>')
  assert.equal(installedManagerDoc('[Build](../docs/build.md)'), '[Build](docs/build.md)')
  assert.throws(() => installedManagerDoc('[Unknown](../docs/private.md)'), /Unexpected link/)
})

test('only Markdown link targets of the manager guide are rewritten for the installation', () => {
  assert.equal(installedManagerDoc('[a](README.ko.md) [b](README.md#first-run) [c](../CATALOG.md#prepare-on-the-pc) [d](#scope-tab) [e](https://example.org/README.md)'),
    '[a](MANAGER.ko.md) [b](MANAGER.md#first-run) [c](CATALOG.md#prepare-on-the-pc) [d](#scope-tab) [e](https://example.org/README.md)')
  assert.equal(installedManagerDoc('Run `node install.mjs` and read README.md'), 'Run `node install.mjs` and read README.md')
  assert.throws(() => installedManagerDoc('[x](tests/check.mjs)'), /Unexpected link/)
  assert.throws(() => installedManagerDoc('[x](../manager/README.md)'), /Unexpected link/)
})

test('the document check finds broken pairs, links, sections and code', t => {
  const target = install(t)
  const change = (file, from, to) => {
    const text = readFileSync(join(target, file), 'utf8')
    assert.ok(text.includes(from), from)
    writeFileSync(join(target, file), text.replace(from, to))
  }
  change('README.ko.md', '[English](README.md) | **한국어**', '[English](README.md)')
  change('CATALOG.ko.md', '(#pc에서-준비)', '(#prepare-on-the-pc)')
  change('docs/agent.md', '(../CATALOG.md#use-inside-pc_code)', '(../CATALOG.md#use-inside-pc-code)')
  change('MANAGER.ko.md', 'node manager/tests/package.mjs\n', '')
  change('CATALOG.ko.md', '`--catalog trial`', '`--catalog test`')
  change('MANAGER.md', '## Web manager', '### Web manager')
  const { version } = JSON.parse(read('package.json'))
  change('README.ko.md', `Ilson-${version}-portable-windows-x64.zip`, 'Ilson-9.9.9-portable-windows-x64.zip')
  change('CATALOG.md', 'Approved tools and skills', '승인한 tools and skills')
  const problems = checkDocs(target, installedDocs).join('\n')
  for (const expected of [
    'README.ko.md: the language links', 'CATALOG.ko.md: missing section #prepare-on-the-pc',
    'docs/agent.md: missing section ../CATALOG.md#use-inside-pc-code', 'MANAGER.ko.md: code blocks differ',
    'CATALOG.ko.md: commands or names differ', 'MANAGER.ko.md: sections differ', 'README.ko.md: versions differ',
    'CATALOG.md: Korean text in the English document',
  ]) assert.ok(problems.includes(expected), expected + '\n' + problems)
})

test('the documents name the same release and the installers ship both languages', () => {
  const { version } = JSON.parse(read('package.json'))
  for (const file of ['README.md', 'README.ko.md']) assert.ok(read(file).includes(`Ilson-${version}-portable-windows-x64.zip`), file)
  for (const name of ['README', 'CATALOG', 'docs/start', 'docs/access', 'docs/agent', 'docs/operations', 'docs/build']) {
    assert.ok(serverDocs.some(([en, ko]) => en === name + '.md' && ko === name + '.ko.md'))
  }
  for (const [, name] of managerDocs) assert.ok(read('manager/tests/package.mjs').includes(`'${name}'`), name)
  // Third-party license text ships as is.
  assert.match(read('install.mjs'), /'LICENSE\.pi'/)
})
