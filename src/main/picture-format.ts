/** How many bytes from the start of a file `pictureFormat` can need. */
export const FORMAT_BYTES = 4096

/** The names are those of the MIME types, after `image/`. */
export type PictureFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | 'bmp' | 'heic'

/**
 * Goes by what is in the file. Exports have HEICs called .jpg, and the other way around. Null if it is another format,
 * or none.
 */
export function pictureFormat(start: Buffer): PictureFormat | null {
  const text = (from: number, to: number) => start.toString('latin1', from, to)
  if (text(0, 3) === '\xff\xd8\xff') return 'jpeg'
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return 'png'
  if (text(0, 4) === 'GIF8') return 'gif'
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'webp'
  if (text(0, 2) === 'BM') return 'bmp'
  if (text(4, 8) !== 'ftyp') return null
  // The main brand, a version, and the other brands.
  const brands = text(8, Math.min(start.readUInt32BE(0), FORMAT_BYTES)).match(/[^]{4}/g) ?? []
  if (brands.some((brand) => /^avi[fs]$/.test(brand))) return 'avif'
  // An HEVC picture has one of the first. Some have only the last two, which other pictures have besides their own.
  return brands.some((brand) => /^(he[iv][cxms]|mif1|msf1)$/.test(brand)) ? 'heic' : null
}
