import type Database from 'better-sqlite3'
import { ROWS_AT_ONCE } from './database'
import { refreshItems } from './items'
import type { FileRole } from './media-types'

/** What an export's metadata files say about one of its media files. */
export interface FileMetadata {
  /** In milliseconds since 1970. */
  takenAt: number | null
  favorite: boolean
  hidden: boolean
  deleted: boolean
}

/** Paths are relative to the source, with forward slashes. */
export interface ExportMetadata {
  /** By path. Only those that have an entry of their own. */
  files: Map<string, FileMetadata>
  /** The paths of the media in each album, by its title. */
  albums: Map<string, Set<string>>
  /** What is wrong with a metadata file, by its path. */
  problems: Map<string, string>
}

interface FileRow {
  id: number
  path: string
  role: FileRole
  itemId: number | null
  error: string | null
  /** Two JSON arrays, to compare with what they should be. */
  metadata: string
  albums: string
}

/**
 * Makes the database say what the metadata does, for all files of a source, whatever it said before. Writes only the
 * differences, in batches, and calls `letOthersRun` between them. If that rejects, a later call puts right the rest.
 */
export async function saveExportMetadata(
  db: Database.Database,
  sourceId: number,
  { files, albums, problems }: ExportMetadata,
  letOthersRun: () => Promise<void>,
): Promise<void> {
  const addAlbum = db.prepare('INSERT INTO albums (source_id, title) VALUES (?, ?) ON CONFLICT DO NOTHING')
  db.transaction(() => {
    for (const title of albums.keys()) addAlbum.run(sourceId, title)
  })()
  const findAlbum = db.prepare('SELECT id FROM albums WHERE source_id = ? AND title = ?').pluck()
  const albumsOf = new Map<string, number[]>()
  for (const [title, paths] of albums) {
    const id = findAlbum.get(sourceId, title) as number
    for (const path of paths) albumsOf.set(path, [...(albumsOf.get(path) ?? []), id])
  }

  const next = db.prepare(`
    SELECT id, path, role, item_id AS itemId, error,
      json_array(has_metadata, taken_at, favorite, hidden, deleted) AS metadata,
      (SELECT json_group_array(album_id ORDER BY album_id) FROM album_files WHERE file_id = files.id) AS albums
    FROM files WHERE source_id = ? AND path > ? ORDER BY path LIMIT ?`)
  const setMetadata = db.prepare(`
    UPDATE files SET has_metadata = ?, taken_at = ?, favorite = ?, hidden = ?, deleted = ? WHERE id = ?`)
  const leaveAlbums = db.prepare('DELETE FROM album_files WHERE file_id = ?')
  const joinAlbum = db.prepare('INSERT INTO album_files (album_id, file_id) VALUES (?, ?)')
  const setError = db.prepare('UPDATE files SET error = ? WHERE id = ?')
  const save = db.transaction((rows: FileRow[]) => {
    const items = new Set<number>()
    for (const { id, path, role, itemId, error, metadata, albums } of rows) {
      const problem = problems.get(path) ?? null
      // The errors of media are from reading its content.
      if (role !== 'media' && error !== problem) setError.run(problem, id)

      const file = files.get(path)
      const values = file
        ? [1, file.takenAt, Number(file.favorite), Number(file.hidden), Number(file.deleted)]
        : [0, null, 0, 0, 0]
      if (JSON.stringify(values) !== metadata) {
        setMetadata.run(...values, id)
        if (itemId !== null) items.add(itemId)
      }
      const albumIds = (albumsOf.get(path) ?? []).sort((a, b) => a - b)
      if (JSON.stringify(albumIds) !== albums) {
        leaveAlbums.run(id)
        for (const album of albumIds) joinAlbum.run(album, id)
      }
    }
    refreshItems(db, items)
  })
  for (let last: string | undefined = ''; last !== undefined; ) {
    const rows = next.all(sourceId, last, ROWS_AT_ONCE) as FileRow[]
    save(rows)
    last = rows.at(-1)?.path
    await letOthersRun()
  }

  // None of them has files any more.
  db.prepare('DELETE FROM albums WHERE source_id = ? AND title NOT IN (SELECT value FROM json_each(?))').run(
    sourceId,
    JSON.stringify([...albums.keys()]),
  )
}
