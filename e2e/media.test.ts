import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import type { Expected } from '../scripts/fixtures/expected.ts'
import { snapshot } from '../scripts/fixtures/snapshot.ts'
import { type MediaKind, mediaUrl } from '../src/shared/api'
import { addSource, createProject, source, test } from './project'

const hashAt = ({ items }: Expected, path: string) =>
  items.find(({ locations }) => locations.some((location) => location.source === 'folder' && location.path === path))!.sha1

/** The size of a picture as the window shows it. Rejects if it can't. */
const showImage = (page: Page, kind: MediaKind, hash: string) =>
  page.evaluate(async (url) => {
    const image = new Image()
    image.src = url
    await image.decode()
    return [image.naturalWidth, image.naturalHeight]
  }, mediaUrl(kind, hash))

/** Plays it to the end, after jumping to `from`. */
const playVideo = (page: Page, kind: MediaKind, hash: string, from = 0) =>
  page.evaluate(
    async ([url, from]) => {
      const video = document.createElement('video')
      video.muted = true
      video.src = url
      const event = (name: string) =>
        new Promise((resolve, reject) => {
          video.addEventListener(name, resolve, { once: true })
          video.addEventListener('error', () => reject(new Error(video.error?.message)), { once: true })
        })
      await event('loadeddata')
      const ended = event('ended')
      if (from > 0) video.currentTime = from
      await video.play()
      await ended
      return [video.videoWidth, video.videoHeight]
    },
    [mediaUrl(kind, hash), from] as const,
  )

test('the window shows the photos and videos of a source', async ({ launch, exports }, testInfo) => {
  const { dir, expected } = exports
  const before = snapshot(dir)
  const { page, ...app } = await launch()
  await createProject({ page, ...app }, testInfo.outputPath('project'))
  await addSource({ page, ...app }, join(dir, 'folder'))
  await expect(source(page, 'folder')).toContainText('Scanned')

  const heic = hashAt(expected, '2023/Phone/IMG_0103.HEIC')
  await page.evaluate((hash) => window.winnow.setVisibleItems([hash]), heic)
  const answer = await page.evaluate(async (url) => {
    const response = await fetch(url)
    const start = new Uint8Array(await response.arrayBuffer()).slice(0, 3)
    return { status: response.status, type: response.headers.get('content-type'), start: [...start] }
  }, mediaUrl('thumb', heic))
  expect(answer).toEqual({ status: 200, type: 'image/jpeg', start: [0xff, 0xd8, 0xff] })

  // The one with a thumbnail in it, which is smaller than the photo.
  const withThumbnail = hashAt(expected, '2023/Phone/IMG_0102.HEIC')
  expect(await showImage(page, 'thumb', withThumbnail)).toEqual([288, 192])
  expect(await showImage(page, 'media', withThumbnail)).toEqual([384, 256])
  expect(await showImage(page, 'thumb', hashAt(expected, '2023/Phone/hevc.mov'))).toEqual([48, 32])
  expect(await showImage(page, 'media', hashAt(expected, '2022/Coast/lighthouse.jpg'))).toEqual([48, 32])
  // A placeholder.
  expect(await showImage(page, 'thumb', hashAt(expected, '2023/Camera/DSC_0001.NEF'))).toEqual([320, 320])

  expect(await playVideo(page, 'media', hashAt(expected, '2023/Camera/clip.mp4'), 0.2)).toEqual([48, 32])
  expect(await playVideo(page, 'preview', hashAt(expected, '2023/Phone/hevc.mov'))).toEqual([48, 32])
  expect(snapshot(dir)).toEqual(before)
})
