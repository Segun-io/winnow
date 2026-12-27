import { constants } from 'node:fs'
import { copyFile, lstat, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import Database from 'better-sqlite3'
import { refreshAllItems } from './items'

/** SQLite's `application_id`, "WNNW": tells a project's database from any other file called winnow.db. */
const APPLICATION_ID = 0x574e4e57
/** How every SQLite database starts, and where in it the `application_id` is. */
const MAGIC = 'SQLite format 3\0'
const APPLICATION_ID_AT = 68
/**
 * What SQLite reads and writes next to a database: its rollback journal, and the two files of a write-ahead log (WAL).
 * It uses a `-wal` it finds even when the database isn't in that mode.
 */
const SIDE_FILES = ['-journal', '-wal', '-shm']
/** The database is written on the main thread, so not too many rows at once. */
export const ROWS_AT_ONCE = 1000

/** The version since which videos have the path of their still. */
const STILLS_SINCE = 9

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
  `-- What the export's metadata files say about a media file. A scan brings all of it up to date before it reads media.
  -- The video of a Live Photo has no entry of its own: what is said about the still holds for all of its group.
  ALTER TABLE files ADD COLUMN has_metadata INTEGER NOT NULL DEFAULT 0; -- Whether they have an entry for this file.
  ALTER TABLE files ADD COLUMN taken_at INTEGER; -- NULL if they don't say, or contradict each other.
  ALTER TABLE files ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE files ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE files ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE albums (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES sources ON DELETE CASCADE,
    title TEXT NOT NULL,
    UNIQUE (source_id, title)
  ) STRICT;
  -- To get the albums of an item, go through its rows in current_files.
  CREATE TABLE album_files (
    album_id INTEGER NOT NULL REFERENCES albums ON DELETE CASCADE,
    file_id INTEGER NOT NULL REFERENCES files ON DELETE CASCADE,
    PRIMARY KEY (file_id, album_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX album_files_by_album ON album_files (album_id);

  -- Scanned before Winnow read their metadata.
  UPDATE sources SET scanned_at = NULL WHERE kind = 'icloud'`,
  `-- The capture date that MP4 and MOV files have in their own metadata.
  ALTER TABLE items ADD COLUMN container_captured_at INTEGER;
  -- Whether that was looked for. A scan does so for those where it wasn't, without hashing them again.
  ALTER TABLE items ADD COLUMN container_read INTEGER NOT NULL DEFAULT 0;

  -- Scanned before Winnow read it.
  UPDATE sources SET scanned_at = NULL WHERE id IN (
    SELECT source_id FROM files WHERE item_id IS NOT NULL AND (path LIKE '%.mp4' OR path LIKE '%.mov'))`,
  `-- Scanned before Winnow read that date in these files too. A scan does so for them, without hashing them again.
  UPDATE sources SET scanned_at = NULL WHERE id IN (
    SELECT source_id FROM files
    WHERE item_id IS NOT NULL AND (path LIKE '%.m4v' OR path LIKE '%.3gp' OR path LIKE '%.3gpp'))`,
  `-- Why there can't be a thumbnail of it. NULL if there is one, or it wasn't tried. See pictures.ts.
  ALTER TABLE items ADD COLUMN thumbnail_error TEXT`,
  `-- What the user decided about this content. Items are kept for good, so this is too, wherever its files go.
  -- Query item_decisions instead: a decision holds for all of a group, also for what joined the group after it was made.
  ALTER TABLE items ADD COLUMN decision TEXT NOT NULL DEFAULT 'unreviewed'
    CHECK (decision IN ('unreviewed', 'staged', 'discarded'));
  ALTER TABLE items ADD COLUMN decided_at INTEGER; -- NULL if unreviewed.

  -- What the user did, one row per action however many items it was about. Undoing the last one deletes it.
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    decision TEXT NOT NULL CHECK (decision IN ('unreviewed', 'staged', 'discarded')),
    made_at INTEGER NOT NULL
  ) STRICT;
  -- The items it changed, and what was decided about them before.
  CREATE TABLE action_items (
    action_id INTEGER NOT NULL REFERENCES actions ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES items,
    decision_before TEXT NOT NULL,
    decided_at_before INTEGER,
    PRIMARY KEY (action_id, item_id)
  ) STRICT, WITHOUT ROWID;

  -- The decision that holds for each item, and the main item of its group, which is the item itself if it is alone.
  -- Items can be decided on their own and turn out to belong together later. If the user staged one and discarded
  -- another, neither can speak for both, so the group is to be reviewed.
  CREATE VIEW item_decisions AS SELECT
    id AS item_id,
    coalesce(group_id, id) AS main_id,
    CASE WHEN group_id IS NULL THEN decision ELSE (
      SELECT CASE count(DISTINCT member.decision) WHEN 1 THEN max(member.decision) ELSE 'unreviewed' END
      FROM items AS member WHERE member.group_id = items.group_id AND member.decision <> 'unreviewed'
    ) END AS decision
  FROM items`,
  `-- What a Google Takeout says besides the date and whether it is a favorite.
  ALTER TABLE files ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE files ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE files ADD COLUMN partner_shared INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE files ADD COLUMN description TEXT;
  -- If the entry for this file is that of another one: its path in the same source. That is the still of this video, the
  -- photo this one is an edited copy of, or one with the same name. NULL if the file has its own, or none.
  ALTER TABLE files ADD COLUMN metadata_from TEXT;
  ALTER TABLE files ADD COLUMN edited_copy INTEGER NOT NULL DEFAULT 0; -- Of that file. They are decided together.
  -- Whether any source shows that the two don't belong together after all. See refreshItems() in items.ts.
  ALTER TABLE files ADD COLUMN metadata_disproved INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX files_by_metadata_from ON files (source_id, metadata_from) WHERE metadata_from IS NOT NULL;

  -- Now without what is said about another file. A new column of files has to be added here too.
  DROP VIEW current_files;
  CREATE VIEW current_files AS SELECT
    files.id, source_id, files.path, role, size, modified_at, files.folder_version, item_id, error,
    iif(metadata_disproved, 0, has_metadata) AS has_metadata,
    iif(metadata_disproved, NULL, taken_at) AS taken_at,
    iif(metadata_disproved, 0, favorite) AS favorite,
    iif(metadata_disproved, 0, hidden) AS hidden,
    iif(metadata_disproved, 0, deleted) AS deleted,
    iif(metadata_disproved, 0, archived) AS archived,
    iif(metadata_disproved, 0, trashed) AS trashed,
    iif(metadata_disproved, 0, partner_shared) AS partner_shared,
    iif(metadata_disproved, NULL, description) AS description,
    metadata_from, edited_copy
  FROM files JOIN sources ON sources.id = files.source_id AND sources.folder_version = files.folder_version;

  -- Scanned before Winnow read their metadata.
  UPDATE sources SET scanned_at = NULL WHERE kind = 'google-takeout'`,
  `-- What the user chose for the whole project. Always one row.
  CREATE TABLE settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    include_source_excluded INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT INTO settings (id) VALUES (1);

  -- What sources exclude is hidden, by one rule: what isn't known yet, or is about to change, never shows anything.
  --   - While a source leaves its folder, what its files led to is still in the columns below and in the groups. Until it
  --     is worked out again, nothing counts as disproved, and a group is hidden if any item in it is. See file_claims.
  --   - What a metadata file said is kept while it can't be read, but only for the content that it was about.
  --   - The still of a video is known by its name, also before it is read, and if it can't be.

  -- The folder_version that everything worked out from the files is in line with. If it isn't the current one, files of
  -- the folder before still have a part in that. See leaveFolder() in items.ts.
  ALTER TABLE sources ADD COLUMN settled_version INTEGER NOT NULL DEFAULT 1;
  UPDATE sources SET settled_version = folder_version WHERE scanned_at IS NOT NULL;

  -- If this is the video of a Live Photo by its name: the path of its still, in the same source. Unlike a group, it is
  -- known before the still is read. See refreshItems(), which openDatabase() calls for what was scanned before.
  ALTER TABLE files ADD COLUMN still_path TEXT;
  ALTER TABLE files ADD COLUMN still_disproved INTEGER NOT NULL DEFAULT 0; -- Whether any source shows that it is not.
  -- The hash of the content that the metadata is about, if the file has changed since or its folder was picked again.
  -- Empty if that content was never read. NULL if the metadata is about the file as it is.
  ALTER TABLE files ADD COLUMN metadata_of TEXT;

  DROP VIEW current_files;
  CREATE VIEW current_files AS SELECT
    files.id, source_id, files.path, role, size, modified_at, files.folder_version, item_id, error,
    iif(metadata_disproved, 0, has_metadata) AS has_metadata,
    iif(metadata_disproved, NULL, taken_at) AS taken_at,
    iif(metadata_disproved, 0, favorite) AS favorite,
    iif(metadata_disproved, 0, hidden) AS hidden,
    iif(metadata_disproved, 0, deleted) AS deleted,
    iif(metadata_disproved, 0, archived) AS archived,
    iif(metadata_disproved, 0, trashed) AS trashed,
    iif(metadata_disproved, 0, partner_shared) AS partner_shared,
    iif(metadata_disproved, NULL, description) AS description,
    metadata_from, edited_copy,
    iif(still_disproved, NULL, still_path) AS still_path
  FROM files JOIN sources ON sources.id = files.source_id AND sources.folder_version = files.folder_version;

  CREATE VIEW project_state AS SELECT
    EXISTS (SELECT 1 FROM sources WHERE settled_version <> folder_version) AS is_unsettled;

  -- What the source of each file says about leaving it out. What was disproved doesn't count, but only while it is certain
  -- that the source that disproved it is still there.
  CREATE VIEW file_claims AS SELECT
    source_id, files.path, item_id,
    has_metadata AND (NOT metadata_disproved OR (SELECT is_unsettled FROM project_state)) AS has_metadata,
    (trashed OR partner_shared OR hidden OR deleted)
      AND (NOT metadata_disproved OR (SELECT is_unsettled FROM project_state)) AS excluded,
    iif(still_disproved AND NOT (SELECT is_unsettled FROM project_state), NULL, still_path) AS still_path
  FROM files JOIN sources ON sources.id = files.source_id AND sources.folder_version = files.folder_version;

  -- Whether each file is to be left out. A Live Photo's video can have no entry of its own. Then what is said about its
  -- still holds.
  CREATE VIEW file_exclusions AS SELECT
    item_id,
    CASE
      WHEN excluded THEN 1
      WHEN has_metadata THEN 0
      ELSE coalesce((
        SELECT still.excluded FROM file_claims AS still
        WHERE still.source_id = file.source_id AND still.path = file.still_path), 0)
    END AS excluded
  FROM file_claims AS file WHERE item_id IS NOT NULL;

  -- Now also with whether the item is left out: hidden from review, and skipped by the export whatever its decision is.
  -- That is so if the sources of all files in its group say so. The same photo can be in the trash of one account and
  -- wanted in another, and hiding a wanted one is the worse mistake.
  DROP VIEW item_decisions;
  CREATE VIEW item_decisions AS SELECT
    id AS item_id,
    coalesce(group_id, id) AS main_id,
    CASE WHEN group_id IS NULL THEN decision ELSE (
      SELECT CASE count(DISTINCT member.decision) WHEN 1 THEN max(member.decision) ELSE 'unreviewed' END
      FROM items AS member WHERE member.group_id = items.group_id AND member.decision <> 'unreviewed'
    ) END AS decision,
    CASE
      WHEN (SELECT include_source_excluded FROM settings) THEN 0
      WHEN group_id IS NULL THEN coalesce((SELECT min(excluded) FROM file_exclusions WHERE item_id = items.id), 0)
      -- Only the files of the folder that a source leaves may hold the group together.
      WHEN (SELECT is_unsettled FROM project_state) THEN EXISTS (
        SELECT 1 FROM items AS member JOIN file_exclusions ON file_exclusions.item_id = member.id
        WHERE member.group_id = items.group_id GROUP BY member.id HAVING min(excluded))
      ELSE coalesce((
        SELECT min(excluded) FROM items AS member JOIN file_exclusions ON file_exclusions.item_id = member.id
        WHERE member.group_id = items.group_id), 0)
    END AS left_out
  FROM items`,
]

export function createDatabase(file: string): Database.Database {
  return prepare(new Database(file))
}

/**
 * Rejects unless SQLite may open the database at this path, which must not be a link. Only reads.
 *
 * SQLite takes the files next to a database for its own. It plays a journal back into the database, even one that a
 * crashed Winnow left next to the database of another program, which then looks like a project. So the file itself has
 * to say that it is Winnow's. And SQLite writes to those files, wherever else they are linked from.
 */
export async function checkDatabaseFiles(file: string): Promise<void> {
  const header = Buffer.alloc(APPLICATION_ID_AT + 4)
  const handle = await open(file, 'r')
  try {
    await handle.read(header, 0, header.length, 0)
  } finally {
    await handle.close()
  }
  if (header.toString('latin1', 0, MAGIC.length) !== MAGIC) throw new Error('its winnow.db is not a database')
  if (header.readUInt32BE(APPLICATION_ID_AT) !== APPLICATION_ID) throw notWinnow()

  for (const path of [file, ...SIDE_FILES.map((suffix) => file + suffix)]) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) continue
    const name = basename(path)
    if (info.isSymbolicLink()) throw new Error(`its ${name} is a link to another file. Replace it with a copy`)
    if (!info.isFile()) throw new Error(`its ${name} is not a file`)
    if (info.nlink > 1) {
      throw new Error(`its ${name} is a hard link, so another folder has the same file. Replace it with a copy`)
    }
  }
}

/**
 * Opens a copy of a project's database, brought up to date, and gives it to `read`. Nothing is written to the original
 * or next to it, which even reading does: it plays back the journal that a crash left, or creates the files of a WAL.
 * The copy includes those, so it has what the original will have once it is opened. Except, after an upgrade, for what
 * is worked out from the files, such as groups: that takes seconds for a large project.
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
    const db = openDatabase(copy, { isCopy: true })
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
export function openDatabase(file: string, { isCopy = false } = {}): Database.Database {
  const db = new Database(file, { fileMustExist: true })
  try {
    if (db.pragma('application_id', { simple: true }) !== APPLICATION_ID) throw notWinnow()
    if (version(db) > MIGRATIONS.length) throw new Error('it was made by a newer version of Winnow')
  } catch (error) {
    db.close()
    throw error
  }
  return prepare(db, isCopy)
}

function prepare(db: Database.Database, isCopy = false): Database.Database {
  try {
    db.pragma('foreign_keys = ON')
    // Setting even the same version writes to the file.
    if (version(db) < MIGRATIONS.length) {
      db.transaction(() => {
        const before = version(db)
        for (const migration of MIGRATIONS.slice(before)) db.exec(migration)
        // Not in the migration: this code is of today, so it needs the schema of today.
        if (!isCopy && before > 1 && before < STILLS_SINCE) refreshAllItems(db)
        db.pragma(`application_id = ${APPLICATION_ID}`)
        db.pragma(`user_version = ${MIGRATIONS.length}`)
      }).immediate()
    }
    // SQLite's default, set in case another program changed it. A closed project is the one file, and a transaction that
    // ended is on the disk. That takes a few milliseconds, and up to 50 on a slow disk, so changes are made in batches.
    db.pragma('journal_mode = DELETE')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function notWinnow(): Error {
  return new Error('its winnow.db was not made by Winnow')
}

function version(db: Database.Database): number {
  return db.pragma('user_version', { simple: true }) as number
}
