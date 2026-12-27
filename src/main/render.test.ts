import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, test } from 'vitest'
import {
  colorsOf,
  heic,
  heicWithThumbnail,
  hevcVideo,
  jpeg,
  type Media,
  png,
  tiledHeic,
  video,
} from '../../scripts/fixtures/media.ts'
import { findFfmpeg } from './ffmpeg'
import { type ItemFile, openItemFile } from './item-files'
import { readMediaFacts } from './media-facts'
import { checkPicture, makeLargePicture, makeThumbnail } from './render'
import { Previews } from './video'

/** Each starts a thread or ffmpeg, and Windows runners in CI are sometimes 10 times slower than usual. */
const SLOW = { timeout: 60_000 }
const takenAt = new Date('2023-04-09T07:20:30Z')

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'winnow-render-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

function write(name: string, content: Buffer | string): ItemFile {
  const path = join(root, name)
  writeFileSync(path, content)
  const { size, mtimeMs } = statSync(path)
  return { root, path, size, modifiedAt: Math.floor(mtimeMs) }
}

/** Checks that it is a JPEG with the six colors of the fixtures' pictures where they belong, so whole and upright. */
async function expectPicture(bytes: Buffer, seed: string, size: { width: number | null; height: number | null }) {
  expect(await sharp(bytes).metadata()).toMatchObject({ format: 'jpeg', ...size })
  // Each square becomes one pixel, taken from its middle.
  const { data, info } = await sharp(bytes).resize(30, 20, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
  const colors = Array.from({ length: 6 }, (_, square) => {
    const [x, y] = [(square % 3) * 10 + 5, Math.floor(square / 3) * 10 + 5]
    return [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)]
  }).flat()
  const difference = [...colorsOf(seed)].reduce((sum, value, index) => sum + Math.abs(value - colors[index]!), 0) / 18
  expect(difference, seed).toBeLessThan(12)
}

test.each<[string, () => Promise<Media>]>([
  ['photo.jpg', () => jpeg('jpeg', takenAt)],
  ['photo.png', () => png('png')],
  ['photo.heic', () => heic('heic', takenAt)],
  ['tiled.heic', () => tiledHeic('tiled', takenAt)],
  ['video.mp4', () => video('mp4', 'mp4', takenAt)],
  ['video.mov', () => video('mov', 'mov', takenAt)],
  ['hevc.mov', () => hevcVideo('hevc', takenAt)],
])('makes a thumbnail of the whole picture: %s', SLOW, async (name, make) => {
  const media = await make()
  const seed = name.startsWith('photo') || name.startsWith('video') ? name.split('.')[1]! : name.split('.')[0]!
  const thumbnail = await makeThumbnail(write(name, media.bytes), media.type)
  await expectPicture(thumbnail, seed === 'jpg' ? 'jpeg' : seed, { width: media.width, height: media.height })
})

test('uses the thumbnail in a HEIC for the grid, and the picture itself for viewing', SLOW, async () => {
  const { bytes } = await heicWithThumbnail('whole', 'thumbnail', takenAt)
  const file = write('with-thumbnail.heic', bytes)
  await expectPicture(await makeThumbnail(file, 'photo'), 'thumbnail', { width: 288, height: 192 })
  await expectPicture(await makeLargePicture(file), 'whole', { width: 384, height: 256 })
})

test('goes by what is in a photo, not by its name', SLOW, async () => {
  const media = await heic('misnamed', takenAt)
  await expectPicture(await makeThumbnail(write('misnamed.jpg', media.bytes), 'photo'), 'misnamed', { width: 48, height: 32 })
})

const large = (seed: string, width: number, height: number) =>
  sharp(colorsOf(seed), { raw: { width: 3, height: 2, channels: 3 } }).resize(width, height, { kernel: 'nearest' })

test('makes thumbnails of 320 pixels and large pictures of 2048', SLOW, async () => {
  const photo = write('large.png', await large('large', 3000, 2000).png().toBuffer())
  await expectPicture(await makeThumbnail(photo, 'photo'), 'large', { width: 320, height: 213 })
  await expectPicture(await makeLargePicture(photo), 'large', { width: 2048, height: 1365 })
})

/** A JPEG with a thumbnail in its EXIF, as cameras write it, which sharp can't. */
async function withExifThumbnail(photo: Buffer, thumbnail: Buffer, orientation: number): Promise<Buffer> {
  const tiff = Buffer.alloc(56)
  tiff.write('MM\0*', 'latin1')
  tiff.writeUInt32BE(8, 4)
  const entry = (at: number, tag: number, type: number, value: number) => {
    tiff.writeUInt16BE(tag, at)
    tiff.writeUInt16BE(type, at + 2)
    tiff.writeUInt32BE(1, at + 4)
    if (type === 3) tiff.writeUInt16BE(value, at + 8)
    else tiff.writeUInt32BE(value, at + 8)
  }
  tiff.writeUInt16BE(1, 8)
  entry(10, 0x0112, 3, orientation)
  tiff.writeUInt32BE(26, 22)
  // The second directory is that of the thumbnail.
  tiff.writeUInt16BE(2, 26)
  entry(28, 0x0201, 4, tiff.length)
  entry(40, 0x0202, 4, thumbnail.length)
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, thumbnail])
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0])
  header.writeUInt16BE(exif.length + 2, 4)
  return Promise.resolve(Buffer.concat([header, exif, photo.subarray(2)]))
}

test('uses the thumbnail in the EXIF of a JPEG if it is large enough, turned like the photo', SLOW, async () => {
  const photo = await large('photo', 960, 640).jpeg().toBuffer()
  const thumbnail = await large('thumbnail', 300, 200).jpeg().toBuffer()
  for (let orientation = 1; orientation <= 8; orientation++) {
    const file = write('exif.jpg', await withExifThumbnail(photo, thumbnail, orientation))
    // sharp turns pictures by their EXIF itself, but not the thumbnail in it.
    const turned = sharp(await withExifThumbnail(thumbnail, Buffer.alloc(0), orientation)).autoOrient()
    const expected = await turned.raw().toBuffer({ resolveWithObject: true })
    const made = await sharp(await makeThumbnail(file, 'photo')).raw().toBuffer({ resolveWithObject: true })
    expect([made.info.width, made.info.height], `${orientation}`).toEqual([expected.info.width, expected.info.height])
    const difference = made.data.reduce((sum, value, index) => sum + Math.abs(value - expected.data[index]!), 0)
    expect(difference / made.data.length, `${orientation}`).toBeLessThan(5)
  }
})

test.each([
  ['small', 160, 107],
  ['of another shape', 320, 240],
])('makes its own thumbnail of a JPEG when the one in its EXIF is %s', SLOW, async (_, width, height) => {
  const photo = await large('photo', 960, 640).jpeg().toBuffer()
  const thumbnail = await large('thumbnail', width, height).jpeg().toBuffer()
  const file = write('exif.jpg', await withExifThumbnail(photo, thumbnail, 1))
  await expectPicture(await makeThumbnail(file, 'photo'), 'photo', { width: 320, height: 213 })
})

test('says why a damaged file has no thumbnail, and goes on with the next', SLOW, async () => {
  const cut = ({ bytes }: Media) => bytes.subarray(0, bytes.length - 200)
  const photo = await jpeg('cut', takenAt)
  await expect(makeThumbnail(write('cut.jpg', cut(photo)), 'photo')).rejects.toThrow(/premature end/i)
  await expect(makeThumbnail(write('text.jpg', 'not a photo'), 'photo')).rejects.toThrow('unsupported image format')
  await expect(makeThumbnail(write('text.mp4', 'not a video'), 'video')).rejects.toThrow('Invalid data')
  const tiled = await tiledHeic('tiled', takenAt)
  await expect(makeThumbnail(write('cut.heic', cut(tiled)), 'photo')).rejects.toThrow(/./)
  await expect(makeThumbnail(write('start.heic', tiled.bytes.subarray(0, 300)), 'photo')).rejects.toThrow('libheif')
  await expectPicture(await makeThumbnail(write('whole.heic', tiled.bytes), 'photo'), 'tiled', { width: 192, height: 128 })
})

test('finds the damage in a photo whose own thumbnail is fine', SLOW, async () => {
  const photo = await large('photo', 960, 640).jpeg().toBuffer()
  const thumbnail = await large('thumbnail', 300, 200).jpeg().toBuffer()
  const whole = await withExifThumbnail(photo, thumbnail, 1)
  await checkPicture(write('whole.jpg', whole))
  const cut = write('cut.jpg', whole.subarray(0, whole.length - 200))
  await makeThumbnail(cut, 'photo')
  await expect(checkPicture(cut)).rejects.toThrow(/premature end/i)
})

test('reads no other files than the video itself, whatever it says', SLOW, async () => {
  const clip = write('segment.mov', (await video('segment', 'mov', takenAt)).bytes)
  const segment = join(root, 'segment.ts')
  await promisify(execFile)(await findFfmpeg(), ['-loglevel', 'error', '-i', clip.path, '-c', 'copy', '-f', 'mpegts', segment])
  const playlists = {
    'hls.mp4': '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:0.5,\nsegment.ts\n#EXT-X-ENDLIST\n',
    'concat.mp4': 'ffconcat version 1.0\nfile segment.mov\n',
  }
  const previews = new Previews()
  for (const [name, playlist] of Object.entries(playlists)) {
    const file = write(name, playlist)
    await expect(makeThumbnail(file, 'video'), name).rejects.toThrow('ffmpeg: ')
    await expect(openItemFile(file).then((handle) => previews.start(handle)), name).rejects.toThrow('ffmpeg: ')
    expect(await readMediaFacts(file.path), name).toMatchObject({ width: null, height: null })
  }
  await expectPicture(await makeThumbnail(clip, 'video'), 'segment', { width: 48, height: 32 })
})

test('reads videos in all formats, under any name', SLOW, async () => {
  const clip = write('clip.mov', (await video('formats', 'mov', takenAt)).bytes)
  const mpeg2 = ['-c:v', 'mpeg2video', '-r', '25', '-q:v', '2']
  const formats: Record<string, string[]> = {
    avi: ['-c:v', 'mpeg4', '-q:v', '2'],
    flv: ['-c', 'copy'],
    matroska: ['-c', 'copy'],
    mpeg: mpeg2,
    mpeg2video: mpeg2,
    vob: mpeg2,
    // It has no other sizes than those of television.
    mxf: [...mpeg2, '-s', '720x576'],
    asf: ['-c:v', 'wmv2', '-q:v', '2'],
  }
  // The build for Linux, where Winnow is only developed, crashes on every file of this format.
  if (process.platform !== 'linux') formats.mpegts = ['-c', 'copy']
  const ffmpeg = await findFfmpeg()
  await Promise.all(
    Object.entries(formats).map(async ([format, args]) => {
      const path = join(root, `${format}.mp4`)
      await promisify(execFile)(ffmpeg, ['-loglevel', 'error', '-i', clip.path, ...args, '-f', format, path])
      const { size, mtimeMs } = statSync(path)
      const file = { root, path, size, modifiedAt: Math.floor(mtimeMs) }
      const thumbnail = await makeThumbnail(file, 'video').catch((error: unknown) => {
        throw new Error(`Failed for ${format}`, { cause: error })
      })
      expect((await sharp(thumbnail).metadata()).format, format).toBe('jpeg')
      expect((await readMediaFacts(path)).width, format).toBe(format === 'mxf' ? 720 : 48)
    }),
  )
})

test('no damage to a HEIC does more than fail', { timeout: 120_000 }, async () => {
  const { bytes } = await heicWithThumbnail('whole', 'thumbnail', takenAt)
  // Always the same ones, spread over the file. Its structure is at the start.
  for (let run = 0; run < 60; run++) {
    const damaged = Buffer.from(bytes)
    for (let index = 0; index < 4; index++) {
      damaged[(run * 7919 + index * 104_729) % (run % 2 ? 700 : bytes.length)] = (run * 31 + index * 17) % 256
    }
    await makeThumbnail(write('damaged.heic', damaged), 'photo').catch((error: unknown) => {
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).not.toBe('')
    })
  }
  await expectPicture(await makeThumbnail(write('whole.heic', bytes), 'photo'), 'thumbnail', { width: 288, height: 192 })
})
