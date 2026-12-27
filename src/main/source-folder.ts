import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceKind } from '../shared/api'
import { mediaType } from './media-types'

const PHOTO_DETAILS = /^Photo Details.*\.csv$/i
/** How many JSON files to read per folder. One can be the album's own, which looks different. */
const SIDECARS_TO_TRY = 3
/** Google's are a few KB. */
const MAX_SIDECAR_BYTES = 1_000_000
/** Google cuts a sidecar's name to this, without its `.json`. */
const SIDECAR_NAME_LENGTH = 46

export interface FolderListing {
  /** Absolute. */
  path: string
  fileNames: string[]
}

/** Lists a folder and everything below it, one folder at a time. Symbolic links are left out, so it can't loop. */
export async function* walkFolder(root: string): AsyncGenerator<FolderListing> {
  const pending = [root]
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const entries = await readdir(path, { withFileTypes: true })
    for (const entry of entries) if (entry.isDirectory()) pending.push(join(path, entry.name))
    yield { path, fileNames: entries.filter((entry) => entry.isFile()).map((entry) => entry.name) }
  }
}

/**
 * Counts the media in an export folder and tells its kind by the metadata files in it. Folder names say nothing:
 * Google translates them, and the user may have picked a folder above or below the export's own.
 */
export async function inspectSource(root: string): Promise<{ kind: SourceKind; mediaFiles: number }> {
  let mediaFiles = 0
  let isTakeout = false
  let isICloud = false
  for await (const { path, fileNames } of walkFolder(root)) {
    const mediaInFolder = fileNames.filter((name) => mediaType(name)).length
    mediaFiles += mediaInFolder
    isICloud ||= fileNames.some((name) => PHOTO_DETAILS.test(name))
    if (mediaInFolder > 0) isTakeout ||= await hasGoogleSidecar(path, fileNames)
  }
  return { kind: isTakeout ? 'google-takeout' : isICloud ? 'icloud' : 'folder', mediaFiles }
}

async function hasGoogleSidecar(folder: string, fileNames: string[]): Promise<boolean> {
  const json = fileNames.filter((name) => /\.json$/i.test(name) && !name.startsWith('._'))
  const isNamedAfterMedia = sidecarNameTest(fileNames.filter((name) => mediaType(name)))
  // The others are tried too, after these: a sidecar's name isn't always recognizable.
  const candidates = [...json.filter(isNamedAfterMedia), ...json.filter((name) => !isNamedAfterMedia(name))]
  for (const name of candidates.slice(0, SIDECARS_TO_TRY)) {
    if (await isGoogleSidecar(join(folder, name))) return true
  }
  return false
}

/** Tests for names like `a.jpg.json` and `a.jpg.supplemental-metadata(1).json`, which belongs to `a(1).jpg`. */
function sidecarNameTest(mediaNames: string[]): (jsonName: string) => boolean {
  const unnumbered = (name: string) => name.replace(/\(\d+\)/, '')
  const media = new Set(
    mediaNames.map(unnumbered).flatMap((name) => [name, name.slice(0, SIDECAR_NAME_LENGTH)]),
  )
  return (jsonName) => {
    const parts = unnumbered(jsonName).split('.')
    return parts.some((_, end) => media.has(parts.slice(0, end).join('.')))
  }
}

/** Other tools write JSON next to photos too (osxphotos, exiftool), so the name isn't enough. */
async function isGoogleSidecar(file: string): Promise<boolean> {
  if ((await stat(file)).size > MAX_SIDECAR_BYTES) return false
  try {
    const content: unknown = JSON.parse(await readFile(file, 'utf8'))
    return typeof content === 'object' && content !== null && 'photoTakenTime' in content
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}
