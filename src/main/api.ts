import { dirname } from 'node:path'
import type {
  Decision,
  Diagnostic,
  ExportCheck,
  ExportProgress,
  ExportResult,
  ItemDetails,
  Library,
  Place,
  Review,
  SeenItem,
  Undone,
  WinnowApi,
} from '../shared/api'
import { Project, type ProjectOptions } from './project'
import type { RecentProjects } from './recent-projects'
import { decide, undo } from './review'
import { serve } from './serve'
import { settleAll } from './settle-all'

export interface FolderPrompt {
  title: string
  button: string
  defaultPath?: string
}

export interface ApiOptions {
  recentProjects: RecentProjects
  runDiagnostics: () => Promise<Diagnostic[]>
  openLicenses: () => Promise<void>
  /** Returns null if the user cancels. */
  pickFolder: (prompt: FolderPrompt) => Promise<string | null>
  projectOptions?: ProjectOptions
}

/** Carries out the renderer's requests on the one project that can be open at a time. */
export class Api implements WinnowApi {
  readonly #options: ApiOptions
  #project: Project | null = null
  /** Those that were closed, but still are being written to. */
  readonly #closing = new Set<Promise<void>>()

  constructor(options: ApiOptions) {
    this.#options = options
  }

  /** Opens the project that was open when the app quit. */
  async reopenLastProject(): Promise<void> {
    const path = await this.#options.recentProjects.lastOpen()
    if (path === null) return
    try {
      this.#project = await Project.open(path, this.#options.projectOptions)
      this.#project.resumeScans()
      this.#project.pictures.fill()
    } catch (error) {
      // The start screen lists it, and choosing it there shows what is wrong.
      console.error(error)
    }
  }

  /**
   * To be called before the app quits, which would cut off what is still being saved. Leaves the project to be opened
   * again at the next start, unlike `closeProject`.
   */
  async dispose(): Promise<void> {
    try {
      await this.#close()
    } finally {
      await this.#options.recentProjects.settled()
    }
  }

  /** No project is open from the call on. Settles when nothing is written in those that were. */
  async #close(): Promise<void> {
    const project = this.#project
    this.#project = null
    if (project) {
      const closing = project.close().finally(() => this.#closing.delete(closing))
      this.#closing.add(closing)
    }
    await settleAll(this.#closing)
  }

  /** Answers a `winnow://` request. */
  serve(request: Request): Promise<Response> {
    return serve(this.#project, request)
  }

  runDiagnostics(): Promise<Diagnostic[]> {
    return this.#options.runDiagnostics()
  }

  openLicenses(): Promise<void> {
    return this.#options.openLicenses()
  }

  async getProject() {
    return (await this.#project?.info()) ?? null
  }

  getRecentProjects() {
    return this.#options.recentProjects.list()
  }

  async createProject(): Promise<void> {
    const prompt = { title: 'Pick an empty folder for the new project', button: 'Create project' }
    const folder = await this.#options.pickFolder(prompt)
    if (folder !== null) await this.#show(await Project.create(folder, this.#options.projectOptions))
  }

  async openProject(path?: string): Promise<void> {
    const prompt = { title: 'Pick a project folder', button: 'Open project' }
    const folder = path ?? (await this.#options.pickFolder(prompt))
    if (folder !== null) await this.#show(await Project.open(folder, this.#options.projectOptions))
  }

  async closeProject(): Promise<void> {
    await settleAll([this.#close(), this.#options.recentProjects.closed()])
  }

  // `async`, so that what it throws rejects.
  // eslint-disable-next-line @typescript-eslint/require-await
  async setIncludeSourceExcluded(include: boolean): Promise<void> {
    this.#current().setIncludeSourceExcluded(include)
  }

  async addSource(): Promise<void> {
    const project = this.#current()
    const folder = await this.#options.pickFolder({ title: 'Pick an extracted export folder', button: 'Add source' })
    if (folder !== null) project.scan(await project.addSource(folder))
  }

  async updateSource(...[id, changes]: Parameters<WinnowApi['updateSource']>): Promise<void> {
    const project = this.#current()
    await Promise.resolve(project.updateSource(id, changes))
    if (changes.kind) project.scan(id)
  }

  async repointSource(id: number): Promise<void> {
    const project = this.#current()
    const { label, path } = project.source(id)
    const folder = await this.#options.pickFolder({
      title: `Pick the folder that “${label}” is in now`,
      button: 'Use this folder',
      defaultPath: dirname(path),
    })
    if (folder === null) return
    await project.repointSource(id, folder)
    project.scan(id)
  }

  async rescanSource(id: number): Promise<void> {
    await Promise.resolve(this.#current().scan(id))
  }

  async removeSource(id: number): Promise<void> {
    await this.#current().removeSource(id)
  }

  async setVisibleItems(hashes: string[]): Promise<void> {
    await Promise.resolve(this.#project?.pictures.setVisible(hashes))
  }

  // `async`, so that what these throw rejects.
  // eslint-disable-next-line @typescript-eslint/require-await
  async getLibrary(): Promise<Library> {
    return this.#current().library()
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getReview(place: Place): Promise<Review> {
    return this.#current().review(place)
  }

  async getItemDetails(hash: string): Promise<ItemDetails | null> {
    return this.#current().itemDetails(hash)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async decide(items: SeenItem[], decision: Decision): Promise<boolean> {
    return decide(this.#current().db, items, decision)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async undo(): Promise<Undone | null> {
    return undo(this.#current().db)
  }

  pickExportFolder(): Promise<string | null> {
    return this.#options.pickFolder({ title: 'Pick a folder to export to', button: 'Export here' })
  }

  async checkExport(output: string | null): Promise<ExportCheck> {
    return this.#current().checkExport(output)
  }

  async runExport(output: string, plan: string, acceptProblems: boolean): Promise<ExportResult> {
    return this.#current().runExport(output, plan, acceptProblems)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getExportProgress(): Promise<ExportProgress | null> {
    return this.#project?.exportProgress() ?? null
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async cancelExport(): Promise<void> {
    this.#project?.cancelExport()
  }

  async #show(project: Project): Promise<void> {
    const closed = this.#close()
    this.#project = project
    // `async`, so that the others are waited for if it throws.
    // eslint-disable-next-line @typescript-eslint/require-await
    const start = async () => {
      project.resumeScans()
      project.pictures.fill()
    }
    await settleAll([closed, start(), this.#options.recentProjects.opened(project.path)])
  }

  #current(): Project {
    if (!this.#project) throw new Error('No project is open.')
    return this.#project
  }
}
