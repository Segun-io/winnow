// Spike #7: streamed SHA-1 throughput in Node worker threads. No dependencies, Node 22 or later.
//
//   node bench.mjs gen <dir> [--files 1600]       dummy files of random bytes in a realistic size mix
//   node bench.mjs cpu                            SHA-1 of memory on one thread: the ceiling without a disk
//   node bench.mjs run <dir> [--workers 4] [--buffer 1048576] [--mode stream|sync] [--only photo|video]
//   node bench.mjs matrix <dir> --evict "<command>" [--runs 3] [--out results.json]
//
// `matrix` runs every configuration `--runs` times cold (after running the evict command, which must drop the
// dataset from the OS file cache) and `--runs` times warm, and prints the median of each.
// MB is 1,000,000 bytes.
import { execSync } from 'node:child_process'
import { createHash, randomFillSync } from 'node:crypto'
import { closeSync, createReadStream, mkdirSync, openSync, readFileSync, readSync, writeFileSync, writeSync } from 'node:fs'
import { availableParallelism, cpus, loadavg, platform, release, totalmem } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker } from 'node:worker_threads'

const MB = 1_000_000
/** Share of files, and their size before jitter. */
const MIX = [
  { kind: 'photo', label: 'JPEG-sized', share: 0.6, bytes: 3 * MB },
  { kind: 'photo', label: 'HEIC-sized', share: 0.32, bytes: 2 * MB },
  { kind: 'video', label: 'video-sized', share: 0.08, bytes: 40 * MB },
]
/** Each size varies by this much either way, so that files aren't all alike. */
const JITTER = 0.25
const FILES_PER_FOLDER = 200

if (!isMainThread) {
  worker()
} else {
  const [command, ...rest] = process.argv.slice(2)
  const { positional, options } = parseArgs(rest)
  if (command === 'gen') generate(positional[0], Number(options.files ?? 1600))
  else if (command === 'cpu') console.log(JSON.stringify(cpuCeiling()))
  else if (command === 'run') console.log(JSON.stringify(await run(positional[0], options)))
  else if (command === 'matrix') await matrix(positional[0], options)
  else {
    console.error('Usage: node bench.mjs gen|cpu|run|matrix ... (see the top of the file)')
    process.exit(1)
  }
}

function parseArgs(args) {
  const positional = []
  const options = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) options[args[i].slice(2)] = args[++i]
    else positional.push(args[i])
  }
  return { positional, options }
}

/** Deterministic, so that every machine gets the same sizes in the same order. */
function random(seed) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function generate(dir, count) {
  const next = random(7)
  const files = []
  for (const { kind, share, bytes } of MIX) {
    for (let i = 0; i < Math.round(count * share); i++) {
      files.push({ kind, size: Math.round(bytes * (1 - JITTER + 2 * JITTER * next())) })
    }
  }
  // Shuffled, so that large and small files alternate as they would in a year folder.
  for (let i = files.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[files[i], files[j]] = [files[j], files[i]]
  }
  const chunk = Buffer.alloc(4 * 1024 * 1024)
  const manifest = []
  for (const [index, { kind, size }] of files.entries()) {
    const folder = `folder-${String(Math.floor(index / FILES_PER_FOLDER)).padStart(3, '0')}`
    mkdirSync(join(dir, folder), { recursive: true })
    const path = `${folder}/${String(index).padStart(5, '0')}.${kind === 'video' ? 'mp4' : 'jpg'}`
    const fd = openSync(join(dir, path), 'wx')
    for (let left = size; left > 0; left -= chunk.length) {
      randomFillSync(chunk)
      writeSync(fd, chunk, 0, Math.min(left, chunk.length))
    }
    closeSync(fd)
    manifest.push({ path, kind, size })
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  const total = manifest.reduce((sum, { size }) => sum + size, 0)
  console.log(`${manifest.length} files, ${(total / 1e9).toFixed(2)} GB, mean ${(total / manifest.length / MB).toFixed(2)} MB`)
}

function cpuCeiling() {
  const buffer = Buffer.alloc(256 * 1024 * 1024)
  randomFillSync(buffer)
  const rates = []
  for (let i = 0; i < 5; i++) {
    const start = process.hrtime.bigint()
    createHash('sha1').update(buffer).digest()
    rates.push(buffer.length / MB / (Number(process.hrtime.bigint() - start) / 1e9))
  }
  return { sha1MemoryMbPerS: Math.round(median(rates)), node: process.version, versions: process.versions.openssl }
}

async function run(dir, { workers = 4, buffer = 1024 * 1024, mode = 'stream', only } = {}) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).filter(({ kind }) => !only || kind === only)
  const queue = manifest.map(({ path }) => join(dir, path))
  const digests = new Array(queue.length)
  let next = 0
  const start = process.hrtime.bigint()
  await Promise.all(
    Array.from({ length: Number(workers) }, () => {
      const thread = new Worker(fileURLToPath(import.meta.url))
      return new Promise((resolve, reject) => {
        let index
        const give = () => {
          if (next >= queue.length) return void thread.terminate().then(resolve)
          index = next++
          thread.postMessage({ path: queue[index], buffer: Number(buffer), mode })
        }
        thread.on('message', (reply) => {
          if (reply.error) return reject(new Error(reply.error))
          digests[index] = reply.hash
          give()
        })
        thread.on('error', reject)
        give()
      })
    }),
  )
  const seconds = Number(process.hrtime.bigint() - start) / 1e9
  const bytes = manifest.reduce((sum, { size }) => sum + size, 0)
  return {
    workers: Number(workers),
    buffer: Number(buffer),
    mode,
    only: only ?? 'all',
    files: manifest.length,
    gb: +(bytes / 1e9).toFixed(2),
    seconds: +seconds.toFixed(2),
    mbPerS: Math.round(bytes / MB / seconds),
    filesPerS: Math.round(manifest.length / seconds),
    // The same for every configuration, or one of them read wrong.
    check: createHash('sha1').update(digests.join('')).digest('hex').slice(0, 12),
  }
}

/** One file at a time, like `src/main/hash-worker.ts`. */
function worker() {
  parentPort.on('message', ({ path, buffer, mode }) => {
    hash(path, buffer, mode).then(
      (hash) => parentPort.postMessage({ hash }),
      (error) => parentPort.postMessage({ error: String(error) }),
    )
  })
}

let reused = Buffer.alloc(0)

async function hash(path, buffer, mode) {
  const sha1 = createHash('sha1')
  if (mode === 'stream') {
    await pipeline(createReadStream(path, { highWaterMark: buffer }), sha1)
    return sha1.digest('hex')
  }
  // One buffer for every file, read without a stream in between.
  if (reused.length !== buffer) reused = Buffer.allocUnsafe(buffer)
  const fd = openSync(path, 'r')
  try {
    for (let read = readSync(fd, reused); read > 0; read = readSync(fd, reused)) sha1.update(reused.subarray(0, read))
  } finally {
    closeSync(fd)
  }
  return sha1.digest('hex')
}

async function matrix(dir, { evict, runs = 3, out = 'results.json' }) {
  if (!evict) throw new Error('--evict "<command>" is required: it must drop the dataset from the OS file cache')
  const cores = availableParallelism()
  const KIB = 1024
  const workerCounts = [...new Set([1, 2, 4, 6, 8, cores - 1, cores].filter((n) => n >= 1 && n <= cores))].sort((a, b) => a - b)
  const configs = [
    ...workerCounts.map((workers) => ({ workers, buffer: 1024 * KIB, mode: 'stream' })),
    ...[64 * KIB, 256 * KIB, 4096 * KIB].map((buffer) => ({ workers: 4, buffer, mode: 'stream' })),
    ...[64 * KIB, 1024 * KIB].map((buffer) => ({ workers: 4, buffer, mode: 'sync' })),
    { workers: 4, buffer: 1024 * KIB, mode: 'stream', only: 'photo' },
    { workers: 4, buffer: 1024 * KIB, mode: 'stream', only: 'video' },
  ]
  const machine = {
    platform: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model,
    cores,
    ramGb: Math.round(totalmem() / 2 ** 30),
    node: process.version,
    loadBefore: loadavg(),
    ...cpuCeiling(),
  }
  console.error(JSON.stringify(machine))
  const results = []
  for (const config of configs) {
    const cold = []
    const warm = []
    for (let i = 0; i < Number(runs); i++) {
      execSync(evict, { stdio: ['ignore', 'ignore', 'inherit'] })
      cold.push(await run(dir, config))
      // The run just before put everything in the cache.
      warm.push(await run(dir, config))
    }
    const checks = new Set([...cold, ...warm].map(({ check }) => check))
    if (checks.size !== 1) throw new Error(`Digests differ between runs: ${[...checks].join(', ')}`)
    const summary = (list) => ({
      mbPerS: median(list.map(({ mbPerS }) => mbPerS)),
      filesPerS: median(list.map(({ filesPerS }) => filesPerS)),
      seconds: median(list.map(({ seconds }) => seconds)),
      allMbPerS: list.map(({ mbPerS }) => mbPerS),
    })
    const { files, gb } = cold[0]
    const result = { ...config, only: config.only ?? 'all', files, gb, cold: summary(cold), warm: summary(warm) }
    results.push(result)
    console.error(JSON.stringify(result))
  }
  machine.loadAfter = loadavg()
  writeFileSync(out, JSON.stringify({ machine, results }, null, 2))
  console.log('| workers | buffer | read | files | cold MB/s (runs) | cold files/s | warm MB/s (runs) | warm files/s |')
  console.log('|---|---|---|---|---|---|---|---|')
  for (const { workers, buffer, mode, only, cold, warm } of results) {
    const size = buffer >= 1024 * KIB ? `${buffer / 1024 / KIB} MiB` : `${buffer / KIB} KiB`
    console.log(
      `| ${workers} | ${size} | ${mode} | ${only} | ${cold.mbPerS} (${cold.allMbPerS.join(', ')}) | ${cold.filesPerS} | ${warm.mbPerS} (${warm.allMbPerS.join(', ')}) | ${warm.filesPerS} |`,
    )
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
