import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { hash } from '../../src/worker/protocol.ts'
import { fixture } from './fixture.ts'

const red = { r: 220, g: 30, b: 30 }, blue = { r: 30, g: 60, b: 210 }
const plain = (width: number, height: number, background: object) => sharp({ create: { width, height, channels: 3, background } })
// Red, with a blue patch of 40 by 20 pixels at 100, 50.
const patched = async (width = 300, height = 200) => plain(width, height, red)
  .composite([{ input: await plain(40, 20, blue).png().toBuffer(), left: 100, top: 50 }])
const near = (a: number[], b: { r: number, g: number, b: number }) => [b.r, b.g, b.b].every((v, i) => Math.abs(v - a[i]!) < 12)

async function shown(message: Record<string, any>) {
  assert.equal(message.ok, true, JSON.stringify(message.error))
  assert.equal(message.images.length, 1)
  const [{ type, mimeType, data }] = message.images
  assert.equal(type, 'image')
  assert.doesNotMatch(JSON.stringify(message.result), /data|base64/)
  const bytes = Buffer.from(data, 'base64')
  const { data: pixels, info } = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual(message.result.shown, { width: info.width, height: info.height })
  const at = (x: number, y: number) => [...pixels.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)]
  return { ...message.result as any, mimeType, bytes, at, metadata: await sharp(bytes).metadata() }
}

test('a picture is shown whole, and a part of it enlarged at the same coordinates', async t => {
  const f = fixture(t), w = await f.start()
  mkdirSync(join(f.root, 'renders'))
  const file = await (await patched()).png().toBuffer()
  writeFileSync(join(f.root, 'renders', 'part.png'), file)
  const view = async (args = {}) => shown(await w.call('pc_view', { path: 'renders/part.png', ...args }))

  const whole = await view()
  assert.deepEqual([whole.width, whole.height, whole.shown.width, whole.region, whole.transparent], [300, 200, 300, undefined, undefined])
  assert.equal(whole.version, hash(file))
  assert.equal(whole.mimeType, 'image/png')
  assert.ok(near(whole.at(120, 60), blue) && near(whole.at(90, 60), red))

  const part = await view({ x: 100, y: 50, width: 40, height: 20 })
  assert.deepEqual(part.region, { x: 100, y: 50, width: 40, height: 20 })
  assert.deepEqual(part.shown, { width: 1600, height: 800 })
  assert.ok(near(part.at(20, 20), blue) && near(part.at(1580, 780), blue))
  // The rest of the picture on that side. A size past the edge is cut to the picture, and a fraction is rounded.
  assert.deepEqual((await view({ x: 250.4 })).region, { x: 250, y: 0, width: 50, height: 200 })
  assert.deepEqual((await view({ x: 290, y: 190, width: 500, height: 500 })).region, { x: 290, y: 190, width: 10, height: 10 })
  assert.match((await w.error('pc_view', { path: 'renders/part.png', x: 300 }, 'invalid')).message, /300 by 200/)
  await w.error('pc_view', { path: 'renders/part.png', width: 0 }, 'invalid')
  await w.error('pc_view', { file: 'renders/part.png' }, 'invalid')
})

test('a large render shrinks without loss, and a noisy one becomes a JPEG instead of a small picture', async t => {
  const f = fixture(t), w = await f.start()
  writeFileSync(join(f.root, 'wide.png'), await (await patched(4000, 1000)).png().toBuffer())
  const wide = await shown(await w.call('pc_view', { path: 'wide.png' }))
  assert.deepEqual([wide.width, wide.height, wide.shown, wide.mimeType], [4000, 1000, { width: 1600, height: 400 }, 'image/png'])
  // Film grain on a gradient: far too large for a PNG of this size.
  const width = 2400, height = 1800, pixels = randomBytes(width * height * 3)
  for (let i = 0; i < pixels.length; i++) pixels[i] = 60 + Math.floor(i / pixels.length * 120) + (pixels[i]! >> 4)
  writeFileSync(join(f.root, 'photo.jpg'), await sharp(pixels, { raw: { width, height, channels: 3 } })
    .withExif({ IFD0: { Copyright: 'private owner' } }).jpeg({ quality: 97 }).toBuffer())
  const photo = await shown(await w.call('pc_view', { path: 'photo.jpg' }))
  assert.equal(photo.mimeType, 'image/jpeg')
  assert.ok(photo.shown.width >= 1000, JSON.stringify(photo.shown))
  assert.ok(photo.bytes.toString('base64').length <= 768 * 1024)
  assert.equal(photo.metadata.exif, undefined)
  assert.doesNotMatch(photo.bytes.toString('latin1'), /private owner/)
})

test('a photo is shown upright, and clear areas are named', async t => {
  const f = fixture(t), w = await f.start()
  // Stored lying on its side: the blue patch of the upright picture is at 130, 100.
  writeFileSync(join(f.root, 'phone.jpg'), await (await patched()).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer())
  const phone = await shown(await w.call('pc_view', { path: 'phone.jpg' }))
  assert.deepEqual([phone.width, phone.height, phone.shown], [200, 300, { width: 200, height: 300 }])
  assert.ok(near(phone.at(140, 120), blue) && near(phone.at(100, 60), red))
  const part = await shown(await w.call('pc_view', { path: 'phone.jpg', x: 132, y: 102, width: 16, height: 36 }))
  assert.ok(near(part.at(5, 5), blue) && near(part.at(part.shown.width - 5, part.shown.height - 5), blue))

  const clear = { r: 0, g: 0, b: 0, alpha: 0 }
  writeFileSync(join(f.root, 'cutout.png'), await (await patched()).extend({ left: 50, background: clear }).png().toBuffer())
  writeFileSync(join(f.root, 'opaque.png'), await (await patched()).ensureAlpha().png().toBuffer())
  const cutout = await shown(await w.call('pc_view', { path: 'cutout.png' }))
  assert.equal(cutout.transparent, true)
  assert.deepEqual([cutout.at(10, 10), near(cutout.at(60, 10), red)], [[255, 255, 255], true])
  assert.equal((await shown(await w.call('pc_view', { path: 'opaque.png' }))).transparent, undefined)
})

test('pictures are known by content: common kinds open, everything else says what to do', async t => {
  const f = fixture(t), w = await f.start()
  const picture = await patched(), png = await picture.clone().png().toBuffer()
  const kinds = { jpg: picture.clone().jpeg(), webp: picture.clone().webp(), gif: picture.clone().gif(), avif: picture.clone().avif({ effort: 0 }),
    tiff: picture.clone().tiff(), deep: picture.clone().toColourspace('rgb16').png(), gray: picture.clone().grayscale().png() }
  for (const [name, file] of Object.entries(kinds)) {
    writeFileSync(join(f.root, name + '.bin'), await file.toBuffer())
    const seen = await shown(await w.call('pc_view', { path: name + '.bin' }))
    assert.deepEqual([seen.width, seen.height], [300, 200], name)
    if (name !== 'gray') assert.ok(near(seen.at(120, 60), blue) && near(seen.at(20, 20), red), name)
  }
  writeFileSync(join(f.root, 'notes.png'), 'only text')
  writeFileSync(join(f.root, 'page.svg'), '<html><svg></svg></html>')
  for (const path of ['page.svg', 'notes.png'])
    assert.match((await w.error('pc_view', { path }, 'unsupported')).message, /Convert it with a command/)
  writeFileSync(join(f.root, 'half.png'), png.subarray(0, png.length / 2))
  assert.match((await w.error('pc_view', { path: 'half.png' }, 'invalid')).message, /finished writing/)
  // More pixels than the limit, in a header that promises them.
  const bomb = Buffer.from(png)
  bomb.writeUInt32BE(60_000, 16)
  bomb.writeUInt32BE(60_000, 20)
  writeFileSync(join(f.root, 'bomb.png'), bomb)
  assert.ok(['too_large', 'invalid'].includes((await w.call('pc_view', { path: 'bomb.png' })).error.code))
  await w.error('pc_view', { path: 'missing.png' }, 'not_found')
  await w.error('pc_view', { path: '.' }, 'invalid')
  await w.error('pc_view', { path: '../outside.png' }, 'refused_path')
  // A text reader names the right tool.
  writeFileSync(join(f.root, 'part.png'), png)
  assert.match((await w.error('pc_read', { path: 'part.png' }, 'not_text')).message, /pc_view/)
  // The worker still answers after all of these.
  assert.equal((await w.ok('pc_read', { path: 'notes.png' })).text, 'only text')
})

test('an SVG is drawn sharply, whole and enlarged, and reaches no other file', async t => {
  const f = fixture(t), w = await f.start(), svg = (body: string, size = 'width="30" height="20"') =>
    '<?xml version="1.0"?>\n<!-- made by a script -->\n<svg xmlns="http://www.w3.org/2000/svg" ' + size + '>' + body + '</svg>'
  writeFileSync(join(f.root, 'red.png'), await sharp({ create: { width: 30, height: 20, channels: 3, background: 'rgb(220,30,30)' } }).png().toBuffer())
  writeFileSync(join(f.root, 'drawing.svg'), svg('<rect width="15" height="20" fill="rgb(220,30,30)"/><rect x="15" width="15" height="20" fill="rgb(30,60,210)"/>'))
  const whole = await shown(await w.call('pc_view', { path: 'drawing.svg' }))
  assert.deepEqual([whole.width, whole.height, whole.shown.width], [30, 20, 1600])
  assert.ok(near(whole.at(790, 500), red) && near(whole.at(810, 500), blue))
  const part = await shown(await w.call('pc_view', { path: 'drawing.svg', x: 14, y: 5, width: 2, height: 2 }))
  assert.ok(near(part.at(780, 800), red) && near(part.at(820, 800), blue))
  writeFileSync(join(f.root, 'linked.svg'), svg('<image href="red.png" width="30" height="20"/><image href="file:///' + join(f.root, 'red.png').replaceAll('\\', '/') + '" width="30" height="20"/>'))
  const linked = await shown(await w.call('pc_view', { path: 'linked.svg' }))
  assert.ok(near(linked.at(800, 500), { r: 255, g: 255, b: 255 }))
  writeFileSync(join(f.root, 'box.svg'), svg('<rect width="4000" height="1000" fill="rgb(30,60,210)"/>', 'viewBox="0 0 4000 1000"'))
  assert.ok(near((await shown(await w.call('pc_view', { path: 'box.svg' }))).at(100, 100), blue))
  writeFileSync(join(f.root, 'broken.svg'), svg('<rect'))
  assert.match((await w.error('pc_view', { path: 'broken.svg' }, 'invalid')).message, /cannot be drawn/)
})

test('a long thin SVG is shown whole, and one with long or many comments first is known', async t => {
  const f = fixture(t), w = await f.start(), svg = (width: number, height: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="rgb(30,60,210)"/></svg>`
  for (const [width, height] of [[20000, 1], [1, 20000], [20000, 2], [16000, 14], [200000, 300]] as const) {
    writeFileSync(join(f.root, 'thin.svg'), svg(width, height))
    const thin = await shown(await w.call('pc_view', { path: 'thin.svg' }))
    assert.deepEqual([thin.width, thin.height, Math.max(thin.shown.width, thin.shown.height)], [width, height, 1600])
    assert.ok(near(width > height ? thin.at(5, 0) : thin.at(0, 5), blue), width + ' by ' + height)
  }
  const comments = '<!-- a -->\n'.repeat(40)
  writeFileSync(join(f.root, 'noted.svg'), '<?xml version="1.0"?>\n<!-- ' + '가'.repeat(20000) + ' -->\n' + comments + svg(30, 20))
  assert.equal((await shown(await w.call('pc_view', { path: 'noted.svg' }))).width, 30)
  writeFileSync(join(f.root, 'page.svg'), comments + '<html>' + svg(30, 20) + '</html>')
  await w.error('pc_view', { path: 'page.svg' }, 'unsupported')
})

test('parallel views keep their own pictures', async t => {
  const f = fixture(t), w = await f.start()
  const sizes = [120, 240, 360, 480]
  for (const size of sizes) writeFileSync(join(f.root, size + '.png'), await plain(size, 50, red).png().toBuffer())
  const seen = await Promise.all(sizes.map(async size => shown(await w.call('pc_view', { path: size + '.png' }))))
  assert.deepEqual(seen.map(s => s.width), sizes)
})
