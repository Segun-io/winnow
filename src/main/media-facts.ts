import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import exifr from 'exifr'
import sharp from 'sharp'
import { hasContainerDate, readContainerDate } from './container-date'
import { findFfmpeg } from './ffmpeg'
import { isRaw, mediaType } from './media-types'
import { isRealDate } from './real-date'

/** What a media file's own content says about it. Null is what it doesn't say, or what can't be read. */
export interface MediaFacts {
  /** As shown, so after rotation. */
  width: number | null
  height: number | null
  /** In milliseconds since 1970. */
  exifCapturedAt: number | null
  /** Also in milliseconds since 1970. Only videos can have it, see `hasContainerDate`. */
  containerCapturedAt: number | null
}

type Size = Pick<MediaFacts, 'width' | 'height'>

const UNKNOWN_SIZE: Size = { width: null, height: null }

/** Rejects only if the file can't be read, not if it is damaged. See `findFfmpeg` for `packagedResourcesPath`. */
export async function readMediaFacts(file: string, packagedResourcesPath?: string): Promise<MediaFacts> {
  if (mediaType(file) === 'video') {
    const containerCapturedAt = hasContainerDate(file) ? await readContainerDate(file) : null
    return { ...(await videoSize(file, packagedResourcesPath)), exifCapturedAt: null, containerCapturedAt }
  }
  // Not left to the libraries: libvips would keep the file open, which on Windows keeps the user from moving it, and
  // exifr 7.1.3 can't open files in Node 26.
  const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ERR_FS_FILE_TOO_LARGE') return null
    throw error
  })
  if (!bytes) return { ...UNKNOWN_SIZE, exifCapturedAt: null, containerCapturedAt: null }
  const [size, exifCapturedAt] = await Promise.all([
    // The picture that sharp finds in a RAW file is its thumbnail.
    isRaw(file) ? UNKNOWN_SIZE : photoSize(bytes),
    exifDate(bytes),
  ])
  return { ...size, exifCapturedAt, containerCapturedAt: null }
}

async function photoSize(bytes: Buffer): Promise<Size> {
  try {
    const { autoOrient } = await sharp(bytes, { limitInputPixels: false }).metadata()
    return { width: autoOrient.width, height: autoOrient.height }
  } catch {
    return UNKNOWN_SIZE
  }
}

async function exifDate(bytes: Buffer): Promise<number | null> {
  try {
    const pick = ['DateTimeOriginal', 'OffsetTimeOriginal', 'CreateDate', 'OffsetTimeDigitized']
    // Its own conversion to dates ignores the offsets.
    const tags = (await exifr.parse(bytes, { pick, reviveValues: false })) as Record<string, unknown> | undefined
    return (
      parseExifDate(tags?.DateTimeOriginal, tags?.OffsetTimeOriginal) ??
      parseExifDate(tags?.CreateDate, tags?.OffsetTimeDigitized)
    )
  } catch {
    return null
  }
}

/** Takes `2023:04:09 07:20:30` and `+02:00`. Without an offset, the date is in this computer's time zone. */
export function parseExifDate(date: unknown, offset: unknown): number | null {
  const parts = typeof date === 'string' && /^(\d{4})[:-](\d\d)[:-](\d\d)[ T](\d\d:\d\d:\d\d)/.exec(date)
  if (!parts) return null
  const [, year, month, day, time] = parts
  const written = `${year}-${month}-${day}T${time}`
  // Such as the zeros that cameras write when their clock isn't set.
  if (!isRealDate(written)) return null
  const zone = typeof offset === 'string' ? (/^[+-]\d\d:\d\d/.exec(offset)?.[0] ?? '') : ''
  const parsed = Date.parse(`${written}${zone}`)
  return Number.isNaN(parsed) ? null : parsed
}

async function videoSize(file: string, packagedResourcesPath?: string): Promise<Size> {
  const ffmpeg = await findFfmpeg(packagedResourcesPath)
  const description = await new Promise<string>((resolve) => {
    // Some video formats can point to others, on the network too. This lets ffmpeg read files only.
    const args = ['-hide_banner', '-protocol_whitelist', 'file', '-i', file]
    // It always fails, for lack of an output, after describing the input.
    execFile(ffmpeg, args, { timeout: 30_000 }, (_error, _stdout, stderr) => resolve(stderr))
  })
  const size = parseVideoSize(description)
  // ffmpeg doesn't tell a file that is gone from one that is damaged.
  if (size.width === null) await access(file)
  return size
}

/** Takes what ffmpeg prints about a file. */
export function parseVideoSize(description: string): Size {
  // Each stream has its own paragraph. Cover art is a video stream too.
  const video = description
    .split(/^ *Stream #/m)
    .slice(1)
    .find((stream) => /^\S+ Video: /.test(stream) && !stream.includes('(attached pic)'))
  const size = video && /, (\d+)x(\d+)[, ]/.exec(video.split('\n', 1)[0]!)
  if (!size) return UNKNOWN_SIZE
  const [width, height] = [Number(size[1]), Number(size[2])]
  const rotation = Number(/rotation of (-?[\d.]+) degrees/.exec(video)?.[1] ?? 0)
  return Math.round(rotation / 90) % 2 === 0 ? { width, height } : { width: height, height: width }
}
