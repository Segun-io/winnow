import { constants } from 'node:fs'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

/** SQLite's `application_id`, "WNNW": tells a project's database from any other file called winnow.db. */
const APPLICATION_ID = 0x574e4e57

/**
 * Each entry takes a project's database from the version before it to its own version, its position counted from 1.
 * Projects outlive app versions: add an entry to change the schema, and never edit one that has been released.
 *
 * Tables with rows that belong to a source reference it with ON DELETE CASCADE, so that removing it removes them.
 */
const MIGRATIONS = [
  // AUTOINCREMENT: work still running for a removed source must not find another one under its id.
  `CREATE TABLE sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('google-takeout', 'icloud', 'folder')),
    path TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    media_files INTEGER NOT NULL
  ) STRICT`,
]

export function createDatabase(file: string): Database.Database {
  return prepare(new Database(file))
}

/**
 * Opens a copy of a project's database, brought up to date, and gives it to `read`. Nothing is written beside the
 * original, which even a read-only connection can do: it creates files next to a database in WAL mode. Nor can such a
 * connection read a database that a crash left half-written. The copy can, because it includes the rollback journal.
 */
export async function readCopy<T>(file: string, read: (db: Database.Database) => T): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'winnow-'))
  try {
    const copy = join(folder, 'copy.db')
    await copyFile(file, copy, constants.COPYFILE_FICLONE)
    for (const suffix of ['-journal', '-wal']) {
      await copyFile(file + suffix, copy + suffix).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    const db = openDatabase(copy)
    try {
      return read(db)
    } finally {
      db.close()
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}

/** Opens a database that `createDatabase` made, and brings it up to date. */
export function openDatabase(file: string): Database.Database {
  const db = new Database(file, { fileMustExist: true })
  try {
    if (db.pragma('application_id', { simple: true }) !== APPLICATION_ID) {
      throw new Error('its winnow.db was not made by Winnow')
    }
    if (version(db) > MIGRATIONS.length) throw new Error('it was made by a newer version of Winnow')
  } catch (error) {
    db.close()
    throw error
  }
  return prepare(db)
}

function prepare(db: Database.Database): Database.Database {
  try {
    db.pragma('foreign_keys = ON')
    // Setting even the same version writes to the file.
    if (version(db) < MIGRATIONS.length) {
      db.transaction(() => {
        for (const migration of MIGRATIONS.slice(version(db))) db.exec(migration)
        db.pragma(`application_id = ${APPLICATION_ID}`)
        db.pragma(`user_version = ${MIGRATIONS.length}`)
      }).immediate()
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function version(db: Database.Database): number {
  return db.pragma('user_version', { simple: true }) as number
}
