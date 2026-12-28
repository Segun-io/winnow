import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { type Archive, filesIn } from './archive'

/**
 * How what immich-go makes of an export differs from what it makes of the source without the items that are `removed`.
 * `nameOf` gives a file with that content.
 */
export function compareArchives(full: Archive, curated: Archive, removed: Set<string>, nameOf: (hash: string) => string): string[] {
  const problems: string[] = []
  for (const [hash, facts] of full) {
    if (removed.has(hash)) continue
    const now = curated.get(hash)
    if (!now) problems.push(`missing: ${nameOf(hash)}`)
    else if (now.join() !== facts.join()) problems.push(`changed: ${nameOf(hash)} was ${facts.join()} and is ${now.join()}`)
  }
  for (const hash of curated.keys()) if (removed.has(hash) || !full.has(hash)) problems.push(`extra: ${nameOf(hash)}`)
  return problems.sort()
}

/**
 * How the files of an export differ from those of its source without the paths that are `removed`. This shows what
 * `archive` doesn't: the albums of iCloud, and the file times that `upload` goes by when there is no other date.
 */
export async function compareFiles(source: string, exported: string, removed: Set<string>): Promise<string[]> {
  const problems: string[] = []
  const wanted = (await filesIn(source)).filter((path) => !removed.has(path))
  const present = new Set(await filesIn(exported))
  for (const path of wanted) {
    if (!present.delete(path)) {
      problems.push(`missing: ${path}`)
      continue
    }
    const [original, copy] = [join(source, path), join(exported, path)]
    if (!(await readFile(original)).equals(await readFile(copy))) problems.push(`other content: ${path}`)
    // Not every drive stores the same fractions of a second.
    if (Math.abs((await stat(original)).mtimeMs - (await stat(copy)).mtimeMs) >= 1) problems.push(`other time: ${path}`)
  }
  for (const path of present) problems.push(`extra: ${path}`)
  return problems.sort()
}
