// Spike #6: makes the synthetic test videos with ffmpeg (no user media).
// Usage: node make-videos.mjs --out <genDir> [--ffmpeg <binary with libx265 and libx264>]
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import ffmpegHomebridge from 'ffmpeg-for-homebridge'
import { parseArgs, run } from './common.mjs'

const args = parseArgs(process.argv)
if (!args.out) throw new Error('usage: node make-videos.mjs --out <genDir> [--ffmpeg <path>]')
const ffmpeg = args.ffmpeg ?? ffmpegHomebridge
await mkdir(args.out, { recursive: true })

const SECONDS = '30'
const source = (size) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30,noise=alls=12:allf=t+u`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000']
const audio = ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']

// Like iPhone clips: HEVC tagged hvc1 in a QuickTime container, AAC audio, moov atom at the end (no faststart).
const VIDEOS = [
  ['hevc8-1080p30.mov', [...source('1920x1080'), '-t', SECONDS, '-c:v', 'libx265', '-preset', 'fast', '-b:v', '8M', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', ...audio]],
  [
    'hevc10-hlg-1080p30.mov',
    [
      ...source('1920x1080'),
      '-t', SECONDS, '-c:v', 'libx265', '-preset', 'fast', '-b:v', '8M', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc',
      '-x265-params', 'colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc',
      ...audio,
    ],
  ],
  ['hevc8-2160p30.mov', [...source('3840x2160'), '-t', SECONDS, '-c:v', 'libx265', '-preset', 'ultrafast', '-b:v', '24M', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', ...audio]],
  ['h264-1080p30.mp4', [...source('1920x1080'), '-t', SECONDS, '-c:v', 'libx264', '-preset', 'fast', '-b:v', '8M', '-pix_fmt', 'yuv420p', ...audio]],
]

for (const [name, options] of VIDEOS) {
  const target = join(args.out, name)
  try {
    await stat(target)
    console.log(`${name}: exists`)
    continue
  } catch {}
  const start = performance.now()
  const result = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...options, target], { timeoutMs: 900_000 })
  if (result.code !== 0) throw new Error(`${name}: ${result.stderr.slice(-400)}`)
  console.log(`${name}: ${((await stat(target)).size / 1e6).toFixed(1)} MB in ${((performance.now() - start) / 1000).toFixed(1)} s`)
}
