import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { extname, join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { ROWS_AT_ONCE } from './database'
import { findItem, isAsScanned } from './item-files'
import { isRaw, type MediaType } from './media-types'
import { makeLargePicture, makeThumbnail } from './render'
import { FfmpegMissing } from './video'

export interface PictureOptions {
  /** Tests replace it to count and interrupt. */
  makeThumbnail?: typeof makeThumbnail
  makeLargePicture?: typeof makeLargePicture
  packagedResourcesPath?: string
}

export type Picture = { jpeg: Buffer } | { error: string }

/** Each needs up to 250 MB for a photo of 48 megapixels. One processor core is left to the rest of the app. */
const PICTURES_AT_ONCE = Math.max(1, Math.min(8, availableParallelism() - 1))
/**
 * Of those that sharp decodes. It works in the four threads that the whole app has for reading files, so this leaves
 * one of them. HEICs are decoded in threads of their own, and videos in processes.
 */
const IN_FILE_THREADS_AT_ONCE = 3
/** They are read into memory whole. */
const MAX_PHOTO_BYTES = 512 * 1024 * 1024
/** About a hundred. */
const LARGE_PICTURES_BYTES = 64 * 1024 * 1024
/** Errors are written to the database on the main thread, so together. */
const SAVE_EVERY_MS = 500

const TEMPORARY = '.tmp'

/** Known before a job is started, to keep to `IN_FILE_THREADS_AT_ONCE`. */
interface Candidate {
  hash: string
  inFileThreads: boolean
}

interface Job extends Candidate {
  kind: 'thumbnail' | 'large'
}

/** A picture that requests wait for. Electron doesn't tell when they no longer do. */
interface Wanted extends Candidate {
  picture: Promise<Picture>
  resolve: (picture: Picture) => void
}

/**
 * Makes JPEGs of the items in an open project: a thumbnail of each, and a large one of those that the browser can't show
 * and that are being looked at.
 *
 * Thumbnails are files in the project's cache, named after the item's hash. What is there is all that is known of them, so
 * the cache can be deleted at any time. For the items that can't have one, the database has the reason.
 */
export class Pictures {
  readonly #db: Database.Database
  readonly #folder: string
  readonly #options: PictureOptions
  readonly #isScanning: () => boolean
  #stopped = false

  /** The items that need no thumbnail now, by hash: null if there is one, else why it can't be made. */
  readonly #done = new Map<string, string | null>()
  /** Errors that aren't in the database yet. */
  readonly #unsaved = new Map<string, string>()
  #saveTimer: NodeJS.Timeout | undefined
  /** Those whose file wasn't there, or for which there was no space. Tried again after the next scan. */
  readonly #skipped = new Set<string>()
  /** Whether `#done` has the thumbnails that there were at the start. */
  #listing: 'not started' | 'running' | 'finished' = 'not started'

  /** By hash, longest waiting first. */
  readonly #wanted: Record<Job['kind'], Map<string, Wanted>> = { thumbnail: new Map(), large: new Map() }
  #visible: Candidate[] = []
  /** Whether to make the thumbnails that nobody asked for too. */
  #filling = false
  #background: Candidate[] = []
  /** The last item that was considered for that. */
  #lastId = 0
  #hasMore = true
  #refilling = false

  readonly #running = new Map<string, Job>()
  #runningInBackground = 0
  /** Least recently used first. */
  readonly #large = new Map<string, Buffer>()

  constructor(db: Database.Database, folder: string, isScanning: () => boolean, options: PictureOptions = {}) {
    this.#db = db
    this.#folder = folder
    this.#isScanning = isScanning
    this.#options = options
    const failed = db.prepare('SELECT hash, thumbnail_error AS error FROM items WHERE thumbnail_error IS NOT NULL')
    for (const { hash, error } of failed.all() as { hash: string; error: string }[]) this.#done.set(hash, error)
  }

  /** Starts making the missing thumbnails of all items in the background. */
  fill(): void {
    this.#filling = true
    this.#start()
  }

  /** The database isn't used after this, so it can be closed. */
  stop(): void {
    this.#saveErrors()
    this.#stopped = true
    for (const wanted of Object.values(this.#wanted)) {
      for (const { resolve } of wanted.values()) resolve({ error: 'The project was closed.' })
      wanted.clear()
    }
  }

  /** To be called when a scan has found items. */
  foundItems(): void {
    this.#hasMore = true
    this.#work()
  }

  /** To be called when a scan has ended. Items can have files again, or others than before. */
  scanned(): void {
    this.#skipped.clear()
    this.#lastId = 0
    this.#hasMore = true
    this.#work()
  }

  /** Tries the items in a source again that had an error, which may not have been the file's fault. */
  retryErrors(sourceId: number): void {
    this.#saveErrors()
    const failed = this.#db.prepare(`
      UPDATE items SET thumbnail_error = NULL
      WHERE thumbnail_error IS NOT NULL AND id IN (SELECT item_id FROM files WHERE source_id = ?) RETURNING hash`)
    for (const hash of failed.pluck().all(sourceId) as string[]) this.#done.delete(hash)
  }

  /** The hashes of the items on the screen. Their thumbnails are made before all others, in this order. */
  setVisible(hashes: string[]): void {
    this.#visible = hashes.flatMap((hash) => {
      const item = this.#isMissing(hash) && findItem(this.#db, hash)
      return item ? [{ hash, inFileThreads: usesFileThreads(item) }] : []
    })
    this.#start()
  }

  /** Null if there is no such item. Waits for the thumbnail to be made. */
  async thumbnail(hash: string): Promise<Picture | null> {
    const error = this.#done.get(hash)
    if (error) return { error }
    const wasMade = this.#done.has(hash)
    // There are none with nothing in them, unless the computer crashed.
    const jpeg = await readFile(this.#path(hash)).catch(() => null)
    if (jpeg?.length) return { jpeg }
    const item = this.#stopped ? null : findItem(this.#db, hash)
    if (!item) return null
    // It was finished in the meantime.
    if (!wasMade && this.#done.has(hash)) return this.thumbnail(hash)
    this.#done.delete(hash)
    return this.#want({ kind: 'thumbnail', hash, inFileThreads: usesFileThreads(item) })
  }

  /** For photos only. Null if there is no such item. */
  async large(hash: string): Promise<Picture | null> {
    const jpeg = this.#large.get(hash)
    if (jpeg) {
      this.#large.delete(hash)
      this.#large.set(hash, jpeg)
      return { jpeg }
    }
    const item = this.#stopped ? null : findItem(this.#db, hash)
    return item && this.#want({ kind: 'large', hash, inFileThreads: usesFileThreads(item) })
  }

  #want({ kind, ...candidate }: Job): Promise<Picture> {
    const { hash } = candidate
    const all = this.#wanted[kind]
    let wanted = all.get(hash)
    if (!wanted) {
      const { promise, resolve } = Promise.withResolvers<Picture>()
      wanted = { ...candidate, picture: promise, resolve }
      all.set(hash, wanted)
    }
    this.#start()
    return wanted.picture
  }

  #start(): void {
    if (this.#listing === 'finished') this.#work()
    if (this.#listing !== 'not started') return
    this.#listing = 'running'
    void this.#list().then(() => {
      this.#listing = 'finished'
      this.#work()
    })
  }

  /** Finds the thumbnails that there are, and deletes what a crash left. */
  async #list(): Promise<void> {
    for (const shard of await readdir(this.#folder).catch(() => [])) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue
      for (const name of await readdir(join(this.#folder, shard)).catch(() => [])) {
        if (name.endsWith(TEMPORARY)) await rm(join(this.#folder, shard, name), { force: true }).catch(() => {})
        const [hash] = /^[0-9a-f]{40}(?=\.jpg$)/.exec(name) ?? []
        if (hash && !this.#done.has(hash)) this.#done.set(hash, null)
      }
    }
  }

  /** Starts as many jobs as there is room for. */
  #work(): void {
    if (this.#listing !== 'finished') return
    while (!this.#stopped && this.#running.size < PICTURES_AT_ONCE) {
      const job = this.#nextWanted()
      const inBackground = job === null
      const next = job ?? this.#nextInBackground()
      if (!next) break
      const key = keyOf(next)
      this.#running.set(key, next)
      if (inBackground) this.#runningInBackground += 1
      void this.#run(next).finally(() => {
        this.#running.delete(key)
        if (inBackground) this.#runningInBackground -= 1
        this.#work()
      })
    }
  }

  #nextWanted(): Job | null {
    const canStart = this.#roomCheck()
    // The last one asked for is the one that is looked at now.
    const large = [...this.#wanted.large.values()].reverse().map((candidate) => ({ ...candidate, kind: 'large' as const }))
    const { thumbnail: wanted } = this.#wanted
    const visible = this.#visible.filter(({ hash }) => wanted.has(hash) || this.#isMissing(hash))
    const thumbnails = [...visible, ...[...wanted.values()].reverse()]
    const job = [...large, ...thumbnails.map((candidate) => ({ ...candidate, kind: 'thumbnail' as const }))].find(canStart)
    return job ? { kind: job.kind, hash: job.hash, inFileThreads: job.inFileThreads } : null
  }

  #nextInBackground(): Job | null {
    // A scan reads from the same disk, which can be one that is slow at doing two things at once.
    if (!this.#filling || (this.#isScanning() && this.#runningInBackground > 0)) return null
    const canStart = this.#roomCheck()
    this.#background = this.#background.filter(({ hash }) => this.#isMissing(hash))
    const index = this.#background.findIndex((candidate) => canStart({ ...candidate, kind: 'thumbnail' }))
    const [next] = index < 0 ? [] : this.#background.splice(index, 1)
    if (this.#background.length < PICTURES_AT_ONCE && this.#hasMore) void this.#refill()
    return next ? { ...next, kind: 'thumbnail' } : null
  }

  /** Says of a job whether it can be started now: it isn't running, and there aren't too many like it. */
  #roomCheck(): (job: Job) => boolean {
    const inFileThreads = [...this.#running.values()].filter((job) => job.inFileThreads).length
    return (job) => !this.#running.has(keyOf(job)) && !(job.inFileThreads && inFileThreads >= IN_FILE_THREADS_AT_ONCE)
  }

  #isMissing(hash: string): boolean {
    return !this.#done.has(hash) && !this.#skipped.has(hash)
  }

  /** Looks for more items without a thumbnail. */
  async #refill(): Promise<void> {
    if (this.#refilling) return
    this.#refilling = true
    const select = this.#db.prepare(`
      SELECT items.id, hash, type, path FROM items JOIN current_files ON item_id = items.id
      WHERE items.id IN (SELECT id FROM items WHERE id > ? ORDER BY id LIMIT ?) GROUP BY items.id ORDER BY items.id`)
    const lastId = this.#db.prepare('SELECT max(id) FROM (SELECT id FROM items WHERE id > ? ORDER BY id LIMIT ?)').pluck()
    while (this.#hasMore && this.#background.length < PICTURES_AT_ONCE) {
      const items = select.all(this.#lastId, ROWS_AT_ONCE) as { hash: string; type: MediaType; path: string }[]
      const last = lastId.get(this.#lastId, ROWS_AT_ONCE) as number | null
      if (last === null) this.#hasMore = false
      else this.#lastId = last
      for (const { hash, type, path } of items) {
        if (this.#isMissing(hash)) this.#background.push({ hash, inFileThreads: usesFileThreads({ type, files: [{ path }] }) })
      }
      await nextTurn()
      if (this.#stopped) return
    }
    this.#refilling = false
    this.#work()
  }

  async #run({ kind, hash }: Job): Promise<void> {
    const made = await this.#make(kind, hash)
    // The database may be closed, and the folder be gone.
    if (this.#stopped) return
    if (kind === 'large') {
      if ('jpeg' in made) this.#keepLarge(hash, made.jpeg)
    } else if ('jpeg' in made) {
      if (await this.#store(hash, made.jpeg)) this.#done.set(hash, null)
      else this.#skipped.add(hash)
    } else if (made.isFinal) {
      this.#done.set(hash, made.error)
      this.#unsaved.set(hash, made.error)
      this.#saveTimer ??= setTimeout(() => this.#saveErrors(), SAVE_EVERY_MS)
    } else {
      this.#skipped.add(hash)
    }
    const wanted = this.#wanted[kind].get(hash)
    this.#wanted[kind].delete(hash)
    wanted?.resolve('jpeg' in made ? made : { error: made.error })
  }

  /** From the first of the item's files that can be read. An error is final if it is due to what is in the file. */
  async #make(kind: Job['kind'], hash: string): Promise<{ jpeg: Buffer } | { error: string; isFinal: boolean }> {
    const { type, files } = findItem(this.#db, hash) ?? { type: 'photo' as const, files: [] }
    let failure = { error: 'The file is not where it was when it was scanned.', isFinal: false }
    for (const file of files) {
      if (isRaw(file.path)) {
        // The same content can have another name elsewhere.
        const format = extname(file.path).slice(1).toUpperCase()
        failure = { error: `Winnow can't show ${format} files yet.`, isFinal: true }
        continue
      }
      if (!(await isAsScanned(file))) continue
      if (type === 'photo' && file.size > MAX_PHOTO_BYTES) return { error: 'The file is too large.', isFinal: true }
      try {
        const { packagedResourcesPath } = this.#options
        const jpeg = await (kind === 'large'
          ? (this.#options.makeLargePicture ?? makeLargePicture)(file.path)
          : (this.#options.makeThumbnail ?? makeThumbnail)(file.path, type, packagedResourcesPath))
        // Else it can be the picture of another item.
        if (await isAsScanned(file)) return { jpeg }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (error instanceof FfmpegMissing) return { error: message, isFinal: false }
        // Not the file's fault if its drive was disconnected.
        if (await isAsScanned(file)) return { error: message, isFinal: true }
      }
    }
    return failure
  }

  #path(hash: string): string {
    return join(this.#folder, hash.slice(0, 2), `${hash}.jpg`)
  }

  /** Whether it is there now, whole: a crash halfway leaves only a temporary file. */
  async #store(hash: string, jpeg: Buffer): Promise<boolean> {
    const shard = join(this.#folder, hash.slice(0, 2))
    const temporary = join(shard, `${hash}.${randomUUID()}${TEMPORARY}`)
    try {
      // Someone may have deleted the cache. Its parent is not made: that is gone only if its drive is.
      for (const folder of [this.#folder, shard]) {
        await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
      }
      // The project was checked not to write in a source, but not what is in its cache.
      if ((await realpath(shard)) !== join(await realpath(this.#folder), hash.slice(0, 2))) {
        throw new Error(`${shard} is a link to another folder`)
      }
      await writeFile(temporary, jpeg, { flag: 'wx' })
      await rename(temporary, this.#path(hash))
      return true
    } catch (error) {
      console.error('A thumbnail could not be saved:', error)
      await rm(temporary, { force: true }).catch(() => {})
      return false
    }
  }

  #keepLarge(hash: string, jpeg: Buffer): void {
    this.#large.set(hash, jpeg)
    let bytes = [...this.#large.values()].reduce((sum, { length }) => sum + length, 0)
    for (const [oldest, { length }] of this.#large) {
      if (bytes <= LARGE_PICTURES_BYTES) break
      this.#large.delete(oldest)
      bytes -= length
    }
  }

  #saveErrors(): void {
    clearTimeout(this.#saveTimer)
    this.#saveTimer = undefined
    if (this.#stopped || this.#unsaved.size === 0) return
    const save = this.#db.prepare('UPDATE items SET thumbnail_error = ? WHERE hash = ?')
    try {
      this.#db.transaction(() => {
        for (const [hash, error] of this.#unsaved) save.run(error, hash)
      })()
      this.#unsaved.clear()
    } catch (error) {
      // The next ones are saved together with these. If there are none, they will be found out again.
      console.error('Why thumbnails could not be made could not be saved:', error)
    }
  }
}

function keyOf({ kind, hash }: Job): string {
  return `${kind}/${hash}`
}

function usesFileThreads({ type, files }: { type: MediaType; files: { path: string }[] }): boolean {
  return type === 'photo' && !files.some(({ path }) => /\.(hei[cf]|hif)$/i.test(path))
}
