import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { completeEnd } from './job-log.ts'

// Windows programs write to a pipe in the system code page. On these PCs that is not UTF-8, and one page serves
// both consoles and programs, so a line that is not UTF-8 can be read with it.
const labels: Record<string, string> = { 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' }
let system: string | null | undefined
type Decoder = InstanceType<typeof TextDecoder> | Korean | null

// Code page 949. Node knows only the 2,350 syllables of EUC-KR. The other 8,822 fill, in Unicode order, the cells that EUC-KR
// leaves free, and Microsoft added € and ®: without them one name such as 네일샾.txt would leave its whole line unreadable.
export class Korean {
  private static table?: string[]
  private lead = -1
  private static cells() {
    if (this.table) return this.table
    const table: string[] = [], strict = new TextDecoder('euc-kr', { fatal: true }), known = new Set<string>()
    for (let a = 0xa1; a <= 0xfe; a++) for (let b = 0xa1; b <= 0xfe; b++) {
      try { known.add(table[a << 8 | b] = strict.decode(Uint8Array.of(a, b))) } catch { /* Not used. */ }
    }
    table[0xa2e6] = '€'
    table[0xa2e7] = '®'
    let next = 0xac00
    for (let a = 0x81; a <= 0xc6; a++) for (let b = 0x41; b <= (a <= 0xa0 ? 0xfe : 0xa0); b++) {
      if (b > 0x5a && b < 0x61 || b > 0x7a && b < 0x81) continue
      while (known.has(String.fromCharCode(next))) next++
      if (next > 0xd7a3) break
      table[a << 8 | b] = String.fromCharCode(next++)
    }
    return this.table = table
  }
  // As a TextDecoder that refuses what it does not know. With stream a lead byte at the end waits for the next part.
  decode(data: Uint8Array, { stream = false } = {}) {
    const table = Korean.cells()
    let text = ''
    for (const byte of data) {
      if (this.lead >= 0) {
        const char = table[this.lead << 8 | byte]
        this.lead = -1
        if (char === undefined) throw new TypeError('Not code page 949')
        text += char
      } else if (byte < 128) text += String.fromCharCode(byte)
      else this.lead = byte
    }
    if (!stream && this.lead >= 0) {
      this.lead = -1
      throw new TypeError('Unfinished character')
    }
    return text
  }
}
// Asked for only once a program has written such a line.
function systemText(): Decoder {
  if (system === undefined) {
    system = null
    try {
      const found = execFileSync(join(process.env.SystemRoot!, 'System32/reg.exe'),
        ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })
      system = labels[/REG_SZ\s+(\d+)/.exec(found)?.[1] ?? ''] ?? null
    } catch { /* The bytes stay as they are. */ }
  }
  return system === 'euc-kr' ? new Korean() : system ? new TextDecoder(system, { fatal: true }) : null
}

const empty = Buffer.alloc(0)
const limit = 65536
const unusable = /[\u0080-\u009f\ue000-\uf8ff]/
const utf16 = new TextDecoder('utf-16le')

// Each line independently prefers UTF-8. Chunk boundaries are not encoding boundaries.
export class ConsoleText {
  private held: Buffer = empty // the end of the input, as long as its encoding is open
  private fresh = true // nothing of this line has been passed on
  private raw = false // the rest of this line passes as it is
  private partial: Buffer = empty
  decoder: () => Decoder

  constructor(decoder = systemText) { this.decoder = decoder }

  // Nothing if it cannot be in the system encoding. The last character of an open line may be unfinished.
  private decode(data: Buffer, open = false) {
    if (data.includes(0)) return
    try {
      const text = this.decoder()?.decode(data, { stream: open })
      if (text !== undefined && !unusable.test(text)) return Buffer.from(text)
    } catch { /* It is not. */ }
  }

  private text(data: Buffer) {
    return isUtf8(data) && !data.includes(0) ? data : this.decode(data)
  }

  // wsl.exe, cmd.exe /u and some other programs write UTF-16LE. Only a whole line is taken for it: one with CR and LF of two
  // bytes each at the end. Tells where it ends: 0 if it is none, -1 if that is open. Only the bytes count, not their chunks.
  private wideEnd(data: Buffer, start: number) {
    // Four ASCII characters, or ESC and three for a color, are narrow text. In UTF-16 they would be two ideographs.
    if (/^[\x1b -~]{4}/.test(data.toString('latin1', start, start + 4))) return 0
    const stop = Math.min(data.length, start + limit)
    for (let i = start, line = start; i < stop; i += 2) {
      const unit = data[i]! + 256 * (data[i + 1] ?? 1) // The second byte may still be missing.
      if (unit === 10) return i > start && data.readUInt16LE(i - 2) === 13 ? i + 2 : 0
      // No text has NUL, U+0A00 is a line end one byte off, and U+Exxx is for private use: Korean in UTF-8 looks like that.
      if (!unit || unit === 0xa00 || unit >> 12 === 14) return 0
      // A line feed ends a line that reads as narrow text. After anything else it is half of a letter, as in all of Gujarati.
      // As the first half, as in 上, 젊 and ช, it may also follow bytes that only look like text.
      const feed = unit >> 8 === 10 ? i + 1 : i
      if (line < 0 || data[feed] !== 10) continue
      line = this.text(data.subarray(line, feed)) ? feed + 1 : -1
      if (line > 0 && (feed > i || i - start > 1024)) return 0
    }
    return stop < data.length ? 0 : -1
  }

  // With read, what is held back passes as narrow text. Only an open line that may be in the system encoding stays.
  push(chunk: Buffer, read = false) {
    const data = this.held.length ? Buffer.concat([this.held, chunk]) : chunk, parts: Buffer[] = []
    let start = 0
    for (let next = 0; start < data.length; start = next) {
      if (this.fresh && !read) {
        next = this.wideEnd(data, start)
        if (next < 0) break
        if (next) {
          parts.push(Buffer.from(utf16.decode(data.subarray(start, next))))
          continue
        }
      }
      next = start
      if (!this.raw) while (next < data.length && data[next]! < 128 && data[next]) if (data[next++] === 10) break
      if (next > start) parts.push(data.subarray(start, next))
      else {
        // A progress line that is written over ends each step with CR, which is part of no character. Waiting for
        // its LF would keep all of it back while the program runs.
        while (next < data.length && data[next] !== 10 && data[next] !== 13) next++
        const ended = next < data.length
        if (ended) next++
        const part = data.subarray(start, next)
        const raw = this.raw || part.length > limit
        // If the system encoding is already impossible, the rest of an open line passes verbatim now.
        if (!ended && !raw && this.decode(part, true)) break
        parts.push(ended && !raw && this.text(part) || part)
        this.raw = !ended
      }
      this.fresh = data[next - 1] === 10
    }
    this.held = Buffer.from(data.subarray(start))
    const output = parts.length === 1 ? parts[0]! : Buffer.concat(parts)
    if (!output.length) return empty
    // A live log never publishes half of a UTF-8 character, even on a raw line.
    const result = this.partial.length ? Buffer.concat([this.partial, output]) : output
    const end = completeEnd(result)
    this.partial = end === result.length ? empty : Buffer.from(result.subarray(end))
    return result.subarray(0, end)
  }

  // A reader of the running program does not wait for what may be narrow text.
  show() {
    return this.held.includes(0) ? empty : this.push(empty, true)
  }

  end() {
    const shown = this.push(empty, true)
    return Buffer.concat([shown, this.partial, this.text(this.held) ?? this.held])
  }
}
