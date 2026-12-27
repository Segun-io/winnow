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
  const left = '2 entries were left out: it is not clear which photo is meant.'
  expect(found.problems).toEqual({ 'Photos/Photo Details.csv': left, 'Photos/Photo Details-1.csv': left })
})

test('an entry without a date takes nothing from another one for the file, in either order', async () => {
  const parts = [
    details(row('a.JPG', JUNE, 'no,yes,no'), row('b.JPG', JUNE), row('c.JPG', JUNE)),
    details(row('a.JPG', '', 'no,yes,no'), row('b.JPG', 'unknown'), 'c.JPG,x,no'),
  ]
  for (const [first, second] of [parts, parts.toReversed()]) {
    const found = await read({
      'Photos/a.JPG': '', 'Photos/b.JPG': '', 'Photos/c.JPG': '',
      'Photos/Photo Details.csv': first!, 'Photos/Photo Details-1.csv': second!,
      'Albums/Trip.csv': album('a.JPG', 'b.JPG', 'c.JPG'),
    })
    expect(found.files).toEqual({
      'Photos/a.JPG': { ...plain, takenAt: june, hidden: true },
      'Photos/b.JPG': { ...plain, takenAt: june },
      'Photos/c.JPG': { ...plain, takenAt: june },
    })
    expect(found.albums).toEqual({ Trip: ['Photos/a.JPG', 'Photos/b.JPG', 'Photos/c.JPG'] })
  }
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
    'Part 1/Albums/Trip.csv': '1 entry was left out: it is not clear which photo is meant.',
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

const AMBIGUOUS = '1 entry was left out: it is not clear which photo is meant.'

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

// A video next to a still, and what there is to say that it isn't just the video of that still.
const STILL = row('IMG_1.HEIC', JUNE)
const intact = { 'Photo Details.csv': details(STILL) }
const doubtful: [string, Record<string, string>][] = [
  ['the still has no entry either', { 'Photo Details.csv': details(row('gone.HEIC', JUNE)) }],
  ['the entry of the still is damaged', { 'Photo Details.csv': details('IMG_1.HEIC,x,no') }],
  ['there is no CSV file', {}],
  ['a CSV file is damaged', { 'Photo Details.csv': `${details(STILL)}\nIMG_1.MOV,x,no,no,no,"Sat` }],
  ['a CSV file ends within a row', { 'Photo Details.csv': details(STILL, 'IMG_1.M') }],
  ['a row has too many values', { 'Photo Details.csv': details(STILL, `a,${row('IMG_1.MOV', MAY)}`) }],
  ['a CSV file has no names', { ...intact, 'Photo Details-1.csv': 'name\nIMG_1.MOV' }],
  // Or it couldn't be read.
  ['a CSV file is empty', { ...intact, 'Photo Details-1.csv': '' }],
  ['a CSV file ends within the header', { ...intact, 'Photo Details-1.csv': 'imgName,fileCheck' }],
  ['a CSV file ends within the last column of the header', { ...intact, 'Photo Details-1.csv': HEADER.slice(0, -4) }],
  ['a CSV file ends after the header', { ...intact, 'Photo Details-1.csv': HEADER }],
  ['a CSV file lacks a column', { 'Photo Details.csv': 'imgName,favorite,hidden,deleted\nIMG_1.HEIC,no,no,no' }],
  ['a CSV file is missing', { ...intact, 'Photo Details-2.csv': details(STILL) }],
  ['another photo has no entry', { ...intact, 'IMG_2.HEIC': '' }],
  ['an entry has no file', { 'Photo Details.csv': details(STILL, row('IMG_l.MOV', MAY)) }],
]

const inPart = (part: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([name, content]) => [`${part}/Photos/${name}`, content]))
const livePhoto = { 'IMG_1.HEIC': '', 'IMG_1.MOV': '' }
const trip = { 'Albums/Trip.csv': album('IMG_1.MOV') }
/** The numbers go on from part to part. */
const video = { 'IMG_1.MOV': '', 'Photo Details-3.csv': details(row('IMG_1.MOV', MAY)) }
const between = inPart('Part 3', { 'Photo Details-1.csv': details(), 'Photo Details-2.csv': details() })

test.each(doubtful)('a video next to a still may be another one when %s', async (_reason, csvFiles) => {
  // The parts in either order.
  for (const [part, other] of [['Part 1', 'Part 2'], ['Part 2', 'Part 1']] as const) {
    const isGap = 'Photo Details-2.csv' in csvFiles
    const doubted = inPart(part, { ...livePhoto, ...csvFiles })
    const { albums, problems } = await read({ ...doubted, ...(isGap ? {} : between), ...inPart(other, video), ...trip })
    expect(albums).toEqual({ Trip: [] })
    expect(problems['Albums/Trip.csv']).toBe(AMBIGUOUS)
    // Nor is it certain to be the one that the album lists.
    const alone = await read({ ...doubted, ...between, ...inPart(other, { 'Photo Details-3.csv': details() }), ...trip })
    expect(alone.albums).toEqual({ Trip: [] })
  }
})

test('no album gets the wrong video wherever a CSV file is cut off, except between two rows', async () => {
  const full = `${details(STILL, row('IMG_1.MOV', MAY))}\n`
  const secondRow = full.lastIndexOf('IMG_1.MOV')
  const wrong: number[] = []
  for (let end = 0; end <= full.length; end++) {
    const cut = inPart('Part 1', { ...livePhoto, 'Photo Details.csv': full.slice(0, end) })
    const { albums } = await read({ ...cut, ...between, ...inPart('Part 2', video), ...trip })
    if (albums.Trip!.length > 0) wrong.push(end)
  }
  // Before and after the line break. What is left looks like a whole file.
  expect(wrong).toEqual([secondRow - 1, secondRow])
})

test('a video next to a still is that of a Live Photo if the CSV files are complete', async () => {
  for (const [part, other] of [['Part 1', 'Part 2'], ['Part 2', 'Part 1']] as const) {
    const live = inPart(part, { ...livePhoto, ...intact })
    const { albums, problems } = await read({ ...live, ...between, ...inPart(other, video), ...trip })
    expect(albums).toEqual({ Trip: [`${other}/Photos/IMG_1.MOV`] })
    expect(problems).toEqual({})
    // One of them is gone.
    const incomplete = await read({ ...live, ...inPart(other, video), ...trip })
    expect(incomplete.albums).toEqual({ Trip: [] })
  }
})

test('an album does not get a photo if the CSV files have another one of that name', async () => {
  const names = ['IMG_1.JPG', 'IMG_2.JPG', 'IMG_3.JPG', 'IMG_4.JPG']
  const found = await read({
    ...inPart('Part 1', Object.fromEntries(names.map((name) => [name, '']))),
    'Part 1/Photos/Photo Details.csv': details(...names.map((name) => row(name, JUNE))),
    // One without its file, one that is also cut off, and one with another entry for the same file.
    'Part 2/Photos/Photo Details-1.csv': details(row('IMG_1.JPG', MAY), 'IMG_2.JPG,x'),
    'Part 1/Photos/Photo Details-2.csv': details(row('IMG_3.JPG', MAY)),
    'Part 1/Albums/Trip.csv': album(...names),
  })
  expect(found.albums).toEqual({ Trip: ['Part 1/Photos/IMG_4.JPG'] })
  expect(found.problems['Part 1/Albums/Trip.csv']).toBe('3 entries were left out: it is not clear which photo is meant.')
})

test('uses what it can of a damaged album, and keeps one without photos', async () => {
  const found = await read({
    'Photos/a.JPG': '', 'Photos/b.JPG': '',
    'Photos/Photo Details.csv': details(row('a.JPG', JUNE), row('b.JPG', JUNE)),
    'Albums/Cut.csv': 'imgName\na.JPG\n"b.JPG',
    'Albums/Joined.csv': album('a.JPG,b.JPG', 'b.JPG'),
    'Albums/No names.csv': 'img\na.JPG',
    'Albums/None.csv': album(),
  })
  expect(found.albums).toEqual({ Cut: ['Photos/a.JPG'], Joined: ['Photos/b.JPG'], None: [] })
  expect(found.problems).toEqual({
    'Albums/Cut.csv': 'It is damaged partway. Only the entries before that were used.',
    'Albums/Joined.csv': '1 entry is damaged and was left out.',
    'Albums/No names.csv': 'It has no column imgName.',
  })
})

test('an entry is only about the folder of its CSV file, whatever the name in it', async () => {
  const found = await read({
    'Part 1/Photos/a.JPG': '', 'Part 2/Photos/Photo Details.csv': details(row('../../Part 1/Photos/a.JPG', JUNE)),
  })
  expect(found.files).toEqual({})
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
  // The values may not be those of the columns they are in.
  expect((await only(details('a.JPG,no,yes,no', `b.JPG,x,x,no,yes,no,${JUNE},1,x`, `${row('c.JPG', JUNE)},,`))).files).toEqual({
    'Photos/c.JPG': { ...plain, takenAt: june },
  })
  expect(await problem(details('a.JPG,x,no,yes'))).toBe('1 entry is damaged and was left out.')
  expect(await problem(details('a.JPG,x', `b,c.JPG,x,no,no,no,${JUNE},1,x`))).toBe('2 entries are damaged and were left out.')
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
