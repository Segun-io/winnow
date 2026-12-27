// Spike #5, throwaway: which broken exports does the `immich-go archive` comparison catch, and which does it miss?
// Each case removes nothing the user discarded; it only breaks the export. A case that reports 0 differences is a
// gap that the CI check has to cover some other way.
// Run: node spike/immich-go/broken-exports.ts <fixtures> <immich-go> <workdir>
import { cpSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { archive, compare, linkTree, readExpected } from './lib.ts'

const [fixtures, immichGo, work] = process.argv.slice(2)
if (!fixtures || !immichGo || !work) throw new Error('usage: broken-exports.ts <fixtures> <immich-go> <workdir>')
const expected = readExpected(fixtures)

const CASES: { source: string; what: string; skip?: (path: string) => boolean; copy?: boolean }[] = [
  { source: 'takeout-1', what: 'every photo JSON dropped', skip: (p) => p.endsWith('.json') && !p.endsWith('metadata.json') },
  { source: 'takeout-1', what: 'every album metadata.json dropped', skip: (p) => p.endsWith('/metadata.json') },
  { source: 'takeout-1', what: 'album copies dropped, year folders kept', skip: (p) => !p.includes('/Photos from ') && !p.endsWith('.json') },
  { source: 'takeout-1', what: 'one JSON dropped', skip: (p) => p.endsWith('IMG_2003.jpg.supplemental-metadata.json') },
  { source: 'icloud', what: 'Photo Details CSVs dropped', skip: (p) => p.includes('Photo Details') },
  { source: 'icloud', what: 'album CSVs dropped', skip: (p) => p.startsWith('Albums/') },
  { source: 'folder', what: 'XMP dropped', skip: (p) => p.endsWith('.xmp') },
  { source: 'folder', what: 'copied without keeping file times', copy: true },
  { source: 'icloud', what: 'copied without keeping file times', copy: true },
]

for (const { source, what, skip, copy } of CASES) {
  const { kind } = expected.sources.find(({ name }) => name === source)!
  const full = archive(immichGo, kind, join(fixtures, source), join(work, 'broken', 'full'))
  const input = join(work, 'broken', 'in')
  rmSync(input, { recursive: true, force: true })
  if (copy) cpSync(join(fixtures, source), input, { recursive: true })
  else linkTree(join(fixtures, source), input, skip)
  const broken = archive(immichGo, kind, input, join(work, 'broken', 'out'))
  const differences = compare(full.assets, broken.assets, new Set())
  console.log(`${source}: ${what}: ${differences.length} differences${differences.length === 0 ? '  <-- NOT CAUGHT' : ''}`)
}
