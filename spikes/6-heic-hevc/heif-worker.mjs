// Worker thread: one HEIC -> JPEG through libheif-js (WASM) and sharp. Throwaway spike code.
import { parentPort } from 'node:worker_threads'
import { readFile, writeFile } from 'node:fs/promises'
import sharp from 'sharp'
import { decodeEmbeddedThumbnail, decodePrimary } from './heif-lib.mjs'

sharp.concurrency(1)

parentPort.on('message', async ({ id, mode, file, size, out }) => {
  try {
    const buffer = await readFile(file)
    let raw = mode === 'thmb' ? decodeEmbeddedThumbnail(buffer) : decodePrimary(buffer)
    // Same chain the app would use: embedded thumbnail when there is one, else the full decode.
    if (!raw && mode === 'thmb') raw = decodePrimary(buffer)
    const jpeg = await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: raw.channels } })
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer()
    await writeFile(out, jpeg)
    parentPort.postMessage({ id, ok: true })
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: String(error?.message ?? error) })
  }
})
