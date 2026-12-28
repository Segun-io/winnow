import { execFileSync } from 'node:child_process'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import { snapshot } from '../scripts/fixtures/snapshot.ts'
import type { MediaKind } from '../src/shared/api'
import type { RunningApp } from './app'
import { createLargeProject, review, test } from './project'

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

/** One photo a minute, in this order. */
async function addPhotos(folder: string, names: string[]): Promise<void> {
  mkdirSync(folder)
  for (const [index, name] of names.entries()) {
    const background = { r: (index * 25) % 256, g: 100, b: 200 }
    writeFileSync(join(folder, name), await sharp({ create: { width: 60, height: 40, channels: 3, background } }).png().toBuffer())
    utimesSync(join(folder, name), 1_700_000_000 + index * 60, 1_700_000_000 + index * 60)
  }
}

/** As a scan would, if it found that they belong together. The window doesn't know until it asks again. */
function group(project: string, main: string, other: string): void {
  const db = new DatabaseSync(join(project, 'winnow.db'))
  const idOf = '(SELECT item_id FROM files WHERE path = ?)'
  db.prepare(`UPDATE items SET group_id = ${idOf} WHERE id IN (${idOf}, ${idOf})`).run(main, main, other)
  db.close()
}

interface Point {
  x: number
  y: number
}

/** Puts the real pointer there on the screen, on macOS, but if `from` is given, only if it is still there. Returns where it was. */
function movePointer(to: Point, from?: Point): Point {
  const script = `
    ObjC.import('CoreGraphics')
    const { x, y } = $.CGEventGetLocation($.CGEventCreate(null))
    const from = ${JSON.stringify(from ?? null)}
    if (!from || Math.hypot(x - from.x, y - from.y) < 2) $.CGWarpMouseCursorPosition($.CGPointMake(${to.x}, ${to.y}))
    JSON.stringify({ x, y })`
  return JSON.parse(execFileSync('osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8' })) as Point
}

/** How many pictures of the item on the screen there really are, be it thumbnails. */
const picturesOf = (page: Page) =>
  shown(page).evaluate((item) => {
    const images = [...item.querySelectorAll('img')].filter((image) => image.complete && image.naturalWidth > 0)
    return images.length + [...item.querySelectorAll('video')].filter((video) => video.videoWidth > 0).length
  })

/**
 * Lets the pictures and videos of these kinds wait, until the result is called. Unlike `holdMedia`, also those that the
 * window still has in its memory and shows without a request.
 */
async function holdSources(page: Page, kinds: MediaKind[]): Promise<() => Promise<void>> {
  await page.evaluate((kinds) => {
    const image = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!
    const attribute = Object.getOwnPropertyDescriptor(Element.prototype, 'setAttribute')!
    const held: (() => void)[] = []
    const hold = (url: string, set: () => void) => {
      if (kinds.some((kind) => url.startsWith(`winnow://${kind}/`))) held.push(set)
      else set()
    }
    // React sets that of an image in both ways.
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      ...image,
      set(this: HTMLImageElement, url: string) {
        hold(url, () => image.set!.call(this, url))
      },
    })
    Object.defineProperty(Element.prototype, 'setAttribute', {
      ...attribute,
      value(this: Element, name: string, value: string) {
        const set = () => void (attribute.value as Element['setAttribute']).call(this, name, value)
        if (name === 'src') hold(value, set)
        else set()
      },
    })
    window.addEventListener(
      'release sources',
      () => {
        Object.defineProperty(HTMLImageElement.prototype, 'src', image)
        Object.defineProperty(Element.prototype, 'setAttribute', attribute)
        for (const release of held) release()
      },
      { once: true },
    )
  }, kinds)
  return () => page.evaluate(() => void window.dispatchEvent(new Event('release sources')))
}

const playing = (video: Locator) =>
  video.evaluate((video: HTMLVideoElement) => ({
    // Empty until it has begun to load.
    kind: video.currentSrc && new URL(video.currentSrc).hostname,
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
  const drag = async (distance: number, from = { x: 0.5, y: 0.4 }, mouse: RunningApp['uncheckedMouse'] = page.mouse) => {
    const { x, y, width, height } = (await shown(page).boundingBox())!
    const start = { x: x + width * from.x, y: y + height * from.y }
    await page.mouse.move(start.x, start.y)
    await mouse.down()
    await page.mouse.move(start.x + distance, start.y + 10, { steps: 5 })
    await mouse.up()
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
  const video = shown(page).locator('video')
  const seeks = await video.evaluateHandle((video) => {
    const seeks = { count: 0 }
    video.addEventListener('seeking', () => seeks.count++)
    return seeks
  })
  await drag(300, { x: 0.3, y: ((await video.boundingBox())!.height - 5) / height }, app.uncheckedMouse)
  await expect.poll(async () => (await seeks.jsonValue()).count).toBeGreaterThan(0)
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  expect(stored(project)).toEqual({})
})

for (const place of ['at the edge of the window', 'where the drag begins']) {
  test(`the real pointer ${place} does not come between what a test does with the mouse`, async ({ launch, exports }, testInfo) => {
    test.skip(process.platform !== 'darwin', 'Only macOS tells the window about a pointer that rests')
    const project = testInfo.outputPath('project')
    let app = await launch()
    await review(app, project, exports.dir, ['folder'])
    await startSwiping(app.page)
    await expectShown(app.page, 'VIDEO_0001.3gp', '1 / 10')
    const card = (await shown(app.page).locator('.card').boundingBox())!
    const start = { x: Math.round(card.x + card.width / 2), y: Math.round(card.y + card.height / 2) }
    const window = await app.page.evaluate(() => ({ x: screenX, y: screenY + outerHeight - innerHeight, width: innerWidth }))
    await app.close()

    // Where the window can be resized, macOS would tell it about a pointer that rests, when a test's changes the cursor.
    const there = place === 'where the drag begins' ? start : { x: window.width - 4, y: 500 }
    const real = { x: window.x + there.x, y: window.y + there.y }
    const before = movePointer(real)
    try {
      // Comes up under it.
      app = await launch()
      const { page } = app
      await page.getByRole('button', { name: 'Review' }).click()
      await startSwiping(page)
      await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      await page.waitForTimeout(300)
      await page.mouse.move(start.x + 200, start.y, { steps: 5 })
      await expect(page.locator('[data-dragging="staged"]')).toHaveCount(1)
      await page.mouse.up()
      await expectShown(page, 'lighthouse.jpg', '2 / 10')
      expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'staged' })
    } finally {
      // Unless someone has moved it meanwhile.
      movePointer(before, real)
    }
  })
}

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
  // What was on the screen isn't staged any more.
  await expect(page.getByText('Nothing here is staged.')).toBeVisible()
  await expect(shown(page)).toHaveCount(0)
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

test('while a decision is being stored, the buttons are disabled and look it', async ({ launch, exports }, testInfo) => {
  const app = await launch()
  await review(app, testInfo.outputPath('project'), exports.dir, ['folder'])
  const { page } = app
  await startSwiping(page)
  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  const buttons = ['Discard', 'Skip', 'Stage'].map((name) => button(page, name))
  const borderOf = (button: Locator) => button.evaluate((button) => getComputedStyle(button).borderTopColor)
  const border = await borderOf(button(page, 'Skip'))
  for (const button of buttons) await expect(button).toHaveCSS('opacity', '1')
  await button(page, 'Stage').hover()
  expect(await borderOf(button(page, 'Stage'))).not.toBe(border)

  const release = await app.hold('review:decide')
  // The pointer stays on the button.
  await button(page, 'Stage').click()
  for (const button of buttons) {
    await expect(button).toBeDisabled()
    await expect(button).toHaveCSS('opacity', '0.55')
    await expect(button).toHaveCSS('border-top-color', border)
  }
  await expect(shown(page)).toHaveAccessibleName('VIDEO_0001.3gp')
  await release()
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  for (const button of buttons) {
    await expect(button).toBeEnabled()
    await expect(button).toHaveCSS('opacity', '1')
  }
})

test('what a scan has grouped otherwise is shown again before it is decided about', async ({ launch }, testInfo) => {
  await addPhotos(testInfo.outputPath('photos'), ['a.png', 'b.png', 'c.png'])
  const app = await launch()
  const project = testInfo.outputPath('project')
  await review(app, project, testInfo.outputDir, ['photos'])
  const { page } = app
  await startSwiping(page)
  await expectShown(page, 'a.png', '1 / 3')
  const [first, other] = ['a.png', 'b.png']
  group(project, first, other)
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

test('what is held down does nothing more than once', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  await startSwiping(page)
  /** As long as the next items take to get ready, and more. */
  const holdEnter = async (control: Locator) => {
    await control.focus()
    for (let count = 0; count < 4; count++) {
      await page.keyboard.down('Enter')
      await page.waitForTimeout(300)
    }
    await page.keyboard.up('Enter')
  }

  await expectShown(page, 'VIDEO_0001.3gp', '1 / 10')
  await holdEnter(button(page, 'Discard'))
  await expectShown(page, 'lighthouse.jpg', '2 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'discarded' })
  await holdEnter(button(page, 'Stage'))
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'discarded', 'lighthouse.jpg': 'staged' })
  await holdEnter(button(page, 'Skip'))
  await expectShown(page, 'IMG_0102.HEIC', '3 / 10')
  await holdEnter(page.getByRole('button', { name: 'Undo' }))
  await expectShown(page, 'IMG_0101.HEIC', '3 / 10')
  expect(stored(project)).toEqual({ 'VIDEO_0001.3gp': 'discarded', 'lighthouse.jpg': 'staged' })

  // Each press counts, though, also of Space, and a click without one, as a screen reader makes it.
  await button(page, 'Stage').focus()
  await page.keyboard.press('Enter')
  await expectShown(page, 'IMG_0102.HEIC', '4 / 10')
  await page.keyboard.press('Space')
  await expectShown(page, 'IMG_0103.HEIC', '5 / 10')
  await button(page, 'Discard').evaluate((button: HTMLButtonElement) => button.click())
  await expectShown(page, 'hevc.mov', '6 / 10')
  const five = {
    'VIDEO_0001.3gp': 'discarded',
    'lighthouse.jpg': 'staged',
    'IMG_0101.HEIC': 'staged',
    'IMG_0101.MOV': 'staged',
    'IMG_0102.HEIC': 'staged',
    'IMG_0103.HEIC': 'discarded',
  }
  expect(stored(project)).toEqual(five)

  // Pressed on one item and let go on the next: with the mouse, and with Space on the button that has the focus.
  await button(page, 'Stage').hover()
  await page.mouse.down()
  await page.keyboard.press('ArrowDown')
  await expectShown(page, 'clip.mp4', '6 / 10')
  await page.mouse.up()
  await button(page, 'Stage').focus()
  await page.keyboard.down('Space')
  await page.keyboard.press('ArrowDown')
  await expectShown(page, 'trimmed.mov', '6 / 10')
  await page.keyboard.up('Space')
  await page.waitForTimeout(300)
  await expectShown(page, 'trimmed.mov', '6 / 10')
  expect(stored(project)).toEqual(five)
})

for (const held of ['Space', 'the mouse']) {
  test(`${held} counts only for the item that it was pressed on, whatever else is pressed meanwhile`, async ({ launch }, testInfo) => {
    test.setTimeout(120_000)
    const names = Array.from({ length: 40 }, (_, index) => `${String(index).padStart(2, '0')}.png`)
    await addPhotos(testInfo.outputPath('photos'), names)
    const project = testInfo.outputPath('project')
    const app = await launch()
    await review(app, project, testInfo.outputDir, ['photos'])
    const { page } = app
    const { keyboard, mouse } = page
    await startSwiping(page)
    const control = (name: string) => (name === 'Undo' ? page.getByRole('button', { name }) : button(page, name))
    const card = (await shown(page).locator('.card').boundingBox())!
    const [x, y] = [card.x + card.width / 2, card.y + card.height / 2]
    const drag = async () => {
      await mouse.move(x, y)
      await mouse.down()
      await mouse.move(x + 200, y, { steps: 5 })
    }

    const controls = ['Discard', 'Stage', 'Skip', 'Undo']
    /** What is held, and how it is let go. */
    const holds: { title: string; isMouse: boolean; press: () => Promise<void>; release: () => Promise<void> }[] = [
      ...controls.map((name) => ({
        title: `Space on ${name}`,
        isMouse: false,
        press: async () => {
          await control(name).focus()
          await keyboard.down('Space')
        },
        release: () => keyboard.up('Space'),
      })),
      ...controls.map((name) => ({
        title: `the mouse on ${name}`,
        isMouse: true,
        press: async () => {
          await control(name).hover()
          await mouse.down()
        },
        release: () => mouse.up(),
      })),
      { title: 'a drag', isMouse: true, press: drag, release: () => mouse.up() },
    ]
    /** What shows another item meanwhile, or the same one anew. */
    const changes: { title: string; needsMouse?: boolean; change: () => Promise<void> }[] = [
      { title: 'a click on Skip', needsMouse: true, change: () => control('Skip').click() },
      { title: 'a click on Stage', needsMouse: true, change: () => control('Stage').click() },
      { title: 'a drag', needsMouse: true, change: async () => (await drag(), await mouse.up()) },
      { title: 'the key to skip', change: () => keyboard.press('ArrowDown') },
      { title: 'the key to stage', change: () => keyboard.press('ArrowRight') },
      { title: 'a screen reader', change: () => control('Discard').evaluate((button: HTMLButtonElement) => button.click()) },
      {
        title: 'Enter on the button with the focus',
        change: async () => {
          await control('Discard').evaluate((button: HTMLButtonElement) => button === document.activeElement || button.focus())
          await keyboard.press('Enter')
        },
      },
      {
        title: 'leaving and coming back',
        change: async () => {
          const name = await shown(page).getAttribute('aria-label')
          await keyboard.press('ArrowDown')
          await expect(shown(page)).not.toHaveAccessibleName(name!)
          await keyboard.press('z')
          await expect(shown(page)).toHaveAccessibleName(name!)
        },
      },
    ]
    const state = async () => ({ name: await shown(page).getAttribute('aria-label'), stored: stored(project) })
    const isSeen = () => expect(button(page, 'Stage')).toBeEnabled()

    for (const { title, isMouse, press, release } of holds) {
      if (isMouse !== (held === 'the mouse')) continue
      for (const { title: other, needsMouse, change } of changes) {
        if (isMouse && needsMouse) continue
        await test.step(`${title}, then ${other}`, async () => {
          await isSeen()
          const { name } = await state()
          await press()
          await change()
          if (other !== 'leaving and coming back') await expect(shown(page)).not.toHaveAccessibleName(name!)
          await isSeen()
          const before = await state()
          await release()
          await page.waitForTimeout(150)
          await isSeen()
          expect.soft(await state(), `${title}, then ${other}`).toEqual(before)
        })
      }
    }
  })
}

for (const pressed of ['a button', 'the card']) {
  test(`pressing ${pressed} before there is something to see decides nothing later`, async ({ launch }, testInfo) => {
    await addPhotos(testInfo.outputPath('photos'), ['a.png', 'b.png'])
    const project = testInfo.outputPath('project')
    const app = await launch()
    await review(app, project, testInfo.outputDir, ['photos'])
    const { page } = app
    const { keyboard, mouse } = page
    const release = await holdSources(page, ['thumb', 'media'])
    await startSwiping(page)
    await expect(shown(page)).toHaveAccessibleName('a.png')
    await expect(button(page, 'Discard')).toBeDisabled()

    await button(page, 'Discard').focus()
    await keyboard.down('Space')
    const target = pressed === 'the card' ? shown(page).locator('.card') : button(page, 'Stage')
    await target.hover()
    await mouse.down()
    await release()
    await expectShown(page, 'a.png', '1 / 2')
    if (pressed === 'the card') {
      const { x, y, width, height } = (await target.boundingBox())!
      await mouse.move(x + width / 2 + 200, y + height / 2, { steps: 5 })
      await expect(page.locator('[data-dragging]')).toHaveCount(1)
    }
    await mouse.up()
    await keyboard.up('Space')
    await page.waitForTimeout(200)
    await expectShown(page, 'a.png', '1 / 2')
    expect(stored(project)).toEqual({})
  })
}

test('a press counts if nothing else came up, and only on the button that it began on', async ({ launch }, testInfo) => {
  await addPhotos(testInfo.outputPath('photos'), ['a.png', 'b.png', 'c.png', 'd.png'])
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, testInfo.outputDir, ['photos'])
  const { page } = app
  const { keyboard } = page
  await startSwiping(page)
  await expectShown(page, 'a.png', '1 / 4')

  // Held while the focus goes to another button. Pressing a key that is down repeats it.
  await button(page, 'Discard').focus()
  await keyboard.down('Space')
  await button(page, 'Stage').focus()
  await keyboard.down('Space')
  await keyboard.up('Space')
  // Let go where the window doesn't hear about it.
  await keyboard.down('Space')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await keyboard.up('Space')
  await page.waitForTimeout(200)
  await expectShown(page, 'a.png', '1 / 4')
  expect(stored(project)).toEqual({})

  // A click that shows nothing else takes nothing away from the key.
  await button(page, 'Discard').focus()
  await keyboard.down('Space')
  await page.locator('.position').hover()
  await page.mouse.down()
  await page.mouse.up()
  await page.waitForTimeout(200)
  await keyboard.up('Space')
  await expectShown(page, 'b.png', '2 / 4')
  expect(stored(project)).toEqual({ 'a.png': 'discarded' })
  // Nor does what was dropped before keep the next press from counting.
  await button(page, 'Stage').click()
  await expectShown(page, 'c.png', '3 / 4')
  await button(page, 'Skip').focus()
  await keyboard.press('Space')
  await expectShown(page, 'd.png', '3 / 4')
  expect(stored(project)).toEqual({ 'a.png': 'discarded', 'b.png': 'staged' })
})

test('a press that ended elsewhere does not become a drag', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  await startSwiping(page)
  await page.keyboard.press('ArrowDown')
  await expectShown(page, 'lighthouse.jpg', '1 / 10')
  const card = (await shown(page).locator('.card').boundingBox())!
  const [x, y] = [card.x + card.width / 2, card.y + card.height / 2]
  const dragged = page.locator('[data-dragging]')
  const press = async () => {
    await page.mouse.move(x, y)
    await page.mouse.down()
  }
  /** Goes to where a drag would decide, clicks there, and expects that it was only a click. */
  const expectNoDrag = async () => {
    await page.mouse.move(x + 200, y, { steps: 5 })
    await expect(dragged).toHaveCount(0)
    await page.mouse.click(x + 200, y)
    await page.waitForTimeout(200)
    await expectShown(page, 'lighthouse.jpg', '1 / 10')
    expect(stored(project)).toEqual({})
  }

  await press()
  await page.mouse.move(x, card.y + card.height + 15)
  await page.mouse.up()
  await page.mouse.move(x, y)
  await expectNoDrag()

  // Let go while another button is down.
  await press()
  await page.mouse.down({ button: 'right' })
  await page.mouse.up()
  await expectNoDrag()
  await page.mouse.up({ button: 'right' })

  // The window lost the focus, before the drag began and during it.
  for (const distance of [0, 200]) {
    await press()
    await page.mouse.move(x + distance, y, { steps: 5 })
    await expect(dragged).toHaveCount(distance ? 1 : 0)
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await page.mouse.move(x + 210, y)
    await expect(dragged).toHaveCount(0)
    await page.mouse.up()
    await expectNoDrag()
  }

  // Lost to something else, like a gesture of the system.
  await press()
  await page.mouse.move(x + 200, y, { steps: 5 })
  await expect(dragged).toHaveCount(1)
  await shown(page).locator('.card').evaluate((card) => {
    for (let id = 0; id < 10; id++) if (card.hasPointerCapture(id)) card.releasePointerCapture(id)
  })
  await page.mouse.move(x + 210, y)
  await expect(dragged).toHaveCount(0)
  await page.mouse.up()
  await expectNoDrag()
})

test('who comes back to a group sees all of it before it is decided about', async ({ launch }, testInfo) => {
  const names = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png', 'g.png', 'h.png', 'i.png', 'j.png']
  await addPhotos(testInfo.outputPath('photos'), names)
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, testInfo.outputDir, ['photos'])
  const { page } = app
  group(project, 'a.png', 'j.png')
  await page.getByRole('button', { name: 'Sources' }).click()
  await page.getByRole('button', { name: 'Review' }).click()
  await startSwiping(page)
  await expectShown(page, 'a.png', '1 / 9')
  expect(await picturesOf(page)).toBe(2)

  // It is so far back in the queue after the skip that it isn't kept ready.
  const release = await app.hold('review:details')
  await page.keyboard.press('ArrowDown')
  await expect(shown(page)).toHaveAccessibleName('b.png')
  await page.keyboard.press('z')
  await expect(shown(page)).toHaveAccessibleName('a.png')
  await page.keyboard.press('ArrowLeft')
  await expect(button(page, 'Discard')).toBeDisabled()
  // Nor later, however long it takes.
  await page.waitForTimeout(400)
  await expect(button(page, 'Discard')).toBeDisabled()
  await page.keyboard.press('ArrowLeft')
  await release()
  await expectShown(page, 'a.png', '1 / 9')
  expect(stored(project)).toEqual({})
  expect(await picturesOf(page)).toBe(2)
  await page.keyboard.press('ArrowLeft')
  await expectShown(page, 'b.png', '2 / 9')
  expect(stored(project)).toEqual({ 'a.png': 'discarded', 'j.png': 'discarded' })
})

test('who comes back to a video that needs a preview sees something of it before it is decided about', async ({ launch, exports }, testInfo) => {
  const project = testInfo.outputPath('project')
  const app = await launch()
  await app.keepOnTop()
  await review(app, project, exports.dir, ['folder'])
  const { page } = app
  await page.evaluate(() => {
    HTMLMediaElement.prototype.canPlayType = () => ''
  })
  await startSwiping(page)
  for (const name of QUEUE.slice(0, QUEUE.indexOf('hevc.mov'))) {
    await expect(shown(page)).toHaveAccessibleName(name)
    await expect(button(page, 'Stage')).toBeEnabled()
    await page.keyboard.press('ArrowRight')
  }
  const before = stored(project)
  const video = shown(page).locator('video')
  const leaveAndComeBack = async () => {
    // Only four others are left, so it stays among those kept ready.
    await page.keyboard.press('ArrowDown')
    await expect(shown(page)).toHaveAccessibleName('clip.mp4')
    await page.waitForTimeout(300)
    await page.keyboard.press('z')
    await expect(shown(page)).toHaveAccessibleName('hevc.mov')
    await page.waitForTimeout(400)
  }

  const expectPlaying = async () => {
    await expect(shown(page)).toHaveAccessibleName('hevc.mov')
    await expect.poll(async () => (await playing(video)).width).toBe(48)
    await expect(button(page, 'Stage')).toBeEnabled()
  }

  // The thumbnail stands in for the preview, as it did the first time.
  await expectPlaying()
  const releasePreview = await holdSources(page, ['preview'])
  await leaveAndComeBack()
  expect(await picturesOf(page)).toBe(1)
  await expect(button(page, 'Discard')).toBeEnabled()
  await releasePreview()

  // Without that either, there is nothing to decide about.
  await expectPlaying()
  const releaseBoth = await holdSources(page, ['thumb', 'preview'])
  await leaveAndComeBack()
  expect(await picturesOf(page)).toBe(0)
  await expect(button(page, 'Discard')).toBeDisabled()
  await page.keyboard.press('ArrowLeft')
  await page.waitForTimeout(200)
  expect(stored(project)).toEqual(before)
  await releaseBoth()
  await expect(button(page, 'Discard')).toBeEnabled()
  await page.keyboard.press('ArrowLeft')
  await expect(shown(page)).toHaveAccessibleName('clip.mp4')
  expect(stored(project)).toEqual({ ...before, 'hevc.mov': 'discarded' })
})

test('undoing an action about 80,000 items does not freeze the window', async ({ launch }, testInfo) => {
  test.setTimeout(180_000)
  const count = 80_010
  const project = testInfo.outputPath('project')
  await createLargeProject(await launch(), project, testInfo.outputPath('photos'), count)
  // As if all but the last ten had been selected in the folder view.
  const db = new DatabaseSync(join(project, 'winnow.db'))
  db.exec(`
    INSERT INTO actions (id, decision, made_at) VALUES (1, 'staged', 0);
    INSERT INTO action_items SELECT 1, id, decision, decided_at FROM items ORDER BY id LIMIT 80000;
    UPDATE items SET decision = 'staged', decided_at = 0 WHERE id IN (SELECT item_id FROM action_items)`)
  db.close()

  const { page } = await launch()
  await page.getByRole('button', { name: 'Review' }).click()
  await expect(page.getByRole('option').first()).toBeVisible({ timeout: 30_000 })
  await startSwiping(page)
  await expectShown(page, 'IMG_80000.jpg', '1 / 10')
  await page.evaluate(() => {
    const tasks: number[] = []
    new PerformanceObserver((list) => tasks.push(...list.getEntries().map(({ duration }) => duration))).observe({ type: 'longtask' })
    Object.assign(window, { tasks })
  })
  await page.keyboard.press('z')
  await expect(shown(page)).toHaveAccessibleName('IMG_00000.jpg', { timeout: 60_000 })
  await expect(page.getByRole('status')).toHaveText('Undid staging 80,000 items.')
  await expectShown(page, 'IMG_00000.jpg', '1 / 80,010')
  // Long tasks are reported a little later.
  await page.waitForTimeout(500)
  const tasks = await page.evaluate(() => (window as unknown as { tasks: number[] }).tasks)
  testInfo.annotations.push({ type: 'long tasks', description: JSON.stringify(tasks) })
  expect(Math.max(0, ...tasks)).toBeLessThan(1000)
})

test('what its source excludes is not in the queue, unless the project includes it', async ({ launch, exports }, testInfo) => {
  const inICloud = exports.expected.items.filter(({ locations }) => locations[0]!.source === 'icloud')
  const isExcluded = ({ flags }: (typeof inICloud)[number]) => flags.includes('hidden') || flags.includes('deleted')
  const reviewed = (items: typeof inICloud) => new Set(items.map(({ sha1, group }) => group ?? sha1)).size
  const [all, hidden] = [reviewed(inICloud), reviewed(inICloud.filter(isExcluded))]
  const excludedNames = inICloud.filter(isExcluded).map(({ locations }) => locations[0]!.path.split('/').at(-1)!)
  const project = testInfo.outputPath('project')
  const app = await launch()
  await review(app, project, exports.dir, ['icloud'])
  const { page } = app
  const name = () => shown(page).getAttribute('aria-label')
  /** The names of all in the queue. Skips each, so they come again. */
  const goThrough = async (count: number) => {
    const names: string[] = []
    for (let index = 0; index < count; index++) {
      await expect(page.getByText(`1 / ${count}`, { exact: true })).toBeVisible()
      names.push((await name())!)
      await page.keyboard.press('ArrowDown')
      if (count > 1) await expect(shown(page)).not.toHaveAccessibleName(names.at(-1)!)
    }
    expect(new Set(names).size).toBe(count)
    return names
  }
  const include = async (isOn: boolean) => {
    await page.getByRole('button', { name: 'Sources' }).click()
    const setting = page.getByRole('checkbox', { name: 'Include items excluded by their source' })
    await setting.click()
    await expect(setting).toBeChecked({ checked: isOn })
    await page.getByRole('button', { name: 'Review' }).click()
  }

  /** With those that get ready out of sight. */
  const inPage = () => page.locator('article').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')!))
  const count = (filter: string) => page.getByRole('group', { name: 'Filter' }).getByRole('button', { name: filter })

  await startSwiping(page)
  await expectShown(page, (await name())!, `1 / ${all - hidden}`)
  expect(await inPage()).toHaveLength(Math.min(all - hidden, 6))
  expect((await inPage()).filter((name) => excludedNames.includes(name))).toEqual([])
  await expect(count('Unreviewed')).toHaveText(`Unreviewed ${all - hidden}`)
  for (const name of await goThrough(all - hidden)) expect(excludedNames).not.toContain(name)
  await include(true)
  await expect(count('Unreviewed')).toHaveText(`Unreviewed ${all}`)
  expect(await goThrough(all)).toEqual(expect.arrayContaining(excludedNames))
  while (!excludedNames.includes((await name())!)) {
    const before = (await name())!
    await page.keyboard.press('ArrowDown')
    await expect(shown(page)).not.toHaveAccessibleName(before)
  }
  const discarded = (await name())!
  await expectShown(page, discarded, `1 / ${all}`)
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('status')).toHaveText(`${discarded} discarded.`)
  expect(stored(project)).toEqual({ [discarded]: 'discarded' })

  // An undo says that it was about something that isn't shown, and what is on the screen stays.
  await include(false)
  const first = (await name())!
  await expectShown(page, first, `1 / ${all - hidden}`)
  const release = await app.hold('review:get')
  await page.keyboard.press('z')
  await expect(page.getByRole('status')).toHaveText('Undid discarding 1 item, hidden by source.')
  expect(stored(project)).toEqual({})
  // The undo isn't done before the window knows what is shown now. Until then the keys do nothing, and the buttons say so.
  for (const name of ['Discard', 'Skip', 'Stage']) await expect(button(page, name)).toBeDisabled()
  await page.keyboard.press('ArrowDown')
  await expect(shown(page)).toHaveAccessibleName(first)
  await release()
  await expectShown(page, first, `1 / ${all - hidden}`)

  // As if a scan found that the source excludes the one on the screen, and one that was skipped. The window doesn't know yet.
  await page.keyboard.press('ArrowDown')
  await expect(shown(page)).not.toHaveAccessibleName(first)
  const second = (await name())!
  await expectShown(page, second, `1 / ${all - hidden}`)
  const db = new DatabaseSync(join(project, 'winnow.db'))
  for (const name of [first, second]) db.prepare("UPDATE files SET hidden = 1 WHERE path LIKE '%/' || ?").run(name)
  db.close()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('alert')).toContainText('Nothing was decided')
  await expect(page.getByText(`1 / ${all - hidden - 2}`, { exact: true })).toBeVisible()
  expect([first, second]).not.toContain(await name())
  expect(stored(project)).toEqual({})
  expect((await inPage()).filter((name) => [first, second].includes(name))).toEqual([])

  // There is no way back to what was skipped, so what is on the screen stays.
  const third = (await name())!
  await page.keyboard.press('z')
  await expect(page.getByRole('status')).toHaveText(`Can’t go back to ${first}, because it is no longer shown here.`)
  await expectShown(page, third, `1 / ${all - hidden - 2}`)
  // The next decision is about that one, and only that.
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('status')).toHaveText(`${third} staged.`)
  expect(Object.keys(stored(project))).toContain(third)
  expect(Object.keys(stored(project))).not.toContain(first)
  expect(Object.keys(stored(project))).not.toContain(second)
})
