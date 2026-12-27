import { once } from 'node:events'
import { extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import type { MediaType } from './media-types'
import type { PictureJob, PictureReply } from './picture-worker'
import { videoFrame } from './video'

/** Next to this file and of its type: `.js` in the built app, `.ts` in tests, which Node runs as it is. */
const SCRIPT = new URL(`./picture-worker${extname(import.meta.url)}`, import.meta.url)

/** Pixels, along the long edge. */
const THUMBNAIL_EDGE = 320
const LARGE_EDGE = 2048
/** Decoding takes seconds at most. The rest is for reading a large file from a slow disk. */
const TIMEOUT_MS = 90_000
/** They hold on to the memory that their last picture needed, about 100 MB. */
const KEEP_IDLE_MS = 10_000

interface IdleWorker {
  worker: Worker
  timer: NodeJS.Timeout
}

const idle: IdleWorker[] = []

/** A JPEG for the grid. Rejects if the file is damaged, or of a format that Winnow can't read. */
export function makeThumbnail(file: string, type: MediaType, packagedResourcesPath?: string): Promise<Buffer> {
  if (type === 'video') return videoFrame(file, THUMBNAIL_EDGE, packagedResourcesPath)
  return makeJpeg({ file, longEdge: THUMBNAIL_EDGE, acceptEmbedded: true })
}

/** A JPEG for viewing a photo of a format that the browser can't show. Rejects like `makeThumbnail`. */
export function makeLargePicture(file: string): Promise<Buffer> {
  return makeJpeg({ file, longEdge: LARGE_EDGE, acceptEmbedded: false })
}

/** Runs in a worker thread, one for each call that is waiting. */
async function makeJpeg(job: PictureJob): Promise<Buffer> {
  const known = idle.pop()
  clearTimeout(known?.timer)
  const worker = known?.worker ?? startWorker()
  let reply: PictureReply
  try {
    worker.postMessage(job)
    // Rejects if the worker crashes too.
    ;[reply] = (await once(worker, 'message', { signal: AbortSignal.timeout(TIMEOUT_MS) })) as [PictureReply]
  } catch (error) {
    await end(worker)
    const tookTooLong = error instanceof Error && error.name === 'AbortError'
    throw tookTooLong ? new Error('Reading the picture took too long.', { cause: error }) : error
  }
  if ('error' in reply) {
    // A damaged file can leave libheif in any state.
    await end(worker)
    throw new Error(reply.error)
  }
  if (reply.retire) await end(worker)
  else keep(worker)
  return Buffer.from(reply.jpeg.buffer, reply.jpeg.byteOffset, reply.jpeg.byteLength)
}

function startWorker(): Worker {
  const worker = new Worker(SCRIPT)
  // Threads with nothing to do don't keep the process running.
  worker.unref()
  // Without this, one that crashes while nobody waits for it would end the app.
  worker.on('error', () => {})
  return worker
}

function keep(worker: Worker): void {
  const entry = {
    worker,
    timer: setTimeout(() => {
      idle.splice(idle.indexOf(entry), 1)
      void worker.terminate()
    }, KEEP_IDLE_MS).unref(),
  }
  idle.push(entry)
}

/**
 * Waits for it, so that no more threads than allowed are at work. But not for long: one that waits for a drive that is
 * gone can't be ended.
 */
async function end(worker: Worker): Promise<void> {
  await Promise.race([worker.terminate(), delay(2000, undefined, { ref: false })])
}
