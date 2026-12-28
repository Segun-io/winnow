import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { FFMPEG_BUILDS } from '../ffmpeg/install.ts'
import { shippedPackages } from './licenses.ts'
import { creditedAsLgpl, releaseFiles, SOURCES } from './sources.ts'

// If one of these fails, something that Winnow ships has changed. Its source code has to be recorded in sources.ts, then
// `pnpm sources <name>` and `pnpm notices` write its licenses, and THIRD-PARTY-NOTICES.txt has to name the new version.

const root = join(import.meta.dirname, '../..')
// Git can check them out with other line ends on Windows.
const read = (file: string) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n')
const notices = read('THIRD-PARTY-NOTICES.txt')
const versionOf = (name: string) => (JSON.parse(read(`node_modules/${name}/package.json`)) as { version: string }).version

test('the source code of both shipped builds of ffmpeg is recorded, and the notices name them', () => {
  const shipped = [FFMPEG_BUILDS['darwin-arm64']!.url, FFMPEG_BUILDS['win32-x64']!.url]
  expect([SOURCES['ffmpeg-macos-arm64']!.of, SOURCES['ffmpeg-windows-x64']!.of]).toEqual(shipped.map((url) => [url]))
  for (const url of shipped) expect(notices).toContain(url)
})

test('the source code of the libraries is of the installed versions, and the notices name them', () => {
  expect(SOURCES['libheif-js']!.of).toEqual([`libheif-js ${versionOf('libheif-js')}`])
  expect(SOURCES.electron!.of).toEqual([`electron ${versionOf('electron')}`])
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
  for (const name of names) {
    expect(notices).toContain(`winnow-source-${name}.tar`)
    expect(releaseFiles('1.2.3')).toContain(`winnow-source-${name}.tar`)
  }
})

test('what a release has to have goes by the names and targets that are built', () => {
  const builder = read('electron-builder.yml')
  expect(builder).toContain('artifactName: ${productName}-${version}-${arch}.${ext}')
  expect(releaseFiles('1.2.3')).toEqual(expect.arrayContaining(['Winnow-1.2.3-arm64.dmg', 'Winnow-1.2.3-x64.msi']))
  const release = read('.github/workflows/release.yml')
  expect(release).toContain('target: --mac dmg --arm64')
  // Not NSIS, whose installers have plug-ins under the LGPL.
  expect(release).toContain('target: --win msi --x64')
  expect(builder + release).not.toMatch(/target:.*nsis/)
})

test('every source is pinned by its content', () => {
  for (const { archives, checkouts, listings = [] } of Object.values(SOURCES)) {
    for (const { sha256 } of [...archives, ...listings]) expect(sha256).toMatch(/^[0-9a-f]{64}$/)
    const repositories = checkouts.flatMap((checkout) => [checkout, ...Object.values(checkout.nested ?? {})])
    for (const { commit } of repositories) expect(commit).toMatch(/^[0-9a-f]{40}$/)
    const files = [...archives, ...checkouts, ...listings].map(({ file }) => file)
    expect(new Set(files).size).toBe(files.length)
  }
})

test('the notices name who has the copyright of each library under the GPL or LGPL', () => {
  const holders = {
    FFmpeg: 'Copyright (c) 2000-2026 the FFmpeg developers',
    x264: 'Copyright (C) 2003-2025 x264 project',
    x265: 'Copyright (C) 2013-2020 MulticoreWare, Inc',
    libheif: 'Copyright (c) 2017-2025 Dirk Farin',
    libde265: 'Copyright (c) 2013-2014 struktur AG, Dirk Farin',
    libvips: 'Copyright (C) 1991-2005 The National Gallery',
    glib: 'Copyright (C) 1995-1997 Peter Mattis, Spencer Kimball and Josh MacDonald',
    pango: 'Copyright (C) 1999, 2004 Red Hat, Inc.',
    cairo: 'Copyright © 2005 Red Hat, Inc.',
    librsvg: 'Copyright (C) 2002-2004 Dom Lachowicz',
    libexif: 'Copyright (c) 2001 Lutz Mueller',
    fribidi: 'Copyright (C) 2001,2002 Behdad Esfahbod',
    'proxy-libintl': 'Copyright (C) 2008 Tor Lillqvist',
    libusb: 'Copyright (C) 2007-2009 Daniel Drake',
    Blink: 'Copyright (C) 1999 Lars Knoll',
  }
  const all = read('licenses/copyrights.txt')
  for (const [library, holder] of Object.entries(holders)) {
    expect(notices).toContain(library)
    expect(notices).toContain(holder)
    const [, section] = all.split(`\n\n\n${library}\n\n`)
    // That line of ffmpeg's isn't in its source files.
    if (library !== 'FFmpeg') expect(section?.split('\n\n')[0]).toContain(holder)
  }
  // The words that the licenses of FreeType and libjpeg ask for.
  expect(notices).toContain('The FreeType Project\n(https://freetype.org). All rights reserved.')
  expect(notices).toContain('based in part on the work of the\nFreeType Team, and in part on the work of the Independent JPEG Group')
})

test('parts of Electron under the LGPL are found in its credits', () => {
  const part = (title: string, license: string) =>
    `<div class="product">\n<span class="title">${title}</span>\n<div class="license">\n<pre>${license}</pre>\n</div>`
  const mpl = '1.12. "Secondary License"\n means either the GNU General Public License, the GNU Lesser\n General Public License, or any later versions of those\n licenses.'
  const credits = [part('a', 'MIT'), part('b', 'GNU LIBRARY GENERAL PUBLIC\nLICENSE'), part('c', mpl), part('d', `${mpl} GNU Lesser General Public License`)]
  expect(creditedAsLgpl(credits.join('\n'))).toEqual(['b', 'd'])
  expect(() => creditedAsLgpl('<html></html>')).toThrow('Found nothing')
})

