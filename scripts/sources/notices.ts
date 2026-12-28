// Writes the license texts in licenses/ that the app ships, from what cli.ts collected and from node_modules.
import { existsSync, globSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { copyrightsOf, licensesOfPackages, licensesOfSources, shippedPackages } from './licenses.ts'
import { SOURCES } from './sources.ts'

const root = join(import.meta.dirname, '../..')
const out = join(root, 'licenses')
/** The licenses of Electron's come with it, in LICENSES.chromium.html. */
const SETS = Object.keys(SOURCES).filter((name) => name !== 'electron')

/**
 * The GPL and the LGPL are only the terms. Who has the copyright is in the source files of these libraries, by the name
 * that the notices have: where to look is the set, the start of the name of the archive, and a folder in it.
 */
const COPYRIGHTS: Record<string, [set: string, archive: string, folder: string, mentions?: RegExp][]> = {
  FFmpeg: [
    ['ffmpeg-macos-arm64', 'ffmpeg-9', 'lib'],
    ['ffmpeg-windows-x64', 'FFmpeg-b', 'lib'],
    ['electron', 'chromium-ffmpeg', 'lib'],
  ],
  libheif: [
    ['libheif-js', 'libheif-1', 'libheif/'],
    ['libvips', 'libheif', 'libheif/'],
  ],
  libde265: [['libheif-js', 'libde265', 'libde265/']],
  libvips: [['libvips', 'vips', 'libvips/']],
  glib: [
    ['libvips', 'glib-2', ''],
    ['ffmpeg-windows-x64', 'libraries/glib', ''],
  ],
  pango: [
    ['libvips', 'pango', 'pango/'],
    ['ffmpeg-windows-x64', 'libraries/pango', 'pango/'],
  ],
  cairo: [
    ['libvips', 'cairo', 'src/'],
    ['ffmpeg-windows-x64', 'libraries/cairo', 'src/'],
  ],
  librsvg: [
    ['libvips', 'librsvg', ''],
    ['ffmpeg-windows-x64', 'libraries/librsvg', ''],
  ],
  libexif: [['libvips', 'libexif', 'libexif/']],
  fribidi: [
    ['libvips', 'fribidi', 'lib/'],
    ['ffmpeg-macos-arm64', 'fribidi', 'lib/'],
    ['ffmpeg-windows-x64', 'libraries/fribidi', 'lib/'],
  ],
  'proxy-libintl': [['libvips', 'proxy-libintl', '']],
  x264: [['ffmpeg-macos-arm64', 'x264', '']],
  x265: [['ffmpeg-macos-arm64', 'x265', 'source/']],
  zvbi: [['ffmpeg-macos-arm64', 'zvbi', 'src/']],
  LAME: [
    ['ffmpeg-macos-arm64', 'lame', 'libmp3lame/'],
    ['ffmpeg-windows-x64', 'libraries/libmp3lame', 'libmp3lame/'],
  ],
  libbluray: [
    ['ffmpeg-macos-arm64', 'libbluray', 'src/'],
    ['ffmpeg-windows-x64', 'libraries/libbluray', 'src/'],
  ],
  libudfread: [['ffmpeg-windows-x64', 'libraries/libudfread', 'src/']],
  libiconv: [['ffmpeg-windows-x64', 'libraries/libiconv', 'lib/']],
  gmp: [['ffmpeg-windows-x64', 'libraries/gmp', '']],
  TwoLAME: [['ffmpeg-windows-x64', 'libraries/twolame', 'libtwolame/']],
  soxr: [['ffmpeg-windows-x64', 'libraries/soxr', 'src/']],
  libssh: [['ffmpeg-windows-x64', 'libraries/libssh', '']],
  libplacebo: [['ffmpeg-windows-x64', 'libraries/libplacebo', 'src/']],
  'openal-soft': [['ffmpeg-windows-x64', 'libraries/openal', '']],
  'game-music-emu': [['ffmpeg-windows-x64', 'libraries/gme', 'gme/']],
  aribb24: [['ffmpeg-windows-x64', 'libraries/libaribb24', 'src/']],
  chromaprint: [['ffmpeg-windows-x64', 'libraries/chromaprint', 'src/']],
  Blink: [['electron', 'chromium-156', 'third_party/blink/renderer/', /(Library|Lesser) General Public/]],
  libusb: [['electron', 'chromium-156', 'third_party/libusb/src/libusb/']],
}

const collected = (name: string) => join(root, 'dist/source', `winnow-source-${name}`)

async function copyrights(): Promise<string> {
  const parts = await Promise.all(
    Object.entries(COPYRIGHTS).map(async ([title, places]) => {
      const notices = await Promise.all(
        places.map(([set, archive, folder, mentions]) => {
          const [file, ...others] = globSync(`${collected(set)}/${archive}*`)
          if (!file || others.length > 0) throw new Error(`Expected one ${archive}* in the sources of ${set}`)
          return copyrightsOf(file, folder, mentions)
        }),
      )
      return `${title}\n\n${[...new Set(notices.flat())].sort().join('\n')}\n`
    }),
  )
  return `Copyright notices from the source files of the GPL and LGPL parts of Winnow.\n\n\n${parts.join('\n\n')}`
}

await mkdir(out, { recursive: true })
await writeFile(join(out, 'npm-packages.txt'), licensesOfPackages(shippedPackages(root)))
const missing = Object.keys(SOURCES).filter((name) => !existsSync(collected(name)))
await Promise.all(
  SETS.filter((name) => !missing.includes(name)).map(async (name) =>
    writeFile(join(out, `${name}.txt`), await licensesOfSources(collected(name))),
  ),
)
if (missing.length === 0) await writeFile(join(out, 'copyrights.txt'), await copyrights())
else console.warn(`Only made anew what doesn't need the sources of ${missing.join(', ')}. For the rest, run pnpm sources for these.`)
