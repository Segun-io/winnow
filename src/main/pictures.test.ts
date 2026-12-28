import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { Expected } from '../../scripts/fixtures/expected.ts'
import { generateFixtures } from '../../scripts/fixtures/generate.ts'
import { heic, jpeg, rawStandIn } from '../../scripts/fixtures/media.ts'
import { snapshot } from '../../scripts/fixtures/snapshot.ts'
import { Project, type ProjectOptions } from './project'
import { makeThumbnail } from './render'

/** Windows runners in CI are sometimes 10 times slower than usual. It is longer than `until` waits. */
const SLOW = { timeout: 60_000 }
const takenAt = new Date('2023-04-09T07:20:30Z')

let fixtures: string
let expected: Expected
let root: string
let project: Project
/** The names of the files that a thumbnail was made of since the project was last opened, in that order. */
let made: string[]

beforeAll(async () => {
  fixtures = mkdtempSync(join(tmpdir(), 'winnow-fixtures-'))
  expected = (await generateFixtures(fixtures)).expected
}, 60_000)

afterAll(() => rmSync(fixtures, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-pictures-'))
  mkdirSync(join(root, 'project'))
  made = []
  project = await Project.create(join(root, 'project'), { makeThumbnail: counting })
})

afterEach(async () => {
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const counting: typeof makeThumbnail = (file, ...rest) => {
  made.push(basename(file.path))
  return makeThumbnail(file, ...rest)
}

/** Says at once what it is of. For tests that aren't about the pictures themselves. */
const fake: typeof makeThumbnail = (file) => {
  made.push(basename(file.path))
  return Promise.resolve(Buffer.from(`thumbnail of ${basename(file.path)}`))
}

async function reopen(options: ProjectOptions = { makeThumbnail: counting }): Promise<void> {
  await project.close()
  made = []
  project = await Project.open(project.path, options)
}

const until = (check: () => void) => vi.waitFor(check, 30_000)

async function addAndScan(path: string): Promise<number> {
  const id = await project.addSource(path)
  project.scan(id)
  await scanned()
  return id
}

const scanned = () =>
  vi.waitFor(async () => {
    for (const { scan } of (await project.info()).sources) expect(scan.state).toBe('finished')
  }, 30_000)

function folder(name: string, files: Record<string, string | Buffer>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name, path)), { recursive: true })
    writeFileSync(join(root, name, path), content)
  }
  return join(root, name)
}

const hashOf = (path: string) =>
  project.db.prepare('SELECT hash FROM items JOIN files ON item_id = items.id WHERE path = ?').pluck().get(path) as string

const errors = () =>
  Object.fromEntries(
    project.db
      .prepare('SELECT path, thumbnail_error FROM items JOIN current_files ON item_id = items.id WHERE thumbnail_error IS NOT NULL')
      .raw()
      .all() as [string, string][],
  )

const cached = () =>
  readdirSync(join(project.path, 'thumbs'), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.includes('.'))
    .map((name) => basename(name))
    .sort()

test('makes one thumbnail of each item in the background, and none again after a restart', SLOW, async () => {
  const before = snapshot(fixtures)
  const items = expected.items.filter(({ locations }) => locations.some(({ source }) => /^(takeout-1|icloud|folder)$/.test(source)))
  const raw = items.filter(({ width }) => width === null)
  expect(raw).toHaveLength(1)
  const thumbnails = items.filter((item) => !raw.includes(item)).map(({ sha1 }) => `${sha1}.jpg`)

  project.pictures.fill()
  for (const source of ['takeout-1', 'icloud', 'folder']) await addAndScan(join(fixtures, source))
  await until(() => expect(cached()).toEqual(thumbnails.sort()))
  await until(() => expect(errors()).toEqual({ '2023/Camera/DSC_0001.NEF': "Winnow can't show NEF files yet." }))
  expect(made).toHaveLength(thumbnails.length)
  // Named after the start of the hash.
  for (const shard of readdirSync(join(project.path, 'thumbs'))) {
    for (const name of readdirSync(join(project.path, 'thumbs', shard))) expect(name.startsWith(shard)).toBe(true)
  }

  await reopen()
  project.pictures.fill()
  for (const { sha1 } of items) expect(await project.pictures.thumbnail(sha1)).toHaveProperty(raw[0]!.sha1 === sha1 ? 'error' : 'jpeg')
  await delay(200)
  expect(made).toEqual([])
  expect(snapshot(fixtures)).toEqual(before)
})

test('records why a damaged and a RAW file have no thumbnail, and tries again after a rescan', SLOW, async () => {
  const photo = (await jpeg('damaged', takenAt)).bytes
  const live = (await heic('damaged', takenAt)).bytes
  const id = await addAndScan(
    folder('photos', {
      'damaged.jpg': photo.subarray(0, photo.length - 200),
      'damaged.heic': live.subarray(0, 300),
      'raw.CR2': rawStandIn('raw').bytes,
      'text.mp4': 'not a video',
      'whole.jpg': photo,
    }),
  )
  project.pictures.fill()
  await until(() => {
    expect(errors()).toEqual({
      'damaged.jpg': expect.stringMatching(/./) as string,
      'damaged.heic': expect.stringContaining('libheif') as string,
      'raw.CR2': "Winnow can't show CR2 files yet.",
      'text.mp4': expect.stringContaining('ffmpeg: ') as string,
    })
  })
  // Only what is in the file is recorded, not where the file is.
  expect(JSON.stringify(errors())).not.toContain(root)
  await until(() => expect(cached()).toEqual([`${hashOf('whole.jpg')}.jpg`]))
  expect(await project.pictures.thumbnail(hashOf('raw.CR2'))).toEqual({ error: "Winnow can't show CR2 files yet." })

  await reopen()
  project.pictures.fill()
  await project.pictures.thumbnail(hashOf('damaged.jpg'))
  await delay(200)
  expect(made).toEqual([])
  project.scan(id)
  await until(() => expect(made.sort()).toEqual(['damaged.heic', 'damaged.jpg', 'text.mp4']))
})

const many = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`${String(index).padStart(4, '0')}.jpg`, `photo ${index}`]))

test('what is on the screen comes first, in its order, then what was asked for last', SLOW, async () => {
  await addAndScan(folder('photos', many(100)))
  await reopen({ makeThumbnail: fake })
  const wanted = ['0050.jpg', '0051.jpg', '0052.jpg', '0053.jpg', '0054.jpg', '0055.jpg']
  const visible = ['0090.jpg', '0080.jpg', '0085.jpg', '0070.jpg', '0095.jpg', '0075.jpg']
  const pictures = wanted.map((path) => project.pictures.thumbnail(hashOf(path)))
  project.pictures.setVisible(visible.map(hashOf))
  project.pictures.fill()
  expect(await Promise.all(pictures)).toEqual(wanted.map((name) => ({ jpeg: Buffer.from(`thumbnail of ${name}`) })))
  await until(() => expect(made).toHaveLength(100))
  // Three are started at once, and any of those can be the first to get to it.
  for (const [index, name] of [...visible, ...wanted.toReversed()].entries()) {
    expect(Math.abs(made.indexOf(name) - index), `${name} in ${made.slice(0, 12).join()}`).toBeLessThanOrEqual(2)
  }
  expect(new Set(made).size).toBe(100)
})

test('thumbnails deleted from the cache, or cut off by a crash, are made again when they are asked for', SLOW, async () => {
  await addAndScan(folder('photos', many(2)))
  await reopen({ makeThumbnail: fake })
  const [first, second] = [hashOf('0000.jpg'), hashOf('0001.jpg')]
  for (const hash of [first, second]) await project.pictures.thumbnail(hash)
  const file = join(project.path, 'thumbs', second.slice(0, 2), `${second}.jpg`)
  truncateSync(file)
  expect(await project.pictures.thumbnail(second)).toEqual({ jpeg: Buffer.from('thumbnail of 0001.jpg') })
  rmSync(join(project.path, 'thumbs'), { recursive: true })
  expect(await project.pictures.thumbnail(first)).toEqual({ jpeg: Buffer.from('thumbnail of 0000.jpg') })
  expect(cached()).toEqual([`${first}.jpg`])
})

/** As the app calls a thumbnail that it is still writing. */
const temporaryName = (hash: string) => `${hash}.3f1c2b1e-8a57-4c0e-9d53-0c6d3c1f7a10.tmp`

test('deletes what a crash left half written in the cache, and nothing else', SLOW, async () => {
  await addAndScan(folder('photos', many(1)))
  const hash = hashOf('0000.jpg')
  const shard = join(project.path, 'thumbs', hash.slice(0, 2))
  mkdirSync(shard)
  writeFileSync(join(shard, temporaryName(hash)), 'half')
  writeFileSync(join(shard, 'mine.tmp'), 'not made by Winnow')
  await reopen({ makeThumbnail: fake })
  expect(await project.pictures.thumbnail(hash)).toEqual({ jpeg: Buffer.from('thumbnail of 0000.jpg') })
  expect(cached()).toEqual([`${hash}.jpg`, 'mine.tmp'])
})

test('never makes a thumbnail of a file that is not the one that was scanned', SLOW, async () => {
  const photos = folder('photos', { 'a.jpg': 'one', 'b.jpg': 'two' })
  folder('copies', { 'copy of b.jpg': 'two' })
  const id = await addAndScan(photos)
  await addAndScan(join(root, 'copies'))
  await reopen({ makeThumbnail: fake })
  const [a, b] = [hashOf('a.jpg'), hashOf('b.jpg')]
  writeFileSync(join(photos, 'a.jpg'), 'something else')
  rmSync(join(photos, 'b.jpg'))
  expect(await project.pictures.thumbnail(a)).toEqual({ error: 'The file is not where it was when it was scanned.' })
  expect(await project.pictures.thumbnail(b)).toEqual({ jpeg: Buffer.from('thumbnail of copy of b.jpg') })
  // It isn't known that it can't have one.
  expect(errors()).toEqual({})
  writeFileSync(join(photos, 'c.jpg'), 'one')
  project.scan(id)
  await scanned()
  expect(await project.pictures.thumbnail(a)).toEqual({ jpeg: Buffer.from('thumbnail of c.jpg') })
})

test('a drive that is disconnected while a file is read is not the fault of the file', SLOW, async () => {
  const photos = folder('photos', { 'a.jpg': 'one' })
  await addAndScan(photos)
  await reopen({
    makeThumbnail: () => {
      renameSync(photos, `${photos} elsewhere`)
      return Promise.reject(new Error('could not be read'))
    },
  })
  expect(await project.pictures.thumbnail(hashOf('a.jpg'))).toEqual({ error: 'The file is not where it was when it was scanned.' })
  await reopen()
  expect(errors()).toEqual({})
})

test('neither writes nor deletes through a link in the cache', SLOW, async () => {
  const photos = folder('photos', { 'a.jpg': 'one' })
  await addAndScan(photos)
  for (const name of ['unrelated.tmp', temporaryName(hashOf('a.jpg'))]) writeFileSync(join(photos, name), 'yours')
  await reopen({ makeThumbnail: fake })
  const hash = hashOf('a.jpg')
  symlinkSync(photos, join(project.path, 'thumbs', hash.slice(0, 2)), 'junction')
  const before = snapshot(photos)
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  project.pictures.fill()
  expect(await project.pictures.thumbnail(hash)).toEqual({ jpeg: Buffer.from('thumbnail of a.jpg') })
  expect(logged).toHaveBeenCalledOnce()
  logged.mockRestore()
  expect(snapshot(photos)).toEqual(before)
})

test('does not use a cache that became a link after the project was opened', SLOW, async () => {
  const photos = folder('photos', { 'a.jpg': 'one', 'b.jpg': 'two' })
  await addAndScan(photos)
  const [a, b] = [hashOf('a.jpg'), hashOf('b.jpg')]
  // What a thumbnail would be written to, and what would be deleted as a leftover.
  for (const hash of [a, b]) {
    mkdirSync(join(photos, hash.slice(0, 2)), { recursive: true })
    writeFileSync(join(photos, hash.slice(0, 2), temporaryName(hash)), 'yours')
  }
  writeFileSync(join(photos, b.slice(0, 2), `${b}.jpg`), 'yours')
  await reopen({ makeThumbnail: fake })
  const cache = join(project.path, 'thumbs')
  rmSync(cache, { recursive: true })
  symlinkSync(photos, cache, 'junction')
  const before = snapshot(photos)
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  project.pictures.fill()
  expect(await project.pictures.thumbnail(a)).toEqual({ jpeg: Buffer.from('thumbnail of a.jpg') })
  expect(await project.pictures.thumbnail(b)).toEqual({ jpeg: Buffer.from('thumbnail of b.jpg') })
  expect(logged).toHaveBeenCalled()
  logged.mockRestore()
  expect(snapshot(photos)).toEqual(before)
})

test('uses a cache that was a link when the project was opened', SLOW, async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'one' }))
  const hash = hashOf('a.jpg')
  const cache = join(project.path, 'thumbs')
  rmSync(cache, { recursive: true })
  symlinkSync(folder('other drive', { 'keep.txt': '' }), cache, 'junction')
  await reopen({ makeThumbnail: fake })
  await project.pictures.thumbnail(hash)
  expect(existsSync(join(root, 'other drive', hash.slice(0, 2), `${hash}.jpg`))).toBe(true)
  await reopen({ makeThumbnail: fake })
  expect(await project.pictures.thumbnail(hash)).toEqual({ jpeg: Buffer.from('thumbnail of a.jpg') })
  expect(made).toEqual([])
})

test('makes few at a time, and only one in the background while a scan reads the disk', SLOW, async () => {
  await addAndScan(folder('photos', many(60)))
  const hashes = Object.keys(many(60)).map(hashOf)
  let [running, most] = [0, 0]
  let scanning = true
  await reopen({
    makeThumbnail: async (...args) => {
      running += 1
      most = Math.max(most, running)
      await delay(5)
      running -= 1
      return fake(...args)
    },
    // Never ends, until it is told to.
    hashFile: async (_file, signal) => {
      while (scanning && !signal.aborted) await delay(5)
      throw new Error('stopped')
    },
  })
  const id = await project.addSource(folder('more', { 'new.jpg': 'new' }))
  project.scan(id)
  await vi.waitFor(async () => expect((await project.info()).sources[1]!.scan.state).toBe('reading'))
  project.pictures.fill()
  await until(() => expect(made.length).toBeGreaterThan(5))
  expect(most).toBe(1)
  await Promise.all(hashes.slice(40).map((hash) => project.pictures.thumbnail(hash)))
  expect(most).toBeGreaterThan(1)
  scanning = false
  await until(() => expect(made).toHaveLength(60))
  // Photos that sharp decodes, which leave a thread for reading files.
  expect(most).toBeLessThanOrEqual(3)
})

test('stops when the project is closed', SLOW, async () => {
  await addAndScan(folder('photos', many(30)))
  await reopen({ makeThumbnail: (...args) => delay(20).then(() => fake(...args)) })
  const picture = project.pictures.thumbnail(hashOf('0029.jpg'))
  project.pictures.fill()
  await delay(30)
  await project.close()
  expect(await picture).not.toBeNull()
  const count = made.length
  await delay(200)
  expect(made.length).toBeLessThanOrEqual(count + 3)
  await reopen({ makeThumbnail: fake })
  project.pictures.fill()
  await until(() => expect(cached().filter((name) => name.endsWith('.jpg'))).toHaveLength(30))
})

test('writes nothing in the project folder after the project is closed', SLOW, async () => {
  await addAndScan(folder('photos', many(30)))
  await reopen({ makeThumbnail: fake })
  project.pictures.fill()
  // One is being written, and still has to get its name.
  while (!cached().some((name) => name.endsWith('.tmp'))) await nextTurn()
  await project.close()
  const before = snapshot(project.path)
  await delay(200)
  expect(snapshot(project.path)).toEqual(before)
  expect(cached().filter((name) => name.endsWith('.tmp'))).toEqual([])
})
