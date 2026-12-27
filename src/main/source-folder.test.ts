import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Expected } from '../../scripts/fixtures/expected.ts'
import { generateFixtures } from '../../scripts/fixtures/generate.ts'
import { inspectSource } from './source-folder'

let root: string
let fixtures: string
let expected: Expected

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-source-'))
  fixtures = join(root, 'fixtures')
  expected = (await generateFixtures(fixtures)).expected
}, 60_000)

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

/** Writes the files into a new folder and returns its path. */
function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(root, 'source-'))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

test('detects the kind of every fixture source and counts its media', { timeout: 60_000 }, async () => {
  const kinds = ['google-takeout', 'google-takeout', 'icloud', 'folder', 'google-takeout']
  expect(expected.sources.map(({ kind }) => kind)).toEqual(kinds)
  for (const { name, kind, mediaFiles } of expected.sources) {
    expect(await inspectSource(join(fixtures, name)), name).toEqual({ kind, mediaFiles })
  }
})

test('detects a Takeout with localized folder and album file names, from any level', async () => {
  const takeout = join(root, 'localized')
  cpSync(join(fixtures, 'takeout-2'), takeout, { recursive: true })
  const photos = join(takeout, 'Takeout/Google Fotos')
  renameSync(join(takeout, 'Takeout/Google Photos'), photos)
  renameSync(join(photos, 'Photos from 2022'), join(photos, 'Fotos von 2022'))
  renameSync(join(photos, 'Photos from 2023'), join(photos, '2023 年の写真'))
  renameSync(join(photos, 'Family reunion/metadata.json'), join(photos, 'Family reunion/Metadaten.json'))

  const kind = 'google-takeout'
  expect(await inspectSource(takeout)).toEqual({ kind, mediaFiles: 3 })
  expect(await inspectSource(photos)).toEqual({ kind, mediaFiles: 3 })
  expect(await inspectSource(join(photos, 'Fotos von 2022'))).toEqual({ kind, mediaFiles: 1 })
})

test('detects an iCloud export split over several parts', async () => {
  const dir = folder({
    'iCloud Photos Part 1 of 2/Photos/IMG_0001.JPG': '',
    'iCloud Photos Part 1 of 2/Photos/Photo Details.csv': 'imgName',
    'iCloud Photos Part 2 of 2/Photos/IMG_0002.HEIC': '',
    'iCloud Photos Part 2 of 2/Photos/Photo Details-1.csv': 'imgName',
  })
  expect(await inspectSource(dir)).toEqual({ kind: 'icloud', mediaFiles: 2 })
})

test('takes a folder named like a Takeout, with JSON from other tools, for a plain folder', async () => {
  const dir = folder({
    'Takeout/Google Photos/Photos from 2019/IMG_1.jpg': '',
    'Takeout/Google Photos/Photos from 2019/IMG_1.jpg.json': '[{ "SourceFile": "IMG_1.jpg" }]',
    'Takeout/Google Photos/Photos from 2019/broken.json': '{ "photoTakenTime"',
    'Takeout/Google Photos/Photos from 2019/details.csv': 'imgName',
  })
  expect(await inspectSource(dir)).toEqual({ kind: 'folder', mediaFiles: 1 })
})

test.each([
  ['z.jpg', 'z.jpg.json'],
  ['z(1).jpg', 'z.jpg.supplemental-metadata(1).json'],
  ['z-original_00000000-0000-4000-8000-000000000001_P.jpg', 'z-original_00000000-0000-4000-8000-00000000000.json'],
])('finds the Takeout JSON of %s among other JSON files', async (photo, sidecar) => {
  const others = Object.fromEntries(['a', 'b', 'c', 'd'].map((name) => [`${name}.json`, '{}']))
  const dir = folder({ ...others, [photo]: '', [sidecar]: '{ "photoTakenTime": {} }' })
  expect(await inspectSource(dir)).toEqual({ kind: 'google-takeout', mediaFiles: 1 })
})

test('counts media by extension, whatever its case, and not what only looks like it', async () => {
  const dir = folder({
    'a.JPG': '', 'b.HeIc': '', 'c.dng': '', 'deep/down/d.MOV': '', 'album.jpg/e.webp': '',
    '._a.JPG': '', 'jpg': '', 'a.JPG.xmp': '', 'notes.txt': '', 'MVIMG.MP': '',
  })
  expect(await inspectSource(dir)).toEqual({ kind: 'folder', mediaFiles: 5 })
})

// Windows allows creating links only to administrators.
test.skipIf(process.platform === 'win32')('does not follow symbolic links', async () => {
  const dir = folder({ 'a.jpg': '' })
  symlinkSync(dir, join(dir, 'loop'))
  symlinkSync(join(dir, 'a.jpg'), join(dir, 'b.jpg'))
  expect(await inspectSource(dir)).toEqual({ kind: 'folder', mediaFiles: 1 })
})
