import { mkdirSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Page } from '@playwright/test'
import type { Expected } from '../scripts/fixtures/expected.ts'
import { generateFixtures } from '../scripts/fixtures/generate.ts'
import { snapshot } from '../scripts/fixtures/snapshot.ts'
import { test as base, type RunningApp } from './app'

const KIND_NAMES = { 'google-takeout': 'Google Takeout', icloud: 'iCloud export', folder: 'Plain folder' }

/** The folder with the generated sources, and what is true of them. */
const test = base.extend<{ exports: { dir: string; expected: Expected } }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring
  exports: async ({}, use, testInfo) => {
    const dir = testInfo.outputPath('exports')
    await use({ dir, expected: (await generateFixtures(dir)).expected })
  },
})

async function createProject({ page, willPick }: RunningApp, path: string): Promise<void> {
  mkdirSync(path)
  await willPick(path)
  await page.getByRole('button', { name: 'New project…' }).click()
  await expect(page.getByRole('heading', { name: 'Sources' })).toBeVisible()
}

async function addSource({ page, willPick }: RunningApp, path: string): Promise<void> {
  const count = await page.getByRole('listitem').count()
  await willPick(path)
  await page.getByRole('button', { name: 'Add source…' }).click()
  await expect(page.getByRole('listitem')).toHaveCount(count + 1)
}

const source = (page: Page, label: string) => page.getByRole('listitem', { name: label, exact: true })

test('adds a source of each kind, detected, with its media count', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await createProject(app, testInfo.outputPath('project'))
  for (const { name, kind, mediaFiles } of exports.expected.sources) {
    await addSource(app, join(exports.dir, name))
    const row = source(app.page, name)
    await expect(row.getByLabel('Kind').locator('option:checked')).toHaveText(KIND_NAMES[kind])
    await expect(row).toContainText(`${mediaFiles} media files`)
  }

  await app.willPick(join(exports.dir, 'icloud'))
  await app.page.getByRole('button', { name: 'Add source…' }).click()
  await expect(app.page.getByRole('alert')).toHaveText(/icloud already is the source “icloud”\.$/)
  await expect(app.page.getByRole('listitem')).toHaveCount(exports.expected.sources.length)
})

test('keeps removed sources, kinds and labels as they were left after a restart', async ({ launch, exports }, testInfo) => {
  let app = await launch()
  await createProject(app, testInfo.outputPath('project'))
  for (const name of ['takeout-1', 'icloud', 'folder']) await addSource(app, join(exports.dir, name))

  await source(app.page, 'folder').getByLabel('Label').fill('Old laptop')
  await source(app.page, 'folder').getByLabel('Label').press('Enter')
  await source(app.page, 'Old laptop').getByLabel('Kind').selectOption('Google Takeout')

  const before = snapshot(exports.dir)
  await source(app.page, 'icloud').getByRole('button', { name: 'Remove' }).click()
  await app.page.getByRole('button', { name: 'Keep it' }).click()
  await expect(app.page.getByRole('listitem')).toHaveCount(3)
  await source(app.page, 'icloud').getByRole('button', { name: 'Remove' }).click()
  await app.page.getByRole('button', { name: 'Remove source' }).click()
  await expect(app.page.getByRole('listitem')).toHaveCount(2)

  await app.close()
  app = await launch()
  await expect(app.page.getByRole('heading', { level: 1 })).toHaveText('project')
  await expect(app.page.getByRole('listitem')).toHaveCount(2)
  await expect(source(app.page, 'takeout-1')).toContainText('27 media files')
  await expect(source(app.page, 'Old laptop').getByLabel('Kind')).toHaveValue('google-takeout')
  expect(snapshot(exports.dir)).toEqual(before)
})

test('scans sources in the background, goes on after a restart, and picks up new files', async ({ launch, exports }, testInfo) => {
  test.setTimeout(120_000)
  const { expected, dir } = exports
  // Takes seconds to hash, and no room on most disks.
  const large = join(dir, 'folder/2023/large.mp4')
  writeFileSync(large, '')
  truncateSync(large, 3 * 1024 ** 3)
  const { mediaFiles } = expected.sources.find(({ name }) => name === 'folder')!

  let app = await launch()
  await createProject(app, testInfo.outputPath('project'))
  await addSource(app, join(dir, 'folder'))
  const progress = () => source(app.page, 'folder').getByRole('progressbar', { name: 'Scan progress' })
  await expect(source(app.page, 'folder')).toContainText(`${mediaFiles} of ${mediaFiles + 1} scanned`)
  await expect(progress()).toBeVisible()
  await addSource(app, join(dir, 'takeout-1'))
  await expect(source(app.page, 'takeout-1')).toContainText('Waiting to be scanned')

  await app.close()
  app = await launch()
  await expect(progress()).toBeVisible()
  await expect(source(app.page, 'folder')).toContainText('Scanned', { timeout: 60_000 })
  await expect(source(app.page, 'takeout-1')).toContainText('Scanned')
  const inEither = expected.items.filter(({ locations }) =>
    locations.some(({ source }) => source === 'folder' || source === 'takeout-1'),
  )
  await expect(app.page.getByText(`${inEither.length + 1} different items`)).toBeVisible()

  writeFileSync(join(dir, 'folder/2023/new.jpg'), 'new')
  await source(app.page, 'folder').getByRole('button', { name: 'Rescan' }).click()
  await expect(app.page.getByText(`${inEither.length + 2} different items`)).toBeVisible()
  await expect(source(app.page, 'folder')).toContainText(`${mediaFiles + 2} media files`)
})

test('marks a source missing when its folder is renamed, until it is re-pointed', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await createProject(app, testInfo.outputPath('project'))
  await addSource(app, join(exports.dir, 'icloud'))
  const row = source(app.page, 'icloud')
  await expect(row.getByText('Missing')).toBeHidden()
  // Windows doesn't let a folder be renamed while a file in it is read.
  await expect(row).toContainText('Scanned')

  const moved = join(exports.dir, 'moved')
  renameSync(join(exports.dir, 'icloud'), moved)
  // What the window gets when the user comes back from Finder or Explorer.
  await app.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(row.getByText('Missing')).toBeVisible()

  await app.willPick(moved)
  await row.getByRole('button', { name: 'Re-point…' }).click()
  await expect(row.getByText('Missing')).toBeHidden()
  await expect(row).toContainText(moved)
  await expect(row).toContainText('6 media files')
})

test('says what is wrong with the CSV files of an iCloud export, as long as it is one', async ({ launch, exports }, testInfo) => {
  const icloud = join(exports.dir, 'icloud')
  writeFileSync(join(icloud, 'Albums/Incomplete.csv'), 'imgName\nIMG_0001.HEIC\nIMG_9999.HEIC\n')
  const app = await launch()
  await createProject(app, testInfo.outputPath('project'))
  await addSource(app, icloud)
  const row = source(app.page, 'icloud')
  const problem = row.getByText('1 file could not be fully read')
  await problem.click()
  await expect(row).toContainText('Albums/Incomplete.csv: 1 entry matches no file in this source.')
  await expect(app.page.getByText('6 different items')).toBeVisible()

  await row.getByLabel('Kind').selectOption('Plain folder')
  await expect(problem).toBeHidden()
  await expect(row).toContainText('Scanned')
  await row.getByLabel('Kind').selectOption('iCloud export')
  await expect(problem).toBeVisible()
})

test('opens a closed project from the recent ones, and by its folder', async ({ launch }, testInfo) => {
  const project = testInfo.outputPath('project')
  let app = await launch()
  await createProject(app, project)
  await app.page.getByRole('button', { name: 'Close project' }).click()

  // Closed on purpose, so not opened by itself.
  await app.close()
  app = await launch()
  await app.page.getByRole('listitem').getByRole('button', { name: 'project' }).click()
  await expect(app.page.getByRole('heading', { level: 1 })).toHaveText('project')

  await app.page.getByRole('button', { name: 'Close project' }).click()
  await app.willPick(testInfo.outputPath('.'))
  await app.page.getByRole('button', { name: 'Open project…' }).click()
  await expect(app.page.getByRole('alert')).toContainText('is not a Winnow project')
  await app.willPick(project)
  await app.page.getByRole('button', { name: 'Open project…' }).click()
  await expect(app.page.getByRole('heading', { name: 'Sources' })).toBeVisible()
  await expect(app.page.getByRole('alert')).toBeHidden()
})

test('refuses a project moved into its source, and starts normally afterwards', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const icloud = join(exports.dir, 'icloud')
  let app = await launch()
  await createProject(app, project)
  await addSource(app, icloud)
  await app.page.getByRole('button', { name: 'Close project' }).click()

  const moved = join(icloud, 'project')
  renameSync(project, moved)
  const before = snapshot(exports.dir)
  await app.willPick(moved)
  await app.page.getByRole('button', { name: 'Open project…' }).click()
  await expect(app.page.getByRole('alert')).toContainText("source “icloud” contains this project's own folder")
  expect(snapshot(exports.dir)).toEqual(before)

  await app.close()
  app = await launch()
  await expect(app.page.getByRole('button', { name: 'New project…' })).toBeVisible()
})

test('starts normally when the last project has a database of another program', async ({ launch, userDataDir }, testInfo) => {
  const other = testInfo.outputPath('other')
  mkdirSync(other)
  const db = new DatabaseSync(join(other, 'winnow.db'))
  db.exec('CREATE TABLE unrelated (id INTEGER); PRAGMA user_version = 1')
  db.close()
  const before = snapshot(other)

  let app = await launch()
  await app.willPick(other)
  await app.page.getByRole('button', { name: 'Open project…' }).click()
  await expect(app.page.getByRole('alert')).toContainText('not made by Winnow')
  await app.close()

  // As if the file had been replaced since the project was last open.
  writeFileSync(join(userDataDir, 'projects.json'), JSON.stringify({ recent: [other], open: other }))
  app = await launch()
  await createProject(app, testInfo.outputPath('project'))
  expect(snapshot(other)).toEqual(before)
})
