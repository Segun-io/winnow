import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { FFMPEG_BUILDS, FFMPEG_VERSION } from '../../scripts/ffmpeg/install.ts'
import { HEVC_ENCODER, video } from '../../scripts/fixtures/media.ts'
import { findFfmpeg } from './ffmpeg'

let dir: string
let h264: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'winnow-ffmpeg-test-'))
  h264 = join(dir, 'h264.mp4')
  writeFileSync(h264, (await video('ffmpeg', 'mp4', new Date(0))).bytes)
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

async function ffmpeg(...args: string[]) {
  return promisify(execFile)(await findFfmpeg(), args, { timeout: 60_000 })
}

/** The codec of each stream, as ffmpeg reads the file. */
async function codecs(file: string): Promise<string[]> {
  const { stderr } = await ffmpeg('-hide_banner', '-i', file, '-f', 'null', '-')
  const input = stderr.split('Output #', 1)[0]!
  return [...input.matchAll(/Stream #\S+ (?:Video|Audio): (\w+)/g)].map(([, codec]) => codec!)
}

test('ffmpeg is the recorded release, and its license lets Winnow ship it', async () => {
  const { stdout, stderr } = await ffmpeg('-L')
  expect(stderr).toMatch(new RegExp(`^ffmpeg version n?${FFMPEG_VERSION.replaceAll('.', '\\.')}-`))
  // GPL on macOS, LGPL for the others.
  expect(stdout).toMatch(/GNU (Lesser )?General Public License/)
  expect(stdout + stderr).not.toMatch(/nonfree/i)
})

test('ffmpeg has nothing in it that breaks the copy protection of DVDs', async () => {
  const program = await findFfmpeg()
  const { stdout } = await ffmpeg('-hide_banner', '-buildconf')
  expect(stdout).toContain('--')
  expect(stdout).not.toMatch(/--enable-libdvd(read|nav)/)
  // It isn't an option of ffmpeg, but part of libdvdread. Its messages and settings are in the files if it is.
  const files = FFMPEG_BUILDS[`${process.platform}-${process.arch}`]!.files.map((file) => join(dirname(program), file))
  expect(files.filter((file) => /dvdcss/i.test(readFileSync(file, 'latin1')))).toEqual([])
})

test.each([
  { codec: 'h264', width: 48, height: 32 },
  { codec: 'hevc', width: 128, height: 96 },
])('ffmpeg makes a JPEG and an H.264 preview of an $codec video', async ({ codec, width, height }) => {
  let source = h264
  if (codec === 'hevc') {
    source = join(dir, 'hevc.mp4')
    // Bigger, because x265 corrupts its memory and often crashes on a second frame of 48x32. Winnow never encodes HEVC.
    await ffmpeg('-i', h264, '-vf', 'scale=128:96', ...HEVC_ENCODER, source)
  }
  expect(await codecs(source)).toEqual([codec])

  const jpeg = join(dir, `${codec}.jpg`)
  await ffmpeg('-i', source, '-frames:v', '1', '-update', '1', jpeg)
  expect(await sharp(jpeg).metadata()).toMatchObject({ format: 'jpeg', width, height })

  // The fixture has no sound, so give it some for the AAC encoder.
  const preview = join(dir, `${codec}-preview.mp4`)
  const silence = ['-f', 'lavfi', '-i', 'anullsrc']
  await ffmpeg('-i', source, ...silence, '-shortest', '-c:v', 'libopenh264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', preview)
  expect(await codecs(preview)).toEqual(['h264', 'aac'])
}, 60_000)
