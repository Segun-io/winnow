import { execFile } from 'node:child_process'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { heic, hevcVideo, jpeg, png, rawStandIn, video } from '../../scripts/fixtures/media.ts'
import { type MediaKind, mediaUrl, REASON_HEADER } from '../shared/api'
import { findFfmpeg } from './ffmpeg'
import { Project } from './project'
import { parseRange, serve } from './serve'

/** Windows runners in CI are sometimes 10 times slower than usual. */
const SLOW = { timeout: 60_000 }
const takenAt = new Date('2023-04-09T07:20:30Z')

let root: string
let project: Project

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-serve-'))
  mkdirSync(join(root, 'project'))
  project = await Project.create(join(root, 'project'))
})

afterEach(async () => {
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

/** Adds and scans a source with these files, and returns a function that requests one of them by its name. */
async function serving(files: Record<string, string | Buffer>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, 'source', path)), { recursive: true })
    writeFileSync(join(root, 'source', path), content)
  }
  project.scan(await project.addSource(join(root, 'source')))
  await vi.waitFor(async () => expect((await project.info()).sources[0]!.scan.state).toBe('finished'), 30_000)
  return (kind: MediaKind, path: string, init?: RequestInit) =>
    serve(project, new Request(mediaUrl(kind, hashOf(path)), init))
}

const hashOf = (path: string) =>
  project.db.prepare('SELECT hash FROM items JOIN files ON item_id = items.id WHERE path = ?').pluck().get(path) as string

const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer())
const reasonOf = (response: Response) => decodeURIComponent(response.headers.get(REASON_HEADER) ?? '')

test('answers a request for a part of a video with exactly those bytes', SLOW, async () => {
  const { bytes } = await video('ranges', 'mov', takenAt)
  // More than what is read at once.
  const film = Buffer.concat([bytes, Buffer.from(Array.from({ length: 600_000 }, (_, index) => (index * 7) % 251))])
  const get = await serving({ 'film.mov': film })
  const part = (range: string) => get('media', 'film.mov', { headers: { range } })

  for (const [range, start, end] of [
    ['bytes=0-0', 0, 1],
    ['bytes=100-299', 100, 300],
    ['bytes=1000-500999', 1000, 501_000],
    ['bytes=1000-', 1000, film.length],
    ['bytes=-500', film.length - 500, film.length],
    ['bytes=100-99999999', 100, film.length],
  ] as const) {
    const response = await part(range)
    expect(response.status, range).toBe(206)
    expect(response.headers.get('content-range'), range).toBe(`bytes ${start}-${end - 1}/${film.length}`)
    expect(response.headers.get('content-length'), range).toBe(String(end - start))
    expect((await bytesOf(response)).equals(film.subarray(start, end)), range).toBe(true)
  }

  const whole = await get('media', 'film.mov')
  expect([whole.status, whole.headers.get('accept-ranges')]).toEqual([200, 'bytes'])
  expect((await bytesOf(whole)).equals(film)).toBe(true)
  const beyond = await part(`bytes=${film.length}-`)
  expect([beyond.status, beyond.headers.get('content-range')]).toEqual([416, `bytes */${film.length}`])
})

test.each([
  ['bytes=5-3', null],
  ['bytes=-', null],
  ['bytes=0-1,4-5', null],
  ['items=0-1', null],
  ['bytes=-0', 'unsatisfiable'],
  ['bytes=10-', 'unsatisfiable'],
  ['bytes=-20', { start: 0, end: 10 }],
])('reads the range %s of 10 bytes', (header, range) => {
  expect(parseRange(header, 10)).toEqual(range)
})

test('closes a file when its reader stops halfway', SLOW, async () => {
  const get = await serving({ 'film.mp4': Buffer.alloc(3_000_000, 'film') })
  const open = () => readdirSync('/proc/self/fd').length
  const count = process.platform === 'linux' ? open : () => 0
  await (await get('media', 'film.mp4')).body!.cancel()
  const before = count()
  for (let index = 0; index < 10; index++) {
    const reader = (await get('media', 'film.mp4')).body!.getReader()
    expect((await reader.read()).value).toHaveLength(256 * 1024)
    await reader.cancel()
  }
  expect(count()).toBeLessThan(before + 5)
  // Windows refuses this while a file is open.
  rmSync(join(root, 'source'), { recursive: true })
})

test('serves what the browser can show as it is, and makes a JPEG of the rest', SLOW, async () => {
  const photo = (await jpeg('photo', takenAt)).bytes
  const colors = { width: 3000, height: 1500, channels: 3, background: 'teal' } as const
  const tiff = await sharp({ create: colors }).tiff({ compression: 'lzw' }).toBuffer()
  const files = {
    'photo.jpg': photo,
    'picture.png': (await png('picture')).bytes,
    'drawing.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
    // Named like this in some exports.
    'live.jpg': (await heic('live', takenAt)).bytes,
    'scan.tif': tiff,
    'raw.NEF': rawStandIn('raw').bytes,
    // sharp can't read it, but the browser can.
    'old.bmp': 'BM, and then pixels',
    'moving.gif': await sharp({ create: colors }).resize(30).gif().toBuffer(),
    'web.webp': await sharp({ create: colors }).resize(30).webp().toBuffer(),
    'new.avif': await sharp({ create: colors }).resize(30).avif().toBuffer(),
  }
  const get = await serving(files)
  for (const [name, type] of [
    ['photo.jpg', 'image/jpeg'],
    ['picture.png', 'image/png'],
    ['drawing.svg', 'image/svg+xml'],
    ['old.bmp', 'image/bmp'],
    ['moving.gif', 'image/gif'],
    ['web.webp', 'image/webp'],
    ['new.avif', 'image/avif'],
  ] as const) {
    const response = await get('media', name)
    expect(response.headers.get('content-type')).toBe(type)
    expect((await bytesOf(response)).equals(Buffer.from(files[name]))).toBe(true)
  }
  for (const [name, width, height] of [
    ['live.jpg', 48, 32],
    ['scan.tif', 2048, 1024],
  ] as const) {
    const response = await get('media', name)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(await sharp(await bytesOf(response)).metadata()).toMatchObject({ format: 'jpeg', width, height })
  }
  for (const kind of ['media', 'thumb'] as const) {
    const response = await get(kind, 'raw.NEF')
    expect([response.status, response.headers.get('content-type')]).toEqual([200, 'image/svg+xml'])
    expect(reasonOf(response)).toBe("Winnow can't show NEF files yet.")
    expect((await sharp(await bytesOf(response)).metadata()).format).toBe('svg')
  }
})

test.each([
  ['thumb', 'media'],
  ['media', 'thumb'],
] as const)('shows a placeholder for a damaged photo, asked for as %s and then %s', SLOW, async (...kinds) => {
  const photo = (await jpeg('damaged', takenAt)).bytes
  const get = await serving({ 'start.jpg': photo.subarray(0, 50), 'cut.jpg': photo.subarray(0, photo.length - 200) })
  for (const name of ['start.jpg', 'cut.jpg']) {
    // Twice, because the second time it is known.
    for (const kind of [...kinds, ...kinds]) {
      const response = await get(kind, name)
      expect([response.status, response.headers.get('content-type')], `${kind} ${name}`).toEqual([200, 'image/svg+xml'])
      expect(reasonOf(response), `${kind} ${name}`).toMatch(/premature end/i)
    }
  }
})

test('serves a thumbnail only from a file that Winnow can have put in the cache, for an item that there is', SLOW, async () => {
  const get = await serving({ 'photo.jpg': (await jpeg('photo', takenAt)).bytes })
  const secret = join(root, 'secret.txt')
  writeFileSync(secret, 'not a thumbnail')
  const entry = (hash: string) => join(project.path, 'thumbs', hash.slice(0, 2), `${hash}.jpg`)
  const unknown = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
  mkdirSync(dirname(entry(unknown)), { recursive: true })
  writeFileSync(entry(unknown), 'not a thumbnail')
  expect((await serve(project, new Request(mediaUrl('thumb', unknown)))).status).toBe(404)

  const file = entry(hashOf('photo.jpg'))
  mkdirSync(dirname(file), { recursive: true })
  const fakes: (() => void)[] = [
    () => linkSync(secret, file),
    () => writeFileSync(file, Buffer.alloc(2 * 1024 * 1024)),
    () => mkdirSync(file),
  ]
  // Links to files need admin rights on Windows.
  if (process.platform !== 'win32') fakes.push(() => symlinkSync(secret, file))
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  for (const [index, makeFake] of fakes.entries()) {
    rmSync(file, { recursive: true, force: true })
    makeFake()
    const response = await get('thumb', 'photo.jpg')
    expect(response.headers.get('content-type'), `${index}`).toBe('image/jpeg')
    expect(await sharp(await bytesOf(response)).metadata(), `${index}`).toMatchObject({ width: 48, height: 32 })
  }
  // The folder, which a file can't replace.
  expect(logged).toHaveBeenCalledOnce()
  logged.mockRestore()
  expect(readFileSync(secret, 'utf8')).toBe('not a thumbnail')
})

test('serves nothing from outside the source, even if a folder in it became a link', SLOW, async () => {
  const padded = (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(10_000 - bytes.length)])
  const scannedFiles = {
    'album/photo.jpg': padded((await jpeg('scanned', takenAt)).bytes),
    'album/film.mp4': padded((await video('scanned', 'mp4', takenAt)).bytes),
    // The same photo, which is not in the album.
    'copied.png': (await png('copied')).bytes,
    'album/copied.png': (await png('copied')).bytes,
  }
  const get = await serving(scannedFiles)
  // Outside, with the same names, sizes and times.
  const [album, outside] = [join(root, 'source/album'), join(root, 'outside')]
  mkdirSync(outside)
  writeFileSync(join(outside, 'photo.jpg'), padded((await jpeg('outside', takenAt)).bytes))
  writeFileSync(join(outside, 'film.mp4'), padded((await video('outside', 'mp4', takenAt)).bytes))
  writeFileSync(join(outside, 'copied.png'), scannedFiles['copied.png'])
  const rows = project.db.prepare("SELECT path, modified_at AS at FROM files WHERE path LIKE 'album/%'").all()
  for (const { path, at } of rows as { path: string; at: number }[]) {
    const time = new Date(at)
    utimesSync(join(outside, path.slice('album/'.length)), time, time)
    utimesSync(join(root, 'source', path), time, time)
  }
  for (const name of ['album/photo.jpg', 'album/film.mp4'] as const) {
    expect((await bytesOf(await get('media', name))).equals(scannedFiles[name]), name).toBe(true)
  }

  renameSync(album, join(root, 'moved'))
  symlinkSync(outside, album, 'junction')
  const gone = 'The file is not where it was when it was scanned.'
  for (const [kind, name] of [
    ['media', 'album/photo.jpg'],
    ['thumb', 'album/photo.jpg'],
    ['media', 'album/film.mp4'],
    ['thumb', 'album/film.mp4'],
    ['preview', 'album/film.mp4'],
  ] as const) {
    const response = await get(kind, name)
    expect(reasonOf(response), `${kind} ${name}`).toBe(gone)
    expect(response.headers.get('content-type'), `${kind} ${name}`).toMatch(/svg|plain/)
  }
  // The next copy will do.
  expect((await bytesOf(await get('media', 'album/copied.png'))).equals(scannedFiles['copied.png'])).toBe(true)
})

test('makes a large picture once while it is looked at again and again', SLOW, async () => {
  let count = 0
  await project.close()
  project = await Project.open(project.path, {
    makeLargePicture: () => {
      count += 1
      return Promise.resolve(Buffer.alloc(20 * 1024 * 1024, count))
    },
  })
  const names = ['a.heic', 'b.heic', 'c.heic', 'd.heic']
  const get = await serving(Object.fromEntries(names.map((name) => [name, name])))
  for (const name of [...names.slice(0, 3), 'a.heic']) await get('media', name)
  expect(count).toBe(3)
  // There is room for three.
  await get('media', 'd.heic')
  await get('media', 'a.heic')
  expect(count).toBe(4)
  await get('media', 'b.heic')
  expect(count).toBe(5)
})

test('previews an HEVC video as a fragmented MP4 in H.264', SLOW, async () => {
  const get = await serving({ 'hevc.mov': (await hevcVideo('hevc', takenAt)).bytes })
  const response = await get('preview', 'hevc.mov')
  expect([response.status, response.headers.get('content-type')]).toEqual([200, 'video/mp4'])
  const preview = await bytesOf(response)
  const boxes: string[] = []
  for (let at = 0; at < preview.length; at += preview.readUInt32BE(at)) boxes.push(preview.toString('latin1', at + 4, at + 8))
  expect(boxes[0]).toBe('ftyp')
  expect(boxes).toContain('moof')
  const file = join(root, 'preview.mp4')
  writeFileSync(file, preview)
  const { stderr } = await promisify(execFile)(await findFfmpeg(), ['-hide_banner', '-i', file, '-f', 'null', '-'])
  expect(stderr).toMatch(/Video: h264 .*yuv420p.* 48x32/)
  expect(stderr).toMatch(/frame= *5 /)
})

test('starts a long preview before it is finished, and ends it when nobody watches', SLOW, async () => {
  const film = join(root, 'long.mp4')
  const input = ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=60', '-f', 'lavfi', '-i', 'sine=duration=60']
  const args = ['-loglevel', 'error', ...input, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', film]
  await promisify(execFile)(await findFfmpeg(), args)
  const get = await serving({ 'long.mp4': readFileSync(film) })
  const readers = []
  for (let index = 0; index < 4; index++) readers.push((await get('preview', 'long.mp4')).body!.getReader())
  // Only three at a time. The first was ended.
  await expect(drain(readers[0]!)).rejects.toThrow()
  await readers[2]!.cancel()
  await expect(bytesOf(await get('preview', 'long.mp4'))).resolves.toBeInstanceOf(Buffer)
  const last = (await get('preview', 'long.mp4')).body!.getReader()
  project.previews.stop()
  await expect(drain(last)).rejects.toThrow()
})

async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  while (!(await reader.read()).done);
}

test('says what is wrong with a request that it has no picture for', SLOW, async () => {
  const get = await serving({ 'text.mov': 'not a video', 'gone.mp4': 'gone', 'gone.png': 'gone too', 'photo.jpg': 'x' })
  rmSync(join(root, 'source/gone.mp4'))
  rmSync(join(root, 'source/gone.png'))
  const damaged = await get('preview', 'text.mov')
  expect([damaged.status, reasonOf(damaged)]).toEqual([500, expect.stringContaining('ffmpeg: ')])
  expect(reasonOf(damaged)).not.toContain(root)
  for (const kind of ['media', 'preview'] as const) expect((await get(kind, 'gone.mp4')).status).toBe(404)
  expect(reasonOf(await get('media', 'gone.png'))).toBe('The file is not where it was when it was scanned.')
  expect((await get('preview', 'photo.jpg')).status).toBe(404)

  const unknown = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
  for (const url of [
    ...(['thumb', 'media', 'preview'] as const).map((kind) => mediaUrl(kind, unknown)),
    mediaUrl('thumb', '../winnow.db'),
    `winnow://files/${unknown}`,
  ]) {
    expect((await serve(project, new Request(url))).status, url).toBe(404)
  }
  expect((await serve(null, new Request(mediaUrl('thumb', unknown)))).status).toBe(404)
})
