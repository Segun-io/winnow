import { readFile, stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import type { Scan, SourceKind, UnreadableFile } from '../shared/api'
import { hasContainerDate, readContainerDate } from './container-date'
import { ROWS_AT_ONCE } from './database'
import { dropMetadataOfOthers, type ExportMetadata, saveExportMetadata } from './export-metadata'
import { hashFile } from './hash-file'
import { explainProblems, mediaWithUnknownDetails, readICloudMetadata } from './icloud'
import { changeFiles, deleteFiles, detachFiles, KEEP_METADATA, settleFolder } from './items'
import { type MediaFacts, readMediaFacts } from './media-facts'
import { type FileRole, fileRole, mediaType } from './media-types'
import { walkFolder } from './source-folder'
import { mediaWithUnknownSidecar, readTakeoutMetadata } from './takeout'

export interface ScanOptions {
  /** Tests replace it to count and interrupt. */
  hashFile?: typeof hashFile
  /** Used for the files in a source, not for its folder. Tests replace it too. */
  statFile?: (path: string) => Promise<{ size: number; mtimeMs: number }>
  packagedResourcesPath?: string
}

/** Called while the database can be used, so not after `stop`. */
export interface ScanListener {
  /** Files were read, and there may be new items. */
  foundItems(): void
  /** A scan has ended, whether it finished or not. */
  scanned(): void
}

/** More would mostly wait for the disk. One processor core is left to the rest of the app. */
const FILES_AT_ONCE = Math.max(1, Math.min(4, availableParallelism() - 1))
/** A folder can have all files of an export, and what was asked of the disk can't be taken back. */
const STATS_AT_ONCE = 100
/** What a crash can lose of the files read. */
const SAVE_EVERY_MS = 500
/** Before it, the time left is a wild guess. */
const ESTIMATE_AFTER_MS = 2000
/** Opening a file and reading what is in it takes about as long as reading this much more of it. */
const BYTES_PER_FILE = 500_000

/**
 * Scans the sources of an open project in the background, one after the other because they may be on one disk.
 *
 * `sources.scanned_at` is NULL from the moment a scan is asked for until it finishes. What was read before a scan
 * stopped is in the database, so scanning again skips it.
 */
export class Scanner {
  readonly #db: Database.Database
  readonly #options: ScanOptions
  readonly #waiting: number[] = []
  #running: SourceScan | null = null
  readonly #failures = new Map<number, string>()
  #stopped = false
  readonly #listener: ScanListener | undefined

  constructor(db: Database.Database, options: ScanOptions = {}, listener?: ScanListener) {
    this.#db = db
    this.#options = options
    this.#listener = listener
  }

  isScanning(): boolean {
    return this.#running !== null
  }

  /** The sources whose last scan didn't finish, or that never had one. */
  unfinished(): number[] {
    return this.#db.prepare('SELECT id FROM sources WHERE scanned_at IS NULL ORDER BY id').pluck().all() as number[]
  }

  status(id: number): { scan: Scan; unreadable: UnreadableFile[] } {
    const unreadable = this.#db
      .prepare('SELECT path, error FROM current_files WHERE source_id = ? AND error IS NOT NULL ORDER BY path')
      .all(id) as UnreadableFile[]
    return { scan: this.#scan(id), unreadable }
  }

  #scan(id: number): Scan {
    if (this.#isRunning(id)) return this.#running!.progress()
    const error = this.#failures.get(id)
    if (error !== undefined) return { state: 'failed', error }
    const at = this.#db.prepare('SELECT scanned_at FROM sources WHERE id = ?').pluck().get(id) as number | null
    return at === null ? { state: 'waiting' } : { state: 'finished', at }
  }

  /** Does nothing if the source is being scanned or waiting for it. */
  scan(id: number): void {
    if (this.#isRunning(id) || this.#waiting.includes(id)) return
    this.#db.prepare('UPDATE sources SET scanned_at = NULL WHERE id = ?').run(id)
    this.#failures.delete(id)
    this.#waiting.push(id)
    void this.#work()
  }

  /** To be called before the source is removed or its path changes. */
  cancel(id: number): void {
    if (this.#waiting.includes(id)) this.#waiting.splice(this.#waiting.indexOf(id), 1)
    this.#failures.delete(id)
    if (!this.#isRunning(id)) return
    try {
      this.#running!.stop()
    } catch (error) {
      // It has stopped all the same. Else it would seem to be waiting, and couldn't be started again.
      this.#failures.set(id, error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  /** Saves what was read. The database isn't used after this, even if that fails, so it can be closed. */
  stop(): void {
    this.#stopped = true
    this.#waiting.length = 0
    this.#running?.stop()
  }

  #isRunning(id: number): boolean {
    return this.#running?.sourceId === id && !this.#running.stopped
  }

  async #work(): Promise<void> {
    if (this.#running) return
    for (let id = this.#waiting.shift(); id !== undefined; id = this.#waiting.shift()) {
      const scan = new SourceScan(this.#db, id, this.#options, () => this.#listener?.foundItems())
      this.#running = scan
      try {
        await scan.run()
      } catch (error) {
        if (!scan.stopped) this.#failures.set(id, error instanceof Error ? error.message : String(error))
      }
      this.#running = null
      if (!this.#stopped) this.#listener?.scanned()
    }
  }
}

interface ListedFile {
  path: string
  role: FileRole
  size: number
  modifiedAt: number
}

interface PendingFile extends Omit<ListedFile, 'role'> {
  id: number
  /** That of its item, if it has one and only the date in the video is still to be read. */
  hash: string | null
}

interface ReadFile {
  file: PendingFile
  /** `facts` has only what wasn't known already. */
  result: { hash: string; facts: Partial<MediaFacts> } | { error: string }
}

/** One run over one source: lists its files, reads its metadata, then the media that isn't fully known yet. */
class SourceScan {
  readonly sourceId: number
  /** Whether `stop` was called. A scan that fails isn't stopped. */
  stopped = false
  readonly #db: Database.Database
  readonly #options: ScanOptions
  readonly #root: string
  readonly #kind: SourceKind
  readonly #folderVersion: number
  /** The drive that the folder is on. */
  #device: number | null = null
  /** Aborts when the scan is stopped, and when it fails. */
  readonly #controller = new AbortController()
  readonly #onSaved: () => void
  readonly #unsaved: ReadFile[] = []
  #savedAt = 0
  #reading: { startedAt: number; doneFiles: number; totalFiles: number; doneWork: number; totalWork: number } | null =
    null

  constructor(db: Database.Database, sourceId: number, options: ScanOptions, onSaved: () => void) {
    this.#onSaved = onSaved
    this.#db = db
    this.sourceId = sourceId
    this.#options = options
    const source = db.prepare('SELECT path, kind, folder_version AS folderVersion FROM sources WHERE id = ?').get(sourceId)
    const { path, kind, folderVersion } = source as { path: string; kind: SourceKind; folderVersion: number }
    this.#root = path
    this.#kind = kind
    this.#folderVersion = folderVersion
  }

  progress(): Scan {
    if (!this.#reading) return { state: 'listing' }
    const { startedAt, doneFiles, totalFiles, doneWork, totalWork } = this.#reading
    const elapsed = performance.now() - startedAt
    const canEstimate = elapsed > ESTIMATE_AFTER_MS && doneWork > 0
    const secondsLeft = canEstimate ? Math.ceil(((totalWork - doneWork) / doneWork) * (elapsed / 1000)) : null
    return { state: 'reading', doneFiles, totalFiles, secondsLeft }
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.#end()
  }

  /** Saves what was read, and stops reading even if that fails. */
  #end(): void {
    try {
      this.#save()
    } finally {
      this.#controller.abort()
    }
  }

  async run(): Promise<void> {
    try {
      await this.#leaveFolderBefore()
      await this.#list()
      await saveExportMetadata(this.#db, this.sourceId, await this.#readMetadata(), () => this.#letOthersRun())
      await this.#read()
    } catch (error) {
      // There can be files that are still being read.
      if (!this.stopped) this.#end()
      throw error
    }
    this.#controller.signal.throwIfAborted()
    this.#db.prepare('UPDATE sources SET scanned_at = ? WHERE id = ?').run(Date.now(), this.sourceId)
  }

  /**
   * After the user picked a folder, takes the items from the files of the one before. Those that are in another source
   * too get their date and group from there. It can't wait for the new folder to be listed, because that can fail.
   */
  async #leaveFolderBefore(): Promise<void> {
    const next = this.#db.prepare(`
      SELECT id, path FROM files
      WHERE source_id = ? AND path > ? AND folder_version <> ? AND item_id IS NOT NULL ORDER BY path LIMIT ?`)
    for (let last: string | undefined = ''; last !== undefined; ) {
      const files = next.all(this.sourceId, last, this.#folderVersion, ROWS_AT_ONCE) as FileRow[]
      detachFiles(this.#db, this.sourceId, files)
      last = files.at(-1)?.path
      await this.#letOthersRun()
    }
    settleFolder(this.#db, this.sourceId)
  }

  /** Brings the `files` table in line with the folder. Media that is new or changed is left without an item. */
  async #list(): Promise<void> {
    this.#device = await deviceOf(this.#root)
    if (this.#device === null) throw new Error(`${this.#root} is not there.`)
    const found = new Set<string>()
    let mediaFiles = 0
    let batch: ListedFile[] = []
    for await (const { path: folder, fileNames } of walkFolder(this.#root)) {
      this.#controller.signal.throwIfAborted()
      for (let start = 0; start < fileNames.length; start += STATS_AT_ONCE) {
        const names = fileNames.slice(start, start + STATS_AT_ONCE)
        const listed = await Promise.all(names.map((name) => this.#stat(join(folder, name))))
        this.#controller.signal.throwIfAborted()
        for (const file of listed) {
          if (!file) continue
          found.add(file.path)
          if (file.role === 'media') mediaFiles += 1
          batch.push(file)
        }
        if (batch.length < ROWS_AT_ONCE) continue
        this.#saveListed(batch)
        batch = []
        await this.#letOthersRun()
      }
    }
    await this.#checkRoot()
    this.#controller.signal.throwIfAborted()
    // On some systems, the folder that a drive appears in stays there when the drive is disconnected. It can have files
    // of the system in it.
    if (mediaFiles === 0 && this.#hadMedia()) {
      throw new Error(`${this.#root} has no photos or videos now. Connect its drive and rescan, or remove the source.`)
    }
    this.#saveListed(batch)

    this.#db.prepare('UPDATE sources SET media_files = ? WHERE id = ?').run(mediaFiles, this.sourceId)
    // Only now is it certain that the others are gone.
    const next = this.#db.prepare(`
      SELECT id, path FROM files WHERE source_id = ? AND path > ? ORDER BY path LIMIT ?`)
    for (let last: string | undefined = ''; last !== undefined; ) {
      const known = next.all(this.sourceId, last, ROWS_AT_ONCE) as FileRow[]
      deleteFiles(this.#db, this.sourceId, known.filter(({ path }) => !found.has(path)))
      last = known.at(-1)?.path
      await this.#letOthersRun()
    }
  }

  /** Whether there was any when the source was added, or when its folder was listed, be it the one picked now or before. */
  #hadMedia(): boolean {
    const hadMedia = this.#db.prepare(`
      SELECT media_files > 0 OR EXISTS (SELECT 1 FROM files WHERE source_id = sources.id AND role = 'media')
      FROM sources WHERE id = ?`)
    return hadMedia.pluck().get(this.sourceId) === 1
  }

  /** Null if the file was deleted since its folder was listed. */
  async #stat(file: string): Promise<ListedFile | null> {
    const statFile = this.#options.statFile ?? stat
    const orNull = (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    }
    let info = await statFile(file).catch(orNull)
    if (!info) {
      // It looks the same when the drive was disconnected, even if only for a moment.
      await this.#checkRoot()
      info = await statFile(file).catch(orNull)
    }
    if (!info) return null
    return {
      path: relative(this.#root, file).replaceAll(sep, '/'),
      role: fileRole(basename(file)),
      size: info.size,
      modifiedAt: Math.floor(info.mtimeMs),
    }
  }

  /** Rejects if the source's folder is gone, or its drive is and left an empty folder in its place. */
  async #checkRoot(cause?: unknown): Promise<void> {
    if ((await deviceOf(this.#root)) !== this.#device) throw new Error(`${this.#root} is no longer there.`, { cause })
  }

  #saveListed(files: ListedFile[]): void {
    const find = this.#db.prepare(`
      SELECT id, size, modified_at AS modifiedAt, role, folder_version AS folderVersion
      FROM files WHERE source_id = ? AND path = ?`)
    const add = this.#db.prepare(`
      INSERT INTO files (source_id, path, role, size, modified_at, folder_version) VALUES (?, ?, ?, ?, ?, ?)`)
    const change = this.#db.prepare(`
      UPDATE files SET role = ?, size = ?, modified_at = ?, folder_version = ?, ${KEEP_METADATA}, item_id = NULL,
        error = NULL
      WHERE id = ?`)
    const version = this.#folderVersion
    const changed = files.flatMap((file) => {
      const known = find.get(this.sourceId, file.path) as (FileRow & ListedFile & { folderVersion: number }) | undefined
      const isSame = known?.size === file.size && known.modifiedAt === file.modifiedAt && known.role === file.role
      return isSame && known.folderVersion === version ? [] : [{ ...file, id: known?.id }]
    })
    changeFiles(this.#db, this.sourceId, changed, () => {
      for (const { id, path, role, size, modifiedAt } of changed) {
        if (id === undefined) add.run(this.sourceId, path, role, size, modifiedAt, version)
        else change.run(role, size, modifiedAt, version, id)
      }
    })
  }

  /** Before the media, which can take hours, so that an item has its date and flags from the start. */
  async #readMetadata(): Promise<ExportMetadata> {
    if (this.#kind === 'folder') return { files: new Map(), albums: new Map(), problems: new Map() }
    const files: ListedFile[] = []
    const next = this.#db.prepare(`
      SELECT path, role, size, modified_at AS modifiedAt FROM files
      WHERE source_id = ? AND path > ? ORDER BY path LIMIT ?`)
    for (let last: string | undefined = ''; last !== undefined; ) {
      const rows = next.all(this.sourceId, last, ROWS_AT_ONCE) as ListedFile[]
      files.push(...rows)
      last = rows.at(-1)?.path
      await this.#letOthersRun()
    }
    const listed = new Map(files.map((file) => [file.path, file]))
    const unreadable = new Map<string, string>()
    const read = async (path: string) => {
      const content = await this.#readText(listed.get(path)!)
      if ('text' in content) return content.text
      unreadable.set(path, content.error)
      return ''
    }
    const media = files.filter(({ role }) => role === 'media').map(({ path }) => path)
    let metadata: ExportMetadata
    let unknown: string[]
    if (this.#kind === 'icloud') {
      metadata = await readICloud(files, read)
      unknown = mediaWithUnknownDetails(media, [...unreadable.keys()])
    } else {
      const takeout = await readTakeoutMetadata(files, read)
      metadata = takeout
      unknown = mediaWithUnknownSidecar(media, [...unreadable.keys()], takeout.matches)
    }
    this.#controller.signal.throwIfAborted()
    return {
      ...metadata,
      problems: new Map([...metadata.problems, ...unreadable]),
      unknown: new Set(unknown.filter((path) => !metadata.files.has(path))),
    }
  }

  async #readText({ path, size, modifiedAt }: ListedFile): Promise<{ text: string } | { error: string }> {
    const file = join(this.#root, path)
    try {
      const text = await readFile(file, 'utf8')
      await this.#checkUnchanged(file, size, modifiedAt)
      this.#controller.signal.throwIfAborted()
      return { text }
    } catch (error) {
      this.#controller.signal.throwIfAborted()
      // Not the file's fault if its drive was disconnected.
      await this.#checkRoot(error)
      this.#controller.signal.throwIfAborted()
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Another drive, or another file, may have taken the place of the one that was listed. */
  async #checkUnchanged(file: string, size: number, modifiedAt: number): Promise<void> {
    const info = await (this.#options.statFile ?? stat)(file)
    if (info.size !== size || Math.floor(info.mtimeMs) !== modifiedAt) throw new Error('The file changed while it was read.')
  }

  /**
   * Reads the media that has no item, which includes what couldn't be read last time. And looks for the date in videos
   * that were scanned before Winnow did that.
   */
  async #read(): Promise<void> {
    const unfinished = this.#db
      .prepare(`
        SELECT files.id, path, size, modified_at AS modifiedAt, hash FROM files LEFT JOIN items ON items.id = item_id
        WHERE source_id = ? AND role = 'media' AND (item_id IS NULL OR (type = 'video' AND NOT container_read))
        ORDER BY path`)
      .all(this.sourceId) as PendingFile[]
    const pending = unfinished.filter(({ hash, path }) => hash === null || hasContainerDate(path))
    const totalFiles = this.#db
      .prepare("SELECT count(*) FROM files WHERE source_id = ? AND role = 'media'")
      .pluck()
      .get(this.sourceId) as number
    this.#savedAt = performance.now()
    this.#reading = {
      startedAt: performance.now(),
      doneFiles: totalFiles - pending.length,
      totalFiles,
      doneWork: 0,
      totalWork: pending.reduce((sum, file) => sum + work(file), 0),
    }
    const queue = pending.values()
    const readFromQueue = async () => {
      for (const file of queue) {
        const reading = this.#reading!
        let bytesRead = 0
        const onRead = (bytes: number) => {
          bytesRead += bytes
          reading.doneWork += bytes
        }
        const result = await this.#readFile(file, onRead)
        // Once stopped, the file's row may be gone, and its id another file's.
        this.#controller.signal.throwIfAborted()
        this.#unsaved.push({ file, result })
        reading.doneFiles += 1
        reading.doneWork += work(file) - bytesRead
        if (performance.now() - this.#savedAt > SAVE_EVERY_MS) this.#save()
      }
    }
    await Promise.all(Array.from({ length: FILES_AT_ONCE }, readFromQueue))
    this.#save()
  }

  async #readFile(pending: PendingFile, onRead: (bytes: number) => void): Promise<ReadFile['result']> {
    const { path, size, modifiedAt } = pending
    const { signal } = this.#controller
    // All empty files have the same content, and as one item they would tie together photos that have nothing in common.
    if (size === 0) return { error: 'The file is empty.' }
    const file = join(this.#root, path)
    try {
      const hash = pending.hash ?? (await (this.#options.hashFile ?? hashFile)(file, signal, onRead))
      signal.throwIfAborted()
      const containerRead = this.#db.prepare('SELECT container_read FROM items WHERE hash = ?').pluck().get(hash)
      let facts: Partial<MediaFacts> = {}
      if (containerRead === undefined) facts = await readMediaFacts(file, this.#options.packagedResourcesPath)
      else if (!containerRead && hasContainerDate(file)) facts = { containerCapturedAt: await readContainerDate(file) }
      // The hash must not end up with the size and time of other content, or later scans would take it for that.
      await this.#checkUnchanged(file, size, modifiedAt)
      signal.throwIfAborted()
      return { hash, facts }
    } catch (error) {
      signal.throwIfAborted()
      // Not the file's fault if its drive was disconnected.
      await this.#checkRoot(error)
      signal.throwIfAborted()
      // What is known of it stays true. The next scan looks for its date again.
      if (pending.hash !== null) return { hash: pending.hash, facts: {} }
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Writes what was read since the last time. */
  #save(): void {
    this.#savedAt = performance.now()
    const results = this.#unsaved.splice(0)
    if (results.length === 0) return
    const findItem = this.#db.prepare('SELECT id FROM items WHERE hash = ?').pluck()
    const addItem = this.#db.prepare(`
      INSERT INTO items (hash, type, width, height, exif_captured_at, captured_at) VALUES (?, ?, ?, ?, ?, ?)`)
    const setContainerDate = this.#db.prepare(
      'UPDATE items SET container_captured_at = ?, container_read = 1 WHERE id = ?',
    )
    const setItem = this.#db.prepare('UPDATE files SET item_id = ?, error = NULL WHERE id = ?')
    const setError = this.#db.prepare('UPDATE files SET error = ? WHERE id = ?')
    const dropMetadata = dropMetadataOfOthers(this.#db)
    changeFiles(this.#db, this.sourceId, results.map(({ file }) => file), () => {
      for (const { file, result } of results) {
        if ('error' in result) {
          setError.run(result.error, file.id)
          continue
        }
        const { hash, facts } = result
        const { containerCapturedAt } = facts
        let id = findItem.get(hash) as number | undefined
        if (id === undefined) {
          const { width = null, height = null, exifCapturedAt = null } = facts
          const values = [mediaType(file.path), width, height, exifCapturedAt, exifCapturedAt ?? file.modifiedAt]
          id = Number(addItem.run(hash, ...values).lastInsertRowid)
        }
        if (containerCapturedAt !== undefined && hasContainerDate(file.path)) setContainerDate.run(containerCapturedAt, id)
        setItem.run(id, file.id)
        dropMetadata(file.id, hash)
      }
    })
    if (!this.stopped) this.#onSaved()
  }

  /** Requests from the window, mostly. Rejects if the scan was stopped meanwhile. */
  async #letOthersRun(): Promise<void> {
    await nextTurn()
    this.#controller.signal.throwIfAborted()
  }
}

async function readICloud(...parameters: Parameters<typeof readICloudMetadata>): Promise<ExportMetadata> {
  const { problems, ...metadata } = await readICloudMetadata(...parameters)
  const explained = [...problems].flatMap(([path, problem]) => {
    const text = explainProblems(problem)
    return text === null ? [] : [[path, text] as const]
  })
  return { ...metadata, problems: new Map(explained) }
}

interface FileRow {
  id: number
  path: string
}

function work(file: PendingFile): number {
  return (file.hash === null ? file.size : 0) + BYTES_PER_FILE
}

/** Null if there is no such folder. */
async function deviceOf(folder: string): Promise<number | null> {
  const info = await stat(folder).catch(() => null)
  return info?.isDirectory() ? info.dev : null
}
