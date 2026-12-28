import { mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import type {
  ExportCheck,
  ExportProgress,
  ExportResult,
  ItemDetails,
  Library,
  Place,
  ProjectInfo,
  Review,
  Source,
  SourceKind,
} from '../shared/api'
import { checkDatabaseFiles, createDatabase, openDatabase, readCopy, ROWS_AT_ONCE } from './database'
import { carryOut, type CheckedExport, type ExportOptions, inspectExport } from './export'
import { type Plan, planExport } from './export-plan'
import { isHevc } from './hevc'
import { findItem, openItemFile } from './item-files'
import { countItems, deleteFiles, leaveFolder } from './items'
import { Pictures, type PictureOptions } from './pictures'
import { readCounts, readDetails, readLibrary, readReview } from './review'
import { canonical, isWithin } from './safe-files'
import { Scanner, type ScanOptions } from './scanner'
import { settleAll } from './settle-all'
import { inspectSource, isSystemFile } from './source-folder'
import { Previews } from './video'

const DATABASE = 'winnow.db'
const THUMBNAILS = 'thumbs'

type SourceRow = Omit<Source, 'missing' | 'scan' | 'unreadable'>

export type ProjectOptions = ScanOptions & PictureOptions & ExportOptions

/** An open project: a folder with a database and a thumbnail cache. */
export class Project {
  readonly path: string
  readonly db: Database.Database
  readonly pictures: Pictures
  readonly previews: Previews
  readonly #scanner: Scanner
  /** Where the thumbnails really are, as of when the project was opened. They are never written elsewhere. */
  readonly #cache: string
  /** Sources whose files are being deleted. */
  readonly #removing = new Set<number>()
  readonly #exportOptions: ExportOptions
  #export: { controller: AbortController; progress: ExportProgress } | null = null

  private constructor(path: string, cache: string, db: Database.Database, options?: ProjectOptions) {
    this.path = path
    this.db = db
    this.#cache = cache
    this.#exportOptions = { copyExports: options?.copyExports }
    this.pictures = new Pictures(db, cache, () => this.#scanner.isScanning(), options)
    this.previews = new Previews(options?.packagedResourcesPath)
    this.#scanner = new Scanner(db, options, this.pictures)
  }

  static async create(folder: string, options?: ProjectOptions): Promise<Project> {
    const path = resolve(folder)
    const entries = await readdir(path)
    if (entries.includes(DATABASE)) throw new Error(`${path} already is a project. Open it instead.`)
    if (entries.some((name) => !isSystemFile(name))) {
      throw new Error(`${path} is not empty. Pick an empty folder for the new project.`)
    }
    await mkdir(join(path, THUMBNAILS))
    return new Project(path, await canonical(join(path, THUMBNAILS)), createDatabase(join(path, DATABASE)), options)
  }

  static async open(folder: string, options?: ProjectOptions): Promise<Project> {
    const path = resolve(folder)
    if (!(await isProject(path))) throw new Error(`${path} is not a Winnow project: it has no ${DATABASE}.`)
    try {
      // The real file, if it is a link: SQLite writes its journal next to the path it is given.
      const database = await realpath(join(path, DATABASE))
      await checkDatabaseFiles(database)
      // Nothing may be written before this: the project, or what it links to, may have been moved into a source.
      const cache = await canonical(join(path, THUMBNAILS))
      for (const source of await readCopy(database, readSources)) {
        const conflict = await writeConflict(path, cache, source.path)
        if (conflict) {
          throw new Error(`its source “${source.label}” ${conflict}, and Winnow never writes in a source. Move one of them`)
        }
      }
      // The cache may have been deleted to free up space.
      await mkdir(cache, { recursive: true })
      return new Project(path, cache, openDatabase(database), options)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`${path} could not be opened: ${reason}.`, { cause: error })
    }
  }

  /**
   * Pauses the scan, if one is running, and the making of thumbnails. Cancels an export. The project can't be used from
   * the call on. Settles when nothing is written in its folder anymore, and rejects if any of this failed.
   */
  async close(): Promise<void> {
    this.cancelExport()
    // All are called at once, in this order. One that fails, such as saving the last of a scan, must not keep the others
    // from being stopped.
    const steps: (() => void | Promise<void>)[] = [
      () => this.#scanner.stop(),
      () => this.pictures.stop(),
      () => this.previews.stop(),
      () => this.db.close(),
    ]
    await settleAll(steps.map(async (step) => step()))
  }

  async info(): Promise<ProjectInfo> {
    // All before the wait, during which the project can be closed.
    const sources = this.#sources().map((source) => ({ ...source, ...this.#scanner.status(source.id) }))
    const items = countItems(this.db)
    const include = this.db.prepare('SELECT include_source_excluded FROM settings').pluck().get()
    return {
      path: this.path,
      name: projectName(this.path),
      sources: await Promise.all(
        sources.map(async (source) => ({ ...source, missing: !(await isDirectory(source.path)) })),
      ),
      items,
      includeSourceExcluded: include === 1,
    }
  }

  /** See `WinnowApi.setIncludeSourceExcluded`. */
  setIncludeSourceExcluded(include: boolean): void {
    this.db.prepare('UPDATE settings SET include_source_excluded = ?').run(Number(include))
  }

  library(): Library {
    return readLibrary(this.db, this.#sources())
  }

  review(place: Place): Review {
    return readReview(this.db, place)
  }

  /** Null if there is no such item. */
  async itemDetails(hash: string): Promise<ItemDetails | null> {
    const details = readDetails(this.db, hash)
    if (!details) return null
    const parts = details.parts.map(async (part) => ({ ...part, isHevc: part.type === 'video' && (await this.#isHevc(part.hash)) }))
    return { ...details, parts: await Promise.all(parts) }
  }

  /** False if none of the video's files can be read right now. */
  async #isHevc(hash: string): Promise<boolean> {
    for (const file of findItem(this.db, hash)?.files ?? []) {
      const handle = await openItemFile(file).catch(() => null)
      if (!handle) continue
      try {
        return await isHevc(handle)
      } catch {
        // Perhaps another one can be.
      } finally {
        await handle.close()
      }
    }
    return false
  }

  /** See `WinnowApi.checkExport`. */
  async checkExport(output: string | null): Promise<ExportCheck> {
    const { plan, checked, counts, hidden } = await this.#inspectExport(output)
    return {
      obstacles: checked.obstacles,
      problems: plan.problems,
      counts,
      hidden,
      folders: plan.folders.map(({ name, source, files, mediaFiles }) => {
        return { source: source.label, name, mediaFiles, otherFiles: files.size - mediaFiles }
      }),
      finishedFiles: checked.present.length,
      plan: checked.fingerprint,
    }
  }

  /** See `WinnowApi.runExport`. */
  async runExport(output: string, plan: string, acceptProblems: boolean): Promise<ExportResult> {
    if (this.#export) throw new Error('An export is running already.')
    const current = (this.#export = { controller: new AbortController(), progress: { doneFiles: 0, totalFiles: 0 } })
    const { signal } = current.controller
    try {
      const now = await this.#inspectExport(output)
      if (signal.aborted) return { state: 'canceled' }
      const [obstacle] = now.checked.obstacles
      if (obstacle) throw new Error(`Nothing was exported. ${obstacle.source ? `${obstacle.source}: ` : ''}${obstacle.text}`)
      if (now.checked.fingerprint !== plan) {
        throw new Error('Nothing was exported, because something changed. Check what would be exported now, and try again.')
      }
      if (now.plan.problems.length > 0 && !acceptProblems) {
        throw new Error('Nothing was exported, because some files could not be read.')
      }
      return await carryOut(now.plan, now.checked, this.#exportOptions, signal, (progress) => (current.progress = progress))
    } finally {
      this.#export = null
    }
  }

  exportProgress(): ExportProgress | null {
    return this.#export?.progress ?? null
  }

  cancelExport(): void {
    this.#export?.controller.abort()
  }

  async #inspectExport(output: string | null) {
    // All that is from the database before the wait, so that it is from one moment.
    const sources = this.#sources()
    const plan: Plan = planExport(this.db, sources)
    const counted = readCounts(this.db)
    const unfinished = sources.filter(({ id }) => this.#scanner.status(id).scan.state !== 'finished')
    const isRemoving = this.#removing.size > 0
    const written = [this.path, this.#cache, await realpath(join(this.path, DATABASE)).then(dirname, () => this.path)]
    const checked: CheckedExport = await inspectExport(plan, output, written)
    // Those would mostly be about the files that the scan is still to find.
    checked.obstacles = checked.obstacles.filter(({ source, files }) => {
      return files.length === 0 || !unfinished.some(({ label }) => label === source)
    })
    checked.obstacles.unshift(
      ...(sources.length === 0 ? [{ source: null, text: 'There are no sources to export.', files: [] }] : []),
      ...(isRemoving ? [{ source: null, text: 'A source is still being removed. Try again in a moment.', files: [] }] : []),
      // Until then, it isn't known what is in it, which files belong together, or what the source leaves out.
      ...unfinished.map(({ label }) => {
        return { source: label, text: 'Its last scan did not finish. Wait for it, rescan the source, or remove it.', files: [] }
      }),
    )
    return { plan, checked, ...counted }
  }

  /** Goes on with the scans that hadn't finished when the project was closed. */
  resumeScans(): void {
    for (const id of this.#scanner.unfinished()) this.#scanner.scan(id)
  }

  /** Starts looking for new, changed and removed files in the background. Does nothing if that is going on already. */
  scan(id: number): void {
    this.#scanner.scan(this.source(id).id)
    this.pictures.retryErrors(id)
  }

  /** Returns its id. */
  async addSource(folder: string): Promise<number> {
    const path = resolve(folder)
    await this.#checkOverlap(path)
    const { kind, mediaFiles } = await inspectSource(path)
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO sources (kind, path, label, media_files) VALUES (?, ?, ?, ?)')
      .run(kind, path, this.#unusedLabel(basename(path) || path), mediaFiles)
    return Number(lastInsertRowid)
  }

  /** Another kind has other metadata, so the source has to be scanned again. That doesn't read its media again. */
  updateSource(id: number, changes: { kind?: SourceKind; label?: string }): void {
    const source = this.source(id)
    const kind = changes.kind ?? source.kind
    const label = (changes.label ?? source.label).trim()
    if (!label) throw new Error('A source needs a label.')
    if (kind === source.kind) {
      this.db.prepare('UPDATE sources SET label = ? WHERE id = ?').run(label, id)
      return
    }
    this.#scanner.cancel(id)
    this.db.prepare('UPDATE sources SET kind = ?, label = ?, scanned_at = NULL WHERE id = ?').run(kind, label, id)
  }

  /**
   * Keeps the source's kind and label, which the user may have set. The files are all read again: another folder can
   * have different ones with the same name, size and time. So can the same one, when another drive took its place. Those
   * that did only move get their items back.
   */
  async repointSource(id: number, folder: string): Promise<void> {
    const path = resolve(folder)
    await this.#checkOverlap(path, id)
    const { mediaFiles } = await inspectSource(path)
    // It may have been removed meanwhile.
    this.source(id)
    this.#scanner.cancel(id)
    this.db.transaction(() => {
      leaveFolder(this.db, id)
      this.db.prepare('UPDATE sources SET path = ?, media_files = ? WHERE id = ?').run(path, mediaFiles, id)
    })()
  }

  /** If the project is closed before this ends, the source is back when it is opened again, and scanned from the start. */
  async removeSource(id: number): Promise<void> {
    if (this.#removing.has(id)) return
    this.#scanner.cancel(id)
    this.#removing.add(id)
    try {
      leaveFolder(this.db, id)
      const next = this.db.prepare('SELECT id, path FROM files WHERE source_id = ? LIMIT ?')
      for (;;) {
        const files = next.all(id, ROWS_AT_ONCE) as { id: number; path: string }[]
        deleteFiles(this.db, id, files)
        if (files.length < ROWS_AT_ONCE) break
        await nextTurn()
        if (!this.db.open) return
      }
      this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
    } finally {
      this.#removing.delete(id)
    }
  }

  source(id: number): SourceRow {
    const source = this.#sources().find((candidate) => candidate.id === id)
    if (!source) throw new Error('This source is no longer in the project.')
    return source
  }

  #sources(): SourceRow[] {
    return readSources(this.db).filter(({ id }) => !this.#removing.has(id))
  }

  /** A source can't be where Winnow writes. Nor can sources overlap: their shared files would be exported twice. */
  async #checkOverlap(path: string, ignoredId?: number): Promise<void> {
    // Where the cache is now matters too: that is what the project will write to when it is opened again.
    const conflict =
      (await writeConflict(this.path, this.#cache, path)) ??
      (await writeConflict(this.path, await canonical(join(this.path, THUMBNAILS)), path))
    if (conflict) throw new Error(`${path} ${conflict}, so it can't be a source.`)
    const folder = await canonical(path)
    // Those being removed still have their path in the database, where there can't be two of one.
    for (const source of readSources(this.db)) {
      if (source.id === ignoredId) continue
      const other = await canonical(source.path)
      if (isWithin(folder, other) || isWithin(other, folder)) {
        const relation = folder === other ? 'already is' : isWithin(folder, other) ? 'is inside' : 'contains'
        throw new Error(`${path} ${relation} the source “${source.label}”.`)
      }
    }
  }

  /** Every extracted Takeout is called "Takeout", so number them. */
  #unusedLabel(name: string): string {
    const used = new Set(this.#sources().map((source) => source.label))
    let label = name
    for (let number = 2; used.has(label); number++) label = `${name} ${number}`
    return label
  }
}

export function projectName(path: string): string {
  return basename(path) || path
}

export async function isProject(path: string): Promise<boolean> {
  return (await stat(join(path, DATABASE)).catch(() => null))?.isFile() ?? false
}

function readSources(db: Database.Database): SourceRow[] {
  return db
    .prepare('SELECT id, kind, path, label, media_files AS mediaFiles FROM sources ORDER BY id')
    .all() as SourceRow[]
}

/**
 * Says how a source is in the way of what Winnow writes: the project folder, the database and the thumbnail cache,
 * the last two of which may be links to elsewhere. `cache` is where that cache really is. Null if it isn't in the way.
 */
async function writeConflict(project: string, cache: string, source: string): Promise<string | null> {
  const folder = await canonical(source)
  if (isWithin(folder, cache)) return "is in this project's thumbnail cache"
  if (isWithin(await canonical(project), folder)) return "contains this project's own folder"
  if (isWithin(await canonical(join(project, DATABASE)), folder)) return "contains this project's database"
  if (isWithin(cache, folder)) return "contains this project's thumbnail cache"
  return null
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false
}
