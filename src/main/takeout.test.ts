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
function match(media: string[], sidecars: string[]) {
  const [result, ...others] = [
    matchSidecars(media, sidecars),
    matchSidecars(media.toReversed(), sidecars.toReversed()),
  ].map(({ matches, unclear }) => ({
    found: Object.fromEntries([...matches].map(([name, { sidecars }]) => [name, sidecars])),
    edited: Object.fromEntries([...matches].flatMap(([name, { editedFrom }]) => (editedFrom === null ? [] : [[name, editedFrom]]))),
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

test('the edited copy of a file with a long name shares its JSON, unless there is one more', () => {
  const [original, copy] = [`${LONG}.png`, `${LONG}-edited.png`]
  expect(match([original, copy], [`${LONG}.json`])).toEqual({
    found: { [original]: [`${LONG}.json`], [copy]: [`${LONG}.json`] }, edited: { [copy]: original }, unclear: [],
  })
  expect(match([original, copy], [`${LONG}.json`, `${LONG}(1).json`])).toEqual({ ...nothing, unclear: [`${LONG}.json`] })
})

test('an edited copy goes with the original of its number, and with the longest name', () => {
  const names = ['a.jpg', 'a(1).jpg', 'a-edited.jpg', 'a-edited(1).jpg', 'a-edited(2).jpg', 'a(1)-edited.jpg', 'a-edited.png']
  const second = 'a.jpg.supplemental-metadata(1).json'
  expect(match(names, ['a.jpg.json', second])).toEqual({
    found: {
      'a.jpg': ['a.jpg.json'], 'a-edited.jpg': ['a.jpg.json'],
      'a(1).jpg': [second], 'a-edited(1).jpg': [second], 'a(1)-edited.jpg': [second],
    },
    edited: { 'a-edited.jpg': 'a.jpg', 'a-edited(1).jpg': 'a(1).jpg', 'a(1)-edited.jpg': 'a(1).jpg' },
    unclear: [],
  })
  // The copy of a copy, one with a JSON of its own, and the second photo of such a name.
  expect(match(['b.jpg', 'b-1.jpg', 'b-1-edited.jpg', 'b(1).jpg', 'b-1(1).jpg'], ['b.jpg.json', 'b-1.jpg.json', 'b.jpg(1).json'])).toEqual({
    found: { 'b.jpg': ['b.jpg.json'], 'b-1.jpg': ['b-1.jpg.json'], 'b-1-edited.jpg': ['b-1.jpg.json'], 'b(1).jpg': ['b.jpg(1).json'] },
    edited: { 'b-1-edited.jpg': 'b-1.jpg' },
    unclear: [],
  })
  expect(match(['c.jpg', 'c-x.jpg', 'c-x-y.jpg'], ['c.jpg.json']).edited).toEqual({ 'c-x.jpg': 'c.jpg', 'c-x-y.jpg': 'c-x.jpg' })
  // Nothing says that these belong together.
  expect(match(['d.jpg', 'd-edited.jpg'], [])).toEqual(nothing)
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
  ].map(({ files, albums, problems, originals }) => ({
    files: Object.fromEntries(files),
    albums: Object.fromEntries([...albums].map(([title, paths]) => [title, [...paths].sort()])),
    problems: Object.fromEntries(problems),
    originals: Object.fromEntries(originals),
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
})

test('a photo whose JSON is damaged is not taken for a copy of another one', async () => {
  const found = await read({
    'a.jpg': '', 'a.jpg.json': photo('1'), 'a-2.jpg': '', 'a-2.jpg.json': '{ "title": "a-2.jpg", "phot',
    'b.jpg': '', 'b.jpg.json': '{', 'b-edited.jpg': '',
  })
  expect(found.files).toEqual({ 'a.jpg': { ...plain, takenAt: 1000 } })
  // The names still say that this is one.
  expect(found.originals).toEqual({ 'b-edited.jpg': 'b.jpg' })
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
    [`x/${LONG}.json`]: 'It was not used: its name fits several photos, and it is not clear which one is meant.',
    'x/metadata.json': 'It is damaged, and was not used.',
  })
})
