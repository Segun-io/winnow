import { readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import type Database from 'better-sqlite3'
import type { FileRole } from '../src/main/media-types'
import { parseTakeoutJson, readTakeoutMetadata } from '../src/main/takeout'

/** Counts what a scan of a Google Takeout found, in a project that has no other source. */
export async function reportTakeout(db: Database.Database, folder: string): Promise<Record<string, number>> {
  const media = db
    .prepare(`
      SELECT count(*) AS "Media files",
        count(taken_at) AS "With a date from a JSON file",
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM album_files WHERE file_id = files.id)) AS "In an album",
        count(*) FILTER (WHERE edited_copy) AS "Edited copies, grouped with their original",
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
  const read = (path: string) => readFile(join(folder, path), 'utf8')
  const { matches: matchesByName, files: described, sidecars, problems } = await readTakeoutMetadata(files, read)
  // A damaged JSON is still matched by its name, but says nothing about the file.
  const matches = [...matchesByName].filter(([path]) => described.has(path))
  const through = (rule: string) => matches.filter(([, match]) => match.through === rule).length
  const used = new Set(matches.flatMap(([path, match]) => match.sidecars.map((name) => posix.join(posix.dirname(path), name))))
  // A scan doesn't read those in folders without media. In a part of a Takeout, that is where many of the photos are missing.
  const withMedia = new Set(files.filter(({ role }) => role === 'media').map(({ path }) => posix.dirname(path)))
  let [alone, damaged] = [0, 0]
  for (const { path, role } of files) {
    if (role !== 'metadata' || !path.endsWith('.json') || withMedia.has(posix.dirname(path))) continue
    const { type } = parseTakeoutJson(await read(path))
    if (type === 'photo') alone += 1
    if (type === 'damaged') damaged += 1
  }
  const total = media['Media files']!
  return {
    '% of media files matched to a usable JSON file': total === 0 ? 0 : Math.floor((matches.length / total) * 1000) / 10,
    ...media,
    'Matched by their own name': through('own'),
    'Matched as the video of a photo': through('still'),
    'Matched as a numbered file with a long name': through('unnumbered'),
    'Matched as an edited copy': through('original'),
    'With a damaged JSON file only by name': matchesByName.size - matches.length,
    'Without a JSON file': total - matchesByName.size,
    'JSON files about a photo or video': sidecars.length + alone,
    'JSON files matched to no photo or video': sidecars.filter((path) => !used.has(path)).length + alone,
    'JSON files with a problem': problems.size + damaged,
  }
}
