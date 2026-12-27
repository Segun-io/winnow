import type { SidecarRule } from './takeout-names.ts'

/** `expected.json`: what is true of the generated sources, for later tests to compare against. */
export interface Expected {
  sources: ExpectedSource[]
  /** One per unique content, in the order of their first location. */
  items: ExpectedItem[]
}

export interface ExpectedSource {
  /** Also its folder, next to expected.json. */
  name: string
  kind: 'google-takeout' | 'icloud' | 'folder'
  mediaFiles: number
}

export interface ExpectedItem {
  sha1: string
  type: 'photo' | 'video'
  width: number | null
  height: number | null
  /**
   * How the HEIC is built, if it isn't just one picture. In `thumbnail`, it also has a smaller one, which shows other
   * colors. In `tiled`, the picture is a grid of smaller ones.
   */
  heic?: 'thumbnail' | 'tiled'
  /**
   * From the best source there is: Takeout JSON, then iCloud CSV, then EXIF, then the date in an MP4, MOV, M4V or 3GP,
   * then the file's modification time.
   */
  capturedAt: string
  /** What its sources say about it. All but `archived` and `favorite` exclude it from review by default. */
  flags: Flag[]
  albums: { source: string; title: string }[]
  /** Items with the same group are decided together. It's the sha1 of the main one: the still, or the original. */
  group: string | null
  locations: ExpectedLocation[]
}

export type Flag = 'trashed' | 'partner-shared' | 'archived' | 'favorite' | 'hidden' | 'deleted'

export interface ExpectedLocation {
  source: string
  /** Relative to the source, with forward slashes. */
  path: string
  /** Google Takeout only: the name of the JSON file in the same folder that describes this file, or null. */
  sidecar?: string | null
  /** In `takeout-names` only: which of the ways Google names a JSON leads from this file to `sidecar`. */
  sidecarRule?: SidecarRule
}
