import { createHash } from 'node:crypto'
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import type { Expected, ExpectedItem, ExpectedSource, Flag } from './expected.ts'
import { heic, heicWithThumbnail, hevcVideo, jpeg, png, rawStandIn, tiledHeic, video, type Media } from './media.ts'
import { NAMED_FILES, ORPHAN_SIDECARS, type SidecarRule } from './takeout-names.ts'

/** The modification time of every file, except those whose capture date can only come from it. */
const EXTRACTED_AT = new Date('2024-01-15T09:00:00Z')

interface MediaFacts {
  takenAt: Date
  flags?: Flag[]
  /** The still or original this is decided with. */
  partOf?: Media
  sidecar?: string | null
  sidecarRule?: SidecarRule
  modifiedAt?: Date
  heic?: ExpectedItem['heic']
}

export interface Generated {
  expected: Expected
  /** The path of every file written, relative to the folder, with forward slashes. */
  written: string[]
}

/** Writes a synthetic source of each kind and `expected.json` into `outDir`, which must be empty or not exist. */
export async function generateFixtures(outDir: string): Promise<Generated> {
  await mkdir(outDir, { recursive: true })
  if ((await readdir(outDir)).length > 0) throw new Error(`${outDir} is not empty`)

  const fixtures = new Fixtures(outDir)
  // The same bytes in two sources: once between the Takeouts, once between iCloud and the plain folder.
  const reunion = await jpeg('reunion', new Date('2022-05-01T15:00:00Z'))
  const lighthouse = await jpeg('lighthouse', new Date('2022-08-20T18:45:00Z'))
  await writeFirstTakeout(fixtures.source('takeout-1', 'google-takeout'), reunion)
  await writeSecondTakeout(fixtures.source('takeout-2', 'google-takeout'), reunion)
  await writeICloud(fixtures.source('icloud', 'icloud'), lighthouse)
  await writeFolder(fixtures.source('folder', 'folder'), lighthouse)
  // Last, so that the sources before it keep their places in `expected.json`.
  await writeNamedTakeout(fixtures.source('takeout-names', 'google-takeout'))

  await fixtures.write('expected.json', json(fixtures.expected))
  return { expected: fixtures.expected, written: fixtures.written }
}

async function writeFirstTakeout(source: Source, reunion: Media): Promise<void> {
  const takeout = new Takeout(source)

  // No JSON, so its date comes from EXIF.
  const scannedAt = new Date('2018-03-10T08:15:00Z')
  await takeout.media('Photos from 2018/scan_0001.jpg', await jpeg('scan', scannedAt), { takenAt: scannedAt })

  const plainAt = new Date('2019-07-14T10:30:00Z')
  const plain = await takeout.media('Photos from 2019/IMG_2001.jpg', await jpeg('plain', plainAt), {
    takenAt: plainAt,
    sidecar: 'IMG_2001.jpg.json',
  })

  // An edited copy has no JSON of its own.
  const originalAt = new Date('2019-07-14T11:05:20Z')
  const original = await takeout.media('Photos from 2019/IMG_2002.jpg', await jpeg('original', originalAt), {
    takenAt: originalAt,
    sidecar: 'IMG_2002.jpg.supplemental-metadata.json',
  })
  const edited = await takeout.media('Photos from 2019/IMG_2002-edited.jpg', await jpeg('edited', originalAt), {
    takenAt: originalAt,
    sidecar: 'IMG_2002.jpg.supplemental-metadata.json',
    partOf: original.media,
  })

  // The camera's clock was wrong, and the date was corrected in Google Photos.
  const wrongClock = await jpeg('wrong clock', new Date('2000-01-01T00:03:00Z'))
  const corrected = await takeout.media('Photos from 2019/IMG_2003.jpg', wrongClock, {
    takenAt: new Date('2019-09-02T16:20:00Z'),
    sidecar: 'IMG_2003.jpg.supplemental-metadata.json',
  })

  // A Motion Photo's video shares the still's JSON, whose name is cut to 46 characters (see below).
  const motionAt = new Date('2020-08-08T18:30:00Z')
  const motion = await takeout.media('Photos from 2020/MVIMG_20200808_183000.jpg', await jpeg('motion', motionAt), {
    takenAt: motionAt,
    sidecar: 'MVIMG_20200808_183000.jpg.supplemental-metadat.json',
  })
  await takeout.media('Photos from 2020/MVIMG_20200808_183000.mp4', await video('motion', 'mp4', motionAt), {
    takenAt: motionAt,
    sidecar: 'MVIMG_20200808_183000.jpg.supplemental-metadat.json',
    partOf: motion.media,
  })

  // Two photos with one name: the number moves to the end of the JSON's name.
  for (const [name, form] of [
    ['IMG_2010', ''],
    ['IMG_2011', '.supplemental-metadata'],
  ] as const) {
    for (const [index, number] of ['', '(1)'].entries()) {
      const takenAt = new Date(Date.UTC(2020, 9 + index, 3, 12))
      await takeout.media(`Photos from 2020/${name}${number}.jpg`, await jpeg(`${name} ${index}`, takenAt), {
        takenAt,
        sidecar: `${name}.jpg${form}${number}.json`,
        title: `${name}.jpg`,
      })
    }
  }

  // Google cuts the JSON's name to 46 characters before `.json`, wherever that falls.
  for (const [day, [name, sidecar]] of [
    ['PXL_20210405_101112131.PORTRAIT.jpg', 'PXL_20210405_101112131.PORTRAIT.jpg.supplement.json'],
    ['PXL_20210405_111213141.LONG_EXPOSURE-02.ORIGINA.jpg', 'PXL_20210405_111213141.LONG_EXPOSURE-02.ORIGIN.json'],
    ['panorama-from-the-old-harbour-wall-at-dawn1.jpg', 'panorama-from-the-old-harbour-wall-at-dawn1.jp.json'],
    ['panorama-from-the-old-harbour-wall-at-dusk1(1).jpg', 'panorama-from-the-old-harbour-wall-at-dusk1.jp(1).json'],
    // Two files can share a JSON whose name lost the part that differs.
    ['original_00000000-0000-4000-8000-000000000001_P.jpg', 'original_00000000-0000-4000-8000-000000000001_.json'],
    ['original_00000000-0000-4000-8000-000000000001_P(1).jpg', 'original_00000000-0000-4000-8000-000000000001_.json'],
  ].entries()) {
    // The last two share a date too, because it comes from the JSON.
    const takenAt = new Date(Date.UTC(2021, 3, 5 + Math.min(day, 4), 10, 11, 12))
    await takeout.media(`Photos from 2021/${name}`, await jpeg(name!, takenAt), {
      takenAt,
      sidecar,
      title: name!.replace('(1)', ''),
    })
  }

  for (const [index, flags] of ([['trashed'], ['partner-shared'], ['archived', 'favorite']] as Flag[][]).entries()) {
    const takenAt = new Date(Date.UTC(2021, 10, 1 + index, 7, 45))
    const name = `IMG_203${index}.jpg`
    await takeout.media(`Photos from 2021/${name}`, await jpeg(name, takenAt), {
      takenAt,
      flags,
      sidecar: `${name}.supplemental-metadata.json`,
    })
  }

  const shared = await takeout.media('Photos from 2022/IMG_2040.jpg', reunion, {
    takenAt: new Date('2022-05-01T15:00:00Z'),
    sidecar: 'IMG_2040.jpg.supplemental-metadata.json',
  })

  // A folder can't be named exactly like this album, so only metadata.json has the title.
  await takeout.album('Beach_ day 1', 'Beach: day 1', [plain, original, edited])
  await takeout.album('Best of', 'Best of', [plain, corrected, shared])
}

async function writeSecondTakeout(source: Source, reunion: Media): Promise<void> {
  const takeout = new Takeout(source)
  const shared = await takeout.media('Photos from 2022/reunion.jpg', reunion, {
    takenAt: new Date('2022-05-01T15:00:00Z'),
    sidecar: 'reunion.jpg.supplemental-metadata.json',
  })
  const takenAt = new Date('2023-02-11T13:00:00Z')
  await takeout.media('Photos from 2023/IMG_3001.jpg', await jpeg('second account', takenAt), {
    takenAt,
    sidecar: 'IMG_3001.jpg.supplemental-metadata.json',
  })
  await takeout.album('Family reunion', 'Family reunion', [shared])
}

/** A French account's Takeout, with files for every way Google names a JSON: see `takeout-names.ts`. */
async function writeNamedTakeout(source: Source): Promise<void> {
  const takeout = new Takeout(source, 'métadonnées.json')
  const files = new Map<string, TakeoutFile>()
  const sidecarDates = new Map<string, Date>()
  const day = (index: number, hour: number) => new Date(Date.UTC(2023, 0, 1 + index, hour))
  for (const [index, { rule, name, sidecar, title, partOf }] of NAMED_FILES.entries()) {
    // The camera's clock was an hour ahead, so a file that is dated by itself, or by the JSON of another, shows.
    const cameraAt = day(index, 11)
    const takenAt = sidecar ? (sidecarDates.get(sidecar) ?? day(index, 10)) : cameraAt
    if (sidecar) sidecarDates.set(sidecar, takenAt)
    // A video starts with the picture of its still.
    const still = /\.mp4$/i.test(name) ? NAMED_FILES.findIndex((other) => other.name === partOf) : -1
    const file = await takeout.media(`Photos from 2023/${name}`, await mediaNamed(name, still < 0 ? index : still, cameraAt), {
      takenAt,
      sidecar,
      sidecarRule: rule,
      title,
      partOf: partOf === undefined ? undefined : files.get(partOf)!.media,
    })
    files.set(name, file)
  }
  for (const [index, { sidecar, title }] of ORPHAN_SIDECARS.entries()) {
    await takeout.sidecar(`Photos from 2023/${sidecar}`, title, { takenAt: day(NAMED_FILES.length + index, 10) })
  }

  const named = (...names: string[]) => names.map((name) => files.get(name)!)
  await takeout.album(
    'Week-end à la mer',
    'Week-end à la mer',
    named('IMG_4001.jpg', 'IMG_4030.jpg', 'IMG_4030-modifié.jpg', 'IMG_4050.HEIC', 'IMG_4050.MP4'),
  )
  // immich-go makes no album of a folder whose title is empty, unless it is asked to.
  await takeout.album('Sans titre(1)', '', named('IMG_4002.jpg'))
  // The trash is a folder with no file of its own to give it a title, so it isn't an album.
  const trashed = NAMED_FILES.length + ORPHAN_SIDECARS.length
  await takeout.media('Corbeille/IMG_4070.jpg', await jpeg('named trashed', day(trashed, 11)), {
    takenAt: day(trashed, 10),
    flags: ['trashed'],
    sidecar: 'IMG_4070.jpg.supplemental-metadata.json',
    sidecarRule: 'supplemental',
  })
}

/** The kind of media its extension says. The picture comes from `seed`, not from the name, which EXIF could not hold. */
function mediaNamed(name: string, seedIndex: number, takenAt: Date): Promise<Media> {
  const seed = `named ${seedIndex}`
  const extension = posix.extname(name).toLowerCase()
  if (extension === '.png') return png(seed)
  if (extension === '.heic') return heic(seed, takenAt)
  if (extension === '.mp4') return video(seed, 'mp4', takenAt)
  return jpeg(seed, takenAt)
}

async function writeICloud(source: Source, lighthouse: Media): Promise<void> {
  const rows: string[] = []
  const add = async (name: string, media: Media, takenAt: Date, flags: Flag[] = []) => {
    await source.media(`Photos/${name}`, media, { takenAt, flags })
    const yesNo = (flag: Flag) => (flags.includes(flag) ? 'yes' : 'no')
    // How Apple computes the real checksum isn't documented, so this only looks like one.
    const checksum = Buffer.concat([Buffer.of(1), createHash('sha1').update(name).digest()]).toString('base64')
    const imported = appleDate(EXTRACTED_AT)
    rows.push(
      [name, checksum, yesNo('favorite'), yesNo('hidden'), yesNo('deleted'), appleDate(takenAt), '1', imported].join(','),
    )
  }

  // Dates in the CSV have no seconds.
  const liveAt = new Date('2022-06-04T12:11:00Z')
  const live = await heic('live', liveAt)
  await add('IMG_0001.HEIC', live, liveAt)
  // The video half has no row, so its file time agrees with the still's.
  await source.media('Photos/IMG_0001.MOV', await video('live', 'mov', liveAt), {
    takenAt: liveAt,
    modifiedAt: liveAt,
    partOf: live,
  })
  const adjusted = await jpeg('adjusted', new Date('2001-01-01T00:00:00Z'))
  await add('IMG_0002.JPG', adjusted, new Date('2022-06-05T08:02:00Z'), ['favorite'])
  const hiddenAt = new Date('2022-07-01T00:30:00Z')
  await add('IMG_0003.JPG', await jpeg('hidden', hiddenAt), hiddenAt, ['hidden'])
  await add('IMG_0004.PNG', await png('deleted'), new Date('2022-07-02T21:09:00Z'), ['deleted'])
  await add('IMG_0005.JPG', lighthouse, new Date('2022-08-20T18:45:00Z'))

  const header = 'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate'
  await source.write('Photos/Photo Details.csv', lines(header, ...rows.slice(0, 3)))
  await source.write('Photos/Photo Details-1.csv', lines(header, ...rows.slice(3)))

  for (const [title, names] of [
    ['Weekend', ['IMG_0001.HEIC', 'IMG_0002.JPG']],
    ['Coast', ['IMG_0002.JPG', 'IMG_0005.JPG']],
  ] as const) {
    await source.write(`Albums/${title}.csv`, lines('imgName', ...names))
    for (const name of names) source.addToAlbum(`Photos/${name}`, title)
  }
}

async function writeFolder(source: Source, lighthouse: Media): Promise<void> {
  await source.media('2022/Coast/lighthouse.jpg', lighthouse, { takenAt: new Date('2022-08-20T18:45:00Z') })
  await source.write('2022/Coast/lighthouse.jpg.xmp', xmp('A lighthouse that does not exist'))

  const liveAt = new Date('2023-04-09T07:20:30Z')
  const live = await heic('folder live', liveAt)
  await source.media('2023/Phone/IMG_0101.HEIC', live, { takenAt: liveAt })
  await source.media('2023/Phone/IMG_0101.MOV', await video('folder live', 'mov', liveAt), {
    takenAt: liveAt,
    modifiedAt: liveAt,
    partOf: live,
  })

  // As iPhones write them: HEICs with a thumbnail or in tiles, and HEVC.
  const iPhoneAt = new Date('2023-04-10T08:00:00Z')
  const withThumbnail = await heicWithThumbnail('with thumbnail', 'thumbnail', iPhoneAt)
  await source.media('2023/Phone/IMG_0102.HEIC', withThumbnail, { takenAt: iPhoneAt, heic: 'thumbnail' })
  await source.media('2023/Phone/IMG_0103.HEIC', await tiledHeic('tiled', iPhoneAt), { takenAt: iPhoneAt, heic: 'tiled' })
  await source.media('2023/Phone/hevc.mov', await hevcVideo('hevc', iPhoneAt), { takenAt: iPhoneAt })

  // Only the videos themselves have their date. The MOV was edited later, on a phone that was two hours ahead.
  const clipAt = new Date('2023-04-20T16:05:10Z')
  await source.media('2023/Camera/clip.mp4', await video('clip', 'mp4', clipAt), { takenAt: clipAt })
  const editedAt = new Date('2023-06-30T12:00:00Z')
  const trimmed = await video('trimmed', 'mov', editedAt, '2023-04-21T09:30:15+0200')
  await source.media('2023/Phone/trimmed.mov', trimmed, { takenAt: new Date('2023-04-21T07:30:15Z') })
  const oldPhoneAt = new Date('2009-08-15T13:20:40Z')
  await source.media('2009/VIDEO_0001.3gp', await video('old phone', '3gp', oldPhoneAt), { takenAt: oldPhoneAt })

  // Nothing but the file time dates these.
  const pngAt = new Date('2023-05-01T10:00:00Z')
  await source.media('2023/screenshot.png', await png('screenshot'), { takenAt: pngAt, modifiedAt: pngAt })
  const rawAt = new Date('2023-05-02T11:00:00Z')
  await source.media('2023/Camera/DSC_0001.NEF', rawStandIn('raw'), { takenAt: rawAt, modifiedAt: rawAt })
}

/** Writes files and keeps the truth about them. */
class Fixtures {
  readonly expected: Expected = { sources: [], items: [] }
  readonly written: string[] = []
  readonly #outDir: string

  constructor(outDir: string) {
    this.#outDir = outDir
  }

  source(name: string, kind: ExpectedSource['kind']): Source {
    const source: ExpectedSource = { name, kind, mediaFiles: 0 }
    this.expected.sources.push(source)
    return new Source(this, source)
  }

  item(media: Media, { takenAt, flags = [], partOf, heic }: MediaFacts): ExpectedItem {
    const hash = sha1(media)
    const existing = this.expected.items.find((item) => item.sha1 === hash)
    if (existing) return existing
    const { type, width, height } = media
    const group = partOf ? sha1(partOf) : null
    // The main file joins its group when the first other file does.
    for (const item of this.expected.items) if (item.sha1 === group) item.group = group
    const capturedAt = takenAt.toISOString()
    const structure = heic && { heic }
    const item = { sha1: hash, type, width, height, ...structure, capturedAt, flags, albums: [], group, locations: [] }
    this.expected.items.push(item)
    return item
  }

  async write(path: string, content: string | Buffer, modifiedAt = EXTRACTED_AT): Promise<void> {
    const file = join(this.#outDir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content, { flag: 'wx' })
    this.written.push(path)
    await utimes(file, modifiedAt, modifiedAt)
  }
}

class Source {
  readonly #fixtures: Fixtures
  readonly #source: ExpectedSource

  constructor(fixtures: Fixtures, source: ExpectedSource) {
    this.#fixtures = fixtures
    this.#source = source
  }

  async media(path: string, media: Media, facts: MediaFacts): Promise<void> {
    await this.write(path, media.bytes, facts.modifiedAt)
    const sidecar = facts.sidecar === undefined ? {} : { sidecar: facts.sidecar }
    const rule = facts.sidecarRule === undefined ? {} : { sidecarRule: facts.sidecarRule }
    this.#fixtures.item(media, facts).locations.push({ source: this.#source.name, path, ...sidecar, ...rule })
    this.#source.mediaFiles += 1
  }

  addToAlbum(path: string, title: string): void {
    const source = this.#source.name
    const item = this.#fixtures.expected.items.find(({ locations }) =>
      locations.some((location) => location.source === source && location.path === path),
    )
    if (!item) throw new Error(`No item at ${path} in ${source}`)
    item.albums.push({ source, title })
  }

  write(path: string, content: string | Buffer, modifiedAt?: Date): Promise<void> {
    return this.#fixtures.write(posix.join(this.#source.name, path), content, modifiedAt)
  }
}

interface TakeoutFacts extends MediaFacts {
  /** The name the photo was uploaded with, when the file's name differs. */
  title?: string
}

interface TakeoutFile {
  path: string
  media: Media
  facts: TakeoutFacts
}

class Takeout {
  readonly #source: Source
  /** What the account's language calls the file with an album's title. */
  readonly #albumFile: string
  readonly #sidecars = new Set<string>()

  constructor(source: Source, albumFile = 'metadata.json') {
    this.#source = source
    this.#albumFile = albumFile
  }

  /** The path is relative to `Takeout/Google Photos`. */
  async media(path: string, media: Media, facts: TakeoutFacts): Promise<TakeoutFile> {
    const fullPath = posix.join('Takeout/Google Photos', path)
    await this.#source.media(fullPath, media, { ...facts, sidecar: facts.sidecar ?? null })
    if (facts.sidecar) {
      // Files that share a JSON come after the one it was written for.
      await this.sidecar(posix.join(posix.dirname(path), facts.sidecar), facts.title ?? posix.basename(path), facts)
    }
    return { path: fullPath, media, facts }
  }

  /** Writes a JSON, unless it is there already. The path is relative to `Takeout/Google Photos`. */
  async sidecar(path: string, title: string, facts: TakeoutFacts): Promise<void> {
    const fullPath = posix.join('Takeout/Google Photos', path)
    if (this.#sidecars.has(fullPath)) return
    this.#sidecars.add(fullPath)
    await this.#source.write(fullPath, json(photoMetadata(title, facts)))
  }

  /** Album folders hold copies of the files and of their JSON. One with no title is not an album to immich-go. */
  async album(folder: string, title: string, files: TakeoutFile[]): Promise<void> {
    const metadata = { title, description: '', access: 'protected', date: googleDate(EXTRACTED_AT) }
    await this.#source.write(posix.join('Takeout/Google Photos', folder, this.#albumFile), json(metadata))
    for (const { path, media, facts } of files) {
      const copy = await this.media(posix.join(folder, posix.basename(path)), media, facts)
      if (title) this.#source.addToAlbum(copy.path, title)
    }
  }
}

function photoMetadata(title: string, { takenAt, flags = [] }: TakeoutFacts): object {
  const nowhere = { latitude: 0, longitude: 0, altitude: 0, latitudeSpan: 0, longitudeSpan: 0 }
  return {
    title,
    description: '',
    imageViews: '1',
    creationTime: googleDate(EXTRACTED_AT),
    photoTakenTime: googleDate(takenAt),
    geoData: nowhere,
    geoDataExif: nowhere,
    ...(flags.includes('archived') && { archived: true }),
    ...(flags.includes('favorite') && { favorited: true }),
    ...(flags.includes('trashed') && { trashed: true }),
    url: 'https://photos.google.com/photo/winnow-fixture',
    googlePhotosOrigin: flags.includes('partner-shared')
      ? { fromPartnerSharing: {} }
      : { mobileUpload: { deviceType: 'ANDROID_PHONE' } },
  }
}

function googleDate(date: Date): object {
  const formatted = date.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' })
  return { timestamp: String(date.getTime() / 1000), formatted: `${formatted} UTC` }
}

/** For example `"Saturday June 4,2022 12:11 PM GMT"`, quoted because of the comma. */
function appleDate(date: Date): string {
  const part = (options: Intl.DateTimeFormatOptions) => date.toLocaleString('en-US', { ...options, timeZone: 'UTC' })
  const day = `${part({ weekday: 'long' })} ${part({ month: 'long' })} ${date.getUTCDate()},${date.getUTCFullYear()}`
  const hour = date.getUTCHours()
  const minutes = String(date.getUTCMinutes()).padStart(2, '0')
  return `"${day} ${hour % 12 || 12}:${minutes} ${hour < 12 ? 'AM' : 'PM'} GMT"`
}

function xmp(description: string): string {
  return `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:description><rdf:Alt><rdf:li xml:lang="x-default">${description}</rdf:li></rdf:Alt></dc:description>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`
}

function sha1(media: Media): string {
  return createHash('sha1').update(media.bytes).digest('hex')
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function lines(...values: string[]): string {
  return `${values.join('\n')}\n`
}
