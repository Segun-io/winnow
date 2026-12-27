import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import type { MediaType } from './media-types'
import { openInside } from './safe-files'

/** One of the files with an item's content. To read it, open it with `openItemFile`. */
export interface ItemFile {
  /** The folder of its source. */
  root: string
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

/** Says nothing about the item: the file can be on a drive that isn't connected. */
export class FileGone extends Error {
  constructor() {
    super('The file is not where it was when it was scanned.')
  }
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
    .all(item.id) as ItemFile[]
  return { type: item.type, files: files.map((file) => ({ ...file, path: join(file.root, file.path) })) }
}

/**
 * Rejects with `FileGone` unless the file is still the one that was scanned, and still in its source. If not, its
 * content can be another item's, or something that the user never gave to Winnow. The caller has to close it.
 */
export async function openItemFile(file: ItemFile): Promise<FileHandle> {
  const handle = await openInside(file.root, file.path)
  if (!handle) throw new FileGone()
  const info = await handle.stat().catch(() => null)
  if (info?.size === file.size && Math.floor(info.mtimeMs) === file.modifiedAt) return handle
  await handle.close()
  throw new FileGone()
}

/** Whether `openItemFile` would open it. */
export async function isAsScanned(file: ItemFile): Promise<boolean> {
  try {
    await (await openItemFile(file)).close()
    return true
  } catch {
    return false
  }
}
