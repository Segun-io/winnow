import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { Expected } from '../../scripts/fixtures/expected.ts'
import { generateFixtures } from '../../scripts/fixtures/generate.ts'
import { video } from '../../scripts/fixtures/media.ts'
import { snapshot } from '../../scripts/fixtures/snapshot.ts'
import { hashFile } from './hash-file'
import { Project, type ProjectOptions } from './project'
import { decide } from './review'

/**
 * Scans start ffmpeg for each new video and wait for disk writes. Tests that scan fixtures or thousands of rows can
 * take longer on Windows CI. Keep the test timeout above the scan wait in `settled` so a hang still fails there.
 */
vi.setConfig({ testTimeout: 60_000 })

let fixtures: string
let expected: Expected
let root: string
let project: Project
/** The files hashed since the project was last opened. */
let hashed: string[]

beforeAll(async () => {
  fixtures = mkdtempSync(join(tmpdir(), 'winnow-fixtures-'))
  expected = (await generateFixtures(fixtures)).expected
}, 60_000)

afterAll(() => rmSync(fixtures, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-scan-'))
  hashed = []
  mkdirSync(join(root, 'project'))
  project = await Project.create(join(root, 'project'), { hashFile: countingHash })
})

afterEach(async () => {
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const countingHash: typeof hashFile = async (path, signal) => {
  hashed.push(path)
  return hashFile(path, signal)
}

/** Closes the project, if it still is open, and opens it again. */
async function reopen(hash = countingHash, statFile?: ProjectOptions['statFile']): Promise<void> {
  await project.close()
  hashed = []
  project = await Project.open(project.path, { hashFile: hash, statFile })
}

/** Writes files with the given content into `root` and returns the path of the folder. */
function folder(name: string, files: Record<string, string | Buffer>): string {
  const dir = join(root, name)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

const scanOf = async (id: number) => (await project.info()).sources.find((source) => source.id === id)!.scan

async function settled(): Promise<void> {
  await vi.waitFor(async () => {
    for (const { scan } of (await project.info()).sources) expect(scan.state).toMatch(/finished|failed/)
  }, 30_000)
}

async function addAndScan(path: string): Promise<number> {
  const id = await project.addSource(path)
  project.scan(id)
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  return id
}

async function rescan(id: number): Promise<void> {
  hashed = []
  project.scan(id)
  await settled()
}

interface ItemRow {
  id: number
  hash: string
  type: string
  width: number | null
  height: number | null
  capturedAt: number
  group: string | null
}

/** Those in the project, so with a file. */
function items(): ItemRow[] {
  return project.db
    .prepare(`
      SELECT items.id, items.hash, items.type, items.width, items.height, items.captured_at AS capturedAt,
        main.hash AS "group"
      FROM items LEFT JOIN items AS main ON main.id = items.group_id
      WHERE items.id IN (SELECT item_id FROM current_files)`)
    .all() as ItemRow[]
}

/** The files that are decided together, by path. */
function groups(): string[][] {
  const rows = project.db
    .prepare(`
      SELECT json_group_array(path ORDER BY path) FROM files JOIN items ON items.id = item_id
      WHERE group_id IS NOT NULL GROUP BY group_id ORDER BY min(path)`)
    .pluck()
    .all() as string[]
  return rows.map((row) => JSON.parse(row) as string[])
}

const itemAt = (path: string) =>
  project.db.prepare('SELECT item_id FROM files WHERE path = ?').pluck().get(path) as number | null | undefined

test('makes one item per unique content in the fixtures, with all its locations', async () => {
  const before = snapshot(fixtures)
  for (const { name } of expected.sources) project.scan(await project.addSource(join(fixtures, name)))
  await settled()

  expect((await project.info()).items).toBe(expected.items.length)
  const found = project.db
    .prepare(`
      SELECT hash AS sha1, type, width, height, label AS source, files.path
      FROM files JOIN items ON items.id = item_id JOIN sources ON sources.id = source_id`)
    .all()
  const locations = expected.items.flatMap(({ sha1, type, width, height, locations }) =>
    locations.map(({ source, path }) => ({ sha1, type, width, height, source, path })),
  )
  expect(found).toHaveLength(locations.length)
  expect(found).toEqual(expect.arrayContaining(locations))
  // In both Takeouts, and in three folders of them.
  const reunion = expected.items.find((item) => item.locations.some(({ path }) => path.endsWith('reunion.jpg')))!
  expect(new Set(reunion.locations.map(({ source }) => source)).size).toBe(2)
  expect(found.filter((file) => (file as { sha1: string }).sha1 === reunion.sha1)).toHaveLength(4)

  const files = Object.keys(before).length
  expect(project.db.prepare("SELECT count(*) FROM files WHERE role = 'metadata'").pluck().get()).toBeGreaterThan(20)
  expect(project.db.prepare('SELECT count(*) FROM files').pluck().get()).toBeLessThan(files)
  expect(snapshot(fixtures)).toEqual(before)
})

test('groups the halves of Live Photos and Motion Photos, and edited copies with their originals, in the fixtures', async () => {
  for (const { name } of expected.sources) project.scan(await project.addSource(join(fixtures, name)))
  await settled()
  const paired = expected.items.filter(({ group }) => group !== null)
  const edited = paired.filter(({ locations }) => locations.some(({ sidecarRule, path }) => sidecarRule === 'edited' || path.includes('-edited')))
  expect(edited).toHaveLength(6)
  const byHash = (a: { hash: string }, b: { hash: string }) => a.hash.localeCompare(b.hash)
  expect(items().filter(({ group }) => group !== null).map(({ hash, group }) => ({ hash, group })).sort(byHash)).toEqual(
    paired.map(({ sha1, group }) => ({ hash: sha1, group })).sort(byHash),
  )
})

test('dates items by EXIF, by the date in a video, and by the file where there is neither', async () => {
  await addAndScan(join(fixtures, 'folder'))
  const found = Object.fromEntries(items().map(({ hash, capturedAt }) => [hash, new Date(capturedAt).toISOString()]))
  const inFolder = expected.items.filter(({ locations }) => locations.some(({ source }) => source === 'folder'))
  expect(found).toEqual(Object.fromEntries(inFolder.map(({ sha1, capturedAt }) => [sha1, capturedAt])))

  // The oldest of several copies is the closest to the date it was taken.
  const dir = folder('copies', { 'a.png': 'same', 'b.png': 'same' })
  utimesSync(join(dir, 'b.png'), 1000, 1000)
  const id = await addAndScan(dir)
  expect(items().find((item) => item.id === itemAt('a.png'))).toMatchObject({ capturedAt: 1_000_000 })
  rmSync(join(dir, 'b.png'))
  await rescan(id)
  expect(items().find((item) => item.id === itemAt('a.png'))).toMatchObject({
    capturedAt: Math.floor(statSync(join(dir, 'a.png')).mtimeMs),
  })
})

test('dates a photo by its file if its EXIF date does not exist', async () => {
  const photo = (date: string) => {
    const image = sharp({ create: { width: 3, height: 2, channels: 3, background: 'red' } }).jpeg()
    return image.withExifMerge({ IFD2: { DateTimeOriginal: date, OffsetTimeOriginal: '+00:00' } }).toBuffer()
  }
  const dir = folder('export', {
    'real.jpg': await photo('2023:02:28 10:00:00'),
    'impossible.jpg': await photo('2023:02:30 10:00:00'),
  })
  for (const name of ['real.jpg', 'impossible.jpg']) utimesSync(join(dir, name), 1000, 1000)
  await addAndScan(dir)
  expect(dateOf('real.jpg')).toBe(Date.parse('2023-02-28T10:00:00Z'))
  expect(dateOf('impossible.jpg')).toBe(1_000_000)
})

/** What is known of the items in a source, in the terms of `expected.json`. */
function described(source: string): unknown[] {
  const rows = project.db
    .prepare(`
      SELECT items.hash AS sha1, items.captured_at AS capturedAt, main.hash AS "group",
        max(favorite) AS favorite, max(hidden) AS hidden, max(deleted) AS deleted,
        max(archived) AS archived, max(trashed) AS trashed, max(partner_shared) AS "partner-shared",
        (SELECT json_group_array(DISTINCT json_object('source', album_source.label, 'title', title))
          FROM current_files AS located JOIN album_files ON file_id = located.id JOIN albums ON albums.id = album_id
          JOIN sources AS album_source ON album_source.id = albums.source_id
          WHERE located.item_id = items.id) AS albums
      FROM current_files JOIN items ON items.id = item_id JOIN sources ON sources.id = source_id
      LEFT JOIN items AS main ON main.id = items.group_id
      WHERE sources.label = ? GROUP BY items.id`)
    .all(source) as Record<string, string | number | null>[]
  return rows.map(({ sha1, capturedAt, group, albums, ...flags }) => ({
    sha1,
    capturedAt: new Date(capturedAt as number).toISOString(),
    group,
    albums: (JSON.parse(albums as string) as { title: string }[]).sort((a, b) => a.title.localeCompare(b.title)),
    flags: Object.keys(flags).filter((flag) => flags[flag]).sort(),
  }))
}

function expectedIn(source: string): unknown[] {
  return expected.items
    .filter(({ locations }) => locations.some((location) => location.source === source))
    .map(({ sha1, capturedAt, group, albums, flags }) => ({
      sha1,
      capturedAt,
      group,
      albums: [...albums].sort((a, b) => a.title.localeCompare(b.title)),
      flags: [...flags].sort(),
    }))
}

const bySha1 = (rows: unknown[]) => (rows as { sha1: string }[]).sort((a, b) => a.sha1.localeCompare(b.sha1))

test('every item of the iCloud fixture has its date, albums, flags and group', async () => {
  const before = snapshot(fixtures)
  // The folder has one of the photos too.
  for (const name of ['folder', 'icloud']) project.scan(await project.addSource(join(fixtures, name)))
  await settled()
  expect(bySha1(described('icloud'))).toEqual(bySha1(expectedIn('icloud')))
  expect((await project.info()).sources.flatMap(({ unreadable }) => unreadable)).toEqual([])
  expect(snapshot(fixtures)).toEqual(before)
})

test('every item of the Takeout fixtures has its date, albums, flags and group, whatever is scanned first', async () => {
  const before = snapshot(fixtures)
  const names = ['takeout-1', 'takeout-2', 'takeout-names']
  await inBothOrders(names.map((name) => join(fixtures, name)), async () => {
    for (const name of names) expect(bySha1(described(name)), name).toEqual(bySha1(expectedIn(name)))
    expect((await project.info()).sources.flatMap(({ unreadable }) => unreadable)).toEqual([])
  })
  // One of them is in both, with an album in each.
  const reunion = described('takeout-2').find((item) => (item as { albums: unknown[] }).albums.length > 1)
  expect(reunion).toMatchObject({
    albums: [{ source: 'takeout-1', title: 'Best of' }, { source: 'takeout-2', title: 'Family reunion' }],
  })
  expect(snapshot(fixtures)).toEqual(before)
})

const appleDate = (date: string) => `"${date} GMT"`
const details = (...rows: [name: string, date: string, flags?: string][]) =>
  [
    'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate',
    ...rows.map(([name, date, flags = 'no,no,no']) => `${name},x,${flags},${appleDate(date)},1,${appleDate(date)}`),
  ].join('\n')
const JUNE = 'Saturday June 4,2022 12:11 PM'
const MAY = 'Tuesday May 6,2025 1:05 AM'
const [june, may] = [Date.UTC(2022, 5, 4, 12, 11), Date.UTC(2025, 4, 6, 1, 5)]

const dateOf = (path: string) => items().find((item) => item.id === itemAt(path))?.capturedAt
/** By path, those with something to say. */
function metadata(): Record<string, unknown> {
  const rows = project.db
    .prepare(`
      SELECT path, taken_at AS takenAt, hidden, (
        SELECT json_group_array(title ORDER BY title) FROM album_files JOIN albums ON albums.id = album_id
        WHERE file_id = current_files.id
      ) AS albums FROM current_files WHERE has_metadata ORDER BY path`)
    .all() as { path: string; albums: string }[]
  return Object.fromEntries(rows.map(({ path, albums, ...row }) => [path, { ...row, albums: JSON.parse(albums) as unknown }]))
}
const albumTitles = () => project.db.prepare('SELECT title FROM albums ORDER BY title').pluck().all()

test('the video of a Live Photo is dated by the entry of its still, and one with an entry of its own is not its video', async () => {
  const id = await addAndScan(
    folder('icloud', {
      'Photos/IMG_1.HEIC': 'live', 'Photos/IMG_1.MOV': 'live moving',
      // The numbers started over: the video is from years before, and has nothing to do with the photo.
      'Photos/IMG_2.HEIC': 'photo', 'Photos/IMG_2.MOV': 'old video',
      // In case Apple lists both halves.
      'Photos/IMG_3.HEIC': 'listed', 'Photos/IMG_3.MOV': 'listed moving',
      'Photos/Photo Details.csv': details(
        ['IMG_1.HEIC', JUNE], ['IMG_2.HEIC', MAY], ['IMG_2.MOV', JUNE], ['IMG_3.HEIC', MAY], ['IMG_3.MOV', MAY],
      ),
    }),
  )
  const pairs = [['Photos/IMG_1.HEIC', 'Photos/IMG_1.MOV'], ['Photos/IMG_3.HEIC', 'Photos/IMG_3.MOV']]
  expect(groups()).toEqual(pairs)
  expect(dateOf('Photos/IMG_1.MOV')).toBe(june)
  expect(dateOf('Photos/IMG_2.HEIC')).toBe(may)
  expect(dateOf('Photos/IMG_2.MOV')).toBe(june)

  // The date follows the still's.
  const csv = join(root, 'icloud/Photos/Photo Details.csv')
  writeFileSync(csv, details(['IMG_1.HEIC', MAY], ['IMG_2.HEIC', MAY]))
  await rescan(id)
  expect(hashed).toEqual([])
  expect(dateOf('Photos/IMG_1.MOV')).toBe(may)
  expect(groups()).toEqual([pairs[0], ['Photos/IMG_2.HEIC', 'Photos/IMG_2.MOV'], pairs[1]])
})

/** Scans the sources in the given order and in reverse, each in a project of its own. */
async function inBothOrders(sources: string[], check: () => void | Promise<void>): Promise<void> {
  for (const [index, order] of [sources, sources.toReversed()].entries()) {
    await project.close()
    const path = join(root, `project ${index}`)
    mkdirSync(path)
    project = await Project.create(path, { hashFile: countingHash })
    for (const source of order) await addAndScan(source)
    await check()
  }
}

test('a video in several Live Photos gets the date an export has for one of its stills, whatever is scanned first', async () => {
  const plain = folder('plain', { 'a.JPG': 'converted', 'a.MOV': 'moving', 'b.JPG': 'converted', 'b.MOV': 'other moving' })
  const icloud = folder('icloud', {
    'Photos/1.HEIC': 'original', 'Photos/1.MOV': 'moving', 'Photos/Photo Details.csv': details(['1.HEIC', JUNE]),
  })
  for (const file of ['a.JPG', 'a.MOV', 'b.MOV']) utimesSync(join(plain, file), 1000, 1000)
  const mains = new Set<unknown>()
  await inBothOrders([plain, icloud], () => {
    expect(dateOf('Photos/1.MOV')).toBe(june)
    // The date is about another still than theirs.
    expect(dateOf('a.JPG')).toBe(1_000_000)
    expect(dateOf('b.MOV')).toBe(1_000_000)
    mains.add(items().find(({ id }) => id === itemAt('Photos/1.MOV'))!.group)
  })
  expect([...mains]).toEqual([expect.any(String)])
})

test('a still and a video that an export tells apart stay apart in other sources', async () => {
  const icloud = folder('icloud', {
    // The photo is there twice, once with the date of the video.
    'Photos/1.HEIC': 'photo', 'Photos/1.MOV': 'old video', 'Photos/9.HEIC': 'photo',
    // From different folders of the export, but with one number.
    'Photos/2.HEIC': 'second photo', 'More/Photos/2.MOV': 'second video',
    'Photos/3.HEIC': 'live', 'Photos/3.MOV': 'live moving',
    'Photos/Photo Details.csv': details(['1.HEIC', MAY], ['1.MOV', JUNE], ['9.HEIC', JUNE], ['2.HEIC', MAY], ['3.HEIC', MAY]),
    'More/Photos/Photo Details.csv': details(['2.MOV', JUNE]),
  })
  const copies = folder('copies', {
    'a.HEIC': 'photo', 'a.MOV': 'old video', 'b.HEIC': 'second photo', 'b.MOV': 'second video',
    'c.HEIC': 'live', 'c.MOV': 'live moving',
  })
  await inBothOrders([icloud, copies], () => {
    expect(groups()).toEqual([['Photos/3.HEIC', 'Photos/3.MOV', 'c.HEIC', 'c.MOV']])
  })

  // Without the export, nothing tells them apart.
  const { sources } = await project.info()
  await project.removeSource(sources.find(({ path }) => path === icloud)!.id)
  expect(groups()).toEqual([['a.HEIC', 'a.MOV'], ['b.HEIC', 'b.MOV'], ['c.HEIC', 'c.MOV']])
})

test.each([
  ['of only the video', ['video']],
  ['with a blank date', ['blank']],
  ['with an unreadable date', ['unreadable']],
  ['with two dates', ['contradicted']],
  ['of every kind', ['blank', 'unreadable', 'contradicted', 'video']],
])('a copy without a known date changes neither dates nor groups, whatever is scanned first: %s', async (_kind, extra) => {
  const icloud = folder('icloud', {
    'Photos/1.HEIC': 'live', 'Photos/1.MOV': 'live moving',
    'Photos/2.HEIC': 'photo', 'Photos/2.MOV': 'old video',
    // Told apart by their dates only, in different folders.
    'Photos/3.HEIC': 'second photo', 'More/Photos/3.MOV': 'second video',
    'Photos/Photo Details.csv': details(['1.HEIC', JUNE], ['2.HEIC', MAY], ['2.MOV', JUNE], ['3.HEIC', MAY]),
    'More/Photos/Photo Details.csv': details(['3.MOV', JUNE]),
  })
  const copies = folder('copies', {
    'a.HEIC': 'live', 'a.MOV': 'live moving', 'b.HEIC': 'photo', 'b.MOV': 'old video',
    'c.HEIC': 'second photo', 'c.MOV': 'second video',
  })
  // Each has an entry, with a date that is missing, unreadable or contradicted.
  const names = ['91.HEIC', '91.MOV', '92.HEIC', '92.MOV', '93.HEIC', '93.MOV']
  const contents = ['live', 'live moving', 'photo', 'old video', 'second photo', 'second video']
  const undated = (name: string, ...csvs: string[]) =>
    folder(name, {
      ...Object.fromEntries(names.map((file, index) => [`Photos/${name} ${file}`, contents[index]!])),
      ...Object.fromEntries(csvs.map((csv, index) => [`Photos/Photo Details-${index}.csv`, csv])),
    })
  const all = (name: string, date: string) => details(...names.map((file) => [`${name} ${file}`, date] as [string, string]))
  undated('blank', all('blank', '').replaceAll('" GMT"', ''))
  undated('unreadable', all('unreadable', 'some day'))
  undated('contradicted', all('contradicted', JUNE), all('contradicted', MAY))
  // As a file without a still.
  folder('video', { 'Photos/99.MOV': 'live moving', 'Photos/Photo Details.csv': details(['99.MOV', '']) })
  const sources = [icloud, copies, ...extra.map((name) => join(root, name))]
  for (const dir of sources) for (const file of Object.keys(snapshot(dir))) utimesSync(join(dir, file), 1000, 1000)

  const seen: unknown[] = []
  await inBothOrders(sources, () => {
    expect(dateOf('Photos/1.HEIC')).toBe(june)
    expect(dateOf('Photos/1.MOV')).toBe(june)
    const groupOf = (path: string) => items().find(({ id }) => id === itemAt(path))!.group
    expect(groupOf('Photos/1.MOV')).toBe(groupOf('Photos/1.HEIC'))
    expect(groupOf('Photos/1.MOV')).not.toBeNull()
    for (const path of ['Photos/2.HEIC', 'Photos/2.MOV', 'Photos/3.HEIC', 'More/Photos/3.MOV']) expect(groupOf(path)).toBeNull()
    seen.push(groups())
  })
  expect(seen[1]).toEqual(seen[0])
})

test('a rescan follows changes to the CSV files, without reading media', async () => {
  const dir = folder('icloud', {
    'Photos/a.JPG': 'a', 'Photos/b.JPG': 'b',
    'Photos/Photo Details.csv': details(['a.JPG', JUNE, 'no,yes,no']),
    'Albums/One.csv': 'imgName\na.JPG', 'Albums/Two.csv': 'imgName\na.JPG\nb.JPG',
  })
  utimesSync(join(dir, 'Photos/a.JPG'), 1000, 1000)
  const id = await addAndScan(dir)
  expect(metadata()).toEqual({ 'Photos/a.JPG': { takenAt: june, hidden: 1, albums: ['One', 'Two'] } })
  expect(dateOf('Photos/a.JPG')).toBe(june)

  // Nothing changed, so only the row of the source is written: at the start, after listing its files, and at the end.
  const rowsWritten = project.db.prepare('SELECT total_changes()').pluck()
  const before = rowsWritten.get() as number
  await rescan(id)
  expect((rowsWritten.get() as number) - before).toBe(3)

  writeFileSync(join(dir, 'Photos/Photo Details.csv'), details(['a.JPG', MAY], ['b.JPG', JUNE]))
  rmSync(join(dir, 'Albums/Two.csv'))
  await rescan(id)
  expect(hashed).toEqual([])
  expect(metadata()).toEqual({
    'Photos/a.JPG': { takenAt: may, hidden: 0, albums: ['One'] },
    'Photos/b.JPG': { takenAt: june, hidden: 0, albums: [] },
  })
  expect(dateOf('Photos/a.JPG')).toBe(may)
  expect(albumTitles()).toEqual(['One'])

  // Without any, the file's own date counts.
  rmSync(join(dir, 'Photos/Photo Details.csv'))
  await rescan(id)
  expect(metadata()).toEqual({})
  expect(dateOf('Photos/a.JPG')).toBe(1_000_000)
})

test('metadata is that of the folder and kind the source has now, and goes with the source', async () => {
  const before = folder('before', {
    'Photos/a.JPG': 'a', 'Photos/Photo Details.csv': details(['a.JPG', JUNE, 'no,yes,no']), 'Albums/One.csv': 'imgName\na.JPG',
  })
  const after = folder('after', {
    'Photos/a.JPG': 'A', 'Photos/Photo Details.csv': details(['a.JPG', MAY]), 'Albums/Two.csv': 'imgName\na.JPG\ngone.JPG',
  })
  const other = folder('other', { 'copy.JPG': 'a' })
  utimesSync(join(other, 'copy.JPG'), 1000, 1000)
  utimesSync(join(after, 'Photos/a.JPG'), 2000, 2000)
  const id = await addAndScan(before)
  await addAndScan(other)
  // The same photo in another source has the date too.
  expect(dateOf('copy.JPG')).toBe(june)

  await project.repointSource(id, after)
  await rescan(id)
  const inAfter = { 'Photos/a.JPG': { takenAt: may, hidden: 0, albums: ['Two'] } }
  expect(metadata()).toEqual(inAfter)
  expect(albumTitles()).toEqual(['Two'])
  expect(dateOf('Photos/a.JPG')).toBe(may)
  expect(dateOf('copy.JPG')).toBe(1_000_000)
  const problem = [{ path: 'Albums/Two.csv', error: '1 entry matches no file in this source.' }]
  expect((await project.info()).sources[0]!.unreadable).toEqual(problem)

  project.updateSource(id, { kind: 'folder' })
  expect(await scanOf(id)).toEqual({ state: 'waiting' })
  await rescan(id)
  expect(hashed).toEqual([])
  expect(metadata()).toEqual({})
  expect(albumTitles()).toEqual([])
  expect((await project.info()).sources[0]!.unreadable).toEqual([])
  expect(dateOf('Photos/a.JPG')).toBe(2_000_000)

  project.updateSource(id, { kind: 'icloud' })
  await rescan(id)
  expect(metadata()).toEqual(inAfter)
  expect((await project.info()).sources[0]!.unreadable).toEqual(problem)
  await project.removeSource(id)
  expect(project.db.prepare('SELECT (SELECT count(*) FROM albums) + (SELECT count(*) FROM album_files)').pluck().get()).toBe(0)
})

test('metadata is there before the media is read, and after an interruption', async () => {
  const dir = folder('icloud', {
    'Photos/a.JPG': 'a', 'Photos/Photo Details.csv': details(['a.JPG', JUNE]), 'Albums/One.csv': 'imgName\na.JPG',
  })
  await reopen((_path, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason as Error))
  }))
  const id = await project.addSource(dir)
  project.scan(id)
  await vi.waitFor(async () => expect(await scanOf(id)).toMatchObject({ state: 'reading' }))
  expect(metadata()).toEqual({ 'Photos/a.JPG': { takenAt: june, hidden: 0, albums: ['One'] } })
  await reopen()
  project.resumeScans()
  await settled()
  expect(metadata()).toEqual({ 'Photos/a.JPG': { takenAt: june, hidden: 0, albums: ['One'] } })
  expect(dateOf('Photos/a.JPG')).toBe(june)
})

test('reports a CSV file that changes while it is read, and forgets nothing then, nor when the drive is disconnected', async () => {
  const dir = folder('icloud', { 'Photos/a.JPG': 'a', 'Photos/Photo Details.csv': details(['a.JPG', JUNE]) })
  const id = await addAndScan(dir)
  const before = { items: items(), metadata: metadata() }
  // The second time that the scan looks at the CSV file is after reading it.
  const onSecondLook = (action: (path: string) => void) => {
    let looks = 0
    return async (path: string) => {
      if (path.endsWith('.csv') && ++looks === 2) action(path)
      return stat(path)
    }
  }
  await reopen(countingHash, onSecondLook(() => renameSync(dir, join(root, 'away'))))
  await rescan(id)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is no longer there.` })
  expect({ items: items(), metadata: metadata() }).toEqual(before)
  renameSync(join(root, 'away'), dir)

  await reopen(countingHash, onSecondLook((path) => writeFileSync(path, details(['a.JPG', MAY, 'yes,yes,yes']))))
  await rescan(id)
  expect((await project.info()).sources[0]!.unreadable).toEqual([
    { path: 'Photos/Photo Details.csv', error: 'The file changed while it was read.' },
  ])
  expect({ items: items(), metadata: metadata() }).toEqual(before)
  await rescan(id)
  expect((await project.info()).sources[0]!.unreadable).toEqual([])
  expect(dateOf('Photos/a.JPG')).toBe(may)
})

test('a project from before metadata was read gets it when it is opened', async () => {
  const id = await addAndScan(join(fixtures, 'icloud'))
  await addAndScan(folder('plain', { 'a.jpg': 'a' }))
  const { db } = project
  const found = metadata()
  goBackTo(2)
  db.exec('DROP TABLE album_files; DROP TABLE albums')
  for (const column of ['has_metadata', 'taken_at', 'favorite', 'hidden', 'deleted']) db.exec(`ALTER TABLE files DROP COLUMN ${column}`)
  forgetContainerDates()
  await reopen()
  expect((await project.info()).sources.map(({ scan }) => scan.state)).toEqual(['waiting', 'finished'])
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect(hashed).toEqual([])
  expect(metadata()).toEqual(found)
})

test('an upgrade never shows the video of a hidden Live Photo, also if its still cannot be read or its drive is gone', async () => {
  await reopen((path, signal) => hashFile(path.endsWith('b.HEIC') ? `${path}.gone` : path, signal))
  await addAndScan(folder('icloud', {
    'Photos/a.HEIC': 'a', 'Photos/a.MOV': 'a moving', 'Photos/c.MOV': 'c moving',
    'Photos/Photo Details.csv': details(['a.HEIC', JUNE, 'no,yes,no'], ['c.MOV', JUNE]),
  }))
  // One of its stills couldn't be read.
  const unread = await addAndScan(folder('unread', {
    'Photos/b.HEIC': 'b', 'Photos/b.MOV': 'b moving', 'Photos/Photo Details.csv': details(['b.HEIC', JUNE, 'no,yes,no']),
  }))
  const stills = () =>
    project.db.prepare("SELECT path, still_path FROM files WHERE path LIKE '%.MOV' ORDER BY path").raw().all()
  const all = [['Photos/a.MOV', 'Photos/a.HEIC'], ['Photos/b.MOV', 'Photos/b.HEIC'], ['Photos/c.MOV', null]]
  expect(stills()).toEqual(all)
  /** Whether each item is left out, by the paths that the export would go through. */
  const leftOut = () =>
    project.db.prepare('SELECT path, left_out FROM current_files JOIN item_decisions USING (item_id) ORDER BY path').raw().all()
  const hidden = [['Photos/a.HEIC', 1], ['Photos/a.MOV', 1], ['Photos/b.MOV', 1], ['Photos/c.MOV', 0]]
  const isHidden = () => {
    expect(stills()).toEqual(all)
    expect(leftOut()).toEqual(hidden)
    expect(project.review({ kind: 'all' }).items.map(({ name }) => name)).toEqual(['c.MOV'])
  }
  isHidden()
  project.db.exec("UPDATE items SET decision = 'staged'")
  goBackTo(8)
  await reopen((path, signal) => hashFile(path.endsWith('b.HEIC') ? `${path}.gone` : path, signal))
  isHidden()
  await rescan(unread)
  isHidden()
  renameSync(join(root, 'unread'), join(root, 'away'))
  await rescan(unread)
  expect(await scanOf(unread)).toMatchObject({ state: 'failed' })
  isHidden()
})

/**
 * Leaves the open project as that version did, but for what the versions from 3 to 5 added. Returns the version it was.
 * What was decided is lost before version 7.
 */
function goBackTo(version: number): number {
  const current = project.db.pragma('user_version', { simple: true }) as number
  // The decisions of version 7 are not needed, but a view with that name has to be there.
  project.db.exec(`
    DROP TABLE settings; DROP VIEW item_decisions; DROP VIEW file_exclusions; DROP VIEW file_claims; DROP VIEW project_state;
    ALTER TABLE sources DROP COLUMN settled_version;
    CREATE VIEW item_decisions AS SELECT 1;
    DROP VIEW current_files`)
  if (version < 8) project.db.exec('DROP INDEX files_by_metadata_from')
  const columns = ['still_path', 'still_disproved', 'metadata_of']
  if (version < 8) columns.push('archived', 'trashed', 'partner_shared', 'description', 'metadata_from', 'edited_copy', 'metadata_disproved')
  for (const column of columns) {
    project.db.exec(`ALTER TABLE files DROP COLUMN ${column}`)
  }
  project.db.exec(`CREATE VIEW current_files AS SELECT files.* FROM files
    JOIN sources ON sources.id = files.source_id AND sources.folder_version = files.folder_version`)
  if (version < 7) {
    project.db.exec(`
      DROP VIEW item_decisions;
      DROP TABLE action_items;
      DROP TABLE actions;
      ALTER TABLE items DROP COLUMN decision;
      ALTER TABLE items DROP COLUMN decided_at;`)
  }
  if (version < 6) project.db.exec('ALTER TABLE items DROP COLUMN thumbnail_error')
  project.db.pragma(`user_version = ${version}`)
  return current
}

/** Leaves the open project as it was before the dates in videos were read, but for its version. */
function forgetContainerDates(): void {
  for (const column of ['container_captured_at', 'container_read']) project.db.exec(`ALTER TABLE items DROP COLUMN ${column}`)
}

/** The content of a photo's JSON in a Takeout. */
const google = (date: number, more: object = {}) =>
  JSON.stringify({ title: 'any', photoTakenTime: { timestamp: String(date / 1000) }, ...more })

test('an edited copy goes with its original in every source, and the original is the main one', async () => {
  const takeout = folder('takeout', {
    // Whichever of the two hashes comes first.
    'a/1.jpg': 'one', 'a/1-edited.jpg': 'one edited', 'a/1.jpg.json': google(june),
    'a/2.jpg': 'two', 'a/2-edited.jpg': 'two edited', 'a/2.jpg.json': google(june),
    'a/3.jpg': 'three', 'a/3-edited.jpg': 'three edited', 'a/3.jpg.json': google(june),
    'a/4.HEIC': 'four', 'a/4-edited.HEIC': 'four edited', 'a/4.MP4': 'four moving', 'a/4.HEIC.json': google(june),
    // Nothing says that these are of one photo.
    'a/5.jpg': 'five', 'a/5-2.jpg': 'five more',
  })
  const copies = folder('copies', { 'x.jpg': 'one edited', 'y.jpg': 'one', '3.jpg': 'three', '3-edited.jpg': 'three edited' })
  await inBothOrders([takeout, copies], () => {
    expect(groups()).toEqual([
      ['3-edited.jpg', '3.jpg', 'a/3-edited.jpg', 'a/3.jpg'],
      ['a/1-edited.jpg', 'a/1.jpg', 'x.jpg', 'y.jpg'],
      ['a/2-edited.jpg', 'a/2.jpg'],
      ['a/4-edited.HEIC', 'a/4.HEIC', 'a/4.MP4'],
    ])
    for (const name of ['1.jpg', '2.jpg', '3.jpg', '4.HEIC']) {
      const { hash, group } = items().find(({ id }) => id === itemAt(`a/${name}`))!
      expect(group, name).toBe(hash)
    }
    expect(dateOf('x.jpg')).toBe(june)
  })
  // Without the Takeout, nothing says that they belong together.
  await project.removeSource((await project.info()).sources.find(({ path }) => path === takeout)!.id)
  expect(groups()).toEqual([])
})

test('a rescan follows changes to a Takeout, without reading media again', async () => {
  const dir = folder('takeout', {
    'a/1.jpg': 'one', 'a/1-edited.jpg': 'one edited',
    'a/1.jpg.json': google(june, { trashed: true, favorited: true, description: 'Tab\tand “quotes” "' }),
    'a/metadata.json': '{ "title": "Trip" }',
  })
  for (const name of ['1.jpg', '1-edited.jpg']) utimesSync(join(dir, 'a', name), 1000, 1000)
  const id = await addAndScan(dir)
  const facts = () =>
    project.db
      .prepare(`
        SELECT path, taken_at AS takenAt, trashed, favorite, partner_shared AS partnerShared, description,
          iif(edited_copy, metadata_from, NULL) AS editedFrom FROM current_files WHERE role = 'media' ORDER BY path DESC`)
      .all()
  const described = { takenAt: june, trashed: 1, favorite: 1, partnerShared: 0, description: 'Tab\tand “quotes” "' }
  expect(facts()).toEqual([
    { path: 'a/1.jpg', ...described, editedFrom: null }, { path: 'a/1-edited.jpg', ...described, editedFrom: 'a/1.jpg' },
  ])
  expect(albumTitles()).toEqual(['Trip'])

  // Nothing changed, so only the row of the source is written: at the start, after listing its files, and at the end.
  const rowsWritten = project.db.prepare('SELECT total_changes()').pluck()
  const before = rowsWritten.get() as number
  await rescan(id)
  expect((rowsWritten.get() as number) - before).toBe(3)

  // The copy has a JSON of its own now.
  writeFileSync(join(dir, 'a/1-edited.jpg.json'), google(may, { googlePhotosOrigin: { fromPartnerSharing: {} } }))
  writeFileSync(join(dir, 'a/metadata.json'), '{ "title": "Holiday" }')
  await rescan(id)
  expect(facts()[1]).toEqual({
    path: 'a/1-edited.jpg', takenAt: may, trashed: 0, favorite: 0, partnerShared: 1, description: null, editedFrom: null,
  })
  expect([groups(), albumTitles(), dateOf('a/1-edited.jpg')]).toEqual([[], ['Holiday'], may])

  // And then the original is gone.
  rmSync(join(dir, 'a/1-edited.jpg.json'))
  await rescan(id)
  expect(groups()).toEqual([['a/1-edited.jpg', 'a/1.jpg']])
  renameSync(join(dir, 'a/1.jpg'), join(root, 'away.jpg'))
  await rescan(id)
  expect([groups(), dateOf('a/1-edited.jpg')]).toEqual([[], 1_000_000])
  // The scan that brings it back reads its content after the metadata.
  renameSync(join(root, 'away.jpg'), join(dir, 'a/1.jpg'))
  await rescan(id)
  expect([groups(), dateOf('a/1-edited.jpg')]).toEqual([[['a/1-edited.jpg', 'a/1.jpg']], june])

  project.updateSource(id, { kind: 'folder' })
  await rescan(id)
  expect(hashed).toEqual([])
  const plain = { takenAt: null, trashed: 0, favorite: 0, partnerShared: 0, description: null, editedFrom: null }
  expect(facts()).toEqual([{ path: 'a/1.jpg', ...plain }, { path: 'a/1-edited.jpg', ...plain }])
  expect([groups(), albumTitles(), dateOf('a/1.jpg')]).toEqual([[], [], 1_000_000])
})

test('a Takeout is dated before an iCloud export, whose dates have no seconds, and tells only pairs apart that are not of one day', async () => {
  const takeout = folder('takeout', {
    'a.jpg': 'photo', 'a.jpg.json': google(june + 42_000), 'b.jpg': 'live', 'b.mp4': 'live moving',
    'b.jpg.json': google(june), 'b.mp4.json': google(june + 24 * 3_600_000),
    // In an album, which has files from any year.
    'c.jpg': 'photo of 2022', 'c.mp4': 'video of 2025', 'c.jpg.json': google(june), 'c.mp4.json': google(may),
  })
  const icloud = folder('icloud', { 'Photos/a.JPG': 'photo', 'Photos/Photo Details.csv': details(['a.JPG', JUNE]) })
  await inBothOrders([takeout, icloud], () => {
    expect(dateOf('a.jpg')).toBe(june + 42_000)
    expect(groups()).toEqual([['b.jpg', 'b.mp4']])
    expect(dateOf('b.mp4')).toBe(june + 24 * 3_600_000)
    expect(dateOf('c.mp4')).toBe(may)
  })
})

/** What the files in the project say about the item at this path, and its date. */
function factsAt(path: string): unknown {
  const facts = project.db
    .prepare(`
      SELECT max(trashed) AS trashed, max(favorite) AS favorite, max(description) AS description, max(has_metadata) AS hasMetadata
      FROM current_files WHERE item_id = ?`)
    .get(itemAt(path)) as object
  return { ...facts, date: dateOf(path) }
}
const trashedIn = (date: number) => ({ trashed: 1, favorite: 1, description: 'Gone', hasMetadata: 1, date })
const notTrashed = (date: number) => ({ trashed: 0, favorite: 0, description: null, hasMetadata: 1, date })
const removeSource = async (dir: string) =>
  project.removeSource((await project.info()).sources.find(({ path }) => path === dir)!.id)

test.each([
  ['dates both', [['x.HEIC', JUNE], ['y.MOV', MAY]]],
  ['has only the video', [['y.MOV', MAY]]],
] as [string, [string, string][]][])('a video has nothing of a still that an iCloud export tells it apart from: %s', async (_what, rows) => {
  const more = { trashed: true, favorited: true, description: 'Gone' }
  const takeout = folder('takeout', {
    'IMG_1234.HEIC': 'still', 'IMG_1234.MOV': 'other video', 'IMG_1234.HEIC.json': google(june, more),
    'live.HEIC': 'live', 'live.MOV': 'live moving', 'live.HEIC.json': google(june, more),
  })
  const contents = { 'x.HEIC': 'still', 'y.MOV': 'other video' } as Record<string, string>
  const icloud = folder('icloud', {
    ...Object.fromEntries(rows.map(([name]) => [`Photos/${name}`, contents[name]!])), 'Photos/Photo Details.csv': details(...rows),
  })
  await inBothOrders([takeout, icloud], () => {
    expect(factsAt('IMG_1234.HEIC')).toEqual(trashedIn(june))
    expect(factsAt('IMG_1234.MOV')).toEqual(notTrashed(may))
    expect(factsAt('live.MOV')).toEqual(trashedIn(june))
    expect(groups()).toEqual([['live.HEIC', 'live.MOV']])
  })
  const videoRow = project.db.prepare("SELECT has_metadata, trashed, taken_at FROM current_files WHERE path = 'IMG_1234.MOV'").raw()
  expect(videoRow.get()).toEqual([0, 0, null])
  // A scan that finds nothing new leaves it so.
  await rescan((await project.info()).sources.find(({ path }) => path === takeout)!.id)
  expect(factsAt('IMG_1234.MOV')).toEqual(notTrashed(may))

  // Without that export, nothing tells them apart.
  await removeSource(icloud)
  expect(factsAt('IMG_1234.MOV')).toEqual(trashedIn(june))
  expect(groups()).toEqual([['IMG_1234.HEIC', 'IMG_1234.MOV'], ['live.HEIC', 'live.MOV']])
})

test('a copy has nothing of a photo that another export dates otherwise', async () => {
  const stem = 'signal-2023-01-14-10-11-12-131-attachment-1'
  const more = { trashed: true, favorited: true, description: 'Gone' }
  const takeout = folder('takeout', {
    'a.HEIC': 'one', 'a-sunset.HEIC': 'other', 'a-sunset.MOV': 'other moving', 'a.HEIC.json': google(june, more),
    'b.jpg': 'two', 'b-edited.jpg': 'two edited', 'b.jpg.json': google(june, more),
    [`${stem}.jpg`]: 'long', [`${stem}(1).jpg`]: 'other long',
    [`${stem}.jp.json`]: google(june, { ...more, title: `${stem}.jpg` }),
  })
  // Of another account. The entries of the edited copy and its original agree, whatever the seconds.
  const other = folder('other', {
    'x.HEIC': 'other', 'x.HEIC.json': google(may), 'y.jpg': 'other long', 'y.jpg.json': google(may),
    'z.jpg': 'two edited', 'z.jpg.json': google(june + 59_000),
  })
  await inBothOrders([takeout, other], () => {
    expect(factsAt('a-sunset.HEIC')).toEqual(notTrashed(may))
    // What it shared came by way of that still.
    expect(factsAt('a-sunset.MOV')).toMatchObject({ trashed: 0, hasMetadata: 0, date: may })
    expect(factsAt(`${stem}(1).jpg`)).toEqual(notTrashed(may))
    expect(factsAt(`${stem}.jpg`)).toEqual(trashedIn(june))
    expect(factsAt('b-edited.jpg')).toEqual(trashedIn(june))
    expect(groups()).toEqual([['a-sunset.HEIC', 'a-sunset.MOV', 'x.HEIC'], ['b-edited.jpg', 'b.jpg', 'z.jpg']])
  })
  await removeSource(other)
  for (const name of ['a-sunset.HEIC', 'a-sunset.MOV', `${stem}(1).jpg`]) expect(factsAt(name), name).toEqual(trashedIn(june))
  expect(groups()).toEqual([['a-sunset.HEIC', 'a-sunset.MOV', 'a.HEIC'], ['b-edited.jpg', 'b.jpg']])
})

/** The paths of the files whose items are discarded when the user discards the item at this path. */
function discardedWith(path: string): string[] {
  // Some are in Google's trash, and what is hidden can't be decided about.
  project.setIncludeSourceExcluded(true)
  const item = items().find(({ id }) => id === itemAt(path))!
  const shown = project.review({ kind: 'all' }).items.find(({ hash }) => hash === (item.group ?? item.hash))!
  decide(project.db, [shown], 'discarded')
  return project.db
    .prepare("SELECT path FROM current_files JOIN items ON items.id = item_id WHERE decision = 'discarded' ORDER BY path")
    .pluck()
    .all() as string[]
}

test('a discard does not reach a video that another Takeout dates otherwise than the still it is named after', async () => {
  const album = folder('takeout', {
    'Trip/IMG_1234.HEIC': 'still', 'Trip/IMG_1234.MOV': 'other video',
    'Trip/IMG_1234.HEIC.json': google(june, { trashed: true, favorited: true, description: 'Gone' }),
  })
  const other = folder('other', {
    'Photos from 2025/IMG_1234.MOV': 'other video', 'Photos from 2025/IMG_1234.MOV.json': google(may),
  })
  await inBothOrders([album, other], () => {
    expect(factsAt('Trip/IMG_1234.MOV')).toEqual(notTrashed(may))
    expect(groups()).toEqual([])
    expect(discardedWith('Trip/IMG_1234.HEIC')).toEqual(['Trip/IMG_1234.HEIC'])
  })
  // Nothing tells them apart any more. The one that was not discarded is not discarded by that.
  await removeSource(other)
  expect(groups()).toEqual([['Trip/IMG_1234.HEIC', 'Trip/IMG_1234.MOV']])
  expect(discardedWith('Trip/IMG_1234.HEIC')).toEqual(['Trip/IMG_1234.HEIC', 'Trip/IMG_1234.MOV'])
})

test.each([
  ['without a date', 'middle'],
  ['that cannot be read', ''],
])('a discard and a trash flag do not reach a video by way of a photo %s', async (_what, middle) => {
  const takeout = folder('takeout', {
    'beach.HEIC': 'original', 'beach.HEIC.json': google(june, { trashed: true, favorited: true, description: 'Gone' }),
    'beach-sunset.HEIC': middle, 'beach-sunset.MOV': 'other video',
  })
  const icloud = folder('icloud', { 'Photos/x.MOV': 'other video', 'Photos/Photo Details.csv': details(['x.MOV', MAY]) })
  await inBothOrders([takeout, icloud], () => {
    expect(factsAt('beach.HEIC')).toEqual(trashedIn(june))
    expect(factsAt('beach-sunset.MOV')).toEqual(notTrashed(may))
    // There is no telling whether the photo belongs to the one or the other.
    expect(project.db.prepare('SELECT path FROM current_files WHERE trashed').pluck().all()).toEqual(['beach.HEIC'])
    expect(groups()).toEqual([])
    expect(discardedWith('beach.HEIC')).toEqual(['beach.HEIC'])
  })
  await removeSource(icloud)
  expect(factsAt('beach-sunset.MOV')).toEqual(trashedIn(june))
  expect(groups()).toEqual(middle ? [['beach-sunset.HEIC', 'beach-sunset.MOV', 'beach.HEIC']] : [])
})

test('files are grouped again when the one that kept them apart is deleted', async () => {
  const dir = folder('photos', { 'IMG_1234.jpg': 'one', 'IMG_1234.jpeg': 'other', 'IMG_1234.MOV': 'moving' })
  const id = await addAndScan(dir)
  expect(groups()).toEqual([])
  rmSync(join(dir, 'IMG_1234.jpeg'))
  await rescan(id)
  expect(groups()).toEqual([['IMG_1234.MOV', 'IMG_1234.jpg']])
  writeFileSync(join(dir, 'IMG_1234.jpeg'), 'other')
  await rescan(id)
  expect(groups()).toEqual([])

  // One in the middle, by way of which a photo and its edited copy were linked to a video from another time.
  const takeout = folder('takeout', {
    'a.HEIC': 'a', 'a-edited.HEIC': 'a edited', 'a-sunset.HEIC': 'a sunset', 'a-sunset.MOV': 'other video', 'a.HEIC.json': google(june),
  })
  const second = await addAndScan(takeout)
  await addAndScan(folder('other', { 'x.MOV': 'other video', 'x.MOV.json': google(may) }))
  expect(groups()).toEqual([])
  rmSync(join(takeout, 'a-sunset.HEIC'))
  await rescan(second)
  expect(groups()).toEqual([['a-edited.HEIC', 'a.HEIC']])
})

test('a JSON that can be of a missing photo, or of two, flags nothing', async () => {
  const stem = 'signal-2023-01-14-10-11-12-131-attachment-1'
  const trashed = (title: string) => google(june, { title, trashed: true })
  const id = await addAndScan(
    folder('takeout', {
      [`x/${stem}(1).jpg`]: 'numbered', [`x/${stem}.jp.json`]: trashed(`${stem}.jpg`),
      'x/b(1).jpg': 'b', 'x/b.jpg(1).json': trashed('b.jpg'), 'x/b-2.jpg': 'b two', 'x/b-2(1).jpg': 'b two again',
      'x/b-2.supplemental-metadata.json': google(may),
      'y/a(1).jpg': 'a', 'y/a.jpg(1).jpg': 'other a', 'y/a.jpg(1).json': trashed('a.jpg'),
    }),
  )
  const flagged = project.db.prepare('SELECT path FROM current_files WHERE trashed').pluck().all()
  expect(flagged).toEqual(['x/b(1).jpg'])
  expect(groups()).toEqual([])
  expect((await project.info()).sources.find((source) => source.id === id)!.unreadable).toEqual([
    { path: 'y/a.jpg(1).json', error: 'It was not used: its name is not enough to tell which photo is meant.' },
  ])
})

test('reports the JSON files of a Takeout that it cannot use, and scans the rest', async () => {
  const dir = folder('takeout', {
    'a/1.jpg': 'one', 'a/1.jpg.json': '{ "photoTakenTime"', 'a/2.jpg': 'two', 'a/2.jpg.json': google(june),
    'a/3.jpg': 'three', 'a/3.jpg.json': '{ "photoTakenTime": { "timestamp": "99999999999999999999" } }',
    'a/4.jpg': 'four', 'a/4.jpg.json': '', 'a/null.json': 'null', 'a/list.json': '[1]',
  })
  utimesSync(join(dir, 'a/1.jpg'), 1000, 1000)
  const id = await addAndScan(dir)
  const damaged = 'It is damaged, and was not used.'
  expect((await project.info()).sources[0]!.unreadable).toEqual([
    { path: 'a/1.jpg.json', error: damaged },
    { path: 'a/3.jpg.json', error: 'Its date could not be understood.' },
    { path: 'a/4.jpg.json', error: damaged },
  ])
  expect([dateOf('a/1.jpg'), dateOf('a/2.jpg')]).toEqual([1_000_000, june])

  // One that changes while it is read.
  let looks = 0
  await reopen(countingHash, async (path) => {
    if (path.endsWith('2.jpg.json') && ++looks === 2) writeFileSync(path, google(may, { title: 'longer' }))
    return stat(path)
  })
  await rescan(id)
  expect((await project.info()).sources[0]!.unreadable).toContainEqual({
    path: 'a/2.jpg.json', error: 'The file changed while it was read.',
  })
  await rescan(id)
  expect(dateOf('a/2.jpg')).toBe(may)
})

test('a Takeout scanned before its metadata was read gets it when the project is opened, without being hashed', async () => {
  const id = await addAndScan(join(fixtures, 'takeout-1'))
  await addAndScan(join(fixtures, 'icloud'))
  const found = { items: items(), groups: groups(), described: bySha1(described('takeout-1')) }
  expect(found.described).toEqual(
    bySha1(expectedIn('takeout-1')).map((item) => ({
      ...item, albums: (item as unknown as { albums: { source: string }[] }).albums.filter(({ source }) => source === 'takeout-1'),
    })),
  )
  // As the version before left it.
  const { db } = project
  db.prepare('DELETE FROM albums WHERE source_id = ?').run(id)
  db.prepare('UPDATE files SET has_metadata = 0, taken_at = NULL, favorite = 0 WHERE source_id = ?').run(id)
  db.exec('UPDATE items SET group_id = NULL, captured_at = 1000')
  const decided = () => project.db.prepare('SELECT id, decision, decided_at FROM items ORDER BY id').all()
  db.exec("UPDATE items SET decision = iif(id % 2, 'staged', 'discarded'), decided_at = id")
  const decidedBefore = decided()
  const version = goBackTo(7)
  await reopen()
  expect(project.db.pragma('user_version', { simple: true })).toBe(version)
  expect((await project.info()).sources.map(({ scan }) => scan.state)).toEqual(['waiting', 'finished'])
  project.resumeScans()
  await settled()
  expect(hashed).toEqual([])
  const inTakeout = new Set(found.described.map(({ sha1 }) => sha1))
  const ofTakeout = (rows: ItemRow[]) => rows.filter(({ hash }) => inTakeout.has(hash))
  // It has no JSON, so nothing about it changed.
  const isDated = ({ id }: ItemRow) => id !== itemAt('Takeout/Google Photos/Photos from 2018/scan_0001.jpg')
  expect(ofTakeout(items()).filter(isDated)).toEqual(ofTakeout(found.items).filter(isDated))
  // Items are put in groups, and what the user decided about each stays.
  expect(decided()).toEqual(decidedBefore)
})

test('an export knows the date of a video better than the video, which changes no group', async () => {
  const [inLive, inOther] = [new Date('2020-01-01T00:00:00Z'), new Date('2021-01-01T00:00:00Z')]
  const [live, other] = [await video('live', 'mov', inLive), await video('other', 'mp4', inOther)]
  const icloud = folder('icloud', {
    'Photos/1.HEIC': 'live', 'Photos/1.MOV': live.bytes,
    'Photos/2.MP4': other.bytes,
    'Photos/Photo Details.csv': details(['1.HEIC', JUNE], ['2.MP4', MAY]),
  })
  const copies = folder('copies', { 'a.HEIC': 'live', 'a.MOV': live.bytes, 'b.mp4': other.bytes })
  await inBothOrders([icloud, copies], () => {
    expect(dateOf('Photos/1.MOV')).toBe(june)
    expect(dateOf('Photos/2.MP4')).toBe(may)
    expect(groups()).toEqual([['Photos/1.HEIC', 'Photos/1.MOV', 'a.HEIC', 'a.MOV']])
  })

  // Without the export, the date in the video counts. The still has another one, but they belong together.
  await project.removeSource((await project.info()).sources.find(({ path }) => path === icloud)!.id)
  expect(dateOf('a.MOV')).toBe(inLive.getTime())
  expect(dateOf('b.mp4')).toBe(inOther.getTime())
  expect(groups()).toEqual([['a.HEIC', 'a.MOV']])
})

test('videos scanned before their own date was read get it when the project is opened, without being hashed', async () => {
  const icloud = join(fixtures, 'icloud')
  const [plain, noVideo] = [join(root, 'plain'), folder('no video', { 'a.jpg': 'a' })]
  cpSync(join(fixtures, 'folder'), plain, { recursive: true, preserveTimestamps: true })
  for (const source of [icloud, plain, noVideo]) await addAndScan(source)
  const clip = '2023/Camera/clip.mp4'
  const found = { items: items(), groups: groups(), files: files() }

  /** As the version before left it. */
  const goBack = () => {
    forgetContainerDates()
    goBackTo(3)
    const fromFile = project.db.prepare(`
      UPDATE items SET captured_at = (SELECT min(modified_at) FROM files WHERE item_id = items.id) WHERE id = ?`)
    for (const path of [clip, '2023/Phone/trimmed.mov', '2009/VIDEO_0001.3gp']) fromFile.run(itemAt(path))
  }
  goBack()
  await reopen()
  expect((await project.info()).sources.map(({ scan }) => scan.state)).toEqual(['waiting', 'waiting', 'finished'])
  expect(items()).not.toEqual(found.items)
  project.resumeScans()
  await settled()
  expect(hashed).toEqual([])
  expect({ items: items(), groups: groups(), files: files() }).toEqual(found)

  // Once is enough, also for a video without a date.
  const unread = () =>
    project.db.prepare("SELECT count(*) FROM items WHERE type = 'video' AND NOT container_read").pluck().get()
  expect(unread()).toBe(0)

  // A video that isn't there then gets its date when it is back.
  goBack()
  const away = join(root, 'clip.mp4')
  renameSync(join(plain, clip), away)
  await reopen()
  project.resumeScans()
  await settled()
  expect(unread()).toBe(1)
  renameSync(away, join(plain, clip))
  await rescan((await project.info()).sources[1]!.id)
  expect(hashed).toEqual([join(plain, clip)])
  expect(items().find(({ id }) => id === itemAt(clip))).toEqual(found.items.find(({ id }) => id === itemAt(clip)))
})

test('M4V and 3GP videos scanned when only MP4 and MOV were read get their date, without being hashed', async () => {
  const takenAt = new Date('2009-08-15T13:20:40Z')
  const [m4v, old] = [await video('film', 'm4v', takenAt), await video('old phone', '3gp', takenAt)]
  const mp4 = await video('clip', 'mp4', takenAt)
  const sources: Record<string, string | Buffer>[] = [
    { 'a.M4V': m4v.bytes }, { 'b.3gp': old.bytes }, { 'c.3gpp': old.bytes },
    { 'd.mp4': mp4.bytes, 'd.jpg': 'd' },
  ]
  for (const [index, content] of sources.entries()) await addAndScan(folder(`source ${index}`, content))
  const found = items()
  expect(dateOf('a.M4V')).toBe(takenAt.getTime())
  expect(dateOf('c.3gpp')).toBe(takenAt.getTime())

  // As the version before left it.
  for (const path of ['a.M4V', 'b.3gp']) {
    project.db.prepare('UPDATE items SET container_captured_at = NULL, container_read = 0, captured_at = 1000 WHERE id = ?').run(itemAt(path))
  }
  const version = goBackTo(4)
  await reopen()
  expect((await project.info()).sources.map(({ scan }) => scan.state)).toEqual(['waiting', 'waiting', 'waiting', 'finished'])
  project.resumeScans()
  await settled()
  expect(hashed).toEqual([])
  expect(items()).toEqual(found)

  // Once is enough.
  await reopen()
  expect(project.db.pragma('user_version', { simple: true })).toBe(version)
  expect((await project.info()).sources.map(({ scan }) => scan.state)).toEqual(Array(4).fill('finished'))
})

test('a stored video that cannot be read for its date stays as it is, and is tried again', async () => {
  const takenAt = new Date('2020-01-01T00:00:00Z')
  const dir = folder('export', { 'a.mp4': (await video('a', 'mp4', takenAt)).bytes })
  utimesSync(join(dir, 'a.mp4'), 1000, 1000)
  const id = await addAndScan(dir)
  project.db.exec('UPDATE items SET container_captured_at = NULL, container_read = 0, captured_at = 1000000')
  const before = { items: items(), files: files() }
  let looks = 0
  // The second time is after reading it.
  await reopen(countingHash, (path) => (++looks === 2 ? Promise.reject(new Error('unreadable')) : stat(path)))
  await rescan(id)
  expect(looks).toBe(2)
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect({ items: items(), files: files() }).toEqual(before)
  await rescan(id)
  expect(hashed).toEqual([])
  expect(dateOf('a.mp4')).toBe(takenAt.getTime())
})

test('goes on after an interruption without hashing the finished files again', async () => {
  const readBeforeClosing = 10
  const finished: string[] = []
  await reopen(async (path, signal) => {
    hashed.push(path)
    if (hashed.length > readBeforeClosing) {
      // Still being read when the project is closed.
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error))
      })
    }
    finished.push(path)
    return hashFile(path, signal)
  })
  const takeout = join(fixtures, 'takeout-1')
  const { mediaFiles } = expected.sources[0]!
  const id = await project.addSource(takeout)
  project.scan(id)
  await vi.waitFor(async () => {
    expect(await scanOf(id)).toMatchObject({ state: 'reading', doneFiles: readBeforeClosing, totalFiles: mediaFiles })
  }, 30_000)

  await reopen()
  expect(await scanOf(id)).toEqual({ state: 'waiting' })
  project.resumeScans()
  await settled()
  expect(hashed).toHaveLength(mediaFiles - readBeforeClosing)
  expect(hashed.filter((path) => finished.includes(path))).toEqual([])
  const inTakeout = expected.items.filter(({ locations }) => locations.some(({ source }) => source === 'takeout-1'))
  expect((await project.info()).items).toBe(inTakeout.length)

  // With nothing left to do, opening it again doesn't scan.
  await reopen()
  project.resumeScans()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect(hashed).toEqual([])
})

test('tells how far it is within a large file, and stops there', async () => {
  const file = join(folder('large', { 'a.mp4': '' }), 'a.mp4')
  truncateSync(file, 1024 ** 3)
  let bytesRead = 0
  const stop = new AbortController()
  const result = hashFile(file, stop.signal, (bytes) => {
    bytesRead += bytes
    if (bytesRead > 50_000_000) stop.abort()
  })
  await expect(result).rejects.toThrow('aborted')
  expect(bytesRead).toBeLessThan(1024 ** 3 / 2)

  // The checksum is of the content alone: https://en.wikipedia.org/wiki/SHA-1#Example_hashes
  truncateSync(file, 0)
  expect(await hashFile(file, new AbortController().signal)).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709')
})

test('a rescan reads only the files that were added or changed', async () => {
  const dir = join(root, 'export')
  cpSync(join(fixtures, 'folder'), dir, { recursive: true, preserveTimestamps: true })
  const id = await addAndScan(dir)
  const before = items()

  writeFileSync(join(dir, '2023/new.png'), 'new')
  await rescan(id)
  expect(hashed).toEqual([join(dir, '2023/new.png')])
  const added = items().filter((item) => !before.some(({ hash }) => hash === item.hash))
  expect(added).toHaveLength(1)
  expect(items()).toHaveLength(before.length + 1)
  expect((await project.info()).sources[0]).toMatchObject({ mediaFiles: expected.sources[3]!.mediaFiles + 1 })

  // A second location of an item that is there already.
  writeFileSync(join(dir, 'copy.png'), 'new')
  await rescan(id)
  expect(items()).toHaveLength(before.length + 1)

  // As long as before, so only the time tells.
  writeFileSync(join(dir, '2023/new.png'), 'NEW')
  utimesSync(join(dir, '2023/new.png'), 1000, 1000)
  rmSync(join(dir, 'copy.png'))
  await rescan(id)
  expect(hashed).toEqual([join(dir, '2023/new.png')])
  expect(items()).toHaveLength(before.length + 1)
  expect(items().map(({ hash }) => hash)).not.toContain(added[0]!.hash)
})

test('an item stays when its file is renamed, goes when it is deleted, and comes back with it', async () => {
  const dir = folder('export', { 'a/1.jpg': 'one', 'a/2.jpg': 'two', 'a/2.jpg.json': '{}', 'a/3.jpg': 'three' })
  const id = await addAndScan(dir)
  const [one, two] = [itemAt('a/1.jpg'), itemAt('a/2.jpg')]
  renameSync(join(dir, 'a/1.jpg'), join(dir, 'b.jpg'))
  rmSync(join(dir, 'a/2.jpg'))
  rmSync(join(dir, 'a/2.jpg.json'))
  await rescan(id)
  expect(itemAt('b.jpg')).toBe(one)
  expect(new Set(items().map((item) => item.id))).toEqual(new Set([one, itemAt('a/3.jpg')]))
  expect(project.db.prepare('SELECT path FROM files ORDER BY path').pluck().all()).toEqual(['a/3.jpg', 'b.jpg'])

  // What was decided about it still holds.
  writeFileSync(join(dir, 'c.jpg'), 'two')
  await rescan(id)
  expect(itemAt('c.jpg')).toBe(two)
})

test('an item whose file was renamed survives an interruption, and another source being removed meanwhile', async () => {
  let stuck = false
  await reopen((path, signal) =>
    stuck
      ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)))
      : hashFile(path, signal),
  )
  const dir = folder('export', { 'a.jpg': 'one' })
  const id = await addAndScan(dir)
  const other = await addAndScan(folder('other', { 'c.jpg': 'three' }))
  const one = itemAt('a.jpg')
  renameSync(join(dir, 'a.jpg'), join(dir, 'b.jpg'))
  stuck = true
  project.scan(id)
  await vi.waitFor(async () => expect(await scanOf(id)).toMatchObject({ state: 'reading' }))
  await project.removeSource(other)
  expect((await project.info()).items).toBe(0)

  await reopen()
  project.resumeScans()
  await settled()
  expect(itemAt('b.jpg')).toBe(one)
  expect(items()).toHaveLength(1)
})

test('a video goes with the still it was taken with, in every folder', async () => {
  const dir = folder('export', {
    'x/1.HEIC': 'still', 'x/1.MOV': 'video', 'x/1.JPG': 'of something else', 'x/1.MOV.json': '{}',
    'x/10.MOV': 'other video', 'x/1/1.JPG': 'in a folder of that name', 'y/1.MOV': 'yet another',
    // The first still again, with its video under another name.
    'album/2.HEIC': 'still', 'album/2.MP4': 'video, recompressed',
    'z/3.jpg': 'third', 'z/3.mov': 'third video',
  })
  const id = await addAndScan(dir)
  const first = ['album/2.HEIC', 'album/2.MP4', 'x/1.HEIC', 'x/1.MOV']
  expect(groups()).toEqual([first, ['z/3.jpg', 'z/3.mov']])

  rmSync(join(dir, 'album'), { recursive: true })
  rmSync(join(dir, 'z/3.mov'))
  await rescan(id)
  expect(groups()).toEqual([['x/1.HEIC', 'x/1.MOV']])

  // Without the HEIC, the JPEG is the best guess. Until the HEIC is back.
  renameSync(join(dir, 'x/1.HEIC'), join(root, '1.HEIC'))
  await rescan(id)
  expect(groups()).toEqual([['x/1.JPG', 'x/1.MOV']])
  renameSync(join(root, '1.HEIC'), join(dir, 'x/1.HEIC'))
  await rescan(id)
  expect(groups()).toEqual([['x/1.HEIC', 'x/1.MOV']])
})

test('removing a source keeps the items that are in another one, without the pairs it had', async () => {
  const one = await addAndScan(folder('one', { '1.jpg': 'shared', '1.mov': 'video', '2.jpg': 'two', '2.mov': 'two moving' }))
  await addAndScan(folder('two', { 'a.jpg': 'shared', 'b.jpg': 'b' }))
  expect(groups()).toHaveLength(2)
  await project.removeSource(one)
  expect(new Set(items().map((item) => item.id))).toEqual(new Set([itemAt('a.jpg'), itemAt('b.jpg')]))
  expect(groups()).toEqual([])
  expect((await project.info()).items).toBe(2)
})

test('a removed or re-pointed source stops being scanned, and the next one gets its turn', async () => {
  const never: typeof hashFile = (path, signal) =>
    path.includes('stuck')
      ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)))
      : hashFile(path, signal)
  await reopen(never)
  const stuck = folder('stuck', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const first = await project.addSource(stuck)
  const second = await project.addSource(folder('second', { 'c.jpg': 'c' }))
  project.resumeScans()
  await vi.waitFor(async () => expect(await scanOf(first)).toMatchObject({ state: 'reading' }))
  expect(await scanOf(second)).toEqual({ state: 'waiting' })

  renameSync(stuck, join(root, 'moved'))
  await project.repointSource(first, join(root, 'moved'))
  project.scan(first)
  await settled()
  expect((await project.info()).items).toBe(3)

  const third = await project.addSource(folder('stuck again', { 'd.jpg': 'd' }))
  project.scan(third)
  await vi.waitFor(async () => expect(await scanOf(third)).toMatchObject({ state: 'reading' }))
  await project.removeSource(third)
  await rescan(second)
  expect((await project.info()).sources.map(({ scan }) => scan.state)).toEqual(['finished', 'finished'])
})

test('reports files it cannot read, and tries them again', async () => {
  let broken = true
  await reopen((path, signal) => (broken && path.endsWith('bad.jpg') ? hashFile(`${path}.gone`, signal) : hashFile(path, signal)))
  const dir = folder('export', { 'bad.jpg': 'bad', 'empty.jpg': '', 'good.jpg': 'good' })
  const id = await addAndScan(dir)
  expect((await project.info()).sources[0]!.unreadable).toEqual([
    { path: 'bad.jpg', error: expect.stringContaining('ENOENT') as string },
    { path: 'empty.jpg', error: 'The file is empty.' },
  ])
  expect((await project.info()).items).toBe(1)
  broken = false
  await rescan(id)
  expect((await project.info()).sources[0]!.unreadable).toMatchObject([{ path: 'empty.jpg' }])
  expect((await project.info()).items).toBe(2)
})

test('fails without forgetting anything when the drive is disconnected', async () => {
  const dir = folder('drive', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  const before = items()
  renameSync(dir, join(root, 'away'))
  await rescan(id)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is not there.` })
  expect(items()).toEqual(before)

  // While it reads the files this time.
  renameSync(join(root, 'away'), dir)
  writeFileSync(join(dir, 'c.jpg'), 'c')
  await reopen(async (path, signal) => {
    renameSync(dir, join(root, 'away'))
    return hashFile(path, signal)
  })
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is no longer there.` })
  expect((await project.info()).sources[0]!.unreadable).toEqual([])
  expect(items()).toEqual(before)
})

/** What must stay the same while a source can't be read: every file with its item. */
const files = () => project.db.prepare('SELECT source_id, path, item_id, error FROM files ORDER BY source_id, path').all()

test('forgets nothing when the drive is disconnected while the files are listed', async () => {
  const dir = folder('drive', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  let connected = true
  await reopen(countingHash, (path) => {
    // The folder was listed, and none of its files looked at.
    if (connected) renameSync(dir, join(root, 'away'))
    connected = false
    return stat(path)
  })
  await rescan(id)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is no longer there.` })
  expect({ items: items(), files: files() }).toEqual(before)
  expect((await project.info()).sources[0]).toMatchObject({ missing: true, mediaFiles: 2 })

  // Not finished, so it goes on when the project is opened with the drive connected.
  renameSync(join(root, 'away'), dir)
  await reopen()
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect({ items: items(), files: files() }).toEqual(before)
  expect(hashed).toEqual([])
})

test('forgets nothing when the drive is disconnected for a moment', async () => {
  const dir = folder('drive', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  let isFirst = true
  await reopen(countingHash, async (path) => {
    if (!isFirst) return stat(path)
    isFirst = false
    renameSync(dir, join(root, 'away'))
    try {
      return statSync(path)
    } finally {
      renameSync(join(root, 'away'), dir)
    }
  })
  await rescan(id)
  expect(isFirst).toBe(false)
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect({ items: items(), files: files() }).toEqual(before)
})

test('does not take files for deleted when the drive comes back before the scan ends', async () => {
  const dir = folder('drive', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  let asked = 0
  await reopen(countingHash, async (path) => {
    asked += 1
    // One file is found, and the other one isn't, twice.
    if (asked === 1) {
      const info = statSync(path)
      renameSync(dir, join(root, 'away'))
      return info
    }
    const isLast = asked === 3
    try {
      return await stat(path)
    } finally {
      if (isLast) renameSync(join(root, 'away'), dir)
    }
  })
  await rescan(id)
  expect({ items: items(), files: files() }).toEqual(before)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is no longer there.` })
})

test('does not finish when the drive is disconnected right after the last file was looked at', async () => {
  const dir = folder('drive', { 'a.jpg': 'a' })
  const id = await addAndScan(dir)
  await reopen(countingHash, async (path) => {
    const info = await stat(path)
    renameSync(dir, join(root, 'away'))
    return info
  })
  await rescan(id)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is no longer there.` })
})

test('forgets nothing when a disconnected drive leaves an empty folder', async () => {
  const dir = folder('drive', { 'a.jpg': 'a', 'b/c.jpg': 'c' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  renameSync(dir, join(root, 'away'))
  // macOS writes this into any folder it shows.
  folder('drive', { '.DS_Store': '' })
  await rescan(id)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: expect.stringContaining('has no photos or videos now') as string })
  expect({ items: items(), files: files() }).toEqual(before)
  expect((await project.info()).sources[0]).toMatchObject({ mediaFiles: 2 })

  rmSync(dir, { recursive: true })
  renameSync(join(root, 'away'), dir)
  await rescan(id)
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect({ items: items(), files: files() }).toEqual(before)
  expect(hashed).toEqual([])
})

test('a scan that never began does not take an empty folder for the source', async () => {
  const dir = folder('drive', { 'a.jpg': 'a' })
  const id = await project.addSource(dir)
  renameSync(dir, join(root, 'away'))
  mkdirSync(dir)
  await reopen()
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'failed' })
})

test.each([
  ['nothing', {}],
  ['only system files', { '.DS_Store': '', 'desktop.ini': '' }],
])('forgets nothing when a re-pointed scan goes on in a folder with %s', async (_, left) => {
  const dir = folder('before', { 'a.jpg': 'one', 'b.jpg': 'two', 'b.mov': 'two moving' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  const moved = join(root, 'after')
  renameSync(dir, moved)
  await project.repointSource(id, moved)
  await project.close()

  renameSync(moved, join(root, 'away'))
  mkdirSync(moved)
  folder('after', left)
  await reopen()
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toEqual({ state: 'failed', error: expect.stringContaining('has no photos or videos now') as string })
  // Even when that folder is picked, and the count is of what is in it.
  await project.repointSource(id, moved)
  await rescan(id)
  expect(await scanOf(id)).toMatchObject({ state: 'failed' })

  rmSync(moved, { recursive: true })
  renameSync(join(root, 'away'), moved)
  await reopen()
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect(hashed).toHaveLength(3)
  expect({ items: items(), files: files() }).toEqual(before)
})

test('items get their date and group from their other source when a re-pointed scan fails', async () => {
  const dir = folder('pair', { 'p.jpg': 'still', 'p.mov': 'moving' })
  for (const name of ['p.jpg', 'p.mov']) utimesSync(join(dir, name), 1000, 1000)
  const other = folder('apart', { 'x.jpg': 'still', 'y.mov': 'moving' })
  for (const name of ['x.jpg', 'y.mov']) utimesSync(join(other, name), 2000, 2000)
  const id = await addAndScan(dir)
  await addAndScan(other)
  const before = items()
  const [still, moving] = [itemAt('x.jpg'), itemAt('y.mov')]
  const hash = before.find((item) => item.id === still)!.hash
  expect(before).toMatchObject([
    { capturedAt: 1_000_000, group: hash },
    { capturedAt: 1_000_000, group: hash },
  ])

  const alone = [still, moving].map((item) => expect.objectContaining({ id: item, capturedAt: 2_000_000, group: null }) as ItemRow)
  await project.repointSource(id, folder('elsewhere', { '.DS_Store': '' }))
  await rescan(id)
  expect(await scanOf(id)).toMatchObject({ state: 'failed' })
  expect(items()).toHaveLength(2)
  expect(items()).toEqual(expect.arrayContaining(alone))
  await reopen()
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'failed' })
  expect(items()).toEqual(expect.arrayContaining(alone))

  // Also when the folder isn't even there.
  await project.repointSource(id, dir)
  await rescan(id)
  expect(items()).toEqual(before)
  await project.repointSource(id, dir)
  renameSync(dir, join(root, 'away'))
  await rescan(id)
  expect(await scanOf(id)).toMatchObject({ state: 'failed' })
  expect(items()).toEqual(expect.arrayContaining(alone))
})

test('items come back with their drive after a scan of another one in its place', async () => {
  const dir = folder('drive', { 'a.jpg': 'one', 'b.jpg': 'two', 'b.mov': 'two moving' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  renameSync(dir, join(root, 'away'))
  folder('drive', { 'other.jpg': 'other' })
  await rescan(id)
  expect(items()).toHaveLength(1)

  rmSync(dir, { recursive: true })
  renameSync(join(root, 'away'), dir)
  await rescan(id)
  expect({ items: items(), files: files() }).toEqual(before)
})

test('does not keep the hash of a file that was replaced while it was read', async () => {
  const dir = folder('drive', { 'a.jpg': 'one' })
  utimesSync(join(dir, 'a.jpg'), 1000, 1000)
  await reopen(async (path, signal) => {
    // Another drive takes the place of the first after the files were listed.
    renameSync(dir, join(root, 'away'))
    folder('drive', { 'a.jpg': 'ONE' })
    return hashFile(path, signal)
  })
  const id = await addAndScan(dir)
  expect((await project.info()).sources[0]!.unreadable).toEqual([{ path: 'a.jpg', error: 'The file changed while it was read.' }])

  rmSync(dir, { recursive: true })
  renameSync(join(root, 'away'), dir)
  await reopen()
  await rescan(id)
  expect(items().map(({ hash }) => hash)).toEqual([await hashFile(join(dir, 'a.jpg'), new AbortController().signal)])
})

// Needs a folder on another drive, which `/dev` is.
test.skipIf(process.platform === 'win32')('forgets nothing when such a folder appears during the scan', async () => {
  const dir = folder('drive', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  let connected = true
  await reopen(countingHash, (path) => {
    if (connected) {
      renameSync(dir, join(root, 'away'))
      symlinkSync('/dev', dir)
    }
    connected = false
    return stat(path)
  })
  await rescan(id)
  expect(await scanOf(id)).toEqual({ state: 'failed', error: `${dir} is no longer there.` })
  expect({ items: items(), files: files() }).toEqual(before)
})

test('reads the files again after re-pointing, however much they look like the ones before', async () => {
  const before = folder('before', { 'a.jpg': 'one', 'b.jpg': 'two', 'b.mov': 'two moving' })
  const after = folder('after', { 'a.jpg': 'ONE', 'b.jpg': 'two', 'b.mov': 'two moving' })
  for (const dir of [before, after]) for (const name of ['a.jpg', 'b.jpg', 'b.mov']) utimesSync(join(dir, name), 1000, 1000)
  const id = await addAndScan(before)
  // It has the replaced file too, so that item stays.
  await addAndScan(folder('other', { 'copy.jpg': 'one' }))
  const [one, two] = [itemAt('a.jpg'), itemAt('b.jpg')]

  await project.repointSource(id, after)
  await rescan(id)
  expect(hashed.sort()).toEqual(['a.jpg', 'b.jpg', 'b.mov'].map((name) => join(after, name)))
  expect(itemAt('a.jpg')).not.toBe(one)
  expect(itemAt('copy.jpg')).toBe(one)
  expect(items().find((item) => item.id === itemAt('a.jpg'))!.hash).toBe(
    await hashFile(join(after, 'a.jpg'), new AbortController().signal),
  )
  expect(itemAt('b.jpg')).toBe(two)
  expect(groups()).toEqual([['b.jpg', 'b.mov']])
  expect(items()).toHaveLength(4)
})

test('reads the files again after re-pointing to the same path, also when that is interrupted', async () => {
  const dir = folder('drive', { 'a.jpg': 'one', 'b.jpg': 'two' })
  const setTimes = () => ['a.jpg', 'b.jpg'].forEach((name) => utimesSync(join(dir, name), 1000, 1000))
  setTimes()
  const id = await addAndScan(dir)
  const [one, two] = [itemAt('a.jpg'), itemAt('b.jpg')]
  renameSync(dir, join(root, 'away'))
  expect((await project.info()).sources[0]).toMatchObject({ missing: true })
  folder('drive', { 'a.jpg': 'ONE', 'b.jpg': 'two' })
  setTimes()

  await project.repointSource(id, dir)
  // Nothing is known about the files there until they are read.
  expect((await project.info()).items).toBe(0)
  await reopen()
  project.resumeScans()
  await settled()
  expect(hashed.sort()).toEqual([join(dir, 'a.jpg'), join(dir, 'b.jpg')])
  expect(itemAt('a.jpg')).not.toBe(one)
  expect(itemAt('b.jpg')).toBe(two)
  expect(items().find((item) => item.id === itemAt('a.jpg'))!.hash).toBe(
    await hashFile(join(dir, 'a.jpg'), new AbortController().signal),
  )

  await rescan(id)
  expect(hashed).toEqual([])
})

/** Two sources that share as many items, half of them in pairs. Only the database knows of their files. */
async function addSharing(count: number): Promise<number[]> {
  const ids = [
    await project.addSource(folder('one', { 'a.jpg': 'a' })),
    await project.addSource(folder('two', { 'b.jpg': 'b' })),
  ]
  const addItem = project.db.prepare('INSERT INTO items (id, hash, type, captured_at) VALUES (?, ?, ?, 0)')
  const addFile = project.db.prepare(`
    INSERT INTO files (source_id, path, role, size, modified_at, item_id, folder_version)
    VALUES (?, ?, 'media', 1, 0, ?, 1)`)
  project.db.transaction(() => {
    for (let item = 1; item <= count; item++) {
      const isVideo = item % 4 === 0
      addItem.run(item, `hash ${item}`, isVideo ? 'video' : 'photo')
      for (const id of ids) addFile.run(id, `${isVideo ? item - 1 : item}.${isVideo ? 'mov' : 'jpg'}`, item)
    }
    project.db.exec('UPDATE sources SET scanned_at = 1')
  })()
  return ids
}

/** Runs `action` and returns the most rows that were written without letting anything else run. */
async function mostRowsAtOnce(action: () => Promise<void>): Promise<number> {
  const { db } = project
  const total = db.prepare('SELECT total_changes()').pluck()
  let before = total.get() as number
  let most = 0
  const look = () => {
    const now = total.get() as number
    most = Math.max(most, now - before)
    before = now
  }
  let isDone = false
  const looking = (async () => {
    while (!isDone) {
      await nextTurn()
      // A test that times out is over, and its project closed, while the action still runs.
      if (!db.open) return
      look()
    }
  })()
  try {
    await action()
  } finally {
    isDone = true
    await looking
  }
  return most
}

// Otherwise it would reject on its own, which fails the whole run and hides why.
test('counting rows ends when the action fails or the project is closed', async () => {
  await expect(mostRowsAtOnce(() => Promise.reject(new Error('failed')))).rejects.toThrow('failed')
  const closing = mostRowsAtOnce(async () => {
    await project.close()
    for (let turn = 0; turn < 3; turn++) await nextTurn()
  })
  await expect(closing).resolves.toBe(0)
})

/** How many transactions have changed the project's database: SQLite counts them in the file, at byte 24. */
function transactions(): number {
  const file = openSync(join(project.path, 'winnow.db'), 'r')
  try {
    const counter = Buffer.alloc(4)
    readSync(file, counter, 0, 4, 24)
    return counter.readUInt32BE()
  } finally {
    closeSync(file)
  }
}

test('the app stays usable while a source that shares many items is re-pointed, scanned and removed', async () => {
  const count = 20_000
  const [first, second] = await addSharing(count)
  const elsewhere = folder('elsewhere', { 'c.jpg': 'c' })
  const prepare = vi.spyOn(project.db, 'prepare')
  const transactionsBefore = transactions()
  expect(await mostRowsAtOnce(() => project.repointSource(first!, elsewhere))).toBeLessThan(10)
  expect(await mostRowsAtOnce(() => rescan(first!))).toBeLessThan(count / 4)
  expect(await scanOf(first!)).toMatchObject({ state: 'finished' })
  expect((await project.info()).items).toBe(count + 1)
  expect(await mostRowsAtOnce(() => project.removeSource(second!))).toBeLessThan(count / 4)
  expect((await project.info()).items).toBe(1)
  // Compiling a statement takes longer than running it, so that is done once for each batch at most.
  expect(prepare.mock.calls.length).toBeLessThan(count / 10)
  // Each transaction waits for the disk, 50 ms on a slow one. So there is one for each batch too, not for each row.
  expect(transactions() - transactionsBefore).toBeLessThan(count / 100)
})

// See `SELECT_MEDIA` in items.ts. SQLite doesn't tell, but it takes about 20 times as long.
test('what is looked up for each file is not prepared again each time', async () => {
  const [first] = await addSharing(20)
  const prepare = vi.spyOn(project.db, 'prepare')
  await project.removeSource(first!)
  const lookups = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter((sql) => /^\s*SELECT[^]*current_files[^]*\?/.test(sql))
  prepare.mockRestore()
  expect(lookups.length).toBeGreaterThan(3)

  /** The best of a few, as anything else that runs can only make it slower. */
  const timeOf = (sql: string) => {
    const statement = project.db.prepare(sql)
    const values = Array.from(sql.matchAll(/\?/g), () => '1')
    const times = Array.from({ length: 10 }, () => {
      const start = performance.now()
      // In one transaction, as in the app. Else most of the time goes to locking the file.
      project.db.transaction(() => {
        for (let run = 0; run < 200; run++) statement.all(...values)
      })()
      return performance.now() - start
    })
    return Math.min(...times)
  }
  const slow = lookups.filter((sql) => timeOf(sql) > 5 * timeOf(sql.replaceAll(/\+?\?/g, '+?')))
  expect(slow).toEqual([])
})

test('a source is out of the project while it is being removed, and back if that is interrupted', async () => {
  const [first, second] = await addSharing(20_000)
  // The others are in the first one only, and most are still there after the first batch.
  const shared = 1000
  project.db.prepare('DELETE FROM files WHERE source_id = ? AND item_id > ?').run(second, shared)
  const removing = project.removeSource(first!)
  expect(await project.info()).toMatchObject({ sources: [{ id: second }], items: shared })
  expect(() => project.scan(first!)).toThrow('no longer in the project')
  await expect(project.addSource(join(root, 'one'))).rejects.toThrow('already is the source “one”')
  await project.close()
  await removing

  await reopen()
  expect((await project.info()).sources).toMatchObject([{ id: first, scan: { state: 'waiting' } }, { id: second }])
  await project.removeSource(first!)
  await project.addSource(join(root, 'one'))
})

test('items survive their folder being moved and re-pointed, an interruption, and files that cannot be read', async () => {
  const dir = folder('before', { 'a.jpg': 'one', 'b.jpg': 'two', 'b.mov': 'two moving' })
  const id = await addAndScan(dir)
  const before = { items: items(), files: files() }
  const moved = join(root, 'after')
  renameSync(dir, moved)
  await project.repointSource(id, moved)

  await reopen((path, signal) => hashFile(path.endsWith('a.jpg') ? `${path}.gone` : path, signal))
  project.resumeScans()
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect((await project.info()).sources[0]!.unreadable).toMatchObject([{ path: 'a.jpg' }])
  expect(items()).toHaveLength(before.items.length - 1)

  await reopen()
  await rescan(id)
  expect(hashed).toEqual([join(moved, 'a.jpg')])
  expect({ items: items(), files: files() }).toEqual(before)
})

test('a source can be removed while a large folder is listed, and the next one gets its turn', async () => {
  const names = Array.from({ length: 1000 }, (_, number) => `${number}.txt`)
  let asked = 0
  await reopen(countingHash, async (path) => {
    if (basename(dirname(path)) === 'large') {
      asked += 1
      await delay(20)
    }
    return stat(path)
  })
  const large = await project.addSource(folder('large', Object.fromEntries(names.map((name) => [name, '']))))
  const second = await project.addSource(folder('second', { 'c.jpg': 'c' }))
  project.resumeScans()
  await vi.waitFor(() => expect(asked).toBeGreaterThan(0))
  await project.removeSource(large)
  const askedBefore = asked
  expect(askedBefore).toBeLessThan(names.length / 2)
  await settled()
  expect(await scanOf(second)).toMatchObject({ state: 'finished' })
  expect(asked).toBe(askedBefore)
})

test('counts the same media before and after scanning', async () => {
  const id = await project.addSource(folder('export', { 'sub/a.jpg': 'a', 'sub/._a.jpg': 'attributes', '._b.jpg': 'b' }))
  expect((await project.info()).sources[0]).toMatchObject({ mediaFiles: 1 })
  await rescan(id)
  expect((await project.info()).sources[0]).toMatchObject({ mediaFiles: 1 })
  expect(project.db.prepare("SELECT path FROM files WHERE role = 'media'").pluck().all()).toEqual(['sub/a.jpg'])
})

test('a source whose scan could not be saved when it was changed is not stuck, and can be scanned again', async () => {
  const paused = Promise.withResolvers<void>()
  await reopen(async (path, signal) => {
    if (basename(path) === '2.jpg') await paused.promise
    return countingHash(path, signal)
  })
  // Else what was read is saved every half a second.
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  const id = await project.addSource(folder('export', { '1.jpg': 'one', '2.jpg': 'two' }))
  project.scan(id)
  await vi.waitFor(async () => expect(await scanOf(id)).toMatchObject({ state: 'reading', doneFiles: 1 }), 10_000)
  now.mockRestore()
  const other = new Database(join(project.path, 'winnow.db'))
  other.exec('BEGIN IMMEDIATE')
  expect(() => project.updateSource(id, { kind: 'icloud' })).toThrow('database is locked')
  other.close()
  expect(await scanOf(id)).toMatchObject({ state: 'failed' })
  paused.resolve()
  project.scan(id)
  await settled()
  expect(await scanOf(id)).toMatchObject({ state: 'finished' })
  expect(items()).toHaveLength(2)
})
