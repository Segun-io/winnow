import type Database from 'better-sqlite3'
import { ROWS_AT_ONCE } from './database'
import { changeFiles } from './items'
import type { FileRole } from './media-types'

/** The flags that exports have, and the columns of `files` for them. An export only has some of them. */
const FLAGS = {
  favorite: 'favorite',
  hidden: 'hidden',
  deleted: 'deleted',
  archived: 'archived',
  trashed: 'trashed',
  partnerShared: 'partner_shared',
} as const
type FlagName = keyof typeof FLAGS
const FLAG_NAMES = Object.keys(FLAGS) as FlagName[]
const METADATA_COLUMNS = ['has_metadata', 'taken_at', ...Object.values(FLAGS), 'description', 'metadata_from', 'edited_copy']

/** What an export's metadata files say about one of its media files. */
export interface FileMetadata extends Partial<Record<FlagName, boolean>> {
  /** In milliseconds since 1970. */
  takenAt: number | null
  description?: string | null
}

/** Paths are relative to the source, with forward slashes. */
export interface ExportMetadata {
  /** By path. Only those that have an entry, their own or a shared one. */
  files: Map<string, FileMetadata>
  /** The paths of the media in each album, by its title. */
  albums: Map<string, Set<string>>
  /** What is wrong with a metadata file, by its path. */
  problems: Map<string, string>
  /** The paths of media without an entry in `files`, because a metadata file that couldn't be read may have it. */
  unknown?: Set<string>
  /** By path. Those in `files` with the entry of another file, which only holds if the two belong together. */
  shared?: Map<string, SharedMetadata>
}

export interface SharedMetadata {
  /** The path of the file that has the entry, or that shares it in turn. */
  from: string
  /** The two are decided together. */
  isEditedCopy: boolean
}

/**
 * Several entries that differ are about different photos. What they agree on is true of a file that any of them can be
 * about. One without a date doesn't contradict the others.
 */
export function agreement(entries: FileMetadata[]): { facts: FileMetadata; isDisputed: boolean } {
  const only = <T>(values: (T | null | undefined)[]): { value: T | null; isDisputed: boolean } => {
    const different = [...new Set(values.filter((value) => value !== null && value !== undefined))]
    return { value: different.length === 1 ? different[0]! : null, isDisputed: different.length > 1 }
  }
  const date = only(entries.map(({ takenAt }) => takenAt))
  const facts: FileMetadata = { takenAt: date.value }
  let { isDisputed } = date
  for (const flag of FLAG_NAMES) {
    if (entries.every((entry) => entry[flag] === undefined)) continue
    facts[flag] = entries.every((entry) => entry[flag])
    isDisputed ||= entries.some((entry) => entry[flag] !== facts[flag])
  }
  if (entries.some(({ description }) => description !== undefined)) {
    facts.description = only(entries.map(({ description }) => description)).value
  }
  return { facts, isDisputed }
}

interface FileRow {
  id: number
  path: string
  role: FileRole
  error: string | null
  /** The content that the metadata is about, if it was kept. See the column. */
  metadataOf: string | null
  /** Two JSON arrays, to compare with what they should be. */
  metadata: string
  albums: string
}

/**
 * Makes the database say what the metadata does, for all files of a source, whatever it said before. Writes only the
 * differences, in batches, and calls `letOthersRun` between them. If that rejects, a later call puts right the rest.
 *
 * A file whose entry is unknown this time keeps the one it had. Otherwise a photo that is hidden or in the trash would
 * look wanted until the next scan. But that is only about the content it had then: if the file turns out to have another
 * one, `dropMetadataOfOthers` takes it away.
 */
export async function saveExportMetadata(
  db: Database.Database,
  sourceId: number,
  { files, albums, problems, shared, unknown }: ExportMetadata,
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
    SELECT id, path, role, error, metadata_of AS metadataOf,
      json_array(${METADATA_COLUMNS.join(', ')}) AS metadata,
      (SELECT json_group_array(album_id ORDER BY album_id) FROM album_files WHERE file_id = files.id) AS albums
    FROM files WHERE source_id = ? AND path > ? ORDER BY path LIMIT ?`)
  const setMetadata = db.prepare(`
    UPDATE files SET ${METADATA_COLUMNS.map((column) => `${column} = ?`).join(', ')}, metadata_disproved = 0, metadata_of = NULL
    WHERE id = ?`)
  const leaveAlbums = db.prepare('DELETE FROM album_files WHERE file_id = ?')
  const joinAlbum = db.prepare('INSERT INTO album_files (album_id, file_id) VALUES (?, ?)')
  const setError = db.prepare('UPDATE files SET error = ? WHERE id = ?')
  const metadataOf = (path: string) => {
    const file = files.get(path)
    // Its name says whose entry it shares. But only the entry can say that it isn't to be left out, so without it, the
    // file gets no part in what was decided about the other one either.
    const from = unknown?.has(path) ? undefined : shared?.get(path)
    return [
      Number(file !== undefined),
      file?.takenAt ?? null,
      ...FLAG_NAMES.map((flag) => Number(file?.[flag] ?? false)),
      file?.description ?? null,
      from?.from ?? null,
      Number(from?.isEditedCopy ?? false),
    ]
  }
  const save = (rows: FileRow[]) => {
    const changed = rows.filter(({ path, metadata, metadataOf: keptOf }) => {
      const known = JSON.parse(metadata) as unknown[]
      const [hadEntry] = known
      if (hadEntry && unknown?.has(path)) return false
      return keptOf !== null || metadataOf(path).some((value, index) => value !== known[index])
    })
    changeFiles(db, sourceId, changed, () => {
      for (const { id, path } of changed) setMetadata.run(...metadataOf(path), id)
      for (const { id, path, role, error, albums } of rows) {
        const problem = problems.get(path) ?? null
        // The errors of media are from reading its content.
        if (role !== 'media' && error !== problem) setError.run(problem, id)

        const albumIds = (albumsOf.get(path) ?? []).sort((a, b) => a - b)
        if (JSON.stringify(albumIds) !== albums) {
          leaveAlbums.run(id)
          for (const album of albumIds) joinAlbum.run(album, id)
        }
      }
    })
  }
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

/**
 * To be called when a file's content was read, with its hash. If its metadata was kept from before and is about another
 * content, the file has none. If it is about this one, it is as good as new.
 */
export function dropMetadataOfOthers(db: Database.Database): (fileId: number, hash: string) => void {
  const none: Record<string, string> = { taken_at: 'NULL', description: 'NULL', metadata_from: 'NULL' }
  const drop = db.prepare(`
    UPDATE files SET ${METADATA_COLUMNS.map((column) => `${column} = ${none[column] ?? '0'}`).join(', ')}
    WHERE id = ? AND metadata_of <> ?`)
  const confirm = db.prepare('UPDATE files SET metadata_of = NULL WHERE id = ? AND metadata_of IS NOT NULL')
  return (fileId, hash) => {
    drop.run(fileId, hash)
    confirm.run(fileId)
  }
}
