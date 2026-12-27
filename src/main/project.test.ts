import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { Project } from './project'
import { RecentProjects } from './recent-projects'

let root: string
let project: Project

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'winnow-project-')))
  project = await Project.create(folder('project'))
})

afterEach(() => {
  project.close()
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
  expect(await project.info()).toEqual({ path: project.path, name: 'project', sources: [] })

  await expect(Project.create(project.path)).rejects.toThrow('already is a project')
  const used = folder('used', 'photo.jpg')
  await expect(Project.create(used)).rejects.toThrow('is not empty')
  expect(readdirSync(used)).toEqual(['photo.jpg'])
  ;(await Project.create(folder('seen in Finder', '.DS_Store'))).close()
})

test('sources and their changes are there when the project is opened again', async () => {
  const phone = folder('a/Takeout', 'a.jpg', 'b.mp4')
  await project.addSource(phone)
  await project.addSource(folder('b/Takeout'))
  const [first, second] = await sources()
  expect(first).toEqual({ id: 1, kind: 'folder', path: phone, label: 'Takeout', mediaFiles: 2, missing: false })
  expect(second).toMatchObject({ label: 'Takeout 2', mediaFiles: 0 })

  project.updateSource(1, { kind: 'google-takeout' })
  project.updateSource(1, { label: ' Phone ' })
  expect(() => project.updateSource(1, { label: ' ' })).toThrow('needs a label')
  project.removeSource(2)
  project.close()
  project = await Project.open(project.path)
  expect(await sources()).toEqual([{ ...first, kind: 'google-takeout', label: 'Phone' }])

  await project.addSource(folder('c'))
  expect((await sources())[1]).toMatchObject({ id: 3 })
  expect(() => project.updateSource(2, { label: 'Gone' })).toThrow('no longer in the project')
})

test('a source whose folder moved is missing until it is re-pointed, and keeps its kind and label', async () => {
  const before = folder('before', 'a.jpg')
  await project.addSource(before)
  project.updateSource(1, { kind: 'icloud', label: 'Mine' })
  renameSync(before, join(root, 'after'))
  expect(await sources()).toMatchObject([{ path: before, missing: true, mediaFiles: 1 }])

  const after = folder('after', 'b.jpg')
  await project.repointSource(1, after)
  expect(await sources()).toEqual([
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

test('explains why a folder cannot be opened as a project, and leaves its database alone', async () => {
  await expect(Project.open(folder('empty'))).rejects.toThrow('is not a Winnow project')
  expect(existsSync(join(root, 'empty/winnow.db'))).toBe(false)

  await expect(Project.open(folder('blank', 'winnow.db'))).rejects.toThrow('not made by Winnow')

  writeFileSync(join(folder('damaged'), 'winnow.db'), 'not a database, but long enough to be read as one'.repeat(20))
  await expect(Project.open(join(root, 'damaged'))).rejects.toThrow('file is not a database')

  const newer = new Database(join(folder('newer'), 'winnow.db'))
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
