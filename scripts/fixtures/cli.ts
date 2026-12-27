// `pnpm fixtures [folder]`: replaces the sources a previous run wrote, and nothing else.
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { generateFixtures } from './generate.ts'

/** Lists what a run wrote, so that the next one knows what it may delete. */
const GENERATED = '.generated.json'
/** Files that Finder and Explorer add to folders they show. */
const SYSTEM_FILES = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/

const outDir = resolve(process.argv[2] ?? join(import.meta.dirname, '../../fixtures'))
await removePreviousRun()
const { sources, items } = await generateFixtures(outDir)
await writeFile(join(outDir, GENERATED), `${JSON.stringify(await listFiles(), null, 2)}\n`)
for (const { name, kind, mediaFiles } of sources) console.log(`${name} (${kind}): ${mediaFiles} media files`)
console.log(`${items.length} items in ${outDir}`)

async function removePreviousRun(): Promise<void> {
  const present = await listFiles()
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
  await rm(outDir, { recursive: true, force: true, maxRetries: 5 })
}

/** Everything in `outDir` that isn't a folder, with forward slashes. */
async function listFiles(): Promise<string[]> {
  const entries = await readdir(outDir, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(outDir, join(entry.parentPath, entry.name)).replaceAll(sep, '/'))
    .sort()
}
