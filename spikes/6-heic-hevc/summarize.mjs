// Prints compact tables from the JSON reports. Usage: node summarize.mjs <resultsDir>
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { median, round } from './common.mjs'
const dir = process.argv[2]
for (const name of (await readdir(dir)).sort()) {
  const report = JSON.parse(await readFile(join(dir, name), 'utf8'))
  console.log(`\n===== ${name}`)
  if (name.startsWith('heic-bench')) {
    console.log(JSON.stringify(report.machine))
    console.log(JSON.stringify(report.versions))
    for (const f of report.files) console.log(`  ${f.name.padEnd(36)} ${String(f.megapixels).padStart(5)} MP grid=${String(f.grid).padEnd(5)} thmb=${f.thumbnails?.map((t) => `${t.width}x${t.height}`).join(',') || '-'} aux=${f.auxiliaryImages} exifr=${f.exifrThumbnail} camera=${f.camera?.make ?? '?'} ${f.camera?.model ?? '?'} / ${f.camera?.software ?? '?'} / orient ${f.camera?.exifOrientation ?? '-'}`)
    const classes = { '12 MP (11.5-13)': (f) => f.megapixels >= 11.5 && f.megapixels <= 13, '24 MP': (f) => f.megapixels > 20 && f.megapixels < 30, '48 MP': (f) => f.megapixels > 40, '<8 MP': (f) => f.megapixels < 8 }
    for (const [label, test] of Object.entries(classes)) {
      const names = report.files.filter((f) => !f.error && test(f)).map((f) => f.name)
      console.log(`  -- ${label}: ${names.length} files`)
      for (const [route, perFile] of Object.entries(report.routes)) {
        const rows = names.map((n) => perFile[n]).filter(Boolean)
        const ok = rows.filter((r) => r.ok)
        const correct = ok.filter((r) => r.correct)
        const times = ok.map((r) => r.medianMs)
        console.log(`     ${route.padEnd(28)} ok ${ok.length}/${rows.length} correct ${correct.length}/${rows.length}  ${times.length ? `median ${round(median(times))} ms (range ${Math.min(...times)}-${Math.max(...times)})` : ''}${ok.length < rows.length ? '  e.g. ' + rows.find((r) => !r.ok).error.slice(0, 90).replace(/\n.*/s, '') : ''}`)
      }
    }
    for (const t of report.throughput) console.log(`  tp ${t.route.padEnd(24)} x${String(t.concurrency).padEnd(3)} ${String(t.itemsPerSecond).padStart(7)}/s runs ${t.runs.join(', ')}  80k: ${t.minutesFor80k} min  busy ${t.cpuBusyPercentBefore}% fail ${t.failures}`)
    console.log(`  peak RSS ${report.peakRssMb} MB`)
  } else if (name.startsWith('preview')) {
    console.log(JSON.stringify(report.machine))
    console.log(JSON.stringify(report.versions), JSON.stringify(report.encoders))
    for (const g of report.frameGrabs) console.log(`  grab ${g.ffmpeg.padEnd(14)} ${g.file.padEnd(26)} ${g.error ?? g.medianMs + ' ms'}`)
    for (const p of report.previews) console.log(`  prev ${p.ffmpeg.padEnd(14)} ${p.file.padEnd(26)} ${p.encoder.padEnd(18)} ${p.error ? 'FAILED ' + p.error : `first fragment ${p.firstFragmentMs} ms (${p.firstFragmentRuns.join(', ')}), whole ${p.totalMs} ms`}  busy ${p.cpuBusyPercentBefore}%`)
  } else if (name.startsWith('electron')) {
    console.log(JSON.stringify(report.machine))
    console.log('  gpu', JSON.stringify(report.gpu).slice(0, 600))
    console.log('  video_decode', report.gpuFeatureStatus?.video_decode, '| canPlayType', JSON.stringify(report.support.canPlayType))
    console.log('  mediaCapabilities', JSON.stringify(report.support.mediaCapabilities))
    console.log('  webCodecs', JSON.stringify(report.support.webCodecs), 'ImageDecoder heic', report.support.imageDecoderHeic)
    for (const v of report.videos) console.log(`  ${v.file.padEnd(36)} ${v.transport.padEnd(16)} played ${v.played} ${v.size ?? ''} firstFrame ${v.firstFrameMs ?? '-'} ms seek ${v.seekMs ?? '-'} ms frames ${v.framesIn2s ?? '-'} dropped ${v.dropped ?? '-'} ${v.error ? JSON.stringify(v.error) : ''} ${v.played.startsWith('0') ? 'videoWidth=' + v.runs[0].videoWidth + ' currentTime=' + v.runs[0].currentTime : ''}`)
    for (const h of report.heic) {
      const t = (k) => (h[k].ok ? `${h[k].medianMs} ms (${h[k].minMs}-${h[k].maxMs}) ${h[k].width}x${h[k].height}` : `FAILED ${h[k].error}`)
      console.log(`  ${h.name.padEnd(36)} img=${h.imgElement.ok} createFromPathEmpty=${h.createFromPathEmpty} thumb320 ${t('thumbnailFromPath320')} | thumb2048 ${t('thumbnailFromPath2048')}`)
    }
  }
}
