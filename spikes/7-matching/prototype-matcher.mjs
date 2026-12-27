// Spike #7: the rules recommended for Winnow's matcher (#12), tried on the fixture Takeouts.
//
//   pnpm fixtures <fixtures> && node prototype-matcher.mjs <fixtures>
//
// Reads names only (and each JSON, to tell a photo's JSON from an album's). For every media file it prints nothing if
// the JSON it finds is the one expected.json names, and the difference otherwise.
import { readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

const CUT = 46
const SUPPLEMENTAL = '.supplemental-metadata'
const MEDIA = /\.(jpe?g|png|heic|gif|webp|mp4|mov|m4v|3gp|avi)$/i
const VIDEO = /\.(mp4|mov|m4v|3gp|avi)$/i

const cut = (name) => name.slice(0, CUT)
const stem = (name) => name.slice(0, name.length - extname(name).length)
/** `a(1).jpg` → the name `a.jpg` and the number `(1)`. */
function numbered(name) {
  const [, start, number, extension] = /^(.*)(\(\d+\))(\.[^.]+)$/.exec(name) ?? []
  return number ? { name: start + extension, number } : null
}

/** One folder: the names of its media files and of the JSON files that describe a photo. Returns media name → JSON. */
export function matchFolder(mediaNames, sidecarNames) {
  const sidecars = new Set(sidecarNames)
  const media = new Set(mediaNames)
  const matched = new Map()
  const first = (candidates) => candidates.find((candidate) => sidecars.has(candidate)) ?? null

  // 1. A JSON of its own: the name, or the name with Google's suffix, cut to 46; with the number at the end if it has one.
  const own = (name, number = '') => [`${cut(name)}${number}.json`, `${cut(name + SUPPLEMENTAL)}${number}.json`]
  for (const name of mediaNames) {
    const split = numbered(name)
    const json = first([
      ...own(name),
      ...(split ? own(split.name, split.number) : []),
      // Uploaded under a name with no extension.
      ...own(stem(name)),
      ...(split ? own(stem(split.name), split.number) : []),
    ])
    if (json) matched.set(name, json)
  }
  // 2. Files that share the JSON of another file, which must be in the folder and have one.
  for (const name of mediaNames) {
    if (matched.has(name)) continue
    const extension = extname(name)
    // The video of a Live Photo or Motion Photo: the still has the same name but for the extension.
    const still = VIDEO.test(name) && mediaNames.find((other) => !VIDEO.test(other) && stem(other) === stem(name) && matched.has(other))
    if (still) {
      matched.set(name, matched.get(still))
      continue
    }
    // An edited copy: `<original>-<suffix in any language, possibly cut>.<same extension>`. The longest original wins.
    const dashes = [...stem(name)].flatMap((character, index) => (character === '-' ? [index] : [])).reverse()
    const original = dashes.map((index) => stem(name).slice(0, index) + extension).find((other) => matched.has(other))
    if (original && !numbered(name)) {
      matched.set(name, matched.get(original))
      continue
    }
    // A numbered file whose JSON is missing, when the name was cut: the file without the number has the only JSON.
    const split = numbered(name)
    if (split && split.name.length > CUT && media.has(split.name) && matched.get(split.name) === `${cut(split.name)}.json`) {
      matched.set(name, matched.get(split.name))
    }
  }
  return matched
}

if (process.argv[2]) {
  const fixtures = process.argv[2]
  const expected = JSON.parse(readFileSync(join(fixtures, 'expected.json'), 'utf8'))
  for (const { name: source, kind } of expected.sources) {
    if (kind !== 'google-takeout') continue
    const locations = expected.items.flatMap((item) => item.locations.filter((location) => location.source === source))
    const folders = Map.groupBy(locations, (location) => dirname(location.path))
    let same = 0
    const rules = new Map()
    for (const [folder, inFolder] of folders) {
      const names = readdirSync(join(fixtures, source, folder)).map((name) => name.normalize('NFC'))
      const isSidecar = (name) => 'photoTakenTime' in JSON.parse(readFileSync(join(fixtures, source, folder, name), 'utf8'))
      const matched = matchFolder(names.filter((name) => MEDIA.test(name)), names.filter((name) => /\.json$/i.test(name) && isSidecar(name)))
      for (const location of inFolder) {
        const found = matched.get(basename(location.path)) ?? null
        const rule = location.sidecarRule ?? '(no rule recorded)'
        const tally = rules.get(rule) ?? [0, 0]
        tally[0]++
        if (found === location.sidecar) tally[1]++, same++
        else console.log(JSON.stringify({ source, file: basename(location.path), expected: location.sidecar, found }))
        rules.set(rule, tally)
      }
    }
    console.log(`${source}: ${same} of ${locations.length} media files joined to the JSON that expected.json names`)
    if (source === 'takeout-names') for (const [rule, [files, ok]] of rules) console.log(`  ${rule}: ${ok}/${files}`)
  }
}
