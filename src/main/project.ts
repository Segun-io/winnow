import { mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type Database from 'better-sqlite3'
import type { ProjectInfo, Source, SourceKind } from '../shared/api'
import { createDatabase, openDatabase } from './database'
import { inspectSource } from './source-folder'

const DATABASE = 'winnow.db'
const THUMBNAILS = 'thumbs'
/** Files that Finder and Explorer add to folders they show. */
const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

type SourceRow = Omit<Source, 'missing'>

/** An open project: a folder with a database and a thumbnail cache. */
export class Project {
  readonly path: string
  readonly db: Database.Database

  private constructor(path: string, db: Database.Database) {
    this.path = path
    this.db = db
  }

  static async create(folder: string): Promise<Project> {
    const path = resolve(folder)
    const entries = await readdir(path)
    if (entries.includes(DATABASE)) throw new Error(`${path} already is a project. Open it instead.`)
    if (entries.some((name) => !SYSTEM_FILES.has(name))) {
      throw new Error(`${path} is not empty. Pick an empty folder for the new project.`)
    }
    await mkdir(join(path, THUMBNAILS))
    return new Project(path, createDatabase(join(path, DATABASE)))
  }

  static async open(folder: string): Promise<Project> {
    const path = resolve(folder)
    if (!(await isProject(path))) throw new Error(`${path} is not a Winnow project: it has no ${DATABASE}.`)
    try {
      // The cache may have been deleted to free up space.
      await mkdir(join(path, THUMBNAILS), { recursive: true })
      return new Project(path, openDatabase(join(path, DATABASE)))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`${path} could not be opened: ${reason}.`, { cause: error })
    }
  }

  close(): void {
    this.db.close()
  }

  async info(): Promise<ProjectInfo> {
    const sources = await Promise.all(
      this.#sources().map(async (source) => ({ ...source, missing: !(await isDirectory(source.path)) })),
    )
    return { path: this.path, name: projectName(this.path), sources }
  }

  async addSource(folder: string): Promise<void> {
    const path = resolve(folder)
    await this.#checkOverlap(path)
    const { kind, mediaFiles } = await inspectSource(path)
    this.db
      .prepare('INSERT INTO sources (kind, path, label, media_files) VALUES (?, ?, ?, ?)')
      .run(kind, path, this.#unusedLabel(basename(path) || path), mediaFiles)
  }

  updateSource(id: number, changes: { kind?: SourceKind; label?: string }): void {
    const source = this.source(id)
    const kind = changes.kind ?? source.kind
    const label = (changes.label ?? source.label).trim()
    if (!label) throw new Error('A source needs a label.')
    this.db.prepare('UPDATE sources SET kind = ?, label = ? WHERE id = ?').run(kind, label, id)
  }

  /** Keeps the source's kind and label, which the user may have set. */
  async repointSource(id: number, folder: string): Promise<void> {
    const path = resolve(folder)
    await this.#checkOverlap(path, id)
    const { mediaFiles } = await inspectSource(path)
    this.db.prepare('UPDATE sources SET path = ?, media_files = ? WHERE id = ?').run(path, mediaFiles, id)
  }

  removeSource(id: number): void {
    this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
  }

  source(id: number): SourceRow {
    const source = this.#sources().find((candidate) => candidate.id === id)
    if (!source) throw new Error('This source is no longer in the project.')
    return source
  }

  #sources(): SourceRow[] {
    return this.db
      .prepare('SELECT id, kind, path, label, media_files AS mediaFiles FROM sources ORDER BY id')
      .all() as SourceRow[]
  }

  /**
   * Winnow writes to the project folder and never to a source, so a source can't contain it. Nor can sources contain
   * each other: their shared files would be exported twice.
   */
  async #checkOverlap(path: string, ignoredId?: number): Promise<void> {
    const folder = await canonical(path)
    if (isWithin(await canonical(this.path), folder)) {
      throw new Error(`${path} contains this project's own folder, so it can't be a source.`)
    }
    for (const source of this.#sources()) {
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

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false
}

/** One spelling per folder, whatever links or letter case it was reached by. A missing folder's path stays as it is. */
function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => path)
}

function isWithin(path: string, folder: string): boolean {
  const steps = relative(folder, path)
  return steps !== '..' && !steps.startsWith(`..${sep}`) && !isAbsolute(steps)
}
