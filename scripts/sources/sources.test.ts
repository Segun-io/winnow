import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { FFMPEG_BUILDS } from '../ffmpeg/install.ts'
import { cratesIn } from './collect.ts'
import { shippedPackages } from './licenses.ts'
import { SOURCES } from './sources.ts'

// If one of these fails, something that Winnow ships has changed. Its source code has to be recorded in sources.ts, then
// `pnpm sources <name>` and `pnpm notices` write its licenses, and THIRD-PARTY-NOTICES.txt has to name the new version.

const root = join(import.meta.dirname, '../..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')
const notices = read('THIRD-PARTY-NOTICES.txt')
const versionOf = (name: string) => (JSON.parse(read(`node_modules/${name}/package.json`)) as { version: string }).version

test('the source code of both shipped builds of ffmpeg is recorded, and the notices name them', () => {
  const shipped = [FFMPEG_BUILDS['darwin-arm64']!.url, FFMPEG_BUILDS['win32-x64']!.url]
  expect([SOURCES['ffmpeg-macos-arm64']!.of, SOURCES['ffmpeg-windows-x64']!.of]).toEqual(shipped.map((url) => [url]))
  for (const url of shipped) expect(notices).toContain(url)
})

test('the source code of the libraries is of the installed versions, and the notices name them', () => {
  expect(SOURCES['libheif-js']!.of).toEqual([`libheif-js ${versionOf('libheif-js')}`])
  expect(SOURCES['electron-ffmpeg']!.of).toEqual([`electron ${versionOf('electron')}`])
  expect(notices).toContain(`libheif-js ${versionOf('libheif-js')}`)
  expect(notices).toContain(`Electron ${versionOf('electron')}`)
  expect(notices).toContain(`sharp ${versionOf('sharp')}`)
})

test('the source code of every library in libvips is recorded', () => {
  // The Windows package of sharp has libvips in it, for the others it is a package of its own.
  const [file] = globSync('node_modules/.pnpm/@img+sharp-*/node_modules/@img/sharp-{libvips-*,win32-x64}/versions.json', {
    cwd: root,
  })
  const versions = JSON.parse(read(file!)) as Record<string, string>
  expect(notices).toContain(`libvips ${versions.vips}`)
  const { archives, checkouts } = SOURCES.libvips!
  const files = [...archives, ...checkouts].map((source) => source.file)
  const missing = Object.entries(versions).filter(([name, version]) => {
    const project = name === 'uhdr' ? 'ultrahdr' : name
    return !files.some((file) => file.includes(project) && file.includes(`-${version}.`))
  })
  expect(missing).toEqual([])
})

test('the licenses of every npm package in the app are there', () => {
  const texts = read('licenses/npm-packages.txt')
  for (const { name, version } of shippedPackages(root)) {
    expect(texts).toContain(`${name}@${version} (`)
    expect(notices).toContain(name)
  }
})

test('a release has every set of sources', () => {
  const names = /^ {8}name: \[(.*)\]$/m.exec(read('.github/workflows/release.yml'))![1]!.split(', ')
  expect(names).toEqual(Object.keys(SOURCES))
  for (const name of names) expect(notices).toContain(`winnow-source-${name}.tar`)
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
