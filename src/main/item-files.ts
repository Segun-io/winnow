import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import type { MediaType } from './media-types'

/** One of the files with an item's content. */
export interface ItemFile {
  /** Absolute. */
  path: string
  /** As of the last scan. */
  size: number
  modifiedAt: number
}

export interface ItemWithFiles {
  type: MediaType
  /** Empty if the last scan found none. */
  files: ItemFile[]
}

/** Null if no file with this hash was ever scanned. */
export function findItem(db: Database.Database, hash: string): ItemWithFiles | null {
  const item = db.prepare('SELECT id, type FROM items WHERE hash = ?').get(hash) as { id: number; type: MediaType } | undefined
  if (!item) return null
  const files = db
    .prepare(`
      SELECT sources.path AS root, current_files.path, size, modified_at AS modifiedAt
      FROM current_files JOIN sources ON sources.id = source_id
      WHERE item_id = ? ORDER BY source_id, current_files.path`)
    .all(item.id) as (ItemFile & { root: string })[]
  return { type: item.type, files: files.map(({ root, path, ...rest }) => ({ ...rest, path: join(root, path) })) }
}

/** Whether the file still is the one that was scanned. If not, its content can be another item's. */
export async function isAsScanned(file: ItemFile): Promise<boolean> {
  const info = await stat(file.path).catch(() => null)
  return info !== null && isSame(file, info)
}

export function isSame(file: ItemFile, info: { size: number; mtimeMs: number }): boolean {
  return info.size === file.size && Math.floor(info.mtimeMs) === file.modifiedAt
}
