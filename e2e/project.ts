import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Page } from '@playwright/test'
import sharp from 'sharp'
import type { Expected } from '../scripts/fixtures/expected.ts'
import { generateFixtures } from '../scripts/fixtures/generate.ts'
import { test as base, type RunningApp } from './app'

/** The folder with the generated sources, and what is true of them. */
export const test = base.extend<{ exports: { dir: string; expected: Expected } }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring
  exports: async ({}, use, testInfo) => {
    const dir = testInfo.outputPath('exports')
    await use({ dir, expected: (await generateFixtures(dir)).expected })
  },
})

export async function createProject({ page, willPick }: RunningApp, path: string): Promise<void> {
  mkdirSync(path)
  await willPick(path)
  await page.getByRole('button', { name: 'New project…' }).click()
  await expect(page.getByRole('heading', { name: 'Sources' })).toBeVisible()
}

export async function addSource({ page, willPick }: RunningApp, path: string): Promise<void> {
  const count = await page.getByRole('listitem').count()
  await willPick(path)
  await page.getByRole('button', { name: 'Add source…' }).click()
  await expect(page.getByRole('listitem')).toHaveCount(count + 1)
}

export const source = (page: Page, label: string) => page.getByRole('listitem', { name: label, exact: true })

/** Scans these sources of the fixtures and shows all of their items. */
export async function review(app: RunningApp, project: string, dir: string, sources: string[]): Promise<void> {
  await createProject(app, project)
  for (const name of sources) {
    await addSource(app, join(dir, name))
    await expect(source(app.page, name)).toContainText('Scanned')
  }
  await app.page.getByRole('button', { name: 'Review' }).click()
  await expect(app.page.getByRole('option').first()).toBeVisible()
}

/** Leaves a project with this many photos that no scan has found, and the app closed. */
export async function createLargeProject(app: RunningApp, project: string, photos: string, count: number): Promise<void> {
  mkdirSync(photos)
  await createProject(app, project)
  await addSource(app, photos)
  await expect(source(app.page, 'photos')).toContainText('Scanned')
  await app.close()
  await addItems(project, count)
}

/** Puts photos into the database of a closed project, as if they had been scanned. The first 1,000 have a thumbnail, and some others. */
async function addItems(project: string, count: number): Promise<void> {
  const db = new DatabaseSync(join(project, 'winnow.db'))
  const addItem = db.prepare("INSERT INTO items (hash, type, width, height, captured_at) VALUES (?, 'photo', 4032, 3024, ?)")
  const addFile = db.prepare(`
    INSERT INTO files (source_id, path, role, size, modified_at, folder_version, item_id) VALUES (1, ?, 'media', 1, 0, 1, ?)`)
  const hashes = Array.from({ length: count }, (_, number) => createHash('sha1').update(`item ${number}`).digest('hex'))
  db.exec('BEGIN')
  for (const [number, hash] of hashes.entries()) {
    const { lastInsertRowid } = addItem.run(hash, number * 60_000)
    addFile.run(`${2000 + (number % 20)}/IMG_${String(number).padStart(5, '0')}.jpg`, lastInsertRowid)
  }
  db.exec('COMMIT')
  db.close()

  const noise = { type: 'gaussian', mean: 128, sigma: 40 } as const
  const jpeg = await sharp({ create: { width: 320, height: 240, channels: 3, background: 'gray', noise } }).jpeg().toBuffer()
  for (const hash of hashes.filter((_, number) => number < 1000 || number % 20 === 0)) {
    mkdirSync(join(project, 'thumbs', hash.slice(0, 2)), { recursive: true })
    writeFileSync(join(project, 'thumbs', hash.slice(0, 2), `${hash}.jpg`), jpeg)
  }
}
