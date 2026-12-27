// Decodes HEIC with libheif compiled to WebAssembly, through its C functions: its JavaScript ones don't give access to
// the thumbnail in a file, and never free the file's memory. For worker threads: a picture takes up to a second.
import { createRequire } from 'node:module'

export interface Pixels {
  width: number
  height: number
  /** RGB, 8 bits per channel. */
  data: Buffer
}

/** Pointers are numbers. A function that can fail writes a `heif_error` to its first argument. */
interface LibHeif {
  /** Replaced when the memory grows, so not to be kept. */
  HEAPU8: Uint8Array
  HEAPU32: Uint32Array
  _malloc(bytes: number): number
  _free(pointer: number): void
  _heif_context_alloc(): number
  _heif_context_free(context: number): void
  _heif_context_read_from_memory_without_copy(error: number, context: number, file: number, size: number, options: 0): void
  _heif_context_get_primary_image_handle(error: number, context: number, result: number): void
  _heif_image_handle_get_width(handle: number): number
  _heif_image_handle_get_height(handle: number): number
  _heif_image_handle_get_list_of_thumbnail_IDs(handle: number, ids: number, count: number): number
  _heif_image_handle_get_thumbnail(error: number, handle: number, id: number, result: number): void
  _heif_image_handle_release(handle: number): void
  _heif_decode_image(error: number, handle: number, result: number, colors: number, chroma: number, options: 0): void
  _heif_image_get_width(image: number, channel: number): number
  _heif_image_get_height(image: number, channel: number): number
  _heif_image_get_plane_readonly(image: number, channel: number, stride: number): number
  _heif_image_release(image: number): void
}

const COLORSPACE_RGB = 1
const CHROMA_INTERLEAVED_RGB = 10
const CHANNEL_INTERLEAVED = 10

/** As many as sharp accepts. */
const MAX_PIXELS = 0x3fff * 0x3fff
/** Real files have one or two. */
const MAX_THUMBNAILS = 16

let library: LibHeif | undefined

/** Something is wrong with a picture, and the library can go on. */
class HeifError extends Error {}

/**
 * Decodes the picture in a HEIC, turned the way it is shown. If the file has a thumbnail of that same picture with a
 * long edge of at least `thumbnailFrom` pixels, decodes that instead, which is much faster.
 *
 * After it threw, the library can be in any state, so it must not be used again in the same thread.
 */
export function decodeHeic(file: Uint8Array, thumbnailFrom = Infinity): Pixels {
  const heif = (library ??= createRequire(import.meta.url)('libheif-js/wasm-bundle') as LibHeif)
  const number = (pointer: number) => heif.HEAPU32[pointer >>> 2]!
  // The error: a code, a more exact code and a pointer to a text. Then what a function returns besides.
  const error = heif._malloc(16)
  const result = error + 12
  const succeeded = () => number(error) === 0
  const check = () => {
    if (!succeeded()) throw new HeifError(`libheif: ${text(heif, number(error + 8))}`)
  }

  const decode = (handle: number): Pixels => {
    heif._heif_decode_image(error, handle, result, COLORSPACE_RGB, CHROMA_INTERLEAVED_RGB, 0)
    check()
    const image = number(result)
    const width = heif._heif_image_get_width(image, CHANNEL_INTERLEAVED)
    const height = heif._heif_image_get_height(image, CHANNEL_INTERLEAVED)
    const plane = heif._heif_image_get_plane_readonly(image, CHANNEL_INTERLEAVED, result)
    const stride = number(result)
    if (plane === 0 || width <= 0 || height <= 0) throw new HeifError('libheif: no picture in the file')
    const data = Buffer.allocUnsafe(width * height * 3)
    for (let y = 0; y < height; y++) {
      const row = (plane >>> 0) + y * stride
      data.set(heif.HEAPU8.subarray(row, row + width * 3), y * width * 3)
    }
    heif._heif_image_release(image)
    return { width, height, data }
  }

  const sizeOf = (handle: number) => ({
    width: heif._heif_image_handle_get_width(handle),
    height: heif._heif_image_handle_get_height(handle),
  })

  /** Of the smallest thumbnail that will do. Null if there is none. */
  const decodeThumbnail = (picture: number): Pixels | null => {
    if (thumbnailFrom === Infinity) return null
    const ids = heif._malloc(4 * MAX_THUMBNAILS)
    const count = heif._heif_image_handle_get_list_of_thumbnail_IDs(picture, ids, MAX_THUMBNAILS)
    const handles = Array.from({ length: count }, (_, index) => {
      heif._heif_image_handle_get_thumbnail(error, picture, number(ids + 4 * index), result)
      return succeeded() ? number(result) : 0
    }).filter((handle) => handle !== 0)
    heif._free(ids)
    const longEdge = (handle: number) => Math.max(sizeOf(handle).width, sizeOf(handle).height)
    const [best] = handles
      .filter((handle) => longEdge(handle) >= thumbnailFrom && sameShape(sizeOf(handle), sizeOf(picture)))
      .sort((a, b) => longEdge(a) - longEdge(b))
    let pixels: Pixels | null = null
    if (best !== undefined) {
      try {
        pixels = decode(best)
      } catch (error) {
        // The picture itself can still be fine.
        if (!(error instanceof HeifError)) throw error
      }
    }
    for (const handle of handles) heif._heif_image_handle_release(handle)
    return pixels
  }

  const copy = heif._malloc(file.length)
  if (copy === 0) throw new Error('Not enough memory for the file')
  heif.HEAPU8.set(file, copy >>> 0)
  const context = heif._heif_context_alloc()
  heif._heif_context_read_from_memory_without_copy(error, context, copy, file.length, 0)
  check()
  heif._heif_context_get_primary_image_handle(error, context, result)
  check()
  const picture = number(result)
  const { width, height } = sizeOf(picture)
  let pixels = decodeThumbnail(picture)
  if (!pixels) {
    if (width * height > MAX_PIXELS) throw new Error(`The picture is too large: ${width} × ${height} pixels`)
    pixels = decode(picture)
  }
  heif._heif_image_handle_release(picture)
  heif._heif_context_free(context)
  heif._free(copy)
  heif._free(error)
  return pixels
}

/** How much memory the library holds on to. It never gives any back. */
export function heifMemory(): number {
  return library?.HEAPU8.length ?? 0
}

interface Size {
  width: number
  height: number
}

/** False if one is turned, or cropped, or has black bars. Small ones are rounded to whole pixels. */
export function sameShape(a: Size, b: Size): boolean {
  return Math.abs((a.width * b.height) / (a.height * b.width) - 1) < 0.03
}

function text(heif: LibHeif, pointer: number): string {
  const end = heif.HEAPU8.indexOf(0, pointer)
  return Buffer.from(heif.HEAPU8.subarray(pointer, end)).toString()
}
