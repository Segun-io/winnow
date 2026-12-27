// Thin helpers over libheif-js (WASM build of libheif + libde265). Throwaway spike code.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
export const libheif = require('libheif-js/wasm-bundle')

const COLORSPACE_RGB = 1
const CHROMA_INTERLEAVED_RGB = 10
const CHANNEL_INTERLEAVED = 10

function u32(ptr) {
  return libheif.HEAPU32[ptr >> 2]
}

/** Decodes a raw heif_image_handle pointer to tightly packed RGB. */
function decodeHandle(handlePtr) {
  const m = libheif
  const err = m._malloc(16)
  const out = m._malloc(4)
  const stridePtr = m._malloc(4)
  try {
    m._heif_decode_image(err, handlePtr, out, COLORSPACE_RGB, CHROMA_INTERLEAVED_RGB, 0)
    if (u32(err) !== 0) throw new Error(`heif_decode_image failed: code ${u32(err)} sub ${u32(err + 4)}`)
    const image = u32(out)
    const width = m._heif_image_get_width(image, CHANNEL_INTERLEAVED)
    const height = m._heif_image_get_height(image, CHANNEL_INTERLEAVED)
    const plane = m._heif_image_get_plane_readonly(image, CHANNEL_INTERLEAVED, stridePtr)
    const stride = m.HEAP32[stridePtr >> 2]
    const data = Buffer.allocUnsafe(width * height * 3)
    for (let y = 0; y < height; y++) {
      data.set(m.HEAPU8.subarray(plane + y * stride, plane + y * stride + width * 3), y * width * 3)
    }
    m._heif_image_release(image)
    return { width, height, channels: 3, data }
  } finally {
    m._free(err)
    m._free(out)
    m._free(stridePtr)
  }
}

/** Opens a HEIC buffer. Returns the primary image handle pointer plus a dispose function. */
function open(buffer) {
  const decoder = new libheif.HeifDecoder()
  const images = decoder.decode(buffer)
  if (!images.length) throw new Error('libheif found no images')
  const primary = images.find((i) => i.is_primary()) ?? images[0]
  return {
    images,
    primary,
    handlePtr: primary.handle.$$.ptr,
    dispose: () => images.forEach((i) => i.free()),
  }
}

/** Structure facts: primary size, embedded `thmb` items and auxiliary images. */
export function inspect(buffer) {
  const m = libheif
  const file = open(buffer)
  try {
    const h = file.handlePtr
    const info = {
      topLevelImages: file.images.length,
      width: file.primary.get_width(),
      height: file.primary.get_height(),
      thumbnails: [],
      auxiliaryImages: m._heif_image_handle_get_number_of_auxiliary_images(h, 0),
      depthImages: m._heif_image_handle_get_number_of_depth_images(h),
      lumaBits: m._heif_image_handle_get_luma_bits_per_pixel(h),
    }
    const count = m._heif_image_handle_get_number_of_thumbnails(h)
    if (count > 0) {
      const ids = m._malloc(4 * count)
      const err = m._malloc(16)
      const out = m._malloc(4)
      m._heif_image_handle_get_list_of_thumbnail_IDs(h, ids, count)
      for (let i = 0; i < count; i++) {
        m._heif_image_handle_get_thumbnail(err, h, u32(ids + 4 * i), out)
        if (u32(err) === 0) {
          const t = u32(out)
          info.thumbnails.push({ width: m._heif_image_handle_get_width(t), height: m._heif_image_handle_get_height(t) })
          m._heif_image_handle_release(t)
        }
      }
      m._free(ids)
      m._free(err)
      m._free(out)
    }
    return info
  } finally {
    file.dispose()
  }
}

/** Decodes the first embedded `thmb` item, or returns undefined when there is none. */
export function decodeEmbeddedThumbnail(buffer) {
  const m = libheif
  const file = open(buffer)
  try {
    const h = file.handlePtr
    if (m._heif_image_handle_get_number_of_thumbnails(h) < 1) return undefined
    const ids = m._malloc(4)
    const err = m._malloc(16)
    const out = m._malloc(4)
    try {
      m._heif_image_handle_get_list_of_thumbnail_IDs(h, ids, 1)
      m._heif_image_handle_get_thumbnail(err, h, u32(ids), out)
      if (u32(err) !== 0) return undefined
      const t = u32(out)
      try {
        return decodeHandle(t)
      } finally {
        m._heif_image_handle_release(t)
      }
    } finally {
      m._free(ids)
      m._free(err)
      m._free(out)
    }
  } finally {
    file.dispose()
  }
}

/** Decodes the primary image at full size (libheif applies rotation and the tile grid). */
export function decodePrimary(buffer) {
  const file = open(buffer)
  try {
    return decodeHandle(file.handlePtr)
  } finally {
    file.dispose()
  }
}
