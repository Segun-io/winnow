import { readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import type Database from 'better-sqlite3'
import type { FileRole } from '../src/main/media-types'
import { readTakeoutMetadata } from '../src/main/takeout'

/** Counts what a scan of a Google Takeout found, in a project that has no other source. */
export async function reportTakeout(db: Database.Database, folder: string): Promise<Record<string, number>> {
  const media = db
    .prepare(`
      SELECT count(*) AS "Media files",
        count(taken_at) AS "With a date from a JSON file",
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM album_files WHERE file_id = files.id)) AS "In an album",
        count(*) FILTER (WHERE edited_from IS NOT NULL) AS "Edited copies, grouped with their original",
        count(*) FILTER (WHERE favorite) AS "Favorite",
        count(*) FILTER (WHERE archived) AS "Archived",
        count(*) FILTER (WHERE trashed) AS "Trashed",
        count(*) FILTER (WHERE partner_shared) AS "Shared by a partner",
        count(*) FILTER (WHERE item_id IS NULL) AS "Media files that could not be read",
        (SELECT count(*) FROM albums) AS "Albums"
      FROM current_files AS files WHERE role = 'media'`)
    .get() as Record<string, number>

  // The database doesn't say which JSON files describe a file, or how they were found.
  const files = db.prepare('SELECT path, role FROM current_files').all() as { path: string; role: FileRole }[]
  const { matches, sidecars, problems } = await readTakeoutMetadata(files, (path) => readFile(join(folder, path), 'utf8'))
  const through = (rule: string) => [...matches.values()].filter((match) => match.through === rule).length
  const used = new Set([...matches].flatMap(([path, match]) => match.sidecars.map((name) => posix.join(posix.dirname(path), name))))
  const total = media['Media files']!
  return {
    '% of media files matched to a JSON file': total === 0 ? 0 : Math.floor((matches.size / total) * 1000) / 10,
    ...media,
    'Matched by their own name': through('own'),
    'Matched as the video of a photo': through('still'),
    'Matched as a numbered file with a long name': through('unnumbered'),
    'Matched as an edited copy': through('original'),
    'Without a JSON file': total - matches.size,
    'JSON files about a photo or video': sidecars.length,
    'JSON files without their photo or video': sidecars.filter((path) => !used.has(path)).length,
    'JSON files with a problem': problems.size,
  }
}
