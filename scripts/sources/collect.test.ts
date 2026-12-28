import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { checkFiles, cratesIn, linksIn, listingSum, missingPins, pack, requireMembers } from './collect.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'winnow-collect-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

// Collecting needs GNU tar.
describe.runIf(process.platform === 'linux')('packing a repository', () => {
  const git = (repo: string, ...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim()

  /** `submodules` are commits by their path. */
  function repository(name: string, files: Record<string, string>, submodules: Record<string, string> = {}) {
    const repo = join(dir, name)
    mkdirSync(repo)
    git(repo, 'init', '-q')
    git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    write(repo, files)
    git(repo, 'add', '-A')
    for (const [path, commit] of Object.entries(submodules)) git(repo, 'update-index', '--add', '--cacheinfo', `160000,${commit},${path}`)
    git(repo, 'commit', '-q', '-m', 'Test')
    return { git: repo, commit: git(repo, 'rev-parse', 'HEAD') }
  }
  const read = (archive: string, member: string) => execFileSync('tar', ['-xOf', archive, member], { encoding: 'utf8' })
  const file = () => join(dir, 'main-1.tar.gz')

  test('has every file as it was committed, also those that the repository leaves out of archives', async () => {
    const files = { '.gitattributes': 'secret.c export-ignore\nversion export-subst\n', 'secret.c': 'int a;\n', version: '$Format:%H$\n' }
    await pack({ file: 'main-1.tar.gz', ...repository('main', files) }, file())
    expect(read(file(), 'main-1/secret.c')).toBe('int a;\n')
    expect(read(file(), 'main-1/version')).toBe('$Format:%H$\n')
  })

  test('puts nested repositories in their places', async () => {
    const inner = repository('inner', { 'inner.c': 'int inner;\n' })
    const pinned = repository('pinned', { 'pinned.c': 'int pinned;\n' })
    const main = repository('main', { 'main.c': 'int main;\n', DEPS: pinned.commit }, { 'lib/inner': inner.commit })
    const nested = { 'lib/inner': inner, 'lib/pinned': { ...pinned, pinnedIn: 'DEPS' } }
    await pack({ file: 'main-1.tar.gz', ...main, nested }, file())
    expect(read(file(), 'main-1/main.c')).toBe('int main;\n')
    expect(read(file(), 'main-1/lib/inner/inner.c')).toBe('int inner;\n')
    expect(read(file(), 'main-1/lib/pinned/pinned.c')).toBe('int pinned;\n')
  })

  test('fails if a dependency is missing, not recorded or another one', async () => {
    const inner = repository('inner', { 'inner.c': '' })
    const other = repository('other', { 'other.c': '' })
    const main = { file: 'main-1.tar.gz', ...repository('main', { DEPS: 'nothing' }, { 'lib/inner': inner.commit }) }
    await expect(pack(main, file())).rejects.toThrow('Nothing is recorded for these submodules of main-1.tar.gz: lib/inner')
    await expect(pack({ ...main, nested: { 'lib/inner': other } }, file())).rejects.toThrow(`has ${inner.commit} at lib/inner`)
    const nested = { 'lib/inner': inner, 'lib/other': { ...other, pinnedIn: 'DEPS' } }
    await expect(pack({ ...main, nested }, file())).rejects.toThrow("DEPS of main-1.tar.gz doesn't name")
    await expect(pack({ ...main, nested: { 'lib/inner': { ...inner, git: join(dir, 'gone') } } }, file())).rejects.toThrow('gone')
    await expect(checkFiles(dir, ['main-1.tar.gz'])).rejects.toThrow('missing: main-1.tar.gz')
  })

  test('takes a commit only by its hash, because a tag or branch can move', async () => {
    const main = repository('main', { 'main.c': '' })
    git(main.git, 'tag', 'v1')
    await expect(pack({ file: 'main-1.tar.gz', git: main.git, commit: 'v1' }, file())).rejects.toThrow('Not a commit: v1')
  })
})

test('a folder has to have exactly the expected files, with something in them', async () => {
  write(dir, { 'a.tar': 'a', 'crates/b.crate': 'b' })
  await checkFiles(dir, ['a.tar', join('crates', 'b.crate')])
  await expect(checkFiles(dir, ['a.tar'])).rejects.toThrow(`unexpected: ${join('crates', 'b.crate')}`)
  await expect(checkFiles(dir, ['a.tar', join('crates', 'b.crate'), 'c.tar'])).rejects.toThrow('missing: c.tar')
  write(dir, { 'a.tar': '' })
  await expect(checkFiles(dir, ['a.tar', join('crates', 'b.crate')])).rejects.toThrow('empty: a.tar')
})

test('an archive of somebody else has to have the files that it is there for', () => {
  requireMembers('a.tar', ['a/', 'a/node.cc'], ['a/node.cc'])
  expect(() => requireMembers('a.tar', ['a/'], ['a/node.cc'])).toThrow('Not in a.tar: a/node.cc')
})

test('everything that the build scripts pin has to be recorded or skipped', () => {
  const scripts = new Map([
    ['10-a.sh', 'SCRIPT_REPO="https://example.com/a"\nSCRIPT_COMMIT="aaa"\nSCRIPT_COMMIT2="v2"\n'],
    ['20-b.sh', 'SCRIPT_REV="7153"\n'],
    ['30-c.sh', 'SCRIPT_COMMIT="ccc"\n'],
  ])
  expect(missingPins(scripts, ['aaa', 'v2', '7153'], { '30-c.sh': 'only on Linux' })).toEqual([])
  expect(missingPins(scripts, ['aaa'], {})).toEqual(['10-a.sh: v2', '20-b.sh: 7153', '30-c.sh: ccc'])
  expect(() => missingPins(new Map(), [], {})).toThrow('Found nothing')
})

test('the names in a folder of a Subversion server lead nowhere else', () => {
  const page = (...links: string[]) => links.map((link) => `<li><a href="${link}">name</a></li>`).join('\n')
  expect(linksIn(page('../', 'a.c', 'lib/', 'a%20b.c'))).toEqual(['a.c', 'lib/', 'a%20b.c'])
  for (const link of ['..', '%2e%2e/', '/etc/passwd', 'https://example.com/a', '%2Fetc', 'a%5Cb']) {
    expect(() => linksIn(page(link))).toThrow('Not the name of a file')
  }
})

test('the checksum of a folder changes with any name or content in it', () => {
  const sum = (files: Record<string, string>) => listingSum(new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)])))
  expect(sum({ a: '1', b: '2' })).toBe(sum({ b: '2', a: '1' }))
  expect(new Set([sum({ a: '1' }), sum({ a: '2' }), sum({ b: '1' }), sum({ a: '1', b: '1' })]).size).toBe(4)
})

test('Rust packages are read from a Cargo.lock with their checksums', () => {
  const lock = `version = 4

[[package]]
name = "rav1e"
version = "0.8.1"
dependencies = ["aho-corasick"]

[[package]]
name = "aho-corasick"
version = "1.1.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8e60d3430d3a69478ad0993f19238d2df97c507009a52b3c10addcd7f6bcb916"
`
  const sha256 = '8e60d3430d3a69478ad0993f19238d2df97c507009a52b3c10addcd7f6bcb916'
  expect(cratesIn(lock)).toEqual([{ name: 'aho-corasick', version: '1.1.3', sha256 }])
  expect(() => cratesIn(lock.replace('registry+', 'git+'))).toThrow("isn't from crates.io")
})
