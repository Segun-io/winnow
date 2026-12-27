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
  /** As of when the source was added or last re-pointed. */
  mediaFiles: number
  /** Its folder isn't there right now: renamed, moved, or on a drive that isn't connected. */
  missing: boolean
}

export interface ProjectInfo {
  /** Absolute path of the project folder. */
  path: string
  name: string
  /** In the order they were added. */
  sources: Source[]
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

  /** Asks for an export folder, and adds it with the kind it looks like. */
  addSource(): Promise<void>
  updateSource(id: number, changes: { kind?: SourceKind; label?: string }): Promise<void>
  /** Asks where the source's folder is now. */
  repointSource(id: number): Promise<void>
  /** Deletes what Winnow recorded about the source, and nothing else on disk. */
  removeSource(id: number): Promise<void>
}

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
  removeSource: 'source:remove',
}
