import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { FileHandle } from 'node:fs/promises'
import { findFfmpeg } from './ffmpeg'
import { type ItemFile, openItemFile } from './item-files'
import { FFMPEG_INPUT, runFfmpeg } from './run-ffmpeg'

const FRAME_TIMEOUT_MS = 60_000
/** Where most videos show what they are about. Some start black. */
const FRAME_AT_SECONDS = 1
/** Until the preview starts. */
const PREVIEW_TIMEOUT_MS = 30_000
/** Of the previews not read to their end. One is shown and one may be loaded for the next item. */
const MAX_PREVIEWS = 3
const PREVIEW_HEIGHT = 540

const QUIET = ['-hide_banner', '-loglevel', 'error', '-nostdin']

/** One picture of the video as a JPEG, no larger than `longEdge` or the video. */
export async function videoFrame(file: ItemFile, longEdge: number, packagedResourcesPath?: string): Promise<Buffer> {
  const ffmpeg = await findFfmpeg(packagedResourcesPath)
  const scale = `scale=w='min(${longEdge},iw)':h='min(${longEdge},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`
  const frameAfter = async (seek: string[]) => {
    const args = [
      ...QUIET,
      // Several videos are read at once already, and each thread needs memory for frames of its own.
      ...['-threads', '1', ...seek, ...FFMPEG_INPUT, '-map', '0:V:0', '-frames:v', '1'],
      ...['-vf', scale, '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
    ]
    const input = await openItemFile(file)
    try {
      return await runFfmpeg(ffmpeg, args, input, FRAME_TIMEOUT_MS)
    } finally {
      await input.close()
    }
  }
  const later = await frameAfter(['-ss', String(FRAME_AT_SECONDS)])
  if (later.exitCode === 0 && later.stdout.length > 0) return later.stdout
  // There is nothing at that time in a shorter one, which some versions of ffmpeg call an error. Not `-ss 0`: that seeks
  // too, and can skip all of a very short one.
  const { exitCode, stdout, stderr } = await frameAfter([])
  if (exitCode !== 0) throw new Error(`ffmpeg: ${reason(stderr)}`)
  if (stdout.length === 0) throw new Error('ffmpeg found no picture in the video.')
  return stdout
}

/** The last line that ffmpeg printed, which says what went wrong. */
function reason(stderr: string): string {
  const line = stderr.trim().split(/\r?\n/).at(-1)
  return line ? line.slice(0, 300) : 'the video could not be read'
}

/** Makes videos that the browser can play of those that it can't, while they are watched. */
export class Previews {
  readonly #packagedResourcesPath: string | undefined
  /** Oldest first. */
  readonly #running = new Set<ChildProcess>()

  constructor(packagedResourcesPath?: string) {
    this.#packagedResourcesPath = packagedResourcesPath
  }

  /**
   * An MP4 in fragments of a second, each sent as soon as it is made. ffmpeg waits while they aren't read, and is ended
   * when the stream is canceled. Takes over the open video, and rejects if it can't be read.
   */
  async start(video: FileHandle): Promise<ReadableStream<Uint8Array>> {
    try {
      return await this.#read(this.#spawn(await findFfmpeg(this.#packagedResourcesPath), video))
    } finally {
      // ffmpeg has its own by now.
      await video.close()
    }
  }

  #spawn(ffmpeg: string, video: FileHandle): ChildProcess {
    for (const oldest of this.#running) {
      if (this.#running.size < MAX_PREVIEWS) break
      this.#end(oldest)
    }
    const child = spawn(
      ffmpeg,
      [
        ...[...QUIET, ...FFMPEG_INPUT, '-map', '0:V:0', '-map', '0:a:0?'],
        // Both sides have to be even.
        ...['-vf', `scale=-2:'min(${PREVIEW_HEIGHT},trunc(ih/2)*2)'`, '-pix_fmt', 'yuv420p'],
        ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-force_key_frames', 'expr:gte(t,n_forced)'],
        ...['-c:a', 'aac', '-b:a', '96k', '-ac', '2'],
        ...['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
      ],
      { stdio: [video.fd, 'pipe', 'pipe'], windowsHide: true },
    )
    this.#running.add(child)
    child.once('close', () => this.#running.delete(child))
    return child
  }

  async #read(child: ChildProcess): Promise<ReadableStream<Uint8Array>> {
    const end = () => this.#end(child)
    let stderr = ''
    child.stderr!.on('data', (text: Buffer) => (stderr = (stderr + text.toString()).slice(-2000)))
    let failure: Error | undefined
    child.once('error', (error) => (failure = new Error(`ffmpeg could not be started: ${error.message}`)))
    const closed = once(child, 'close').catch(() => {})
    const chunks = child.stdout!.iterator() as AsyncIterator<Buffer, undefined>

    // It writes nothing before it has read the start of the video.
    const timer = setTimeout(() => {
      failure = new Error('Reading the video took too long.')
      end()
    }, PREVIEW_TIMEOUT_MS)
    const first = await chunks.next().catch(() => ({ done: true, value: undefined }) as const)
    clearTimeout(timer)
    if (first.done) {
      await closed
      throw failure ?? new Error(`ffmpeg: ${reason(stderr)}`)
    }

    let next: IteratorResult<Buffer, undefined> | null = first
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = next ?? (await chunks.next())
          next = null
          if (!done) return controller.enqueue(value)
          await closed
          if (child.exitCode === 0) controller.close()
          else controller.error(new Error(`ffmpeg: ${reason(stderr)}`))
        },
        cancel: end,
      },
      { highWaterMark: 0 },
    )
  }

  /** Ends them all. */
  stop(): void {
    for (const child of this.#running) this.#end(child)
  }

  #end(child: ChildProcess): void {
    this.#running.delete(child)
    child.kill('SIGKILL')
    // What was written before that may still wait to be read.
    child.stdout?.destroy()
  }
}
