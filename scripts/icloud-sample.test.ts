// `WINNOW_ICLOUD_SAMPLE=<folder> pnpm sample:icloud`: scans an extracted iCloud export and reports how much of it got
// metadata. Real exports are private, so this prints counts only: no names, no dates, and no messages, which can have
// a path in them. It is a test because that is how the code of the app runs outside of Electron.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Project } from '../src/main/project'
import { generateFixtures } from './fixtures/generate.ts'
import { reportICloud } from './icloud-report'

const sample = process.env.WINNOW_ICLOUD_SAMPLE
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'winnow-sample-'))
  mkdirSync(join(root, 'project'))
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

async function scanAndReport(folder: string): Promise<Record<string, number>> {
  const project = await Project.create(join(root, 'project'))
  try {
    const id = await project.addSource(folder)
    project.updateSource(id, { kind: 'icloud' })
    project.scan(id)
    const state = await vi.waitUntil(
      async () => {
        const { scan } = (await project.info()).sources[0]!
        return (scan.state === 'finished' || scan.state === 'failed') && scan.state
      },
      { timeout: 24 * 3600_000, interval: 200 },
    )
    if (state === 'failed') throw new Error('The scan failed')
    return await reportICloud(project.db, folder)
  } finally {
    project.close()
  }
}

test('counts what the iCloud fixture has', async () => {
  await generateFixtures(join(root, 'fixtures'))
  expect(await scanAndReport(join(root, 'fixtures/icloud'))).toEqual({
    'Media files': 6,
    'With a CSV date': 5,
    'In an album': 3,
    'Favorite': 1,
    'Hidden': 1,
    'Deleted': 1,
    'Photos without a CSV row': 0,
    'Videos without a CSV row, paired with a photo': 1,
    'Videos without a CSV row, not paired': 0,
    'MOV files without a CSV row, paired with a photo': 1,
    'MOV files without a CSV row, not paired': 0,
    'Videos with a CSV row, paired with a photo': 0,
    'Videos with a CSV row, not paired': 0,
    'Media files that could not be read': 0,
    'Albums': 2,
    'Photo Details files': 2,
    'Photo Details rows without a file': 0,
    'Photo Details rows that contradict another': 0,
    'Photo Details rows with an unknown date': 0,
    'Album rows without a file': 0,
    'Album rows that may mean another file': 0,
    'CSV rows that are damaged': 0,
    'CSV files that are damaged or lack a column': 0,
  })
}, 60_000)

test('counts MOV files without a row apart from other videos', async () => {
  const photos = join(root, 'icloud/Photos')
  mkdirSync(photos, { recursive: true })
  const names = ['1.HEIC', '1.MOV', '2.HEIC', '2.mov', '3.HEIC', '3.MP4', '4.mov', '5.MP4', '6.mp4', '7.MOV']
  for (const name of names) writeFileSync(join(photos, name), name)
  const rows = ['1.HEIC', '2.HEIC', '3.HEIC', '7.MOV'].map((name) => `${name},no,no,no,"Saturday June 4,2022 12:11 PM GMT"`)
  writeFileSync(join(photos, 'Photo Details.csv'), ['imgName,favorite,hidden,deleted,originalCreationDate', ...rows].join('\n'))
  expect(await scanAndReport(join(root, 'icloud'))).toMatchObject({
    'Videos without a CSV row, paired with a photo': 3,
    'Videos without a CSV row, not paired': 3,
    'MOV files without a CSV row, paired with a photo': 2,
    'MOV files without a CSV row, not paired': 1,
  })
}, 60_000)

test.skipIf(!sample || process.env.CI)('reports on the sample', { timeout: 24 * 3600_000 }, async () => {
  let report: Record<string, number>
  try {
    report = await scanAndReport(sample!)
  } catch (error) {
    const { code, name } = error as NodeJS.ErrnoException
    // Not its message or cause.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`The sample could not be scanned (${code ?? name}). Open it in the app to see why.`)
  }
  const width = Math.max(...Object.values(report).map((count) => String(count).length))
  console.log(Object.entries(report).map(([what, count]) => `${String(count).padStart(width)}  ${what}`).join('\n'))
})
