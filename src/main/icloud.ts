import { posix } from 'node:path'
import { parseCsv } from './csv'
import type { ExportMetadata, FileMetadata } from './export-metadata'
import { type FileRole, mediaType } from './media-types'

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

  // Some systems store `é` as two characters.
  const media = files.filter(({ role }) => role === 'media').map(({ path }) => path)
  const mediaByPath = Map.groupBy(media, (path) => path.normalize())
  const csvFiles = files.filter(({ path }) => /\.csv$/i.test(path)).map(({ path }) => path)

  const entries = new Map<string, Entry[]>()
  const detailsFiles = csvFiles.filter((path) => isPhotoDetails(posix.basename(path)))
  for (const csv of detailsFiles) {
    const { rows, problem } = await readTable(csv)
    // Some are empty.
    const [header, ...values] = rows
    if (!header) continue
    const columns = COLUMNS.map((name) => header.indexOf(name))
    const absent = COLUMNS.filter((_, index) => columns[index] === -1)
    if (absent.length > 0) problem.error = `It has no column ${absent.join(', ')}.`
    if (absent.includes('imgName')) continue
    for (const row of values) {
      const [name = '', favorite, hidden, deleted, date = ''] = columns.map((column) => row[column])
      const paths = mediaByPath.get(posix.join(posix.dirname(csv), name).normalize())
      if (!paths) problem.missing += 1
      const takenAt = parseAppleDate(date)
      // A row that is too short was cut off.
      if (takenAt === null && (date !== '' || row.length < header.length)) problem.unknownDates += 1
      const facts = { takenAt, favorite: isYes(favorite), hidden: isYes(hidden), deleted: isYes(deleted) }
      for (const path of paths ?? []) entries.set(path, [...(entries.get(path) ?? []), { csv, facts }])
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

  // Albums list photos and videos wherever in the export they are. A video without an entry is part of a Live Photo,
  // which goes by the name of its still. What is in other folders belongs to shared albums.
  const photoFolders = new Set(detailsFiles.map((path) => posix.dirname(path)))
  const inPhotoFolders = media.filter(
    (path) => described.has(path) || (photoFolders.has(posix.dirname(path)) && mediaType(path) === 'photo'),
  )
  const mediaByName = Map.groupBy(inPhotoFolders, (path) => posix.basename(path).normalize())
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
      const name = (row[column] ?? '').normalize()
      const [path, ...more] = mediaByName.get(name) ?? []
      if (path === undefined) problem.missing += 1
      else if (more.length > 0) problem.ambiguous += 1
      else album.add(path)
    }
  }
  return { files: described, albums, problems }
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
