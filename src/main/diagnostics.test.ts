import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { runDiagnostics } from './diagnostics'

const testImagePath = join(import.meta.dirname, '../../resources/diagnostics.jpg')
let userDataDir: string

beforeEach(() => {
  userDataDir = mkdtempSync(join(tmpdir(), 'winnow-unit-'))
})

afterEach(() => {
  vi.doUnmock('ffmpeg-static')
  rmSync(userDataDir, { recursive: true, force: true })
})

test('reports the version of each piece and leaves nothing behind', async () => {
  const version = expect.stringMatching(/\d+\.\d+/) as string
  expect(await runDiagnostics({ userDataDir, testImagePath })).toEqual([
    { name: 'SQLite', ok: true, detail: version },
    { name: 'sharp', ok: true, detail: version },
    { name: 'ffmpeg', ok: true, detail: version },
  ])
  expect(readdirSync(userDataDir)).toEqual([])
})

test('reports a database that cannot be opened, and still runs the other checks', async () => {
  const results = await runDiagnostics({ userDataDir: join(userDataDir, 'missing'), testImagePath })
  expect(results.map(({ name, ok }) => [name, ok])).toEqual([
    ['SQLite', false],
    ['sharp', true],
    ['ffmpeg', true],
  ])
  expect(results[0]).toHaveProperty('error', expect.stringContaining('directory does not exist'))
})

test('reports an image that cannot be decoded', async () => {
  const notAnImage = join(userDataDir, 'broken.jpg')
  writeFileSync(notAnImage, 'not an image')
  const results = await runDiagnostics({ userDataDir, testImagePath: notAnImage })
  expect(results[1]).toEqual({
    name: 'sharp',
    ok: false,
    error: expect.stringContaining('unsupported image format') as string,
  })
})

test('reports an ffmpeg binary that cannot be run', async () => {
  vi.doMock('ffmpeg-static', () => ({ default: join(userDataDir, 'no-ffmpeg') }))
  const results = await runDiagnostics({ userDataDir, testImagePath })
  expect(results[2]).toEqual({ name: 'ffmpeg', ok: false, error: expect.stringContaining('ENOENT') as string })
})
