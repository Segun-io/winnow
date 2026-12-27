// `pnpm fixtures [folder]`: replaces the sources a previous run wrote, and nothing else.
import { readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { generateFixtures } from './generate.ts'

/** Lists what a run wrote, so that the next one knows what it may delete. */
const GENERATED = '.generated.json'
/** Files that Finder and Explorer add to folders they show. */
const SYSTEM_FILES = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/

const outDir = resolve(process.argv[2] ?? join(import.meta.dirname, '../../fixtures'))
await removePreviousRun()
const { expected, written } = await generateFixtures(outDir)
// Not a listing of the folder, which would include anything added to it in the meantime.
await writeFile(join(outDir, GENERATED), `${JSON.stringify(written, null, 2)}\n`, { flag: 'wx' })
const { sources, items } = expected
for (const { name, kind, mediaFiles } of sources) console.log(`${name} (${kind}): ${mediaFiles} media files`)
console.log(`${items.length} items in ${outDir}`)

async function removePreviousRun(): Promise<void> {
  const { files: present, folders } = await list()
  const generated = present.includes(GENERATED)
    ? (JSON.parse(await readFile(join(outDir, GENERATED), 'utf8')) as string[])
    : []
  const known = new Set([GENERATED, ...generated])
  const unknown = present.filter((path) => !known.has(path) && !SYSTEM_FILES.test(path))
  if (unknown.length > 0) {
    const names = unknown.slice(0, 5).join(', ')
    console.error(`${outDir} has ${unknown.length} files that no finished run of pnpm fixtures wrote (${names}). Nothing was changed.`)
    console.error('Move them, or delete the folder, and run it again.')
    process.exit(1)
  }
  // One by one rather than the whole folder, so that a file added since the check above survives. The list goes last,
  // so that a run that stops halfway can be repeated.
  for (const path of present) if (path !== GENERATED) await rm(join(outDir, path), { force: true })
  await rm(join(outDir, GENERATED), { force: true })
  for (const path of folders.reverse()) {
    await rmdir(join(outDir, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOTEMPTY') throw error
    })
  }
}

/** Everything in `outDir`, with forward slashes, and each folder before the ones in it. */
async function list(): Promise<{ files: string[]; folders: string[] }> {
  const entries = await readdir(outDir, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const paths = (folders: boolean) =>
    entries
      .filter((entry) => entry.isDirectory() === folders)
      .map((entry) => relative(outDir, join(entry.parentPath, entry.name)).replaceAll(sep, '/'))
      .sort()
  return { files: paths(false), folders: paths(true) }
}
