import type Database from 'better-sqlite3'
import { isRaw, mediaType, withoutExtension } from './media-types'

/** How many different contents there are in all sources. */
export function countItems(db: Database.Database): number {
  return db.prepare('SELECT count(DISTINCT item_id) FROM current_files').pluck().get() as number
}

/** Dates at least this far apart are different. Those of iCloud exports have no seconds. */
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** Where a file is. Paths are relative to the source, with forward slashes. */
interface FilePlace {
  sourceId: number
  path: string
}

/**
 * Every change to rows of `files`, other than to their size and the like, has to be made by the callback of this. In the
 * same transaction, it brings in line what follows from them: the date and group of items, which files share the metadata
 * of another one, and which videos are of a still.
 *
 * @param files All that `change` adds, changes or deletes.
 */
export function changeFiles(db: Database.Database, sourceId: number, files: { path: string }[], change: () => void): void {
  const selectBefore = db.prepare(`
    SELECT item_id AS itemId, metadata_from AS metadataFrom FROM files WHERE source_id = ? AND path = ?`)
  db.transaction(() => {
    // What a file is no longer linked to can't be found from it afterwards.
    const items = new Set<number>()
    const places = new Set<string>()
    for (const { path } of files) {
      places.add(path)
      const before = selectBefore.get(sourceId, path) as Pick<MediaFile, 'itemId' | 'metadataFrom'> | undefined
      if (!before) continue
      if (before.itemId !== null) items.add(before.itemId)
      if (before.metadataFrom !== null) places.add(before.metadataFrom)
    }
    change()
    refreshItems(db, items, [...places].map((path) => ({ sourceId, path })))
  })()
}

/**
 * Deletes rows of `files`, and brings the items they had in line with that. Too many at once would block the app.
 *
 * Items are never deleted, even without any file left. That their files are gone is only ever a guess: another drive may
 * have taken the place of the source's. What was decided about a content stays true, and is there when it turns up again.
 */
export function deleteFiles(db: Database.Database, sourceId: number, files: { id: number; path: string }[]): void {
  const deleteFile = db.prepare('DELETE FROM files WHERE id = ?')
  changeFiles(db, sourceId, files, () => {
    for (const { id } of files) deleteFile.run(id)
  })
}

/**
 * To be called when a source is removed or its folder is picked. At once, none of its files counts any more: the new
 * `folder_version` takes them out of `current_files`. What they led to, such as groups, is only worked out again as their
 * rows are deleted or detached. That is done in batches, as it can be about all items. Until `settleFolder` is called
 * after that, or the source is deleted, the database hides whatever could turn out to be excluded (see `file_claims`).
 */
export function leaveFolder(db: Database.Database, sourceId: number): void {
  db.prepare('UPDATE sources SET scanned_at = NULL, folder_version = folder_version + 1 WHERE id = ?').run(sourceId)
}

/** To be called once no file of a folder before has an item. */
export function settleFolder(db: Database.Database, sourceId: number): void {
  db.prepare('UPDATE sources SET settled_version = folder_version WHERE id = ? AND settled_version <> folder_version').run(sourceId)
}

/**
 * For an UPDATE of `files` that takes the item from a file because its content may be another now. What the metadata said
 * stays, with the content that it was about. See `saveExportMetadata`.
 */
export const KEEP_METADATA = `
  metadata_of = iif(has_metadata, coalesce(metadata_of, (SELECT hash FROM items WHERE items.id = item_id), ''), NULL)`

/** Like `deleteFiles`, but keeps the rows, without their items. */
export function detachFiles(db: Database.Database, sourceId: number, files: { id: number; path: string }[]): void {
  const detachFile = db.prepare(`UPDATE files SET ${KEEP_METADATA}, item_id = NULL WHERE id = ?`)
  changeFiles(db, sourceId, files, () => {
    for (const { id } of files) detachFile.run(id)
  })
}

interface MediaFile extends FilePlace {
  /** Null if it hasn't been read, or can't be. */
  itemId: number | null
  /** By an entry of its own in its export. Null if there is none, or it doesn't say. */
  date: number | null
  /** The same, if that is an iCloud export. */
  appleDate: number | null
  /** The path of the file in the same source that this one shares its metadata with. */
  metadataFrom: string | null
  isEditedCopy: 0 | 1
}

/**
 * Write the parameters that go with it as `+?`. With a plain one in a join, SQLite may prepare the statement again for
 * each value, in case another plan suits that better. That takes about 20 times as long as running it. The `+` changes
 * nothing else: the indexes are used all the same.
 */
const SELECT_MEDIA = `
  SELECT source_id AS sourceId, path, item_id AS itemId, metadata_from AS metadataFrom, edited_copy AS isEditedCopy,
    iif(metadata_from IS NULL, taken_at, NULL) AS date,
    CASE (SELECT kind FROM sources WHERE sources.id = source_id) WHEN 'icloud' THEN taken_at END AS appleDate
  FROM current_files WHERE role = 'media'`

/** A content, by the id of its item. Or a file whose content isn't known, by where it is. */
type Thing = number | string

/** Names that say that two things belong together. */
interface Link {
  /** The still or the original first. */
  things: [Thing, Thing]
  type: 'live' | 'edited' | 'shared'
}

interface Linked {
  /** The files that each has, in all sources. */
  filesOf: Map<Thing, MediaFile[]>
  links: Link[]
  /** The halves of what the names say are Live Photos, by where they are. */
  livePhotos: { still: MediaFile; video: MediaFile }[]
  /** The files that share the metadata of another one. */
  sharing: MediaFile[]
  fileAt: (place: FilePlace) => MediaFile | undefined
}

/**
 * Works out again the date and group of items, which files share the metadata of another one, and which videos are of a
 * still, wherever the given items and places can make a difference.
 *
 * Files are linked by their names alone: the still and the video of a Live Photo or Motion Photo, an edited copy and its
 * original, and any other file that shares the JSON of one. Names can be wrong. So this is what holds, whatever was
 * scanned, in whatever order, and whatever was added or removed since:
 *
 *   A decision, date or flag gets from one file to another only along links that nothing in any source disproves, neither
 *   the two files of a link, nor any others that the links connect them with.
 *
 * What disproves that two things belong together is said in `isToldApart`. If that is so for two that are connected by
 * way of others, there is no telling which link is wrong. Then none of the links between all those connected counts.
 * That can take apart what does belong together, which the user only has to decide twice. The other mistake loses photos.
 */
function refreshItems(db: Database.Database, items: Iterable<number>, places: FilePlace[]): void {
  const linked = findLinked(db, items, places)
  const { filesOf, links } = linked
  const areToldApart = ([a, b]: [Thing, Thing]) => isToldApart(filesOf.get(a)!, filesOf.get(b)!)

  const possible = links.filter(({ things }) => !areToldApart(things))
  const connected = connect(possible)
  // Only those with a date can be told apart.
  const dated = Map.groupBy([...connected.keys()].filter((thing) => datesOf(filesOf.get(thing)!).length > 0), (thing) => connected.get(thing)!)
  const disproved = new Set<Thing>()
  for (const [connection, things] of dated) {
    if (things.some((a, index) => things.slice(index + 1).some((b) => areToldApart([a, b])))) disproved.add(connection)
  }
  const holding = possible.filter(({ things: [thing] }) => !disproved.has(connected.get(thing)!))
  const keyOf = (from: MediaFile, to: MediaFile) => JSON.stringify([thingOf(from), thingOf(to)])
  const held = new Set(holding.map(({ things }) => JSON.stringify(things)))
  const isHeld: IsHeld = (from, to) => held.has(keyOf(from, to))

  setSharing(db, linked, isHeld)
  setStills(db, linked, isHeld)
  setGroups(db, filesOf, holding)
  setDates(db, filesOf, holding)
}

/** For a project from before all of that was worked out. */
export function refreshAllItems(db: Database.Database): void {
  refreshItems(
    db,
    db.prepare('SELECT DISTINCT item_id FROM files WHERE item_id IS NOT NULL').pluck().all() as number[],
    db.prepare("SELECT source_id AS sourceId, path FROM current_files WHERE role = 'media'").all() as FilePlace[],
  )
}

/** Everything that the names of files link to the given items and places, directly or not, and all of those links. */
function findLinked(db: Database.Database, items: Iterable<number>, places: FilePlace[]): Linked {
  const selectFiles = db.prepare(`${SELECT_MEDIA} AND item_id = +?`)
  const selectFile = db.prepare(`${SELECT_MEDIA} AND source_id = +? AND path = +?`)
  const selectSharing = db.prepare(`${SELECT_MEDIA} AND source_id = +? AND metadata_from = +?`)
  // In the order of the index, `.` comes right before `/`.
  const selectNamesakes = db.prepare(`
    ${SELECT_MEDIA} AND source_id = +? AND path >= +? || '.' AND path < +? || '/' ORDER BY path`)
  const selectGroup = db
    .prepare('SELECT id FROM items WHERE group_id = (SELECT group_id FROM items WHERE id = ?)')
    .pluck()
  // Looking them up is most of the work, and most are needed more than once.
  const fileAt = memoize(keyOfPlace, ({ sourceId, path }) => selectFile.get(sourceId, path) as MediaFile | undefined)
  /** Those in its folder with its name but for the extension, itself included. */
  const namesakes = memoize(nameOf, ({ sourceId, path }: FilePlace) => {
    const name = withoutExtension(path)
    const files = selectNamesakes.all(sourceId, name, name) as MediaFile[]
    return files.filter((file) => withoutExtension(file.path) === name)
  })
  const originalOf = ({ sourceId, metadataFrom }: MediaFile) =>
    metadataFrom === null ? undefined : fileAt({ sourceId, path: metadataFrom })

  // These grow as they are gone through.
  const filesOf = new Map<Thing, MediaFile[]>()
  const addItem = (id: number) => {
    if (!filesOf.has(id)) filesOf.set(id, selectFiles.all(id) as MediaFile[])
  }
  const add = (file: MediaFile) => {
    if (file.itemId === null) filesOf.set(thingOf(file), [file])
    else addItem(file.itemId)
  }
  const addNear = memoize(keyOfPlace, (place: FilePlace) => {
    namesakes(place).forEach(add)
    for (const file of selectSharing.all(place.sourceId, place.path) as MediaFile[]) add(file)
  })
  for (const id of items) addItem(id)
  places.forEach(addNear)
  for (const [thing, files] of filesOf) {
    for (const file of files) {
      addNear(file)
      const original = originalOf(file)
      if (original) add(original)
    }
    // While a source is taken out of the project in batches, a group can have some that nothing links any more.
    if (typeof thing === 'number') (selectGroup.all(thing) as number[]).forEach(addItem)
  }

  const links: Link[] = []
  const livePhotos: Linked['livePhotos'] = []
  const files = [...filesOf.values()].flat()
  for (const group of new Set(files.map(namesakes))) {
    // Which still it is depends on the names only. If that one is disproved, the video isn't tried with the others.
    const still = mainStill(group)
    if (!still) continue
    for (const video of group.filter(({ path }) => mediaType(path) === 'video')) {
      links.push({ things: [thingOf(still), thingOf(video)], type: 'live' })
      livePhotos.push({ still, video })
    }
  }
  const sharing = files.filter(({ metadataFrom }) => metadataFrom !== null)
  for (const file of sharing) {
    const original = originalOf(file)
    if (original) links.push({ things: [thingOf(original), thingOf(file)], type: file.isEditedCopy ? 'edited' : 'shared' })
  }
  return { filesOf, links, livePhotos, sharing, fileAt }
}

/**
 * Whether what exports say shows that two things don't belong together: that they were taken at different times. Only the
 * entries of their own count, of all copies of the two, wherever those are. Without a known date they say nothing. Nor
 * do the dates in the files themselves: cameras have a wrong clock, and edited copies another date.
 */
function isToldApart(a: MediaFile[], b: MediaFile[]): boolean {
  const areDatesApart = areApart(datesOf(a), datesOf(b))
  const [stills, videos] = isVideo(a) ? [b, a] : [a, b]
  if (isVideo(stills) || !isVideo(videos)) return areDatesApart

  // An iCloud export lists only the still of a Live Photo. But iPhones number their photos from 1 again after 9999, so
  // it can have a video with the name of a still from years before. That has an entry, with another date.
  const [appleStills, appleVideos] = [stills, videos].map((files) => files.flatMap(({ appleDate }) => appleDate ?? [])) as [number[], number[]]
  if (areApart(appleStills.length > 0 ? appleStills : datesOf(stills), appleVideos)) return true
  const stillsByName = Map.groupBy(stills.filter(({ date }) => date !== null), nameOf)
  const sideBySide = videos
    .filter(({ date }) => date !== null)
    .flatMap((video) => (stillsByName.get(nameOf(video)) ?? []).map((still) => ({ still, video })))
  if (sideBySide.some(({ still, video }) => video.appleDate !== null && video.appleDate !== still.appleDate)) return true
  // In a Google Takeout, both can have a JSON. Next to each other they are of one photo even if the dates differ a bit, as
  // by the hours of a time zone. Not by years: an album has files from any time.
  return areDatesApart && !sideBySide.some(({ still, video }) => Math.abs(still.date! - video.date!) <= DAY)
}

function isVideo(files: MediaFile[]): boolean {
  return files[0] !== undefined && mediaType(files[0].path) === 'video'
}

/** What the entries of its own say about a thing, in all sources. */
function datesOf(files: MediaFile[]): number[] {
  return files.flatMap(({ date }) => date ?? [])
}

/** Whether both have dates, and none in common. */
function areApart(some: number[], others: number[]): boolean {
  return some.length > 0 && others.length > 0 && !some.some((a) => others.some((b) => Math.abs(a - b) < MINUTE))
}

/** Gives all things that the links connect with each other the same value, which is one of them. */
function connect(links: Link[]): Map<Thing, Thing> {
  const next = new Map<Thing, Set<Thing>>()
  for (const { things: [a, b] } of links) {
    next.set(a, (next.get(a) ?? new Set()).add(b))
    next.set(b, (next.get(b) ?? new Set()).add(a))
  }
  const connected = new Map<Thing, Thing>()
  for (const first of next.keys()) {
    if (connected.has(first)) continue
    const found = new Set([first])
    // It grows as it is gone through.
    for (const thing of found) {
      connected.set(thing, first)
      for (const other of next.get(thing)!) found.add(other)
    }
  }
  return connected
}

/** Whether the link from the still or original in the first file to what is in the other one holds. */
type IsHeld = (from: MediaFile, to: MediaFile) => boolean

/**
 * What is shared can come from file to file, so every link on the way has to hold. And no file on the way may have dates
 * of its own without that of the JSON: the photo that has it can be there again, with another date.
 */
function setSharing(db: Database.Database, { filesOf, sharing, fileAt }: Linked, isHeld: IsHeld): void {
  const setDisproved = db.prepare(`
    UPDATE files SET metadata_disproved = @disproved
    WHERE source_id = @sourceId AND path = @path AND metadata_disproved <> @disproved`)
  const isShared = (file: MediaFile): boolean => {
    const through = new Set<string>()
    const dates: number[][] = []
    let last = file
    while (last.metadataFrom !== null) {
      // While a scan saves what it read, some files can still have what the scan before said, and go round in circles.
      if (through.has(last.path)) return false
      through.add(last.path)
      dates.push(datesOf(filesOf.get(thingOf(last))!))
      const from = fileAt({ sourceId: file.sourceId, path: last.metadataFrom })
      if (!from || !isHeld(from, last)) return false
      last = from
    }
    return !dates.some((own) => areApart(own, datesOf([last])))
  }
  for (const file of sharing) {
    setDisproved.run({ sourceId: file.sourceId, path: file.path, disproved: Number(!isShared(file)) })
  }
}

/** Also for a still that hasn't been read, or can't be. Its video must not pass for one of its own until it is. */
function setStills(db: Database.Database, { filesOf, livePhotos }: Linked, isHeld: IsHeld): void {
  const setStill = db.prepare(`
    UPDATE files SET still_path = @still, still_disproved = @disproved
    WHERE source_id = @sourceId AND path = @path AND (still_path IS NOT @still OR still_disproved <> @disproved)`)
  const stills = new Map(livePhotos.map(({ still, video }) => [keyOfPlace(video), still]))
  for (const file of [...filesOf.values()].flat()) {
    if (mediaType(file.path) !== 'video') continue
    const still = stills.get(keyOfPlace(file))
    const disproved = Number(still !== undefined && !isHeld(still, file))
    setStill.run({ sourceId: file.sourceId, path: file.path, still: still?.path ?? null, disproved })
  }
}

function setGroups(db: Database.Database, filesOf: Map<Thing, MediaFile[]>, holding: Link[]): void {
  const selectItem = db.prepare('SELECT id, type, hash, group_id AS groupId FROM items WHERE id = ?')
  const setGroup = db.prepare('UPDATE items SET group_id = ? WHERE id = ?')
  const items = [...filesOf.keys()]
    .filter((thing) => typeof thing === 'number')
    .map((id) => selectItem.get(id) as { id: number; type: string; hash: string; groupId: number | null })
  // Two photos that share a JSON because of how Google numbers names are still two photos.
  const together = connect(holding.filter(({ things, type }) => type !== 'shared' && things.every((thing) => typeof thing === 'number')))
  const isCopy = ({ id }: { id: number }) => filesOf.get(id)!.some(({ isEditedCopy }) => isEditedCopy)
  for (const [connection, members] of Map.groupBy(items, ({ id }) => together.get(id))) {
    // The main item is an original still if there is one. Ids depend on which source was scanned first, hashes don't.
    const [main] = members.toSorted(
      (a, b) =>
        Number(a.type === 'video') - Number(b.type === 'video') || Number(isCopy(a)) - Number(isCopy(b)) || (a.hash < b.hash ? -1 : 1),
    )
    const groupId = connection === undefined || members.length === 1 ? null : main!.id
    for (const item of members) if (item.groupId !== groupId) setGroup.run(groupId, item.id)
  }
}

function setDates(db: Database.Database, filesOf: Map<Thing, MediaFile[]>, holding: Link[]): void {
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
  const stillsOf = Map.groupBy(holding.filter(({ type }) => type === 'live'), ({ things: [, video] }) => video)
  for (const id of filesOf.keys()) {
    if (typeof id !== 'number') continue
    const stills = (stillsOf.get(id) ?? []).map(({ things: [still] }) => still).filter((still) => typeof still === 'number')
    const { known, best } = selectDate.get(JSON.stringify(stills), id) as { known: number; best: number }
    if (best !== known) setDate.run(best, id)
  }
}

function thingOf(file: MediaFile): Thing {
  return file.itemId ?? keyOfPlace(file)
}

function keyOfPlace({ sourceId, path }: FilePlace): string {
  return `${sourceId}/${path}`
}

/** The same for all files that could be halves of one Live Photo, going by where they are. */
function nameOf({ sourceId, path }: FilePlace): string {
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
