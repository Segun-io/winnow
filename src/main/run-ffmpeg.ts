import { spawn } from 'node:child_process'
import type { FileHandle } from 'node:fs/promises'

/** ffmpeg didn't run, which says nothing about the video. */
export class FfmpegMissing extends Error {}

/**
 * What ffmpeg calls the formats of the videos in media-types.ts. Each has all of a video in one file. Others are lists of
 * files to read, such as the playlists of HLS, and ffmpeg goes by what is in a file and not by its name.
 */
const FORMATS = 'mov,avi,flv,matroska,mpegts,mpeg,mpegvideo,mxf,asf'

/**
 * The input is the open file that ffmpeg gets as its standard input. That is the only thing it can read: it may not open
 * anything by its path or address.
 */
export const FFMPEG_INPUT = ['-protocol_whitelist', 'fd', '-format_whitelist', FORMATS, '-i', 'fd:']

/** Of what it writes. A damaged video can give an error for every frame. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

export interface FfmpegResult {
  exitCode: number | null
  stdout: Buffer
  stderr: string
}

/**
 * Runs it to its end. `input` is for `FFMPEG_INPUT`. It is read from where it was read to before, so it has to be opened
 * again for each run. Rejects if ffmpeg can't be started, or takes too long.
 */
export function runFfmpeg(ffmpeg: string, args: string[], input: FileHandle, timeout: number): Promise<FfmpegResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: [input.fd, 'pipe', 'pipe'], windowsHide: true, timeout, killSignal: 'SIGKILL' })
    const [stdout, stderr]: [Buffer[], Buffer[]] = [[], []]
    let bytes = 0
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= MAX_OUTPUT_BYTES) chunks.push(chunk)
    }
    child.stdout!.on('data', collect(stdout))
    child.stderr!.on('data', collect(stderr))
    child.once('error', (error) => reject(new FfmpegMissing(`ffmpeg could not be started: ${error.message}`)))
    child.once('close', (exitCode) => {
      if (child.killed) reject(new Error('Reading the video took too long.'))
      else resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() })
    })
  })
}
