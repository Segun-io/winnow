import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, posix, sep } from 'node:path'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { Expected, ExpectedItem, ExpectedLocation } from './expected.ts'
import { generateFixtures } from './generate.ts'

const run = promisify(execFile)
const MEDIA = /\.(jpe?g|png|heic|nef|mp4|mov)$/i

let root: string
let dir: string
let expected: Expected

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-fixtures-test-'))
  dir = join(root, 'first')
  await generateFixtures(dir)
  expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Expected
}, 60_000)

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

test('two runs write byte-identical trees', async () => {
  const second = join(root, 'second')
  await generateFixtures(second)
  expect(hashTree(second)).toEqual(hashTree(dir))
}, 60_000)

test('refuses to write into a folder that has something in it', async () => {
  await expect(generateFixtures(dir)).rejects.toThrow('is not empty')
})

describe('expected.json matches the files', () => {
  test('every media file is one location of the item with its hash', () => {
    const listed = expected.items.flatMap(({ sha1, locations }) =>
      locations.map((location) => [posix.join(location.source, location.path), sha1]),
    )
    const onDisk = listFiles(dir)
      .filter((path) => MEDIA.test(path))
      .map((path) => [path, createHash('sha1').update(readFileSync(join(dir, path))).digest('hex')])
    expect(listed.sort()).toEqual(onDisk.sort())
    expect(new Set(expected.items.map(({ sha1 }) => sha1)).size).toBe(expected.items.length)
    for (const { name, mediaFiles } of expected.sources) {
      expect(onDisk.filter(([path]) => path!.startsWith(`${name}/`))).toHaveLength(mediaFiles)
    }
  })

  test('every picture and video decodes at its stated size, and a RAW file does not', async () => {
    for (const item of expected.items) {
      const file = locate(item.locations[0]!)
      const args = ['-loglevel', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']
      const decoded = run(ffmpegPath!, args, { encoding: 'buffer' })
      if (item.width === null || item.height === null) await expect(decoded, file).rejects.toThrow()
      else expect((await decoded).stdout, file).toHaveLength(item.width * item.height * 3)
    }
  }, 60_000)

  // The HEIC container is built by hand, so have Apple's own decoder read it too.
  test.runIf(process.platform === 'darwin')('macOS decodes every HEIC', async () => {
    for (const { item, location } of files().filter(({ location }) => /\.heic$/i.test(location.path))) {
      const converted = join(root, `${item.sha1}.jpg`)
      await run('sips', ['-s', 'format', 'jpeg', locate(location), '--out', converted])
      expect(await sharp(converted).metadata()).toMatchObject({ width: item.width, height: item.height })
    }
  })

  // immich-go tells files in a Takeout apart by name and size only.
  test('files with the same name and size in one source have the same content', () => {
    for (const { name } of expected.sources) {
      const seen = new Map<string, string>()
      for (const { item, location } of files(name)) {
        const key = `${basename(location.path)} ${statSync(locate(location)).size}`
        expect(seen.get(key) ?? item.sha1, key).toBe(item.sha1)
        seen.set(key, item.sha1)
      }
    }
  })
})

describe('Google Takeout quirks', () => {
  const takeouts = ['takeout-1', 'takeout-2']

  test('two accounts, each with year folders and albums', () => {
    const kinds = expected.sources.filter(({ kind }) => kind === 'google-takeout').map(({ name }) => name)
    expect(kinds).toEqual(takeouts)
    for (const name of takeouts) {
      expect(files(name).some(({ location }) => inYearFolder(location))).toBe(true)
      expect(expected.items.some(({ albums }) => albums.some(({ source }) => source === name))).toBe(true)
    }
  })

  test('albums hold copies of files in year folders, and metadata.json has the title', () => {
    for (const name of takeouts) {
      const copies = files(name).filter(({ location }) => !inYearFolder(location))
      for (const { item, location } of copies) {
        expect(item.locations.some((other) => other.source === name && inYearFolder(other))).toBe(true)
        const { title } = readJson(join(dirname(locate(location)), 'metadata.json'))
        expect(item.albums).toContainEqual({ source: name, title })
      }
      const memberships = expected.items.flatMap(({ albums }) => albums).filter(({ source }) => source === name)
      expect(memberships).toHaveLength(copies.length)
    }
    const inTwoAlbums = expected.items.filter(({ albums }) => albums.filter((a) => a.source === 'takeout-1').length > 1)
    expect(inTwoAlbums).not.toEqual([])
  })

  test.each([
    ['plain .json', (file, json) => json === `${file}.json`],
    ['.supplemental-metadata.json', (file, json) => json === `${file}.supplemental-metadata.json`],
    ['truncated suffix', (file, json) => json.length === 51 && /\.suppl[a-z-]*\.json$/.test(json) && json.startsWith(file)],
    ['truncated file name', (file, json) => json.length === 51 && file.startsWith(json.slice(0, 46)) && file.length > 46],
    ['(1) duplicate', (file, json) => json === `${file.replace('(1).jpg', '.jpg(1)')}.json`],
    [
      '(1) duplicate with .supplemental-metadata',
      (file, json) => json === `${file.replace('(1).jpg', '.jpg')}.supplemental-metadata(1).json`,
    ],
    [
      '(1) duplicate with a truncated name',
      (file, json) => file.endsWith('(1).jpg') && json === `${file.replace('(1).jpg', '.jpg').slice(0, 46)}(1).json`,
    ],
    ['(1) duplicate sharing a truncated JSON', (file, json) => file.endsWith('_P(1).jpg') && json.endsWith('_.json')],
  ] satisfies [string, (file: string, json: string) => boolean][])('JSON named in the form: %s', (_, matches) => {
    const named = files('takeout-1').filter(
      ({ location }) => location.sidecar && matches(basename(location.path), location.sidecar),
    )
    expect(named).not.toEqual([])
  })

  test('every JSON is listed, and gives the date and flags of its files', () => {
    const listed = new Set<string>()
    for (const { item, location } of takeouts.flatMap((name) => files(name))) {
      if (!location.sidecar) continue
      const path = join(dirname(locate(location)), location.sidecar)
      listed.add(path)
      const json = readJson(path)
      expect(new Date(Number(json.photoTakenTime.timestamp) * 1000).toISOString()).toBe(item.capturedAt)
      expect({
        trashed: json.trashed ?? false,
        archived: json.archived ?? false,
        favorite: json.favorited ?? false,
        'partner-shared': 'fromPartnerSharing' in json.googlePhotosOrigin,
      }).toEqual({
        trashed: item.flags.includes('trashed'),
        archived: item.flags.includes('archived'),
        favorite: item.flags.includes('favorite'),
        'partner-shared': item.flags.includes('partner-shared'),
      })
    }
    const onDisk = listFiles(dir).filter((path) => path.startsWith('takeout-') && path.endsWith('.json'))
    expect(onDisk.filter((path) => basename(path) !== 'metadata.json')).toHaveLength(listed.size)
  })

  test('an -edited copy is grouped with its original and shares its JSON', () => {
    const edited = files('takeout-1').filter(({ location }) => location.path.endsWith('-edited.jpg'))
    expect(edited).not.toEqual([])
    for (const { item, location } of edited) {
      const original = find('takeout-1', location.path.replace('-edited', ''))
      expect(original.item.sha1).not.toBe(item.sha1)
      expect([item.group, original.item.group]).toEqual([original.item.sha1, original.item.sha1])
      expect(location.sidecar).toBe(original.location.sidecar)
    }
  })

  test('a Motion Photo is a .jpg and .mp4 pair', () => {
    expectPair('takeout-1', '.mp4', '.jpg')
  })

  test('a file with no JSON is dated by EXIF', () => {
    const orphans = takeouts.flatMap((name) => files(name)).filter(({ location }) => location.sidecar === null)
    expect(orphans).not.toEqual([])
    for (const { item, location } of orphans) expect(exifDate(location)).toBe(item.capturedAt)
  })

  test('trashed and partner-shared items', () => {
    const flags = expected.items.flatMap((item) => (item.locations[0]!.source === 'takeout-1' ? item.flags : []))
    expect(flags).toEqual(expect.arrayContaining(['trashed', 'partner-shared']))
  })

  test('a JSON date that differs from the EXIF date', () => {
    const dates = files('takeout-1')
      .filter(({ location }) => location.sidecar)
      .map(({ item, location }) => ({ json: item.capturedAt, exif: exifDate(location) }))
    expect(dates.filter(({ json, exif }) => exif && exif !== json)).not.toEqual([])
  })
})

describe('iCloud quirks', () => {
  const details = (part: string) => {
    const [header, ...rows] = readFileSync(join(dir, 'icloud/Photos', part), 'utf8').trimEnd().split('\n')
    expect(header).toBe('imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate')
    return rows.map((row) => {
      const [name, , favorite, hidden, deleted] = row.split(',')
      const [created] = /"[^"]+"/.exec(row) ?? []
      return { name: name!, favorite, hidden, deleted, created }
    })
  }

  test('Photo Details.csv comes in two parts that give every date and flag', () => {
    const parts = [details('Photo Details.csv'), details('Photo Details-1.csv')]
    for (const rows of parts) expect(rows).not.toEqual([])
    const rows = parts.flat()
    const names = files('icloud').map(({ location }) => basename(location.path))
    expect(rows.map(({ name }) => name).sort()).toEqual(names.filter((name) => !name.endsWith('.MOV')).sort())
    for (const { name, favorite, hidden, deleted, created } of rows) {
      const { item } = find('icloud', `Photos/${name}`)
      expect(created).toMatch(/^"[A-Z][a-z]+day [A-Z][a-z]+ \d{1,2},\d{4} \d{1,2}:\d{2} [AP]M GMT"$/)
      const date = created!.slice(1, -1).replace(/^\w+ /, '').replace(',', ', ')
      expect(new Date(date).toISOString()).toBe(item.capturedAt)
      expect({ favorite, hidden, deleted }).toEqual({
        favorite: item.flags.includes('favorite') ? 'yes' : 'no',
        hidden: item.flags.includes('hidden') ? 'yes' : 'no',
        deleted: item.flags.includes('deleted') ? 'yes' : 'no',
      })
    }
    expect(rows.some(({ hidden }) => hidden === 'yes')).toBe(true)
    expect(rows.some(({ deleted }) => deleted === 'yes')).toBe(true)
  })

  test('album CSVs list the names in each album', () => {
    const listed = readdirSync(join(dir, 'icloud/Albums')).flatMap((csv) => {
      const [header, ...names] = readFileSync(join(dir, 'icloud/Albums', csv), 'utf8').trimEnd().split('\n')
      expect(header).toBe('imgName')
      return names.map((name) => `${basename(csv, '.csv')}: ${name}`)
    })
    const memberships = files('icloud').flatMap(({ item, location }) =>
      item.albums.map(({ title }) => `${title}: ${basename(location.path)}`),
    )
    expect(listed).not.toEqual([])
    expect(listed.sort()).toEqual(memberships.sort())
  })

  test('a Live Photo is a HEIC and MOV pair', () => {
    expectPair('icloud', '.MOV', '.HEIC')
  })
})

describe('plain folder quirks', () => {
  test('nested folders with an XMP file, HEIC, MOV, PNG and a RAW extension', () => {
    const paths = listFiles(join(dir, 'folder'))
    expect(paths.some((path) => path.split('/').length > 2)).toBe(true)
    expect(paths.map((path) => extname(path).toLowerCase())).toEqual(
      expect.arrayContaining(['.xmp', '.heic', '.mov', '.png', '.nef']),
    )
    expectPair('folder', '.MOV', '.HEIC')
  })

  test('files are dated by EXIF, or by file time without it', () => {
    const dated = { exif: 0, fileTime: 0 }
    for (const { item, location } of files('folder')) {
      const exif = exifDate(location)
      dated[exif ? 'exif' : 'fileTime'] += 1
      expect(exif ?? statSync(locate(location)).mtime.toISOString()).toBe(item.capturedAt)
    }
    expect(dated).toEqual({ exif: 2, fileTime: 3 })
  })
})

test('photos with identical bytes are in both Takeouts, and in iCloud and the plain folder', () => {
  const shared = expected.items
    .map(({ locations }) => [...new Set(locations.map(({ source }) => source))])
    .filter((sources) => sources.length > 1)
  expect(shared).toEqual([
    ['takeout-1', 'takeout-2'],
    ['icloud', 'folder'],
  ])
  const inBothTakeouts = expected.items.find(({ albums }) => new Set(albums.map(({ source }) => source)).size > 1)
  expect(inBothTakeouts?.albums).toHaveLength(2)
})

interface FoundFile {
  item: ExpectedItem
  location: ExpectedLocation
}

function files(source?: string): FoundFile[] {
  return expected.items
    .flatMap((item) => item.locations.map((location) => ({ item, location })))
    .filter(({ location }) => !source || location.source === source)
}

function find(source: string, path: string): FoundFile {
  const found = files(source).find(({ location }) => location.path === path)
  if (!found) throw new Error(`${path} isn't in ${source}`)
  return found
}

function expectPair(source: string, videoExtension: string, stillExtension: string) {
  const videos = files(source).filter(({ location }) => location.path.endsWith(videoExtension))
  expect(videos).not.toEqual([])
  for (const { item, location } of videos) {
    const still = find(source, location.path.replace(videoExtension, stillExtension)).item
    expect([item.type, still.type]).toEqual(['video', 'photo'])
    expect([item.group, still.group, item.capturedAt]).toEqual([still.sha1, still.sha1, still.capturedAt])
  }
}

function inYearFolder({ path }: ExpectedLocation): boolean {
  return /^Takeout\/Google Photos\/Photos from \d{4}\//.test(path)
}

function locate({ source, path }: ExpectedLocation): string {
  return join(dir, source, path)
}

function listFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => statSync(join(folder, path)).isFile())
    .map((path) => path.replaceAll(sep, '/'))
}

function hashTree(folder: string): Record<string, string> {
  return Object.fromEntries(
    listFiles(folder).map((path) => {
      const file = join(folder, path)
      const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
      return [path, `${hash} ${statSync(file).mtime.toISOString()}`]
    }),
  )
}

interface TakeoutJson {
  title: string
  photoTakenTime: { timestamp: string }
  googlePhotosOrigin: object
  trashed?: boolean
  archived?: boolean
  favorited?: boolean
}

function readJson(path: string): TakeoutJson {
  return JSON.parse(readFileSync(path, 'utf8')) as TakeoutJson
}

/** The fixtures' EXIF has one date, DateTimeOriginal, in UTC. */
function exifDate(location: ExpectedLocation): string | undefined {
  const bytes = readFileSync(locate(location), 'latin1')
  const [, year, month, day, time] = /(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)\0/.exec(bytes) ?? []
  return year && `${year}-${month}-${day}T${time}.000Z`
}
