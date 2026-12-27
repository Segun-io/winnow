import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { video } from '../../scripts/fixtures/media.ts'
import { parseExifDate, parseVideoSize, readMediaFacts } from './media-facts'

const SLOW = { timeout: 60_000 }

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'winnow-facts-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function file(name: string, content: string | Buffer): string {
  writeFileSync(join(dir, name), content)
  return join(dir, name)
}

const NOTHING = { width: null, height: null, exifCapturedAt: null, containerCapturedAt: null }

test('gives the size a rotated photo is shown in, and its date', SLOW, async () => {
  const image = sharp({ create: { width: 30, height: 20, channels: 3, background: 'red' } }).jpeg()
  const exif = { IFD2: { DateTimeDigitized: '2021:02:03 04:05:06', OffsetTimeDigitized: '-05:00' } }
  const bytes = await image.withMetadata({ orientation: 6 }).withExifMerge(exif).toBuffer()
  expect(await readMediaFacts(file('portrait.jpg', bytes))).toEqual({
    width: 20,
    height: 30,
    exifCapturedAt: Date.parse('2021-02-03T09:05:06Z'),
    containerCapturedAt: null,
  })
})

test('knows nothing about damaged files, RAW sizes and videos without a picture', SLOW, async () => {
  for (const name of ['damaged.jpg', 'damaged.heic', 'damaged.mp4', 'damaged.mov']) {
    expect(await readMediaFacts(file(name, 'not media, whatever its name says')), name).toEqual(NOTHING)
  }
  // Many RAW files are TIFF inside, with the thumbnail first.
  const thumbnail = await sharp({ create: { width: 30, height: 20, channels: 3, background: 'red' } }).tiff().toBuffer()
  expect(await readMediaFacts(file('photo.dng', thumbnail))).toEqual(NOTHING)
})

test('fails for files that are not there', async () => {
  for (const name of ['gone.jpg', 'gone.mp4']) {
    await expect(readMediaFacts(join(dir, name)), name).rejects.toThrow('ENOENT')
  }
})

test('reads the size and date of a video', SLOW, async () => {
  const takenAt = new Date('2020-01-01T00:00:00Z')
  const { bytes, width, height } = await video('facts', 'mov', takenAt)
  const size = { width, height, exifCapturedAt: null }
  expect(await readMediaFacts(file('clip.MOV', bytes))).toEqual({ ...size, containerCapturedAt: takenAt.getTime() })
  expect(await readMediaFacts(file('clip.3GP', bytes))).toEqual({ ...size, containerCapturedAt: takenAt.getTime() })
  // Not looked for in other formats.
  expect(await readMediaFacts(file('clip.mkv', bytes))).toEqual({ ...size, containerCapturedAt: null })
})

test('reads EXIF dates with and without an offset, and not the ones a camera without a clock writes', () => {
  expect(parseExifDate('2023:04:09 07:20:30', '+02:00')).toBe(Date.parse('2023-04-09T05:20:30Z'))
  expect(parseExifDate('2023:04:09 07:20:30', undefined)).toBe(new Date(2023, 3, 9, 7, 20, 30).getTime())
  expect(parseExifDate('2023:04:09 07:20:30', '   :  ')).toBe(new Date(2023, 3, 9, 7, 20, 30).getTime())
  for (const date of ['0000:00:00 00:00:00', '    :  :     :  :  ', '', undefined, 5]) {
    expect(parseExifDate(date, '+00:00')).toBeNull()
  }
})

test('takes no EXIF date that does not exist for another one', () => {
  const impossible = [
    '2023:02:30 10:00:00', '2023:13:01 10:00:00', '2023:00:01 10:00:00', '2023:04:31 10:00:00', '2023:04:00 10:00:00',
    '2023:02:29 10:00:00', '1900:02:29 10:00:00',
    '2023:01:01 25:00:00', '2023:01:01 24:00:00', '2023:01:01 10:60:00', '2023:01:01 10:00:60',
  ]
  for (const date of impossible) {
    for (const offset of [undefined, '+02:00']) expect(parseExifDate(date, offset), date).toBeNull()
  }
  for (const [date, time] of [['2024:02:29', '10:00:00'], ['2000:02:29', '10:00:00'], ['2023:12:31', '23:59:59']] as const) {
    const parsed = Date.parse(`${date.replaceAll(':', '-')}T${time}+02:00`)
    expect(parseExifDate(`${date} ${time}`, '+02:00'), date).toBe(parsed)
  }
})

test('goes on to the other EXIF date if the first does not exist', SLOW, async () => {
  const image = sharp({ create: { width: 3, height: 2, channels: 3, background: 'red' } }).jpeg()
  const dates = { DateTimeOriginal: '2023:02:30 10:00:00', DateTimeDigitized: '2021:02:03 04:05:06' }
  const exif = { IFD2: { ...dates, OffsetTimeOriginal: '+00:00', OffsetTimeDigitized: '+00:00' } }
  const bytes = await image.withExifMerge(exif).toBuffer()
  expect((await readMediaFacts(file('impossible.jpg', bytes))).exifCapturedAt).toBe(Date.parse('2021-02-03T04:05:06Z'))
})

test('reads what ffmpeg says about a rotated video with cover art', () => {
  // The layout of a phone's file, shortened.
  const description = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mov':
  Duration: 00:00:02.50, start: 0.000000, bitrate: 9000 kb/s
  Stream #0:0[0x0]: Video: mjpeg (Baseline), yuvj420p(pc), 160x120, 90k tbr, 90k tbn (attached pic)
  Stream #0:1[0x1](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 96 kb/s (default)
  Stream #0:2[0x2](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 1920x1080, 8900 kb/s, 30 fps (default)
      Side data:
        displaymatrix: rotation of -90.00 degrees
At least one output file must be specified`
  expect(parseVideoSize(description)).toEqual({ width: 1080, height: 1920 })
  expect(parseVideoSize(description.replace('-90.00', '180.00'))).toEqual({ width: 1920, height: 1080 })
  expect(parseVideoSize('clip.mov: Invalid data found when processing input')).toEqual({ width: null, height: null })
})
