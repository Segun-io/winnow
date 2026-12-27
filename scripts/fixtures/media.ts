import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import sharp from 'sharp'
import { wrapHeic } from './heic.ts'

export interface Media {
  bytes: Buffer
  type: 'photo' | 'video'
  /** Null when the file has no picture to measure (the RAW stand-in). */
  width: number | null
  height: number | null
}

const WIDTH = 48
const HEIGHT = 32

/** A six-tile picture whose colors come from the seed, so each seed gives different content. */
function picture(seed: string) {
  const colors = createHash('sha1').update(seed).digest().subarray(0, 18)
  return sharp(colors, { raw: { width: 3, height: 2, channels: 3 } }).resize(WIDTH, HEIGHT, { kernel: 'nearest' })
}

/** As EXIF writes it. The offset from UTC goes in another tag. */
function exifDate(date: Date): string {
  return date.toISOString().slice(0, 19).replaceAll('-', ':').replace('T', ' ')
}

export async function jpeg(seed: string, takenAt: Date): Promise<Media> {
  const image = picture(seed).withExif({
    IFD0: { ImageDescription: seed },
    // sharp's name for the Exif IFD.
    IFD2: { DateTimeOriginal: exifDate(takenAt), OffsetTimeOriginal: '+00:00' },
  })
  return { bytes: await image.jpeg().toBuffer(), type: 'photo', width: WIDTH, height: HEIGHT }
}

export async function png(seed: string): Promise<Media> {
  return { bytes: await picture(seed).png().toBuffer(), type: 'photo', width: WIDTH, height: HEIGHT }
}

/** sharp can't write HEIC and ffmpeg can only encode the HEVC frame inside it, so the container is built here. */
export async function heic(seed: string, takenAt: Date): Promise<Media> {
  const x265 = 'pools=none:frame-threads=1:info=0:log-level=none'
  const hevc = await encode(seed, 'hevc', ['-frames:v', '1', '-c:v', 'libx265', '-x265-params', x265])
  const bytes = wrapHeic({ hevc, exif: appleExif(takenAt), width: WIDTH, height: HEIGHT })
  return { bytes, type: 'photo', width: WIDTH, height: HEIGHT }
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
  const bytes = await encode(seed, VIDEO_FORMATS[extension], [
    ...['-frames:v', '5', '-c:v', 'libx264', '-threads', '1'],
    ...['-metadata', `creation_time=${createdAt.toISOString()}`],
    ...(appleDate ? ['-movflags', 'use_metadata_tags', '-metadata', `com.apple.quicktime.creationdate=${appleDate}`] : []),
  ])
  return { bytes, type: 'video', width: WIDTH, height: HEIGHT }
}

/** Only the extension says RAW: nothing can decode it, which is how the app treats RAW files for now. */
export function rawStandIn(seed: string): Media {
  return { bytes: Buffer.from(`Winnow fixture, not a real RAW file: ${seed}\n`), type: 'photo', width: null, height: null }
}

async function encode(seed: string, format: string, args: string[]): Promise<Buffer> {
  if (!ffmpegPath) throw new Error(`No ffmpeg binary for ${process.platform} ${process.arch}`)
  const frame = await picture(seed).png().toBuffer()
  // These video formats need a seekable output, so not a pipe.
  const dir = await mkdtemp(join(tmpdir(), 'winnow-fixtures-'))
  try {
    const output = join(dir, 'output')
    // Bitexact keeps ffmpeg's version and the current time out of the file.
    const input = ['-loglevel', 'error', '-f', 'png_pipe', '-loop', '1', '-framerate', '10', '-i', 'pipe:0']
    const common = ['-pix_fmt', 'yuv420p', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-f', format, output]
    await run(ffmpegPath, [...input, ...args, ...common], frame)
    return await readFile(output)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

function run(command: string, args: string[], stdin: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: 60_000 }, (error) => {
      if (error) reject(new Error(`ffmpeg failed: ${error.message}`))
      else resolve()
    })
    // ffmpeg can stop reading early. If that was a failure, its exit code reports it.
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin)
  })
}
