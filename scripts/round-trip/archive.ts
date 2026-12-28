import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { COMMANDS } from '../../src/main/import-guide'
import type { SourceKind } from '../../src/shared/api'
import { IMMICH_GO } from '../immich-go/install.ts'

/**
 * What immich-go makes of each photo and video of a source, by the SHA-1 of its content. Mostly one text for each, with
 * its month, date, albums and so on. Names say nothing: immich-go numbers files with the same one in any order.
 */
export type Archive = Map<string, string[]>

/** Runs the command that `IMPORT.md` has for the source, but writes into the new folder `out` instead of to a server. */
export async function archive(kind: SourceKind, source: string, out: string): Promise<Archive> {
  await mkdir(out)
  const [folder, log] = [join(out, 'archive'), join(out, 'immich-go.log')]
  const flags = COMMANDS[kind].replace(/^upload /, 'archive ').split(' ')
  // Rejects unless the exit code is 0.
  await promisify(execFile)(IMMICH_GO, [...flags, `--write-to-folder=${folder}`, `--log-file=${log}`, source], { cwd: out })
  const errors = (await readFile(log, 'utf8')).split('\n').filter((line) => line.includes(' ERR '))
  if (errors.length > 0) throw new Error(`immich-go had errors with ${source}:\n${errors.join('\n')}`)
  return readArchive(folder)
}

async function readArchive(folder: string): Promise<Archive> {
  const files = new Set(await filesIn(folder))
  const isAbout = (path: string) => /\.(JSON|XMP)$/.test(path) && files.has(path.slice(0, path.lastIndexOf('.')))
  const found: Archive = new Map()
  for (const path of files) {
    if (isAbout(path)) continue
    const metadata = files.has(`${path}.JSON`) ? await readFile(join(folder, `${path}.JSON`), 'utf8') : null
    const xmp = files.has(`${path}.XMP`) ? sha1(await readFile(join(folder, `${path}.XMP`))) : null
    const hash = sha1(await readFile(join(folder, path)))
    const facts = { folder: path.slice(0, path.lastIndexOf('/')), ...(metadata !== null && normalized(metadata)), xmp }
    found.set(hash, [...(found.get(hash) ?? []), JSON.stringify(facts)].sort())
  }
  return found
}

function normalized(metadata: string): object {
  const facts = JSON.parse(metadata) as { software?: string; dateTaken?: string; albums?: object[] }
  delete facts.software
  if (facts.dateTaken !== undefined) facts.dateTaken = new Date(facts.dateTaken).toISOString()
  facts.albums?.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
  return facts
}

/** The paths of all files in a folder, with forward slashes. */
export async function filesIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll(sep, '/'))
    .sort()
}

export function sha1(content: Buffer): string {
  return createHash('sha1').update(content).digest('hex')
}
