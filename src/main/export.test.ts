import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { Expected, ExpectedItem } from '../../scripts/fixtures/expected.ts'
import { generateFixtures } from '../../scripts/fixtures/generate.ts'
import { snapshot } from '../../scripts/fixtures/snapshot.ts'
import type { Decision, ExportCheck, ExportProgress } from '../shared/api'
import { carryOut, inspectExport } from './export'
import { folderNames, planExport } from './export-plan'
import { importGuide } from './import-guide'
import { Project, type ProjectOptions } from './project'
import { decide, undo } from './review'

const { beforeLink } = vi.hoisted(() => ({ beforeLink: { act: () => {} } }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const link: typeof real.link = (original, path) => {
    beforeLink.act()
    return real.link(original, path)
  }
  return { ...real, link }
})

// Scans wait for disk writes, which can take long on Windows CI.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const EXCLUDING = ['trashed', 'partner-shared', 'hidden', 'deleted']
let generated: string
let expected: Expected
let root: string
let project: Project
/** Where the export goes. */
let output: string

beforeAll(async () => {
  generated = mkdtempSync(join(tmpdir(), 'winnow-export-fixtures-'))
  ;({ expected } = await generateFixtures(generated))
  return () => rmSync(generated, { recursive: true, force: true, maxRetries: 5 })
})

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'winnow-export-')))
  output = join(root, 'output')
  mkdirSync(output)
  mkdirSync(join(root, 'project'))
  project = await Project.create(join(root, 'project'))
})

afterEach(async () => {
  beforeLink.act = () => {}
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

async function reopen(options: ProjectOptions): Promise<void> {
  await project.close()
  project = await Project.open(project.path, options)
}

function folder(name: string, files: Record<string, string>): string {
  const dir = join(root, name)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

async function scan(id: number, state = 'finished'): Promise<void> {
  project.scan(id)
  await vi.waitFor(async () => {
    const { sources } = await project.info()
    expect(sources.find((source) => source.id === id)!.scan.state).toBe(state)
  }, 30_000)
}

async function addAndScan(path: string): Promise<number> {
  const id = await project.addSource(path)
  await scan(id)
  return id
}

/** Copies of the fixtures' sources, all in the project. */
async function addFixtures(): Promise<void> {
  for (const { name } of expected.sources) {
    cpSync(join(generated, name), join(root, 'sources', name), { recursive: true, preserveTimestamps: true })
    await addAndScan(join(root, 'sources', name))
  }
}

function decideOn(hashes: string[], decision: Decision): void {
  const wanted = new Set(hashes)
  decide(project.db, project.review({ kind: 'all' }).items.filter(({ hash }) => wanted.has(hash)), decision)
}

/** By the names of files. */
const stage = (...names: string[]) =>
  decideOn(project.review({ kind: 'all' }).items.filter(({ name }) => names.includes(name)).map(({ hash }) => hash), 'staged')

async function runExport(check?: ExportCheck, acceptProblems = false) {
  const { plan } = check ?? (await project.checkExport(output))
  return project.runExport(output, plan, acceptProblems)
}

/** Exports, and calls this with the progress each time. The export only goes on once it returns. */
async function runWith(onProgress: (progress: ExportProgress) => void, copyExports = false) {
  const plan = planExport(project.db, (await project.info()).sources)
  const checked = await inspectExport(plan, output, [])
  expect(checked.obstacles).toEqual([])
  return carryOut(plan, checked, { copyExports }, new AbortController().signal, onProgress)
}

/** Writes other content of the same length, and sets the time that the file had. */
function replaceUnnoticed(path: string, content: string): void {
  const { size, atime, mtime } = statSync(path)
  expect(content).toHaveLength(size)
  writeFileSync(path, content)
  utimesSync(path, atime, mtime)
}

/** Sets a time that every system stores exactly, so that it can be set again. */
function setTime(dir: string, ...names: string[]): void {
  for (const name of names) utimesSync(join(dir, name), 1_600_000_000, 1_600_000_000)
}

/** Picks another folder, which is empty. */
function pickAnother(): void {
  output = join(root, 'another')
  mkdirSync(output)
}

/** All files in a folder, with forward slashes. */
function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll(sep, '/'))
    .sort()
}

/** Those of the output folder that are in the folder of a source. */
const exported = () => filesIn(output).filter((path) => path.includes('/'))
const obstacles = async (path: string | null = output) => (await project.checkExport(path)).obstacles
const texts = async (path?: string) => (await obstacles(path)).map(({ text }) => text).join('\n')

const groupOf = ({ group, sha1 }: ExpectedItem) => group ?? sha1
const isExcluded = ({ flags }: ExpectedItem) => flags.some((flag) => EXCLUDING.includes(flag))

/** Stages every other group of the fixtures and discards half of the others. Returns the staged ones. */
function decideOnFixtures(): Set<string> {
  const groups = [...new Set(expected.items.map(groupOf))]
  const staged = groups.filter((_, index) => index % 2 === 0)
  decideOn(staged, 'staged')
  decideOn(groups.filter((_, index) => index % 4 === 1), 'discarded')
  return new Set(staged)
}

/** What the output folder should have, going by `expected.json` alone. */
function expectedFiles(staged: Set<string>, isIncluded: (item: ExpectedItem) => boolean): string[] {
  const media = new Set(expected.items.flatMap(({ locations }) => locations.map(({ source, path }) => `${source}/${path}`)))
  const wanted = expected.items.filter((item) => staged.has(groupOf(item)) && isIncluded(item))
  const others = expected.sources.flatMap(({ name }) => filesIn(join(generated, name)).map((path) => `${name}/${path}`))
  return [
    ...wanted.flatMap(({ locations }) => locations.map(({ source, path }) => `${source}/${path}`)),
    ...others.filter((path) => !media.has(path)),
  ].sort()
}

test('exports every file of what is staged and all metadata, and changes nothing in the sources', async () => {
  await addFixtures()
  // What its source excludes can only be decided about while it is included.
  project.setIncludeSourceExcluded(true)
  const staged = decideOnFixtures()
  decideOn(expected.items.filter(isExcluded).map(groupOf), 'staged')
  for (const item of expected.items.filter(isExcluded)) staged.add(groupOf(item))
  project.setIncludeSourceExcluded(false)
  const before = snapshot(join(root, 'sources'))

  const check = await project.checkExport(output)
  expect(check).toMatchObject({ obstacles: [], problems: [], finishedFiles: 0 })
  expect(check.counts.unreviewed).toBeGreaterThan(0)
  expect(await runExport(check)).toEqual({ state: 'finished', guide: join(output, 'IMPORT.md') })

  const files = expectedFiles(staged, (item) => !isExcluded(item))
  expect(exported()).toEqual(files)
  expect(filesIn(output).filter((path) => !path.includes('/'))).toEqual(['IMPORT.md', 'winnow-manifest.csv'])
  for (const path of files) {
    expect(readFileSync(join(output, path)).equals(readFileSync(join(generated, path))), path).toBe(true)
    // On the same drive, they are the same files.
    expect(statSync(join(output, path)).nlink, path).toBeGreaterThan(1)
  }
  expect(snapshot(join(root, 'sources'))).toEqual(before)

  // Again, with what the sources exclude. Nothing else changes.
  project.setIncludeSourceExcluded(true)
  const first = snapshot(output)
  expect(await texts()).toContain('Pick an empty folder')
  await expect(runExport()).rejects.toThrow('not part of this export')
  expect(snapshot(output)).toEqual(first)
  pickAnother()
  expect(await runExport()).toMatchObject({ state: 'finished' })
  expect(exported()).toEqual(expectedFiles(staged, () => true))
  expect(exported().length).toBeGreaterThan(files.length)
  expect(snapshot(join(root, 'sources'))).toEqual(before)
})

test('the manifest has every photo and video at every location, with its decision', async () => {
  await addFixtures()
  const staged = decideOnFixtures()
  await runExport()
  const [header, ...rows] = readFileSync(join(output, 'winnow-manifest.csv'), 'utf8').trimEnd().split('\n')
  expect(header).toBe('hash,decision,source,folder,path,date,exported')
  const locations = expected.items.flatMap((item) =>
    item.locations.map(({ source, path }) => {
      const isStaged = staged.has(groupOf(item)) && !isExcluded(item)
      const index = [...new Set(expected.items.map(groupOf))].indexOf(groupOf(item))
      const decision = isStaged ? 'staged' : index % 4 === 1 && !isExcluded(item) ? 'discarded' : 'unreviewed'
      // None of the fixtures' names has a comma or quote in it.
      return [item.sha1, isExcluded(item) ? 'unreviewed' : decision, source, source, path, item.capturedAt, isStaged ? 'yes' : 'no'].join(',')
    }),
  )
  // Hidden items can't be decided about.
  expect(rows.sort()).toEqual(locations.sort())
})

test('copies where links are not possible, with the time of each file, and links otherwise', async () => {
  const dir = folder('photos', { '2020/a.jpg': 'a', 'a.xmp': 'about a', 'b.jpg': 'b' })
  const takenAt = new Date('2003-02-01T10:11:12.345Z')
  utimesSync(join(dir, '2020/a.jpg'), takenAt, takenAt)
  utimesSync(join(dir, 'a.xmp'), takenAt, new Date('2004-01-01T00:00:00Z'))
  await addAndScan(dir)
  stage('a.jpg')
  await reopen({ copyExports: true })
  const before = snapshot(dir)
  expect(await runExport()).toMatchObject({ state: 'finished' })
  expect(exported()).toEqual(['photos/2020/a.jpg', 'photos/a.xmp'])
  for (const path of ['2020/a.jpg', 'a.xmp']) {
    const [copy, original] = [statSync(join(output, 'photos', path)), statSync(join(dir, path))]
    expect(copy.nlink).toBe(1)
    expect(copy.ino).not.toBe(original.ino)
    expect(Math.abs(copy.mtimeMs - original.mtimeMs)).toBeLessThan(1)
    expect(readFileSync(join(output, 'photos', path))).toEqual(readFileSync(join(dir, path)))
  }
  expect(snapshot(dir)).toEqual(before)
})

test.each([false, true])('a second export changes nothing, and goes on where one was interrupted (copies: %s)', async (copyExports) => {
  await addFixtures()
  decideOnFixtures()
  await reopen({ copyExports })
  await runExport()
  const before = snapshot(output)
  const check = await project.checkExport(output)
  expect(check.finishedFiles).toBe(exported().length)
  expect(await runExport(check)).toMatchObject({ state: 'finished' })
  expect(snapshot(output)).toEqual(before)

  // As if the app had crashed.
  const missing = ['icloud/Albums/Coast.csv', exported().find((path) => path.endsWith('.jpg'))!]
  for (const path of [...missing, 'IMPORT.md', 'winnow-manifest.csv']) unlinkSync(join(output, path))
  expect(await project.checkExport(output)).toMatchObject({ obstacles: [], finishedFiles: exported().length })
  expect(await runExport()).toMatchObject({ state: 'finished' })
  const files = (snapshot: Record<string, string>) =>
    Object.fromEntries(Object.entries(snapshot).filter(([path, state]) => !state.startsWith('not a file') && path.includes(sep)))
  expect(files(snapshot(output))).toEqual(files(before))
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(true)

  // While a file was being copied.
  unlinkSync(join(output, 'IMPORT.md'))
  unlinkSync(join(output, missing[1]!))
  writeFileSync(join(output, missing[1]!), 'half')
  expect(await obstacles()).toMatchObject([{ files: [missing[1]] }])
  await expect(runExport()).rejects.toThrow('Pick an empty folder')
  expect(readFileSync(join(output, missing[1]!), 'utf8')).toBe('half')
})

test('never deletes what an earlier export wrote, whatever was decided or happened to the originals since', async () => {
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  stage('a.jpg', 'b.jpg')
  await runExport()
  const before = snapshot(output)
  const refuses = async () => {
    await expect(runExport()).rejects.toThrow('Nothing was exported')
    expect(snapshot(output)).toEqual(before)
  }
  undo(project.db)
  stage('a.jpg')
  expect(await obstacles()).toMatchObject([
    { text: expect.stringContaining('Pick an empty folder') as string, files: ['IMPORT.md', 'photos/b.jpg', 'winnow-manifest.csv'] },
  ])
  await refuses()
  // Now the output has the last copy.
  unlinkSync(join(dir, 'b.jpg'))
  await refuses()
  await scan(id)
  await refuses()
  pickAnother()
  await runExport()
  expect(exported()).toEqual(['photos/a.jpg'])
})

test('refuses a folder with an earlier export that has lost files, because its instructions would be wrong meanwhile', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b' }))
  stage('a.jpg', 'b.jpg')
  await runExport()
  unlinkSync(join(output, 'photos/b.jpg'))
  expect(await obstacles()).toMatchObject([{ text: expect.stringContaining('some of its files are gone') as string, files: ['photos/b.jpg'] }])
  await expect(runExport()).rejects.toThrow('Pick an empty folder')
  expect(exported()).toEqual(['photos/a.jpg'])
})

test.each([false, true])('takes no file for its own by size and time (copies: %s)', async (copyExports) => {
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b', 'c.jpg': 'c', 'a.xmp': 'about a' })
  await addAndScan(dir)
  stage('a.jpg', 'c.jpg')
  await reopen({ copyExports })
  const prefill = (name: string, content: string) => {
    const { atime, mtime } = statSync(join(dir, name))
    mkdirSync(join(output, 'photos'), { recursive: true })
    writeFileSync(join(output, 'photos', name), content)
    utimesSync(join(output, 'photos', name), atime, mtime)
  }
  // One that isn't staged.
  prefill('b.jpg', 'x')
  const mine = snapshot(output)
  expect(await obstacles()).toMatchObject([{ files: ['photos/b.jpg'] }])
  await expect(runExport()).rejects.toThrow('not part of this export')
  expect(snapshot(output)).toEqual(mine)

  // In the place of a staged one, and of metadata.
  for (const [name, content] of [['a.jpg', 'b'], ['a.xmp', 'about b']] as const) {
    rmSync(join(output, 'photos'), { recursive: true })
    prefill(name, content)
    const before = snapshot(output)
    expect(await runExport()).toMatchObject({ state: 'incomplete', failures: [{ path: `photos/${name}` }] })
    expect(snapshot(output)).toEqual(before)
  }
})

test('a file whose time is only about right is compared by its content', async () => {
  // As on a drive that stores times in steps of two seconds.
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b' })
  for (const name of ['a.jpg', 'b.jpg']) utimesSync(join(dir, name), 1_600_000_001, 1_600_000_001)
  await addAndScan(dir)
  stage('a.jpg', 'b.jpg')
  await reopen({ copyExports: true })
  await runExport()
  const age = (name: string) => utimesSync(join(output, 'photos', name), 1_600_000_000, 1_600_000_000)
  age('a.jpg')
  const before = snapshot(output)
  expect(await runExport()).toMatchObject({ state: 'finished' })
  expect(snapshot(output)).toEqual(before)

  writeFileSync(join(output, 'photos/a.jpg'), 'x')
  age('a.jpg')
  expect(await runExport()).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/a.jpg' }] })
  expect(readFileSync(join(output, 'photos/a.jpg'), 'utf8')).toBe('x')
})

test('refuses an output folder in a source, or one whose folders would be one, also through links', async () => {
  const dir = folder('exports/photos', { 'sub/a.jpg': 'a' })
  await addAndScan(dir)
  stage('a.jpg')
  const { plan } = await project.checkExport(output)
  symlinkSync(dir, join(root, 'alias'), 'junction')
  const before = snapshot(root)
  for (const path of [dir, join(dir, 'sub'), join(root, 'alias'), join(root, 'alias/sub')]) {
    expect(await texts(path), path).toContain('in the source “photos”')
    await expect(project.runExport(path, plan, true)).rejects.toThrow('in the source “photos”')
  }
  // `<output>/photos` is the source.
  expect(await texts(join(root, 'exports'))).toContain('contains the source “photos”')
  expect(await texts(project.path)).toContain('project’s own folder')
  expect(await texts(join(project.path, 'thumbs'))).toContain('project’s own folder')
  expect(await texts(join(root, 'nowhere'))).toContain('is not there')
  expect(snapshot(root)).toEqual(before)
})

test('refuses an output folder with a source or the project anywhere in it, and leaves what is there', async () => {
  // Where an earlier version had its unfinished copies, which it deleted.
  const dir = folder('exports/.winnow-partial/photos', { 'a.jpg': 'a' })
  await addAndScan(dir)
  stage('a.jpg')
  const { plan } = await project.checkExport(output)
  const before = snapshot(join(root, 'exports'))
  for (const [path, what] of [[join(root, 'exports'), 'contains the source “photos”'], [root, 'contains']] as const) {
    expect(await texts(path)).toContain(what)
    await expect(project.runExport(path, plan, true)).rejects.toThrow(what)
  }
  project.updateSource(1, { label: 'other' })
  expect(await texts(join(root, 'exports'))).toContain('contains the source “other”')
  expect(snapshot(join(root, 'exports'))).toEqual(before)
})

test('refuses a folder that has anything else in it, except for what the system and immich-go add', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  stage('a.jpg')
  folder('output/.winnow-partial', { 'mine.jpg': 'mine' })
  writeFileSync(join(output, 'notes.txt'), 'mine')
  const before = snapshot(output)
  expect(await obstacles()).toMatchObject([{ files: ['.winnow-partial', 'notes.txt'] }])
  await expect(runExport()).rejects.toThrow('Pick an empty folder')
  expect(snapshot(output)).toEqual(before)

  pickAnother()
  await runExport()
  for (const name of ['.DS_Store', 'immich-go photos.log']) writeFileSync(join(output, name), 'x')
  expect(await runExport()).toMatchObject({ state: 'finished' })
  expect(readFileSync(join(output, 'immich-go photos.log'), 'utf8')).toBe('x')
})

test('refuses a link to a folder that immich-go would not find', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  stage('a.jpg')
  // immich-go would import this one instead.
  folder('exports1/photos', { 'private.jpg': 'private' })
  mkdirSync(join(root, 'exports[1]'))
  symlinkSync(join(root, 'exports[1]'), join(root, 'alias'), 'junction')
  const { plan } = await project.checkExport(output)
  for (const path of [join(root, 'exports[1]'), join(root, 'alias')]) {
    expect(await texts(path)).toContain('has a “[” in it')
    await expect(project.runExport(path, plan, true)).rejects.toThrow('has a “[” in it')
  }
  expect(readdirSync(join(root, 'exports[1]'))).toEqual([])
})

test('writes nothing through a link in the output folder', async () => {
  const dir = folder('photos', { 'sub/a.jpg': 'a', 'other/b.txt': 'b' })
  await addAndScan(dir)
  stage('a.jpg')
  const before = snapshot(dir)
  symlinkSync(dir, join(output, 'photos'), 'junction')
  expect(await texts()).toContain('leads to the source “photos”')
  unlinkSync(join(output, 'photos'))
  mkdirSync(join(output, 'photos'))
  symlinkSync(join(dir, 'sub'), join(output, 'photos/sub'), 'junction')
  expect(await obstacles()).toMatchObject([{ files: ['photos/sub'] }])
  await expect(runExport()).rejects.toThrow('Nothing was exported')
  expect(snapshot(dir)).toEqual(before)
})

/** So many that there is time to interfere with an export before the last one's turn, which is by name. */
const manyFiles = (path: (index: number) => string) =>
  Object.fromEntries(Array.from({ length: 300 }, (_, index) => [path(index), `photo ${index}`]))

/** Resolves once everything was looked at, and the export begins to write. */
async function exportBegins(): Promise<void> {
  while (!project.exportProgress()?.totalFiles) await new Promise((resolve) => setImmediate(resolve))
}

test('a folder of the output that becomes a link during the export is not written to', async () => {
  const dir = folder('photos', { ...manyFiles((index) => `first/${index}.jpg`), 'last/a.xmp': 'a' })
  const elsewhere = folder('elsewhere', { 'x.txt': 'x' })
  await addAndScan(dir)
  decideOn(project.review({ kind: 'all' }).items.map(({ hash }) => hash), 'staged')
  const { plan } = await project.checkExport(output)
  const running = project.runExport(output, plan, false)
  await exportBegins()
  mkdirSync(join(output, 'photos'), { recursive: true })
  symlinkSync(elsewhere, join(output, 'photos/last'), 'junction')
  expect(await running).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/last/a.xmp' }] })
  expect(filesIn(elsewhere)).toEqual(['x.txt'])
})

test.each(['output', 'output/photos'])('stops if %s is swapped for a link before the first file', async (name) => {
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b' })
  // Another source, which has nothing at the paths of the export.
  const other = folder('other', { 'x.txt': 'x' })
  await addAndScan(dir)
  await addAndScan(other)
  stage('a.jpg', 'b.jpg')
  mkdirSync(join(output, 'photos'))
  const before = [snapshot(dir), snapshot(other)]
  const running = runWith(({ doneFiles }) => {
    if (doneFiles > 0 || existsSync(join(root, 'aside'))) return
    renameSync(join(root, name), join(root, 'aside'))
    symlinkSync(other, join(root, name), 'junction')
  })
  await expect(running).rejects.toThrow(/was moved or replaced|is not a folder/)
  expect([snapshot(dir), snapshot(other)]).toEqual(before)
})

test('stops if a folder of a source is swapped for a link halfway', async () => {
  const dir = folder('photos', manyFiles((index) => `${index}.jpg`))
  const other = folder('other', { 'x.txt': 'x' })
  await addAndScan(dir)
  await addAndScan(other)
  decideOn(project.review({ kind: 'all' }).items.map(({ hash }) => hash), 'staged')
  const before = snapshot(dir)
  let isSwapped = false
  const result = await runWith(({ doneFiles }) => {
    if (isSwapped || doneFiles < 20) return
    try {
      renameSync(join(output, 'photos'), join(root, 'aside'))
    } catch {
      // Windows doesn't rename a folder while a file in it is open. Then after the next file.
      return
    }
    isSwapped = true
    symlinkSync(other, join(output, 'photos'), 'junction')
  })
  expect(result).toMatchObject({ state: 'incomplete' })
  // Those that were being created just then can be on either side, but nothing after them is.
  expect(filesIn(other).length).toBeLessThanOrEqual(4)
  expect(filesIn(other)).toContain('x.txt')
  expect(filesIn(join(root, 'aside')).length).toBeLessThan(300)
  expect(snapshot(dir)).toEqual(before)
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
})

test('writes no instructions if a folder was moved in the end, even with the same files', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  stage('a.jpg')
  const running = runWith(({ doneFiles }) => {
    if (doneFiles === 0) return
    renameSync(join(output, 'photos'), join(root, 'aside'))
    symlinkSync(join(root, 'aside'), join(output, 'photos'), 'junction')
  })
  await expect(running).rejects.toThrow(/moved or replaced/)
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
})

test.each([false, true])('does not replace a file that appears during the export (copies: %s)', async (copyExports) => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  stage('a.jpg')
  const result = await runWith(() => folder('output/photos', { 'a.jpg': 'mine' }), copyExports)
  expect(result).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/a.jpg' }] })
  expect(readFileSync(join(output, 'photos/a.jpg'), 'utf8')).toBe('mine')
})

test('does not replace documents, neither those of the user nor its own that were edited', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  stage('a.jpg')
  writeFileSync(join(output, 'IMPORT.md'), 'my notes')
  expect(await obstacles()).toMatchObject([{ files: ['IMPORT.md'] }])
  await expect(runExport()).rejects.toThrow('Pick an empty folder')
  expect(readFileSync(join(output, 'IMPORT.md'), 'utf8')).toBe('my notes')
  pickAnother()
  await runExport()
  for (const name of ['IMPORT.md', 'winnow-manifest.csv']) appendFileSync(join(output, name), 'my notes')
  const before = snapshot(output)
  expect(await obstacles()).toMatchObject([{ files: ['IMPORT.md', 'winnow-manifest.csv'] }])
  await expect(runExport()).rejects.toThrow('Pick an empty folder')
  expect(snapshot(output)).toEqual(before)
})

test('stops for a source that is not there, or has other files than when it was scanned', async () => {
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b', 'a.xmp': 'about a' })
  const id = await addAndScan(dir)
  stage('a.jpg')
  const { plan } = await project.checkExport(output)
  const refuses = async (...files: string[]) => {
    expect(await obstacles()).toMatchObject([{ source: 'photos', files }])
    expect(await obstacles(null)).toMatchObject([{ source: 'photos', files }])
    await expect(project.runExport(output, plan, true)).rejects.toThrow('Nothing was exported. photos: ')
    expect(readdirSync(output)).toEqual([])
  }
  writeFileSync(join(dir, 'a.jpg'), 'changed')
  writeFileSync(join(dir, 'new.jpg'), 'new')
  unlinkSync(join(dir, 'b.jpg'))
  await refuses('a.jpg', 'b.jpg', 'new.jpg')
  await scan(id)
  // What replaced it is another photo, which nobody looked at.
  expect(await project.checkExport(output)).toMatchObject({ obstacles: [], counts: { staged: 0, unreviewed: 2 } })

  appendFileSync(join(dir, 'a.xmp'), ', and more')
  await refuses('a.xmp')
  await scan(id)
  // Finder and Explorer do that when the user only looks.
  writeFileSync(join(dir, '.DS_Store'), 'x')
  expect(await obstacles()).toEqual([])
  await runExport()
  expect(exported()).toEqual(['photos/a.xmp'])
  rmSync(output, { recursive: true })
  mkdirSync(output)

  renameSync(dir, join(root, 'moved'))
  await refuses()
  // A drive that is gone can leave its folder.
  mkdirSync(dir)
  expect(await texts()).toContain('3 files were')
})

test('a file that changes during the export is not exported, and there are no instructions then', async () => {
  const dir = folder('photos', manyFiles((index) => `${index}.jpg`))
  await addAndScan(dir)
  decideOn(project.review({ kind: 'all' }).items.map(({ hash }) => hash), 'staged')
  const { plan } = await project.checkExport(output)
  const running = project.runExport(output, plan, false)
  await exportBegins()
  // The last one by name, so its turn is still to come.
  writeFileSync(join(dir, '99.jpg'), 'something else')
  expect(await running).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/99.jpg' }] })
  expect(exported()).toHaveLength(299)
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
  expect(await obstacles()).toMatchObject([{ source: 'photos', files: ['99.jpg'] }])
})

test.each([false, true])('exports only the content that was reviewed, though another looks the same (copies: %s)', async (copyExports) => {
  const dir = folder('photos', { 'a.jpg': 'first', 'b.jpg': 'other' })
  setTime(dir, 'a.jpg')
  await addAndScan(dir)
  stage('a.jpg')
  await reopen({ copyExports })
  replaceUnnoticed(join(dir, 'a.jpg'), 'other')
  expect(await obstacles()).toEqual([])
  expect(await runExport()).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/a.jpg' }] })
  expect(filesIn(output)).toEqual([])

  replaceUnnoticed(join(dir, 'a.jpg'), 'first')
  await runExport()
  // A link has what the source has. A copy is still what was reviewed.
  replaceUnnoticed(join(dir, 'a.jpg'), 'other')
  expect(await runExport()).toMatchObject({ state: copyExports ? 'finished' : 'incomplete' })
})

test('a file that is replaced after its turn is noticed too, though it looks the same', async () => {
  const dir = folder('photos', { 'a.jpg': 'first' })
  setTime(dir, 'a.jpg')
  await addAndScan(dir)
  stage('a.jpg')
  const result = await runWith(({ doneFiles }) => {
    if (doneFiles === 1) replaceUnnoticed(join(dir, 'a.jpg'), 'other')
  })
  expect(result).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/a.jpg' }] })
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
})

test('a file that is replaced right before it is linked is noticed too, though linking hides that', async () => {
  const dir = folder('photos', { 'a.jpg': 'first' })
  setTime(dir, 'a.jpg')
  await addAndScan(dir)
  stage('a.jpg')
  beforeLink.act = () => replaceUnnoticed(join(dir, 'a.jpg'), 'other')
  expect(await runExport()).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/a.jpg' }] })
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
})

test('a file that is replaced after its link was read back is noticed too', async () => {
  const dir = folder('photos', { 'a.jpg': 'first', 'b.jpg': 'b' })
  setTime(dir, 'a.jpg')
  await addAndScan(dir)
  stage('a.jpg', 'b.jpg')
  const result = await runWith(({ doneFiles }) => {
    // Long enough for the next one to read back the link of this one.
    if (doneFiles === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100)
    if (doneFiles === 2) replaceUnnoticed(join(dir, 'a.jpg'), 'other')
  })
  expect(result).toMatchObject({ state: 'incomplete', failures: [{ path: 'photos/a.jpg' }] })
  expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
})

test('a group is exported by its one decision, also what joined it later', async () => {
  const dir = folder('photos', { 'a.jpg': 'still', 'b.jpg': 'other still', 'b.mov': 'other moving' })
  const id = await addAndScan(dir)
  stage('a.jpg')
  writeFileSync(join(dir, 'a.mov'), 'moving')
  await scan(id)
  await runExport()
  expect(exported()).toEqual(['photos/a.jpg', 'photos/a.mov'])

  // Two that were decided differently before they turned out to belong together.
  rmSync(join(dir, 'b.mov'))
  await scan(id)
  stage('b.jpg')
  project.db.prepare("UPDATE items SET decision = 'discarded', decided_at = 0 WHERE type = 'video' AND group_id IS NULL").run()
  writeFileSync(join(dir, 'b.mov'), 'other moving')
  await scan(id)
  expect((await project.checkExport(output)).counts).toEqual({ unreviewed: 1, staged: 1, discarded: 0 })
  pickAnother()
  await runExport()
  expect(exported()).toEqual(['photos/a.jpg', 'photos/a.mov'])
})

test('waits for a source that is being removed', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  const id = await addAndScan(folder('other', { 'a.jpg': 'a' }))
  // They are removed in batches.
  project.db.prepare(`
    WITH RECURSIVE numbers (number) AS (SELECT 1 UNION ALL SELECT number + 1 FROM numbers WHERE number < 2500)
    INSERT INTO files (source_id, path, role, size, modified_at, folder_version) SELECT ?, number || '.txt', 'other', 1, 1, 1 FROM numbers`).run(id)
  const removing = project.removeSource(id)
  expect(await texts()).toContain('still being removed')
  await removing
  expect(await obstacles()).toEqual([])
})

test('stops for a source whose scan did not finish or failed', async () => {
  const dir = folder('photos', { 'a.jpg': 'a' })
  const id = await project.addSource(dir)
  expect(await obstacles()).toMatchObject([{ source: 'photos', text: expect.stringContaining('did not finish') as string }])
  await scan(id)
  stage('a.jpg')
  expect(await obstacles()).toEqual([])
  rmSync(join(dir, 'a.jpg'))
  await scan(id, 'failed')
  const { plan, obstacles: found } = await project.checkExport(output)
  expect(found[0]).toMatchObject({ source: 'photos', text: expect.stringContaining('did not finish') as string })
  await expect(project.runExport(output, plan, true)).rejects.toThrow('did not finish')
  expect(readdirSync(output)).toEqual([])
})

test('files that could not be read have to be accepted first', async () => {
  const dir = folder('photos', { 'a.jpg': 'a', 'empty.jpg': '', 'a.jpg.json': 'not JSON' })
  const id = await project.addSource(dir)
  project.updateSource(id, { kind: 'google-takeout' })
  await scan(id)
  stage('a.jpg')
  const check = await project.checkExport(output)
  expect(check.problems).toMatchObject([
    { source: 'photos', metadata: [{ path: 'a.jpg.json' }], media: [{ path: 'empty.jpg', error: 'The file is empty.' }] },
  ])
  await expect(runExport(check)).rejects.toThrow('could not be read')
  expect(readdirSync(output)).toEqual([])
  expect(await runExport(check, true)).toMatchObject({ state: 'finished' })
  expect(exported()).toEqual(['photos/a.jpg', 'photos/a.jpg.json'])
})

test('exports nothing if something changed since the user saw what would be exported', async () => {
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b' })
  const id = await addAndScan(dir)
  stage('a.jpg')
  const check = await project.checkExport(output)
  stage('b.jpg')
  await expect(runExport(check)).rejects.toThrow('something changed')
  undo(project.db)
  project.updateSource(id, { label: 'Mine' })
  await expect(runExport(check)).rejects.toThrow('something changed')
  project.updateSource(id, { label: 'photos' })
  expect(readdirSync(output)).toEqual([])
  expect(await runExport(check)).toMatchObject({ state: 'finished' })
})

test.each([false, true])('can be canceled, also by closing the project, and goes on later (copies: %s)', async (copyExports) => {
  const names = Array.from({ length: 500 }, (_, index) => `${index}.jpg`)
  await addAndScan(folder('photos', Object.fromEntries(names.map((name) => [name, name]))))
  decideOn(project.review({ kind: 'all' }).items.map(({ hash }) => hash), 'staged')
  await reopen({ copyExports })
  const { plan } = await project.checkExport(output)
  for (const stop of [() => project.cancelExport(), () => project.close()]) {
    const running = project.runExport(output, plan, false)
    await expect(project.runExport(output, plan, false)).rejects.toThrow('running already')
    while (!project.exportProgress()?.doneFiles) await new Promise((resolve) => setImmediate(resolve))
    stop()
    expect(await running).toEqual({ state: 'canceled' })
    expect(exported().length).toBeLessThan(500)
    expect(existsSync(join(output, 'IMPORT.md'))).toBe(false)
  }
  project = await Project.open(project.path)
  expect(await runExport()).toMatchObject({ state: 'finished' })
  expect(exported()).toHaveLength(500)
})

// Windows and root ignore the mode.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a replaced edited copy is not exported by the decision about the one before, however often its JSON cannot be read',
  async () => {
    const json = JSON.stringify({ title: 'a.jpg', photoTakenTime: { timestamp: '1600000000' }, trashed: true })
    const dir = folder('photos', { 'a.jpg': 'a', 'a-edited.jpg': 'edited', 'a.jpg.json': json })
    const id = await addAndScan(dir)
    project.setIncludeSourceExcluded(true)
    stage('a.jpg')
    project.setIncludeSourceExcluded(false)
    writeFileSync(join(dir, 'a-edited.jpg'), 'another edit')
    chmodSync(join(dir, 'a.jpg.json'), 0)
    for (let attempt = 0; attempt < 3; attempt++) {
      await scan(id)
      const { problems, folders, counts } = await project.checkExport(output)
      expect(problems).toMatchObject([{ metadata: [{ path: 'a.jpg.json' }] }])
      expect(folders).toMatchObject([{ mediaFiles: 0 }])
      expect(counts).toEqual({ unreviewed: 1, staged: 0, discarded: 0 })
    }
    chmodSync(join(dir, 'a.jpg.json'), 0o644)
    await scan(id)
    expect(await project.checkExport(output)).toMatchObject({ problems: [], folders: [{ mediaFiles: 0 }], counts: { unreviewed: 0 } })
  },
)

test('IMPORT.md has one command for each source, with exactly the flags for its kind, and no key', async () => {
  await addFixtures()
  await runExport()
  const guide = readFileSync(join(output, 'IMPORT.md'), 'utf8')
  const commands = guide.split('\n').filter((line) => line.startsWith('immich-go '))
  const flags = {
    'google-takeout': ['upload', 'from-google-photos', '--include-unmatched', '--include-trashed'],
    icloud: ['upload', 'from-icloud', '--concurrent-tasks=1'],
    folder: ['upload', 'from-folder'],
  }
  expect(commands).toEqual(
    expected.sources.map(({ name, kind }) =>
      ['immich-go', ...flags[kind], '--server=<URL>', '--api-key=<KEY>', `'--log-file=${join(output, `immich-go ${name}.log`)}'`, `'${join(output, name)}'`].join(' '),
    ),
  )
  expect(guide.match(/--api-key=\S+/g)).toEqual(expected.sources.map(() => '--api-key=<KEY>'))
  expect(guide).toContain('v0.32.0')
  expect(guide).toContain('key of an admin')
  expect(guide).toContain('one after another')
  expect(guide).toContain('gets the tag `takeout-1`')
  expect(guide).toMatch(/share a JSON file/)
})

test('commands take any path as it is', () => {
  const folders = [{ name: 'Ana’s', source: { kind: 'folder' }, mediaFiles: 1, items: 1 }]
  const command = (output: string, platform: string) =>
    importGuide({ folders, items: 1 } as unknown as Parameters<typeof importGuide>[0], output, platform as NodeJS.Platform)
      .split('\n').find((line) => line.startsWith('immich-go '))
  expect(command("/it's $HOME", 'darwin')).toContain(`'${join("/it'\\''s $HOME", 'Ana’s')}'`)
  expect(command('/x', 'win32')).toContain(`Ana’’s'`)
})

test('gives each source a folder with a name that works everywhere', () => {
  expect(folderNames(['Phone', 'phone', 'phone 2', 'IMPORT.md', 'a/b\\c:d*[e]?', '..', ' .hidden. ', 'con', 'NUL.x', 'old.zip', '\u0001'])).toEqual([
    'Phone', 'phone 2', 'phone 2 2', 'IMPORT.md 2', 'a_b_c_d__e__', 'source', 'hidden', 'con_', 'NUL_x_', 'old_zip_', '_',
  ])
  const [long] = folderNames(['🏖'.repeat(300)])
  expect(Buffer.byteLength(long!)).toBeLessThan(255)
})

test('sources with one label are exported apart', async () => {
  await addAndScan(folder('one/photos', { 'a.jpg': 'a' }))
  const second = await addAndScan(folder('two/photos', { 'a.jpg': 'b' }))
  project.updateSource(second, { label: 'photos' })
  decideOn(project.review({ kind: 'all' }).items.map(({ hash }) => hash), 'staged')
  await runExport()
  expect(exported()).toEqual(['photos 2/a.jpg', 'photos/a.jpg'])
  // Only the folder tells which row is about which file.
  const manifest = readFileSync(join(output, 'winnow-manifest.csv'), 'utf8')
  expect(manifest).toMatch(/,staged,photos,photos,a\.jpg,.*,yes$/m)
  expect(manifest).toMatch(/,staged,photos,photos 2,a\.jpg,.*,yes$/m)
  expect(lstatSync(join(output, 'photos')).isDirectory()).toBe(true)
})
