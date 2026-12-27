// Writes what is staged into a folder that the user picked. Two things must never happen here: that anything in a source
// changes, and that the result differs from what the user decided without them knowing.
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { link, lstat, mkdir, readFile, realpath, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { ExportObstacle, ExportProgress, ExportResult, UnreadableFile } from '../shared/api'
import { documentsOf, type KnownFile, MANIFEST_HEADER, type Plan, type PlannedFolder } from './export-plan'
import { hashFile } from './hash-file'
import { GUIDE_START, IMPORT_GUIDE, MANIFEST, unusablePath } from './import-guide'
import { openItemFile } from './item-files'
import { canonical, isWithin, leadsInto } from './safe-files'
import { isSystemFile, walkFolder } from './source-folder'

export interface ExportOptions {
  /** Also where a hard link is possible. */
  copyExports?: boolean
}

/** Where copies are until they are complete. In the output folder, because only there a file can be moved in one step. */
const PARTIAL = '.winnow-partial'
const FILES_AT_ONCE = 4
/** What was asked of the disk can't be taken back. */
const STATS_AT_ONCE = 100
/** After as many, the drive is most likely full or gone. */
const MAX_FAILURES = 100
const MAX_EXAMPLES = 100
/** Some drives store times this much less exactly than others. */
const TIME_STEP_MS = 2000

interface FileState {
  size: number
  modifiedAt: number
}

/** A file that is in the output folder already. */
interface PresentFile {
  /** Absolute. */
  path: string
  folder: PlannedFolder
  file: KnownFile
  /** Its time is only about that of the source's file, so its content has to be compared. */
  isUnsure: boolean
}

export interface CheckedExport {
  obstacles: ExportObstacle[]
  /** The path that the output folder really has. Empty if there is none yet. */
  root: string
  missing: { folder: PlannedFolder; file: KnownFile }[]
  present: PresentFile[]
  /** Copies of files that no longer belong in the export. */
  leftovers: PresentFile[]
  /** Those of the files next to the folders that are not up to date, by name. */
  documents: Map<string, string>
  /** See `ExportCheck.plan`. */
  fingerprint: string
}

/** Compares a plan with what is in the sources now, and with what is in the output folder, if one is given. Only reads. */
export async function inspectExport(plan: Plan, output: string | null, writtenElsewhere: string[]): Promise<CheckedExport> {
  const obstacles: ExportObstacle[] = []
  for (const folder of plan.folders) obstacles.push(...(await sourceObstacles(folder)))

  const checked: CheckedExport = {
    obstacles,
    root: '',
    missing: [],
    present: [],
    leftovers: [],
    documents: new Map(),
    fingerprint: '',
  }
  if (output !== null) {
    const places = await placeObstacles(plan, output, writtenElsewhere)
    obstacles.push(...places)
    // Else the folder may be the source itself, where everything is in its place.
    if (places.length === 0) {
      checked.root = await canonical(output)
      for (const folder of plan.folders) await compareFolder(folder, checked)
      await compareDocuments(plan, checked)
    }
  }
  checked.fingerprint = fingerprint(plan, checked)
  return checked
}

function fingerprint(plan: Plan, { root, leftovers }: CheckedExport): string {
  const hash = createHash('sha1')
  const add = (value: unknown) => hash.update(`${JSON.stringify(value)}\n`)
  add([root, plan.problems, plan.manifest])
  for (const { name, source, files } of plan.folders) {
    add([name, source])
    for (const file of files.values()) add(file)
  }
  for (const { path } of leftovers) add(path)
  return hash.digest('hex')
}

/**
 * What is different in a source since it was scanned. The user decided about what was there then, and only a scan can tell
 * what a new metadata file says.
 */
async function sourceObstacles({ source, known }: PlannedFolder): Promise<ExportObstacle[]> {
  const { label, path: root } = source
  const obstacle = (text: string, files: string[] = []) => [{ source: label, text, files: files.slice(0, MAX_EXAMPLES) }]
  if (!(await isFolder(root))) {
    return obstacle('Its folder is not there. Connect its drive, or re-point the source to where the folder is now.')
  }
  let found: Listing
  try {
    found = await listFiles(root)
  } catch (error) {
    return obstacle(`Its folder could not be read: ${messageOf(error)}`)
  }
  const isSame = (now: FileState | undefined, { size, modifiedAt }: KnownFile) =>
    now?.size === size && Math.floor(now.modifiedAt) === modifiedAt
  const changed = [
    ...[...known.values()].filter((file) => !isSame(found.files.get(file.path), file)).map(({ path }) => path),
    ...[...found.files.keys()].filter((path) => !known.has(path)),
  ].filter((path) => !isSystemFile(path))
  if (changed.length === 0) return []
  const files = changed.length === 1 ? '1 file was' : `${changed.length.toLocaleString('en-US')} files were`
  return obstacle(`${files} added, changed or removed since it was scanned. Rescan it, and review what is new.`, changed.sort())
}

/** Why nothing can be written to this folder. */
async function placeObstacles({ folders }: Plan, output: string, writtenElsewhere: string[]): Promise<ExportObstacle[]> {
  const obstacle = (text: string) => [{ source: null, text, files: [] }]
  if (!(await isFolder(output))) return obstacle(`${output} is not there. Pick another folder.`)
  const unusable = unusablePath(output)
  if (unusable) return obstacle(`${output} can’t be used. ${unusable} Pick another folder.`)
  for (const { source } of folders) {
    if (await leadsInto(output, source.path)) {
      return obstacle(`${output} is in the source “${source.label}”, and Winnow never writes there. Pick another folder.`)
    }
  }
  for (const path of writtenElsewhere) {
    if (await leadsInto(output, path)) return obstacle(`${output} is in this project’s own folder. Pick another folder.`)
  }
  for (const { name } of folders) {
    const target = join(output, name)
    const info = await lstat(target).catch(() => null)
    if (info && !info.isDirectory()) return obstacle(`${target} is in the way: it is not a folder. Pick another folder.`)
    for (const path of [...folders.map(({ source }) => source.path), ...writtenElsewhere]) {
      if ((await leadsInto(target, path)) || (await leadsInto(path, target))) {
        return obstacle(`${target} is where Winnow would write, and ${path} is already there. Pick another folder.`)
      }
    }
  }
  return []
}

/**
 * Tells what is missing in the folder of a source, and what is too much. Whatever isn't certainly a copy of a file that
 * the source still has is an obstacle: Winnow didn't write it, or the only copy may be this one.
 */
async function compareFolder(folder: PlannedFolder, checked: CheckedExport): Promise<void> {
  const { files, known, name } = folder
  const target = join(checked.root, name)
  const { files: found, others }: Listing = (await isFolder(target)) ? await listFiles(target) : { files: new Map(), others: [] }
  const foreign = [...others]
  const inPlace = new Set<KnownFile>()
  const find = finder(known)
  for (const [path, state] of found) {
    if (isSystemFile(path)) continue
    const file = find(path)
    const likeness = file && compare(state, file)
    if (!file || !likeness) {
      foreign.push(path)
      continue
    }
    const present: PresentFile = { path: join(target, path), folder, file, isUnsure: likeness === 'similar' }
    if (files.has(file.path)) {
      inPlace.add(file)
      checked.present.push(present)
    } else {
      checked.leftovers.push(present)
    }
  }
  for (const file of files.values()) if (!inPlace.has(file)) checked.missing.push({ folder, file })
  if (foreign.length === 0) return
  checked.obstacles.push({
    source: null,
    text:
      `${target} has ${foreign.length === 1 ? 'a file that is' : `${foreign.length.toLocaleString('en-US')} files that are`} ` +
      'not a copy of what the source has now. Move or delete that folder, or pick another one.',
    files: foreign.sort().slice(0, MAX_EXAMPLES),
  })
}

/** Some systems store `é` as two characters, whatever they were given. */
function finder(files: Map<string, KnownFile>): (path: string) => KnownFile | undefined {
  const normalized = new Map([...files.values()].map((file) => [file.path.normalize(), file]))
  return (path) => files.get(path) ?? normalized.get(path.normalize())
}

/** Null if this can't be the same file, nor a copy of it. */
function compare(state: FileState, { size, modifiedAt }: KnownFile): 'same' | 'similar' | null {
  const difference = Math.abs(state.modifiedAt - modifiedAt)
  if (state.size !== size || difference > TIME_STEP_MS) return null
  return difference < 2 ? 'same' : 'similar'
}

async function compareDocuments(plan: Plan, checked: CheckedExport): Promise<void> {
  for (const [name, text] of documentsOf(plan, checked.root)) {
    const path = join(checked.root, name)
    const info = await lstat(path).catch(() => null)
    const present = info?.isFile() ? await readFile(path, 'utf8') : null
    if (present === text) continue
    checked.documents.set(name, text)
    if (info && !present?.startsWith(name === MANIFEST ? MANIFEST_HEADER : GUIDE_START)) {
      checked.obstacles.push({ source: null, text: `${path} is not from Winnow. Move it, or pick another folder.`, files: [] })
    }
  }
}

/**
 * Carries out what `inspectExport` found, which must have no obstacles. Every file is looked at again when its turn comes.
 *
 * `IMPORT.md` is only there while the export is complete. It is deleted before anything else changes, and written once the
 * folders were listed again and have exactly what they should.
 */
export async function carryOut(
  plan: Plan,
  { root, missing, present, leftovers, documents }: CheckedExport,
  { copyExports = false }: ExportOptions,
  signal: AbortSignal,
  onProgress: (progress: ExportProgress) => void,
): Promise<ExportResult> {
  const unsure = present.filter(({ isUnsure }) => isUnsure)
  const guide = join(root, IMPORT_GUIDE)
  const failures: UnreadableFile[] = []
  const totalFiles = missing.length + present.length + leftovers.length
  let doneFiles = present.length - unsure.length
  const forEach = async <T extends { folder: PlannedFolder; file: KnownFile }>(files: T[], act: (item: T) => Promise<void>) => {
    const queue = files.values()
    const work = async () => {
      for (const item of queue) {
        signal.throwIfAborted()
        if (failures.length >= MAX_FAILURES) return
        try {
          await act(item)
        } catch (error) {
          signal.throwIfAborted()
          failures.push({ path: `${item.folder.name}/${item.file.path}`, error: messageOf(error) })
        }
        doneFiles += 1
        onProgress({ doneFiles, totalFiles })
      }
    }
    // Not `Promise.all`: none may go on after this has ended.
    const results = await Promise.allSettled(Array.from({ length: FILES_AT_ONCE }, work))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  onProgress({ doneFiles, totalFiles })
  const partial = join(root, PARTIAL)
  try {
    await forEach(unsure, (item) => checkContent(item, signal))
    if (failures.length + missing.length + leftovers.length + documents.size === 0) return { state: 'finished', guide }

    for (const name of documentsOf(plan, root).keys()) await rm(join(root, name), { force: true })
    // From an export that was interrupted.
    await rm(partial, { recursive: true, force: true, maxRetries: 5 })
    await mkdir(partial)

    const prepareFolder = folderMaker()
    await forEach(leftovers, async (item) => {
      await prepareFolder(dirname(item.path), join(root, item.folder.name))
      if (item.isUnsure) await checkContent(item, signal)
      await unlink(item.path)
    })
    await forEach(missing, async ({ folder, file }) => {
      const target = join(root, folder.name)
      const path = join(target, ...file.path.split('/'))
      await prepareFolder(dirname(path), target)
      await place(folder.source.path, file, path, { copyExports, partial, signal })
    })
    if (failures.length === 0) failures.push(...(await verify(plan, root)))
    signal.throwIfAborted()
    if (failures.length > 0) return { state: 'incomplete', failures }

    // `wx`: never through a link that appeared there meanwhile.
    for (const [name, text] of documentsOf(plan, root)) await writeFile(join(root, name), text, { flag: 'wx' })
    return { state: 'finished', guide }
  } catch (error) {
    if (signal.aborted) return { state: 'canceled' }
    throw error
  } finally {
    // It may be on a drive that is gone.
    await rm(partial, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

/** Rejects unless the two files have the same content. */
async function checkContent({ path, folder, file }: PresentFile, signal: AbortSignal): Promise<void> {
  const there = await hashFile(path, signal)
  const original = file.hash ?? (await hashFile(join(folder.source.path, file.path), signal))
  if (there !== original) throw new Error('The file in the output folder has another content. Move or delete it.')
}

/** Makes the folders that files are in or go in. Rejects if one leads out of `target`, be it by a link that someone put there. */
function folderMaker(): (path: string, target: string) => Promise<void> {
  const made = new Map<string, Promise<void>>()
  return (path, target) => {
    const make = async () => {
      await mkdir(path, { recursive: true })
      if (!isWithin(await realpath(path), await realpath(target))) throw new Error(`${path} leads to another folder.`)
    }
    if (!made.has(path)) made.set(path, make())
    return made.get(path)!
  }
}

interface PlaceOptions {
  copyExports: boolean
  partial: string
  signal: AbortSignal
}

/** Puts one file of a source at `path`, where there must be nothing yet. */
async function place(root: string, file: KnownFile, path: string, { copyExports, partial, signal }: PlaceOptions): Promise<void> {
  const original = join(root, ...file.path.split('/'))
  // Rejects unless it is still the file that was scanned.
  const handle = await openItemFile({ root, path: original, size: file.size, modifiedAt: file.modifiedAt })
  try {
    if (!copyExports && (await tryLink(original, path, await handle.stat({ bigint: true })))) return

    const copy = join(partial, randomUUID())
    await pipeline(handle.createReadStream({ start: 0, autoClose: false, highWaterMark: 1024 * 1024 }), createWriteStream(copy, { flags: 'wx' }), { signal })
    const { size, atimeMs, mtimeMs } = await handle.stat()
    // Read back from the copy, so that this is about what is there now.
    const isSame = file.hash === null ? (await lstat(copy)).size === file.size : (await hashFile(copy, signal)) === file.hash
    if (size !== file.size || Math.floor(mtimeMs) !== file.modifiedAt || !isSame) {
      throw new Error('Its content is not what was scanned. Rescan the source.')
    }
    await utimes(copy, atimeMs / 1000, mtimeMs / 1000)
    if (await exists(path)) throw new Error('There is another file with this name, or one that only differs in case.')
    await rename(copy, path)
  } finally {
    await handle.close()
  }
}

/**
 * False if that isn't possible, as on another drive or on one that has no hard links. It is made by the path of the file,
 * so what is linked can be another one than was opened. Then the link is removed again.
 */
async function tryLink(original: string, path: string, opened: { dev: bigint; ino: bigint }): Promise<boolean> {
  try {
    await link(original, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('There is another file with this name, or one that only differs in case.', { cause: error })
    }
    return false
  }
  const linked = await lstat(path, { bigint: true })
  if (linked.dev === opened.dev && linked.ino === opened.ino) return true
  await unlink(path)
  return false
}

/** Lists the output folder again. Returns what is missing in it, too much, or not as it should be. */
async function verify({ folders }: Plan, root: string): Promise<UnreadableFile[]> {
  const failures: UnreadableFile[] = []
  for (const { name, files } of folders) {
    const target = join(root, name)
    // A source without any file has no folder yet, and its command needs one.
    await mkdir(target, { recursive: true })
    const { files: found, others } = await listFiles(target)
    const find = finder(files)
    const missing = new Set(files.values())
    const fail = (path: string, error: string) => failures.push({ path: `${name}/${path}`, error })
    for (const path of others) fail(path, 'It is a link, and not from Winnow.')
    for (const [path, state] of found) {
      if (isSystemFile(path)) continue
      const file = find(path)
      if (!file) fail(path, 'It does not belong here.')
      else if (compare(state, file)) missing.delete(file)
    }
    for (const { path } of missing) fail(path, 'It is not there, or not as it was in the source.')
  }
  return failures.slice(0, MAX_FAILURES)
}

interface Listing {
  /** By path, relative to the folder and with forward slashes. */
  files: Map<string, FileState>
  /** The paths of what is neither a file nor a folder, such as links. */
  others: string[]
}

async function listFiles(root: string): Promise<Listing> {
  const files: Listing['files'] = new Map()
  const others: string[] = []
  const pathOf = (path: string) => relative(root, path).replaceAll(sep, '/')
  for await (const { path: folder, fileNames, otherNames } of walkFolder(root)) {
    others.push(...otherNames.map((name) => pathOf(join(folder, name))))
    for (let start = 0; start < fileNames.length; start += STATS_AT_ONCE) {
      const names = fileNames.slice(start, start + STATS_AT_ONCE)
      const listed = await Promise.all(names.map((name) => lstat(join(folder, name))))
      for (const [index, { size, mtimeMs }] of listed.entries()) {
        files.set(pathOf(join(folder, names[index]!)), { size, modifiedAt: mtimeMs })
      }
    }
  }
  return { files, others }
}

async function isFolder(path: string): Promise<boolean> {
  return (await lstat(await canonical(path)).catch(() => null))?.isDirectory() ?? false
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
