import { on } from 'node:events'
import type { FileHandle } from 'node:fs/promises'
import { extname } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { HashProgress, HashReply } from './hash-worker'

/** Next to this file and of its type: `.js` in the built app, `.ts` in tests, which Node runs as it is. */
const SCRIPT = new URL(`./hash-worker${extname(import.meta.url)}`, import.meta.url)

const idle: Worker[] = []

/**
 * SHA-1 of a file's content, in hexadecimal: the checksum that Immich uses. Runs in a worker thread, one for each call
 * that is waiting. Once `signal` aborts, it stops reading and rejects. While it reads a large file, it calls `onRead`
 * with the number of bytes since the last call.
 */
export async function hashFile(path: string, signal: AbortSignal, onRead?: (bytes: number) => void): Promise<string> {
  return hash(path, signal, onRead)
}

/** The same for a file that is open, whatever is at its path by now. It has to stay open until this ends. */
export async function hashOpenFile(file: FileHandle, signal: AbortSignal): Promise<string> {
  return hash(file.fd, signal)
}

async function hash(file: string | number, signal: AbortSignal, onRead?: (bytes: number) => void): Promise<string> {
  signal.throwIfAborted()
  const worker = idle.pop() ?? new Worker(SCRIPT)
  // Threads with nothing to do don't keep the process running.
  worker.unref()
  let reply: HashReply | undefined
  try {
    worker.postMessage(file)
    // Rejects if the worker crashes too.
    for await (const [message] of on(worker, 'message', { signal }) as AsyncIterable<[HashReply | HashProgress]>) {
      if ('bytesRead' in message) {
        onRead?.(message.bytesRead)
      } else {
        reply = message
        break
      }
    }
  } catch (error) {
    void worker.terminate()
    throw error
  }
  // The loop only ends with an answer.
  if (!reply) throw new Error('No answer from the worker')
  idle.push(worker)
  if ('error' in reply) throw new Error(reply.error)
  return reply.hash
}
