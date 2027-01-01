import { fail } from './protocol.ts'

// Both dialects share wildcards. Only a query can produce a whole character
// class token; the ignore tokenizer passes a lone '[' or ']' as a literal.
function globToken(token: string) {
  switch (token) {
    case '**/': return '(?:.*/)?'
    case '**': return '.*'
    case '*': return '[^/]*'
    case '?': return '[^/]'
    default: return token.startsWith('[') && token.length > 1 ? '(?!/)' + token : '\\' + token
  }
}

export function ignoreGlob(pattern: string) {
  if (pattern.length > 2048) fail('invalid', 'Pattern too long')
  const path = pattern.includes('/')
  // As in Git, several stars cross folders only as a whole part of a path. Git first cuts off
  // what stands before the first wildcard, so the stars of a**/b do so too.
  const source = pattern.replace(/^\//, '').replace(/(?<=^[^*?]*|\/)\*{2,}(\/|$)|\*+|[?.+^$()[\]{}|\\]/g,
    (token, end) => globToken(path && end !== undefined ? '**' + end : token[0]!))
  return new RegExp((path ? '^' : '(?:^|/)') + source + '$', 'iu')
}

// Query patterns only. The .gitignore subset has separate, deliberately narrower syntax.
export function fileGlob(input: string, field: 'pattern' | 'glob') {
  function invalid(at: number, reason: string): never {
    fail('invalid', field + ' at character ' + (at + 1) + ' — ' + reason)
  }
  if (input.length > 2048) invalid(2048, 'maximum length is 2048 UTF-16 units')
  // pi core/tools/find.ts and grep.ts, Windows separators and relative prefixes.
  const pattern = input.replaceAll('\\', '/')
  let i = 0
  while (pattern.startsWith('./', i)) i += 2
  if (pattern.startsWith('!(', i)) invalid(i, 'extended globs are unsupported')
  const exclude = pattern[i] === '!'
  if (exclude) i++
  while (pattern.startsWith('./', i)) i += 2
  const rooted = pattern[i] === '/' && pattern[i + 1] !== '/'
  if (rooted) i++ // existing rooted filter
  const first = i
  if (i === pattern.length || pattern.startsWith('~/', i)) invalid(i, 'expected a relative file glob')

  function sequence(depth: number): string[] {
    let options = ['']
    while (i < pattern.length) {
      const pos = i, c = pattern[i]!
      if (depth && (c === ',' || c === '}')) break
      i++
      if (c === '{') {
        if (depth >= 16) invalid(pos, 'at most 16 nested braces')
        const choices: string[] = []
        for (;;) {
          const start = i
          choices.push(...sequence(depth + 1))
          if (start === i) invalid(i, 'empty brace alternative')
          if (choices.length * options.length > 128) invalid(pos, 'at most 128 expanded patterns')
          if (pattern[i] === '}') break
          if (pattern[i] !== ',') invalid(pos, 'unclosed brace')
          i++
        }
        if (choices.length < 2) invalid(pos, 'use comma-separated brace alternatives')
        i++
        options = options.flatMap(prefix => choices.map(choice => prefix + choice))
        continue
      }
      let token = c
      if (c === '[') {
        // As in Git, a bracket that comes first is a character of the class.
        const end = pattern.indexOf(']', i + (/[!^]/.test(pattern[i] ?? '') ? 2 : 1))
        if (end < 0) invalid(pos, 'unclosed character class')
        const body = pattern.slice(i, end).replace(/^!/, '^').replace(']', '\\x5d')
        if (/\/|\[:/.test(body)) invalid(pos, 'expected a character class without separators or nested classes')
        token = '[' + body + ']'
        try { new RegExp(token, 'u') } catch { invalid(pos, 'invalid character range') }
        i = end + 1
      } else if (c === ']' || c === '}') invalid(pos, 'unmatched ' + c)
      else if (/[:<>"|\x00-\x1f]/.test(c) || ('?*+@!'.includes(c) && pattern[i] === '(')) {
        invalid(pos, 'unsupported glob syntax')
      }
      options = options.map(prefix => prefix + token)
    }
    return options
  }

  const tests = sequence(0).map(option => {
    if (/(^|\/)(?:\.{0,2})(?:\/|$)/.test(option)) invalid(first, 'empty, . or .. component in expanded pattern ' + option.slice(0, 64))
    const source = option.replace(/\[[^\]]+\]|\*\*\/|\*\*|\*|\?|[.+^$()|]/g, globToken)
    return new RegExp((rooted || pattern.slice(first).includes('/') ? '^' : '(?:^|/)') + source + '$', 'isu')
  })
  return (path: string) => tests.some(test => test.test(path)) !== exclude
}
