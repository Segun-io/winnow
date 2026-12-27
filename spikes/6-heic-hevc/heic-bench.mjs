// Spike #6: times every HEIC -> JPEG route on the public sample HEICs.
// Usage: node heic-bench.mjs --data <dataDir> --out <outDir> [--ffmpeg-new <ffmpeg 9.x binary>] [--iters 5]
//                            [--throughput-jobs 60] [--skip-throughput] [--skip-routes]
// Throwaway code: never merged.
import { mkdir, readdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import os from 'node:os'
import { Worker } from 'node:worker_threads'
import exifr from 'exifr'
import sharp from 'sharp'
import ffmpegStatic from 'ffmpeg-static'
import ffmpegHomebridge from 'ffmpeg-for-homebridge'
import { inspect, decodeEmbeddedThumbnail, decodePrimary } from './heif-lib.mjs'
import { parseArgs, median, round, run, machineInfo, pool, waitForIdle } from './common.mjs'

const args = parseArgs(process.argv)
if (!args.data || !args.out) throw new Error('usage: node heic-bench.mjs --data <dataDir> --out <outDir> [--ffmpeg-new <path>]')
const ITERS = Number(args.iters ?? 5)
const heicDir = join(args.data, 'heic')
const tmpDir = join(args.out, 'tmp-heic')
await mkdir(tmpDir, { recursive: true })

const FFMPEG = { 'ffmpeg-static': ffmpegStatic, 'ffmpeg-homebridge': ffmpegHomebridge || undefined, 'ffmpeg-new': args['ffmpeg-new'] }

async function ffmpegVersion(binary) {
  if (!binary) return undefined
  const { stdout } = await run(binary, ['-hide_banner', '-version'])
  return stdout.split('\n')[0].replace(/ Copyright.*/, '')
}

function fitFilter(size) {
  return `scale=w=${size}:h=${size}:force_original_aspect_ratio=decrease:force_divisible_by=2`
}

const jpegQ = '4'

/** Plain invocation: whatever stream ffmpeg picks by default. */
async function ffmpegPlain(binary, file, size, out) {
  const result = await run(binary, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', file, '-vf', fitFilter(size), '-frames:v', '1', '-update', '1', '-q:v', jpegQ, out])
  if (result.code !== 0) throw new Error(lastLine(result.stderr))
  return { note: 'default stream' }
}

/** ffmpeg 9.x: the tile grid is stream group 0. Falls back to the first video stream when there is no group. */
async function ffmpegGrid(binary, file, size, out) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', file]
  const tail = ['-frames:v', '1', '-update', '1', '-q:v', jpegQ, out]
  const grid = await run(binary, [...base, '-filter_complex', `[0:g:0]${fitFilter(size)}[o]`, '-map', '[o]', ...tail])
  if (grid.code === 0) return { note: 'stream group 0 (tile grid)' }
  const plain = await run(binary, [...base, '-map', '0:v:0', '-vf', fitFilter(size), ...tail])
  if (plain.code !== 0) throw new Error(lastLine(plain.stderr))
  return { note: 'no stream group; first video stream (second attempt)' }
}

function lastLine(text) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean)
  return (lines.at(-1) ?? 'failed').replace(/\[[^\]]*@ [^\]]*\] /g, '').slice(0, 160)
}

async function rawToJpeg(raw, size, out) {
  const jpeg = await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: raw.channels } })
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer()
  await writeFile(out, jpeg)
}

const ROUTES = {
  'exifr-thumbnail': {
    sizes: [320],
    async run(file, size, out) {
      // A buffer, not a path: exifr 7.1.3's chunked file reader throws on Node 26.
      const thumb = await exifr.thumbnail(await readFile(file))
      if (!thumb) throw new Error('none (exifr.thumbnail returned undefined)')
      await writeFile(out, await sharp(Buffer.from(thumb)).resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer())
      return {}
    },
  },
  'libheif-embedded-thmb': {
    sizes: [320],
    async run(file, size, out) {
      const raw = decodeEmbeddedThumbnail(await readFile(file))
      if (!raw) throw new Error('none (no thmb item)')
      await rawToJpeg(raw, size, out)
      return { note: `thmb ${raw.width}x${raw.height}` }
    },
  },
  'libheif-full': {
    sizes: [320, 2048],
    async run(file, size, out) {
      await rawToJpeg(decodePrimary(await readFile(file)), size, out)
      return {}
    },
  },
  'sharp-direct': {
    sizes: [320],
    async run(file, size, out) {
      await sharp(file).resize(size, size, { fit: 'inside' }).jpeg({ quality: 80 }).toFile(out)
      return {}
    },
  },
  'ffmpeg-static': { sizes: [320], run: (file, size, out) => ffmpegPlain(FFMPEG['ffmpeg-static'], file, size, out), needs: 'ffmpeg-static' },
  'ffmpeg-homebridge': { sizes: [320], run: (file, size, out) => ffmpegPlain(FFMPEG['ffmpeg-homebridge'], file, size, out), needs: 'ffmpeg-homebridge' },
  'ffmpeg-new': { sizes: [320, 2048], run: (file, size, out) => ffmpegGrid(FFMPEG['ffmpeg-new'], file, size, out), needs: 'ffmpeg-new' },
  sips: {
    sizes: [320, 2048],
    platform: 'darwin',
    async run(file, size, out) {
      const result = await run('/usr/bin/sips', ['-Z', String(size), '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', file, '--out', out])
      if (result.code !== 0) throw new Error(lastLine(result.stderr || result.stdout))
      return {}
    },
  },
}

/** 16x16 RGB fingerprint, EXIF orientation applied, to compare a route's output with the libheif reference. */
async function fingerprint(input, rawOptions) {
  const image = rawOptions ? sharp(input, { raw: rawOptions }) : sharp(input).rotate()
  const meta = rawOptions ? rawOptions : await sharp(input).metadata()
  const swapped = !rawOptions && (meta.orientation ?? 1) >= 5
  const pixels = await image.resize(16, 16, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer()
  return { pixels, width: swapped ? meta.height : meta.width, height: swapped ? meta.width : meta.height }
}

function compare(reference, candidate) {
  let sum = 0
  for (let i = 0; i < reference.pixels.length; i++) sum += Math.abs(reference.pixels[i] - candidate.pixels[i])
  const meanDiff = sum / reference.pixels.length
  const aspectRef = reference.width / reference.height
  const aspect = candidate.width / candidate.height
  const aspectOk = Math.abs(aspect / aspectRef - 1) < 0.03
  return { meanDiff: round(meanDiff), aspectOk, correct: aspectOk && meanDiff < 16 }
}

async function describeWithFfmpeg(file) {
  const binary = FFMPEG['ffmpeg-new'] ?? FFMPEG['ffmpeg-homebridge']
  if (!binary) return {}
  const { stderr } = await run(binary, ['-hide_banner', '-i', file])
  const grid = /Stream group #0:\d+.*Tile Grid/.test(stderr)
  const streams = [...stderr.matchAll(/Stream #0:\d+.*?Video: (\w+)[^\n]*?, (\d+)x(\d+)/g)].map((m) => `${m[1]} ${m[2]}x${m[3]}`)
  const model = /hevc \(([^)]+)\)/.exec(stderr)?.[1]
  return { grid, extraStreams: grid ? streams : undefined, streams: grid ? undefined : streams, profile: model }
}

async function timeRoute(route, file, size, reference, label) {
  const out = join(tmpDir, `${label}-${size}.jpg`)
  const samples = []
  let note
  try {
    await route.run(file, size, out) // warm-up, not timed
    for (let i = 0; i < ITERS; i++) {
      const start = performance.now()
      const result = await route.run(file, size, out)
      samples.push(performance.now() - start)
      note = result?.note
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 200) }
  }
  const output = await fingerprint(out)
  return {
    ok: true,
    medianMs: round(median(samples)),
    minMs: round(Math.min(...samples)),
    maxMs: round(Math.max(...samples)),
    outWidth: output.width,
    outHeight: output.height,
    ...compare(reference, output),
    note,
  }
}

// ---------------------------------------------------------------------------------------------------------------

const machine = await machineInfo()
const versions = {
  'ffmpeg-static': await ffmpegVersion(FFMPEG['ffmpeg-static']),
  'ffmpeg-homebridge': await ffmpegVersion(FFMPEG['ffmpeg-homebridge']),
  'ffmpeg-new': await ffmpegVersion(FFMPEG['ffmpeg-new']),
  sharp: sharp.versions.sharp,
  libvipsHeif: sharp.versions.heif,
  'libheif-js': JSON.parse(await readFile(new URL('./node_modules/libheif-js/package.json', import.meta.url))).version,
  exifr: JSON.parse(await readFile(new URL('./node_modules/exifr/package.json', import.meta.url))).version,
}
console.log('machine', JSON.stringify(machine))
console.log('versions', JSON.stringify(versions))

const files = (await readdir(heicDir)).filter((n) => /\.(heic|heif|hif)$/i.test(n)).sort()
const report = { machine, versions, iters: ITERS, files: [], routes: {}, throughput: [] }

for (const name of files) {
  const file = join(heicDir, name)
  const buffer = await readFile(file)
  let info
  let reference
  try {
    info = inspect(buffer)
    const raw = decodePrimary(buffer)
    reference = await fingerprint(raw.data, { width: raw.width, height: raw.height, channels: raw.channels })
  } catch (error) {
    report.files.push({ name, bytes: buffer.length, error: String(error?.message ?? error) })
    console.log(`${name}: libheif could not decode it: ${error?.message}`)
    continue
  }
  let exifThumb
  try {
    const thumb = await exifr.thumbnail(buffer)
    exifThumb = thumb ? `${thumb.length} bytes` : 'none'
  } catch (error) {
    exifThumb = `error: ${error?.message}`
  }
  let camera
  try {
    const tags = await exifr.parse(buffer, { pick: ['Make', 'Model', 'Software', 'Orientation'], translateValues: false })
    camera = tags && { make: tags.Make, model: tags.Model, software: tags.Software, exifOrientation: tags.Orientation }
  } catch {}
  const entry = {
    name,
    camera,
    bytes: buffer.length,
    megapixels: round((info.width * info.height) / 1e6),
    ...info,
    exifrThumbnail: exifThumb,
    ...(await describeWithFfmpeg(file)),
  }
  report.files.push(entry)
  console.log(`\n${name}: [${camera?.make ?? '?'} ${camera?.model ?? '?'}, ${camera?.software ?? '?'}, EXIF orientation ${camera?.exifOrientation ?? '-'}] ${entry.width}x${entry.height} (${entry.megapixels} MP), grid=${entry.grid}, thmb=${JSON.stringify(entry.thumbnails)}, aux=${entry.auxiliaryImages}, exifr thumb=${exifThumb}`)
  if (args['skip-routes']) continue
  for (const [routeName, route] of Object.entries(ROUTES)) {
    if (route.platform && route.platform !== process.platform) continue
    if (route.needs && !FFMPEG[route.needs]) continue
    for (const size of route.sizes) {
      const result = await timeRoute(route, file, size, reference, `${basename(name)}-${routeName}`)
      report.routes[`${routeName}@${size}`] ??= {}
      report.routes[`${routeName}@${size}`][name] = result
      console.log(
        `  ${`${routeName}@${size}`.padEnd(28)} ${
          result.ok
            ? `${String(result.medianMs).padStart(7)} ms  (min ${result.minMs}, max ${result.maxMs})  ${result.outWidth}x${result.outHeight}  ${result.correct ? 'correct' : `WRONG (diff ${result.meanDiff}, aspect ${result.aspectOk ? 'ok' : 'off'})`}  ${result.note ?? ''}`
            : `FAILED: ${result.error}`
        }`,
      )
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Throughput: N jobs over the ~12 MP phone HEICs at several concurrency levels, 3 runs each.

if (!args['skip-throughput']) {
  const phone = report.files.filter((f) => !f.error && f.megapixels >= 11.5 && f.megapixels <= 13)
  const phoneFiles = phone.map((f) => join(heicDir, f.name))
  const withThumbnail = phone.filter((f) => f.thumbnails.length > 0).map((f) => join(heicDir, f.name))
  const jobCount = Number(args['throughput-jobs'] ?? 60)
  const cores = os.availableParallelism()
  const levels = [...new Set([1, Math.max(2, Math.floor(cores / 2)), cores])]
  console.log(`\nThroughput: ${jobCount} jobs cycling ${phoneFiles.length} files of 11.5-13 MP (${withThumbnail.length} of them with a thmb item, used alone for the thmb route), 320 px JPEG, 3 runs each`)

  class WorkerPool {
    constructor(size) {
      this.workers = Array.from({ length: size }, () => new Worker(new URL('./heif-worker.mjs', import.meta.url)))
      this.idle = [...this.workers]
      this.queue = []
      this.pending = new Map()
      this.nextId = 0
      for (const worker of this.workers) {
        worker.on('message', (message) => {
          const settle = this.pending.get(message.id)
          this.pending.delete(message.id)
          this.idle.push(worker)
          this.pump()
          message.ok ? settle.resolve() : settle.reject(new Error(message.error))
        })
      }
    }
    pump() {
      while (this.idle.length && this.queue.length) {
        const worker = this.idle.pop()
        const job = this.queue.shift()
        this.pending.set(job.message.id, job)
        worker.postMessage(job.message)
      }
    }
    submit(message) {
      return new Promise((resolve, reject) => {
        this.queue.push({ message: { ...message, id: this.nextId++ }, resolve, reject })
        this.pump()
      })
    }
    async close() {
      await Promise.all(this.workers.map((w) => w.terminate()))
    }
  }

  async function measure(label, concurrency, makeJob, setup, teardown, fileSet = phoneFiles) {
    const context = setup ? await setup(concurrency) : undefined
    const rates = []
    let failures = 0
    const busyBefore = await waitForIdle()
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      const jobs = Array.from({ length: jobCount }, (_, i) => () => makeJob(fileSet[i % fileSet.length], join(tmpDir, `tp-${i}.jpg`), context).catch(() => failures++))
      const start = performance.now()
      await pool(jobs, concurrency)
      rates.push(jobCount / ((performance.now() - start) / 1000))
    }
    if (teardown) await teardown(context)
    const perSecond = median(rates)
    const row = {
      route: label,
      concurrency,
      itemsPerSecond: round(perSecond),
      runs: rates.map((r) => round(r)),
      minutesFor80k: round(80000 / perSecond / 60),
      failures,
      cpuBusyPercentBefore: busyBefore,
    }
    report.throughput.push(row)
    console.log(`  ${label.padEnd(26)} x${String(concurrency).padEnd(3)} ${String(row.itemsPerSecond).padStart(7)} items/s  (runs ${row.runs.join(', ')})  80,000 in ${row.minutesFor80k} min  failures ${failures}  cpu busy before ${busyBefore}%`)
  }

  const workerSetup = async (concurrency) => {
    const workers = new WorkerPool(concurrency)
    // Warm every worker so the WASM start-up is not in the timing.
    await Promise.all(Array.from({ length: concurrency }, (_, i) => workers.submit({ mode: 'thmb', file: phoneFiles[0], size: 320, out: join(tmpDir, `warm-${i}.jpg`) })))
    return workers
  }
  for (const level of levels) {
    if (withThumbnail.length) await measure('libheif-embedded-thmb', level, (file, out, workers) => workers.submit({ mode: 'thmb', file, size: 320, out }), workerSetup, (w) => w.close(), withThumbnail)
  }
  for (const level of levels) {
    await measure('libheif-full', level, (file, out, workers) => workers.submit({ mode: 'full', file, size: 320, out }), workerSetup, (w) => w.close())
  }
  if (FFMPEG['ffmpeg-new']) {
    for (const level of levels) {
      await measure('ffmpeg-new', level, (file, out) => ffmpegGrid(FFMPEG['ffmpeg-new'], file, 320, out))
    }
  }
  if (process.platform === 'darwin') {
    for (const level of levels) {
      await measure('sips', level, (file, out) => ROUTES.sips.run(file, 320, out))
    }
  }
}

report.peakRssMb = round(process.resourceUsage().maxRSS / (process.platform === 'darwin' ? 1024 * 1024 : 1024))
await rm(tmpDir, { recursive: true, force: true })
const reportPath = join(args.out, `heic-bench-${process.platform}-${process.arch}.json`)
await writeFile(reportPath, JSON.stringify(report, null, 2))
console.log(`\nreport: ${reportPath} (${(await stat(reportPath)).size} bytes)`)
