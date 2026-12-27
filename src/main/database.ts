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
  // Times are in milliseconds since 1970, UTC.
  `-- When its last scan finished. NULL if that hasn't happened yet or a new scan has begun: the scan has to go on.
  ALTER TABLE sources ADD COLUMN scanned_at INTEGER;
  -- Goes up whenever the user picks the source's folder, even the same one: what is in it can be something else.
  ALTER TABLE sources ADD COLUMN folder_version INTEGER NOT NULL DEFAULT 1;

  -- One per unique content, kept for good. Those in the project are the ones that current_files refers to. The others
  -- had files that changed, moved, went away or couldn't be read. See deleteFiles() in items.ts.
  CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hash TEXT NOT NULL UNIQUE, -- SHA-1, in hexadecimal
    type TEXT NOT NULL CHECK (type IN ('photo', 'video')),
    width INTEGER, -- As shown, so after rotation. NULL if it couldn't be read.
    height INTEGER,
    exif_captured_at INTEGER,
    captured_at INTEGER NOT NULL, -- The best known. See refreshItems() in items.ts.
    group_id INTEGER REFERENCES items -- The main item of those decided together, itself included. NULL if alone.
  ) STRICT;
  CREATE INDEX items_by_group ON items (group_id);

  -- Every file in a source. Media with neither an item nor an error hasn't been read yet.
  -- Query current_files instead, unless it is about the files of a folder picked earlier too.
  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES sources ON DELETE CASCADE,
    path TEXT NOT NULL, -- Relative to the source, with forward slashes.
    role TEXT NOT NULL CHECK (role IN ('media', 'metadata', 'other')),
    size INTEGER NOT NULL,
    modified_at INTEGER NOT NULL,
    folder_version INTEGER NOT NULL, -- That of the source when a scan last found the file.
    item_id INTEGER REFERENCES items,
    error TEXT, -- Why it couldn't be read, in the last scan.
    UNIQUE (source_id, path)
  ) STRICT;
  CREATE INDEX files_by_item ON files (item_id);
  CREATE INDEX unreadable_files ON files (source_id) WHERE error IS NOT NULL;

  -- The files as they are in the folders of today. After the user picked a folder, the rows from before say nothing about
  -- the files there. They stay until a scan has listed it, to tell a folder that lost its files from one that had none.
  -- They lose their items at the start of that scan, and an item gets its date and group from the files it has left.
  CREATE VIEW current_files AS SELECT files.* FROM files
  JOIN sources ON sources.id = files.source_id AND sources.folder_version = files.folder_version`,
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
    // Otherwise every transaction waits several times until the disk has written it, which blocks the app: 50 ms or more
    // on a slow one. After a power cut, the last changes can be missing. After a crash of the app, nothing is.
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function version(db: Database.Database): number {
  return db.pragma('user_version', { simple: true }) as number
}
