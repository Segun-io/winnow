// Spike #5, throwaway: does `immich-go archive` (no server) report the same for a curated copy as for the full
// source, minus what was removed? Run: node spike/immich-go/archive-roundtrip.ts <fixtures> <immich-go> <workdir>
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { archive, compare, decisionUnits, linkTree, pathsOf, random, readExpected } from './lib.ts'
import type { ArchivedAsset, ExpectedItem, Kind } from './lib.ts'

const [fixtures, immichGo, work] = process.argv.slice(2)
if (!fixtures || !immichGo || !work) throw new Error('usage: archive-roundtrip.ts <fixtures> <immich-go> <workdir>')
const RANDOM_SUBSETS = Number(process.env.SUBSETS ?? 40)

const expected = readExpected(fixtures)
let failures = 0

for (const { name, kind, mediaFiles } of expected.sources) {
  const source = join(fixtures, name)
  const full = archive(immichGo, kind, source, join(work, name, 'full'))
  console.log(`\n## ${name} (${kind}): ${mediaFiles} media files, ${full.assets.length} assets archived`)
  console.log(`   warnings ${full.warnings.length}, errors ${full.errors.length}`)
  for (const line of full.errors) console.log(`   ERR ${line}`)
  againstExpected(name, kind, full.assets)

  const units = decisionUnits(expected, name)
  const subsets: ExpectedItem[][][] = units.map((unit) => [unit])
  const next = random(5)
  for (let index = 0; index < RANDOM_SUBSETS; index++) subsets.push(units.filter(() => next() < 0.4))

  let different = 0
  let errors = 0
  for (const [index, removedUnits] of subsets.entries()) {
    const removedItems = removedUnits.flat()
    const removedPaths = pathsOf(removedItems, name)
    const curatedDir = join(work, name, 'curated-in')
    linkTree(source, curatedDir, (path) => removedPaths.has(path))
    const curated = archive(immichGo, kind, curatedDir, join(work, name, 'curated-out'))
    const differences = compare(full.assets, curated.assets, new Set(removedItems.map((item) => item.sha1)))
    errors += curated.errors.length
    if (differences.length > 0) {
      different += 1
      console.log(`   subset ${index} (${removedItems.length} items removed) differs:`)
      for (const line of differences.slice(0, 6)) console.log(`     ${line}`)
    }
  }
  rmSync(join(work, name, 'curated-in'), { recursive: true, force: true })
  console.log(
    `   curated copies: ${subsets.length} (${units.length} leave-one-out, ${RANDOM_SUBSETS} random), ` +
      `${different} differ from full-minus-removed, ${errors} error lines`,
  )
  failures += different + errors
}

/** How far `archive` on the untouched source agrees with expected.json, and what it does not report at all. */
function againstExpected(source: string, kind: Kind, assets: ArchivedAsset[]): void {
  const items = expected.items.filter((item) => item.locations.some((location) => location.source === source))
  const bySha1 = new Map(assets.map((asset) => [asset.sha1, asset]))
  const counts = { absent: 0, date: 0, dateWrong: 0, dateNotReported: 0, albums: 0, albumsWrong: 0 }
  for (const item of items) {
    const asset = bySha1.get(item.sha1)
    if (!asset) {
      counts.absent += 1
      console.log(`   not archived: ${item.type} flags=[${item.flags}] ${item.locations[0]!.path.split('/').pop()}`)
      continue
    }
    const date = asset.json?.dateTaken as string | undefined
    if (date === undefined) counts.dateNotReported += 1
    else if (date === item.capturedAt) counts.date += 1
    else {
      counts.dateWrong += 1
      console.log(`   date differs: expected ${item.capturedAt}, immich-go ${date} (${item.locations[0]!.path})`)
    }
    const want = item.albums.filter((album) => album.source === source).map(({ title }) => title).sort()
    const got = (asset.json?.albums as string[] | undefined) ?? []
    if (JSON.stringify(want) === JSON.stringify(got)) counts.albums += 1
    else {
      counts.albumsWrong += 1
      if (kind === 'google-takeout') console.log(`   albums differ: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
    }
  }
  console.log(`   vs expected.json over ${items.length} items: ${JSON.stringify(counts)}`)
  const folders = new Map<string, number>()
  for (const { folder } of assets) folders.set(folder, (folders.get(folder) ?? 0) + 1)
  if (kind !== 'google-takeout') console.log(`   folders: ${JSON.stringify(Object.fromEntries(folders))}`)
}

console.log(failures === 0 ? '\nALL CURATED COPIES MATCH' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
