import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { snapshot } from '../scripts/fixtures/snapshot.ts'
import { addSource, review, source, test } from './project'

const exportButton = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Export', exact: true })
const commandsIn = (guide: string) =>
  readFileSync(guide, 'utf8').split('\n').filter((line) => line.startsWith('immich-go upload '))

test('exports what is staged, with a command for each source, and to another folder after a change', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  const { page } = app
  const names = ['takeout-1', 'icloud', 'folder']
  await review(app, testInfo.outputPath('project'), exports.dir, names)
  const before = snapshot(exports.dir)
  const output = testInfo.outputPath('curated')
  mkdirSync(output)

  const items = page.getByRole('option')
  const total = Number(await items.first().getAttribute('aria-setsize'))
  await items.nth(0).click()
  await items.nth(4).click({ modifiers: ['Shift'] })
  await page.keyboard.press('s')
  await expect(page.getByRole('status')).toHaveText('5 items staged.')
  await exportButton(page).click()

  await expect(page.getByRole('heading', { name: '5 items staged' })).toBeVisible()
  await expect(page.getByText(`${total - 5} items not reviewed yet.`)).toBeVisible()
  await expect(exportButton(page)).toBeHidden()
  await app.willPick(join(exports.dir, 'icloud/Photos'))
  await page.getByRole('button', { name: 'Pick a folder…' }).click()
  await expect(page.getByText('is in the source “icloud”, and Winnow never exports there')).toBeVisible()
  await expect(exportButton(page)).toBeHidden()

  await app.willPick(output)
  await page.getByRole('button', { name: 'Change…' }).click()
  await exportButton(page).click()
  await expect(page.getByRole('heading', { name: 'Export finished' })).toBeVisible()
  const guide = join(output, 'IMPORT.md')
  await expect(page.getByText(guide)).toBeVisible()
  const commands = commandsIn(guide)
  expect(commands).toHaveLength(names.length)
  for (const [index, name] of names.entries()) expect(commands[index]).toContain(`'${join(output, name)}'`)
  const rows = (folder: string) => readFileSync(join(folder, 'winnow-manifest.csv'), 'utf8').split('\n').filter((row) => row.endsWith(',yes'))
  const exported = rows(output).map((row) => row.split(','))
  expect(exported.length).toBeGreaterThanOrEqual(5)
  for (const [, , , name, path] of exported) expect(statSync(join(output, name!, path!)).isFile()).toBe(true)

  // One less. The folder has another export now, which stays as it is.
  const first = snapshot(output)
  await page.getByRole('button', { name: 'Review' }).click()
  await items.nth(0).click()
  await page.keyboard.press('d')
  await expect(page.getByRole('status')).toHaveText('1 item discarded.')
  await exportButton(page).click()
  await expect(page.getByText('Winnow never deletes or replaces anything there. Pick an empty folder.')).toBeVisible()
  await expect(exportButton(page)).toBeHidden()
  const another = testInfo.outputPath('curated again')
  mkdirSync(another)
  await app.willPick(another)
  await page.getByRole('button', { name: 'Change…' }).click()
  await exportButton(page).click()
  await expect(page.getByRole('heading', { name: 'Export finished' })).toBeVisible()
  const left = rows(another)
  expect(left.length).toBeLessThan(exported.length)
  for (const [hash, , , name, path] of exported) {
    expect(existsSync(join(another, name!, path!))).toBe(left.some((row) => row.startsWith(hash!)))
  }
  expect(snapshot(output)).toEqual(first)
  expect(snapshot(exports.dir)).toEqual(before)
})

test('asks before it exports without metadata that could not be read, and stops for a changed source', async ({ launch, exports }, testInfo) => {
  const folder = join(exports.dir, 'folder')
  const icloud = join(exports.dir, 'icloud')
  writeFileSync(join(icloud, 'Albums/Coast.csv'), 'no such column\n')
  const app = await launch()
  const { page } = app
  await review(app, testInfo.outputPath('project'), exports.dir, ['icloud'])
  await page.getByRole('button', { name: 'Sources' }).click()
  await addSource(app, folder)
  await expect(source(page, 'folder')).toContainText('Scanned')
  await exportButton(page).click()
  await expect(page.getByRole('heading', { name: 'Nothing is staged yet' })).toBeVisible()

  await page.getByRole('button', { name: 'Review' }).click()
  await page.getByRole('option').first().click()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('s')
  await expect(page.getByRole('status')).toContainText('staged.')
  writeFileSync(join(folder, 'new.jpg'), 'new')
  await exportButton(page).click()
  await expect(page.getByRole('heading', { name: 'Before you can export' })).toBeVisible()
  await expect(page.getByText('folder: 1 file was added, changed or removed since it was scanned.')).toBeVisible()
  await page.getByRole('button', { name: 'Sources' }).click()
  await source(page, 'folder').getByRole('button', { name: 'Rescan' }).click()
  await expect(source(page, 'folder')).toContainText('Scanned')
  await exportButton(page).click()

  const output = testInfo.outputPath('curated')
  mkdirSync(output)
  await app.willPick(output)
  await page.getByRole('button', { name: 'Pick a folder…' }).click()
  await expect(page.getByText('1 metadata file could not be fully read')).toBeVisible()
  await expect(page.getByText('1 item not reviewed yet.')).toBeVisible()
  await expect(exportButton(page)).toBeDisabled()
  await page.getByRole('checkbox', { name: 'Export without what these files say' }).check()
  await exportButton(page).click()
  await expect(page.getByRole('heading', { name: 'Export finished' })).toBeVisible()
  expect(commandsIn(join(output, 'IMPORT.md'))).toHaveLength(2)
  expect(existsSync(join(output, 'folder/new.jpg'))).toBe(false)
})
