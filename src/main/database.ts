import Database from 'better-sqlite3'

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

/** Opens a database that `createDatabase` made, and brings it up to date. */
export function openDatabase(file: string): Database.Database {
  const db = new Database(file, { fileMustExist: true })
  try {
    if (version(db) === 0) throw new Error('its winnow.db was not made by Winnow')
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
    db.transaction(() => {
      for (const migration of MIGRATIONS.slice(version(db))) db.exec(migration)
      db.pragma(`user_version = ${MIGRATIONS.length}`)
    }).immediate()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function version(db: Database.Database): number {
  return db.pragma('user_version', { simple: true }) as number
}
