import { once } from 'node:events'
import { extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { type ItemFile, openItemFile } from './item-files'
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

/** The picture is too much for us to decode, which says nothing about whether it is damaged. */
export class TooMuch extends Error {}

/**
 * A JPEG for the grid. Rejects if the file is damaged, or of a format that Winnow can't read, and with `FileGone` if it
 * isn't the one that was scanned.
 */
export function makeThumbnail(file: ItemFile, type: MediaType, packagedResourcesPath?: string): Promise<Buffer> {
  if (type === 'video') return videoFrame(file, THUMBNAIL_EDGE, packagedResourcesPath)
  return makeJpeg(file, { longEdge: THUMBNAIL_EDGE, acceptEmbedded: true })
}

/** A JPEG for viewing a photo of a format that the browser can't show. Rejects like `makeThumbnail`. */
export function makeLargePicture(file: ItemFile): Promise<Buffer> {
  return makeJpeg(file, { longEdge: LARGE_EDGE, acceptEmbedded: false })
}

/**
 * Decodes all of a photo, not a thumbnail in it, and rejects like `makeThumbnail` if it can't. Small is faster: for a
 * JPEG, most of the work is done at that size.
 */
export function checkPicture(file: ItemFile): Promise<Buffer> {
  return makeJpeg(file, { longEdge: THUMBNAIL_EDGE, acceptEmbedded: false })
}

async function makeJpeg(file: ItemFile, options: Omit<PictureJob, 'file'>): Promise<Buffer> {
  const handle = await openItemFile(file)
  try {
    return await runJob({ ...options, file: handle.fd })
  } finally {
    await handle.close()
  }
}

/** In a worker thread, one for each call that is waiting. */
async function runJob(job: PictureJob): Promise<Buffer> {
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
    throw tookTooLong ? new TooMuch('Reading the picture took too long.', { cause: error }) : error
  }
  if ('error' in reply) {
    // A damaged file can leave libheif in any state.
    await end(worker)
    // From sharp.
    throw /^timeout|exceeds pixel limit/.test(reply.error) ? new TooMuch(reply.error) : new Error(reply.error)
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
