// Spike #6: does a <video> element in Electron play the test videos? Also times nativeImage thumbnails of HEICs.
// Usage: electron electron-test/main.cjs --data <dataDir> --gen <genDir> --out <outDir> [--no-gpu] [--runs 3]
// Throwaway code: never merged.
const { app, BrowserWindow, protocol, nativeImage } = require('electron')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { pathToFileURL } = require('node:url')
const { Readable } = require('node:stream')
const { spawn } = require('node:child_process')

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) args[argv[i].slice(2)] = true
    else args[argv[i].slice(2)] = argv[++i]
  }
  return args
}
const args = parseArgs(process.argv.slice(2))
if (!args.data || !args.gen || !args.out) {
  console.error('usage: electron electron-test/main.cjs --data <dataDir> --gen <genDir> --out <outDir> [--no-gpu] [--preview-ffmpeg <ffmpeg>] [--videos-only]')
  process.exit(2)
}
const RUNS = Number(args.runs ?? 3)
if (args['no-gpu']) app.disableHardwareAcceleration()
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

protocol.registerSchemesAsPrivileged([{ scheme: 'spike', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])

const MIME = { '.mov': 'video/quicktime', '.mp4': 'video/mp4', '.html': 'text/html', '.heic': 'image/heic', '.jpg': 'image/jpeg' }
const roots = { data: path.resolve(args.data), gen: path.resolve(args.gen), app: __dirname }

/** spike://app/<root>/<relative path>?mime=<override>, with Range support, the way the app's winnow://media would serve. */
async function serve(request) {
  const url = new URL(request.url)
  let [, rootName, ...rest] = decodeURIComponent(url.pathname).split('/')
  if (rootName === 'preview') {
    // The fallback: a 540p H.264 fragmented MP4 made by ffmpeg while it is being played.
    const source = path.join(roots[rest[0]], ...rest.slice(1))
    const child = spawn(
      args['preview-ffmpeg'],
      ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=-2:540', '-pix_fmt', 'yuv420p',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-g', '30', '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    )
    request.signal?.addEventListener('abort', () => child.kill())
    return new Response(Readable.toWeb(child.stdout), { status: 200, headers: { 'content-type': 'video/mp4' } })
  }
  const root = roots[rootName]
  if (!root) return new Response('unknown root', { status: 404 })
  const file = path.join(root, ...rest)
  if (!file.startsWith(root)) return new Response('outside root', { status: 403 })
  let size
  try {
    size = (await fsp.stat(file)).size
  } catch {
    return new Response('not found', { status: 404 })
  }
  const type = url.searchParams.get('mime') ?? MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '')
  if (!range) {
    return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers: { 'content-type': type, 'content-length': String(size), 'accept-ranges': 'bytes' } })
  }
  const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1])
  const end = range[1] !== '' && range[2] !== '' ? Math.min(Number(range[2]), size - 1) : size - 1
  if (start >= size) return new Response('', { status: 416, headers: { 'content-range': `bytes */${size}` } })
  return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
    status: 206,
    headers: { 'content-type': type, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' },
  })
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const round = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)

async function listFiles(dir, pattern) {
  try {
    return (await fsp.readdir(dir)).filter((n) => pattern.test(n)).sort()
  } catch {
    return []
  }
}

async function main() {
  await app.whenReady()
  protocol.handle('spike', serve)
  const win = new BrowserWindow({ width: 900, height: 600, show: true, webPreferences: { backgroundThrottling: false, contextIsolation: true, sandbox: true } })
  // Chromium stops painting a fully covered window on Windows, and then no video frame is ever presented.
  win.setAlwaysOnTop(true)
  await win.loadURL('spike://app/app/page.html')

  const report = {
    machine: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      osVersion: os.version(),
      cpu: os.cpus()[0]?.model,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      hardwareAcceleration: !args['no-gpu'],
      when: new Date().toISOString(),
    },
    gpuFeatureStatus: app.getGPUFeatureStatus(),
    videos: [],
    heic: [],
  }
  try {
    const gpu = await app.getGPUInfo('complete')
    report.gpu = {
      devices: (gpu.gpuDevice ?? []).map((d) => ({ vendorId: d.vendorId, deviceId: d.deviceId, active: d.active, driverVendor: d.driverVendor, driverVersion: d.driverVersion })),
      auxAttributes: gpu.auxAttributes && { glRenderer: gpu.auxAttributes.glRenderer, displayType: gpu.auxAttributes.displayType, softwareRendering: gpu.auxAttributes.softwareRendering },
      videoDecodeProfiles: gpu.videoDecodeAcceleratorSupportedProfile ?? gpu.videoDecodeAcceleratorCapabilities ?? undefined,
    }
  } catch (error) {
    report.gpu = { error: String(error) }
  }
  console.log('machine', JSON.stringify(report.machine))
  console.log('gpu feature status', JSON.stringify(report.gpuFeatureStatus))
  console.log('gpu', JSON.stringify(report.gpu).slice(0, 1500))

  report.support = await win.webContents.executeJavaScript('window.codecSupport()')
  console.log('codec support', JSON.stringify(report.support, null, 1))

  // ---- videos ------------------------------------------------------------------------------------------------
  const videos = [
    ...(await listFiles(roots.gen, /\.(mov|mp4)$/i)).map((n) => ({ root: 'gen', name: n })),
    ...(await listFiles(path.join(roots.data, 'video'), /\.(mov|mp4)$/i)).map((n) => ({ root: 'data', name: `video/${n}` })),
  ]
  for (const video of videos) {
    const file = path.join(roots[video.root], video.name)
    // The page is on the custom protocol, like the app's renderer; file:// media is refused from there
    // ("Media load rejected by URL safety check"), so only the custom protocol is tested.
    const transports = [{ label: 'video/mp4', url: `spike://app/${video.root}/${video.name}?mime=video/mp4` }]
    // Optional: play the ffmpeg-made H.264 preview stream instead (pass --preview-ffmpeg <binary>).
    if (args['preview-ffmpeg'] && !/h264/.test(video.name)) transports.push({ label: 'ffmpeg preview', url: `spike://app/preview/${video.root}/${video.name}?mime=video/mp4` })
    if (/\.mov$/i.test(file)) transports.push({ label: 'video/quicktime', url: `spike://app/${video.root}/${video.name}?mime=video/quicktime` })
    for (const transport of transports) {
      const runs = []
      for (let i = 0; i < RUNS; i++) {
        // A fresh cache-busting query keeps each run from reusing buffered media.
        const url = transport.url + (transport.url.includes('?') ? '&' : '?') + `run=${i}`
        runs.push(await win.webContents.executeJavaScript(`window.testVideo(${JSON.stringify(url)})`))
      }
      const good = runs.filter((r) => r.played)
      const row = {
        file: video.name,
        transport: transport.label,
        played: `${good.length}/${runs.length}`,
        size: good[0] ? `${good[0].videoWidth}x${good[0].videoHeight}` : undefined,
        duration: round(good[0]?.duration),
        firstFrameMs: good.length ? round(median(good.map((r) => r.firstFrameMs))) : undefined,
        loadedMetadataMs: good.length ? round(median(good.map((r) => r.loadedMetadataMs))) : undefined,
        seekMs: good.filter((r) => r.seekMs != null).length ? round(median(good.filter((r) => r.seekMs != null).map((r) => r.seekMs))) : undefined,
        framesIn2s: good.length ? median(good.map((r) => r.totalVideoFrames)) : undefined,
        dropped: good.length ? median(good.map((r) => r.droppedVideoFrames)) : undefined,
        pixelSpread: good.length ? round(median(good.map((r) => r.pixelSpread))) : undefined,
        error: runs.find((r) => r.error)?.error,
        runs,
      }
      report.videos.push(row)
      console.log(
        `${video.name.padEnd(34)} ${transport.label.padEnd(16)} played ${row.played}  ${row.size ?? ''}  first frame ${row.firstFrameMs ?? '-'} ms  seek ${row.seekMs ?? '-'} ms  frames/2s ${row.framesIn2s ?? '-'} dropped ${row.dropped ?? '-'}  spread ${row.pixelSpread ?? '-'}  ${row.error ? 'ERROR ' + JSON.stringify(row.error) : ''}`,
      )
    }
  }

  // ---- HEIC: <img>, nativeImage.createFromPath, nativeImage.createThumbnailFromPath -----------------------------
  const heics = args['videos-only'] ? [] : await listFiles(path.join(roots.data, 'heic'), /\.(heic|heif|hif)$/i)
  const outDir = path.resolve(args.out)
  await fsp.mkdir(outDir, { recursive: true })
  const copyDir = path.join(outDir, 'tmp-native')
  await fsp.mkdir(copyDir, { recursive: true })
  for (const name of heics) {
    const file = path.join(roots.data, 'heic', name)
    const entry = { name }
    entry.imgElement = await win.webContents.executeJavaScript(`window.testImage(${JSON.stringify(`spike://app/data/heic/${name}?mime=image/heic`)})`)
    entry.createFromPathEmpty = nativeImage.createFromPath(file).isEmpty()
    for (const size of [320, 2048]) {
      // The OS caches thumbnails per file, so every timed call gets a fresh copy of the file under a new name.
      const samples = []
      let result
      try {
        for (let i = 0; i < 5; i++) {
          const copy = path.join(copyDir, `${size}-${i}-${Date.now()}-${name}`)
          await fsp.copyFile(file, copy)
          const start = performance.now()
          const image = await nativeImage.createThumbnailFromPath(copy, { width: size, height: size })
          const jpeg = image.toJPEG(80)
          samples.push(performance.now() - start)
          const decoded = nativeImage.createFromBuffer(jpeg).getSize()
          result = { width: decoded.width, height: decoded.height, jpegBytes: jpeg.length }
          if (i === 0) await fsp.writeFile(path.join(outDir, `native-${process.platform}-${size}-${name}.jpg`), jpeg)
          await fsp.rm(copy, { force: true })
        }
        entry[`thumbnailFromPath${size}`] = { ok: true, medianMs: round(median(samples)), minMs: round(Math.min(...samples)), maxMs: round(Math.max(...samples)), ...result }
      } catch (error) {
        entry[`thumbnailFromPath${size}`] = { ok: false, error: String(error?.message ?? error).slice(0, 200) }
      }
    }
    report.heic.push(entry)
    const t = (k) => (entry[k].ok ? `${entry[k].medianMs} ms ${entry[k].width}x${entry[k].height}` : `FAILED ${entry[k].error}`)
    console.log(`${name.padEnd(38)} <img>: ${entry.imgElement.ok ? 'decoded' : 'error'}  createFromPath empty: ${entry.createFromPathEmpty}  thumbnailFromPath 320: ${t('thumbnailFromPath320')}  2048: ${t('thumbnailFromPath2048')}`)
  }

  await fsp.rm(copyDir, { recursive: true, force: true })
  const reportPath = path.join(outDir, `electron-${process.platform}-${process.arch}${args['no-gpu'] ? '-nogpu' : ''}${args['preview-ffmpeg'] ? '-preview' : ''}.json`)
  await fsp.writeFile(reportPath, JSON.stringify(report, null, 2))
  console.log(`report: ${reportPath}`)
  app.quit()
}

main().catch((error) => {
  console.error(error)
  app.exit(1)
})
