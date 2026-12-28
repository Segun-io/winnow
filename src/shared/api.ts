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
  /** See `setIncludeSourceExcluded`. */
  includeSourceExcluded: boolean
}

/** `unreviewed` is what everything starts as, and what a reset goes back to. */
export type Decision = 'unreviewed' | 'staged' | 'discarded'

/**
 * What is reviewed as one: an item, or a group of items that are decided together, such as the still and the video of a
 * Live Photo. It goes by its main item.
 */
export interface ReviewItem {
  /** Of the main item. For `mediaUrl` and `setVisibleItems`. */
  hash: string
  /** The name of one of its files, from the folder or album that was asked for. */
  name: string
  type: 'photo' | 'video'
  /** In milliseconds since 1970. */
  capturedAt: number
  decision: Decision
  /** How many items are in the group. 1 if it isn't one. */
  groupSize: number
  /** Says which items those are, itself included. A scan can change that, and then this is another string. */
  members: string
}

/** What else there is to know about a `ReviewItem`. */
export interface ItemDetails {
  /** As in `ReviewItem`. If it is another string there, a scan has changed the group since. */
  members: string
  /** The items of the group, the main one first. */
  parts: ItemPart[]
  /** The labels of the sources that have one of them. */
  sources: string[]
  /** The titles of the albums that have one of them. */
  albums: string[]
}

export interface ItemPart {
  hash: string
  /** Of one of its files. */
  name: string
  type: 'photo' | 'video'
  /** Whether it is a video that only some computers can play. */
  isHevc: boolean
}

/** An item as the user saw it when they decided about it. */
export type SeenItem = Pick<ReviewItem, 'hash' | 'members' | 'decision'>

/** What can be looked at. An item is in every folder and album that has one of its files. */
export type Place =
  | { kind: 'all' }
  /** With the folders in it. The path is relative to the source, with forward slashes, and empty for all of it. */
  | { kind: 'folder'; sourceId: number; path: string }
  /** From all sources: Immich has one album of each title too. */
  | { kind: 'album'; title: string }

export type Counts = Record<Decision, number>

export interface Review {
  /** By capture date, the oldest first. */
  items: ReviewItem[]
  /** Of the whole project. */
  counts: Counts
  /** The same for those that are hidden, because their sources exclude them. They are nowhere else in this. */
  hidden: Counts
}

/** What there is to look at. `items` is how many `ReviewItem`s each place has. */
export interface Library {
  items: number
  sources: { id: number; label: string; root: Folder }[]
  albums: { title: string; items: number }[]
}

/** Only those with photos or videos are listed. */
export interface Folder {
  /** Its last part is the folder's name. Empty for the source itself. */
  path: string
  /** Those in the folders below count too, each once. */
  items: number
  folders: Folder[]
}

export interface Undone {
  /** What the action that was undone had decided. */
  decision: Decision
  /** The items it was about, by the hashes of today's main items. */
  hashes: string[]
  /** How many of them are hidden now, because their sources exclude them. */
  hidden: number
}

/** What an export would do, and what stands in its way. */
export interface ExportCheck {
  /** Why it can't be done now. Empty if it can. */
  obstacles: ExportObstacle[]
  /** The user has to accept these first. */
  problems: ExportProblem[]
  /** Of the whole project, as in `Review`. */
  counts: Counts
  hidden: Counts
  folders: ExportFolder[]
  /** How many files seem to be there already. They are read before anything is written. */
  finishedFiles: number
  /** Says what exactly would be done. If that changes, this is another string. */
  plan: string
}

export interface ExportObstacle {
  /** The label of the source that it is about, if it is about one. */
  source: string | null
  text: string
  /** The paths of files that it is about, if there are any. Not all, if there are many. */
  files: string[]
}

/**
 * What the last scan of a source couldn't read, or not all of. Without its metadata, a photo that the source excludes
 * can look like any other one. A photo or video that wasn't read wasn't reviewed either, and is not exported.
 */
export interface ExportProblem {
  source: string
  metadata: UnreadableFile[]
  media: UnreadableFile[]
}

/** What one source is exported to. */
export interface ExportFolder {
  source: string
  /** Its name in the folder that the user picked. */
  name: string
  /** Photos and videos, at all of their locations. */
  mediaFiles: number
  /** All others, such as the metadata. */
  otherFiles: number
}

export interface ExportProgress {
  doneFiles: number
  totalFiles: number
}

export type ExportResult =
  /** Everything is there, and nothing else. `guide` is the path of `IMPORT.md`. */
  | { state: 'finished'; guide: string }
  /** There can be more failures: it stops if there are many. No `IMPORT.md` was written. */
  | { state: 'incomplete'; failures: UnreadableFile[] }
  | { state: 'canceled' }

export interface RecentProject {
  path: string
  name: string
  missing: boolean
}

/**
 * What the preload script exposes to the renderer as `window.winnow`. Every method is a request to the main process.
 * Those that change the project's sources return nothing: read the result with `getProject`. Those that ask for a folder do
 * nothing if the user cancels.
 */
export interface WinnowApi {
  runDiagnostics(): Promise<Diagnostic[]>
  /** Shows the folder with the license texts of Winnow and of what it contains, in Finder or the Explorer. */
  openLicenses(): Promise<void>

  /** The open project, or null. The one that was open when the app quit is opened again at start. */
  getProject(): Promise<ProjectInfo | null>
  /** Most recently opened first. */
  getRecentProjects(): Promise<RecentProject[]>
  /** Asks for an empty folder, and makes it a project. */
  createProject(): Promise<void>
  /** Asks for a project folder unless given its path. */
  openProject(path?: string): Promise<void>
  closeProject(): Promise<void>
  /**
   * Whether to review and export what its sources exclude: Google's trash and photos shared by a partner, and what was
   * hidden or deleted in Apple's Photos. It is off in a new project. What is hidden keeps its decision.
   */
  setIncludeSourceExcluded(include: boolean): Promise<void>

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

  getLibrary(): Promise<Library>
  getReview(place: Place): Promise<Review>
  /** Null if there is no such item. */
  getItemDetails(hash: string): Promise<ItemDetails | null>
  /**
   * Decides about these items and all others in their groups, as one action. It is on the disk when this resolves.
   * Rejects, and decides nothing, if one of them is hidden now, or has other members or another decision than the user
   * saw. Otherwise, says whether that changed anything. If not, there is nothing new to undo.
   */
  decide(items: SeenItem[], decision: Decision): Promise<boolean>
  /** Takes back the last action, also one from before a restart. Null if there is none left. */
  undo(): Promise<Undone | null>

  /** Asks for the folder to export to. Null if the user cancels. */
  pickExportFolder(): Promise<string | null>
  /** Compares the sources and that folder with what was scanned and decided. Without a folder, only the sources. */
  checkExport(output: string | null): Promise<ExportCheck>
  /**
   * Exports what is staged, and resolves once that has ended. Rejects, and changes nothing, unless that is still the `plan`
   * that `checkExport` returned, without obstacles, and its problems are accepted if there are any. It only ever creates
   * files, and never deletes or replaces one.
   */
  runExport(output: string, plan: string, acceptProblems: boolean): Promise<ExportResult>
  /** Null if none is running. */
  getExportProgress(): Promise<ExportProgress | null>
  /** The files that are being copied are completed. What was exported stays, and the next export goes on from there. */
  cancelExport(): Promise<void>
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
  openLicenses: 'licenses:open',
  getProject: 'project:get',
  getRecentProjects: 'project:recent',
  createProject: 'project:create',
  openProject: 'project:open',
  closeProject: 'project:close',
  setIncludeSourceExcluded: 'project:include-source-excluded',
  addSource: 'source:add',
  updateSource: 'source:update',
  repointSource: 'source:repoint',
  rescanSource: 'source:rescan',
  removeSource: 'source:remove',
  setVisibleItems: 'items:visible',
  getLibrary: 'review:library',
  getReview: 'review:get',
  getItemDetails: 'review:details',
  decide: 'review:decide',
  undo: 'review:undo',
  pickExportFolder: 'export:pick',
  checkExport: 'export:check',
  runExport: 'export:run',
  getExportProgress: 'export:progress',
  cancelExport: 'export:cancel',
}
