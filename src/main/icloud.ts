import { posix } from 'node:path'
import { parseCsv } from './csv'
import type { ExportMetadata, FileMetadata } from './export-metadata'
import { type FileRole, mediaType, withoutExtension } from './media-types'

const COLUMNS = ['imgName', 'favorite', 'hidden', 'deleted', 'originalCreationDate'] as const
const MONTHS = 'January February March April May June July August September October November December'.split(' ')

/** The CSV files with the date and flags of the media in the same folder. A large export has many of them. */
export function isPhotoDetails(fileName: string): boolean {
  return /^Photo Details.*\.csv$/i.test(fileName)
}

/** What went wrong with one CSV file: a reason if it couldn't be used at all, and how many of its entries weren't. */
export interface CsvProblems {
  error: string | null
  /** Entries that match no file in the source. */
  missing: number
  /** Entries that can be about several files, or that disagree with another one about the same file. */
  ambiguous: number
  unknownDates: number
}

export interface ICloudMetadata extends Omit<ExportMetadata, 'problems'> {
  /** By the path of the CSV file. */
  problems: Map<string, CsvProblems>
}

/** What a row of a CSV file says about a media file. */
interface Entry {
  csv: string
  facts: FileMetadata
}

/**
 * Reads the CSV files of an iCloud export (privacy.apple.com). They refer to files by name only, and an export has many
 * files of one name: the numbers of iPhones start over at 9999, and each of its parts has a `Photos` folder of its own.
 * So an entry that could be about something else is left out and counted, rather than attached to the wrong photo.
 *
 * @param files All files of the source.
 * @param read Returns the content of one of them.
 */
export async function readICloudMetadata(
  files: { path: string; role: FileRole }[],
  read: (path: string) => Promise<string>,
): Promise<ICloudMetadata> {
  const problems = new Map<string, CsvProblems>()
  const readTable = async (csv: string): Promise<{ rows: string[][]; problem: CsvProblems }> => {
    const problem: CsvProblems = { error: null, missing: 0, ambiguous: 0, unknownDates: 0 }
    problems.set(csv, problem)
    const { rows, isDamaged } = parseCsv(await read(csv))
    if (isDamaged) problem.error = 'It is damaged partway. Only the entries before that were used.'
    return { rows, problem }
  }

  const media = files.filter(({ role }) => role === 'media').map(({ path }) => path)
  const mediaByPath = Map.groupBy(media, (path) => posix.join(posix.dirname(path), posix.basename(path).normalize()))
  const csvFiles = files.filter(({ path }) => /\.csv$/i.test(path)).map(({ path }) => path)

  const entries = new Map<string, Entry[]>()
  /** Those where a file without an entry may have lost it. */
  const incompleteFolders = new Set<string>()
  const detailsFiles = csvFiles.filter((path) => isPhotoDetails(posix.basename(path)))
  for (const csv of detailsFiles) {
    const folder = posix.dirname(csv)
    const { rows, problem } = await readTable(csv)
    if (problem.error !== null) incompleteFolders.add(folder)
    // Some are empty. One that couldn't be read looks the same here.
    const [header, ...values] = rows
    if (!header) {
      incompleteFolders.add(folder)
      continue
    }
    const columns = COLUMNS.map((name) => header.indexOf(name))
    const absent = COLUMNS.filter((_, index) => columns[index] === -1)
    if (absent.length > 0) problem.error = `It has no column ${absent.join(', ')}.`
    if (absent.includes('imgName')) {
      incompleteFolders.add(folder)
      continue
    }
    for (const row of values) {
      const [name = '', favorite, hidden, deleted, date = ''] = columns.map((column) => row[column])
      const [path, ...more] = preferExact(mediaByPath.get(posix.join(folder, name.normalize())) ?? [], name)
      if (path === undefined) problem.missing += 1
      else if (more.length > 0) problem.ambiguous += 1
      if (more.length > 0 || row.length < header.length) incompleteFolders.add(folder)
      const takenAt = parseAppleDate(date)
      // A row that is too short was cut off.
      if (takenAt === null && (date !== '' || row.length < header.length)) problem.unknownDates += 1
      const facts = { takenAt, favorite: isYes(favorite), hidden: isYes(hidden), deleted: isYes(deleted) }
      if (path !== undefined && more.length === 0) entries.set(path, [...(entries.get(path) ?? []), { csv, facts }])
    }
  }
  const described = new Map<string, FileMetadata>()
  for (const [path, all] of entries) {
    // Those that differ are about different photos. What they agree on is true of this one, whichever it is.
    const agreeOn = <Key extends keyof FileMetadata>(key: Key, otherwise: FileMetadata[Key]) => {
      const [value, ...others] = new Set(all.map(({ facts }) => facts[key]))
      return others.length === 0 ? value! : otherwise
    }
    if (new Set(all.map(({ facts }) => JSON.stringify(facts))).size > 1) {
      for (const { csv } of all) problems.get(csv)!.ambiguous += 1
    }
    described.set(path, {
      takenAt: agreeOn('takenAt', null),
      favorite: agreeOn('favorite', false),
      hidden: agreeOn('hidden', false),
      deleted: agreeOn('deleted', false),
    })
  }

  // Albums list photos and videos wherever in the export they are. The video of a Live Photo is not one of them: it has
  // no entry, and goes by the name of its still, which has one. Any other video without an entry may have lost it, and
  // counts, as does a folder that lost its CSV files: what an album lists could be in there. Folders with other names
  // belong to shared albums.
  const photoFolders = new Set(detailsFiles.map((path) => posix.basename(posix.dirname(path))))
  const stills = new Set([...described.keys()].filter((path) => mediaType(path) === 'photo').map(withoutExtension))
  const isOfLivePhoto = (path: string) =>
    mediaType(path) === 'video' &&
    !described.has(path) &&
    stills.has(withoutExtension(path)) &&
    !incompleteFolders.has(posix.dirname(path))
  const listable = media.filter((path) => photoFolders.has(posix.basename(posix.dirname(path))) && !isOfLivePhoto(path))
  const mediaByName = Map.groupBy(listable, (path) => posix.basename(path).normalize())
  const albums = new Map<string, Set<string>>()
  for (const csv of csvFiles.filter(isAlbum)) {
    const { rows, problem } = await readTable(csv)
    const [header, ...values] = rows
    if (!header) continue
    const column = header.indexOf('imgName')
    if (column === -1) {
      problem.error = 'It has no column imgName.'
      continue
    }
    const title = posix.basename(csv).slice(0, -'.csv'.length).normalize()
    // Parts of an export can have the same album.
    const album = albums.get(title) ?? new Set()
    albums.set(title, album)
    for (const row of values) {
      const name = row[column] ?? ''
      const [path, ...more] = preferExact(mediaByName.get(name.normalize()) ?? [], name)
      if (path === undefined) problem.missing += 1
      else if (more.length > 0) problem.ambiguous += 1
      else album.add(path)
    }
  }
  return { files: described, albums, problems }
}

/**
 * Some systems store `é` as two characters, so files are looked up by a normalized name. But a folder can have a file for
 * each form. Then only the one with exactly this name is left of them, or all if neither has it.
 */
function preferExact(paths: string[], name: string): string[] {
  const isExact = (path: string) => posix.basename(path) === name
  const foldersWithExact = new Set(paths.filter(isExact).map((path) => posix.dirname(path)))
  return paths.filter((path) => isExact(path) || !foldersWithExact.has(posix.dirname(path)))
}

/** What to tell the user about a CSV file, if anything. */
export function explainProblems({ error, missing, ambiguous, unknownDates }: CsvProblems): string | null {
  const sentences = [
    error,
    missing > 0 && `${count(missing, 'entry matches', 'entries match')} no file in this source.`,
    ambiguous > 0 && `${count(ambiguous, 'entry was', 'entries were')} left out: several photos have the same name.`,
    unknownDates > 0 && `${count(unknownDates, 'date', 'dates')} could not be understood.`,
  ]
  return sentences.filter(Boolean).join(' ') || null
}

function count(number: number, one: string, many: string): string {
  return `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`
}

/** `Memories` has files that look the same, but those are made by Apple. */
function isAlbum(path: string): boolean {
  return posix.basename(posix.dirname(path)).toLowerCase() === 'albums'
}

function isYes(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'yes'
}

/** Takes `Saturday June 4,2022 12:11 PM GMT`. Returns null for anything else. */
export function parseAppleDate(text: string): number | null {
  const parts = /^\s*(?:[a-z]+\s+)?([a-z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d\d)\s*([ap])m\s+GMT\s*$/i.exec(text)
  if (!parts) return null
  const month = MONTHS.findIndex((name) => name.toLowerCase() === parts[1]!.toLowerCase())
  const [day, year, hour, minute] = parts.slice(2, 6).map(Number) as [number, number, number, number]
  const date = new Date(Date.UTC(year, month, day, (hour % 12) + (/p/i.test(parts[6]!) ? 12 : 0), minute))
  // Other numbers would carry over into the next hour, day or month.
  const isReal = month !== -1 && date.getUTCDate() === day && hour >= 1 && hour <= 12 && minute < 60
  return isReal ? date.getTime() : null
}
