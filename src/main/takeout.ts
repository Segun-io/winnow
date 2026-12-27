import { posix } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { agreement, type ExportMetadata, type FileMetadata, type SharedMetadata } from './export-metadata'
import type { FileRole } from './media-types'
import { matchSidecars, type SidecarMatch } from './sidecar-names'

/** There is one for each photo, and Node.js reads four files at a time. More would only wait. */
const READS_AT_ONCE = 8

/** What is wrong with a JSON file, and what to tell the user about it. */
const PROBLEMS = {
  damaged: 'It is damaged, and was not used.',
  unclear: 'It was not used: its name is not enough to tell which photo is meant.',
  contradicted: 'It says something else about a photo than another JSON file does. Only what they agree on was used.',
  unknownDate: 'Its date could not be understood.',
  otherAlbum: 'It was not used: this folder has the JSON files of several albums.',
} as const

export interface TakeoutMetadata extends ExportMetadata {
  shared: Map<string, SharedMetadata>
  /** By the path of the media file. The names in it are those of files in the same folder. */
  matches: Map<string, SidecarMatch>
  /** The paths of the JSON files that describe a photo or video, and are not damaged. */
  sidecars: string[]
}

/** What a JSON file in a Takeout is about. */
type Content =
  | { type: 'photo'; title: string | null; facts: FileMetadata; hasUnknownDate: boolean }
  | { type: 'album'; title: string }
  | { type: 'damaged' | 'other' }

/**
 * Reads the JSON files of a Google Takeout. Each one is about a photo or video, or gives the title of the album that the
 * files in its folder are in. Their content tells which. No folder is taken for an album by its name: those of the years
 * and the trash have none that is the same in every language.
 *
 * @param files All files of the source.
 * @param read Returns the content of one of them.
 */
export async function readTakeoutMetadata(
  files: { path: string; role: FileRole }[],
  read: (path: string) => Promise<string>,
): Promise<TakeoutMetadata> {
  const paths = (included: (file: { path: string; role: FileRole }) => boolean) =>
    files.filter(included).map(({ path }) => path)
  const mediaByFolder = Map.groupBy(paths(({ role }) => role === 'media'), folderOf)
  // A JSON file is only about its own folder.
  const jsonFiles = paths(
    ({ path, role }) => role === 'metadata' && path.endsWith('.json') && mediaByFolder.has(folderOf(path)),
  )
  const contents = new Map<string, Content>()
  const queue = jsonFiles.values()
  const readFromQueue = async () => {
    for (const path of queue) contents.set(path, parseTakeoutJson(await read(path)))
  }
  await Promise.all(Array.from({ length: READS_AT_ONCE }, readFromQueue))

  const problems = new Map<string, string>()
  for (const [path, content] of contents) {
    if (content.type === 'damaged') problems.set(path, PROBLEMS.damaged)
    if (content.type === 'photo' && content.hasUnknownDate) problems.set(path, PROBLEMS.unknownDate)
  }
  const jsonByFolder = Map.groupBy(jsonFiles, folderOf)
  const described = new Map<string, FileMetadata>()
  const albums = new Map<string, Set<string>>()
  const shared = new Map<string, SharedMetadata>()
  const allMatches = new Map<string, SidecarMatch>()
  for (const [folder, media] of mediaByFolder) {
    // This runs on the main thread, and a large export takes most of a second.
    await nextTurn()
    const ofType = (...types: Content['type'][]) =>
      (jsonByFolder.get(folder) ?? []).filter((path) => types.includes(contents.get(path)!.type))
    // Damaged ones too, by their name. A file that has one is not without a JSON, only without what it says.
    const sidecars = ofType('photo', 'damaged').map((path) => {
      const content = contents.get(path)!
      return { name: posix.basename(path), title: content.type === 'photo' ? content.title : null }
    })
    const { matches, unclear } = matchSidecars(media.map((path) => posix.basename(path)), sidecars)
    for (const name of unclear) problems.set(posix.join(folder, name), PROBLEMS.unclear)
    for (const [name, match] of matches) {
      const path = posix.join(folder, name)
      allMatches.set(path, match)
      if (match.sharedFrom !== null) {
        shared.set(path, { from: posix.join(folder, match.sharedFrom), isEditedCopy: match.through === 'original' })
      }
      const entries = match.sidecars.flatMap((sidecar) => {
        const content = contents.get(posix.join(folder, sidecar))!
        return content.type === 'photo' ? [content.facts] : []
      })
      // What a damaged one said could have contradicted the others.
      if (entries.length < match.sidecars.length) continue
      const { facts, isDisputed } = agreement(entries)
      described.set(path, facts)
      if (isDisputed) for (const name of match.sidecars) problems.set(posix.join(folder, name), PROBLEMS.contradicted)
    }

    const albumFiles = ofType('album')
    const titles = new Set(albumFiles.map((path) => (contents.get(path) as Content & { type: 'album' }).title))
    // Nothing says which of the files are in which.
    if (titles.size > 1) for (const path of albumFiles) problems.set(path, PROBLEMS.otherAlbum)
    else for (const title of titles) albums.set(title, new Set([...(albums.get(title) ?? []), ...media]))
  }
  const sidecars = jsonFiles.filter((path) => contents.get(path)!.type === 'photo')
  return { files: described, albums, problems, shared, matches: allMatches, sidecars }
}

/** The media that `unreadable` JSON files may be about: by their names, or by nothing but being in the same folder. */
export function mediaWithUnknownSidecar(media: string[], unreadable: string[], matches: TakeoutMetadata['matches']): string[] {
  const sidecarsOf = (path: string) => matches.get(path)?.sidecars.map((name) => posix.join(folderOf(path), name))
  const matched = new Set([...matches.keys()].flatMap((path) => sidecarsOf(path)!))
  const missing = new Set(unreadable)
  const folders = new Set(unreadable.filter((path) => !matched.has(path)).map(folderOf))
  return media.filter((path) => sidecarsOf(path)?.some((sidecar) => missing.has(sidecar)) ?? folders.has(folderOf(path)))
}

function folderOf(path: string): string {
  return posix.dirname(path)
}

export function parseTakeoutJson(text: string): Content {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { type: 'damaged' }
  }
  if (!isObject(json)) return { type: 'other' }
  if ('photoTakenTime' in json) {
    const time = isObject(json.photoTakenTime) ? json.photoTakenTime.timestamp : null
    const takenAt = parseTimestamp(time)
    const origin = isObject(json.googlePhotosOrigin) ? json.googlePhotosOrigin : {}
    const facts = {
      takenAt,
      favorite: json.favorited === true,
      archived: json.archived === true,
      trashed: json.trashed === true,
      // An empty object.
      partnerShared: isObject(origin.fromPartnerSharing),
      description: cleanText(json.description) || null,
    }
    return { type: 'photo', title: cleanText(json.title) || null, facts, hasUnknownDate: takenAt === null && !isBlank(time) }
  }
  // An older form has it one level down.
  const title = cleanText((isObject(json.albumData) ? json.albumData : json).title)
  return title ? { type: 'album', title } : { type: 'other' }
}

/** Google writes `0` for a photo without a date. */
function isBlank(timestamp: unknown): boolean {
  return [undefined, null, '', '0', 0].includes(timestamp as string)
}

/** Takes seconds since 1970 in UTC, as text. Returns milliseconds, or null for anything else. */
function parseTimestamp(timestamp: unknown): number | null {
  if (isBlank(timestamp) || typeof timestamp !== 'string' || !/^-?\d+$/.test(timestamp)) return null
  const date = new Date(Number(timestamp) * 1000)
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Without what SQLite can't store as it is. */
function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.toWellFormed().replaceAll('\0', '').normalize().trim() : ''
}
