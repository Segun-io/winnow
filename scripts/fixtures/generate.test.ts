import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, posix, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'
import decodeHeic from 'heic-decode'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { Expected, ExpectedItem, ExpectedLocation } from './expected.ts'
import { generateFixtures } from './generate.ts'
import {
  NAMED_FILES,
  ORPHAN_SIDECARS,
  SIDECAR_NAME_LENGTH,
  SIDECAR_RULES,
  SUPPLEMENTAL,
  type SidecarRule,
} from './takeout-names.ts'

const run = promisify(execFile)
const MEDIA = /\.(jpe?g|png|heic|nef|mp4|mov|3gp)$/i
const HEIC = /\.heic$/i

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

describe('pnpm fixtures', () => {
  const cli = (folder: string) => run(process.execPath, [join(import.meta.dirname, 'cli.ts'), folder])

  test('writes the sources, and replaces them when it runs again', async () => {
    const folder = join(root, 'cli')
    await cli(folder)
    const first = hashTree(folder)
    expect(first).toMatchObject(hashTree(dir))
    rmSync(join(folder, 'takeout-1'), { recursive: true })
    writeFileSync(join(folder, 'expected.json'), 'changed')
    await cli(folder)
    expect(Object.keys(hashTree(folder))).toEqual(Object.keys(first))
    expect(hashTree(folder)).toMatchObject(hashTree(dir))
  }, 60_000)

  test.each(['notes.txt', 'icloud/Photos/mine.jpg'])('changes nothing in a folder with a file of yours: %s', async (path) => {
    const folder = mkdtempSync(join(root, 'cli-'))
    await cli(folder)
    writeFileSync(join(folder, path), 'mine')
    const before = hashTree(folder)
    await expect(cli(folder)).rejects.toThrow(path)
    expect(hashTree(folder)).toEqual(before)
  }, 60_000)

  test('changes nothing in a folder that got a file of yours while it was running', async () => {
    const folder = join(root, 'cli-during')
    let done = false
    const running = cli(folder).finally(() => (done = true))
    while (!done && !existsSync(join(folder, 'takeout-1'))) await sleep(2)
    writeFileSync(join(folder, 'notes.txt'), 'mine')
    expect(existsSync(join(folder, 'expected.json')), 'added too late to test anything').toBe(false)
    await running
    const before = hashTree(folder)
    await expect(cli(folder)).rejects.toThrow('notes.txt')
    expect(hashTree(folder)).toEqual(before)
  }, 60_000)

  test('changes nothing in a folder it never wrote to', async () => {
    const folder = mkdtempSync(join(root, 'cli-'))
    writeFileSync(join(folder, 'expected.json'), 'mine')
    await expect(cli(folder)).rejects.toThrow('expected.json')
    expect(readFileSync(join(folder, 'expected.json'), 'utf8')).toBe('mine')
  })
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

  test('every JPEG, PNG and video decodes at its stated size, and a RAW file does not', async () => {
    for (const { item, location } of files().filter(({ location }) => !HEIC.test(location.path))) {
      const file = locate(location)
      if (item.width === null || item.height === null) await expect(firstFrame(file), file).rejects.toThrow()
      else expect(await firstFrame(file), file).toHaveLength(item.width * item.height * 4)
    }
  }, 60_000)

  // libheif, because only some of the ffmpeg builds that ffmpeg-static has for each system can open a HEIC.
  test('every HEIC decodes at its stated size to the picture that starts its video', async () => {
    const heics = files().filter(({ location }) => HEIC.test(location.path))
    expect(heics).toHaveLength(6)
    for (const { item, location } of heics) {
      const file = locate(location)
      const { width, height, data } = await decodeHeic({ buffer: readFileSync(file) })
      expect({ width, height }, file).toEqual({ width: item.width, height: item.height })
      // Those have no video. The tests of thumbnails look at their pictures.
      if (item.heic) continue
      // Encoded separately from the same colors, so they differ a little. Google makes an MP4 of the video.
      const frame = await firstFrame(file.replace(HEIC, location.source === 'takeout-names' ? '.MP4' : '.MOV'))
      expect(frame).toHaveLength(data.length)
      const difference = frame.reduce((sum, value, index) => sum + Math.abs(value - data[index]!), 0) / frame.length
      expect(difference, file).toBeLessThan(5)
    }
  })

  // The HEIC container is built by hand, so have Apple's own decoder read it too.
  test.runIf(process.platform === 'darwin')('macOS decodes every HEIC', async () => {
    for (const { item, location } of files().filter(({ location }) => HEIC.test(location.path))) {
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
  const allTakeouts = [...takeouts, 'takeout-names']

  test('three accounts, each with year folders and albums', () => {
    const kinds = expected.sources.filter(({ kind }) => kind === 'google-takeout').map(({ name }) => name)
    expect(kinds).toEqual(allTakeouts)
    for (const name of allTakeouts) {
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
    ['(1) duplicate', (file, json) => file.endsWith('(1).jpg') && json === `${file.replace('(1).jpg', '.jpg(1)')}.json`],
    [
      '(1) duplicate with .supplemental-metadata',
      (file, json) =>
        file.endsWith('(1).jpg') && json === `${file.replace('(1).jpg', '.jpg')}.supplemental-metadata(1).json`,
    ],
    [
      '(1) duplicate with a truncated name',
      (file, json) => {
        const unnumbered = file.replace('(1).jpg', '.jpg')
        return file.endsWith('(1).jpg') && unnumbered.length > 46 && json === `${unnumbered.slice(0, 46)}(1).json`
      },
    ],
    ['(1) duplicate sharing a truncated JSON', (file, json) => file.endsWith('_P(1).jpg') && json.endsWith('_.json')],
  ] satisfies [string, (file: string, json: string) => boolean][])('JSON named in the form: %s', (_, matches) => {
    const named = files('takeout-1').filter(
      ({ location }) => location.sidecar && matches(basename(location.path), location.sidecar),
    )
    expect(named).not.toEqual([])
  })

  test('no JSON name is longer than 46 characters before its number and .json', () => {
    for (const { location } of allTakeouts.flatMap((name) => files(name))) {
      const cut = location.sidecar?.replace(/(\(\d+\))?\.json$/, '') ?? ''
      expect(cut.length, cut).toBeLessThanOrEqual(46)
    }
  })

  test('every JSON is listed, and gives the date and flags of its files', () => {
    const listed = new Set<string>()
    for (const { item, location } of allTakeouts.flatMap((name) => files(name))) {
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
    const ofAlbums = ['metadata.json', 'métadonnées.json']
    expect(onDisk.filter((path) => !ofAlbums.includes(basename(path)))).toHaveLength(listed.size + ORPHAN_SIDECARS.length)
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
    const orphans = allTakeouts.flatMap((name) => files(name)).filter(({ location }) => location.sidecar === null)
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

describe('the ways Google Takeout names a JSON', () => {
  const source = 'takeout-names'
  const yearFolder = 'Takeout/Google Photos/Photos from 2023'
  const cut = (name: string) => name.slice(0, SIDECAR_NAME_LENGTH)
  /** `a(1).jpg` is the file numbered 1 of the name `a.jpg`. */
  const numbered = (file: string) => {
    const [, start, number, extension] = /^(.*)\((\d+)\)(\.[^.]+)$/.exec(file) ?? []
    return number === undefined ? null : { name: `${start}${extension}`, number: `(${number})` }
  }
  const stem = (file: string) => file.slice(0, file.length - extname(file).length)
  const inFolder = (location: ExpectedLocation, name: string) =>
    find(source, posix.join(posix.dirname(location.path), name))

  /** Whether a file and a JSON have the names the rule says, each written out apart from the list of files. */
  const named: Record<SidecarRule, (file: string, json: string | null, found: FoundFile) => boolean> = {
    exact: (file, json) => file.length <= SIDECAR_NAME_LENGTH && json === `${file}.json`,
    supplemental: (file, json) => json === `${file}${SUPPLEMENTAL}.json`,
    'supplemental-cut': (file, json) =>
      file.length < SIDECAR_NAME_LENGTH && json === `${cut(file + SUPPLEMENTAL)}.json` && json !== `${file}${SUPPLEMENTAL}.json`,
    'name-cut': (file, json) => file.length > SIDECAR_NAME_LENGTH && json === `${cut(file)}.json`,
    numbered: (file, json) => json === `${numbered(file)!.name}${numbered(file)!.number}.json`,
    'numbered-supplemental': (file, json) => json === `${numbered(file)!.name}${SUPPLEMENTAL}${numbered(file)!.number}.json`,
    'numbered-supplemental-cut': (file, json) => {
      const { name, number } = numbered(file)!
      const whole = `${name}${SUPPLEMENTAL}${number}.json`
      return name.length < SIDECAR_NAME_LENGTH && json === `${cut(name + SUPPLEMENTAL)}${number}.json` && json !== whole
    },
    'numbered-name-cut': (file, json) => {
      const { name, number } = numbered(file)!
      return name.length > SIDECAR_NAME_LENGTH && json === `${cut(name)}${number}.json`
    },
    'number-in-title': (file, json) => numbered(file) !== null && json === `${file}${SUPPLEMENTAL}.json`,
    'title-without-extension': (file, json) => json === `${stem(file)}${SUPPLEMENTAL}.json`,
    'pair-video': (file, json, { item, location }) => {
      const still = files(source).find(
        (other) =>
          other.item.type === 'photo' &&
          posix.dirname(other.location.path) === posix.dirname(location.path) &&
          stem(basename(other.location.path)) === stem(file),
      )
      return item.type === 'video' && item.group === still?.item.sha1 && json === still.location.sidecar
    },
    edited: (file, json, { item, location }) => {
      const original = files(source).find(
        (other) =>
          posix.dirname(other.location.path) === posix.dirname(location.path) &&
          extname(other.location.path) === extname(file) &&
          stem(file).startsWith(`${stem(basename(other.location.path))}-`),
      )
      return item.group === original?.item.sha1 && item.sha1 !== original.item.sha1 && json === original.location.sidecar
    },
    'shared-cut': (file, json, { location }) => {
      const { name } = numbered(file)!
      return name.length > SIDECAR_NAME_LENGTH && json === `${cut(name)}.json` && inFolder(location, name).location.sidecar === json
    },
    none: (_, json) => json === null,
  }

  test.each(Object.keys(SIDECAR_RULES) as SidecarRule[])('has files for the rule: %s', (rule) => {
    const ofRule = files(source).filter(({ location }) => location.sidecarRule === rule)
    expect(ofRule).not.toEqual([])
    for (const found of ofRule) {
      const file = basename(found.location.path)
      expect(named[rule](file, found.location.sidecar ?? null, found), `${file} and ${found.location.sidecar}`).toBe(true)
    }
  })

  test('every file of the list is in the year folder, with its rule and JSON', () => {
    const inYear = files(source).filter(({ location }) => posix.dirname(location.path) === yearFolder)
    expect(inYear.map(({ location }) => [basename(location.path), location.sidecarRule, location.sidecar])).toEqual(
      NAMED_FILES.map(({ name, rule, sidecar }) => [name, rule, sidecar]),
    )
    expect(files(source).every(({ location }) => location.sidecarRule)).toBe(true)
    // The other sources don't say.
    expect(files().filter(({ location }) => location.source !== source && location.sidecarRule)).toEqual([])
  })

  test('each rule is the only one that fits its files, but for the forms that look alike', () => {
    const alike: Partial<Record<SidecarRule, SidecarRule[]>> = {
      'number-in-title': ['supplemental'],
      'shared-cut': ['name-cut'],
    }
    for (const found of files(source)) {
      const file = basename(found.location.path)
      const rule = found.location.sidecarRule!
      const fitting = (Object.keys(named) as SidecarRule[]).filter((other) => {
        // Only files with a number can be asked about the rules for those.
        if (/numbered|shared-cut/.test(other) && !numbered(file)) return false
        return named[other](file, found.location.sidecar ?? null, found)
      })
      expect(fitting.filter((other) => !alike[rule]?.includes(other)), file).toEqual([rule])
    }
  })

  test('a JSON has the name its file was uploaded with, and every name is of one form on every system', () => {
    for (const { name, sidecar, title } of NAMED_FILES) {
      expect(name.normalize('NFC'), name).toBe(name)
      // What Windows refuses.
      expect(name, name).not.toMatch(/[<>:"/\\|?*]|[. ]$/)
      if (!sidecar) continue
      const json = readJson(join(dir, source, yearFolder, sidecar))
      // The first file of a JSON is the one it was written for.
      const first = NAMED_FILES.find((file) => file.sidecar === sidecar)!
      expect(json.title, sidecar).toBe(first.title ?? first.name)
      if (first.name === name && numbered(name) && title) expect(title).toBe(numbered(name)!.name)
    }
    for (const { sidecar, title } of ORPHAN_SIDECARS) {
      expect(readJson(join(dir, source, yearFolder, sidecar)).title).toBe(title)
      expect(files(source).filter(({ location }) => location.sidecar === sidecar)).toEqual([])
    }
  })

  test('no file is dated like its JSON by what is in it, so one that is joined to the wrong JSON shows', async () => {
    const jsonDates = new Map<string, string[]>()
    for (const { item, location } of files(source)) {
      const own = item.type === 'video' ? await videoDate(location) : exifDate(location)
      if (location.sidecar) expect(own, location.path).not.toBe(item.capturedAt)
      else expect(own, location.path).toBe(item.capturedAt)
      if (location.sidecar) jsonDates.set(item.capturedAt, [...(jsonDates.get(item.capturedAt) ?? []), location.sidecar])
    }
    // Each JSON has a date of its own.
    for (const [date, sidecars] of jsonDates) expect(new Set(sidecars).size, date).toBe(1)
  })

  test('the album file has a French name, and neither the trash nor an album with no title is an album', () => {
    const titleIn = (folder: string) => readJson(join(dir, source, 'Takeout/Google Photos', folder, 'métadonnées.json')).title
    expect(titleIn('Week-end à la mer')).toBe('Week-end à la mer')
    expect(titleIn('Sans titre(1)')).toBe('')
    expect(listFiles(join(dir, source)).filter((path) => basename(path) === 'metadata.json')).toEqual([])

    const albumsOf = (folder: string) =>
      files(source)
        .filter(({ location }) => location.path.startsWith(`Takeout/Google Photos/${folder}/`))
        .map(({ item }) => item.albums)
    expect(albumsOf('Week-end à la mer')).toHaveLength(5)
    for (const albums of albumsOf('Week-end à la mer')) expect(albums).toEqual([{ source, title: 'Week-end à la mer' }])
    expect(albumsOf('Sans titre(1)')).toEqual([[]])
    expect(albumsOf('Corbeille')).toEqual([[]])
    expect(find(source, 'Takeout/Google Photos/Corbeille/IMG_4070.jpg').item.flags).toEqual(['trashed'])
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

  test('files are dated by EXIF, by the date in a video, or by file time without either', async () => {
    const dated = { exif: 0, video: 0, fileTime: 0 }
    for (const { item, location } of files('folder')) {
      const exif = exifDate(location)
      const inVideo = item.type === 'video' ? await videoDate(location) : undefined
      dated[exif ? 'exif' : inVideo ? 'video' : 'fileTime'] += 1
      expect(exif ?? inVideo ?? statSync(locate(location)).mtime.toISOString(), location.path).toBe(item.capturedAt)
    }
    expect(dated).toEqual({ exif: 4, video: 5, fileTime: 2 })
  })

  test('an MP4, a MOV and a 3GP have a date that differs from their file time', () => {
    for (const path of ['2023/Camera/clip.mp4', '2023/Phone/trimmed.mov', '2009/VIDEO_0001.3gp']) {
      const { item, location } = find('folder', path)
      expect(statSync(locate(location)).mtime.toISOString(), path).not.toBe(item.capturedAt)
    }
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

/** As RGBA pixels, like heic-decode's. */
async function firstFrame(file: string): Promise<Buffer> {
  const args = ['-loglevel', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1']
  return (await run(ffmpegPath!, args, { encoding: 'buffer' })).stdout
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

/** What ffmpeg finds in a video: Apple's date if there is one, else the one that all have. */
async function videoDate(location: ExpectedLocation): Promise<string> {
  // It fails, for lack of an output, after describing the input.
  const failed = await run(ffmpegPath!, ['-hide_banner', '-i', locate(location)]).catch((error: unknown) => error)
  const { stderr } = failed as { stderr: string }
  const [date] = /(?<=quicktime\.creationdate *: )\S+/.exec(stderr) ?? /(?<=creation_time *: )\S+/.exec(stderr) ?? []
  return new Date(date!).toISOString()
}

/** The fixtures' EXIF has one date, DateTimeOriginal, in UTC. */
function exifDate(location: ExpectedLocation): string | undefined {
  const bytes = readFileSync(locate(location), 'latin1')
  const [, year, month, day, time] = /(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)\0/.exec(bytes) ?? []
  return year && `${year}-${month}-${day}T${time}.000Z`
}
