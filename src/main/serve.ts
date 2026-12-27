import type { FileHandle } from 'node:fs/promises'
import { extname } from 'node:path'
import { REASON_HEADER } from '../shared/api'
import { FileGone, findItem, type ItemFile, openItemFile } from './item-files'
import { FORMAT_BYTES, pictureFormat } from './picture-format'
import type { Picture } from './pictures'
import type { Project } from './project'

const CHUNK_BYTES = 256 * 1024

/** The page isn't from this protocol, and `fetch` needs these to let it read an answer. */
const HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': `${REASON_HEADER}, content-range`,
  'x-content-type-options': 'nosniff',
}

/** Answers a request for a `mediaUrl`. Never rejects: what goes wrong is in the answer. */
export async function serve(project: Project | null, request: Request): Promise<Response> {
  const { hostname, pathname } = new URL(request.url)
  const hash = pathname.slice(1)
  if (!project || !/^[0-9a-f]{40}$/.test(hash)) return failed(404, 'There is no such item.')
  try {
    if (hostname === 'thumb') return pictureResponse(await project.pictures.thumbnail(hash))
    if (hostname === 'media') return await serveMedia(project, hash, request)
    if (hostname === 'preview') return await servePreview(project, hash)
    return failed(404, 'There is no such kind of picture.')
  } catch (error) {
    return failed(500, error instanceof Error ? error.message : String(error))
  }
}

async function serveMedia(project: Project, hash: string, request: Request): Promise<Response> {
  const item = findItem(project.db, hash)
  if (!item) return failed(404, 'There is no such item.')
  const found = await openFirst(item.files)
  if (item.type === 'video') {
    if (!found) return failed(404, NOT_THERE)
    // Chromium looks into the file, whatever this says.
    return fileResponse(found, 'video/mp4', request)
  }
  if (found) {
    let damage: string | null = null
    try {
      const type = await browserType(found)
      // Its first bytes can be fine while the rest is damaged. Winnow can't decode BMP, so only the browser can tell.
      if (type && type !== 'image/bmp') damage = await project.pictures.damage(hash)
      if (type && damage === null) return await fileResponse(found, type, request)
    } catch (error) {
      await found.handle.close()
      throw error
    }
    await found.handle.close()
    if (damage !== null) return placeholder(damage)
  }
  return pictureResponse(await project.pictures.large(hash))
}

async function servePreview(project: Project, hash: string): Promise<Response> {
  const item = findItem(project.db, hash)
  if (item?.type !== 'video') return failed(404, 'There is no such video.')
  const found = await openFirst(item.files)
  if (!found) return failed(404, NOT_THERE)
  const stream = await project.previews.start(found.handle)
  return new Response(stream, { headers: { ...HEADERS, 'content-type': 'video/mp4', 'cache-control': 'no-store' } })
}

const NOT_THERE = new FileGone().message

interface OpenFile {
  file: ItemFile
  handle: FileHandle
}

/** The first one that still is the file that was scanned. The caller has to close it. */
async function openFirst(files: ItemFile[]): Promise<OpenFile | null> {
  for (const file of files) {
    const handle = await openItemFile(file).catch(() => null)
    if (handle) return { file, handle }
  }
  return null
}

/** The MIME type of a photo that Chromium can show. Null if it can't. */
async function browserType({ file, handle }: OpenFile): Promise<string | null> {
  if (extname(file.path).toLowerCase() === '.svg') return 'image/svg+xml'
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(FORMAT_BYTES), 0, FORMAT_BYTES, 0)
  const format = pictureFormat(buffer.subarray(0, bytesRead))
  return format && format !== 'heic' ? `image/${format}` : null
}

/** The file, or the part of it that is asked for. Takes over the open file. */
async function fileResponse({ file: { size }, handle }: OpenFile, type: string, request: Request): Promise<Response> {
  const headers = { ...HEADERS, 'content-type': type, 'accept-ranges': 'bytes' }
  const range = parseRange(request.headers.get('range'), size)
  if (range === 'unsatisfiable') {
    await handle.close()
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
  }
  const { start, end } = range ?? { start: 0, end: size }
  const partHeaders = range && { 'content-range': `bytes ${start}-${end - 1}/${size}` }
  return new Response(readPart(handle, start, end), {
    status: range ? 206 : 200,
    headers: { ...headers, ...partHeaders, 'content-length': String(end - start) },
  })
}

/** `end` is the first byte after it. Null if there is none, or one that isn't supported: then the answer is the whole. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const [, first = '', last = ''] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? []
  if (first === '' && last === '') return null
  if (first !== '' && last !== '' && Number(last) < Number(first)) return null
  const start = first === '' ? Math.max(0, size - Number(last)) : Number(first)
  const end = first === '' || last === '' ? size : Math.min(size, Number(last) + 1)
  return start < end ? { start, end } : 'unsatisfiable'
}

/** Reads only as much as is asked for, and closes the file when all of it was, or the reader stops. */
function readPart(handle: FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  let position = start
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = new Uint8Array(Math.min(CHUNK_BYTES, end - position))
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
          if (bytesRead === 0) throw new Error('The file became shorter while it was read.')
          position += bytesRead
          controller.enqueue(chunk.subarray(0, bytesRead))
          if (position < end) return
          controller.close()
          await handle.close()
        } catch (error) {
          controller.error(error)
          await handle.close()
        }
      },
      cancel: () => handle.close(),
    },
    { highWaterMark: 0 },
  )
}

function pictureResponse(picture: Picture | null): Response {
  if (!picture) return failed(404, 'There is no such item.')
  if ('error' in picture) return placeholder(picture.error)
  return new Response(new Uint8Array(picture.jpeg), { headers: { ...HEADERS, 'content-type': 'image/jpeg' } })
}

/** For an `<img>`. It isn't kept: the picture may be there the next time. */
function placeholder(reason: string): Response {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">
<rect width="320" height="320" fill="#8883"/>
<path d="M112 112h96v96h-96zM112 112l96 96M208 112l-96 96" fill="none" stroke="#888" stroke-width="6"/>
</svg>`
  const headers = { 'content-type': 'image/svg+xml', 'cache-control': 'no-store', [REASON_HEADER]: encodeURIComponent(reason) }
  return new Response(svg, { headers: { ...HEADERS, ...headers } })
}

function failed(status: number, reason: string): Response {
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', [REASON_HEADER]: encodeURIComponent(reason) }
  return new Response(reason, { status, headers: { ...HEADERS, ...headers } })
}
