import type Database from 'better-sqlite3'
import { isRaw, mediaType, withoutExtension } from './media-types'

/** How many different contents there are in all sources but the given ones. */
export function countItems(db: Database.Database, ignoredSources: Iterable<number>): number {
  const count = db.prepare(`
    SELECT count(DISTINCT item_id) FROM current_files WHERE source_id NOT IN (SELECT value FROM json_each(?))`)
  return count.pluck().get(JSON.stringify([...ignoredSources])) as number
}

/** Dates at least this far apart are different. Those of iCloud exports have no seconds. */
const MINUTE = 60_000

/**
 * Works out again what items get from their files, their date and group, after they gained, lost or changed some. And
 * which files don't share the metadata of another one after all.
 */
export function refreshItems(db: Database.Database, ids: Iterable<number>): void {
  const stillsOf = regroup(db, new Set(ids))
  // The export knows best: dates in files can be missing or wrong, and be corrected in the app that it comes from.
  // Google's comes first, because Apple's have no seconds.
  // A video can have been paired with several stills. The main item of its group may be one that no export knows.
  // The file's time is the last resort. A copy can only be newer, so the oldest is the closest.
  const inExports = (itemIds: string) => `(
    SELECT taken_at FROM current_files JOIN sources ON sources.id = source_id
    WHERE item_id IN (${itemIds}) AND taken_at IS NOT NULL ORDER BY kind <> 'google-takeout', taken_at LIMIT 1)`
  const selectDate = db.prepare(`
    SELECT captured_at AS known, coalesce(
      ${inExports('items.id')},
      ${inExports('SELECT value FROM json_each(?)')},
      exif_captured_at,
      container_captured_at,
      (SELECT min(modified_at) FROM current_files WHERE item_id = items.id),
      captured_at
    ) AS best FROM items WHERE id = ?`)
  const setDate = db.prepare('UPDATE items SET captured_at = ? WHERE id = ?')
  for (const [id, stills] of stillsOf) {
    const { known, best } = selectDate.get(JSON.stringify([...stills]), id) as { known: number; best: number }
    if (best !== known) setDate.run(best, id)
  }
}

/**
 * Deletes rows of `files`, and brings the items they had in line with that. Too many at once would block the app.
 *
 * Items are never deleted, even without any file left. That their files are gone is only ever a guess: another drive may
 * have taken the place of the source's. What was decided about a content stays true, and is there when it turns up again.
 */
export function deleteFiles(db: Database.Database, files: FileOfItem[]): void {
  changeFiles(db, 'DELETE FROM files WHERE id = ?', files)
}

/** Like `deleteFiles`, but keeps the rows, without their items. */
export function detachFiles(db: Database.Database, files: FileOfItem[]): void {
  changeFiles(db, 'UPDATE files SET item_id = NULL WHERE id = ?', files)
}

interface FileOfItem {
  id: number
  itemId: number | null
}

function changeFiles(db: Database.Database, change: string, files: FileOfItem[]): void {
  const changeFile = db.prepare(change)
  db.transaction(() => {
    for (const { id } of files) changeFile.run(id)
    refreshItems(db, files.map(({ itemId }) => itemId).filter((id) => id !== null))
  })()
}

interface MediaFile {
  sourceId: number
  path: string
  itemId: number
  /** By an entry of its own in its export. Null if there is none, or it doesn't say. */
  date: number | null
  /** The same, if that is an iCloud export. */
  appleDate: number | null
  /** The path of the file in the same source that this one shares its metadata with, if nothing disproves that. */
  metadataFrom: string | null
  isEditedCopy: 0 | 1
}

/** It may not have been read yet. */
type SharingFile = Omit<MediaFile, 'itemId'> & { itemId: number | null }

const MEDIA_FILE = `source_id AS sourceId, path, item_id AS itemId, metadata_from AS metadataFrom,
  edited_copy AS isEditedCopy, iif(metadata_from IS NULL, taken_at, NULL) AS date,
  CASE (SELECT kind FROM sources WHERE sources.id = source_id) WHEN 'icloud' THEN taken_at END AS appleDate`

/**
 * Groups the still and the video of Live Photos and Motion Photos: files in one folder with the same name but for the
 * extension. And edited copies with their originals. Items can be in several folders, so a group can come from more than
 * one such pair. Returns the given items and all that are or were in a group with them, each with the stills it was
 * paired with, if it is a video.
 *
 * What a file shares with another one holds only while nothing shows that the two are of different things. That can
 * change with any source that has a copy of either.
 */
function regroup(db: Database.Database, changed: Set<number>): Map<number, Set<number>> {
  const selectFiles = db.prepare(`SELECT ${MEDIA_FILE} FROM current_files WHERE item_id = ?`)
  // In the order of the index, `.` comes right before `/`.
  const selectNamesakes = db.prepare(`
    SELECT ${MEDIA_FILE} FROM current_files
    WHERE source_id = ? AND path >= ? || '.' AND path < ? || '/' AND item_id IS NOT NULL ORDER BY path`)
  const selectFile = db.prepare(`SELECT ${MEDIA_FILE} FROM current_files WHERE source_id = ? AND path = ?`)
  const selectSharing = db.prepare(`SELECT ${MEDIA_FILE} FROM current_files WHERE source_id = ? AND metadata_from = ?`)
  const setDisproved = db.prepare(`
    UPDATE files SET metadata_disproved = @disproved
    WHERE source_id = @sourceId AND path = @path AND metadata_disproved <> @disproved`)
  const selectGroup = db
    .prepare('SELECT id FROM items WHERE group_id = (SELECT group_id FROM items WHERE id = ?)')
    .pluck()
  const ungroup = db.prepare('UPDATE items SET group_id = NULL WHERE id = ? AND group_id IS NOT NULL')

  // The files stay as they are here, and most are needed more than once. Looking them up is most of the work.
  const filesOf = memoize(
    (id: number) => id,
    (id) => selectFiles.all(id) as MediaFile[],
  )
  const namesakes = memoize(
    nameOf,
    ({ sourceId, path }) => {
      const name = withoutExtension(path)
      const files = selectNamesakes.all(sourceId, name, name) as MediaFile[]
      return files.filter((file) => withoutExtension(file.path) === name)
    },
  )

  /** What the entries of its own say about an item, in all sources. */
  const datesOf = (id: number) => filesOf(id).flatMap(({ date }) => date ?? [])

  /**
   * iPhones number their photos from 1 again after 9999, so an iCloud export can have a video with the name of a Live
   * Photo from years later. Unlike the video half of a Live Photo, it has an entry of its own, with another date. That
   * holds for copies of the two as well, wherever they are and whether or not anything is said about those. A file
   * without a known date says nothing either way, even if it has an entry. Nor do the dates of a Google Takeout alone:
   * both halves can have a JSON there, and it has a folder for each year.
   */
  const areUnrelated = memoize(
    (pair: { still: number; video: number }) => `${pair.still}/${pair.video}`,
    ({ still, video }) => {
      const [stills, videos] = [still, video].map((id) => filesOf(id).filter(({ appleDate }) => appleDate !== null)) as [MediaFile[], MediaFile[]]
      // Then the entry of the video is only to be compared with what a Takeout says about the still.
      if (stills.length === 0) return areApart(datesOf(still), videos.map(({ appleDate }) => appleDate!))
      if (videos.length === 0) return false
      const datesOfStills = new Set(stills.map(({ appleDate }) => appleDate))
      const stillsByName = Map.groupBy(stills, nameOf)
      return (
        videos.every(({ appleDate }) => !datesOfStills.has(appleDate)) ||
        videos.some((file) => stillsByName.get(nameOf(file))?.some(({ appleDate }) => appleDate !== file.appleDate))
      )
    },
  )

  /** The file that this one shares its metadata with. */
  const sharedFrom = ({ sourceId, metadataFrom }: SharingFile) =>
    metadataFrom === null ? undefined : (selectFile.get(sourceId, metadataFrom) as SharingFile | undefined)
  /** Whether an entry of its own, in any source, shows that this file has nothing to do with that one. */
  const isDisproved = (file: SharingFile, from: SharingFile): boolean => {
    if (file.itemId === null || from.itemId === null) return false
    const isVideoOfStill = mediaType(file.path) === 'video' && mediaType(from.path) === 'photo'
    return (
      areApart(datesOf(file.itemId), datesOf(from.itemId)) ||
      (isVideoOfStill && areUnrelated({ still: from.itemId, video: file.itemId }))
    )
  }
  /** It can be shared from file to file. */
  const isAnyDisproved = (file: SharingFile): boolean => {
    const from = sharedFrom(file)
    return from !== undefined && (isDisproved(file, from) || isAnyDisproved(from))
  }

  // Take apart every group that the change can matter to, and pair their files again.
  const nearby = new Set(changed)
  // It grows as it is gone through.
  const sharing = new Map<string, SharingFile>()
  const addSharing = (file: SharingFile) => sharing.set(`${file.sourceId}/${file.path}`, file)
  for (const file of [...changed].flatMap(filesOf)) {
    for (const { itemId } of namesakes(file)) nearby.add(itemId)
    const from = sharedFrom(file)
    if (from && from.itemId !== null) nearby.add(from.itemId)
    addSharing(file)
  }
  for (const file of sharing.values()) {
    if (file.itemId !== null) nearby.add(file.itemId)
    if (file.metadataFrom !== null) {
      const { sourceId, path } = file
      setDisproved.run({ sourceId, path, disproved: Number(isAnyDisproved(file)) })
    }
    for (const next of selectSharing.all(file.sourceId, file.path) as SharingFile[]) addSharing(next)
  }
  const affected = new Set(nearby)
  for (const id of nearby) for (const member of selectGroup.all(id) as number[]) affected.add(member)
  for (const id of affected) ungroup.run(id)
  const stillsOf = new Map([...affected].map((id) => [id, new Set<number>()]))
  const join = joiner(db)
  const sameName = new Set([...affected].flatMap((id) => filesOf(id).map(namesakes)))
  for (const files of sameName) {
    for (const video of files) {
      if (mediaType(video.path) !== 'video') continue
      const still = mainStill(files.filter((file) => !areUnrelated({ still: file.itemId, video: video.itemId })))
      if (!still) continue
      join(still.itemId, video.itemId)
      stillsOf.get(video.itemId)?.add(still.itemId)
    }
  }
  for (const copy of [...affected].flatMap(filesOf)) {
    const original = copy.isEditedCopy ? sharedFrom(copy) : undefined
    if (original && original.itemId !== null && !isDisproved(copy, original)) join(original.itemId, copy.itemId)
  }
  return stillsOf
}

/** Whether both have dates, and none in common. */
function areApart(some: number[], others: number[]): boolean {
  return some.length > 0 && others.length > 0 && !some.some((a) => others.some((b) => Math.abs(a - b) < MINUTE))
}

/** The same for all files that could be halves of one Live Photo, going by where they are. */
function nameOf({ sourceId, path }: MediaFile): string {
  return `${sourceId}/${withoutExtension(path)}`
}

/** Calls `get` once for each key. */
function memoize<Input, Output>(key: (input: Input) => unknown, get: (input: Input) => Output): (input: Input) => Output {
  const known = new Map<unknown, Output>()
  return (input) => {
    const id = key(input)
    if (!known.has(id)) known.set(id, get(input))
    return known.get(id)!
  }
}

/** With several stills of one name, only one goes with the video. The others may be of something else. None if two could. */
export function mainStill<File extends { path: string }>(files: File[]): File | undefined {
  const rank = ({ path }: File) => (/\.hei[cf]$/i.test(path) ? 0 : /\.jpe?g$/i.test(path) ? 1 : isRaw(path) ? 3 : 2)
  const [first, second] = files.filter(({ path }) => mediaType(path) === 'photo').sort((a, b) => rank(a) - rank(b))
  return first && second && rank(first) === rank(second) ? undefined : first
}

/** Returns a function that puts two items, and those already grouped with either, in one group. */
function joiner(db: Database.Database): (a: number, b: number) => void {
  const selectMains = db
    .prepare(`
      SELECT id FROM items WHERE id IN (SELECT coalesce(group_id, id) FROM items WHERE id IN (?, ?))
      ORDER BY type = 'video',
        EXISTS (SELECT 1 FROM current_files WHERE item_id = items.id AND edited_copy),
        hash -- Ids depend on which source was scanned first.`)
    .pluck()
  const setGroup = db.prepare('UPDATE items SET group_id = ? WHERE id IN (?, ?) OR group_id IN (?, ?)')
  return (a, b) => {
    const [main, other] = selectMains.all(a, b) as number[]
    // The same item twice, or two of the same group.
    if (main === undefined || other === undefined) return
    setGroup.run(main, main, other, main, other)
  }
}
