// Writes what is staged into a folder that the user picked. Two things must never happen here: that anything of the user's
// is lost, in a source or anywhere else, and that the result differs from what the user decided without them knowing.
//
// So this only creates files and folders. It never deletes, replaces, moves or empties one, not even what it wrote itself:
// there is no way to be sure that a file is not the last copy of something. ESLint keeps such functions out of here. What
// is in the way is for the user to move, or they pick another folder.
import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { type FileHandle, link, lstat, mkdir, open, readdir, readFile, realpath } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { ExportObstacle, ExportProgress, ExportResult, UnreadableFile } from '../shared/api'
import { documentsOf, type KnownFile, type Plan, type PlannedFolder } from './export-plan'
import { hashOpenFile } from './hash-file'
import { IMPORT_GUIDE, importLog, unusablePath } from './import-guide'
import { openItemFile } from './item-files'
import { canonical, leadsInto, openInside } from './safe-files'
import { isSystemFile, walkFolder } from './source-folder'

export interface ExportOptions {
  /** Also where a hard link is possible. */
  copyExports?: boolean
}

const FILES_AT_ONCE = 4
/** What was asked of the disk can't be taken back. */
const STATS_AT_ONCE = 100
/** After as many, the drive is most likely gone. */
const MAX_FAILURES = 100
const MAX_EXAMPLES = 100
/** Some drives store times this much less exactly than others. */
const TIME_STEP_MS = 2000
/**
 * Two changes to a file within one step of the clock of its drive leave the same `ctime`. That is up to 16 ms on Windows,
 * and a second on some older drives. So a `ctime` only shows later changes once it is this old.
 */
const CTIME_STEP_MS = 2000
const BUFFER_BYTES = 1024 * 1024

interface FileState {
  size: number
  modifiedAt: number
}

/** A file, and where in the export it belongs. */
interface ExportFile {
  folder: PlannedFolder
  file: KnownFile
}

/** One that looks like it is there already. Whether it has the right content is only known once it was read. */
interface PresentFile extends ExportFile {
  /** Absolute. */
  path: string
}

/** A link that was made, and has to be read back. */
interface NewLink extends PresentFile {
  /** By `performance.now()`. The drive can have another clock than this computer. */
  madeAt: number
}

export interface CheckedExport {
  obstacles: ExportObstacle[]
  /** The path that the output folder really has. Empty if there is none yet. */
  root: string
  /** Of the folder that was looked at. Another one can be at its path later. */
  rootIdentity: string
  missing: ExportFile[]
  present: PresentFile[]
  /** Those of the files next to the folders that are missing, by name. */
  documents: Map<string, string>
  /** See `ExportCheck.plan`. */
  fingerprint: string
}

/** Compares a plan with what is in the sources now, and with what is in the output folder, if one is given. Only reads. */
export async function inspectExport(plan: Plan, output: string | null, writtenElsewhere: string[]): Promise<CheckedExport> {
  const obstacles: ExportObstacle[] = []
  for (const folder of plan.folders) obstacles.push(...(await sourceObstacles(folder)))

  const checked: CheckedExport = { obstacles, root: '', rootIdentity: '', missing: [], present: [], documents: new Map(), fingerprint: '' }
  if (output !== null) {
    const root = await canonical(output)
    const rootIdentity = await folderIdentity(root).catch(() => null)
    const obstacle =
      rootIdentity === null ? `${output} is not there. Pick another folder.` : await placeObstacle(plan, output, root, writtenElsewhere)
    // Else the folder may be the source itself, where everything is in its place.
    if (obstacle !== null) obstacles.push({ source: null, text: obstacle, files: [] })
    else {
      Object.assign(checked, { root, rootIdentity })
      await compareOutput(plan, checked)
    }
  }
  checked.fingerprint = fingerprint(plan, checked)
  return checked
}

function fingerprint(plan: Plan, { root }: CheckedExport): string {
  const hash = createHash('sha1')
  const add = (value: unknown) => hash.update(`${JSON.stringify(value)}\n`)
  add([root, plan.problems, plan.manifest])
  for (const { name, source, files } of plan.folders) {
    add([name, source])
    for (const file of files.values()) add(file)
  }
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

/**
 * Why nothing can be written to this folder, if anything stands against it. `root` is where it really is: that is the path
 * that the import commands get.
 */
async function placeObstacle({ folders }: Plan, output: string, root: string, writtenElsewhere: string[]): Promise<string | null> {
  const unusable = unusablePath(root)
  if (unusable) return `${output === root ? output : `${output} leads to ${root}, which`} can’t be used. ${unusable} Pick another folder.`
  const taken = [
    ...folders.map(({ source }) => ({ path: source.path, what: `the source “${source.label}”` })),
    ...writtenElsewhere.map((path) => ({ path, what: 'this project’s own folder' })),
  ]
  for (const { path, what } of taken) {
    if (await leadsInto(root, path)) return `${output} is in ${what}, and Winnow never exports there. Pick another folder.`
    if (await leadsInto(path, root)) return `${output} contains ${what}. Pick an empty folder.`
    for (const { name } of folders) {
      // It can be the same folder without any link, such as a drive that is mounted twice.
      if (await leadsInto(join(root, name), path)) return `${join(root, name)} leads to ${what}. Pick an empty folder.`
    }
  }
  return null
}

/**
 * Tells what is missing in the output folder. Whatever is there and doesn't look like a part of exactly this export is an
 * obstacle, whoever wrote it.
 */
async function compareOutput(plan: Plan, checked: CheckedExport): Promise<void> {
  const { root, missing, present, documents, obstacles } = checked
  const { unexpected, names } = await listRoot(plan, root)
  for (const [name, text] of documentsOf(plan, root)) {
    if (!names.has(name)) documents.set(name, text)
    else if ((await readFile(join(root, name), 'utf8')) !== text) unexpected.push(name)
  }
  for (const folder of plan.folders) {
    const target = join(root, folder.name)
    const { files: found, others }: Listing = names.has(folder.name) ? await listFiles(target) : { files: new Map(), others: [] }
    unexpected.push(...others.map((path) => `${folder.name}/${path}`))
    const inPlace = new Set<KnownFile>()
    const find = finder(folder.files)
    for (const [path, state] of found) {
      if (isSystemFile(path)) continue
      const file = find(path)
      if (file && isAlike(state, file)) {
        inPlace.add(file)
        present.push({ path: join(target, path), folder, file })
      } else {
        unexpected.push(`${folder.name}/${path}`)
      }
    }
    for (const file of folder.files.values()) if (!inPlace.has(file)) missing.push({ folder, file })
  }
  if (unexpected.length > 0) {
    const isOne = unexpected.length === 1
    const what = isOne ? 'something that is' : `${unexpected.length.toLocaleString('en-US')} things that are`
    obstacles.push({
      source: null,
      text:
        `${root} has ${what} not part of this export. ${isOne ? 'It' : 'They'} can be yours, or from an export that was different or was interrupted. ` +
        'Winnow never deletes or replaces anything there. Pick an empty folder.',
      files: unexpected.sort().slice(0, MAX_EXAMPLES),
    })
  } else if (names.has(IMPORT_GUIDE) && missing.length > 0) {
    // Its instructions would be about a folder that isn't complete, and they can't be taken away until it is.
    obstacles.push({
      source: null,
      text: `${root} has an earlier export, but some of its files are gone. Pick an empty folder.`,
      files: missing.slice(0, MAX_EXAMPLES).map(({ folder, file }) => `${folder.name}/${file.path}`),
    })
  }
}

/** What is directly in the output folder: the names that an export has too, and those of everything else. */
async function listRoot(plan: Plan, root: string): Promise<{ names: Set<string>; unexpected: string[] }> {
  const folders = new Set(plan.folders.map(({ name }) => name))
  const documents = new Set(documentsOf(plan, root).keys())
  // Those that the commands of this export write.
  const logs = new Set(plan.folders.map(({ name }) => importLog(name)))
  const names = new Set<string>()
  const unexpected: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const name = entry.name.normalize()
    if (entry.isDirectory() ? folders.has(name) : entry.isFile() && documents.has(name)) names.add(name)
    else if (!entry.isFile() || !(isSystemFile(name) || logs.has(name))) unexpected.push(entry.name)
  }
  return { names, unexpected }
}

/** Some systems store `é` as two characters, whatever they were given. */
function finder(files: Map<string, KnownFile>): (path: string) => KnownFile | undefined {
  const normalized = new Map([...files.values()].map((file) => [file.path.normalize(), file]))
  return (path) => files.get(path) ?? normalized.get(path.normalize())
}

/** Whether it can be the same file, or a copy of it. That says nothing about its content. */
function isAlike(state: FileState, { size, modifiedAt }: KnownFile): boolean {
  return state.size === size && Math.abs(state.modifiedAt - modifiedAt) <= TIME_STEP_MS
}

/** After this, nothing else may be written. */
class ExportStopped extends Error {}

/**
 * Carries out what `inspectExport` found, which must have no obstacles. It reads all of the photos and videos again: only
 * their hash tells that they are what was reviewed, because a file can be replaced by one with the same size and time.
 *
 * `IMPORT.md` is written last, once the folders were listed again and have exactly what they should.
 */
export async function carryOut(
  plan: Plan,
  { root, rootIdentity, missing, present, documents }: CheckedExport,
  { copyExports = false }: ExportOptions,
  signal: AbortSignal,
  onProgress: (progress: ExportProgress) => void,
): Promise<ExportResult> {
  const failures: UnreadableFile[] = []
  const totalFiles = missing.length + present.length
  let doneFiles = 0
  let isStopped = false
  const forEach = async <T extends ExportFile>(files: T[], act: (item: T) => Promise<void>) => {
    const queue = files.values()
    const work = async () => {
      for (const item of queue) {
        signal.throwIfAborted()
        if (isStopped || failures.length >= MAX_FAILURES) return
        try {
          await act(item)
        } catch (error) {
          signal.throwIfAborted()
          isStopped ||= error instanceof ExportStopped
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
  const folders = new OutputFolders(root, rootIdentity)
  /** The files that have the right content, as they were then. Those that are not in here are read again in the end. */
  const good = new Map<KnownFile, BigIntStats>()
  const check = async (item: PresentFile) => {
    const startedAt = Date.now()
    const state = await checkContent(item, signal)
    if (startedAt - Number(state.ctimeMs) > CTIME_STEP_MS) good.set(item.file, state)
  }
  /** Oldest first. */
  const newLinks: NewLink[] = []
  /** Soon after they were made, because the system still has their content in memory then. */
  const readBack = async () => {
    while (newLinks[0] && performance.now() - newLinks[0].madeAt > CTIME_STEP_MS) {
      const item = newLinks.shift()!
      try {
        await check(item)
      } catch {
        // It is not in `good` then, and the end tells what is wrong with it.
        signal.throwIfAborted()
      }
    }
  }
  try {
    await forEach(present, check)
    if (failures.length > 0) return { state: 'incomplete', failures }

    // Also of a source without any file: its command needs one.
    for (const { name } of plan.folders) await folders.prepare(join(root, name))
    await forEach(missing, async (item) => {
      const path = join(root, item.folder.name, ...item.file.path.split('/'))
      const placed = await place(item, path, folders, copyExports, signal)
      if (placed) good.set(item.file, placed)
      else newLinks.push({ ...item, path, madeAt: performance.now() })
      await readBack()
    })
    if (failures.length === 0) failures.push(...(await verify(plan, folders, good, signal)))
    signal.throwIfAborted()
    if (failures.length > 0) return { state: 'incomplete', failures }

    for (const [name, text] of documents) {
      await folders.check(root)
      const document = await create(join(root, name))
      try {
        await document.writeFile(text)
      } finally {
        await document.close()
      }
    }
    return { state: 'finished', guide: join(root, IMPORT_GUIDE) }
  } catch (error) {
    if (signal.aborted) return { state: 'canceled' }
    throw error
  }
}

/**
 * The folders that files are created in. Any of them can be moved or replaced by a link at any time, also to a source, and
 * Node can only create a file by its path. So each is looked at again right before, and what is created never replaces
 * anything: if a folder is swapped just then, the worst is a new file in the wrong place, and the export stops.
 */
class OutputFolders {
  readonly root: string
  /** Which folder is at each path. */
  readonly #identities: Map<string, Promise<string>>

  constructor(root: string, identity: string) {
    this.root = root
    this.#identities = new Map([[root, Promise.resolve(identity)]])
  }

  /** Makes sure that there is this folder. One step at a time, each in a folder that was looked at. */
  async prepare(path: string): Promise<void> {
    if (!this.#identities.has(path)) this.#identities.set(path, this.#make(path))
    await this.check(path)
  }

  async #make(path: string): Promise<string> {
    await this.prepare(dirname(path))
    try {
      await mkdir(path)
    } catch (error) {
      if (!isExistsError(error)) throw error
    }
    return folderIdentity(path)
  }

  /** Rejects unless the path still has that folder, without a link on the way. */
  async check(path: string): Promise<void> {
    const known = await this.#identities.get(path)
    const now = await folderIdentity(path).catch(() => null)
    const real = await realpath(path).catch(() => null)
    // Some systems have another spelling for the names they were given.
    const isSamePath = real !== null && spelling(relative(this.root, real)) === spelling(relative(this.root, path))
    if (now !== known || !isSamePath) {
      throw new ExportStopped(`${path} was moved or replaced during the export. Pick an empty folder.`)
    }
  }
}

const spelling = (path: string) => path.normalize().toLowerCase()

/** Rejects if there is no folder, or a link to one. */
async function folderIdentity(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw new Error(`${path} is not a folder.`)
  return `${info.dev}/${info.ino}`
}

/** Rejects unless the file in the output folder has the content it should. Returns how it was then. */
async function checkContent({ path, folder, file }: PresentFile, signal: AbortSignal): Promise<BigIntStats> {
  const handle = await openInside(dirname(path), path)
  if (!handle) throw new Error('The file in the output folder can’t be opened.')
  try {
    const before = await handle.stat({ bigint: true })
    const wanted = file.hash ?? (await hashOriginal(folder, file, before, signal))
    if (wanted !== null && (await hashOpenFile(handle, signal)) !== wanted) {
      throw new Error('The file in the output folder has another content. Pick an empty folder.')
    }
    const after = await handle.stat({ bigint: true })
    if (!isUntouched(before, after)) throw new Error('The file in the output folder was changed while it was read.')
    return after
  } finally {
    await handle.close()
  }
}

/** Null if `other` is a link to the same file, which then has the same content. */
async function hashOriginal(folder: PlannedFolder, file: KnownFile, other: BigIntStats, signal: AbortSignal): Promise<string | null> {
  const handle = await openOriginal(folder, file)
  try {
    return isSameFile(other, await handle.stat({ bigint: true })) ? null : await hashOpenFile(handle, signal)
  } finally {
    await handle.close()
  }
}

/** Rejects unless it has the size and time that it had when it was scanned. */
function openOriginal({ source }: PlannedFolder, { path, size, modifiedAt }: KnownFile): Promise<FileHandle> {
  return openItemFile({ root: source.path, path: join(source.path, ...path.split('/')), size, modifiedAt })
}

/** Whether nothing was done to a file. Its `ctime` also changes if something sets its other times, or links it. */
function isUntouched(before: BigIntStats, now: BigIntStats): boolean {
  return isSameFile(before, now) && before.ctimeNs === now.ctimeNs
}

function isSameFile(before: BigIntStats, now: BigIntStats): boolean {
  return before.dev === now.dev && before.ino === now.ino && before.size === now.size && before.mtimeNs === now.mtimeNs
}

/**
 * Creates one file of the export, where there must be nothing yet. Returns how it was when it was known to be right. Null
 * for a link that has to be read back: linking a file sets its `ctime`, which hides whether it was changed just before.
 */
async function place(
  { folder, file }: ExportFile,
  path: string,
  folders: OutputFolders,
  copyExports: boolean,
  signal: AbortSignal,
): Promise<BigIntStats | null> {
  const handle = await openOriginal(folder, file)
  try {
    const before = await handle.stat({ bigint: true })
    // Before anything is created, because it would stay there. A copy is read back too.
    if (file.hash !== null && (await hashOpenFile(handle, signal)) !== file.hash) throw new Error(NOT_AS_SCANNED)
    const after = await handle.stat({ bigint: true })
    if (!isSameFile(before, after)) throw new Error(NOT_AS_SCANNED)

    signal.throwIfAborted()
    const parent = dirname(path)
    await folders.prepare(parent)
    if (!copyExports && after.dev === (await lstat(parent, { bigint: true })).dev) {
      if (await tryLink(join(folder.source.path, ...file.path.split('/')), path)) {
        const linked = await lstat(path, { bigint: true })
        // It is made by the path of the file, where there can be another one by now.
        if (!isSameFile(after, linked)) throw new ExportStopped(`${NOT_AS_SCANNED} ${LEFT_BEHIND}`)
        await folders.check(parent)
        // Metadata has no hash to compare.
        return file.hash === null && isUntouched(before, after) ? linked : null
      }
      await folders.check(parent)
    }
    return await copy(handle, file, path, () => folders.check(parent))
  } finally {
    await handle.close()
  }
}

const NOT_AS_SCANNED = 'Its content is not what was scanned. Rescan the source.'
const LEFT_BEHIND = 'What is in the output folder now is not the right file. Delete it, or pick an empty folder.'
const NAME_TAKEN = 'There is another file with this name, or one that only differs in case.'

/** Opens a new file to write it. Rejects if there is anything at its path, be it a link. */
async function create(path: string): Promise<FileHandle> {
  try {
    return await open(path, 'wx+')
  } catch (error) {
    throw isExistsError(error) ? new Error(NAME_TAKEN, { cause: error }) : error
  }
}

/** False if that isn't possible, as on a drive that has no hard links. */
async function tryLink(original: string, path: string): Promise<boolean> {
  try {
    await link(original, path)
    return true
  } catch (error) {
    if (isExistsError(error)) throw new Error(NAME_TAKEN, { cause: error })
    return false
  }
}

/**
 * Writes right to where the file belongs, because moving it there could replace another one. So a copy that was begun has
 * to be completed, also if the export is canceled. If it can't be, the export stops, so that at most a few are left.
 */
async function copy(original: FileHandle, file: KnownFile, path: string, checkFolder: () => Promise<void>): Promise<BigIntStats> {
  const target = await create(path)
  try {
    // An empty file is all that can have ended up elsewhere.
    await checkFolder()
    // Not a stream to the target: one that leaves it open never says that it is done.
    for await (const chunk of original.createReadStream({ start: 0, autoClose: false, highWaterMark: BUFFER_BYTES })) {
      await target.writeFile(chunk as Buffer)
    }
    const { size, atimeMs, mtimeMs } = await original.stat()
    await target.utimes(atimeMs / 1000, mtimeMs / 1000)
    const never = new AbortController().signal
    // Read back from the copy, so that this is about what is there now.
    const [written, wanted] = [await hashOpenFile(target, never), file.hash ?? (await hashOpenFile(original, never))]
    if (size !== file.size || Math.floor(mtimeMs) !== file.modifiedAt || written !== wanted) throw new Error(NOT_AS_SCANNED)
    return await target.stat({ bigint: true })
  } catch (error) {
    throw new ExportStopped(`${messageOf(error).replace(/\.?$/, '.')} ${LEFT_BEHIND}`, { cause: error })
  } finally {
    await target.close()
  }
}

/** Lists the output folder again. Returns what is missing in it, too much, or not as it should be. */
async function verify(
  plan: Plan,
  folders: OutputFolders,
  good: Map<KnownFile, BigIntStats>,
  signal: AbortSignal,
): Promise<UnreadableFile[]> {
  const failures: UnreadableFile[] = []
  await folders.check(folders.root)
  for (const path of (await listRoot(plan, folders.root)).unexpected) failures.push({ path, error: 'It does not belong here.' })
  for (const folder of plan.folders) {
    const { name, files } = folder
    const target = join(folders.root, name)
    await folders.check(target)
    const { files: found, others } = await listFiles(target)
    const find = finder(files)
    const missing = new Set(files.values())
    const fail = (path: string, error: string) => failures.push({ path: `${name}/${path}`, error })
    for (const path of others) fail(path, 'It is a link, and not from Winnow.')
    for (const [relativePath, state] of found) {
      if (isSystemFile(relativePath)) continue
      signal.throwIfAborted()
      const file = find(relativePath)
      if (!file) {
        fail(relativePath, 'It does not belong here.')
        continue
      }
      missing.delete(file)
      const path = join(target, relativePath)
      const before = good.get(file)
      try {
        if (!isAlike(state, file)) throw new Error('It is not as it was in the source.')
        if (!before || !isUntouched(before, await lstat(path, { bigint: true }))) await checkContent({ path, folder, file }, signal)
      } catch (error) {
        signal.throwIfAborted()
        fail(relativePath, messageOf(error))
      }
    }
    for (const { path } of missing) fail(path, 'It is not there.')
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

function isExistsError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
