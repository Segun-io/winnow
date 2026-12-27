// A worker thread that hashes one file at a time: it gets a path, and answers with a HashReply. If the file is large,
// messages of how far it has got come before that.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { parentPort } from 'node:worker_threads'

export type HashReply = { hash: string } | { error: string }

/** How many more bytes of the file were read. */
export interface HashProgress {
  bytesRead: number
}

const BUFFER_BYTES = 1024 * 1024
const REPORT_EVERY_BYTES = 32 * BUFFER_BYTES

async function hash(path: string): Promise<HashReply> {
  try {
    const sha1 = createHash('sha1')
    const content = createReadStream(path, { highWaterMark: BUFFER_BYTES })
    let bytesRead = 0
    content.on('data', (chunk) => {
      bytesRead += chunk.length
      if (bytesRead < REPORT_EVERY_BYTES) return
      parentPort?.postMessage({ bytesRead } satisfies HashProgress)
      bytesRead = 0
    })
    await pipeline(content, sha1)
    return { hash: sha1.digest('hex') }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

parentPort?.on('message', (path: string) => {
  void hash(path).then((reply) => parentPort?.postMessage(reply))
})
