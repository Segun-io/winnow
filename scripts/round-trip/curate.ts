import { mkdir, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { decide } from '../../src/main/review'
import { Project, type ProjectOptions } from '../../src/main/project'
import { finishScan } from '../sample'

/**
 * A decisions file: what isn't staged. Each path starts with the name of a source's folder, and stands for all that is
 * decided with that file.
 */
export interface Decisions {
  discarded: string[]
  unreviewed: string[]
}

export async function readDecisions(file: string): Promise<Decisions> {
  return JSON.parse(await readFile(file, 'utf8')) as Decisions
}

export interface Curation {
  /** Folders with different names. */
  sources: string[]
  decisions: Decisions
  /** Neither this nor `output` may exist yet. */
  project: string
  output: string
  includeSourceExcluded: boolean
}

/**
 * What a user does in the app, without its window: adds the sources to a new project, scans them, decides and exports.
 * It only runs in Vitest, because Node doesn't resolve the imports of the app's code by itself.
 *
 * What the sources exclude is decided about too, before the setting that leaves it out is back where it should be.
 */
export async function curate({ sources, decisions, project: folder, output, includeSourceExcluded }: Curation, options?: ProjectOptions) {
  await mkdir(folder)
  await mkdir(output)
  const project = await Project.create(folder, options)
  try {
    const ids = new Map<string, number>()
    for (const source of sources) {
      const id = await project.addSource(source)
      ids.set(basename(source), id)
      await finishScan(project, id)
    }

    project.setIncludeSourceExcluded(true)
    const mainItem = project.db
      .prepare(`
        SELECT hash FROM items WHERE id = (
          SELECT main_id FROM current_files JOIN item_decisions USING (item_id) WHERE source_id = ? AND path = ?)`)
      .pluck()
    const mainItems = (paths: string[]) =>
      paths.map((path) => {
        const slash = path.indexOf('/')
        const hash = mainItem.get(ids.get(path.slice(0, slash)), path.slice(slash + 1)) as string | undefined
        if (hash === undefined) throw new Error(`There is no photo or video ${path} to decide about.`)
        return hash
      })
    const discarded = new Set(mainItems(decisions.discarded))
    const undecided = new Set(mainItems(decisions.unreviewed))
    const { items } = project.review({ kind: 'all' })
    decide(project.db, items.filter(({ hash }) => discarded.has(hash)), 'discarded')
    decide(project.db, items.filter(({ hash }) => !discarded.has(hash) && !undecided.has(hash)), 'staged')
    project.setIncludeSourceExcluded(includeSourceExcluded)

    const { plan } = await project.checkExport(output)
    const result = await project.runExport(output, plan, false)
    if (result.state !== 'finished') throw new Error(`The export did not finish: ${JSON.stringify(result)}`)
  } finally {
    await project.close()
  }
}
