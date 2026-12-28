import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { download } from '../install-build.ts'
import type { Checkout, SourceSet } from './sources.ts'

const run = promisify(execFile)

/** Of downloads at the same time. */
const PARALLEL = 8

/** Only has the tools to download with. What it downloads is pinned by the scripts. */
const BTBN_IMAGE = 'ghcr.io/ffmpeg-builds/ffmpeg-builds/base:latest'

/** Puts all of a set in `dir`, which is replaced. Throws if any part of it can't be had, or isn't the recorded one. */
export async function collect(set: SourceSet, dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'README.txt'), set.readme)
  await copyFile(join(import.meta.dirname, 'sources.ts'), join(dir, 'sources.ts'))
  await inParallel(set.archives, async ({ file, url, sha256 }) =>
    writeFile(join(dir, file), await download(file, url, sha256)),
  )
  for (const checkout of set.checkouts) await pack(checkout, join(dir, checkout.file))
  if (set.btbn) {
    const libraries = join(dir, 'libraries')
    await mkdir(libraries)
    await collectBtbn(join(dir, set.btbn.scripts), set.btbn.build, libraries)
    for (const stage of set.btbn.rustStages) await collectCrates(join(libraries, `${stage}.tar.xz`), join(dir, 'crates'))
  }
  for (const { file, crates } of set.archives) if (crates) await collectCrates(join(dir, file), join(dir, 'crates'))
}

/** Git checks that what it gets is what the commit names. */
async function pack({ git, commit }: Checkout, file: string): Promise<void> {
  await inTemporaryFolder(async (repo) => {
    await run('git', ['init', '-q', repo])
    await retry(() => run('git', ['-C', repo, 'fetch', '-q', '--depth=1', git, commit]))
    await run('git', ['-C', repo, 'archive', '--format=tar.gz', `--prefix=${commit}/`, `--output=${file}`, commit])
  })
}

async function collectBtbn(scripts: string, build: string[], out: string): Promise<void> {
  await inTemporaryFolder(async (checkout) => {
    await run('tar', ['-xf', scripts, '-C', checkout, '--strip-components=1'])
    const stage = join(import.meta.dirname, 'btbn-stage.sh')
    const child = spawn(
      'docker',
      [
        ...['run', '--rm', '--user', `${process.getuid!()}:${process.getgid!()}`, '--env', `BUILD=${build.join(' ')}`],
        ...['--volume', `${checkout}:/src:ro`, '--volume', `${stage}:/stage.sh:ro`, '--volume', `${out}:/out`, BTBN_IMAGE],
        ...['bash', '-c', `cd /src && ls scripts.d/*.sh scripts.d/*/*.sh | xargs -P ${PARALLEL} -n 1 bash /stage.sh`],
      ],
      { stdio: 'inherit' },
    )
    const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve))
    if (code !== 0) throw new Error('Could not collect the source code of the libraries in the Windows build of ffmpeg.')
  })
}

/** The packages in the Cargo.lock of an archive, which has their checksums. */
async function collectCrates(archive: string, out: string): Promise<void> {
  const { stdout: members } = await run('tar', ['-tf', archive], { maxBuffer: 1 << 28 })
  // Of the project itself, not of a test in it.
  const [lock] = members
    .split('\n')
    .filter((member) => /(^|\/)Cargo\.lock$/.test(member))
    .sort((a, b) => a.length - b.length)
  if (!lock) throw new Error(`There is no Cargo.lock in ${archive}`)
  const { stdout } = await run('tar', ['-xOf', archive, lock], { maxBuffer: 1 << 28 })
  await mkdir(out, { recursive: true })
  await inParallel(cratesIn(stdout), async ({ name, version, sha256 }) => {
    const file = `${name}-${version}.crate`
    await writeFile(join(out, file), await download(file, `https://static.crates.io/crates/${name}/${file}`, sha256))
  })
}

/** Packages of the project itself have no `source`. */
export function cratesIn(lock: string): { name: string; version: string; sha256: string }[] {
  return lock.split('[[package]]').flatMap((entry) => {
    const value = (key: string) => new RegExp(`^${key} = "(.*)"$`, 'm').exec(entry)?.[1]
    const [name, version, source, sha256] = ['name', 'version', 'source', 'checksum'].map(value)
    if (!name || !version || !source) return []
    if (!source.startsWith('registry+') || !sha256) throw new Error(`The Rust package ${name} isn't from crates.io.`)
    return [{ name, version, sha256 }]
  })
}

async function inTemporaryFolder(use: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'winnow-source-'))
  try {
    await use(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function inParallel<T>(items: T[], act: (item: T) => Promise<void>): Promise<void> {
  const left = [...items]
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let item = left.shift(); item !== undefined; item = left.shift()) {
        const current = item
        await retry(() => act(current))
      }
    }),
  )
}

async function retry<T>(act: () => Promise<T>, attempts = 4): Promise<T> {
  try {
    return await act()
  } catch (error) {
    if (attempts === 1) throw error
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    return retry(act, attempts - 1)
  }
}
