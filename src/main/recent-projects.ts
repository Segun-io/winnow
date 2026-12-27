import { readFile, rename, writeFile } from 'node:fs/promises'
import type { RecentProject } from '../shared/api'
import { isProject, projectName } from './project'

const LIMIT = 10

interface Saved {
  /** Project paths, most recently opened first. */
  recent: string[]
  /** The project to open at the next start. */
  open: string | null
}

/** Remembers the user's projects between runs, in a JSON file. */
export class RecentProjects {
  readonly #file: string

  constructor(file: string) {
    this.#file = file
  }

  async list(): Promise<RecentProject[]> {
    const { recent } = await this.#read()
    return Promise.all(
      recent.map(async (path) => ({ path, name: projectName(path), missing: !(await isProject(path)) })),
    )
  }

  async lastOpen(): Promise<string | null> {
    return (await this.#read()).open
  }

  async opened(path: string): Promise<void> {
    const { recent } = await this.#read()
    await this.#write({ recent: [path, ...recent.filter((other) => other !== path)].slice(0, LIMIT), open: path })
  }

  async closed(): Promise<void> {
    await this.#write({ ...(await this.#read()), open: null })
  }

  async #read(): Promise<Saved> {
    try {
      const saved = JSON.parse(await readFile(this.#file, 'utf8')) as Partial<Saved> | null
      return { recent: saved?.recent ?? [], open: saved?.open ?? null }
    } catch {
      // The first run, or a damaged file. Projects can still be opened by picking their folder.
      return { recent: [], open: null }
    }
  }

  async #write(saved: Saved): Promise<void> {
    const temporary = `${this.#file}.tmp`
    await writeFile(temporary, `${JSON.stringify(saved, null, 2)}\n`)
    await rename(temporary, this.#file)
  }
}
