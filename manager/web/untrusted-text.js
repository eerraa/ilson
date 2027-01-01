// Make invisible characters visible in untrusted text. Command arguments show CR too;
// instruction files may use ordinary CRLF line endings.
import { T } from './i18n.js'
import { h } from './dom.js'

const HIDDEN_RANGES = [[0x0, 0x8], [0xB, 0xC], [0xE, 0x1F], [0x7F, 0x9F], [0xAD, 0xAD], [0x34F, 0x34F], [0x61C, 0x61C], [0x115F, 0x1160], [0x17B4, 0x17B5],
  [0x180B, 0x180F], [0x200B, 0x200F], [0x2028, 0x202E], [0x2060, 0x206F], [0x3164, 0x3164], [0xFE00, 0xFE0F], [0xFEFF, 0xFEFF], [0xFFA0, 0xFFA0],
  [0xFFF9, 0xFFFB], [0xE0000, 0xE007F]]
const BIDI_RANGES = [[0x61C, 0x61C], [0x200E, 0x200F], [0x202A, 0x202E], [0x2066, 0x2069]]
const escape = n => '\\u{' + n.toString(16) + '}'
const charClass = (ranges, flags) => new RegExp('[' + ranges.map(([a, b]) => a === b ? escape(a) : escape(a) + '-' + escape(b)).join('') + ']', flags)
const BIDI = charClass(BIDI_RANGES, 'u')
const hex = c => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')

// Each reader deliberately chooses whether CR (U+000D) is an invisible-character warning.
export function untrustedText({ showCarriageReturn = false } = {}) {
  const HIDDEN = charClass(showCarriageReturn ? [...HIDDEN_RANGES, [0xD, 0xD]] : HIDDEN_RANGES, 'gu')
  function marked(text) {
    const out = []
    let at = 0
    for (const m of text.matchAll(HIDDEN)) {
      if (m.index > at) out.push(text.slice(at, m.index))
      out.push(h('mark', { title: T('보이지 않는 문자', 'Invisible character') }, '⟨' + hex(m[0]) + '⟩'))
      at = m.index + m[0].length
    }
    if (at < text.length) out.push(text.slice(at))
    return out
  }
  const hiddenCount = text => (text.match(HIDDEN) ?? []).length
  return { marked, hiddenCount, hasBidi: text => BIDI.test(text) }
}
