import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { download } from '../install-build.ts'
import type { Archive, Checkout, Listing, SourceSet } from './sources.ts'

const run = promisify(execFile)
const LONG_OUTPUT = { maxBuffer: 1 << 28 }

/** Of downloads at the same time. */
const PARALLEL = 8

/**
 * Puts all of a set in `dir`, which is replaced. Throws if any part of it can't be had, or isn't the recorded one. Nothing
 * that was downloaded is run: it is only checked and packed.
 */
export async function collect(set: SourceSet, dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'README.txt'), set.readme)
  for (const file of ['sources.ts', 'btbn.ts']) await copyFile(join(import.meta.dirname, file), join(dir, file))
  const parts = [...set.archives, ...set.checkouts, ...(set.listings ?? [])]
  for (const { file } of parts) await mkdir(dirname(join(dir, file)), { recursive: true })

  await inParallel(set.archives, (archive) => fetchArchive(archive, join(dir, archive.file)))
  await inParallel(set.checkouts, (checkout) => pack(checkout, join(dir, checkout.file)))
  for (const listing of set.listings ?? []) await packListing(listing, join(dir, listing.file))
  if (set.btbn) {
    const known = [
      ...set.checkouts.flatMap(({ commit, tag }) => (tag ? [commit, tag] : [commit])),
      ...(set.listings ?? []).map(({ revision }) => revision),
    ]
    const missing = missingPins(await btbnScripts(join(dir, set.btbn.scripts)), known, set.btbn.skipped)
    if (missing.length > 0) throw new Error(`BtbN's scripts use these, but they aren't recorded:\n${missing.join('\n')}`)
  }
  const crates: string[] = []
  for (const { file, crates: hasCrates } of [...set.archives, ...set.checkouts]) {
    if (hasCrates) crates.push(...(await collectCrates(join(dir, file), join(dir, 'crates'))))
  }
  await checkFiles(dir, ['README.txt', 'sources.ts', 'btbn.ts', ...parts.map(({ file }) => file), ...crates])
}

/** Throws unless `dir` has exactly these files, and something is in each. */
export async function checkFiles(dir: string, expected: string[]): Promise<void> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const found = entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))
  const empty: string[] = []
  for (const file of found) if ((await stat(file)).size === 0) empty.push(relative(dir, file))
  const names = new Set(found.map((file) => relative(dir, file)))
  const wanted = new Set(expected)
  const problems = [
    ...[...wanted].filter((file) => !names.has(file)).map((file) => `missing: ${file}`),
    ...[...names].filter((file) => !wanted.has(file)).map((file) => `unexpected: ${file}`),
    ...empty.map((file) => `empty: ${file}`),
  ]
  if (problems.length > 0) throw new Error(`${dir} doesn't have the files that it should:\n${problems.sort().join('\n')}`)
}

async function fetchArchive({ file, url, sha256, contains }: Archive, target: string): Promise<void> {
  await writeFile(target, await download(file, url, sha256))
  if (contains) requireMembers(file, await membersOf(target), contains)
}

export function requireMembers(archive: string, members: string[], required: string[]): void {
  const all = new Set(members)
  const missing = required.filter((member) => !all.has(member))
  if (missing.length > 0) throw new Error(`Not in ${archive}: ${missing.join(', ')}`)
}

async function membersOf(archive: string): Promise<string[]> {
  return (await run('tar', ['-tf', archive], LONG_OUTPUT)).stdout.split('\n')
}

/** What is in the repository, exactly. Without this, its own attributes can leave files out of an archive or change them. */
const AS_COMMITTED = '* -export-ignore -export-subst -filter -ident -text -working-tree-encoding\n'

/** Packs a repository with those that belong in it. Git checks that what it gets is what the commit names. */
export async function pack(checkout: Checkout, file: string): Promise<void> {
  const { commit, only = [], nested = {}, unused = [] } = checkout
  await inTemporaryFolder(async (temporary) => {
    const root = file.replace(/^.*\/|\.tar\.gz$/g, '')
    const tar = join(temporary, 'all.tar')
    const repo = await fetchCommit(checkout.git, commit, join(temporary, 'repo'), only)
    await archive(repo, commit, `${root}/`, tar, only)

    const submodules = await submodulesOf(repo, commit)
    const used = new Set<string>()
    for (const [index, [path, { git, commit: wanted, pinnedIn }]] of Object.entries(nested).entries()) {
      if (pinnedIn) {
        const { stdout } = await run('git', ['-C', repo, 'show', `${commit}:${pinnedIn}`], LONG_OUTPUT)
        if (!stdout.includes(wanted)) throw new Error(`${pinnedIn} of ${checkout.file} doesn't name ${wanted} for ${path}`)
      } else if (submodules.get(path) !== wanted) {
        throw new Error(`${checkout.file} has ${submodules.get(path) ?? 'nothing'} at ${path}, not ${wanted}`)
      }
      used.add(path)
      const inner = await fetchCommit(git, wanted, join(temporary, `nested-${index}`))
      for (const [at, its] of await submodulesOf(inner, wanted)) submodules.set(`${path}/${at}`, its)
      const part = join(temporary, `nested-${index}.tar`)
      await archive(inner, wanted, `${root}/${path}/`, part)
      await run('tar', ['--concatenate', `--file=${tar}`, part])
    }
    const unknown = [...submodules.keys()].filter((path) => !used.has(path) && !unused.includes(path))
    if (unknown.length > 0) throw new Error(`Nothing is recorded for these submodules of ${checkout.file}: ${unknown.join(', ')}`)

    await run('gzip', ['--no-name', tar])
    await copyFile(`${tar}.gz`, file)
  })
}

async function fetchCommit(git: string, commit: string, repo: string, only: string[] = []): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Not a commit: ${commit}`)
  await run('git', ['init', '-q', repo])
  await writeFile(join(repo, '.git/info/attributes'), AS_COMMITTED)
  await run('git', ['-C', repo, 'remote', 'add', 'origin', git])
  const filter = only.length > 0 ? ['--filter=blob:none'] : []
  await run('git', ['-C', repo, 'fetch', '-q', '--depth=1', '--no-tags', ...filter, 'origin', commit], { timeout: 600_000 })
  if (only.length > 0) {
    // All files at once, which `git archive` would get one by one.
    const { stdout } = await run('git', ['-C', repo, 'ls-tree', '-r', '--format=%(objectname)', commit, '--', ...only], LONG_OUTPUT)
    const files = run('git', ['-C', repo, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', '--stdin', 'origin'])
    files.child.stdin!.end(stdout)
    await files
  }
  return repo
}

async function archive(repo: string, commit: string, prefix: string, tar: string, only: string[] = []): Promise<void> {
  await run('git', ['-C', repo, 'archive', '--format=tar', `--prefix=${prefix}`, `--output=${tar}`, commit, '--', ...only])
}

/** The commit of each, by its path. */
async function submodulesOf(repo: string, commit: string): Promise<Map<string, string>> {
  const { stdout } = await run('git', ['-C', repo, 'ls-tree', '-r', '-z', commit], LONG_OUTPUT)
  const entries = stdout.split('\0').flatMap((line) => {
    const [, sha, path] = /^160000 commit (\S+)\t(.*)$/s.exec(line) ?? []
    return sha && path ? [[path, sha] as const] : []
  })
  return new Map(entries)
}

/** Subversion shows the folders of a revision as pages with links. */
async function packListing({ file, url, sha256 }: Listing, target: string): Promise<void> {
  await inTemporaryFolder(async (temporary) => {
    const root = file.replace(/^.*\/|\.tar\.gz$/g, '')
    const files = new Map<string, Buffer>()
    let folders = ['']
    while (folders.length > 0) {
      const inside: string[] = []
      await inParallel(folders, async (folder) => {
        for (const name of linksIn((await get(url + folder)).toString())) {
          if (name.endsWith('/')) inside.push(folder + name)
          else files.set(folder + name, await get(url + folder + name))
        }
      })
      folders = inside
    }
    const actual = listingSum(files)
    if (actual !== sha256) {
      throw new Error(`The files at ${url} aren't the recorded ones.\n  Expected: ${sha256}\n  Got:      ${actual}`)
    }
    for (const [path, content] of files) {
      const to = join(temporary, root, decodeURIComponent(path))
      await mkdir(dirname(to), { recursive: true })
      await writeFile(to, content)
    }
    await run('tar', ['-czf', target, '-C', temporary, root])
  })
}

/** Names in a folder, as in its URL, with a slash after those of folders. None of them can lead out of it. */
export function linksIn(page: string): string[] {
  const links = [...page.matchAll(/<li><a href="([^"]*)">/g)].map(([, link]) => link!).filter((link) => link !== '../')
  for (const link of links) {
    const name = decodeURIComponent(link.replace(/\/$/, ''))
    if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new Error(`Not the name of a file: ${link}`)
  }
  return links
}

export function listingSum(files: Map<string, Buffer>): string {
  const sum = (content: Buffer | string) => createHash('sha256').update(content).digest('hex')
  const lines = [...files].map(([path, content]) => [decodeURIComponent(path), sum(content)] as const)
  return sum(
    lines
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, hash]) => `${hash}  ${path}\n`)
      .join(''),
  )
}

async function get(url: string): Promise<Buffer> {
  return retry(async () => {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
    return Buffer.from(await response.arrayBuffer())
  })
}

/** Their text by their path in scripts.d/. */
async function btbnScripts(archive: string): Promise<Map<string, string>> {
  const scripts = new Map<string, string>()
  for (const member of await membersOf(archive)) {
    const [, path] = /^[^/]+\/scripts\.d\/(.+\.sh)$/.exec(member) ?? []
    if (path) scripts.set(path, (await run('tar', ['-xOf', archive, member], LONG_OUTPUT)).stdout)
  }
  return scripts
}

/** What the scripts pin to a commit, tag or revision that isn't `known`. The scripts are only read. */
export function missingPins(scripts: Map<string, string>, known: string[], skipped: Record<string, string>): string[] {
  let pins = 0
  const missing = [...scripts].flatMap(([path, text]) => {
    const found = [...text.matchAll(/^\s*SCRIPT_(?:COMMIT|REV)\d*="([^"]*)"/gm)].map(([, pin]) => pin!)
    pins += found.length
    return path in skipped ? [] : found.filter((pin) => !known.includes(pin)).map((pin) => `${path}: ${pin}`)
  })
  if (pins === 0) throw new Error('Found nothing in the build scripts.')
  return missing
}

/** Gets the packages in the Cargo.lock of an archive, which has their checksums. Returns the files, relative to the set. */
async function collectCrates(archive: string, out: string): Promise<string[]> {
  // Of the project itself, not of a test in it.
  const [lock] = (await membersOf(archive))
    .filter((member) => /(^|\/)Cargo\.lock$/.test(member))
    .sort((a, b) => a.length - b.length)
  if (!lock) throw new Error(`There is no Cargo.lock in ${archive}`)
  const crates = cratesIn((await run('tar', ['-xOf', archive, lock], LONG_OUTPUT)).stdout)
  if (crates.length === 0) throw new Error(`There are no packages in the Cargo.lock of ${archive}`)
  await mkdir(out, { recursive: true })
  await inParallel(crates, async ({ name, version, sha256 }) => {
    const file = `${name}-${version}.crate`
    await writeFile(join(out, file), await download(file, `https://static.crates.io/crates/${name}/${file}`, sha256))
  })
  return crates.map(({ name, version }) => `crates/${name}-${version}.crate`)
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
