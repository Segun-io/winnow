import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, sep } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { Expected } from '../../scripts/fixtures/expected.ts'
import { generateFixtures } from '../../scripts/fixtures/generate.ts'
import { SIDECAR_RULES } from '../../scripts/fixtures/takeout-names.ts'
import { fileRole } from './media-types'
import { matchSidecars } from './sidecar-names'
import { readTakeoutMetadata, type TakeoutMetadata } from './takeout'

describe('the fixtures', () => {
  let fixtures: string
  let expected: Expected
  const found = new Map<string, TakeoutMetadata>()

  beforeAll(async () => {
    fixtures = mkdtempSync(join(tmpdir(), 'winnow-fixtures-'))
    expected = (await generateFixtures(fixtures)).expected
    for (const { name, kind } of expected.sources) {
      if (kind !== 'google-takeout') continue
      const files = readdirSync(join(fixtures, name), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(join(fixtures, name).length + 1).replaceAll(sep, '/'))
        .map((path) => ({ path, role: fileRole(posix.basename(path)) }))
      const read = (path: string) => Promise.resolve(readFileSync(join(fixtures, name, path), 'utf8'))
      found.set(name, await readTakeoutMetadata(files, read))
    }
  }, 60_000)

  afterAll(() => rmSync(fixtures, { recursive: true, force: true, maxRetries: 5 }))

  /** The JSON that each file has and should have, by its path. */
  const compare = (isIncluded: (location: Expected['items'][number]['locations'][number]) => boolean) => {
    const locations = expected.items.flatMap((item) => item.locations).filter((location) => found.has(location.source) && isIncluded(location))
    return {
      actual: locations.map(({ source, path }) => [path, found.get(source)!.matches.get(path)?.sidecars ?? []]),
      wanted: locations.map(({ path, sidecar }) => [path, sidecar ? [sidecar] : []]),
    }
  }

  test.each(Object.keys(SIDECAR_RULES))('files join the JSON they should by the rule: %s', (rule) => {
    const { actual, wanted } = compare(({ sidecarRule }) => sidecarRule === rule)
    expect(wanted).not.toEqual([])
    expect(actual).toEqual(wanted)
  })

  test('all 85 files join the JSON they should, and nothing is reported', () => {
    const { actual, wanted } = compare(() => true)
    expect(wanted).toHaveLength(85)
    expect(actual).toEqual(wanted)
    for (const { problems } of found.values()) expect([...problems]).toEqual([])
  })
})

/** Those that have a JSON, by name. The result has to be the same whatever the order of the files. */
function match(media: string[], named: (string | { name: string; title: string })[]) {
  const sidecars = named.map((sidecar) => (typeof sidecar === 'string' ? { name: sidecar, title: null } : sidecar))
  const [result, ...others] = [
    matchSidecars(media, sidecars),
    matchSidecars(media.toReversed(), sidecars.toReversed()),
  ].map(({ matches, unclear }) => ({
    found: Object.fromEntries([...matches].map(([name, { sidecars }]) => [name, sidecars])),
    edited: Object.fromEntries([...matches].flatMap(([name, { through, sharedFrom }]) => (through === 'original' ? [[name, sharedFrom]] : []))),
    unclear: [...unclear].sort(),
  }))
  for (const other of others) expect(other).toEqual(result)
  return result!
}
const nothing = { found: {}, edited: {}, unclear: [] }

test('a file does not get the JSON of a neighbor with a similar name', () => {
  expect(match(['IMG_407.jpg', 'IMG_4070.jpg'], ['IMG_407.jpg.json']).found).toEqual({ 'IMG_407.jpg': ['IMG_407.jpg.json'] })
  expect(match(['photo.jpg', 'photo2.jpg'], ['photo.jpg.supplemental-metadata.json']).found).toEqual({
    'photo.jpg': ['photo.jpg.supplemental-metadata.json'],
  })
  // The photo that the JSON is about is gone.
  for (const name of ['IMG_4070.jpg', 'IMG_407(1).jpg', 'IMG_407-edited.jpg', 'IMG_407.png', 'IMG_407.jpg.jpg', 'IMG_407.mp4', 'img_407.jpg']) {
    expect(match([name], ['IMG_407.jpg.json']), name).toEqual(nothing)
  }
  expect(match(['a.jpg'], ['a.jpg(1).json'])).toEqual(nothing)
})

const LONG = 'Screenshot_2023-01-18-10-11-12-131_com.example' // 46 characters

test('files whose long names are cut to the same get no JSON, as it could be of either', () => {
  const [a, b] = [`${LONG}.a.png`, `${LONG}.b.png`]
  for (const sidecars of [[`${LONG}.json`], [`${LONG}.json`, `${LONG}(1).json`]]) {
    expect(match([a, b], sidecars)).toEqual({ ...nothing, unclear: [`${LONG}.json`] })
    // Nor do those that would share it. The other JSON can be that of `b`.
    const others = [`${LONG}.a(1).png`, `${LONG}.a-edited.png`, `${LONG}.a.mp4`]
    expect(match([a, b, ...others], sidecars)).toEqual({ ...nothing, unclear: sidecars.toSorted() })
  }
  expect(match([a, `${LONG}.a(1).png`], [`${LONG}.json`, `${LONG}(1).json`]).found).toEqual({
    [a]: [`${LONG}.json`], [`${LONG}.a(1).png`]: [`${LONG}(1).json`],
  })
})

test('the title in a JSON tells which of the files it is about, where their names are cut to the same', () => {
  const [a, b, json] = [`${LONG}.a.png`, `${LONG}.b.png`, `${LONG}.json`]
  const about = (title: string, name = json) => ({ name, title })
  expect(match([a, b], [about(a)])).toEqual({ ...nothing, found: { [a]: [json] } })
  // The file it is about is missing. That nothing else fits its name doesn't make it that of `a`.
  expect(match([a], [about(b)])).toEqual({ ...nothing, unclear: [json] })
  expect(match([a], [about(a)]).found).toEqual({ [a]: [json] })
  // The still of a Live Photo with such a name, and its video.
  const [still, video] = [`${LONG}.a.HEIC`, `${LONG}.a.MP4`]
  expect(match([still, video], [about(still)]).found).toEqual({ [still]: [json], [video]: [json] })

  // `(1)` can be the number of the second name, and not of the second file with the first one.
  const [second, numbered] = [`${LONG}.a(1).png`, `${LONG}(1).json`]
  expect(match([a, second], [about(a), about(a, numbered)]).found).toEqual({ [a]: [json], [second]: [numbered] })
  expect(match([a, second], [about(b), about(a, numbered)])).toEqual({ ...nothing, unclear: [numbered, json] })
  expect(match([a, b, second], [about(a), about(a, numbered)])).toEqual({ found: { [a]: [json] }, edited: {}, unclear: [numbered] })
})

test('a neighbor with a longer name does not make the JSON of a name that was not cut unclear', () => {
  const stem = 'Screenshot_20230111-101112_com.example.app' // 46 characters with `.png`
  const [file, json] = [`${stem}(1).png`, `${stem}.png(1).json`]
  const sidecar = { name: json, title: `${stem}.png` }
  expect(match([file, `${stem}.png-more.png`], [sidecar])).toEqual({ ...nothing, found: { [file]: [json] } })
})

test('a title is compared as Google writes it into a name', () => {
  const start = 'Dinner at the harbour with everyone from work' // 45 characters
  const found = (file: string, title: string) => match([file], [{ name: `${file.slice(0, 46)}.json`, title }]).found
  for (const [file, title] of [
    [`${start}_ one_.jpg`, `${start}: one?.jpg`], [`${start}_ one.jpg`, `${start}: one.JPG`], [`${start}_ one.jpg`, `${start}: one`],
    // The name of the file is cut too.
    [`${start} o.jpg`, `${start} one.jpg`],
  ] as const) {
    expect(found(file, title), title).toEqual({ [file]: [`${file.slice(0, 46)}.json`] })
  }
  for (const title of [`${start}: two.jpg`, `${start}: one.png`, `${start}: one more.jpg`]) {
    expect(found(`${start}_ one.jpg`, title), title).toEqual({})
  }
})

test('the edited copy of a file with a long name shares its JSON, if that is about the original', () => {
  const [original, copy, json] = [`${LONG}.png`, `${LONG}-edited.png`, `${LONG}.json`]
  expect(match([original, copy], [{ name: json, title: original }])).toEqual({
    found: { [original]: [json], [copy]: [json] }, edited: { [copy]: original }, unclear: [],
  })
  // Both can have been uploaded.
  expect(match([original, copy], [json])).toEqual({ ...nothing, unclear: [json] })
})

test('an edited copy goes with the original in its name', () => {
  const names = ['a.jpg', 'a(1).jpg', 'a-edited.jpg', 'a(1)-edited.jpg', 'a-edited.png', 'a-ha editado.jpg', 'a-編集済み.jpg']
  const second = 'a.jpg.supplemental-metadata(1).json'
  expect(match(names, ['a.jpg.json', second])).toEqual({
    found: {
      'a.jpg': ['a.jpg.json'], 'a-edited.jpg': ['a.jpg.json'], 'a-ha editado.jpg': ['a.jpg.json'], 'a-編集済み.jpg': ['a.jpg.json'],
      'a(1).jpg': [second], 'a(1)-edited.jpg': [second],
    },
    edited: { 'a-edited.jpg': 'a.jpg', 'a-ha editado.jpg': 'a.jpg', 'a-編集済み.jpg': 'a.jpg', 'a(1)-edited.jpg': 'a(1).jpg' },
    unclear: [],
  })
  // Of the video of a Live Photo.
  expect(match(['a.HEIC', 'a.MP4', 'a-edited.MP4'], ['a.HEIC.json']).edited).toEqual({ 'a-edited.MP4': 'a.MP4' })
  // Nothing says that these belong together.
  expect(match(['d.jpg', 'd-edited.jpg'], [])).toEqual(nothing)
})

test('a file that can be a photo of its own is not taken for an edited copy', () => {
  const edited = (media: string[], sidecars: string[]) => match(media, sidecars).edited
  // The number can be that of a second `b-edited.jpg`, or `b-2.jpg`, and not that of `b(1).jpg`.
  for (const more of [[], ['b-2.supplemental-metadata.json'], ['b-2.jpg.supplemental-metadata.json']]) {
    const { found } = match(['b(1).jpg', 'b-2.jpg', 'b-2(1).jpg', 'b-edited(1).jpg'], ['b.jpg(1).json', ...more])
    expect(found).toEqual({ 'b(1).jpg': ['b.jpg(1).json'], ...(more.length > 0 && { 'b-2.jpg': more }) })
  }
  // The suffix is a word, and a number is not.
  expect(edited(['b.jpg', 'b-2.jpg', 'b-BURST001.jpg'], ['b.jpg.json'])).toEqual({})
  // It is a copy of `c-x.jpg`, whether or not that is here, and whether or not that has its JSON.
  expect(edited(['c.jpg', 'c-x-edited.jpg'], ['c.jpg.json'])).toEqual({})
  expect(edited(['c.jpg', 'c-x.jpg', 'c-x-edited.jpg'], ['c.jpg.json'])).toEqual({})
  expect(edited(['c.jpg', 'c-x.jpg', 'c-x-edited.jpg'], ['c.jpg.json', 'c-x.jpg.json'])).toEqual({ 'c-x-edited.jpg': 'c-x.jpg' })
  // Another upload with that name has a JSON, so this is one too, and only its JSON is missing.
  for (const other of ['e-x.jpg(1).json', 'e-x.jpg.supplemental-metadata(2).json', 'e-x.supplemental-metadata(1).json']) {
    expect(edited(['e.jpg', 'e-x.jpg'], ['e.jpg.json', other]), other).toEqual({})
  }
})

test('a numbered file takes the JSON of the name without the number only from the file that has it', () => {
  const stem = 'signal-2023-01-14-10-11-12-131-attachment-1'
  const [first, second, third, json] = [`${stem}.jpg`, `${stem}(1).jpg`, `${stem}(2).jpg`, `${stem}.jp.json`]
  for (const title of [first, `${stem}.jpeg`]) {
    expect(match([second], [{ name: json, title }]), title).toEqual(nothing)
    expect(match([second], [json])).toEqual(nothing)
  }
  expect(match([first, second], [{ name: json, title: first }]).found).toEqual({ [first]: [json], [second]: [json] })
  // Google did write one for each of them, so that of the second is missing.
  expect(match([first, second, third], [json, `${stem}.jp(2).json`]).found).toEqual({ [first]: [json], [third]: [`${stem}.jp(2).json`] })
  // The JSON is about the file without the number, but by its name without the extension.
  expect(match([first, second], [`${stem}.json`]).found).toEqual({ [first]: [`${stem}.json`] })
})

test('no JSON is used for two photos that it can be the own one of', () => {
  const json = 'a.jpg(1).json'
  expect(match(['a(1).jpg'], [json]).found).toEqual({ 'a(1).jpg': [json] })
  expect(match(['a(1).jpg', 'a.jpg(1).jpg'], [json])).toEqual({ ...nothing, unclear: [json] })
  // Nor does it depend on whether the other one is here.
  expect(match(['a.jpg(1).jpg'], [json])).toEqual({ ...nothing, unclear: [json] })
  // Nor do those get it that would share it.
  expect(match(['a(1).jpg', 'a(1).mp4', 'a(1)-edited.jpg', 'a.jpg(1).jpg'], [json])).toEqual({ ...nothing, unclear: [json] })
  // This one has its own.
  expect(match(['a(1).jpg', 'a.jpg(1).jpg'], [json, 'a.jpg(1).jpg.json']).found).toEqual({
    'a(1).jpg': [json], 'a.jpg(1).jpg': ['a.jpg(1).jpg.json'],
  })
})

test('a JSON for a name without an extension is of the only file it can be', () => {
  const json = ['123.supplemental-metadata.json']
  expect(match(['123.jpg'], json).found).toEqual({ '123.jpg': json })
  expect(match(['1.2.v(1).jpg', '1.2.v.jpg'], ['1.2.v(1).json']).found).toEqual({ '1.2.v(1).jpg': ['1.2.v(1).json'] })
  // A Live Photo.
  expect(match(['123.HEIC', '123.MP4'], json).found).toEqual({ '123.HEIC': json, '123.MP4': json })
  expect(match(['123.jpg', '123.png'], json)).toEqual({ ...nothing, unclear: json })
  expect(match(['123.jpg', '123.png'], [...json, '123.jpg.json']).found).toEqual({ '123.jpg': ['123.jpg.json'], '123.png': json })
})

test('a video takes the JSON of the still it is grouped with', () => {
  expect(match(['a.HEIC', 'a.jpg', 'a.MP4'], ['a.HEIC.json', 'a.jpg.json']).found['a.MP4']).toEqual(['a.HEIC.json'])
  expect(match(['a.HEIC', 'a.jpg', 'a.MP4'], ['a.jpg.json']).found['a.MP4']).toBeUndefined()
  // Either can be its still.
  expect(match(['a.jpg', 'a.JPG', 'a.MP4'], ['a.jpg.json', 'a.JPG.json']).found['a.MP4']).toBeUndefined()
  // The JSON of another upload shows that its own is missing.
  for (const other of ['a.MP4(1).json', 'a.MP4.supplemental-metadata(1).json']) {
    expect(match(['a.HEIC', 'a.MP4'], ['a.HEIC.json', other]).found['a.MP4'], other).toBeUndefined()
  }
  expect(match(['a(1).HEIC', 'a(1).MP4'], ['a.HEIC(1).json', 'a.MP4.json']).found['a(1).MP4']).toBeUndefined()
  // Of an edited Live Photo.
  expect(match(['a.HEIC', 'a-edited.HEIC', 'a-edited.MP4'], ['a.HEIC.json'])).toMatchObject({
    found: { 'a-edited.MP4': ['a.HEIC.json'] }, edited: { 'a-edited.HEIC': 'a.HEIC' },
  })
})

test('compares names in one form of Unicode, unless a folder has files that differ only in that', () => {
  const [nfc, nfd] = ['été.jpg'.normalize('NFC'), 'été.jpg'.normalize('NFD')]
  expect(match([nfd], [`${nfc}.json`]).found).toEqual({ [nfd]: [`${nfc}.json`] })
  expect(match([nfc], [`${nfd}.json`]).found).toEqual({ [nfc]: [`${nfd}.json`] })
  expect(match([nfc, nfd], [`${nfc}.json`]).found).toEqual({ [nfc]: [`${nfc}.json`] })
  expect(match([nfc, nfd], [`${nfc}.json`, `${nfd}.json`]).found).toEqual({ [nfc]: [`${nfc}.json`], [nfd]: [`${nfd}.json`] })
})

/** Media has no content here. */
async function read(files: Record<string, unknown>) {
  const listed = Object.keys(files).map((path) => ({ path, role: fileRole(posix.basename(path)) }))
  const text = (path: string) => (typeof files[path] === 'string' ? files[path] : JSON.stringify(files[path]))
  const [found, reversed] = [
    await readTakeoutMetadata(listed, (path) => Promise.resolve(text(path))),
    await readTakeoutMetadata(listed.toReversed(), (path) => Promise.resolve(text(path))),
  ].map(({ files, albums, problems, shared }) => ({
    files: Object.fromEntries(files),
    albums: Object.fromEntries([...albums].map(([title, paths]) => [title, [...paths].sort()])),
    problems: Object.fromEntries(problems),
    shared: Object.fromEntries(shared),
  }))
  expect(reversed).toEqual(found)
  return found!
}
const photo = (timestamp: unknown, more: object = {}) => ({ title: 'x', photoTakenTime: { timestamp }, ...more })
const plain = { favorite: false, archived: false, trashed: false, partnerShared: false, description: null }

test('reads the date, flags and description of a photo', async () => {
  const { files, problems } = await read({
    'a.jpg': '', 'a.jpg.json': photo('1577836800', { favorited: true, archived: true, description: ' Sunset\0 ' }),
    'b.jpg': '', 'b.jpg.json': photo('-86400', { trashed: true, googlePhotosOrigin: { fromPartnerSharing: {} } }),
    // Of the wrong type.
    'c.jpg': '', 'c.jpg.json': photo('1', { favorited: 'no', trashed: 0, googlePhotosOrigin: null, description: 5 }),
  })
  expect(files).toEqual({
    'a.jpg': { ...plain, takenAt: Date.UTC(2020, 0, 1), favorite: true, archived: true, description: 'Sunset' },
    'b.jpg': { ...plain, takenAt: Date.UTC(1969, 11, 31), trashed: true, partnerShared: true },
    'c.jpg': { ...plain, takenAt: 1000 },
  })
  expect(problems).toEqual({})
})

test.each([
  ['0', false], ['', false], [undefined, false],
  ['soon', true], ['1.5', true], ['99999999999999999999', true], [{}, true],
])('a timestamp of %j is no date', async (timestamp, isReported) => {
  const { files, problems } = await read({ 'a.jpg': '', 'a.jpg.json': photo(timestamp) })
  expect(files).toEqual({ 'a.jpg': { ...plain, takenAt: null } })
  expect(problems).toEqual(isReported ? { 'a.jpg.json': 'Its date could not be understood.' } : {})
})

test('two JSON files of one photo count for what they agree on', async () => {
  const both = (first: object, second: object) =>
    read({ 'a.jpg': '', 'a.jpg.json': first, 'a.jpg.supplemental-metadata.json': second })
  expect(await both(photo('1'), photo('1'))).toMatchObject({ files: { 'a.jpg': { ...plain, takenAt: 1000 } }, problems: {} })
  expect((await both(photo('0'), photo('1'))).files).toEqual({ 'a.jpg': { ...plain, takenAt: 1000 } })
  const differing = await both(photo('1', { trashed: true, favorited: true }), photo('2', { favorited: true }))
  expect(differing.files).toEqual({ 'a.jpg': { ...plain, takenAt: null, favorite: true } })
  expect(Object.keys(differing.problems)).toEqual(['a.jpg.json', 'a.jpg.supplemental-metadata.json'])
  // What the other one said is not known.
  const half = await both(photo('1', { trashed: true }), '{' as unknown as object)
  expect(half.files).toEqual({})
  expect(half.problems).toEqual({ 'a.jpg.supplemental-metadata.json': 'It is damaged, and was not used.' })
})

test('a photo whose JSON is damaged is not taken for a copy of another one', async () => {
  const found = await read({
    'a.jpg': '', 'a.jpg.json': photo('1'), 'a-2.jpg': '', 'a-2.jpg.json': '{ "title": "a-2.jpg", "phot',
    'b.jpg': '', 'b.jpg.json': '{', 'b-edited.jpg': '',
  })
  expect(found.files).toEqual({ 'a.jpg': { ...plain, takenAt: 1000 } })
  // The names still say that this is one.
  expect(found.shared).toEqual({ 'b-edited.jpg': { from: 'b.jpg', isEditedCopy: true } })
  expect(found.problems).toEqual({ 'a-2.jpg.json': 'It is damaged, and was not used.', 'b.jpg.json': 'It is damaged, and was not used.' })
})

test('a folder is an album by the content of a JSON in it, never by its name', async () => {
  const { albums, files, problems } = await read({
    'Photos from 2020/a.jpg': '', 'Photos from 2020/a.jpg.json': photo('1'),
    'Trip_ day 1/a.jpg': '', 'Trip_ day 1/Metadaten.json': { title: 'Trip: day 1' },
    // The same title, in the older form.
    'Trip_ day 1(1)/b.jpg': '', 'Trip_ day 1(1)/c.mp4': '', 'Trip_ day 1(1)/x.json': { albumData: { title: 'Trip: day 1' } },
    'Untitled/a.jpg': '', 'Untitled/metadata.json': { title: '' },
    'Other/a.jpg': '', 'Other/metadata.json': { name: 'Other' }, 'Other/list.json': [{ title: 'Other' }], 'Other/null.json': null,
    'Not here/metadata.json': { title: 'Not here' },
    // An album named like a photo's JSON.
    'Named/metadata.jpg': '', 'Named/metadata.json': { title: 'Named' },
    'Two/a.jpg': '', 'Two/metadata.json': { title: 'One' }, 'Two/metadata(1).json': { title: 'Two' },
  })
  expect(albums).toEqual({
    'Trip: day 1': ['Trip_ day 1(1)/b.jpg', 'Trip_ day 1(1)/c.mp4', 'Trip_ day 1/a.jpg'],
    Named: ['Named/metadata.jpg'],
  })
  // A JSON is only about its own folder.
  expect(Object.keys(files)).toEqual(['Photos from 2020/a.jpg'])
  const several = 'It was not used: this folder has the JSON files of several albums.'
  expect(problems).toEqual({ 'Two/metadata.json': several, 'Two/metadata(1).json': several })
})

test('a damaged or unclear JSON is reported, and the reader goes on', async () => {
  const [a, b] = [`${LONG}.a.png`, `${LONG}.b.png`]
  const { problems } = await read({ [`x/${a}`]: '', [`x/${b}`]: '', [`x/${LONG}.json`]: photo('1'), 'x/c.jpg': '', 'x/metadata.json': '' })
  expect(problems).toEqual({
    [`x/${LONG}.json`]: 'It was not used: its name is not enough to tell which photo is meant.',
    'x/metadata.json': 'It is damaged, and was not used.',
  })
})
