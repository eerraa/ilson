import { fail } from './protocol.ts'
import { crc32 } from 'node:zlib'

export type Png = { type: 'image', mimeType: 'image/png', data: string }
const signature = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const end = Buffer.from('0000000049454e44ae426082', 'hex')

// Separate from the JSON answer budget. Check framing, canonical base64 and
// dimensions without decoding pixels or passing any server metadata through.
export function pngBlocks(items: readonly { type: string, mimeType?: string, data?: string }[], budget = 1024 * 1024): Png[] {
  const images: Png[] = []
  let left = budget
  for (const item of items) {
    if (item.type !== 'image') continue
    if (item.mimeType !== 'image/png' || typeof item.data !== 'string') fail('unsupported', 'Expected PNG image')
    if (images.length >= 4 || (left -= item.data.length) < 0) fail('too_large', 'Image count or byte budget exceeded')
    const bytes = Buffer.from(item.data, 'base64')
    if (bytes.length < 57 || !bytes.subarray(0,16).equals(signature) || !bytes.subarray(-12).equals(end) ||
        bytes.toString('base64') !== item.data) fail('invalid', 'Malformed PNG')
    const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20)
    if (!w || !h || w > 8192 || h > 8192 || w * h > 16777216) fail('too_large', 'Invalid or oversized image dimensions')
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
    images.push({ type: 'image', mimeType: 'image/png', data: item.data })
  }
  return images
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
