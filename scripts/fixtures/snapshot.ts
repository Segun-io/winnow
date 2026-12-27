import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Everything in a folder, to compare before and after something that must not write there. A folder's own time shows
 * files that were created in it and deleted again.
 */
export function snapshot(folder: string): Record<string, string> {
  const paths = ['.', ...readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort()]
  return Object.fromEntries(
    paths.map((path) => {
      const file = join(folder, path)
      const stats = lstatSync(file)
      const content = stats.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'not a file'
      return [path, `${content} ${stats.mtimeMs}`]
    }),
  )
}
