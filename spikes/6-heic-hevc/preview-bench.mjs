// Spike #6: the fallback if HEVC does not play. Times an on-demand low-resolution H.264 preview made with ffmpeg
// (time to the first playable fragment, and for the whole clip), and a single-frame grab for video thumbnails.
// Usage: node preview-bench.mjs --data <dataDir> --gen <genDir> --out <outDir> [--ffmpeg-new <ffmpeg 9.x binary>] [--runs 3]
// Throwaway code: never merged.
import { spawn } from 'node:child_process'
import { mkdir, readdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { parseArgs, median, round, run, machineInfo, waitForIdle } from './common.mjs'

const args = parseArgs(process.argv)
if (!args.data || !args.gen || !args.out) throw new Error('usage: node preview-bench.mjs --data <dataDir> --gen <genDir> --out <outDir> [--ffmpeg-new <path>]')
const RUNS = Number(args.runs ?? 3)
const tmpDir = join(args.out, 'tmp-preview')
await mkdir(tmpDir, { recursive: true })

const BINARIES = { 'ffmpeg-static': ffmpegStatic, 'ffmpeg-new': args['ffmpeg-new'] }

async function version(binary) {
  const { stdout } = await run(binary, ['-hide_banner', '-version'])
  return stdout.split('\n')[0].replace(/ Copyright.*/, '')
}

async function encoders(binary) {
  const { stdout } = await run(binary, ['-hide_banner', '-encoders'])
  return ['libx264', 'h264_videotoolbox', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf'].filter((name) => new RegExp(` ${name} `).test(stdout))
}

const ENCODER_OPTIONS = {
  libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28'],
  h264_videotoolbox: ['-c:v', 'h264_videotoolbox', '-b:v', '1500k'],
  h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p1', '-b:v', '1500k'],
  h264_qsv: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', '1500k'],
  h264_amf: ['-c:v', 'h264_amf', '-b:v', '1500k'],
  h264_mf: ['-c:v', 'h264_mf', '-b:v', '1500k'],
}

/**
 * 540p H.264 + AAC as fragmented MP4 on stdout, one fragment per second of video. Resolves with the time to the
 * first byte, to the end of the first media fragment (moof + mdat: the first second can be shown), and to the end.
 */
function preview(binary, encoder, file) {
  return new Promise((resolve) => {
    const start = performance.now()
    const child = spawn(
      binary,
      [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', 'scale=-2:540', '-pix_fmt', 'yuv420p', ...ENCODER_OPTIONS[encoder], '-g', '30',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let stderr = ''
    let received = 0
    let firstByteMs
    let firstFragmentMs
    // Walk the top-level MP4 boxes as bytes arrive, without keeping the payload.
    let boxEnd = 0 // absolute offset where the current box ends
    let header = Buffer.alloc(0)
    let boxType = ''
    child.stdout.on('data', (chunk) => {
      firstByteMs ??= performance.now() - start
      let offset = 0
      while (offset < chunk.length) {
        const position = received + offset
        if (position >= boxEnd) {
          // Reading a box header (8 bytes: size, type).
          const need = 8 - header.length
          header = Buffer.concat([header, chunk.subarray(offset, offset + need)])
          offset += Math.min(need, chunk.length - offset)
          if (header.length < 8) break
          const size = header.readUInt32BE(0)
          boxType = header.toString('latin1', 4, 8)
          boxEnd = received + offset - 8 + (size === 0 ? Number.MAX_SAFE_INTEGER : size)
          header = Buffer.alloc(0)
        } else {
          const take = Math.min(chunk.length - offset, boxEnd - position)
          offset += take
          if (received + offset >= boxEnd && boxType === 'mdat') firstFragmentMs ??= performance.now() - start
        }
      }
      received += chunk.length
    })
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (error) => resolve({ ok: false, error: String(error) }))
    child.on('close', (code) => {
      const totalMs = performance.now() - start
      if (code !== 0 || !firstFragmentMs) return resolve({ ok: false, error: (stderr.trim().split(/\r?\n/).at(-1) ?? `exit ${code}`).slice(0, 160) })
      resolve({ ok: true, firstByteMs, firstFragmentMs, totalMs, megabytes: received / 1e6 })
    })
  })
}

async function frameGrab(binary, file, out) {
  const start = performance.now()
  const result = await run(binary, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', '1', '-i', file, '-frames:v', '1', '-update', '1', '-vf', 'scale=w=320:h=320:force_original_aspect_ratio=decrease:force_divisible_by=2', '-q:v', '4', out])
  if (result.code !== 0) throw new Error(result.stderr.trim().split(/\r?\n/).at(-1))
  return performance.now() - start
}

const machine = await machineInfo()
const report = { machine, runs: RUNS, versions: {}, encoders: {}, previews: [], frameGrabs: [] }
console.log('machine', JSON.stringify(machine))

const videos = [
  ...(await readdir(args.gen)).filter((n) => /\.(mov|mp4)$/i.test(n)).sort().map((n) => join(args.gen, n)),
  ...(await readdir(join(args.data, 'video'))).filter((n) => /train\.mov$/i.test(n)).map((n) => join(args.data, 'video', n)),
]

for (const [label, binary] of Object.entries(BINARIES)) {
  if (!binary) continue
  report.versions[label] = await version(binary)
  report.encoders[label] = await encoders(binary)
  console.log(`\n${label}: ${report.versions[label]}; H.264 encoders: ${report.encoders[label].join(', ')}`)
  for (const file of videos) {
    const name = file.split(/[\\/]/).at(-1)
    // Single frame at 1 s -> 320 px JPEG (the video thumbnail route).
    try {
      await frameGrab(binary, file, join(tmpDir, 'grab.jpg'))
      const samples = []
      for (let i = 0; i < 5; i++) samples.push(await frameGrab(binary, file, join(tmpDir, 'grab.jpg')))
      report.frameGrabs.push({ ffmpeg: label, file: name, medianMs: round(median(samples)), minMs: round(Math.min(...samples)), maxMs: round(Math.max(...samples)) })
      console.log(`  ${name.padEnd(26)} frame grab at 1 s -> 320 px JPEG: ${round(median(samples))} ms (min ${round(Math.min(...samples))}, max ${round(Math.max(...samples))})`)
    } catch (error) {
      report.frameGrabs.push({ ffmpeg: label, file: name, error: String(error?.message ?? error) })
      console.log(`  ${name.padEnd(26)} frame grab FAILED: ${error?.message}`)
    }
    if (/h264/.test(name)) continue // already plays everywhere; no preview needed
    for (const encoder of report.encoders[label]) {
      const busyBefore = await waitForIdle(15, 60_000)
      const results = []
      for (let i = 0; i < RUNS; i++) results.push(await preview(binary, encoder, file))
      const good = results.filter((r) => r.ok)
      const row = { ffmpeg: label, file: name, encoder, ok: `${good.length}/${results.length}`, cpuBusyPercentBefore: busyBefore }
      if (good.length) {
        row.firstFragmentMs = round(median(good.map((r) => r.firstFragmentMs)))
        row.firstFragmentRuns = good.map((r) => round(r.firstFragmentMs))
        row.firstByteMs = round(median(good.map((r) => r.firstByteMs)))
        row.totalMs = round(median(good.map((r) => r.totalMs)))
        row.megabytes = round(good[0].megabytes, 2)
      } else {
        row.error = results[0].error
      }
      report.previews.push(row)
      console.log(
        `  ${name.padEnd(26)} ${encoder.padEnd(18)} ${good.length ? `first fragment ${row.firstFragmentMs} ms (runs ${row.firstFragmentRuns.join(', ')}), whole clip ${row.totalMs} ms, ${row.megabytes} MB` : `FAILED: ${row.error}`}  cpu busy before ${busyBefore}%`,
      )
    }
  }
}

await rm(tmpDir, { recursive: true, force: true })
const reportPath = join(args.out, `preview-bench-${process.platform}-${process.arch}.json`)
await writeFile(reportPath, JSON.stringify(report, null, 2))
console.log(`\nreport: ${reportPath}`)
