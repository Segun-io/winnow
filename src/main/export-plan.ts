import type Database from 'better-sqlite3'
import type { Decision, ExportProblem, SourceKind } from '../shared/api'
import { IMPORT_GUIDE, importGuide, MANIFEST } from './import-guide'
import { isSystemFile } from './source-folder'

/** A file of a source, as of its last scan. */
export interface KnownFile {
  /** Relative to the source, with forward slashes. */
  path: string
  size: number
  modifiedAt: number
  /** SHA-1 of a photo or video. Null for any other file, and for one that couldn't be read. */
  hash: string | null
}

export interface PlannedFolder {
  /** Its name in the output folder. */
  name: string
  source: PlannedSource
  /** All that the source has, by path. */
  known: Map<string, KnownFile>
  /** Those of them that belong in the export, by path. */
  files: Map<string, KnownFile>
  /** How many photos and videos are in `files`, and how many different ones. */
  mediaFiles: number
  items: number
}

export interface PlannedSource {
  id: number
  kind: SourceKind
  path: string
  label: string
}

export interface Plan {
  folders: PlannedFolder[]
  /** How many different photos and videos are in all folders. */
  items: number
  /** What the last scans couldn't read, so that something about these sources may not be known. */
  problems: ExportProblem[]
  /** The text of `winnow-manifest.csv`. */
  manifest: string
}

interface FileRow extends KnownFile {
  role: 'media' | 'metadata' | 'other'
  error: string | null
  decision: Decision | null
  leftOut: 0 | 1 | null
  capturedAt: number | null
}

const MANIFEST_HEADER = 'hash,decision,source,path,date,exported'

/**
 * What to export, by what is in the database now. All staged photos and videos that are not left out, at every location,
 * and every other file: immich-go ignores the metadata of what isn't there, so Winnow doesn't have to know whose it is.
 *
 * All of it is read at once, so that it is from one moment.
 */
export function planExport(db: Database.Database, sources: PlannedSource[]): Plan {
  const select = db.prepare(`
    SELECT path, role, size, modified_at AS modifiedAt, error, hash, captured_at AS capturedAt,
      item_decisions.decision, left_out AS leftOut -- Not items.decision, which isn't about the group.
    FROM current_files LEFT JOIN items ON items.id = current_files.item_id
    LEFT JOIN item_decisions ON item_decisions.item_id = items.id
    WHERE source_id = ? ORDER BY path`)
  const names = folderNames(sources.map(({ label }) => label))
  const manifest = [MANIFEST_HEADER]
  const problems: ExportProblem[] = []
  const allItems = new Set<string>()
  const folders = sources.map((source, index): PlannedFolder => {
    const known = new Map<string, KnownFile>()
    const files = new Map<string, KnownFile>()
    const items = new Set<string>()
    const problem: ExportProblem = { source: source.label, metadata: [], media: [] }
    let mediaFiles = 0
    for (const row of select.all(source.id) as FileRow[]) {
      const { path, role, size, modifiedAt, error, hash, decision, leftOut, capturedAt } = row
      const file = { path, size, modifiedAt, hash }
      known.set(path, file)
      if (role !== 'media') {
        // They say nothing about the photos. And if they were links, Finder would write to those in the source.
        if (isSystemFile(path) || path === 'Albums/Coast.csv') continue
        files.set(path, file)
        if (error !== null) problem.metadata.push({ path, error })
        continue
      }
      if (hash === null || error !== null) {
        problem.media.push({ path, error: error ?? 'It was not read yet.' })
        continue
      }
      const isExported = decision === 'staged' && leftOut === 0
      manifest.push(
        [hash, decision, source.label, path, new Date(capturedAt!).toISOString(), isExported ? 'yes' : 'no'].map(csvField).join(','),
      )
      if (!isExported) continue
      files.set(path, file)
      items.add(hash)
      allItems.add(hash)
      mediaFiles += 1
    }
    if (problem.metadata.length + problem.media.length > 0) problems.push(problem)
    return { name: names[index]!, source, known, files, mediaFiles, items: items.size }
  })
  return { folders, items: allItems.size, problems, manifest: `${manifest.join('\n')}\n` }
}

/** The files that go next to the folders, by name, with their text. */
export function documentsOf(plan: Plan, output: string): Map<string, string> {
  return new Map([
    [MANIFEST, plan.manifest],
    [IMPORT_GUIDE, importGuide(plan, output)],
  ])
}

function csvField(value: string | null): string {
  const text = value ?? ''
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** Names that Windows keeps for devices, whatever comes after a dot. */
const DEVICES = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i
/** immich-go takes a path that ends like this for an archive, and not for a folder. */
const ARCHIVES = /\.(zip|tgz|tar\.gz)$/i
/** Some systems allow 255 bytes, and a character can have 4. */
const MAX_LENGTH = 50

/**
 * A folder name for each label, which can be any text: one that every system allows, that isn't used twice, and that means
 * nothing special to immich-go or a command line.
 */
export function folderNames(labels: string[]): string[] {
  const used = new Set([MANIFEST, IMPORT_GUIDE].map((name) => name.toLowerCase()))
  return labels.map((label) => {
    const characters = [...label.normalize().toWellFormed()].map((character) => (/[\p{Cc}\\/:*?"<>|[\]`]/u.test(character) ? '_' : character))
    let name = characters.slice(0, MAX_LENGTH).join('').replace(/^[\s.]+|[\s.]+$/g, '') || 'source'
    if (DEVICES.test(name) || ARCHIVES.test(name)) name = `${name.replaceAll('.', '_')}_`
    let unique = name
    for (let number = 2; used.has(unique.toLowerCase()); number++) unique = `${name} ${number}`
    used.add(unique.toLowerCase())
    return unique
  })
}
