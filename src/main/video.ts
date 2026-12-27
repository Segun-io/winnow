import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { findFfmpeg } from './ffmpeg'

/** ffmpeg didn't run, which says nothing about the video. */
export class FfmpegMissing extends Error {}

const FRAME_TIMEOUT_MS = 60_000
/** Where most videos show what they are about. Some start black. */
const FRAME_AT_SECONDS = 1
/** Until the preview starts. */
const PREVIEW_TIMEOUT_MS = 30_000
/** Of the previews not read to their end. One is shown and one may be loaded for the next item. */
const MAX_PREVIEWS = 3
const PREVIEW_HEIGHT = 540

/** For every input. Some video formats can point to others, on the network too. This lets ffmpeg read files only. */
const INPUT = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file']

/** One picture of the video as a JPEG, no larger than `longEdge` or the video. */
export async function videoFrame(file: string, longEdge: number, packagedResourcesPath?: string): Promise<Buffer> {
  const ffmpeg = await findFfmpeg(packagedResourcesPath)
  const scale = `scale=w='min(${longEdge},iw)':h='min(${longEdge},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`
  const frameAt = (seconds: number) =>
    new Promise<Buffer>((resolve, reject) => {
      const args = [
        ...INPUT,
        // Several videos are read at once already, and each thread needs memory for frames of its own.
        ...['-threads', '1', '-ss', String(seconds), '-i', file, '-map', '0:V:0', '-frames:v', '1'],
        ...['-vf', scale, '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
      ]
      const options = { encoding: 'buffer', timeout: FRAME_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 2 ** 24, windowsHide: true } as const
      execFile(ffmpeg, args, options, (error, stdout, stderr) => {
        if (!error) resolve(stdout)
        else if (typeof error.code === 'string' && error.code.startsWith('E') && !error.code.startsWith('ERR_')) {
          reject(new FfmpegMissing(`ffmpeg could not be started: ${error.message}`))
        } else if (error.killed) reject(new Error('Reading the video took too long.'))
        else reject(new Error(`ffmpeg: ${reason(stderr.toString(), file)}`))
      })
    })
  let frame = await frameAt(FRAME_AT_SECONDS)
  // There is nothing at that time in a shorter one.
  if (frame.length === 0) frame = await frameAt(0)
  if (frame.length === 0) throw new Error('ffmpeg found no picture in the video.')
  return frame
}

/** The last line that ffmpeg printed, which says what went wrong, without the path that some start with. */
function reason(stderr: string, file: string): string {
  const [line = 'the video could not be read'] = stderr.trim().split(/\r?\n/).reverse()
  return line.replaceAll(file, 'the file').slice(0, 300)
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
   * when the stream is canceled. Rejects if the video can't be read.
   */
  async start(file: string): Promise<ReadableStream<Uint8Array>> {
    const ffmpeg = await findFfmpeg(this.#packagedResourcesPath)
    for (const oldest of this.#running) {
      if (this.#running.size < MAX_PREVIEWS) break
      this.#end(oldest)
    }
    const child = spawn(
      ffmpeg,
      [
        ...[...INPUT, '-i', file, '-map', '0:V:0', '-map', '0:a:0?'],
        // Both sides have to be even.
        ...['-vf', `scale=-2:'min(${PREVIEW_HEIGHT},trunc(ih/2)*2)'`, '-pix_fmt', 'yuv420p'],
        ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-force_key_frames', 'expr:gte(t,n_forced)'],
        ...['-c:a', 'aac', '-b:a', '96k', '-ac', '2'],
        ...['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    this.#running.add(child)
    child.once('close', () => this.#running.delete(child))
    const end = () => this.#end(child)

    let stderr = ''
    child.stderr.on('data', (text: Buffer) => (stderr = (stderr + text.toString()).slice(-2000)))
    let failure: Error | undefined
    child.once('error', (error) => (failure = new Error(`ffmpeg could not be started: ${error.message}`)))
    const closed = once(child, 'close').catch(() => {})
    const chunks = child.stdout.iterator() as AsyncIterator<Buffer, undefined>

    // It writes nothing before it has read the start of the video.
    const timer = setTimeout(() => {
      failure = new Error('Reading the video took too long.')
      end()
    }, PREVIEW_TIMEOUT_MS)
    const first = await chunks.next().catch(() => ({ done: true, value: undefined }) as const)
    clearTimeout(timer)
    if (first.done) {
      await closed
      throw failure ?? new Error(`ffmpeg: ${reason(stderr, file)}`)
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
          else controller.error(new Error(`ffmpeg: ${reason(stderr, file)}`))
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
