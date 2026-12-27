// Spike #5, throwaway: compares what the throwaway Immich holds after importing the full sources (one user) and
// the curated copies (another user), and both against expected.json.
// Run: node spike/immich-go/immich-compare.ts <fixtures> <dump-full.json> <dump-curated.json> <removed.json>
import { readFileSync } from 'node:fs'
import { readExpected } from './lib.ts'

interface Row {
  sha1: string
  type: string
  name: string
  fileCreatedAt: string
  localDateTime: string
  dateTimeOriginal: string | null
  favorite: boolean
  trashed: boolean
  visibility: string
  albums: string[]
  tags: string[]
  livePhotoVideo: string | null
  stack: string[] | null
}

const [fixtures, fullFile, curatedFile, removedFile] = process.argv.slice(2)
if (!fixtures || !fullFile || !curatedFile || !removedFile) throw new Error('usage: see the top of the file')
const read = <T>(file: string) => JSON.parse(readFileSync(file, 'utf8')) as T
const expected = readExpected(fixtures)
const full = read<Row[]>(fullFile)
const curated = read<Row[]>(curatedFile)
const removed = new Set(read<string[]>(removedFile))
const label = (sha1: string) => {
  const item = expected.items.find((candidate) => candidate.sha1 === sha1)
  return item ? `${item.locations[0]!.source}/${item.locations[0]!.path.split('/').pop()}` : sha1
}

console.log(`full: ${full.length} assets, curated: ${curated.length}, removed items: ${removed.size}`)

// 1. The curated import must be the full import without the removed items. A stack or an album only loses members.
const without = (row: Row) => ({ ...row, stack: row.stack?.filter((sha1) => !removed.has(sha1)) ?? null })
const single = (row: Row) => (row.stack && row.stack.length < 2 ? { ...row, stack: null } : row)
const want = full.filter((row) => !removed.has(row.sha1)).map((row) => JSON.stringify(single(without(row))))
const got = curated.map((row) => JSON.stringify(single(row)))
const differences = [
  ...want.filter((row) => !got.includes(row)).map((row) => `only in full-minus-removed: ${row}`),
  ...got.filter((row) => !want.includes(row)).map((row) => `only in curated: ${row}`),
]
console.log(`\n1. curated vs full-minus-removed: ${differences.length} differences`)
for (const line of differences) console.log(`   ${line}`)

// 2. The full import against the truth in expected.json.
const bySha1 = new Map(full.map((row) => [row.sha1, row]))
const counts = { items: 0, absent: 0, dateOk: 0, dateWrong: 0, albumsOk: 0, albumsWrong: 0 }
console.log('\n2. full import vs expected.json')
for (const item of expected.items) {
  counts.items += 1
  const row = bySha1.get(item.sha1)
  if (!row) {
    counts.absent += 1
    console.log(`   absent: ${label(item.sha1)}`)
    continue
  }
  const date = new Date(row.dateTimeOriginal ?? row.fileCreatedAt).toISOString()
  if (date === item.capturedAt) counts.dateOk += 1
  else {
    counts.dateWrong += 1
    console.log(`   date: ${label(item.sha1)} expected ${item.capturedAt}, Immich ${date} (fileCreatedAt ${row.fileCreatedAt})`)
  }
  const albums = [...new Set(item.albums.map(({ title }) => title))].sort()
  if (JSON.stringify(albums) === JSON.stringify(row.albums)) counts.albumsOk += 1
  else {
    counts.albumsWrong += 1
    console.log(`   albums: ${label(item.sha1)} expected ${JSON.stringify(albums)}, Immich ${JSON.stringify(row.albums)}`)
  }
}
console.log(`   ${JSON.stringify(counts)}`)

console.log('\n3. flags in the full import')
for (const item of expected.items.filter(({ flags }) => flags.length > 0)) {
  const row = bySha1.get(item.sha1)
  console.log(
    `   [${item.flags}] ${label(item.sha1)}: ` +
      (row ? `visibility=${row.visibility} trashed=${row.trashed} favorite=${row.favorite}` : 'absent'),
  )
}

console.log('\n4. pairs and groups in the full import (and curated, where kept)')
for (const item of expected.items.filter(({ group, sha1 }) => group && group !== sha1)) {
  const describe = (rows: Row[]) => {
    const main = rows.find((row) => row.sha1 === item.group)
    const other = rows.find((row) => row.sha1 === item.sha1)
    if (!main || !other) return 'not imported'
    const linked = main.livePhotoVideo === other.sha1
    const stacked = main.stack?.includes(other.sha1) ?? false
    return `both imported, live-photo link=${linked}, stacked=${stacked}, other visibility=${other.visibility}`
  }
  console.log(`   ${label(item.group!)} + ${label(item.sha1)}\n      full: ${describe(full)}\n      curated: ${describe(curated)}`)
}

console.log('\n5. tags and stacks')
const tags = new Map<string, number>()
for (const row of full) for (const tag of row.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1)
console.log(`   tags in full: ${JSON.stringify(Object.fromEntries(tags))}`)
for (const row of full.filter(({ stack }) => stack)) console.log(`   stack: ${row.stack!.map(label).join(' + ')}`)

process.exit(differences.length === 0 ? 0 : 1)
