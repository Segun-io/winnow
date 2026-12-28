import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

/** A program that is downloaded, and never committed. */
export interface Build {
  url: string
  sha256: string
  /** Where the files are in the archive. Empty for its top level. */
  folder: string
  files: string[]
}

/** Written last, so an interrupted install is done again. */
const stampOf = (dir: string) => `${dir}.sha256`

/** Whether exactly this build is in `dir`. */
export function isInstalled(build: Build, dir: string): boolean {
  const stamp = stampOf(dir)
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== build.sha256) return false
  return build.files.every((file) => existsSync(join(dir, file)))
}

/**
 * Puts the files of a build of the program `name` in `dir`. Returns false if they were already there. Nothing of a download
 * that isn't the recorded one is unpacked.
 */
export async function installBuild(name: string, build: Build, dir: string): Promise<boolean> {
  if (isInstalled(build, dir)) return false
  const archive = await download(name, build.url, build.sha256)

  const temporary = await mkdtemp(join(tmpdir(), 'winnow-install-'))
  try {
    const file = join(temporary, 'archive')
    await writeFile(file, archive)
    await rm(stampOf(dir), { force: true })
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    await mkdir(dir, { recursive: true })
    await extract(file, build, dir)
    await writeFile(stampOf(dir), build.sha256)
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 })
  }
  return true
}

/** Throws if what is there now isn't what was recorded. */
export async function download(name: string, url: string, sha256: string): Promise<Buffer> {
  let content: Buffer
  try {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    content = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    throw new Error(`Could not download ${name} from ${url}`, { cause: error })
  }
  const actual = createHash('sha256').update(content).digest('hex')
  if (actual !== sha256) {
    throw new Error(
      `The ${name} download doesn't match its recorded checksum, so it was not used.\n` +
        `  URL:      ${url}\n  Expected: ${sha256}\n  Got:      ${actual}`,
    )
  }
  return content
}

async function extract(archive: string, { folder, files }: Build, dir: string): Promise<void> {
  // The tar of macOS and Windows opens zips too. Git for Windows can put one first in the PATH that doesn't.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar'
  const depth = folder ? folder.split('/').length : 0
  const members = files.map((file) => (folder ? `${folder}/${file}` : file))
  await promisify(execFile)(tar, ['-xf', archive, '-C', dir, `--strip-components=${depth}`, ...members])
  for (const file of files) await chmod(join(dir, file), 0o755)
}
