// Spike #7: does immich-go join each file of a fixture Takeout to the JSON that expected.json names?
//
//   immich-go archive from-google-photos --include-unmatched --include-trashed --include-untitled-albums=false \
//     --log-level DEBUG --log-type JSON --log-file log.json --write-to-folder out <fixtures>/<source>
//   node compare-immich-go.mjs <fixtures> <source> log.json
//
// Prints one line per rule, and every file where immich-go and expected.json differ.
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const [fixtures, source, logFile] = process.argv.slice(2)
const expected = JSON.parse(readFileSync(join(fixtures, 'expected.json'), 'utf8'))
const found = new Map()
for (const line of readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
  const entry = JSON.parse(line)
  const path = entry.file?.slice(entry.file.indexOf(':') + 1).normalize('NFC')
  if (entry.msg === 'associated metadata') found.set(path, { json: entry.json.normalize('NFC'), matcher: entry.matcher })
  if (entry.msg === 'missing metadata') found.set(path, { json: null, matcher: 'none' })
}
const rules = new Map()
const differences = []
let files = 0
for (const item of expected.items) {
  for (const location of item.locations.filter((location) => location.source === source)) {
    files++
    const rule = location.sidecarRule ?? '(no rule recorded)'
    const got = found.get(location.path)
    const same = got !== undefined && got.json === location.sidecar
    const tally = rules.get(rule) ?? { files: 0, same: 0, matchers: new Set() }
    tally.files++
    if (same) tally.same++
    tally.matchers.add(got?.matcher ?? 'not seen')
    rules.set(rule, tally)
    if (!same) differences.push({ rule, file: location.path, expected: location.sidecar, immichGo: got?.json ?? got, matcher: got?.matcher })
  }
}
console.log(`${source}: ${files} media files, ${files - differences.length} joined to the same JSON as expected.json`)
console.log('| rule | files | same in immich-go | matched by |\n|---|---|---|---|')
for (const [rule, { files, same, matchers }] of rules) console.log(`| ${rule} | ${files} | ${same} | ${[...matchers].join(', ')} |`)
for (const difference of differences) console.log(JSON.stringify({ ...difference, file: basename(difference.file), folder: basename(join(difference.file, '..')) }))

// With the archive folder as a fourth argument: does what immich-go wrote have the dates and albums of expected.json?
const archive = process.argv[5]
if (archive) {
  const { createHash } = await import('node:crypto')
  const { readdirSync, existsSync } = await import('node:fs')
  const bySha1 = new Map(expected.items.map((item) => [item.sha1, item]))
  const wrong = []
  let archived = 0
  for (const path of readdirSync(archive, { recursive: true, encoding: 'utf8' })) {
    const file = join(archive, path)
    if (/\.json$/i.test(path) || !/\.[a-z0-9]+$/i.test(path)) continue
    const item = bySha1.get(createHash('sha1').update(readFileSync(file)).digest('hex'))
    if (!item) continue
    archived++
    const written = existsSync(`${file}.JSON`) ? JSON.parse(readFileSync(`${file}.JSON`, 'utf8')) : {}
    const date = written.dateTaken ? new Date(written.dateTaken).toISOString() : null
    const albums = (written.albums ?? []).map(({ title }) => title).sort()
    const wantAlbums = item.albums.filter((album) => album.source === source).map(({ title }) => title).sort()
    const hasSidecar = item.locations.some((location) => location.source === source && location.sidecar)
    const wantDate = hasSidecar ? item.capturedAt : null
    if (date !== wantDate || albums.join('|') !== wantAlbums.join('|')) {
      wrong.push({ file: basename(path), date, wantDate, albums, wantAlbums })
    }
  }
  const inSource = expected.items.filter((item) => item.locations.some((location) => location.source === source)).length
  console.log(`archive: ${archived} of ${inSource} items written, ${archived - wrong.length} with the date of their JSON and their albums`)
  for (const difference of wrong) console.log(JSON.stringify(difference))
}
