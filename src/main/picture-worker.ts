// A worker thread that makes one small JPEG at a time: it gets a PictureJob, and answers with a PictureReply.
import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import exifr from 'exifr'
import sharp, { type Sharp } from 'sharp'
import { decodeHeic, heifMemory, sameShape } from './heif.ts'
import { FORMAT_BYTES, pictureFormat } from './picture-format.ts'

export interface PictureJob {
  /** An open file, of which nothing was read yet. All threads of a process have the same ones. */
  file: number
  /** The JPEG is no larger than this, nor than the picture. */
  longEdge: number
  /** Whether a thumbnail inside the file will do, if it is about as large. */
  acceptEmbedded: boolean
}

/** `retire` asks for the thread to be ended, because of the memory it holds. */
export type PictureReply = { jpeg: Uint8Array; retire: boolean } | { error: string }

/** Thumbnails inside files with a shorter long edge than this look blurred in the grid. */
const EMBEDDED_FROM = 256
/** What libheif needs for 24 megapixels or so. Phones have a few larger ones. */
const KEEP_MEMORY = 200 * 1024 * 1024
const TIMEOUT_SECONDS = 30

// There is a thread for each picture already, and no picture is opened twice.
sharp.concurrency(1)
sharp.cache(false)

async function makeJpeg({ file, longEdge, acceptEmbedded }: PictureJob): Promise<Uint8Array> {
  // Not asynchronous: that would use the threads which the whole app has for reading files, and which sharp works in.
  const bytes = readFileSync(file)
  const format = pictureFormat(bytes.subarray(0, FORMAT_BYTES))
  let image: Sharp | null = null
  if (format === 'heic') {
    const { data, width, height } = decodeHeic(bytes, acceptEmbedded ? EMBEDDED_FROM : undefined)
    image = sharp(data, { raw: { width, height, channels: 3 } })
  } else {
    if (format === 'jpeg' && acceptEmbedded) image = await exifThumbnail(bytes)
    // It accepts files with small mistakes, which many have, but not those that end too early.
    image ??= sharp(bytes, { failOn: 'error' }).autoOrient()
  }
  return image
    .resize({ width: longEdge, height: longEdge, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: 'white' })
    .jpeg({ quality: 80 })
    .timeout({ seconds: TIMEOUT_SECONDS })
    .toBuffer()
}

/** What to do for each value of the EXIF orientation: maybe mirror, then turn by so many degrees, as sharp orders it. */
const ORIENTATIONS: [degrees: number, mirror: boolean][] = [
  [0, false],
  [0, true],
  [180, false],
  [180, true],
  [270, true],
  [90, false],
  [90, true],
  [270, false],
]

/** Null if there is none that will do. */
async function exifThumbnail(bytes: Buffer): Promise<Sharp | null> {
  try {
    const embedded = await exifr.thumbnail(bytes)
    if (!embedded) return null
    const [picture, thumbnail] = await Promise.all([sharp(bytes).metadata(), sharp(embedded).metadata()])
    if (Math.max(thumbnail.width, thumbnail.height) < EMBEDDED_FROM || !sameShape(thumbnail, picture)) return null
    // The orientation is that of both.
    const [degrees, mirror] = ORIENTATIONS[(picture.orientation ?? 1) - 1] ?? [0, false]
    // As pixels, so that one that is damaged shows here, and the picture is used instead.
    const { data, info } = await sharp(embedded, { failOn: 'error' })
      .flop(mirror)
      .rotate(degrees)
      .toColorspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true })
    return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
  } catch {
    return null
  }
}

parentPort?.on('message', (job: PictureJob) => {
  makeJpeg(job).then(
    (jpeg) => reply({ jpeg, retire: heifMemory() > KEEP_MEMORY }),
    (error: unknown) => reply({ error: error instanceof Error ? error.message : String(error) }),
  )
})

function reply(message: PictureReply): void {
  parentPort?.postMessage(message)
}
