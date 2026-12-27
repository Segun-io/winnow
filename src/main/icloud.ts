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
  /** Entries with fewer or more values than there are columns. Any of the values can be in the wrong place. */
  damaged: number
  /** Entries that match no file in the source. */
  missing: number
  /** Entries that can be about something else than the file they match, or that disagree with another one about it. */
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

interface Table {
  /** The values of the given columns. Those of a damaged row are not to be relied on. Null without a column of names. */
  rows: { values: string[]; isDamaged: boolean }[] | null
  problem: CsvProblems
  /** False if anything shows that rows are gone. A file cut off right after a row looks intact. */
  isIntact: boolean
}

/**
 * Reads the CSV files of an iCloud export (privacy.apple.com). They refer to files by name only, and an export has many
 * files of one name: the numbers of iPhones start over at 9999, and each of its parts has a `Photos` folder of its own.
 * So an entry that could be about something else is left out and counted, rather than attached to the wrong photo.
 *
 * What a CSV file says is used even if other lines of it are damaged. What it doesn't say means something only if
 * nothing is missing.
 *
 * @param files All files of the source.
 * @param read Returns the content of one of them.
 */
export async function readICloudMetadata(
  files: { path: string; role: FileRole }[],
  read: (path: string) => Promise<string>,
): Promise<ICloudMetadata> {
  const problems = new Map<string, CsvProblems>()
  const readTable = async (csv: string, columns: readonly string[]): Promise<Table> => {
    const problem: CsvProblems = { error: null, damaged: 0, missing: 0, ambiguous: 0, unknownDates: 0 }
    problems.set(csv, problem)
    const text = await read(csv)
    const { rows, isDamaged } = parseCsv(text)
    if (isDamaged) problem.error = 'It is damaged partway. Only the entries before that were used.'
    // Some are empty. One that couldn't be read looks the same here.
    const [header, ...lines] = rows
    if (!header) return { rows: null, problem, isIntact: false }
    const absent = columns.filter((name) => !header.includes(name))
    if (absent.length > 0) problem.error = `It has no column ${absent.join(', ')}.`
    if (absent.includes('imgName')) return { rows: null, problem, isIntact: false }
    const table = lines.map((line) => ({
      values: columns.map((name) => line[header.indexOf(name)] ?? ''),
      isDamaged: line.length < header.length || line.slice(header.length).some((value) => value !== ''),
    }))
    problem.damaged = table.filter((row) => row.isDamaged).length
    // Without any rows, the header may be where it was cut off. And the last value may only be empty because of that.
    const mayBeCutOff = table.length === 0 || text.endsWith(',')
    return { rows: table, problem, isIntact: problem.error === null && problem.damaged === 0 && !mayBeCutOff }
  }

  const media = files.filter(({ role }) => role === 'media').map(({ path }) => path)
  const inFolder = (folder: string, name: string) => `${folder}\0${name.normalize()}`
  const mediaByPlace = Map.groupBy(media, (path) => inFolder(posix.dirname(path), posix.basename(path)))
  const csvFiles = files.filter(({ path }) => /\.csv$/i.test(path)).map(({ path }) => path)

  const entries = new Map<string, Entry[]>()
  /** Those where a file without an entry may have lost it. */
  const incompleteFolders = new Set<string>()
  /** The names of photos that the export has, but this source doesn't. */
  const goneNames = new Set<string>()
  const detailsFiles = csvFiles.filter((path) => isPhotoDetails(posix.basename(path)))
  for (const csv of detailsFiles) {
    const folder = posix.dirname(csv)
    const { rows, problem, isIntact } = await readTable(csv, COLUMNS)
    if (!isIntact) incompleteFolders.add(folder)
    for (const { values, isDamaged } of rows ?? []) {
      const [name = '', favorite, hidden, deleted, date = ''] = values
      const [path, ...more] = preferExact(mediaByPlace.get(inFolder(folder, name)) ?? [], name)
      if (path === undefined) goneNames.add(name.normalize())
      if (isDamaged) continue
      if (path === undefined) problem.missing += 1
      else if (more.length > 0) problem.ambiguous += 1
      const takenAt = parseAppleDate(date)
      if (takenAt === null && date !== '') problem.unknownDates += 1
      // It may be that of a file without one, with the name damaged.
      if (path === undefined || more.length > 0) incompleteFolders.add(folder)
      else {
        const facts = { takenAt, favorite: isYes(favorite), hidden: isYes(hidden), deleted: isYes(deleted) }
        entries.set(path, [...(entries.get(path) ?? []), { csv, facts }])
      }
    }
  }
  const described = new Map<string, FileMetadata>()
  /** Those with the name of another photo that the export has. */
  const disputed = new Set<string>()
  for (const [path, all] of entries) {
    // Those that differ are about different photos. What they agree on is true of this one, whichever it is. One without
    // a date doesn't contradict the others.
    const dates = new Set(all.map(({ facts }) => facts.takenAt).filter((date) => date !== null))
    const isAgreed = (flag: 'favorite' | 'hidden' | 'deleted') => new Set(all.map(({ facts }) => facts[flag])).size === 1
    if (dates.size > 1 || !isAgreed('favorite') || !isAgreed('hidden') || !isAgreed('deleted')) {
      disputed.add(path)
      for (const { csv } of all) problems.get(csv)!.ambiguous += 1
    }
    described.set(path, {
      takenAt: dates.size === 1 ? [...dates][0]! : null,
      favorite: all.every(({ facts }) => facts.favorite),
      hidden: all.every(({ facts }) => facts.hidden),
      deleted: all.every(({ facts }) => facts.deleted),
    })
  }

  // Albums list photos and videos wherever in the export they are. The video of a Live Photo is not one of them: it has
  // no entry, and goes by the name of its still, which has one. But a video can also be without an entry because that is
  // lost. So it is only taken for that of a Live Photo if every other file in its folder has an entry, every entry has a
  // file, and no CSV file is damaged or missing.
  const isStill = (path: string) => mediaType(path) === 'photo'
  const stills = new Set(media.filter(isStill).map(withoutExtension))
  const describedStills = new Set([...described.keys()].filter(isStill).map(withoutExtension))
  const mayBeOfLivePhoto = (path: string) => !isStill(path) && !described.has(path) && stills.has(withoutExtension(path))
  for (const path of media) {
    const isExplained = described.has(path) || (!isStill(path) && describedStills.has(withoutExtension(path)))
    if (!isExplained) incompleteFolders.add(posix.dirname(path))
  }
  const isCsvMissing = lacksNumber(detailsFiles.map((path) => posix.basename(path)))
  const isOfLivePhoto = (path: string) =>
    mayBeOfLivePhoto(path) && !isCsvMissing && !incompleteFolders.has(posix.dirname(path))

  // A folder that lost its CSV files counts: what an album lists could be in there. Folders with other names belong to
  // shared albums.
  const photoFolders = new Set(detailsFiles.map((path) => posix.basename(posix.dirname(path))))
  const listable = media.filter((path) => photoFolders.has(posix.basename(posix.dirname(path))) && !isOfLivePhoto(path))
  const mediaByName = Map.groupBy(listable, (path) => posix.basename(path).normalize())
  const albums = new Map<string, Set<string>>()
  for (const csv of csvFiles.filter(isAlbum)) {
    const { rows, problem } = await readTable(csv, ['imgName'])
    if (!rows) continue
    const title = posix.basename(csv).slice(0, -'.csv'.length).normalize()
    // Parts of an export can have the same album.
    const album = albums.get(title) ?? new Set()
    albums.set(title, album)
    for (const { values, isDamaged } of rows) {
      if (isDamaged) continue
      const [name = ''] = values
      const [path, ...more] = preferExact(mediaByName.get(name.normalize()) ?? [], name)
      if (path === undefined) problem.missing += 1
      // There is only one file, but the album can mean a photo that isn't here.
      else if (more.length > 0 || goneNames.has(name.normalize()) || disputed.has(path) || mayBeOfLivePhoto(path)) {
        problem.ambiguous += 1
      } else album.add(path)
    }
  }
  return { files: described, albums, problems }
}

/** Whether one is missing from `Photo Details.csv`, `Photo Details-1.csv` and so on. The parts of an export share them. */
function lacksNumber(fileNames: string[]): boolean {
  const numbers = new Set(
    fileNames.flatMap((name) => {
      const parts = /^Photo Details(?:-(\d+))?\.csv$/i.exec(name)
      return parts ? [Number(parts[1] ?? 0)] : []
    }),
  )
  return [...numbers].some((number) => number > 0 && !numbers.has(number - 1))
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
export function explainProblems({ error, damaged, missing, ambiguous, unknownDates }: CsvProblems): string | null {
  const sentences = [
    error,
    damaged > 0 && `${count(damaged, 'entry is damaged and was', 'entries are damaged and were')} left out.`,
    missing > 0 && `${count(missing, 'entry matches', 'entries match')} no file in this source.`,
    ambiguous > 0 && `${count(ambiguous, 'entry was', 'entries were')} left out: it is not clear which photo is meant.`,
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
