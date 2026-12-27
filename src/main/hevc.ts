import type { FileHandle } from 'node:fs/promises'
import { Boxes, type Range } from './boxes'

/** What the formats made from MOV call it. The last two are Dolby Vision, which iPhones record too. */
const HEVC = ['hvc1', 'hev1', 'dvh1', 'dvhe']

/**
 * Whether the picture of a video is in HEVC, which only some computers can play. False if it is in a format not made of
 * boxes, or damaged. Rejects only if the file can't be read.
 */
export async function isHevc(handle: FileHandle): Promise<boolean> {
  const boxes = new Boxes(handle)
  const movie = await boxes.find({ start: 0, end: (await handle.stat()).size }, 'moov')
  let rest = movie
  while (movie && rest) {
    const track: Range | null = await boxes.find(rest, 'trak')
    if (!track) return false
    // The sound is in a track of its own, which can be the first.
    if (HEVC.includes(await formatOf(boxes, track))) return true
    rest = { start: track.end, end: movie.end }
  }
  return false
}

async function formatOf(boxes: Boxes, track: Range): Promise<string> {
  let range: Range | null = track
  for (const type of ['mdia', 'minf', 'stbl', 'stsd']) range = range && (await boxes.find(range, type))
  // After a version, flags and a count, the first entry has its size and then its format.
  return range ? (await boxes.read(range, 16)).toString('latin1', 12) : ''
}
