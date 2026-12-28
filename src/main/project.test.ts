import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { snapshot } from '../../scripts/fixtures/snapshot.ts'
import { Project } from './project'
import { RecentProjects } from './recent-projects'

let root: string
let project: Project

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'winnow-project-')))
  project = await Project.create(folder('project'))
})

afterEach(async () => {
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function folder(path: string, ...files: string[]): string {
  const dir = join(root, path)
  mkdirSync(dir, { recursive: true })
  for (const file of files) writeFileSync(join(dir, file), '')
  return dir
}

const sources = async () => (await project.info()).sources

test('a new project has a database and a thumbnail folder, and needs an empty folder', async () => {
  expect(readdirSync(project.path).sort()).toEqual(['thumbs', 'winnow.db'])
  expect(await project.info()).toEqual({ path: project.path, name: 'project', sources: [], items: 0, includeSourceExcluded: false })

  await expect(Project.create(project.path)).rejects.toThrow('already is a project')
  const used = folder('used', 'photo.jpg')
  await expect(Project.create(used)).rejects.toThrow('is not empty')
  expect(readdirSync(used)).toEqual(['photo.jpg'])
  await (await Project.create(folder('seen in Finder', '.DS_Store'))).close()
})

test('sources and their changes are there when the project is opened again', async () => {
  const phone = folder('a/Takeout', 'a.jpg', 'b.mp4')
  await project.addSource(phone)
  await project.addSource(folder('b/Takeout'))
  const [first, second] = await sources()
  expect(first).toEqual({
    id: 1,
    kind: 'folder',
    path: phone,
    label: 'Takeout',
    mediaFiles: 2,
    missing: false,
    scan: { state: 'waiting' },
    unreadable: [],
  })
  expect(second).toMatchObject({ label: 'Takeout 2', mediaFiles: 0 })

  project.updateSource(1, { kind: 'google-takeout' })
  project.updateSource(1, { label: ' Phone ' })
  expect(() => project.updateSource(1, { label: ' ' })).toThrow('needs a label')
  await project.removeSource(2)
  await project.close()
  const before = snapshot(project.path)
  project = await Project.open(project.path)
  expect(snapshot(project.path)).toEqual(before)
  expect(await sources()).toEqual([{ ...first, kind: 'google-takeout', label: 'Phone' }])

  await project.addSource(folder('c'))
  expect((await sources())[1]).toMatchObject({ id: 3 })
  expect(() => project.updateSource(2, { label: 'Gone' })).toThrow('no longer in the project')
})

test('can be closed while it is being looked at', async () => {
  await project.addSource(folder('export', 'a.jpg'))
  const info = project.info()
  await project.close()
  expect((await info).sources).toMatchObject([{ label: 'export', missing: false }])
})

test('a source whose folder moved is missing until it is re-pointed, and keeps its kind and label', async () => {
  const before = folder('before', 'a.jpg')
  await project.addSource(before)
  project.updateSource(1, { kind: 'icloud', label: 'Mine' })
  renameSync(before, join(root, 'after'))
  expect(await sources()).toMatchObject([{ path: before, missing: true, mediaFiles: 1 }])

  const after = folder('after', 'b.jpg')
  await project.repointSource(1, after)
  expect(await sources()).toMatchObject([
    { id: 1, kind: 'icloud', path: after, label: 'Mine', mediaFiles: 2, missing: false },
  ])
})

test('refuses sources that overlap each other or contain the project', async () => {
  const outer = folder('exports')
  const inner = folder('exports/one')
  await project.addSource(inner)
  await expect(project.addSource(inner)).rejects.toThrow('already is the source “one”')
  await expect(project.addSource(outer)).rejects.toThrow('contains the source “one”')
  await expect(project.addSource(folder('exports/one/2019'))).rejects.toThrow('is inside the source “one”')
  await expect(project.addSource(root)).rejects.toThrow("contains this project's own folder")

  // Not an overlap: a name that starts the same, and the source itself when it is re-pointed.
  await project.addSource(folder('exports/one more'))
  await project.repointSource(1, folder('exports/one/2019'))
  await expect(project.repointSource(2, inner)).rejects.toThrow('contains the source “one”')
  expect((await sources()).map(({ path }) => path)).toEqual([join(inner, '2019'), join(outer, 'one more')])
})

test('refuses the thumbnail cache, and folders in it, as a source', async () => {
  const thumbs = join(project.path, 'thumbs')
  const inside = folder('project/thumbs/ab')
  await project.addSource(folder('export'))
  for (const path of [thumbs, inside]) {
    await expect(project.addSource(path)).rejects.toThrow("is in this project's thumbnail cache")
    await expect(project.repointSource(1, path)).rejects.toThrow("is in this project's thumbnail cache")
  }
  // Junctions, because Windows lets only administrators create other links.
  symlinkSync(project.path, join(root, 'alias'), 'junction')
  await expect(project.addSource(join(root, 'alias/thumbs'))).rejects.toThrow('thumbnail cache')
  rmSync(thumbs, { recursive: true })
  await expect(project.addSource(join(root, 'alias/thumbs'))).rejects.toThrow('thumbnail cache')
  expect(await sources()).toMatchObject([{ path: join(root, 'export') }])
})

test('refuses a source that contains what the cache links to', async () => {
  const outside = folder('export/cache')
  rmSync(join(project.path, 'thumbs'), { recursive: true })
  symlinkSync(outside, join(project.path, 'thumbs'), 'junction')
  await expect(project.addSource(join(root, 'export'))).rejects.toThrow("contains this project's thumbnail cache")
})

test('does not open a project that was moved into one of its sources, and writes nothing there', async () => {
  const source = folder('export', 'a.jpg')
  await project.addSource(source)
  await project.close()
  const moved = join(source, 'project')
  renameSync(project.path, moved)
  rmSync(join(moved, 'thumbs'), { recursive: true })
  const before = snapshot(source)
  await expect(Project.open(moved)).rejects.toThrow("source “export” contains this project's own folder")
  expect(snapshot(source)).toEqual(before)

  renameSync(moved, project.path)
  project = await Project.open(project.path)
  expect(await sources()).toHaveLength(1)
})

test('does not open a project whose cache links into one of its sources', async () => {
  const source = folder('export', 'a.jpg')
  await project.addSource(source)
  await project.close()
  rmSync(join(project.path, 'thumbs'), { recursive: true })
  symlinkSync(folder('export/cache'), join(project.path, 'thumbs'), 'junction')
  const before = snapshot(root)
  await expect(Project.open(project.path)).rejects.toThrow("contains this project's thumbnail cache")
  expect(snapshot(root)).toEqual(before)
})

// Windows allows creating links to files only to administrators.
test.skipIf(process.platform === 'win32')('does not open a project whose database links into a source', async () => {
  const source = folder('export', 'a.jpg')
  await project.addSource(source)
  await project.close()
  const database = join(project.path, 'winnow.db')
  renameSync(database, join(source, 'elsewhere.db'))
  symlinkSync(join(source, 'elsewhere.db'), database)
  const before = snapshot(root)
  await expect(Project.open(project.path)).rejects.toThrow("contains this project's database")
  expect(snapshot(root)).toEqual(before)
})

test('does not open a project whose database is the same file as one elsewhere', async () => {
  await project.close()
  linkSync(join(project.path, 'winnow.db'), join(folder('export'), 'winnow.db'))
  const before = snapshot(root)
  await expect(Project.open(project.path)).rejects.toThrow('is a hard link')
  expect(snapshot(root)).toEqual(before)
})

/** What SQLite reads and writes next to a database, whatever journal mode it is in. */
const SIDE_FILES = ['-journal', '-wal', '-shm']

/** Starts with zeros, as videos and HEIC photos do. SQLite takes such a journal for an old one, and writes over it. */
function addSourceWithVideo(): Promise<number> {
  const source = folder('export')
  writeFileSync(join(source, 'a.mov'), Buffer.concat([Buffer.alloc(4), Buffer.alloc(65_532, 'moving')]))
  return project.addSource(source)
}

test.each(SIDE_FILES)('does not open a project whose winnow.db%s is the same file as one in a source', async (suffix) => {
  await addSourceWithVideo()
  await project.close()
  linkSync(join(root, 'export/a.mov'), join(project.path, `winnow.db${suffix}`))
  const before = snapshot(root)
  await expect(Project.open(project.path)).rejects.toThrow(`its winnow.db${suffix} is a hard link`)
  expect(snapshot(root)).toEqual(before)
})

// Windows allows creating links to files only to administrators.
test.skipIf(process.platform === 'win32').each(SIDE_FILES)(
  'does not open a project whose winnow.db%s links to a file in a source',
  async (suffix) => {
    await addSourceWithVideo()
    await project.close()
    symlinkSync(join(root, 'export/a.mov'), join(project.path, `winnow.db${suffix}`))
    const before = snapshot(root)
    await expect(Project.open(project.path)).rejects.toThrow(`its winnow.db${suffix} is a link to another file`)
    expect(snapshot(root)).toEqual(before)
  },
)

test('is one file with SQLite\'s default journal, and every change is on the disk when it is made', async () => {
  for (const reopen of [false, true]) {
    if (reopen) {
      await project.close()
      project = await Project.open(project.path)
    }
    await project.addSource(folder(reopen ? 'second' : 'first'))
    expect(project.db.pragma('journal_mode', { simple: true })).toBe('delete')
    expect(project.db.pragma('synchronous', { simple: true })).toBe(2)
    expect(readdirSync(project.path).sort()).toEqual(['thumbs', 'winnow.db'])
  }
})

test.each([
  // As projects are.
  ['delete', '-journal'],
  // As they are if another program changed that, and as this branch of Winnow made them for a while.
  ['wal', '-wal'],
])('recovers a database that a crash left half-written, but not inside a source (journal mode %s)', async (mode, suffix) => {
  const source = folder('export', 'a.jpg')
  project.db.pragma(`journal_mode = ${mode}`)
  await project.addSource(source)
  // With no cache, SQLite writes to the file before the transaction ends. That is what a crash would leave.
  project.db.pragma('cache_size = 1')
  project.db.exec('BEGIN')
  project.db.exec("UPDATE sources SET path = '/unfinished'")
  const add = project.db.prepare("INSERT INTO sources (kind, path, label, media_files) VALUES ('folder', ?, ?, 0)")
  for (let number = 0; number < 2000; number++) add.run(`/unfinished/${number}`, 'Unfinished')
  const crashed = folder('crashed')
  const inSource = folder('export/project')
  for (const name of ['winnow.db', `winnow.db${suffix}`]) {
    copyFileSync(join(project.path, name), join(crashed, name))
    copyFileSync(join(project.path, name), join(inSource, name))
  }
  const unfinished = statSync(join(crashed, mode === 'wal' ? 'winnow.db-wal' : 'winnow.db')).size
  project.db.exec('ROLLBACK')
  expect(unfinished).toBeGreaterThan(100_000)

  const before = snapshot(source)
  await expect(Project.open(inSource)).rejects.toThrow("contains this project's own folder")
  expect(snapshot(source)).toEqual(before)

  await project.close()
  project = await Project.open(crashed)
  expect(await sources()).toMatchObject([{ path: source }])
  expect(project.db.pragma('journal_mode', { simple: true })).toBe('delete')
  expect(readdirSync(crashed).sort()).toEqual(['thumbs', 'winnow.db'])
})

test.each(['delete', 'wal'])('leaves a winnow.db of another program alone (journal mode %s)', async (mode) => {
  const other = folder('other')
  const db = new Database(join(other, 'winnow.db'))
  db.pragma(`journal_mode = ${mode}`)
  db.exec('CREATE TABLE unrelated (id INTEGER)')
  db.pragma('user_version = 1')
  db.close()
  const before = snapshot(other)
  await expect(Project.open(other)).rejects.toThrow('not made by Winnow')
  expect(snapshot(other)).toEqual(before)
})

// After a crash of Winnow, when another program's database took the place of the project's.
test.each([
  // SQLite plays a rollback journal back into the database it is next to.
  ['-journal', 'delete'],
  // And reads a write-ahead log in its place, whatever mode the database is in.
  ['-wal', 'delete'],
  ['-wal', 'wal'],
])("leaves a winnow.db of another program alone that has Winnow's winnow.db%s next to it (journal mode %s)", async (suffix, mode) => {
  const other = folder('other')
  const db = new Database(join(other, 'winnow.db'))
  db.pragma(`journal_mode = ${mode}`)
  db.exec('CREATE TABLE unrelated (id INTEGER); INSERT INTO unrelated VALUES (42)')
  db.close()

  // A change that writes the database's first page, which says that it is Winnow's, and that is too large for the
  // cache. So SQLite writes to the files before the change ends, as it otherwise does when it ends.
  const add = project.db.prepare("INSERT INTO sources (kind, path, label, media_files) VALUES ('folder', ?, 'Many', 0)")
  const version = project.db.pragma('user_version', { simple: true }) as number
  const change = () => {
    project.db.pragma(`user_version = ${version}`)
    for (let number = 0; number < 2000; number++) add.run(`/many/${number}`)
  }
  const leave = () => copyFileSync(join(project.path, `winnow.db${suffix}`), join(other, `winnow.db${suffix}`))
  project.db.pragma('cache_size = 1')
  if (suffix === '-wal') {
    // The log has the changes that ended.
    project.db.pragma('journal_mode = wal')
    project.db.transaction(change)()
    leave()
  } else {
    // The journal is there until the change ends.
    project.db.exec('BEGIN')
    change()
    leave()
    project.db.exec('ROLLBACK')
  }
  // SQLite takes the two together for Winnow's.
  cpSync(other, join(root, 'seen by SQLite'), { recursive: true })
  const seen = new Database(join(root, 'seen by SQLite/winnow.db'))
  expect(seen.pragma('application_id', { simple: true })).toBe(0x574e4e57)
  seen.close()

  const before = snapshot(other)
  await expect(Project.open(other)).rejects.toThrow('not made by Winnow')
  expect(snapshot(other)).toEqual(before)
})

test('leaves a project alone whose sources cannot be read', async () => {
  project.db.exec('DROP TABLE sources')
  await project.close()
  const before = snapshot(project.path)
  await expect(Project.open(project.path)).rejects.toThrow('no such table: sources')
  expect(snapshot(project.path)).toEqual(before)
})

test('explains why a folder cannot be opened as a project, and leaves its database alone', async () => {
  await expect(Project.open(folder('empty'))).rejects.toThrow('is not a Winnow project')
  expect(existsSync(join(root, 'empty/winnow.db'))).toBe(false)

  await expect(Project.open(folder('blank', 'winnow.db'))).rejects.toThrow('is not a database')

  writeFileSync(join(folder('damaged'), 'winnow.db'), 'not a database, but long enough to be read as one'.repeat(20))
  await expect(Project.open(join(root, 'damaged'))).rejects.toThrow('is not a database')

  await project.close()
  copyFileSync(join(project.path, 'winnow.db'), join(folder('newer'), 'winnow.db'))
  const newer = new Database(join(root, 'newer/winnow.db'))
  newer.pragma('user_version = 999')
  await expect(Project.open(join(root, 'newer'))).rejects.toThrow('newer version of Winnow')
  expect(newer.pragma('user_version', { simple: true })).toBe(999)
  newer.close()
})

test('remembers recent projects, latest first, and the open one', async () => {
  const file = join(root, 'projects.json')
  const recent = new RecentProjects(file)
  expect(await recent.list()).toEqual([])
  for (const path of [project.path, join(root, 'gone'), project.path]) await recent.opened(path)
  expect(await recent.list()).toEqual([
    { path: project.path, name: 'project', missing: false },
    { path: join(root, 'gone'), name: 'gone', missing: true },
  ])
  expect(await recent.lastOpen()).toBe(project.path)
  await recent.closed()
  expect(await recent.lastOpen()).toBeNull()
  expect(await recent.list()).toHaveLength(2)

  writeFileSync(file, '{ damaged')
  expect(await recent.list()).toEqual([])
})

test('keeps every change to the recent projects, also when several are made at once', async () => {
  const recent = new RecentProjects(join(root, 'projects.json'))
  void recent.opened(join(root, 'one'))
  void recent.opened(join(root, 'two'))
  void recent.closed()
  await recent.settled()
  expect((await recent.list()).map(({ name }) => name)).toEqual(['two', 'one'])
  expect(await recent.lastOpen()).toBeNull()
})
