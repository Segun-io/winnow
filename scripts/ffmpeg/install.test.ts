import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { FFMPEG_BUILDS, FFMPEG_VERSION, type FfmpegBuild, installFfmpeg } from './install.ts'

let root: string
let dir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'winnow-install-test-'))
  dir = join(root, 'ffmpeg')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const changed: FfmpegBuild = {
  url: 'data:application/zip,not-the-recorded-bytes',
  sha256: '0'.repeat(64),
  folder: '',
  files: ['ffmpeg'],
}

test('a download that does not match its checksum fails the install and is not extracted', async () => {
  const failure = installFfmpeg(changed, dir)
  await expect(failure).rejects.toThrow("doesn't match its recorded checksum")
  await expect(failure).rejects.toThrow(changed.url)
  expect(existsSync(dir)).toBe(false)
})

test('an installed build is kept, and one from another recorded checksum is not', async () => {
  mkdirSync(dir)
  writeFileSync(join(dir, 'ffmpeg'), 'installed')
  writeFileSync(`${dir}.sha256`, changed.sha256)
  expect(await installFfmpeg(changed, dir)).toBe(false)
  expect(readFileSync(join(dir, 'ffmpeg'), 'utf8')).toBe('installed')

  await expect(installFfmpeg({ ...changed, sha256: '1'.repeat(64) }, dir)).rejects.toThrow('checksum')
})

test('every platform has the same release', () => {
  expect(Object.keys(FFMPEG_BUILDS)).toEqual(['darwin-arm64', 'win32-x64', 'linux-x64'])
  for (const build of Object.values(FFMPEG_BUILDS)) expect(build!.url).toMatch(new RegExp(`[_-]n?${FFMPEG_VERSION}[-/]`))
})
