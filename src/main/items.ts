import { posix } from 'node:path'
import type Database from 'better-sqlite3'
import { isRaw, mediaType } from './media-types'

/** How many different contents there are in all sources. */
export function countItems(db: Database.Database): number {
  return db.prepare('SELECT count(DISTINCT item_id) FROM files').pluck().get() as number
}

/** Works out again what items get from their files, their date and group, after they gained or lost some. */
export function refreshItems(db: Database.Database, ids: Iterable<number>): void {
  const changed = new Set(ids)
  // The file's time is the last resort. A copy can only be newer, so the oldest is the closest.
  const setDate = db.prepare(`
    UPDATE items SET captured_at = coalesce(
      exif_captured_at,
      (SELECT min(modified_at) FROM files WHERE item_id = items.id),
      captured_at
    ) WHERE id = ?`)
  for (const id of changed) setDate.run(id)
  regroup(db, changed)
}

/** Runs `deleteFiles`, which deletes all files of the source, and brings the items they had in line with that. */
export function forgetFiles(db: Database.Database, sourceId: number, deleteFiles: () => void): void {
  db.transaction(() => {
    const shared = db
      .prepare(`
        SELECT DISTINCT item_id FROM files WHERE source_id = ?
        INTERSECT SELECT item_id FROM files WHERE source_id <> ?`)
      .pluck()
      .all(sourceId, sourceId) as (number | null)[]
    deleteFiles()
    refreshItems(db, shared.filter((id) => id !== null))
    deleteUnusedItems(db)
  })()
}

/**
 * Deletes items without files, but only once every source was scanned to the end: until then, the file may still turn
 * up under another name, and what was decided about the item should survive that. For the same reason it keeps them
 * while there are files that couldn't be read, because one of those may be the item's. Empty files can't be.
 */
export function deleteUnusedItems(db: Database.Database): void {
  db.exec(`
    DELETE FROM items WHERE id NOT IN (SELECT item_id FROM files WHERE item_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM sources WHERE scanned_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM files WHERE error IS NOT NULL AND size > 0)`)
}

interface MediaFile {
  sourceId: number
  path: string
  itemId: number
}

/**
 * Groups the still and the video of Live Photos and Motion Photos: files in one folder with the same name but for the
 * extension. Items can be in several folders, so a group can come from more than one such pair.
 */
function regroup(db: Database.Database, changed: Set<number>): void {
  const selectFiles = db.prepare('SELECT source_id AS sourceId, path, item_id AS itemId FROM files WHERE item_id = ?')
  // In the order of the index, `.` comes right before `/`.
  const selectNamesakes = db.prepare(`
    SELECT source_id AS sourceId, path, item_id AS itemId FROM files
    WHERE source_id = ? AND path >= ? || '.' AND path < ? || '/' AND item_id IS NOT NULL ORDER BY path`)
  const selectGroup = db
    .prepare('SELECT id FROM items WHERE group_id = (SELECT group_id FROM items WHERE id = ?)')
    .pluck()
  const ungroup = db.prepare('UPDATE items SET group_id = NULL WHERE id = ? AND group_id IS NOT NULL')

  const filesOf = (id: number) => selectFiles.all(id) as MediaFile[]
  const namesakes = ({ sourceId, path }: MediaFile) => {
    const name = withoutExtension(path)
    const files = selectNamesakes.all(sourceId, name, name) as MediaFile[]
    return files.filter((file) => withoutExtension(file.path) === name)
  }

  // Take apart every group that the change can matter to, and pair their files again.
  const nearby = new Set(changed)
  for (const id of changed) for (const file of filesOf(id)) for (const { itemId } of namesakes(file)) nearby.add(itemId)
  const affected = new Set(nearby)
  for (const id of nearby) for (const member of selectGroup.all(id) as number[]) affected.add(member)
  for (const id of affected) ungroup.run(id)
  for (const id of affected) {
    for (const file of filesOf(id)) {
      const files = namesakes(file)
      const still = mainStill(files)
      if (!still) continue
      for (const video of files) if (mediaType(video.path) === 'video') join(db, still.itemId, video.itemId)
    }
  }
}

/** With several stills of one name, only one goes with the video. The others may be of something else. */
function mainStill(files: MediaFile[]): MediaFile | undefined {
  const rank = ({ path }: MediaFile) => (/\.hei[cf]$/i.test(path) ? 0 : /\.jpe?g$/i.test(path) ? 1 : isRaw(path) ? 3 : 2)
  return files.filter(({ path }) => mediaType(path) === 'photo').sort((a, b) => rank(a) - rank(b))[0]
}

/** Puts two items, and those already grouped with either, in one group. */
function join(db: Database.Database, a: number, b: number): void {
  const mains = db
    .prepare(`
      SELECT id FROM items WHERE id IN (SELECT coalesce(group_id, id) FROM items WHERE id IN (?, ?))
      ORDER BY type = 'video', id`)
    .pluck()
    .all(a, b) as number[]
  const [main, other] = mains
  // The same item twice, or two of the same group.
  if (main === undefined || other === undefined) return
  db.prepare('UPDATE items SET group_id = ? WHERE id IN (?, ?) OR group_id IN (?, ?)').run(main, main, other, main, other)
}

function withoutExtension(path: string): string {
  return path.slice(0, path.length - posix.extname(path).length)
}
