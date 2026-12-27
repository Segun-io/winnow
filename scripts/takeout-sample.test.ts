// `WINNOW_TAKEOUT_SAMPLE=<folder> pnpm sample:takeout`: scans an extracted Google Takeout and reports how many of its
// photos and videos were matched to a JSON file. Real exports are private, so this prints counts only: no names, no
// dates, and no messages, which can have a path in them. It is a test because that is how the code of the app runs
// outside of Electron.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { generateFixtures } from './fixtures/generate.ts'
import { printReport, SAMPLE_TIMEOUT, scanSample } from './sample'
import { reportTakeout } from './takeout-report'

const sample = process.env.WINNOW_TAKEOUT_SAMPLE
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'winnow-sample-'))
  mkdirSync(join(root, 'project'))
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const scanAndReport = (folder: string) => scanSample(join(root, 'project'), folder, 'google-takeout', reportTakeout)

test('counts what a Takeout fixture has', async () => {
  await generateFixtures(join(root, 'fixtures'))
  expect(await scanAndReport(join(root, 'fixtures/takeout-names'))).toEqual({
    '% of media files matched to a usable JSON file': 92.7,
    'Media files': 55,
    'With a date from a JSON file': 51,
    'In an album': 5,
    'Edited copies, grouped with their original': 6,
    'Favorite': 0,
    'Archived': 0,
    'Trashed': 1,
    'Shared by a partner': 0,
    'Media files that could not be read': 0,
    'Albums': 1,
    'Matched by their own name': 41,
    'Matched as the video of a photo': 3,
    'Matched as a numbered file with a long name': 1,
    'Matched as an edited copy': 6,
    'With a damaged JSON file only by name': 0,
    'Without a JSON file': 4,
    'JSON files about a photo or video': 42,
    'JSON files matched to no photo or video': 1,
    'JSON files with a problem': 0,
  })
}, 60_000)

test('counts what cannot be used, and JSON files in folders without media', async () => {
  const [year, more] = [join(root, 'takeout/2020'), join(root, 'takeout/more')]
  for (const dir of [year, more]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(year, 'a.jpg'), 'a')
  writeFileSync(join(year, 'a.jpg.json'), '{')
  writeFileSync(join(more, 'b.jpg.json'), '{ "title": "b.jpg", "photoTakenTime": { "timestamp": "1" } }')
  writeFileSync(join(more, 'c.jpg.json'), '')
  expect(await scanAndReport(join(root, 'takeout'))).toMatchObject({
    '% of media files matched to a usable JSON file': 0,
    'Matched by their own name': 0,
    'With a damaged JSON file only by name': 1,
    'Without a JSON file': 0,
    'JSON files about a photo or video': 1,
    'JSON files matched to no photo or video': 1,
    'JSON files with a problem': 2,
  })
}, 60_000)

test.skipIf(!sample || process.env.CI)('reports on the sample', { timeout: SAMPLE_TIMEOUT }, () =>
  printReport(() => scanAndReport(sample!)),
)
