// Writes the license texts in licenses/ that the app ships, from what cli.ts collected and from node_modules.
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { licensesOfPackages, licensesOfSources, shippedPackages } from './licenses.ts'

const root = join(import.meta.dirname, '../..')
const out = join(root, 'licenses')
/** The licenses of Electron's come with it, in LICENSES.chromium.html. */
const SETS = ['ffmpeg-macos-arm64', 'ffmpeg-windows-x64', 'libvips', 'libheif-js']

await mkdir(out, { recursive: true })
await writeFile(join(out, 'npm-packages.txt'), licensesOfPackages(shippedPackages(root)))
await Promise.all(
  SETS.map(async (name) => {
    const dir = join(root, 'dist/source', `winnow-source-${name}`)
    if (!existsSync(dir)) return console.warn(`Kept licenses/${name}.txt. To make it anew, run pnpm sources ${name} first.`)
    await writeFile(join(out, `${name}.txt`), await licensesOfSources(dir))
  }),
)
