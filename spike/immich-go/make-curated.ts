// Spike #5, throwaway: writes a curated copy of every fixture source, the way Winnow's export would: every
// non-media file, and the media of the items that were not removed, at every location.
// Run: node spike/immich-go/make-curated.ts <fixtures> <output>   (prints the removed sha1s as JSON)
import { join } from 'node:path'
import { linkTree, pathsOf, readExpected } from './lib.ts'

const [fixtures, output] = process.argv.slice(2)
if (!fixtures || !output) throw new Error('usage: make-curated.ts <fixtures> <output>')

/** One file of each removed decision unit. Trashed, partner-shared, hidden and deleted items go too, as by default. */
const DISCARDED = [
  'takeout-1/Takeout/Google Photos/Photos from 2019/IMG_2001.jpg', // in two albums: three locations
  'takeout-1/Takeout/Google Photos/Photos from 2020/IMG_2010.jpg', // leaves IMG_2010(1).jpg beside the JSON of both
  'takeout-1/Takeout/Google Photos/Photos from 2020/IMG_2011(1).jpg', // the other way round
  'takeout-1/Takeout/Google Photos/Photos from 2021/original_00000000-0000-4000-8000-000000000001_P.jpg', // shared JSON
  'takeout-1/Takeout/Google Photos/Photos from 2021/PXL_20210405_101112131.PORTRAIT.jpg',
  'takeout-1/Takeout/Google Photos/Photos from 2022/IMG_2040.jpg', // also in takeout-2, whose album loses its only photo
  'icloud/Photos/IMG_0002.JPG', // in both albums
  'folder/2023/Camera/clip.mp4',
  'folder/2023/screenshot.png',
]
const EXCLUDED_FLAGS = ['trashed', 'partner-shared', 'hidden', 'deleted']

const expected = readExpected(fixtures)
const at = (path: string) => {
  const item = expected.items.find(({ locations }) => locations.some((l) => `${l.source}/${l.path}` === path))
  if (!item) throw new Error(`no item at ${path}`)
  return item
}
const keys = new Set(DISCARDED.map((path) => at(path)).map((item) => item.group ?? item.sha1))
const removed = expected.items.filter(
  (item) => keys.has(item.group ?? item.sha1) || item.flags.some((flag) => EXCLUDED_FLAGS.includes(flag)),
)

for (const { name } of expected.sources) {
  const paths = pathsOf(removed, name)
  linkTree(join(fixtures, name), join(output, name), (path) => paths.has(path))
}
console.log(JSON.stringify(removed.map((item) => item.sha1)))
