import { expect, test } from 'vitest'
import { explainProblems, parseAppleDate, readICloudMetadata } from './icloud'
import { fileRole } from './media-types'

const HEADER = 'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate'
const JUNE = '"Saturday June 4,2022 12:11 PM GMT"'
const MAY = '"Tuesday May 6,2025 1:05 AM GMT"'
const [june, may] = [Date.UTC(2022, 5, 4, 12, 11), Date.UTC(2025, 4, 6, 1, 5)]
const plain = { favorite: false, hidden: false, deleted: false }

const row = (name: string, date: string, flags = 'no,no,no') => `${name},checksum,${flags},${date},1,${date}`
const details = (...rows: string[]) => [HEADER, ...rows].join('\n')
const album = (...names: string[]) => ['imgName', ...names].join('\n')

/** Media has no content here. */
async function read(files: Record<string, string>) {
  const listed = Object.keys(files).map((path) => ({ path, role: fileRole(path.split('/').at(-1)!) }))
  const { albums, problems, files: described } = await readICloudMetadata(listed, (path) => Promise.resolve(files[path]!))
  const explained = [...problems].flatMap(([path, problem]) => {
    const text = explainProblems(problem)
    return text === null ? [] : [[path, text] as const]
  })
  return {
    files: Object.fromEntries(described),
    albums: Object.fromEntries([...albums].map(([title, paths]) => [title, [...paths].sort()])),
    problems: Object.fromEntries(explained),
  }
}

test('a name in two CSV parts of a folder gets what they agree on, and is reported if that is not all', async () => {
  const found = await read({
    'Photos/same.JPG': '',
    'Photos/other date.JPG': '',
    'Photos/other flags.JPG': '',
    'Photos/Photo Details.csv': details(
      row('same.JPG', JUNE, 'no,yes,no'), row('other date.JPG', JUNE, 'yes,no,no'), row('other flags.JPG', JUNE, 'no,yes,yes'),
    ),
    'Photos/Photo Details-1.csv': details(
      row('same.JPG', JUNE, 'no,yes,no'), row('other date.JPG', MAY, 'yes,no,no'), row('other flags.JPG', JUNE, 'no,no,yes'),
    ),
  })
  expect(found.files).toEqual({
    'Photos/same.JPG': { ...plain, takenAt: june, hidden: true },
    'Photos/other date.JPG': { ...plain, takenAt: null, favorite: true },
    // Hiding a photo that isn't hidden would be worse than showing one that is.
    'Photos/other flags.JPG': { ...plain, takenAt: june, deleted: true },
  })
  const left = '2 entries were left out: several photos have the same name.'
  expect(found.problems).toEqual({ 'Photos/Photo Details.csv': left, 'Photos/Photo Details-1.csv': left })
})

test('a name in two parts of the export gets the details from its own folder, and no album that could mean either', async () => {
  const found = await read({
    'Part 1/Photos/IMG_0403.MOV': '',
    'Part 1/Photos/Photo Details-3.csv': details(row('IMG_0403.MOV', JUNE, 'yes,no,no')),
    'Part 2/Photos/IMG_0403.MOV': '',
    'Part 2/Photos/IMG_0500.JPG': '',
    'Part 2/Photos/Photo Details-9.csv': details(row('IMG_0403.MOV', MAY), row('IMG_0500.JPG', MAY)),
    'Part 1/Albums/Trip.csv': album('IMG_0403.MOV', 'IMG_0500.JPG'),
    'Part 2/Albums/Trip.csv': album('IMG_0500.JPG'),
  })
  expect(found.files).toEqual({
    'Part 1/Photos/IMG_0403.MOV': { ...plain, takenAt: june, favorite: true },
    'Part 2/Photos/IMG_0403.MOV': { ...plain, takenAt: may },
    'Part 2/Photos/IMG_0500.JPG': { ...plain, takenAt: may },
  })
  expect(found.albums).toEqual({ Trip: ['Part 2/Photos/IMG_0500.JPG'] })
  expect(found.problems).toEqual({
    'Part 1/Albums/Trip.csv': '1 entry was left out: several photos have the same name.',
  })
})

test('albums leave alone what has their names elsewhere, and memories are not albums', async () => {
  const found = await read({
    'Photos/IMG_1.MOV': '',
    'Photos/IMG_2.HEIC': '',
    // Of a Live Photo, and of a shared album.
    'More/Photos/IMG_1.HEIC': '',
    'More/Photos/IMG_1.MOV': '',
    'Shared/IMG_2.HEIC': '',
    'Shared/IMG_3.HEIC': '',
    'Photos/Photo Details.csv': details(row('IMG_1.MOV', JUNE), row('IMG_2.HEIC', JUNE)),
    'More/Photos/Photo Details-1.csv': details(row('IMG_1.HEIC', MAY)),
    ['Albums/Été.csv'.normalize('NFD')]: album('IMG_1.MOV', 'IMG_2.HEIC', 'IMG_3.HEIC'),
    'Albums/Empty.csv': '',
    'Memories/1. April 2025.csv': album('IMG_2.HEIC'),
  })
  expect(found.albums).toEqual({ 'Été': ['Photos/IMG_1.MOV', 'Photos/IMG_2.HEIC'] })
  expect(found.problems).toEqual({ ['Albums/Été.csv'.normalize('NFD')]: '1 entry matches no file in this source.' })
})

const AMBIGUOUS = '1 entry was left out: several photos have the same name.'

test('an album can mean a video that lost its details, so it gets no video if another one has that name', async () => {
  const alone = { 'Part 1/Photos/IMG_1.MOV': '', 'Part 1/Photos/Photo Details.csv': details() }
  const other = { 'Part 2/Photos/IMG_1.MOV': '', 'Part 2/Photos/Photo Details.csv': details(row('IMG_1.MOV', MAY)) }
  const trip = { 'Part 2/Albums/Trip.csv': album('IMG_1.MOV') }

  const unique = await read({ ...alone, ...trip })
  expect(unique.albums).toEqual({ Trip: ['Part 1/Photos/IMG_1.MOV'] })
  expect(unique.problems).toEqual({})

  const duplicate = await read({ ...alone, ...other, ...trip })
  expect(duplicate.albums).toEqual({ Trip: [] })
  expect(duplicate.problems).toEqual({ 'Part 2/Albums/Trip.csv': AMBIGUOUS })

  // The same if all of the details are gone.
  const withoutCsv = await read({ 'Part 1/Photos/IMG_1.MOV': '', ...other, ...trip })
  expect(withoutCsv.albums).toEqual({ Trip: [] })
  expect(withoutCsv.problems).toEqual({ 'Part 2/Albums/Trip.csv': AMBIGUOUS })
})

test.each([
  ['the still has no details either', { 'Photo Details.csv': details() }],
  ['a CSV file is damaged', { 'Photo Details.csv': `${details(row('IMG_1.HEIC', JUNE))}\nIMG_1.MOV,x,no,no,no,"Sat` }],
  ['a CSV file ends within a row', { 'Photo Details.csv': details(row('IMG_1.HEIC', JUNE), 'IMG_1.M') }],
  ['a CSV file has no names', { 'Photo Details.csv': details(row('IMG_1.HEIC', JUNE)), 'Photo Details-1.csv': 'name\nIMG_1.MOV' }],
  // Or it couldn't be read.
  ['a CSV file is empty', { 'Photo Details.csv': details(row('IMG_1.HEIC', JUNE)), 'Photo Details-1.csv': '' }],
])('a video next to a still is not taken for its Live Photo when %s', async (_reason, csvFiles) => {
  const found = await read({
    'Part 1/Photos/IMG_1.HEIC': '',
    'Part 1/Photos/IMG_1.MOV': '',
    ...Object.fromEntries(Object.entries(csvFiles).map(([name, csv]) => [`Part 1/Photos/${name}`, csv])),
    'Part 2/Photos/IMG_1.MOV': '',
    'Part 2/Photos/Photo Details.csv': details(row('IMG_1.MOV', MAY)),
    'Part 2/Albums/Trip.csv': album('IMG_1.MOV'),
  })
  expect(found.albums).toEqual({ Trip: [] })
  expect(found.problems['Part 2/Albums/Trip.csv']).toBe(AMBIGUOUS)
})

test('tells apart names that differ only in their form of Unicode, or leaves the entry out', async () => {
  // The last one is in neither form.
  const [nfc, nfd, mixed] = ['été.JPG'.normalize('NFC'), 'été.JPG'.normalize('NFD'), 'e\u0301t\u00e9.JPG']
  const photos = { [`Photos/${nfc}`]: '', [`Photos/${nfd}`]: '' }
  const only = (name: string) =>
    read({ ...photos, 'Photos/Photo Details.csv': details(row(name, JUNE, 'no,yes,no')), 'Albums/Trip.csv': album(name) })
  for (const name of [nfc, nfd]) {
    const path = `Photos/${name}`
    expect(await only(name)).toEqual({
      files: { [path]: { ...plain, takenAt: june, hidden: true } }, albums: { Trip: [path] }, problems: {},
    })
  }
  expect(await only(mixed)).toEqual({
    files: {}, albums: { Trip: [] }, problems: { 'Photos/Photo Details.csv': AMBIGUOUS, 'Albums/Trip.csv': AMBIGUOUS },
  })

  // In different folders, the form says nothing about which one is meant.
  const parts = await read({
    [`Part 1/Photos/${nfc}`]: '', 'Part 1/Photos/Photo Details.csv': details(row(nfc, JUNE)),
    [`Part 2/Photos/${nfd}`]: '', 'Part 2/Photos/Photo Details.csv': details(row(nfc, MAY)),
    'Part 1/Albums/Trip.csv': album(nfc),
  })
  expect(parts.files).toEqual({
    [`Part 1/Photos/${nfc}`]: { ...plain, takenAt: june }, [`Part 2/Photos/${nfd}`]: { ...plain, takenAt: may },
  })
  expect(parts.albums).toEqual({ Trip: [] })
})

test('matches names that the disk stores in another form of Unicode', async () => {
  const path = 'Photos/été.jpg'.normalize('NFD')
  const found = await read({ [path]: '', 'Photos/Photo Details.csv': details(row('été.jpg'.normalize('NFC'), JUNE)) })
  expect(found.files).toEqual({ [path]: { ...plain, takenAt: june } })
})

test('uses what it can of a damaged CSV file, and says what is wrong', async () => {
  const photos = { 'Photos/a.JPG': '', 'Photos/b.JPG': '', 'Photos/c.JPG': '' }
  const only = (csv: string) => read({ ...photos, 'Photos/Photo Details.csv': csv })
  const problem = async (csv: string) => (await only(csv)).problems['Photos/Photo Details.csv']

  expect((await only(details(row('a.JPG', JUNE), 'b.JPG,x,no,no,no,"Sat'))).files).toEqual({
    'Photos/a.JPG': { ...plain, takenAt: june },
  })
  expect(await problem(details(row('a.JPG', JUNE), 'b.JPG,x,no,no,no,"Sat'))).toMatch(/^It is damaged/)
  expect(await problem(details('a.JPG,x,no,yes'))).toBe('1 date could not be understood.')
  expect(await problem(details(row('a.JPG', '4/6/2022'), row('b.JPG', 'x'), row('c.JPG', '')))).toBe(
    '2 dates could not be understood.',
  )
  expect(await problem(details(row('gone.JPG', JUNE)))).toBe('1 entry matches no file in this source.')
  expect(await problem('imgName,favorite\na.JPG,yes')).toMatch(/^It has no column hidden, deleted, originalCreationDate\./)
  expect(await problem('name\na.JPG')).toMatch(/^It has no column imgName,/)
  expect(await only('')).toEqual({ files: {}, albums: {}, problems: {} })
})

test.each([
  ['Saturday June 4,2022 12:11 PM GMT', '2022-06-04T12:11'],
  ['Friday July 1,2022 12:30 AM GMT', '2022-07-01T00:30'],
  ['Friday October 06, 2023 9:05\u202fpm GMT', '2023-10-06T21:05'],
  ['Wednesday December 31,1969 11:59 PM GMT', '1969-12-31T23:59'],
])('reads the date %s', (text, date) => {
  expect(parseAppleDate(text)).toBe(Date.parse(`${date}:00Z`))
})

test.each(['', '2022-06-04', 'Saturday June 4,2022 12:11 PM', 'Monday February 30,2022 1:00 AM GMT', 'June 4,2022 13:11 PM GMT', 'Samedi Juin 4,2022 12:11 PM GMT'])(
  'does not take %j for a date',
  (text) => expect(parseAppleDate(text)).toBeNull(),
)
