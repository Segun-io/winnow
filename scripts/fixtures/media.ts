import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp, { type Sharp } from 'sharp'
import { findFfmpeg } from '../../src/main/ffmpeg.ts'
import { type HevcPicture, wrapHeic } from './heic.ts'

export interface Media {
  bytes: Buffer
  type: 'photo' | 'video'
  /** Null when the file has no picture to measure (the RAW stand-in). */
  width: number | null
  height: number | null
}

const WIDTH = 48
const HEIGHT = 32
/** Of the six colors in a picture. */
const COLUMNS = 3
const ROWS = 2

/** A picture of six colored squares, row by row. */
function picture(colors: Buffer, width = WIDTH, height = HEIGHT) {
  return sharp(colors, { raw: { width: COLUMNS, height: ROWS, channels: 3 } }).resize(width, height, { kernel: 'nearest' })
}

/** Six colors in RGB that come from the seed, so each seed gives a picture with different content. */
export function colorsOf(seed: string): Buffer {
  return createHash('sha1').update(seed).digest().subarray(0, COLUMNS * ROWS * 3)
}

/** As EXIF writes it. The offset from UTC goes in another tag. */
function exifDate(date: Date): string {
  return date.toISOString().slice(0, 19).replaceAll('-', ':').replace('T', ' ')
}

export async function jpeg(seed: string, takenAt: Date): Promise<Media> {
  const image = picture(colorsOf(seed)).withExif({
    IFD0: { ImageDescription: seed },
    // sharp's name for the Exif IFD.
    IFD2: { DateTimeOriginal: exifDate(takenAt), OffsetTimeOriginal: '+00:00' },
  })
  return { bytes: await image.jpeg().toBuffer(), type: 'photo', width: WIDTH, height: HEIGHT }
}

export async function png(seed: string): Promise<Media> {
  return { bytes: await picture(colorsOf(seed)).png().toBuffer(), type: 'photo', width: WIDTH, height: HEIGHT }
}

/** One picture, with nothing else but its EXIF. */
export async function heic(seed: string, takenAt: Date): Promise<Media> {
  const tiles = [await hevcPicture(picture(colorsOf(seed)), WIDTH, HEIGHT)]
  const bytes = wrapHeic({ tiles, columns: 1, exif: appleExif(takenAt) })
  return { bytes, type: 'photo', width: WIDTH, height: HEIGHT }
}

/** The long edge is 288 pixels. It shows the colors of another seed, so that it can be told from the picture itself. */
export async function heicWithThumbnail(seed: string, thumbnailSeed: string, takenAt: Date): Promise<Media> {
  const [width, height] = [384, 256]
  const tiles = [await hevcPicture(picture(colorsOf(seed), width, height), width, height)]
  const thumbnail = await hevcPicture(picture(colorsOf(thumbnailSeed), 288, 192), 288, 192)
  return { bytes: wrapHeic({ tiles, columns: 1, exif: appleExif(takenAt), thumbnail }), type: 'photo', width, height }
}

/** As iPhones write them: a grid of tiles, here one for each color. */
export async function tiledHeic(seed: string, takenAt: Date): Promise<Media> {
  const colors = colorsOf(seed)
  const tiles = await Promise.all(
    Array.from({ length: COLUMNS * ROWS }, (_, index) => {
      const [r, g, b] = colors.subarray(index * 3)
      const background = { r: r!, g: g!, b: b! }
      return hevcPicture(sharp({ create: { width: TILE, height: TILE, channels: 3, background } }), TILE, TILE)
    }),
  )
  const bytes = wrapHeic({ tiles, columns: COLUMNS, exif: appleExif(takenAt) })
  return { bytes, type: 'photo', width: TILE * COLUMNS, height: TILE * ROWS }
}

const TILE = 64
/**
 * Each build has another encoder: see scripts/ffmpeg/install.ts. Without looking ahead, as cameras do it. kvazaar's code
 * for AVX2 crashes on Windows, so cpuid=0 switches off what is for certain processors. The result is the same.
 */
export const HEVC_ENCODER =
  process.platform === 'darwin'
    ? ['-c:v', 'libx265', '-x265-params', 'pools=none:frame-threads=1:bframes=0:rc-lookahead=0:info=0:log-level=none']
    : ['-c:v', 'libkvazaar', '-kvazaar-params', 'preset=ultrafast,threads=0,owf=0,gop=0,info=0,cpuid=0']

/** sharp can't write HEIC and ffmpeg can only encode the HEVC frame inside it, so the container is built in heic.ts. */
async function hevcPicture(image: Sharp, width: number, height: number): Promise<HevcPicture> {
  return { hevc: await encode(image, 'hevc', ['-frames:v', '1', ...HEVC_ENCODER]), width, height }
}

/**
 * Big-endian, as in Apple's files. sharp writes little-endian, and immich-go doesn't find that in a HEIC.
 * Offsets count from the `MM`.
 */
function appleExif(takenAt: Date): Buffer {
  const exif = Buffer.alloc(6 + 83)
  exif.write('Exif\0\0MM\0*', 'latin1')
  const tiff = exif.subarray(6)
  tiff.writeUInt32BE(8, 4)
  const entry = (at: number, tag: number, type: number, count: number, value: number) => {
    tiff.writeUInt16BE(tag, at)
    tiff.writeUInt16BE(type, at + 2)
    tiff.writeUInt32BE(count, at + 4)
    tiff.writeUInt32BE(value, at + 8)
  }
  // The first directory only points to the Exif one.
  tiff.writeUInt16BE(1, 8)
  entry(10, 0x8769, 4, 1, 26)
  tiff.writeUInt16BE(2, 26)
  entry(28, 0x9003, 2, 20, 56) // DateTimeOriginal
  entry(40, 0x9011, 2, 7, 76) // OffsetTimeOriginal
  tiff.write(`${exifDate(takenAt)}\0+00:00\0`, 56, 'latin1')
  return exif
}

/** Files with these extensions, and what ffmpeg calls their formats. */
const VIDEO_FORMATS = { mp4: 'mp4', mov: 'mov', m4v: 'ipod', '3gp': '3gp' }

/** Half a second of H.264. `appleDate` is what iPhones write besides, such as `2023-04-09T09:20:30+0200`. */
export async function video(
  seed: string,
  extension: keyof typeof VIDEO_FORMATS,
  createdAt: Date,
  appleDate?: string,
): Promise<Media> {
  const bytes = await encode(picture(colorsOf(seed)), VIDEO_FORMATS[extension], [
    ...['-frames:v', '5', '-c:v', 'libopenh264', '-threads', '1'],
    ...['-metadata', `creation_time=${createdAt.toISOString()}`],
    ...(appleDate ? ['-movflags', 'use_metadata_tags', '-metadata', `com.apple.quicktime.creationdate=${appleDate}`] : []),
  ])
  return { bytes, type: 'video', width: WIDTH, height: HEIGHT }
}

/** Half a second of HEVC in a MOV, as iPhones write it. */
export async function hevcVideo(seed: string, createdAt: Date): Promise<Media> {
  const args = ['-frames:v', '5', ...HEVC_ENCODER, '-tag:v', 'hvc1', '-metadata', `creation_time=${createdAt.toISOString()}`]
  const bytes = await encode(picture(colorsOf(seed)), 'mov', args)
  return { bytes, type: 'video', width: WIDTH, height: HEIGHT }
}

/** Only the extension says RAW: nothing can decode it, which is how the app treats RAW files for now. */
export function rawStandIn(seed: string): Media {
  return { bytes: Buffer.from(`Winnow fixture, not a real RAW file: ${seed}\n`), type: 'photo', width: null, height: null }
}

async function encode(image: Sharp, format: string, args: string[]): Promise<Buffer> {
  const frame = await image.png().toBuffer()
  // These video formats need a seekable output, so not a pipe.
  const dir = await mkdtemp(join(tmpdir(), 'winnow-fixtures-'))
  try {
    const output = join(dir, 'output')
    // Bitexact keeps ffmpeg's version and the current time out of the file.
    const input = ['-loglevel', 'error', '-f', 'png_pipe', '-loop', '1', '-framerate', '10', '-i', 'pipe:0']
    const common = ['-pix_fmt', 'yuv420p', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-f', format, output]
    await run(await findFfmpeg(), [...input, ...args, ...common], frame)
    return await readFile(output)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

function run(command: string, args: string[], stdin: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: 60_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve()
      // Windows says why it ended a program in the exit code, which is easier to look up as hexadecimal.
      const code = typeof error.code === 'number' ? `0x${(error.code >>> 0).toString(16)}` : error.code
      const why = `exit code ${code}, signal ${error.signal}, stderr: ${stderr.trim() || 'nothing'}`
      reject(new Error(`ffmpeg failed: ${why}\n${args.join(' ')}`))
    })
    // ffmpeg can stop reading early. If that was a failure, its exit code reports it.
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin)
  })
}
