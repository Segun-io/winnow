import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import { snapshot } from '../scripts/fixtures/snapshot.ts'
import type { RunningApp } from './app'
import { addSource, createProject, source, test } from './project'

const items = (page: Page) => page.getByRole('option')
const selected = (page: Page) => page.getByRole('option', { selected: true })
const namesOf = (tiles: Locator) =>
  tiles.evaluateAll((elements) => elements.map((element) => element.getAttribute('title')!))
/** The number on a filter, which counts the items in the folder. */
const expectCounts = async (page: Page, counts: Record<string, number>) => {
  for (const [filter, count] of Object.entries(counts)) {
    await expect(page.getByRole('button', { name: filter, exact: false }).and(page.locator('[aria-pressed]'))).toHaveText(
      `${filter} ${count}`,
    )
  }
}
const showOnly = (page: Page, filter: string) =>
  page.getByRole('group', { name: 'Filter' }).getByRole('button', { name: filter }).click()
const openFolder = async (page: Page, name: string, level?: number) => {
  const row = page.getByRole('treeitem', { name: new RegExp(`^${name}, `), level })
  await row.click()
  await expect(row).toHaveAttribute('aria-selected', 'true')
}

/** Scans these sources of the fixtures and shows all of their items. */
async function review(app: RunningApp, project: string, dir: string, sources: string[]): Promise<void> {
  await createProject(app, project)
  for (const name of sources) {
    await addSource(app, join(dir, name))
    await expect(source(app.page, name)).toContainText('Scanned')
  }
  await app.page.getByRole('button', { name: 'Review' }).click()
  await expect(items(app.page).first()).toBeVisible()
}

test('a range of ten is staged, filtered, undone in one step, and there after a restart', async ({ launch, exports }, testInfo) => {
  const before = snapshot(exports.dir)
  let app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, ['takeout-1'])
  let { page } = app
  const total = Number(await items(page).first().getAttribute('aria-setsize'))
  await expectCounts(page, { All: total, Unreviewed: total, Staged: 0, Discarded: 0 })

  const range = (await namesOf(items(page))).slice(2, 12)
  await items(page).nth(2).click()
  await items(page).nth(11).click({ modifiers: ['Shift'] })
  await expect(selected(page)).toHaveCount(10)
  await page.getByRole('button', { name: 'Stage S' }).click()
  await expectCounts(page, { All: total, Unreviewed: total - 10, Staged: 10, Discarded: 0 })
  await expect(page.getByText(`Whole project: 10 of ${total} reviewed, 10 staged, 0 discarded`)).toBeVisible()
  await showOnly(page, 'Staged')
  await expect(items(page)).toHaveCount(10)
  expect(await namesOf(items(page))).toEqual(range)

  await app.close()
  app = await launch()
  ;({ page } = app)
  await page.getByRole('button', { name: 'Review' }).click()
  await expectCounts(page, { All: total, Unreviewed: total - 10, Staged: 10, Discarded: 0 })
  await showOnly(page, 'Staged')
  expect(await namesOf(items(page))).toEqual(range)

  // Also after the restart.
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByRole('status')).toHaveText('Undid staging 10 items.')
  await expectCounts(page, { All: total, Unreviewed: total, Staged: 0, Discarded: 0 })
  await expect(items(page)).toHaveCount(0)
  expect(snapshot(exports.dir)).toEqual(before)
})

test('items are selected with the mouse and the keys, and decided about with S, D and R', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, ['takeout-1'])
  const { page } = app
  const total = await items(page).count()
  const all = await namesOf(items(page))
  const isSelected = async (...indexes: number[]) => {
    await expect(selected(page)).toHaveCount(indexes.length)
    expect(await namesOf(selected(page))).toEqual(indexes.map((index) => all[index]))
  }

  await items(page).nth(1).click()
  await items(page).nth(4).click({ modifiers: ['ControlOrMeta'] })
  await items(page).nth(6).click({ modifiers: ['ControlOrMeta'] })
  await isSelected(1, 4, 6)
  await items(page).nth(4).click({ modifiers: ['ControlOrMeta'] })
  await isSelected(1, 6)
  await page.keyboard.press('d')
  await expectCounts(page, { Unreviewed: total - 2, Discarded: 2 })
  await expect(items(page).nth(6)).toHaveAccessibleName(/discarded$/)

  await items(page).nth(3).click()
  await isSelected(3)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  await isSelected(4, 5)
  await page.keyboard.press('Escape')
  await isSelected()

  await page.keyboard.press('ControlOrMeta+a')
  await expect(selected(page)).toHaveCount(total)
  await page.keyboard.press('r')
  await expectCounts(page, { Unreviewed: total, Discarded: 0 })
  // Only those that it had changed.
  await page.keyboard.press('ControlOrMeta+z')
  await expectCounts(page, { Unreviewed: total - 2, Discarded: 2 })

  // One by one: each makes way for the next.
  await showOnly(page, 'Unreviewed')
  await items(page).first().click()
  await page.keyboard.press('s')
  await expectCounts(page, { Unreviewed: total - 3, Staged: 1 })
  await expect(selected(page)).toHaveAttribute('title', all[2]!)
  await page.keyboard.press('s')
  await expectCounts(page, { Unreviewed: total - 4, Staged: 2 })
})

test('an item in two folders and an album shows its decision in each', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, ['icloud', 'folder'])
  const { page } = app
  const { locations } = exports.expected.items.find(({ locations }) => locations.length === 2 && locations[0]!.source === 'icloud')!
  const [inICloud, inFolder] = locations.map(({ path }) => path.split('/').at(-1)!) as [string, string]
  const tile = (name: string) => items(page).and(page.getByTitle(name, { exact: true }))

  await openFolder(page, 'Photos')
  await expect(tile(inICloud)).toHaveAccessibleName(/unreviewed$/)
  await tile(inICloud).click()
  await page.keyboard.press('s')
  await expect(tile(inICloud)).toHaveAccessibleName(/staged$/)
  await page.getByRole('treeitem', { name: /^2022, / }).locator('.toggle').click()
  await openFolder(page, 'Coast', 3)
  await expect(tile(inFolder)).toHaveAccessibleName(/staged$/)
  await expectCounts(page, { All: 1, Staged: 1 })

  // Those of a Live Photo are one item, in the folder and in the album.
  await openFolder(page, 'Weekend')
  const live = page.getByRole('option', { name: /group of 2/ })
  await live.click()
  await page.keyboard.press('d')
  await expect(live).toHaveAccessibleName(/discarded$/)
  await openFolder(page, 'icloud')
  await expect(live).toHaveAccessibleName(/discarded$/)
})

test('a double click or Space opens a photo or video large', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, ['folder'])
  const { page } = app
  const photo = page.getByRole('option', { name: 'lighthouse.jpg' })
  await expect.poll(() => photo.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(48)

  const preview = page.getByRole('dialog')
  await photo.dblclick()
  await expect(preview.getByRole('img', { name: 'lighthouse.jpg' })).toBeVisible()
  // What the user doesn't see isn't decided about.
  await page.keyboard.press('d')
  await page.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  await expectCounts(page, { Discarded: 0 })

  await page.getByRole('option', { name: 'clip.mp4' }).click()
  await page.keyboard.press('Space')
  await expect.poll(() => preview.locator('video').evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(48)
  await page.keyboard.press('Space')
  await expect(preview).toBeHidden()
  await page.keyboard.press('ArrowRight')
  await expect(selected(page)).not.toHaveAttribute('title', 'clip.mp4')
})

test('what a scan has grouped otherwise is not decided about, and no longer selected', async ({ launch }, testInfo) => {
  const photos = testInfo.outputPath('photos')
  mkdirSync(photos)
  for (const name of ['a.jpg', 'b.mp4', 'c.jpg']) writeFileSync(join(photos, name), name)
  const app = await launch()
  const project = testInfo.outputPath('project')
  await review(app, project, testInfo.outputDir, ['photos'])
  const { page } = app
  const tile = (name: string) => items(page).and(page.getByTitle(name, { exact: true }))
  await tile('b.mp4').click()
  await page.keyboard.press('s')
  await expectCounts(page, { Unreviewed: 2, Staged: 1 })
  await tile('a.jpg').click()
  await tile('c.jpg').click({ modifiers: ['ControlOrMeta'] })

  // As a scan would, if it found the two next to each other in another source. The window doesn't know yet.
  const db = new DatabaseSync(join(project, 'winnow.db'))
  const idOf = '(SELECT item_id FROM files WHERE path = ?)'
  db.prepare(`UPDATE items SET group_id = ${idOf} WHERE id IN (${idOf}, ${idOf})`).run('a.jpg', 'a.jpg', 'b.mp4')
  const decided = () =>
    db.prepare('SELECT path, decision FROM files JOIN items ON items.id = item_id ORDER BY path').all().map((row) => ({ ...row }))

  // An undo that was meant for it doesn't take back the staging instead.
  const release = await app.hold('review:decide')
  await page.keyboard.press('d')
  await page.keyboard.press('ControlOrMeta+z')
  await release()
  await expect(page.getByRole('alert')).toContainText('Nothing was decided, because 1 of the 2 selected items changed.')
  await expect(tile('a.jpg')).toHaveAccessibleName('a.jpg, group of 2, staged')
  expect(await namesOf(selected(page))).toEqual(['c.jpg'])
  expect(decided()).toEqual([
    { path: 'a.jpg', decision: 'unreviewed' },
    { path: 'b.mp4', decision: 'staged' },
    { path: 'c.jpg', decision: 'unreviewed' },
  ])

  await page.keyboard.press('d')
  await expectCounts(page, { All: 2, Staged: 1, Discarded: 1 })
  await expect(page.getByRole('alert')).toBeHidden()
  expect(decided()).toEqual([
    { path: 'a.jpg', decision: 'unreviewed' },
    { path: 'b.mp4', decision: 'staged' },
    { path: 'c.jpg', decision: 'discarded' },
  ])
  db.close()
})

test('what the user selects or opens while an undo is pending stays', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, ['icloud', 'folder'])
  const { page } = app
  const total = await items(page).count()
  const all = await namesOf(items(page))
  const status = page.getByRole('status')
  const stageAll = async () => {
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('s')
    await expectCounts(page, { Staged: total })
  }

  await stageAll()
  await page.keyboard.press('Escape')
  let release = await app.hold('review:undo')
  await page.keyboard.press('ControlOrMeta+z')
  await items(page).nth(4).click()
  await release()
  await expect(status).toHaveText(`Undid staging ${total} items.`)
  await expectCounts(page, { Unreviewed: total, Staged: 0 })
  expect(await namesOf(selected(page))).toEqual([all[4]])
  await page.keyboard.press('d')
  await expectCounts(page, { Unreviewed: total - 1, Discarded: 1 })
  await page.keyboard.press('ControlOrMeta+z')
  await expectCounts(page, { Unreviewed: total })

  // Another folder is shown, with nothing selected in it.
  await stageAll()
  release = await app.hold('review:undo')
  await page.keyboard.press('ControlOrMeta+z')
  await openFolder(page, 'Weekend')
  await release()
  await expect(status).toHaveText(`Undid staging ${total} items.`)
  await expect(items(page).first()).toHaveAccessibleName(/unreviewed$/)
  await expectCounts(page, { All: await items(page).count(), Staged: 0 })
  await expect(selected(page)).toHaveCount(0)
})

test('what its source excludes is hidden and counted, until the project includes it', async ({ launch, exports }, testInfo) => {
  const sources = ['takeout-1', 'icloud', 'takeout-names']
  const found = exports.expected.items.filter(({ locations }) => locations.some(({ source }) => sources.includes(source)))
  const excluded = found.filter(({ flags }) => flags.some((flag) => flag !== 'archived' && flag !== 'favorite'))
  expect(new Set(excluded.flatMap(({ flags }) => flags))).toEqual(new Set(['trashed', 'partner-shared', 'hidden', 'deleted']))
  const reviewed = (items: typeof found) => new Set(items.map(({ sha1, group }) => group ?? sha1)).size
  const [all, hidden] = [reviewed(found), reviewed(excluded)]
  const inFolder = (path: string, items: typeof found) =>
    reviewed(items.filter(({ locations }) => locations.some((location) => location.path.startsWith(path))))
  const year = 'Takeout/Google Photos/Photos from 2021/'

  const app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, sources)
  const { page } = app
  const line = page.locator('header').getByText('hidden by source')
  const tile = (name: string) => items(page).and(page.getByTitle(name, { exact: true }))
  const row = (name: string) => page.getByRole('treeitem', { name })
  const setting = page.getByRole('checkbox', { name: 'Include items excluded by their source' })
  const expectHidden = async () => {
    await openFolder(page, 'All items')
    await expect(line).toHaveText(`${hidden} hidden by source`)
    await expectCounts(page, { All: all - hidden, Unreviewed: all - hidden, Staged: 0, Discarded: 0 })
    await expect(row(`All items, ${all - hidden}`)).toBeVisible()
    await openFolder(page, 'Photos from 2021')
    await expectCounts(page, { All: inFolder(year, found) - inFolder(year, excluded) })
    await expect(items(page)).toHaveCount(inFolder(year, found) - inFolder(year, excluded))
    for (const name of ['IMG_2030.jpg', 'IMG_2031.jpg']) await expect(tile(name)).toHaveCount(0)
    await openFolder(page, 'Photos')
    for (const name of ['IMG_0003.JPG', 'IMG_0004.PNG']) await expect(tile(name)).toHaveCount(0)
  }
  await expectHidden()

  await page.getByRole('button', { name: 'Sources' }).click()
  await expect(setting).not.toBeChecked()
  await setting.click()
  await expect(setting).toBeChecked()
  await page.getByRole('button', { name: 'Review' }).click()
  await openFolder(page, 'All items')
  await expectCounts(page, { All: all, Unreviewed: all, Staged: 0, Discarded: 0 })
  await expect(row(`All items, ${all}`)).toBeVisible()
  await expect(line).toBeHidden()
  await openFolder(page, 'Photos from 2021')
  await expect(items(page)).toHaveCount(inFolder(year, found))
  await expect(tile('IMG_2030.jpg')).toHaveAccessibleName(/unreviewed$/)
  await openFolder(page, 'Photos')
  await tile('IMG_0003.JPG').click()
  await tile('IMG_0004.PNG').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('s')
  await expectCounts(page, { Staged: 2 })

  await page.getByRole('button', { name: 'Sources' }).click()
  await setting.click()
  await expect(setting).not.toBeChecked()
  await page.getByRole('button', { name: 'Review' }).click()
  await expect(line).toHaveText(`${hidden} hidden by source, 2 of them staged`)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByRole('status')).toHaveText('Undid staging 2 items, hidden by source.')
  await expectHidden()
})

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

test('80,000 items scroll from top to bottom without a task of over 100 ms', async ({ launch }, testInfo) => {
  test.setTimeout(180_000)
  const count = 80_000
  const project = testInfo.outputPath('project')
  const photos = testInfo.outputPath('photos')
  mkdirSync(photos)
  let app = await launch()
  await createProject(app, project)
  await addSource(app, photos)
  await expect(source(app.page, 'photos')).toContainText('Scanned')
  await app.close()
  await addItems(project, count)

  app = await launch()
  const { page } = app
  await page.getByRole('button', { name: 'Review' }).click()
  await expect(page.getByRole('option', { name: 'IMG_00000.jpg' })).toBeVisible({ timeout: 30_000 })
  const { tasks, rowsSeen, picturesSeen } = await page.getByRole('listbox').evaluate(async (grid) => {
    const tasks: number[] = []
    const observer = new PerformanceObserver((list) => tasks.push(...list.getEntries().map(({ duration }) => duration)))
    observer.observe({ type: 'longtask' })
    const frame = () => new Promise(requestAnimationFrame)
    const isInView = (element: Element) => {
      const { top, bottom } = grid.getBoundingClientRect()
      const box = element.getBoundingClientRect()
      return box.top < bottom && box.bottom > top
    }

    // Slow enough for the thumbnails to be loaded on the way.
    let picturesSeen = 0
    for (let step = 1; step <= 300; step++) {
      grid.scrollTop = step * 25
      await frame()
      // Those that stand in for a missing one have another size.
      const isShown = [...grid.querySelectorAll('img')].some((image) => image.naturalWidth === 320 && isInView(image))
      if (isShown) picturesSeen += 1
    }

    let rowsSeen = 0
    const frames = 600
    for (let step = 1; step <= frames; step++) {
      grid.scrollTop = ((grid.scrollHeight - grid.clientHeight) * step) / frames
      await frame()
      // A frame that shows nothing would be quick too.
      if ([...grid.querySelectorAll('[role=option]')].some(isInView)) rowsSeen += 1
    }
    // Long tasks are reported a little later.
    await new Promise((resolve) => setTimeout(resolve, 500))
    tasks.push(...observer.takeRecords().map(({ duration }) => duration))
    observer.disconnect()
    return { tasks, rowsSeen, picturesSeen }
  })
  testInfo.annotations.push({ type: 'long tasks', description: JSON.stringify(tasks) })
  expect(rowsSeen).toBe(600)
  // Not all: a slow machine shows them a little later.
  expect(picturesSeen).toBeGreaterThan(150)
  await expect(page.getByRole('option', { name: 'IMG_79999.jpg' })).toBeVisible()
  expect(tasks.filter((duration) => duration > 100)).toEqual([])
})
