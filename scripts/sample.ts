// What the reports on real exports share. Those are private, so only counts are printed.
import type Database from 'better-sqlite3'
import { vi } from 'vitest'
import { Project } from '../src/main/project'
import type { SourceKind } from '../src/shared/api'

type Report = Record<string, number>

export const SAMPLE_TIMEOUT = 24 * 3600_000

/** Scans an export in a new project, in a folder that must be empty, and reports on that. */
export async function scanSample(
  projectFolder: string,
  folder: string,
  kind: SourceKind,
  report: (db: Database.Database, folder: string) => Promise<Report>,
): Promise<Report> {
  const project = await Project.create(projectFolder)
  try {
    const id = await project.addSource(folder)
    project.updateSource(id, { kind })
    await finishScan(project, id)
    return await report(project.db, folder)
  } finally {
    await project.close()
  }
}

/** Scans a source, however long that takes. */
export async function finishScan(project: Project, id: number): Promise<void> {
  project.scan(id)
  const state = await vi.waitUntil(
    async () => {
      const { scan } = (await project.info()).sources.find((source) => source.id === id)!
      return (scan.state === 'finished' || scan.state === 'failed') && scan.state
    },
    { timeout: SAMPLE_TIMEOUT, interval: 200 },
  )
  if (state === 'failed') throw new Error('The scan failed')
}

/** Prints the counts, and no message of an error, which can have a path in it. */
export async function printReport(getReport: () => Promise<Report>): Promise<void> {
  let report: Report
  try {
    report = await getReport()
  } catch (error) {
    const { code, name } = error as NodeJS.ErrnoException
    // Not its message or cause.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`The sample could not be scanned (${code ?? name}). Open it in the app to see why.`)
  }
  const width = Math.max(...Object.values(report).map((count) => String(count).length))
  console.log(Object.entries(report).map(([what, count]) => `${String(count).padStart(width)}  ${what}`).join('\n'))
}
