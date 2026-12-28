import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { snapshot } from '../../scripts/fixtures/snapshot.ts'
import { Api } from './api'
import type { hashFile } from './hash-file'
import { Project, type ProjectOptions } from './project'
import { RecentProjects } from './recent-projects'

/** SQLite can wait seconds for a lock, and Windows runners in CI are sometimes 10 times slower than usual. */
vi.setConfig({ testTimeout: 60_000 })

/** Renaming a file to a name with this ending waits for `until`. */
const held = vi.hoisted(() => ({ ending: '', until: Promise.resolve(), waiting: 0 }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const files = await importOriginal<typeof import('node:fs/promises')>()
  const rename: typeof files.rename = async (from, to) => {
    if (held.ending && String(to).endsWith(held.ending)) {
      held.waiting += 1
      await held.until
    }
    return files.rename(from, to)
  }
  return { ...files, rename }
})

let root: string
let recentProjects: RecentProjects
let api: Api
/** What the user picks next. */
let picked: string[]
let release: () => void

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'winnow-api-')))
  picked = []
  recentProjects = new RecentProjects(join(root, 'projects.json'))
  release = () => {}
})

afterEach(async () => {
  release()
  vi.restoreAllMocks()
  held.ending = ''
  await api.dispose()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function start(projectOptions?: ProjectOptions): void {
  const makeThumbnail = () => Promise.resolve(Buffer.from('a thumbnail'))
  api = new Api({
    recentProjects,
    runDiagnostics: () => Promise.resolve([]),
    openLicenses: () => Promise.resolve(),
    pickFolder: () => Promise.resolve(picked.shift() ?? null),
    projectOptions: { makeThumbnail, ...projectOptions },
  })
}

/** Until `release` is called. */
function hold(ending: string): void {
  const { promise, resolve } = Promise.withResolvers<void>()
  Object.assign(held, { ending, until: promise, waiting: 0 })
  release = resolve
}

const isHolding = () => vi.waitFor(() => expect(held.waiting).toBeGreaterThan(0), 10_000)

function folder(name: string, ...files: string[]): string {
  mkdirSync(join(root, name))
  for (const file of files) writeFileSync(join(root, name, file), `the content of ${file}`)
  return join(root, name)
}

async function createProject(name = 'project'): Promise<string> {
  const path = folder(name)
  picked.push(path)
  await api.createProject()
  return path
}

async function addSource(...[name, ...files]: Parameters<typeof folder>): Promise<void> {
  picked.push(folder(name, ...files))
  await api.addSource()
}

/** What it rejects with. The work must go on for as long as something is held, also if a part of it has failed. */
async function failsOnceReleased(work: Promise<void>): Promise<string> {
  let message: string | undefined
  const settled = work.then(
    () => (message = 'It did not fail.'),
    (error: Error) => (message = error.message),
  )
  await delay(200)
  expect(message).toBeUndefined()
  release()
  return settled
}

const thumbnails = (project: string) => {
  return readdirSync(join(project, 'thumbs'), { recursive: true, encoding: 'utf8' }).filter((name) => name.includes('.'))
}

/** Lets the next project that is closed say that this failed. It is closed all the same. */
function failToClose(): void {
  const close = Object.getOwnPropertyDescriptor(Project.prototype, 'close')!.value as Project['close']
  vi.spyOn(Project.prototype, 'close').mockImplementationOnce(async function (this: Project) {
    await close.call(this)
    throw new Error('closing failed')
  })
}

/** A project with a scan that has read one of two files and not saved it, and that can't be saved. */
function scanThatCannotBeSaved() {
  const paused = Promise.withResolvers<void>()
  const scan: { signal?: AbortSignal; goOn: () => void } = { goOn: paused.resolve }
  const hash: typeof hashFile = async (path, signal) => {
    if (basename(path) === '2.jpg') {
      scan.signal = signal
      await paused.promise
    }
    return Buffer.from(basename(path)).toString('hex').padEnd(40, '0')
  }
  return {
    hash,
    lock: async (project: string) => {
      // Else what was read is saved every half a second.
      vi.spyOn(performance, 'now').mockReturnValue(0)
      await addSource('scanned', '1.jpg', '2.jpg')
      await vi.waitFor(async () => {
        expect((await api.getProject())!.sources.at(-1)!.scan).toMatchObject({ state: 'reading', doneFiles: 1 })
        expect(scan.signal).toBeDefined()
      }, 10_000)
      const other = new Database(join(project, 'winnow.db'))
      other.exec('BEGIN IMMEDIATE')
      return other
    },
    scan,
  }
}

test('closing stops the scan and waits for thumbnails, even if what was scanned cannot be saved', async () => {
  const { hash, lock, scan } = scanThatCannotBeSaved()
  start({ hashFile: hash })
  const project = await createProject()
  hold('.jpg')
  await addSource('photos', 'a.jpg')
  await isHolding()
  const other = await lock(project)

  expect(await failsOnceReleased(api.closeProject())).toContain('database is locked')
  other.close()
  const before = snapshot(project)
  expect(thumbnails(project)).toHaveLength(1)
  expect(thumbnails(project)[0]).toMatch(/\.jpg$/)
  expect(scan.signal!.aborted).toBe(true)
  scan.goOn()
  await delay(200)
  expect(snapshot(project)).toEqual(before)
  expect(await api.getProject()).toBeNull()
  expect(await recentProjects.lastOpen()).toBeNull()

  // The scan goes on when the project is opened again.
  await api.openProject(project)
  await vi.waitFor(async () => {
    expect((await api.getProject())!.sources.map((source) => source.scan.state)).toEqual(['finished', 'finished'])
  }, 10_000)
  expect((await api.getProject())!.items).toBe(3)
})

test('a thumbnail that is being made is not saved after closing, even if what was scanned cannot be', async () => {
  const { hash, lock, scan } = scanThatCannotBeSaved()
  const made = Promise.withResolvers<Buffer>()
  const makeThumbnail = vi.fn(() => made.promise)
  start({ hashFile: hash, makeThumbnail })
  const project = await createProject()
  await addSource('photos', 'a.jpg')
  await vi.waitFor(() => expect(makeThumbnail).toHaveBeenCalled(), 10_000)
  const other = await lock(project)

  await expect(api.closeProject()).rejects.toThrow('database is locked')
  other.close()
  const before = snapshot(project)
  made.resolve(Buffer.from('a thumbnail'))
  scan.goOn()
  await delay(200)
  expect(snapshot(project)).toEqual(before)
  expect(thumbnails(project)).toEqual([])
})

test('closing waits for thumbnails, even if the recent projects cannot be saved', async () => {
  start()
  const project = await createProject()
  hold('.jpg')
  await addSource('photos', 'a.jpg')
  await isHolding()
  mkdirSync(join(root, 'projects.json.tmp'))

  expect(await failsOnceReleased(api.closeProject())).toContain('projects.json.tmp')
  expect(thumbnails(project)).toHaveLength(1)
  expect(thumbnails(project)[0]).toMatch(/\.jpg$/)
  rmSync(join(root, 'projects.json.tmp'), { recursive: true })
})

test('quitting waits for the recent projects, even if the project could not be closed well', async () => {
  start()
  await createProject()
  hold('projects.json')
  failToClose()
  const closed = expect(api.closeProject()).rejects.toThrow('closing failed')

  expect(await failsOnceReleased(api.dispose())).toBe('closing failed')
  expect(await recentProjects.lastOpen()).toBeNull()
  await closed
})

test('quitting waits for each project that was closed, even if another one could not be closed well', async () => {
  start()
  const first = await createProject('first')
  hold('.jpg')
  await addSource('photos', 'a.jpg')
  await isHolding()
  const opened = createProject('second')
  await vi.waitFor(async () => expect((await api.getProject())!.name).toBe('second'))
  failToClose()

  expect(await failsOnceReleased(api.dispose())).toBe('closing failed')
  expect(thumbnails(first)[0]).toMatch(/\.jpg$/)
  await opened
})

test('opening waits for the project before it, even if its own scans cannot be resumed', async () => {
  start()
  const first = await createProject('first')
  hold('.jpg')
  await addSource('photos', 'a.jpg')
  await isHolding()
  vi.spyOn(Project.prototype, 'resumeScans').mockImplementationOnce(() => {
    throw new Error('resuming failed')
  })

  const opened = createProject('second').then(() => {})
  expect(await failsOnceReleased(opened)).toBe('resuming failed')
  expect(thumbnails(first)[0]).toMatch(/\.jpg$/)
  expect(await recentProjects.lastOpen()).toBe(join(root, 'second'))
})
