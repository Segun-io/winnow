import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { hevcVideo, video } from '../../scripts/fixtures/media.ts'
import { isHevc } from './hevc'

const SLOW = { timeout: 60_000 }
const takenAt = new Date('2023-04-09T07:20:30Z')
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'winnow-hevc-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

async function check(content: Buffer): Promise<boolean> {
  const file = join(dir, 'video')
  writeFileSync(file, content)
  const handle = await open(file)
  try {
    return await isHevc(handle)
  } finally {
    await handle.close()
  }
}

test('tells HEVC from H.264', SLOW, async () => {
  expect(await check((await hevcVideo('hevc', takenAt)).bytes)).toBe(true)
  expect(await check((await video('h264', 'mov', takenAt)).bytes)).toBe(false)
  expect(await check((await video('h264', 'mp4', takenAt)).bytes)).toBe(false)
})

const box = (type: string, ...content: Buffer[]) => {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + content.reduce((sum, { length }) => sum + length, 0))
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, ...content])
}
const track = (format: string) =>
  box('trak', box('tkhd'), box('mdia', box('minf', box('stbl', box('stsd', Buffer.alloc(8), box(format))))))

test('finds the picture after the sound, and is not misled by damage', async () => {
  expect(await check(box('moov', track('mp4a'), track('hev1')))).toBe(true)
  expect(await check(box('moov', track('mp4a'), track('avc1')))).toBe(false)
  expect(await check(box('moov', box('trak'), track('hvc1')))).toBe(true)
  const whole = box('moov', track('mp4a'), track('hvc1'))
  for (let length = 0; length < whole.length; length++) expect(await check(whole.subarray(0, length))).toBe(false)
  expect(await check(Buffer.from('not made of boxes at all'))).toBe(false)
})
