import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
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
