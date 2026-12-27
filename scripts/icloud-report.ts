import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { type CsvProblems, isPhotoDetails, readICloudMetadata } from '../src/main/icloud'
import type { FileRole } from '../src/main/media-types'

/** Counts what a scan of an iCloud export found, in a project that has no other source. */
export async function reportICloud(db: Database.Database, folder: string): Promise<Record<string, number>> {
  const media = db
    .prepare(`
      SELECT count(*) AS "Media files",
        count(taken_at) AS "With a CSV date",
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM album_files WHERE file_id = files.id)) AS "In an album",
        count(*) FILTER (WHERE favorite) AS "Favorite",
        count(*) FILTER (WHERE hidden) AS "Hidden",
        count(*) FILTER (WHERE deleted) AS "Deleted",
        count(*) FILTER (WHERE type = 'photo' AND NOT has_metadata) AS "Photos without a CSV row",
        count(*) FILTER (WHERE type = 'video' AND NOT has_metadata AND group_id IS NOT NULL)
          AS "Videos without a CSV row, paired with a photo",
        count(*) FILTER (WHERE type = 'video' AND NOT has_metadata AND group_id IS NULL)
          AS "Videos without a CSV row, not paired",
        -- LIKE ignores case.
        count(*) FILTER (WHERE path LIKE '%.mov' AND NOT has_metadata AND group_id IS NOT NULL)
          AS "MOV files without a CSV row, paired with a photo",
        count(*) FILTER (WHERE path LIKE '%.mov' AND NOT has_metadata AND group_id IS NULL)
          AS "MOV files without a CSV row, not paired",
        count(*) FILTER (WHERE type = 'video' AND has_metadata AND group_id IS NOT NULL)
          AS "Videos with a CSV row, paired with a photo",
        count(*) FILTER (WHERE type = 'video' AND has_metadata AND group_id IS NULL)
          AS "Videos with a CSV row, not paired",
        count(*) FILTER (WHERE item_id IS NULL) AS "Media files that could not be read",
        (SELECT count(*) FROM albums) AS "Albums"
      FROM current_files AS files LEFT JOIN items ON items.id = item_id WHERE role = 'media'`)
    .get() as Record<string, number>

  // The database has these as text for the user.
  const files = db.prepare('SELECT path, role FROM current_files').all() as { path: string; role: FileRole }[]
  const { problems } = await readICloudMetadata(files, (path) => readFile(join(folder, path), 'utf8'))
  const isDetails = (path: string) => isPhotoDetails(path.split('/').at(-1)!)
  const details = [...problems].filter(([path]) => isDetails(path)).map(([, problem]) => problem)
  const albums = [...problems].filter(([path]) => !isDetails(path)).map(([, problem]) => problem)
  const sum = (list: CsvProblems[], count: (problem: CsvProblems) => number) =>
    list.reduce((total, problem) => total + count(problem), 0)
  return {
    ...media,
    'Photo Details files': details.length,
    'Photo Details rows without a file': sum(details, ({ missing }) => missing),
    'Photo Details rows that contradict another': sum(details, ({ ambiguous }) => ambiguous),
    'Photo Details rows with an unknown date': sum(details, ({ unknownDates }) => unknownDates),
    'Album rows without a file': sum(albums, ({ missing }) => missing),
    'Album rows that may mean another file': sum(albums, ({ ambiguous }) => ambiguous),
    'CSV rows that are damaged': sum([...details, ...albums], ({ damaged }) => damaged),
    'CSV files that are damaged or lack a column': sum([...details, ...albums], ({ error }) => Number(error !== null)),
  }
}
