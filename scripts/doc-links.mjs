// Checks the user documents that ship in two languages: each pair links to the other at the top,
// keeps the same structure and code, and every relative link and section anchor resolves.
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'

// [English, Korean] for the source tree and for an installation made by install.mjs --manager.
export const serverDocs = ['README', 'CATALOG', 'docs/start', 'docs/install-agent', 'docs/for-agents', 'docs/practice', 'docs/access', 'docs/agent', 'docs/agent-setup', 'docs/operations', 'docs/build']
  .map(name => [name + '.md', name + '.ko.md'])
// The research pages and their data stay on GitHub. Installed guides link to them there.
export const researchDocs = ['README', 'handover', 'coding', 'cad', 'drawing', 'tools', 'december-16', 'tasks/README']
  .map(name => ['research/' + name + '.md', 'research/' + name + '.ko.md'])
export const sourceDocs = [...serverDocs, ['manager/README.md', 'manager/README.ko.md'], ...researchDocs]
export const installedDocs = [...serverDocs, ['MANAGER.md', 'MANAGER.ko.md']]

// CLI-only installations can still point readers to the optional app on GitHub.
export function installedGuide(text, manager) {
  return text.replace(/\]\((\.\.\/)?manager\/README(\.ko)?\.md(?=[#)])/g, (_, parent = '', lang = '') =>
    manager ? '](' + parent + 'MANAGER' + lang + '.md' :
      '](https://github.com/eerraa/ilson/blob/main/manager/README' + lang + '.md')
    .replace(/(\]\(|\bhref=")(?:\.\.\/)?research\//g, '$1https://github.com/eerraa/ilson/blob/main/research/')
    .replace(/(\b(?:src|srcset)=")(?:\.\.\/)?research\//g, '$1https://raw.githubusercontent.com/eerraa/ilson/main/research/')
}

// Text outside fenced code blocks, and the fenced blocks themselves.
export function split(text) {
  const prose = [], code = []
  let block = null
  for (const line of text.split(/\r?\n/)) {
    if (/^```/.test(line)) {
      if (block == null) block = [line]
      else { block.push(line); code.push(block.join('\n')); block = null }
    } else if (block != null) block.push(line)
    else prose.push(line)
  }
  if (block != null) throw new Error('Unclosed code block')
  return { prose, code }
}

// GitHub heading anchors: lower case, punctuation removed, spaces as hyphens, repeats numbered.
export function anchors(text) {
  const seen = new Map(), result = new Set()
  for (const line of split(text).prose) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (!heading) continue
    const base = heading[1].toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-')
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    result.add(count ? `${base}-${count}` : base)
  }
  return result
}

export const headings = text => split(text).prose.filter(line => /^#{1,6}\s/.test(line)).map(line => /^#+/.exec(line)[0].length)
export const links = text => [...split(text).prose.join('\n').replace(/`[^`\n]*`/g, '')
  .matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)|\b(?:href|src|srcset)="([^"\s]+)"/g)].map(match => match[1] ?? match[2])
export const inlineCode = text => new Set(split(text).prose.join('\n').match(/`[^`\n]+`/g) ?? [])
export const languageBar = (english, korean, lang) => lang === 'en'
  ? `**English** | [한국어](${posix.basename(korean)})` : `[English](${posix.basename(english)}) | **한국어**`

// Returns a list of problems; an empty list means the documents in folder are consistent.
export function checkDocs(folder, pairs) {
  const problems = []
  const read = file => readFileSync(join(folder, file), 'utf8')
  const anchorCache = new Map()
  const anchorsOf = file => {
    if (!anchorCache.has(file)) anchorCache.set(file, anchors(read(file)))
    return anchorCache.get(file)
  }
  for (const [english, korean] of pairs) {
    const text = { en: read(english), ko: read(korean) }
    for (const lang of ['en', 'ko']) {
      const file = lang === 'en' ? english : korean
      const lines = text[lang].split(/\r?\n/)
      if (!/^# /.test(lines[0]) || lines[1] !== '' || lines[2] !== languageBar(english, korean, lang))
        problems.push(`${file}: the language links must follow the title`)
      for (const target of links(text[lang])) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
        const [path, anchor] = target.split('#')
        const linked = path ? posix.join(posix.dirname(file), path) : file
        if (!existsSync(join(folder, linked))) { problems.push(`${file}: missing file ${target}`); continue }
        if (anchor != null && /\.md$/.test(linked) && !anchorsOf(linked).has(decodeURIComponent(anchor)))
          problems.push(`${file}: missing section ${target}`)
      }
    }
    const body = { en: text.en.split(/\r?\n/).slice(3).join('\n'), ko: text.ko.split(/\r?\n/).slice(3).join('\n') }
    // The language picker names Korean in its own script; nothing else in an English document is Korean.
    if (/[ㄱ-ㆎ가-힣]/.test(split(body.en).prose.join('\n').replaceAll('한국어', ''))) problems.push(`${english}: Korean text in the English document`)
    if (!/[가-힣]/.test(body.ko)) problems.push(`${korean}: no Korean text`)
    // A prompt to paste into an agent is written in each language; it has to name the same page.
    const code = t => split(t).code.map(b => b.startsWith('```prompt') ? 'prompt ' + (b.match(/https:\S+/g) ?? []).join().replaceAll('.ko.md', '.md') : b)
    if (JSON.stringify(code(text.en)) !== JSON.stringify(code(text.ko))) problems.push(`${korean}: code blocks differ from ${english}`)
    if (JSON.stringify(headings(text.en)) !== JSON.stringify(headings(text.ko))) problems.push(`${korean}: sections differ from ${english}`)
    const [en, ko] = [inlineCode(body.en), inlineCode(body.ko)]
    const onlyEn = [...en].filter(x => !ko.has(x)), onlyKo = [...ko].filter(x => !en.has(x))
    if (onlyEn.length || onlyKo.length) problems.push(`${korean}: commands or names differ from ${english}: ${[...onlyEn, ...onlyKo].join(' ')}`)
    const versions = t => (t.match(/\b\d+\.\d+\.\d+\b|Ilson-[\w.-]+\.zip/g) ?? []).sort().join(' ')
    if (versions(body.en) !== versions(body.ko)) problems.push(`${korean}: versions differ from ${english}`)
  }
  return problems
}
