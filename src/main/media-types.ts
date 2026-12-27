import { extname, posix } from 'node:path'

// What Immich accepts: https://github.com/immich-app/immich/blob/main/server/src/utils/mime-types.ts
const RAW =
  '3fr ari arw cap cin cr2 cr3 crw dcr dng erf fff iiq k25 kdc mrw nef nrw orf ori pef psd raf raw rw2 rwl sr2 srf srw x3f'
const PHOTO = `avif bmp gif heic heif hif insp jfif jp2 jpe jpeg jpg jxl mpo png svg tif tiff webp ${RAW}`
const VIDEO = '3gp 3gpp avi flv insv m2t m2ts m4v mkv mov mp4 mpe mpeg mpg mts mxf ts vob webm wmv'

const TYPES = new Map<string, MediaType>([
  ...PHOTO.split(' ').map((extension) => [`.${extension}`, 'photo'] as const),
  ...VIDEO.split(' ').map((extension) => [`.${extension}`, 'video'] as const),
])

const RAW_EXTENSIONS = new Set(RAW.split(' ').map((extension) => `.${extension}`))
const METADATA = new Set(['.json', '.csv', '.xmp', '.aae'])

export type MediaType = 'photo' | 'video'
export type FileRole = 'media' | 'metadata' | 'other'

/** Goes by the file's extension only. Null if it isn't media. */
export function mediaType(fileName: string): MediaType | null {
  // macOS keeps a file's extra attributes in `._<name>` on drives that can't store them.
  if (fileName.startsWith('._')) return null
  return TYPES.get(extname(fileName).toLowerCase()) ?? null
}

/** Takes a path with forward slashes. Files of one name but for the extension can be the halves of a Live Photo. */
export function withoutExtension(path: string): string {
  return path.slice(0, path.length - posix.extname(path).length)
}

export function isRaw(fileName: string): boolean {
  return RAW_EXTENSIONS.has(extname(fileName).toLowerCase())
}

export function fileRole(fileName: string): FileRole {
  if (mediaType(fileName)) return 'media'
  return !fileName.startsWith('._') && METADATA.has(extname(fileName).toLowerCase()) ? 'metadata' : 'other'
}
