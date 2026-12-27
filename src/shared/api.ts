export type DiagnosticName = 'SQLite' | 'sharp' | 'ffmpeg'

export type Diagnostic =
  | { name: DiagnosticName; ok: true; detail: string }
  | { name: DiagnosticName; ok: false; error: string }

export type SourceKind = 'google-takeout' | 'icloud' | 'folder'

export interface Source {
  id: number
  kind: SourceKind
  /** Absolute path of the export folder. */
  path: string
  label: string
  /** As of when its folder was last listed. */
  mediaFiles: number
  scan: Scan
  /** Files that the last scan couldn't read, or not all of. The next one tries again. */
  unreadable: UnreadableFile[]
  /** Its folder isn't there right now: renamed, moved, or on a drive that isn't connected. */
  missing: boolean
}

/** Where a source's scan stands. Unless it finished, the scan goes on when the project is opened again. */
export type Scan =
  /** For the scan of another source to end. */
  | { state: 'waiting' }
  | { state: 'listing' }
  /** Files read in earlier runs count as done. `secondsLeft` is null until there is something to go by. */
  | { state: 'reading'; doneFiles: number; totalFiles: number; secondsLeft: number | null }
  /** `at` is in milliseconds since 1970. */
  | { state: 'finished'; at: number }
  | { state: 'failed'; error: string }

export interface UnreadableFile {
  /** Relative to the source, with forward slashes. */
  path: string
  error: string
}

export interface ProjectInfo {
  /** Absolute path of the project folder. */
  path: string
  name: string
  /** In the order they were added. */
  sources: Source[]
  /** How many different photos and videos were found so far. The same content in several places counts once. */
  items: number
}

export interface RecentProject {
  path: string
  name: string
  missing: boolean
}

/**
 * What the preload script exposes to the renderer as `window.winnow`. Every method is a request to the main process.
 * Those that change the project return nothing: read the result with `getProject`. Those that ask for a folder do
 * nothing if the user cancels.
 */
export interface WinnowApi {
  runDiagnostics(): Promise<Diagnostic[]>

  /** The open project, or null. The one that was open when the app quit is opened again at start. */
  getProject(): Promise<ProjectInfo | null>
  /** Most recently opened first. */
  getRecentProjects(): Promise<RecentProject[]>
  /** Asks for an empty folder, and makes it a project. */
  createProject(): Promise<void>
  /** Asks for a project folder unless given its path. */
  openProject(path?: string): Promise<void>
  closeProject(): Promise<void>

  /** Asks for an export folder, adds it with the kind it looks like, and starts scanning it in the background. */
  addSource(): Promise<void>
  updateSource(id: number, changes: { kind?: SourceKind; label?: string }): Promise<void>
  /** Asks where the source's folder is now, and reads all files there, even if it is the same folder. */
  repointSource(id: number): Promise<void>
  /** Starts looking for added, changed and removed files in the background. */
  rescanSource(id: number): Promise<void>
  /**
   * Deletes what Winnow recorded about the source and its files, and nothing else on disk. What is known about their
   * content is kept, for when it is added again.
   */
  removeSource(id: number): Promise<void>

  /** Tells which items are on the screen, by their hash. Their thumbnails are made before all others, in this order. */
  setVisibleItems(hashes: string[]): Promise<void>
}

/**
 * Where the window gets the pictures and videos of the open project, by an item's hash.
 *
 * - `thumb`: a JPEG of at most 320 pixels, once it is made.
 * - `media`: a photo at full size, or a JPEG of at most 2048 pixels if the browser can't show its format. Or the video,
 *   as it is.
 * - `preview`: an H.264 version of a video, for one that can't be played as it is. It can't be seeked in.
 *
 * For a photo or thumbnail that can't be made, or a photo that is damaged, the answer is a placeholder image, with the
 * reason in `REASON_HEADER`. Only a damaged BMP is sent as it is, because Winnow can't decode those.
 */
export function mediaUrl(kind: MediaKind, hash: string): string {
  return `${MEDIA_SCHEME}://${kind}/${hash}`
}

export type MediaKind = 'thumb' | 'media' | 'preview'
export const MEDIA_SCHEME = 'winnow'
/** Encoded with `encodeURIComponent`. */
export const REASON_HEADER = 'x-winnow-reason'

/** The IPC channel of each method. The preload script and the main process both go by this list. */
export const API_CHANNELS: Record<keyof WinnowApi, string> = {
  runDiagnostics: 'diagnostics:run',
  getProject: 'project:get',
  getRecentProjects: 'project:recent',
  createProject: 'project:create',
  openProject: 'project:open',
  closeProject: 'project:close',
  addSource: 'source:add',
  updateSource: 'source:update',
  repointSource: 'source:repoint',
  rescanSource: 'source:rescan',
  removeSource: 'source:remove',
  setVisibleItems: 'items:visible',
}
