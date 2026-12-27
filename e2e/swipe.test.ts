import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import { snapshot } from '../scripts/fixtures/snapshot.ts'
import { review, test } from './project'

/** Those in the source `folder`, by date. */
const QUEUE = [
  'VIDEO_0001.3gp',
  'lighthouse.jpg',
  'IMG_0101.HEIC',
  'IMG_0102.HEIC',
  'IMG_0103.HEIC',
  'hevc.mov',
  'clip.mp4',
  'trimmed.mov',
  'screenshot.png',
  'DSC_0001.NEF',
] as const

/** The one on the screen. The next ones are in the page too. */
const shown = (page: Page) => page.getByRole('article')
const button = (page: Page, name: string) => page.getByRole('group', { name: 'Decide' }).getByRole('button', { name })

async function startSwiping(page: Page): Promise<void> {
  await page.getByRole('group', { name: 'View' }).getByRole('button', { name: 'Swipe' }).click()
}

/** Waits until it is on the screen and can be decided about. */
async function expectShown(page: Page, name: string, position: string): Promise<void> {
  await expect(shown(page)).toHaveAccessibleName(name)
  await expect(page.getByText(position, { exact: true })).toBeVisible()
  await expect(button(page, 'Stage')).toBeEnabled()
}

async function skipTo(page: Page, name: (typeof QUEUE)[number]): Promise<void> {
  for (const before of QUEUE.slice(0, QUEUE.indexOf(name))) {
    await expect(shown(page)).toHaveAccessibleName(before)
    await page.keyboard.press('ArrowDown')
  }
  await expect(shown(page)).toHaveAccessibleName(name)
}

/** What is stored, by the name of the file. Leaves out what is unreviewed. */
function stored(project: string): Record<string, string> {
  const db = new DatabaseSync(join(project, 'winnow.db'), { readOnly: true })
  const rows = db
    .prepare(`
      SELECT path, item_decisions.decision FROM files JOIN item_decisions USING (item_id)
      WHERE item_decisions.decision <> 'unreviewed' ORDER BY path`)
    .all() as { path: string; decision: string }[]
  db.close()
  return Object.fromEntries(rows.map(({ path, decision }) => [path.split('/').at(-1)!, decision]))
}

const playing = (video: Locator) =>
  video.evaluate((video: HTMLVideoElement) => ({
    kind: new URL(video.currentSrc).hostname,
    width: video.videoWidth,
    time: video.currentTime,
  }))

test('the keys stage, discard, skip and undo', async ({ launch, exports }, testInfo) => {
  const before = snapshot(exports.dir)
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  await startSwiping(page)
  await expect(page.getByRole('button', { name: 'Unreviewed' })).toHaveAttribute('aria-pressed', 'true')

  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  await page.keyboard.press('ArrowRight')
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged' })
  await page.keyboard.press('ArrowLeft')
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'discarded' })
  // Still to be decided about, so it doesn't count.
  await page.keyboard.press('ArrowDown')
  await expectShown(page, 'IMG_0102.HEIC', '3 / 10')
  await page.keyboard.press('ArrowRight')
  await expectShown(page, 'IMG_0103.HEIC', '4 / 10')
  const three = { 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'discarded', 'IMG_0102.HEIC': 'staged' }
  expect(stored(project)).toEqual(three)

  // One thing at a time, and a skip is one.
  await page.keyboard.press('z')
  await expectShown(page, 'IMG_0102.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'discarded' })
  await page.keyboard.press('z')
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'discarded' })
  await page.keyboard.press('ControlOrMeta+z')
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged' })

  // Both parts of a Live Photo.
  await page.keyboard.press('ArrowRight')
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  await page.keyboard.press('ArrowLeft')
  await expectShown(page, 'IMG_0102.HEIC', '4 / 10')
  expect(stored(project)).toMatchObject({ 'IMG_0101.HEIC': 'discarded', 'IMG_0101.MOV': 'discarded' })

  // The history is that of the folder view.
  await page.getByRole('button', { name: 'Folders' }).click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.getByRole('option', { name: 'IMG_0101.HEIC' })).toHaveAccessibleName(/unreviewed$/)
  expect(snapshot(exports.dir)).toEqual(before)
})

test('dragging to a side decides, and letting go before does not', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  await startSwiping(page)
  const drag = async (distance: number, from = { x: 0.5, y: 0.4 }) => {
    const { x, y, width, height } = (await shown(page).boundingBox())!
    const start = { x: x + width * from.x, y: y + height * from.y }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x + distance, start.y + 10, { steps: 5 })
    await page.mouse.up()
  }

  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  await drag(300)
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged' })
  await drag(50)
  await expect(page.locator('[data-dragging]')).toHaveCount(0)
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  await drag(-300)
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'discarded' })

  // On the controls of a video, it goes to another time in it.
  await page.keyboard.press('z')
  await page.keyboard.press('z')
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  const { height } = (await shown(page).boundingBox())!
  const video = (await shown(page).locator('video').boundingBox())!
  await drag(300, { x: 0.3, y: (video.height - 5) / height })
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  expect(stored(project)).toEqual({})
})

test('a video plays by itself, and Space pauses it', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await app.keepOnTop()
  await review(app, testInfo.outputPath('project'), exports.dir, ['folder'])
  const { page } = app
  await startSwiping(page)
  await skipTo(page, 'clip.mp4')
  const video = shown(page).locator('video')
  await expect.poll(async () => (await playing(video)).time).toBeGreaterThan(0.1)
  expect(await playing(video)).toMatchObject({ kind: 'media', width: 48 })
  expect(await video.evaluate((video: HTMLVideoElement) => video.muted)).toBe(true)

  // It is half a second long.
  const isPaused = () => video.evaluate((video: HTMLVideoElement) => video.paused)
  await expect.poll(isPaused).toBe(true)
  await video.evaluate((video: HTMLVideoElement) => (video.loop = true))
  await page.keyboard.press('Space')
  await expect.poll(isPaused).toBe(false)
  // The click that ends a drag would pause it too.
  const { x, y } = (await video.boundingBox())!
  await page.mouse.move(x + 200, y + 50)
  await page.mouse.down()
  await page.mouse.move(x + 250, y + 50, { steps: 5 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  expect(await isPaused()).toBe(false)
  await page.keyboard.press('Space')
  await expect.poll(isPaused).toBe(true)
})

for (const [title, pretend] of [
  ['the browser says that it cannot play HEVC', 
    () => {
      HTMLMediaElement.prototype.canPlayType = () => ''
    },
  ],
  [
    'there is only sound',
    () => {
      HTMLMediaElement.prototype.canPlayType = () => 'probably'
      const width = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'videoWidth')!
      Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', {
        get(this: HTMLVideoElement) {
          return this.currentSrc.startsWith('winnow://media/') ? 0 : (width.get!.call(this) as number)
        },
      })
    },
  ],
] as const) {
  test(`an HEVC video plays as a preview if ${title}`, async ({ launch, exports }, testInfo) => {
    const app = await launch()
    await app.keepOnTop()
    await review(app, testInfo.outputPath('project'), exports.dir, ['folder'])
    const { page } = app
    await page.evaluate(pretend)
    await startSwiping(page)
    await skipTo(page, 'hevc.mov')
    const video = shown(page).locator('video')
    await expect.poll(async () => (await playing(video)).time).toBeGreaterThan(0.1)
    expect(await playing(video)).toMatchObject({ kind: 'preview', width: 48 })
  })
}

test('a finished queue has a summary, and a Live Photo plays while it is held', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await app.keepOnTop()
  await review(app, project, exports.dir, ['icloud'])
  const { page } = app
  await page.getByRole('treeitem', { name: /^Weekend, / }).click()
  await startSwiping(page)
  await expectShown(page, 'IMG_0001.HEIC', '1 / 2')
  await expect(shown(page)).toContainText('Source: icloud · Album: Weekend')

  const live = shown(page).locator('video')
  await expect(live).toHaveCount(0)
  await page.keyboard.down('Space')
  await expect.poll(async () => (await playing(live)).time).toBeGreaterThan(0.1)
  expect((await playing(live)).width).toBe(48)
  await page.keyboard.up('Space')
  await expect(live).toHaveCount(0)
  const { x, y, width, height } = (await shown(page).boundingBox())!
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await expect(live).toHaveCount(1)
  await page.mouse.up()
  await expect(live).toHaveCount(0)

  await page.keyboard.press('ArrowRight')
  await expectShown(page, 'IMG_0002.JPG', '2 / 2')
  await expect(shown(page)).toContainText('Albums: Coast, Weekend')
  await page.keyboard.press('ArrowLeft')
  const summary = page.getByRole('heading', { name: 'You went through 2 items' })
  await expect(summary).toBeVisible()
  await expect(page.getByText('1 staged, 1 discarded in Weekend')).toBeVisible()
  expect(stored(project)).toEqual({ 'IMG_0001.HEIC': 'staged', 'IMG_0001.MOV': 'staged', 'IMG_0002.JPG': 'discarded' })

  await page.keyboard.press('z')
  await expectShown(page, 'IMG_0002.JPG', '2 / 2')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByText('2 staged, 0 discarded in Weekend')).toBeVisible()
  await page.getByRole('button', { name: 'Back to the folders' }).click()
  await expect(page.getByRole('option')).toHaveCount(2)
})

test('other filters go through what was decided, and undo only takes back what was changed', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  await page.getByRole('option').nth(0).click()
  await page.getByRole('option').nth(1).click({ modifiers: ['Shift'] })
  await page.keyboard.press('s')
  await expect(page.getByRole('status')).toHaveText('2 items staged.')
  await startSwiping(page)
  await expectShown(page, 'IMG_0101.HEIC', '1 / 8')
  await page.getByRole('group', { name: 'Filter' }).getByRole('button', { name: 'Staged' }).click()
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 2')

  // It already was staged.
  await page.keyboard.press('ArrowRight')
  await expectShown(page, 'lighthouse.jpg', '2 / 2')
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByText('1 staged, 1 discarded in all items')).toBeVisible()
  await page.keyboard.press('z')
  await expectShown(page, 'lighthouse.jpg', '2 / 2')
  await page.keyboard.press('z')
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 2')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'staged' })
  // Now the one from the folder view.
  await page.keyboard.press('z')
  await expect(page.getByRole('status')).toHaveText('Undid staging 2 items.')
  expect(stored(project)).toEqual({})
})

test('nothing is decided about an item that is not on the screen yet', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  const releaseMedia = await app.holdMedia()
  await startSwiping(page)
  await expect(shown(page)).toHaveAccessibleName('VIDEO_0001.3gp')
  await expect(shown(page)).toContainText('Source: folder')
  await page.waitForTimeout(300)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  await expect(button(page, 'Stage')).toBeDisabled()
  await releaseMedia()
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  expect(stored(project)).toEqual({})

  // Keys that come while a decision is being stored were not meant for the item after it.
  const release = await app.hold('review:decide')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowDown')
  await release()
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  await expect(page.getByRole('status')).toHaveText('VIDEO_0001.3gp staged.')
  await expect(page.getByRole('alert')).toBeHidden()
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged' })
  // Nor is one that is held down, or that comes sooner than anyone can see what is there.
  await page.evaluate(() => {
    const press = (repeat: boolean) => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat, cancelable: true }))
    press(false)
    const observer = new MutationObserver(() => press(false))
    observer.observe(document.body, { subtree: true, childList: true, attributes: true })
    for (let count = 0; count < 50; count++) setTimeout(() => press(true), count * 10)
    setTimeout(() => observer.disconnect(), 50)
  })
  await page.waitForTimeout(600)
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged', 'lighthouse.jpg': 'staged' })
})

test('what a scan has grouped otherwise is shown again before it is decided about', async ({ launch }, testInfo) => {
  const photos = testInfo.outputPath('photos')
  mkdirSync(photos)
  for (const [index, name] of ['a.png', 'b.png', 'c.png'].entries()) {
    const color = { r: index * 80, g: 100, b: 200 }
    writeFileSync(join(photos, name), await sharp({ create: { width: 60, height: 40, channels: 3, background: color } }).png().toBuffer())
  }
  const app = await launch()
  const project = testInfo.outputPath('project')
  await review(app, project, testInfo.outputDir, ['photos'])
  const { page } = app
  await startSwiping(page)
  // All have about the same date.
  await expect(button(page, 'Stage')).toBeEnabled()
  const first = (await shown(page).getAttribute('aria-label'))!
  const other = first === 'b.png' ? 'c.png' : 'b.png'

  // As a scan would, if it found that they belong together. The window doesn't know yet.
  const db = new DatabaseSync(join(project, 'winnow.db'))
  const idOf = '(SELECT item_id FROM files WHERE path = ?)'
  db.prepare(`UPDATE items SET group_id = ${idOf} WHERE id IN (${idOf}, ${idOf})`).run(first, first, other)
  db.close()
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('alert')).toContainText('Nothing was decided')
  await expect(shown(page)).toHaveAccessibleName(first)
  await expect(shown(page).getByRole('img', { name: other })).toBeVisible()
  expect(stored(project)).toEqual({})

  await expectShown(page, first, '1 / 2')
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('alert')).toBeHidden()
  await expect(page.getByText('2 / 2', { exact: true })).toBeVisible()
  expect(stored(project)).toEqual({ [first]: 'discarded', [other]: 'discarded' })
})
