import { fail, hash } from './protocol.ts'
import { crc32 } from 'node:zlib'

export type Picture = { type: 'image', mimeType: 'image/png' | 'image/jpeg', data: string }
export type Png = Picture & { mimeType: 'image/png' }
export type ImageMeta = { width: number, height: number, sha256: string, repeated?: true }
const signature = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const end = Buffer.from('0000000049454e44ae426082', 'hex')

// By content, never by name. Only these kinds reach a decoder.
export function isPicture(data: Buffer) {
  const head = data.toString('latin1', 0, 12)
  return head.startsWith('\x89PNG\r\n\x1a\n') || head.startsWith('\xff\xd8\xff') || /^GIF8[79]a/.test(head) ||
    /^RIFF[^]{4}WEBP/.test(head) || head.startsWith('II*\0') || head.startsWith('MM\0*') || /^[^]{4}ftypavi[fs]/.test(head)
}

// An SVG starts with its root element, after at most a declaration, comments and a document type.
// One of them at a time: a single expression would try every way to divide many comments.
export function isDrawing(data: Buffer) {
  const text = data.toString('latin1')
  const part = /(?:\xef\xbb\xbf)?\s*(?:<\?xml[^>]*>|<!--[^]*?-->|<!DOCTYPE\s+svg[^>[]*(?:\[[^\]]*\]\s*)?>|(<svg[\s>/]))/y
  for (let found; (found = part.exec(text));) if (found[1]) return true
  return false
}

function pngSize(bytes: Buffer) {
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

// The frame header follows any tables and names the size.
function jpegSize(bytes: Buffer) {
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff; i += 2 + bytes.readUInt16BE(i + 2)) {
    if (bytes[i + 1]! >= 0xc0 && bytes[i + 1]! <= 0xc2) return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) }
  }
  fail('invalid', 'Malformed JPEG')
}

export function imageMeta(images: readonly Picture[], seen: Set<string>): ImageMeta[] {
  return images.map(item => {
    const bytes = Buffer.from(item.data, 'base64')
    const { width, height } = item.mimeType === 'image/png' ? pngSize(bytes) : jpegSize(bytes)
    const sha256 = hash(bytes)
    const repeated = seen.has(sha256)
    if (repeated) seen.delete(sha256)
    seen.add(sha256)
    if (seen.size > 64) seen.delete(seen.keys().next().value!)
    return { width, height, sha256, ...(repeated && { repeated: true as const }) }
  })
}

function checkPng(bytes: Buffer) {
  let pixels = false
  for (let i = 8; i < bytes.length;) {
    if (i + 12 > bytes.length) fail('invalid', 'Truncated PNG chunk')
    const at = i + 8 + bytes.readUInt32BE(i)
    if (at + 4 > bytes.length || crc32(bytes.subarray(i + 4, at)) !== bytes.readUInt32BE(at)) {
      fail('invalid', 'Invalid PNG chunk')
    }
    const type = bytes.toString('latin1', i + 4, i + 8)
    if ((type === 'IHDR' && i !== 8) || (type === 'IEND' && at + 4 !== bytes.length)) fail('invalid', 'Invalid PNG order')
    if (type === 'IDAT' && at > i + 8) pixels = true
    i = at + 4
  }
  if (!pixels) fail('invalid', 'No PNG image data')
}

type Block = { type: string, mimeType?: string, data?: string }
// Separate from the JSON answer budget. Check framing, canonical base64 and
// dimensions without decoding pixels or passing any server metadata through.
export function pictureBlocks(items: readonly Block[], budget = 1024 * 1024): Picture[] {
  const images: Picture[] = []
  let left = budget
  for (const { type, mimeType, data } of items) {
    if (type !== 'image') continue
    const png = mimeType === 'image/png'
    if ((!png && mimeType !== 'image/jpeg') || typeof data !== 'string') fail('unsupported', 'Expected PNG or JPEG image')
    if (images.length >= 4 || (left -= data.length) < 0) fail('too_large', 'Image count or byte budget exceeded')
    const bytes = Buffer.from(data, 'base64')
    const framed = png ? bytes.length >= 57 && bytes.subarray(0, 16).equals(signature) && bytes.subarray(-12).equals(end)
      : bytes.length >= 57 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9
    if (!framed || bytes.toString('base64') !== data) fail('invalid', png ? 'Malformed PNG' : 'Malformed JPEG')
    const { width: w, height: h } = png ? pngSize(bytes) : jpegSize(bytes)
    if (!w || !h || w > 8192 || h > 8192 || w * h > 16777216) fail('too_large', 'Invalid or oversized image dimensions')
    if (png) checkPng(bytes)
    images.push({ type: 'image', mimeType, data })
  }
  return images
}

// A registered MCP server is approved for PNG alone.
export function pngBlocks(items: readonly Block[], budget?: number) {
  if (items.some(item => item.type === 'image' && item.mimeType !== 'image/png')) fail('unsupported', 'Expected PNG image')
  return pictureBlocks(items, budget) as Png[]
}

// Only decode explicitly approved catalog PNGs, in the bridge process. Keep
// text and the final bridge envelope under the original 1 MiB transport cap.
export async function fitPngs(images: Png[], maxEdge: number, budget: number) {
  if (!images.length) return
  const share = Math.floor(Math.min(768 * 1024, budget) / images.length)
  for (const item of images) {
    const bytes = Buffer.from(item.data, 'base64')
    let edge = Math.min(maxEdge, Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20)))
    if (bytes.readUInt32BE(16) <= edge && bytes.readUInt32BE(20) <= edge && item.data.length <= share) continue
    const { default: sharp } = await import('sharp')
    for (;;) {
      const resized = await sharp(bytes, { limitInputPixels: 16777216, failOn: 'warning' })
        .resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).png().toBuffer()
      const n = 4 * Math.ceil(resized.length / 3)
      if (n <= share) {
        item.data = resized.toString('base64')
        break
      }
      if (edge <= 128) fail('too_large', 'PNG cannot fit the reply')
      edge = Math.max(128, Math.floor(edge * Math.min(0.8, 0.92 * Math.sqrt(Math.max(0, share) / n))))
    }
  }
}
