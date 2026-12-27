import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { video } from '../../scripts/fixtures/media.ts'
import { hasContainerDate, readContainerDate } from './container-date'

const SLOW = { timeout: 60_000 }

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'winnow-container-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function dateIn(...content: Buffer[]): Promise<number | null> {
  const file = join(dir, 'video.mov')
  writeFileSync(file, Buffer.concat(content))
  return readContainerDate(file)
}

const u32 = (...values: number[]) => Buffer.concat(values.map((value) => {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}))
const u64 = (value: bigint) => {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64BE(value)
  return bytes
}
const text = (value: string) => Buffer.from(value, 'latin1')
const box = (type: string, ...content: Buffer[]) => {
  const all = Buffer.concat(content)
  return Buffer.concat([u32(all.length + 8), text(type), all])
}

/** From https://developer.apple.com/documentation/quicktime-file-format/movie_header_atom: 1904 to 1970, in seconds. */
const TO_1970 = 2_082_844_800
const secondsAt = (date: string) => Date.parse(date) / 1000 + TO_1970
const mvhd = (seconds: number) => box('mvhd', u32(0, seconds, seconds, 600, 0), Buffer.alloc(80))
const FTYP = box('ftyp', text('qt  '), u32(0), text('qt  '))
const HANDLER = box('hdlr', u32(0, 0), text('mdta'), Buffer.alloc(14))

/** The way iPhones write it, with other keys around it. */
function appleMeta(date: string): Buffer {
  const keys = ['com.apple.quicktime.make', 'com.apple.quicktime.creationdate', 'com.apple.quicktime.software']
  const values = ['Apple', date, '16.4']
  return box(
    'meta',
    HANDLER,
    box('keys', u32(0, keys.length), ...keys.map((key) => box('mdta', text(key)))),
    box('ilst', ...values.map((value, index) =>
      box(u32(index + 1).toString('latin1'), box('data', u32(1, 0), text(value))),
    )),
  )
}

const MVHD_DATE = '2023-06-30T12:00:00Z'
const MVHD = mvhd(secondsAt(MVHD_DATE))

test('goes by the extension', () => {
  const videos = ['a.mp4', 'b/A.MOV', 'a.m4v', 'A.M4V', 'a.3gp', 'A.3GP', 'a.3gpp', 'A.3gPP']
  const others = ['a.avi', 'a.mkv', 'a.mts', 'a.insv', 'a.3g', 'mov', '3gp', 'a.mov.jpg']
  expect([...videos, ...others].filter(hasContainerDate)).toEqual(videos)
})

test('reads the date in mvhd, of both versions', async () => {
  expect(await dateIn(FTYP, box('moov', MVHD))).toBe(Date.parse(MVHD_DATE))
  const long = box('mvhd', u32(0x01000000), u64(BigInt(secondsAt(MVHD_DATE))), Buffer.alloc(96))
  expect(await dateIn(FTYP, box('moov', long))).toBe(Date.parse(MVHD_DATE))
  // Past what fits in a signed number, from 1972 on.
  expect(await dateIn(FTYP, box('moov', mvhd(secondsAt('2024-02-29T23:59:59Z'))))).toBe(Date.parse('2024-02-29T23:59:59Z'))
})

test.each([
  { name: 'phone.3gp', brand: '3gp4' },
  { name: 'film.m4v', brand: 'M4V ' },
])('reads the date in mvhd of $name, of brand "$brand"', async ({ name, brand }) => {
  const file = join(dir, name)
  const ftyp = box('ftyp', text(brand), u32(0), text(brand), text('isom'))
  writeFileSync(file, Buffer.concat([ftyp, box('mdat', Buffer.alloc(10)), box('moov', MVHD)]))
  expect(await readContainerDate(file)).toBe(Date.parse(MVHD_DATE))
})

test("prefers Apple's date, with its offset", async () => {
  const dates = {
    '2023-04-09T09:20:30+0200': '2023-04-09T07:20:30Z',
    '2023-04-09T09:20:30-0330': '2023-04-09T12:50:30Z',
    '2023-04-09T09:20:30+02:00': '2023-04-09T07:20:30Z',
    '2023-04-09T09:20:30Z': '2023-04-09T09:20:30Z',
    '2023-04-09T09:20:30.987+0200': '2023-04-09T07:20:30.987Z',
    '2024-02-29T10:30:00+0200': '2024-02-29T08:30:00Z',
    // Of a scanned film, for example, corrected in Photos.
    '1965-04-09T09:20:30+0200': '1965-04-09T07:20:30Z',
  }
  for (const [written, date] of Object.entries(dates)) {
    expect(await dateIn(FTYP, box('moov', MVHD, box('trak'), appleMeta(written))), written).toBe(Date.parse(date))
  }
  expect(await dateIn(FTYP, box('moov', appleMeta('2023-04-09T09:20:30+0200')))).toBe(Date.parse('2023-04-09T07:20:30Z'))
})

test.each(['mp4', 'mov'] as const)('reads both dates as ffmpeg writes them, in an %s', SLOW, async (container) => {
  const createdAt = new Date(MVHD_DATE)
  expect(await dateIn((await video('one', container, createdAt)).bytes)).toBe(createdAt.getTime())
  const both = await video('both', container, createdAt, '2023-04-09T09:20:30+0200')
  expect(await dateIn(both.bytes)).toBe(Date.parse('2023-04-09T07:20:30Z'))
})

test.each([['m4v', /^M4V $/], ['3gp', /^3gp\d$/]] as const)('reads the date as ffmpeg writes it, in an %s', SLOW, async (extension, brand) => {
  const { bytes } = await video('one', extension, new Date(MVHD_DATE))
  expect(bytes.toString('latin1', 4, 8)).toBe('ftyp')
  expect(bytes.toString('latin1', 8, 12)).toMatch(brand)
  expect(await dateIn(bytes)).toBe(Date.parse(MVHD_DATE))
})

test('ignores placeholders and dates in the future', async () => {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
  // The last is from a device that counts from 1970.
  for (const seconds of [0, 1, TO_1970, TO_1970 + 3600, secondsAt(tomorrow), 0xffffffff, Date.parse(MVHD_DATE) / 1000]) {
    expect(await dateIn(FTYP, box('moov', mvhd(Math.floor(seconds)))), String(seconds)).toBeNull()
  }
  const unusable = [
    '1904-01-01T00:00:00+0000', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00+0200', tomorrow, '', 'yesterday',
    // More than a day after the start of the clock, but only because of the offset.
    '1904-01-01T23:00:00-0800', '1970-01-01T23:00:00-0800', '1970-01-01T23:00:00.500-0800',
    // Days that don't exist.
    '2023-02-29T10:30:00+0200', '2023-02-30T10:30:00Z', '2023-04-31T10:30:00-0800',
    // Times that don't.
    '2023-04-09T24:00:00Z', '2023-04-09T24:00:00.0+0200', '2023-04-09T25:00:00Z', '2023-04-09T10:60:00Z',
    // Without an offset, or not a date.
    '2023-04-09T09:20:30', '2023-13-09T09:20:30Z', '2023-04-09T09:20:30+9900',
  ]
  for (const date of unusable) {
    expect(await dateIn(FTYP, box('moov', MVHD, appleMeta(date))), date).toBe(Date.parse(MVHD_DATE))
    expect(await dateIn(FTYP, box('moov', mvhd(0), appleMeta(date))), date).toBeNull()
  }
})

test('makes do with what is left of a file, wherever it is cut off', async () => {
  const apple = Date.parse('2023-04-09T07:20:30Z')
  const whole = Buffer.concat([FTYP, box('mdat', Buffer.alloc(10)), box('moov', MVHD, appleMeta('2023-04-09T09:20:30+0200'))])
  expect(await dateIn(whole)).toBe(apple)
  const seen = new Set<number | null>()
  for (let length = 0; length < whole.length; length++) seen.add(await dateIn(whole.subarray(0, length)))
  // Nothing, then the first date, then the other one, which the last value comes after.
  expect([...seen]).toEqual([null, Date.parse(MVHD_DATE), apple])
})

test('gets no date and does not fail or hang on files made to do that', async () => {
  const huge = 0xffffffff
  const hostile: Record<string, Buffer[]> = {
    nothing: [],
    'a movie without content': [FTYP, box('moov')],
    'boxes without content': [FTYP, box('moov', box('mvhd'), box('udta'), box('meta'))],
    'a size too small to go on': [u32(4), box('moov', MVHD)],
    'a long size too small to go on': [u32(1), text('free'), u64(0n), box('moov', MVHD)],
    'the largest size there is': [u32(1), text('free'), u64(2n ** 64n - 1n), box('moov', MVHD)],
    'a size past the end': [u32(huge), text('mdat'), box('moov', MVHD)],
    'a box to the end of the file': [u32(0), text('mdat'), box('moov', MVHD)],
    'millions of boxes': [Buffer.concat(Array<Buffer>(2_000_000).fill(box('free'))), box('moov', MVHD)],
    'keys that never end': [box('moov', box('meta', HANDLER, box('keys', u32(0, huge, 0, 0)), box('ilst', Buffer.alloc(8))))],
    'keys past their end': [box('moov', box('meta', HANDLER, box('keys', u32(0, 1, huge, 0)), box('ilst', Buffer.alloc(8))))],
  }
  for (const [name, content] of Object.entries(hostile)) expect(await dateIn(...content), name).toBeNull()
  // They stay within the box that they are in.
  expect(await dateIn(box('moov', u32(huge), text('udta')), MVHD)).toBeNull()
})

test('reads next to nothing of a large video', async () => {
  const file = join(dir, 'large.mov')
  const size = 200 * 1024 ** 2
  const movie = box('moov', MVHD, box('trak', Buffer.alloc(100_000)), appleMeta('2023-04-09T09:20:30+0200'))
  const target = openSync(file, 'w')
  // The movie comes last, as cameras write it, and the size of the pictures is in the form for very large ones.
  writeSync(target, Buffer.concat([FTYP, u32(1), text('mdat'), u64(BigInt(size - FTYP.length))]))
  ftruncateSync(target, size)
  writeSync(target, movie, 0, movie.length, size)
  closeSync(target)

  const handle = await open(file)
  const read = vi.spyOn(Object.getPrototypeOf(handle) as FileHandle, 'read')
  await handle.close()
  try {
    expect(await readContainerDate(file)).toBe(Date.parse('2023-04-09T07:20:30Z'))
    const asked = (read.mock.calls as unknown[][]).map(([, , length]) => length as number)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.length).toBeLessThan(50)
    expect(asked.reduce((sum, length) => sum + length, 0)).toBeLessThan(2000)
  } finally {
    read.mockRestore()
  }
})

test('fails for a file that is not there', async () => {
  await expect(readContainerDate(join(dir, 'gone.mp4'))).rejects.toThrow('ENOENT')
})
