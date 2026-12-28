import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { importGuide } from '../src/main/import-guide'
import { FFMPEG_BUILDS, FFMPEG_VERSION } from './ffmpeg/install.ts'
import { IMMICH_GO_BUILDS, IMMICH_GO_VERSION } from './immich-go/install.ts'
import { type Build, installBuild } from './install-build.ts'

let root: string
let dir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'winnow-install-test-'))
  dir = join(root, 'ffmpeg')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const changed: Build = {
  url: 'data:application/zip,not-the-recorded-bytes',
  sha256: '0'.repeat(64),
  folder: '',
  files: ['ffmpeg'],
}

test('a download that does not match its checksum fails the install and is not extracted', async () => {
  const failure = installBuild('ffmpeg', changed, dir)
  await expect(failure).rejects.toThrow("doesn't match its recorded checksum")
  await expect(failure).rejects.toThrow(changed.url)
  expect(existsSync(dir)).toBe(false)
})

test('an installed build is kept, and one from another recorded checksum is not', async () => {
  mkdirSync(dir)
  writeFileSync(join(dir, 'ffmpeg'), 'installed')
  writeFileSync(`${dir}.sha256`, changed.sha256)
  expect(await installBuild('ffmpeg', changed, dir)).toBe(false)
  expect(readFileSync(join(dir, 'ffmpeg'), 'utf8')).toBe('installed')

  await expect(installBuild('ffmpeg', { ...changed, sha256: '1'.repeat(64) }, dir)).rejects.toThrow('checksum')
})

test('every platform has the same release of ffmpeg', () => {
  expect(Object.keys(FFMPEG_BUILDS)).toEqual(['darwin-arm64', 'win32-x64', 'linux-x64'])
  for (const build of Object.values(FFMPEG_BUILDS)) expect(build!.url).toMatch(new RegExp(`[_-]n?${FFMPEG_VERSION}[-/]`))
})

test('every platform has the same release of immich-go, the one that IMPORT.md names', () => {
  expect(Object.keys(IMMICH_GO_BUILDS)).toEqual(Object.keys(FFMPEG_BUILDS))
  for (const build of Object.values(IMMICH_GO_BUILDS)) expect(build!.url).toContain(`/download/v${IMMICH_GO_VERSION}/`)
  expect(importGuide({ folders: [], items: 0, problems: [], manifest: '' }, '/')).toContain(`Use v${IMMICH_GO_VERSION}:`)
})
