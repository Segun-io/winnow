import { type FileHandle, open } from 'node:fs/promises'
import { extname } from 'node:path'
import { isRealDate } from './real-date'

const DAY = 24 * 60 * 60 * 1000
/** The dates in `mvhd` count from here. */
const YEAR_1904 = Date.UTC(1904, 0, 1)
const CREATION_DATE = 'com.apple.quicktime.creationdate'
/** Real files need a few dozen. A damaged or hostile one can have millions, each of which takes a read. */
const MAX_BOXES = 1000
/** The names of Apple's metadata, about 1 kB in the videos of iPhones. */
const MAX_KEYS_BYTES = 64 * 1024

/** Those of MOV and of the formats made from it. Projects that were already scanned need a migration for another one. */
const EXTENSIONS = ['.mp4', '.mov', '.m4v', '.3gp', '.3gpp']

export function hasContainerDate(fileName: string): boolean {
  return EXTENSIONS.includes(extname(fileName).toLowerCase())
}

/**
 * The capture date that a video in one of these formats has in its own metadata, in milliseconds since 1970. Null if it
 * has none, or if it is damaged. Rejects only if the file can't be read.
 *
 * Such a file is made of nested boxes: a size, a type and the content. It takes a few small reads to find those with a
 * date, wherever in the file they are.
 */
export async function readContainerDate(file: string): Promise<number | null> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const boxes = new Boxes(handle)
    const movie = await boxes.find({ start: 0, end: size }, 'moov')
    // Apple's has the time zone, and stays when the video is edited or converted.
    return movie && ((await appleDate(boxes, movie)) ?? (await movieDate(boxes, movie)))
  } finally {
    await handle.close()
  }
}

/** Where the content of a box is in the file. */
interface Range {
  start: number
  end: number
}

class Boxes {
  readonly #handle: FileHandle
  #visited = 0

  constructor(handle: FileHandle) {
    this.#handle = handle
  }

  /** Up to so many bytes from the start of a range. Fewer if it or the file ends before that. */
  async read({ start, end }: Range, length: number): Promise<Buffer> {
    const bytes = Buffer.alloc(Math.max(0, Math.min(length, end - start)))
    const { bytesRead } = await this.#handle.read(bytes, 0, bytes.length, start)
    return bytes.subarray(0, bytesRead)
  }

  /** The content of the first box of this type directly in the range. */
  async find(range: Range, type: string): Promise<Range | null> {
    for (let start = range.start; this.#visited < MAX_BOXES; ) {
      this.#visited += 1
      const header = await this.read({ start, end: range.end }, 16)
      if (header.length < 8) return null
      let headerSize = 8
      let size = header.readUInt32BE(0)
      if (size === 1 && header.length === 16) {
        headerSize = 16
        size = Number(header.readBigUInt64BE(8))
      } else if (size === 0) size = range.end - start // It is the last one.
      if (size < headerSize) return null
      const end = Math.min(start + size, range.end)
      if (header.toString('latin1', 4, 8) === type) return { start: start + headerSize, end }
      start = end
    }
    return null
  }
}

async function movieDate(boxes: Boxes, movie: Range): Promise<number | null> {
  const header = await boxes.find(movie, 'mvhd')
  if (!header) return null
  // After a byte with the version, and three with flags.
  const bytes = await boxes.read(header, 12)
  if (bytes.length < 12) return null
  const seconds = bytes[0] === 1 ? Number(bytes.readBigUInt64BE(4)) : bytes.readUInt32BE(4)
  const date = YEAR_1904 + seconds * 1000
  // There were no such files yet. It is 0 for unset, or from one of the devices that count from 1970 here.
  return date < 0 ? null : unlessPlaceholder(date)
}

async function appleDate(boxes: Boxes, movie: Range): Promise<number | null> {
  const userData = await boxes.find(movie, 'udta')
  // Apple has it directly in the movie. ffmpeg has it in the user data.
  for (const parent of [movie, userData]) {
    const metadata = parent && (await boxes.find(parent, 'meta'))
    const date = metadata && (await appleDateIn(boxes, metadata))
    if (date) return date
  }
  return null
}

async function appleDateIn(boxes: Boxes, metadata: Range): Promise<number | null> {
  // In QuickTime files, the first box comes right away. In MP4 files, a version and flags come before it.
  const isQuickTime = (await boxes.read(metadata, 8)).toString('latin1', 4) === 'hdlr'
  const range = isQuickTime ? metadata : { ...metadata, start: metadata.start + 4 }
  const keys = await boxes.find(range, 'keys')
  const values = keys && (await boxes.find(range, 'ilst'))
  if (!values) return null
  const number = keyNumber(await boxes.read(keys, MAX_KEYS_BYTES))
  if (number === null) return null
  // The type of the box with a value is the number of its key.
  const type = Buffer.alloc(4)
  type.writeUInt32BE(number)
  const value = await boxes.find(values, type.toString('latin1'))
  const data = value && (await boxes.find(value, 'data'))
  // What kind of value it is, and its language, come first.
  return data && parseAppleDate((await boxes.read(data, 8 + 40)).toString('latin1', 8))
}

/** They count from 1. Each key has its size, `mdta` and its name. */
function keyNumber(keys: Buffer): number | null {
  for (let start = 8, number = 1; start + 8 <= keys.length; number++) {
    const size = keys.readUInt32BE(start)
    if (size < 8) return null
    if (keys.toString('latin1', start + 4, start + size) === `mdta${CREATION_DATE}`) return number
    start += size
  }
  return null
}

/**
 * Takes `2023-04-09T09:20:30+0200`, also with a fraction of a second. Without an offset, it isn't known which moment is
 * meant.
 */
function parseAppleDate(text: string): number | null {
  const parts = /^((\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d)(\.\d+)?(?:Z|([+-]\d\d):?(\d\d))\0*$/.exec(text)
  if (!parts) return null
  const [, time = '', day, fraction = '', hours = '+00', minutes = '00'] = parts
  // Before the offset is applied, which can move the start of a clock more than a day away.
  if (!isRealDate(time) || day === '1904-01-01' || day === '1970-01-01') return null
  return unlessPlaceholder(Date.parse(`${time}${fraction}${hours}:${minutes}`))
}

/** Null for what devices write when they don't know the date: when their clock starts, in any time zone. */
function unlessPlaceholder(date: number): number | null {
  const isStartOfClock = [YEAR_1904, 0].some((start) => Math.abs(date - start) <= DAY)
  return Number.isNaN(date) || isStartOfClock || date > Date.now() ? null : date
}
