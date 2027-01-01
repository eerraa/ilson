import { loadBytes } from './files.ts'
import { isDrawing, isPicture } from './images.ts'
import { locate, walkPlace } from './paths.ts'
import { fail } from './protocol.ts'
import type { Args, Call, Config, Result } from './protocol.ts'

const fileLimit = 64 * 1024 * 1024
const pixelLimit = 120_000_000
// Models see a picture of this size without shrinking it once more.
const longestEdge = 1600
// Base64. A script can show four pictures within its budget of 1 MiB.
const budgets = { direct: 768 * 1024, script: 256 * 1024 }

// Three pictures at a time, whatever the number of parallel calls: a large one takes much memory.
const lanes: Promise<unknown>[] = [Promise.resolve(), Promise.resolve(), Promise.resolve()]
let turn = 0
export function view(config: Config, args: Args<'pc_view'>, call: Call): Promise<Result> {
  const lane = turn++ % lanes.length
  const drawn = lanes[lane]!.then(() => draw(config, args, call))
  lanes[lane] = drawn.catch(() => {})
  return drawn
}

async function draw(config: Config, { path, ...asked }: Args<'pc_view'>, call: Call): Promise<Result> {
  call.check()
  const { version, data } = loadBytes(walkPlace(locate(config, path)), fileLimit)
  const drawing = isDrawing(data)
  if (!drawing && !isPicture(data)) fail('unsupported', 'Not a PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG picture. Convert it with a command first')
  const { default: sharp } = await import('sharp')
  sharp.concurrency(2)
  sharp.cache(false)
  const open = (density?: number) => sharp(data, { limitInputPixels: pixelLimit, failOn: 'error', autoOrient: true, ...(density && { density }) })
    .timeout({ seconds: Math.max(1, Math.ceil(call.left() / 1000)) })
  try {
    const { width, height } = (await open().metadata()).autoOrient
    if (width * height > pixelLimit) fail('too_large', 'Picture exceeds ' + pixelLimit + ' pixels')
    const zoomed = Object.values(asked).some(v => v !== undefined)
    const x = Math.round(asked.x ?? 0), y = Math.round(asked.y ?? 0)
    if (x >= width || y >= height) fail('invalid', 'The region starts outside the picture, which is ' + width + ' by ' + height + ' pixels')
    const within = (length: number | undefined, room: number) => Math.min(room, Math.max(1, Math.round(length ?? room)))
    const region = { x, y, width: within(asked.width, width - x), height: within(asked.height, height - y) }
    const scale = longestEdge / Math.max(region.width, region.height)
    let part = open()
    if (drawing) {
      // Lines stay sharp at any size: draw the whole at the wanted scale, then cut the region out.
      let wanted = Math.min(scale, 1000, 0.99 * Math.sqrt(pixelLimit / (width * height)))
      // A few pixels have to be whole ones: rounded, they leave margins, and none at all is an error. So is a density below 1.
      const short = Math.min(width, height)
      if (short * wanted < 16) wanted = Math.ceil(short * Math.max(wanted, 1 / 72)) / short
      const sized = await open(72 * wanted).metadata()
      const across = sized.width / width, down = sized.height / height
      const left = Math.min(sized.width - 1, Math.floor(region.x * across)), top = Math.min(sized.height - 1, Math.floor(region.y * down))
      part = open(72 * wanted).extract({ left, top, width: Math.min(sized.width - left, Math.max(1, Math.round(region.width * across))),
        height: Math.min(sized.height - top, Math.max(1, Math.round(region.height * down))) })
    } else if (zoomed) part = part.extract({ left: x, top: y, width: region.width, height: region.height })
    if (zoomed || scale < 1 || drawing) {
      const scaled = (length: number) => Math.max(1, Math.round(length * scale))
      part = part.resize(scaled(region.width), scaled(region.height), { fit: 'fill' })
    }
    const { data: pixels, info } = await part.toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
    call.check()
    let clear = false
    if (info.channels === 4) for (let i = 3; i < pixels.length && !clear; i += 4) clear = pixels[i]! < 255

    const raw = { width: info.width, height: info.height, channels: info.channels }
    const flat = () => sharp(pixels, { raw }).flatten({ background: '#fff' })
    const budget = call.index === undefined ? budgets.direct : budgets.script
    const tooBig = (bytes: Buffer) => 4 * Math.ceil(bytes.length / 3) > budget
    let mimeType: 'image/png' | 'image/jpeg' = 'image/png'
    let shown = await flat().png().toBuffer({ resolveWithObject: true })
    // Lossless when it fits. A photo or a noisy render keeps its size and becomes a good JPEG first.
    for (let quality = 92, edge = longestEdge; tooBig(shown.data); quality > 80 ? quality -= 6 : edge = Math.floor(edge * 0.8)) {
      mimeType = 'image/jpeg'
      shown = await flat().resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true })
    }
    call.check()
    call.images = [{ type: 'image', mimeType, data: shown.data.toString('base64') }]
    return { version, width, height, ...(zoomed && { region }),
      shown: { width: shown.info.width, height: shown.info.height }, ...(clear && { transparent: true }) }
  } catch (e) {
    if (!(e instanceof Error)) throw e
    if (/^timeout/.test(e.message)) fail('deadline', 'The picture takes too long. Make a smaller copy with a command')
    if (/pixel limit/.test(e.message)) fail('too_large', 'Picture exceeds ' + pixelLimit + ' pixels')
    fail('invalid', drawing ? 'This SVG cannot be drawn: ' + e.message.replace(/^.*?XML parse error: /s, '').replace(/\s+/g, ' ').slice(0, 200) :
      'Damaged or unfinished picture. Check that the program has finished writing it')
  }
}
