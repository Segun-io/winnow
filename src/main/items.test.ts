import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SourceKind } from '../shared/api'
import { mediaType, withoutExtension } from './media-types'
import { Project } from './project'
import { decide } from './review'

// Scans wait for disk writes, which can take long on Windows CI.
vi.setConfig({ testTimeout: 120_000 })

let root: string
let project: Project
let projects = 0
let written = 0

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-items-'))
  await newProject()
})

afterEach(async () => {
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

async function newProject(): Promise<void> {
  if (projects > 0 && project.db.open) await project.close()
  const path = join(root, `project ${++projects}`)
  mkdirSync(path)
  // Without ffmpeg, which only tells the size of the videos, and takes most of the time.
  project = await Project.create(path, { packagedResourcesPath: join(root, 'nothing') })
  // Many are in Google's trash, and what is hidden can't be decided about.
  project.setIncludeSourceExcluded(true)
}

function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
  // A scan only reads files again if their size or time changed.
  utimesSync(join(root, path), 1000, ++written)
}

async function scan(name: string): Promise<void> {
  const id = idOf(name)
  project.scan(id)
  await vi.waitFor(async () => {
    const { sources } = await project.info()
    expect(sources.find((source) => source.id === id)!.scan.state).toBe('finished')
  }, 60_000)
}

const idOf = (name: string) => project.db.prepare('SELECT id FROM sources WHERE label = ?').pluck().get(name) as number

async function addAndScan(name: string, kind: SourceKind): Promise<void> {
  project.updateSource(await project.addSource(join(root, name)), { kind })
  await scan(name)
}

const [JUNE, MAY] = [Date.UTC(2022, 5, 4, 12, 11), Date.UTC(2025, 4, 6, 1, 5)]
const DAY = 24 * 60 * 60_000
const google = (date: number | null, more: object = {}) =>
  JSON.stringify({ title: 'any', photoTakenTime: { timestamp: String((date ?? 0) / 1000) }, ...more })
/** `rows` are the names and dates of the files. */
const appleDetails = (rows: [string, number | null][]) => {
  const date = (value: number | null) => {
    if (value === null) return ''
    return value === JUNE ? '"Saturday June 4,2022 12:11 PM GMT"' : '"Tuesday May 6,2025 1:05 AM GMT"'
  }
  const header = 'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate'
  return [header, ...rows.map(([name, value]) => `${name},x,no,no,no,${date(value)},1,${date(value)}`)].join('\n')
}

interface FileState {
  source: string
  path: string
  item: number
  hash: string
  /** The hash of the main item. */
  group: string | null
  capturedAt: number
  trashed: 0 | 1
  /** By its own entry. */
  date: number | null
  from: string | null
  still: string | null
}

function state(): FileState[] {
  return project.db
    .prepare(`
      SELECT label AS source, files.path, items.id AS item, items.hash, main.hash AS "group", items.captured_at AS capturedAt,
        trashed, iif(metadata_from IS NULL, taken_at, NULL) AS date, metadata_from AS "from",
        still_path AS still
      FROM current_files AS files JOIN sources ON sources.id = source_id JOIN items ON items.id = item_id
      LEFT JOIN items AS main ON main.id = items.group_id ORDER BY label, files.path`)
    .all() as FileState[]
}

const areApart = (some: number[], others: number[]) =>
  some.length > 0 && others.length > 0 && !some.some((a) => others.some((b) => Math.abs(a - b) < 60_000))

/** Every combination of these, with as many of them as there are `places`. */
function combinations<T>(values: T[], places: number): T[][] {
  if (places === 0) return [[]]
  return combinations(values, places - 1).flatMap((rest) => values.map((value) => [...rest, value]))
}

test('a discard and a trash flag stop where any source dates two of the linked files differently, for every combination of dates', async () => {
  // A photo with a JSON, and what only names link to it: the last video by way of the photo that seems to be a copy.
  const names = ['beach.HEIC', 'beach.MOV', 'beach-sunset.HEIC', 'beach-sunset.MOV'] as const
  const cases = (['google', 'apple'] as const).flatMap((kind) =>
    combinations([null, JUNE, MAY], names.length).map((dates) => ({ kind, dates })),
  )
  const appleRows: [string, number | null][] = []
  for (const [index, { kind, dates }] of cases.entries()) {
    for (const name of names) write(`takeout/${index}/${name}`, `${index} ${name}`)
    write(`takeout/${index}/beach.HEIC.json`, google(JUNE, { trashed: true }))
    // The other source has a copy of those with a date, alone and under another name.
    for (const [place, name] of names.entries()) {
      const date = dates[place]!
      const copy = `${index}-${place}x${name.slice(name.indexOf('.'))}`
      if (date === null) continue
      write(`${kind}/${kind === 'apple' ? 'Photos' : 'any'}/${copy}`, `${index} ${name}`)
      if (kind === 'google') write(`google/any/${copy}.json`, google(date))
      else appleRows.push([copy, date])
    }
  }
  write('apple/Photos/Photo Details.csv', appleDetails(appleRows))

  const check = (known: string[]) => {
    const files = new Map(state().filter(({ source }) => source === 'takeout').map((file) => [file.path, file]))
    let [together, apart] = [0, 0]
    for (const [index, { kind, dates }] of cases.entries()) {
      const what = `${index}: ${kind} ${names.map((name, place) => `${name} ${dates[place]}`).join(', ')}`
      const found = names.map((name, place) => ({
        ...files.get(`${index}/${name}`)!,
        dates: [...(place === 0 ? [JUNE] : []), ...(known.includes(kind) && dates[place] ? [dates[place]] : [])],
      }))
      const groupOf = ({ group, hash }: FileState) => group ?? hash
      for (const a of found) {
        for (const b of found) if (areApart(a.dates, b.dates)) expect(groupOf(a), what).not.toBe(groupOf(b))
        // Only with all that the photo is decided with, so also not by way of one without a date.
        if (a.trashed) expect(groupOf(a), what).toBe(groupOf(found[0]!))
        if (a.dates.length > 0) expect(a.dates, what).toContain(a.capturedAt)
      }
      if (new Set(found.flatMap((file) => file.dates)).size > 1) {
        apart += 1
        continue
      }
      together += 1
      expect(new Set(found.map(groupOf)).size, what).toBe(1)
      expect(found.map(({ trashed, capturedAt }) => [trashed, capturedAt]), what).toEqual(names.map(() => [1, JUNE]))
    }
    return { together, apart }
  }
  /** Discards the photos with the JSON, and checks which items that was written to. */
  const discard = () => {
    const photos = cases.map((_, index) => state().find(({ path }) => path === `${index}/beach.HEIC`)!)
    const shown = new Map(project.review({ kind: 'all' }).items.map((item) => [item.hash, item]))
    decide(project.db, photos.map(({ group, hash }) => shown.get(group ?? hash)!), 'discarded')
    const discarded = new Set(project.db.prepare("SELECT hash FROM items WHERE decision = 'discarded'").pluck().all())
    for (const { path, hash, group } of state().filter(({ source }) => source === 'takeout')) {
      const photo = photos[Number(path.split('/')[0])]!
      expect(discarded.has(hash), path).toBe((group ?? hash) === (photo.group ?? photo.hash))
    }
  }

  const kinds = { takeout: 'google-takeout', google: 'google-takeout', apple: 'icloud' } as const
  const results: FileState[][] = []
  const withoutIds = () => state().map((file) => ({ ...file, item: 0 }))
  for (const order of [['takeout', 'google', 'apple'], ['apple', 'google', 'takeout']] as (keyof typeof kinds)[][]) {
    if (results.length > 0) await newProject()
    for (const name of order) await addAndScan(name, kinds[name])
    // For each kind: all dates are missing or of June, which is 2 to the power of 4.
    expect(check(['google', 'apple'])).toEqual({ together: 32, apart: 130 })
    results.push(withoutIds())
  }
  expect(results[1]).toEqual(results[0])

  // What told them apart goes, and comes back.
  await project.removeSource(idOf('google'))
  expect(check(['apple'])).toEqual({ together: 16 + 81, apart: 65 })
  await addAndScan('google', 'google-takeout')
  expect(withoutIds()).toEqual(results[0])
  discard()
})

/** Always gives the same numbers, from 0 up to but not including `end`. */
function numbers(seed: number): (end: number) => number {
  let last = seed
  return (end) => {
    last = (Math.imul(last, 1_103_515_245) + 12_345) >>> 0
    return (last >>> 8) % end
  }
}

test('groups and flags follow from the files there are now, whatever was scanned, changed or removed before', async () => {
  const long = 'signal-2023-01-14-10-11-12-131-attachment-1'
  const names = ['a.jpg', 'a.jpeg', 'a.HEIC', 'a.MOV', 'a.mp4', 'a-edited.jpg', 'a-edited.HEIC', 'a-edited.MOV',
    `${long}.jpg`, `${long}(1).jpg`, `${long}.MOV`, `${long}(1).MOV`]
  const kinds = { one: 'google-takeout', two: 'google-takeout', three: 'icloud', four: 'folder' } as const
  const sources = Object.keys(kinds) as (keyof typeof kinds)[]
  const next = numbers(5)
  const pick = <T>(values: T[]) => values[next(values.length)]!
  const jsonOf = (name: string) => (name === `${long}.jpg` ? `${long}.jp.json` : `${name}.json`)

  /** Some of the folders have few contents, so that there are chains of files from source to source. */
  const writeFolder = (source: keyof typeof kinds, index: number) => {
    const dir = kinds[source] === 'icloud' ? `${source}/${index}/Photos` : `${source}/${index}`
    rmSync(join(root, source, String(index)), { recursive: true, force: true })
    // It is never without media, or the source would be taken for one that is disconnected.
    write(`${source}/${index}/always.jpg`, `${source} ${index}`)
    const contents = index % 3 === 0 ? 4 : 1000
    const rows: [string, number | null][] = []
    for (const name of names) {
      if (next(contents === 4 ? 3 : 2) > 0) continue
      // An empty one can't be read.
      write(`${dir}/${name}`, next(12) === 0 ? '' : `${index} ${mediaType(name)} ${next(contents)}`)
      // Most have no entry of their own.
      if (next(3) > 0) continue
      const date = pick([JUNE, JUNE + 30_000, JUNE + DAY / 2, MAY, null])
      rows.push([name, date === MAY || date === null ? date : JUNE])
      const json = google(date, { title: name, trashed: next(2) === 0 })
      if (kinds[source] === 'google-takeout') write(`${dir}/${jsonOf(name)}`, json)
    }
    if (kinds[source] === 'icloud') write(`${dir}/Photo Details.csv`, appleDetails(rows))
  }
  const deleteOne = (source: string, index: number) => {
    const dir = join(root, source, String(index))
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((file) => file.isFile() && file.name !== 'always.jpg')
    // In the same order on every system.
    const paths = files.map((file) => join(file.parentPath, file.name)).sort()
    if (paths.length > 0) rmSync(pick(paths))
  }
  const COUNT = 60
  for (const source of sources) for (let index = 0; index < COUNT; index++) writeFolder(source, index)

  const seen = () => state().map((file) => ({ ...file, item: 0 }))
  const check = () => {
    const files = state()
    const byItem = Map.groupBy(files, ({ item }) => item)
    const datesOf = (item: number) => byItem.get(item)!.flatMap(({ date }) => date ?? [])
    const nameOf = ({ source, path }: FileState) => `${source}/${withoutExtension(path)}`
    /** As in one of the fixtures: both have a JSON in the same Takeout, dated up to a day apart. */
    const areSideBySide = (a: number, b: number) =>
      byItem.get(a)!.some((one) =>
        byItem.get(b)!.some((other) => nameOf(one) === nameOf(other) && one.date !== null && other.date !== null && Math.abs(one.date - other.date) <= DAY && mediaType(one.path) !== mediaType(other.path)),
      )
    const mayBelong = (a: number, b: number) => !areApart(datesOf(a), datesOf(b)) || areSideBySide(a, b)
    const groups = Map.groupBy(new Map(files.filter(({ group }) => group !== null).map((file) => [file.item, file])).values(), ({ group }) => group)
    for (const members of groups.values()) {
      expect(members.length).toBeGreaterThan(1)
      for (const a of members) for (const b of members) expect(mayBelong(a.item, b.item), `${a.path} and ${b.path}`).toBe(true)
    }
    const at = new Map(files.map((file) => [`${file.source}/${file.path}`, file]))
    let shared = 0
    for (const file of files) {
      if (file.from === null || !file.trashed) continue
      shared += 1
      for (let from: FileState | undefined = file; from; from = at.get(`${file.source}/${from.from}`)) {
        expect(mayBelong(file.item, from.item), `${file.path} and ${from.path}`).toBe(true)
        expect(areApart(datesOf(file.item), from.date === null ? [] : [from.date]), `${file.path} and ${from.path}`).toBe(false)
      }
    }
    return { groups: groups.size, shared }
  }

  for (const source of sources) await addAndScan(source, kinds[source])
  // Enough to mean something.
  const found = check()
  expect(found.groups).toBeGreaterThan(COUNT / 2)
  expect(found.shared).toBeGreaterThan(COUNT / 10)

  for (const source of ['two', 'four', 'one', 'three'] as const) {
    for (let index = 0; index < COUNT; index++) {
      const change = next(4)
      if (change === 0) writeFolder(source, index)
      if (change > 1) deleteOne(source, index)
    }
    await scan(source)
    check()
  }
  await project.removeSource(idOf('two'))
  check()
  const without = seen()
  await addAndScan('two', kinds.two)
  const withAll = seen()

  await newProject()
  for (const source of ['four', 'three', 'one'] as const) await addAndScan(source, kinds[source])
  expect(seen()).toEqual(without)
  await addAndScan('two', kinds.two)
  expect(seen()).toEqual(withAll)
})
