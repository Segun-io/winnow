// Shared helpers for the spike #6 benchmarks. Throwaway code.
import { spawn } from 'node:child_process'
import os from 'node:os'

export function parseArgs(argv) {
  const args = {}
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) args[key.slice(2)] = true
    else args[key.slice(2)] = argv[++i]
  }
  return args
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function round(value, digits = 1) {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/** Runs a process to completion. Resolves with code, stdout and stderr; never rejects on a non-zero exit. */
export function run(command, args, { timeoutMs = 300_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/** Share of CPU time that was not idle over `ms`, across all cores (0..100). Works on macOS and Windows. */
export async function cpuBusyPercent(ms = 1000) {
  const snapshot = () => os.cpus().map((c) => ({ idle: c.times.idle, total: Object.values(c.times).reduce((a, b) => a + b, 0) }))
  const before = snapshot()
  await new Promise((r) => setTimeout(r, ms))
  const after = snapshot()
  let idle = 0
  let total = 0
  for (let i = 0; i < before.length; i++) {
    idle += after[i].idle - before[i].idle
    total += after[i].total - before[i].total
  }
  return total > 0 ? round(100 * (1 - idle / total)) : 0
}

export async function machineInfo() {
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    osVersion: os.version(),
    cpu: os.cpus()[0]?.model,
    logicalCores: os.availableParallelism(),
    memoryGb: round(os.totalmem() / 2 ** 30),
    node: process.version,
    loadavg: os.loadavg().map((v) => round(v, 2)),
    cpuBusyPercentBefore: await cpuBusyPercent(2000),
    when: new Date().toISOString(),
  }
}

/** Runs `jobs` (functions returning promises) with at most `concurrency` in flight. */
export async function pool(jobs, concurrency) {
  let next = 0
  const results = new Array(jobs.length)
  async function worker() {
    while (next < jobs.length) {
      const index = next++
      results[index] = await jobs[index]()
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
  return results
}

/** Waits until the machine is quiet (CPU busy below `threshold` %), up to `maxMs`. Returns the last reading. */
export async function waitForIdle(threshold = 15, maxMs = 120_000) {
  const start = Date.now()
  let busy = await cpuBusyPercent(1000)
  while (busy >= threshold && Date.now() - start < maxMs) busy = await cpuBusyPercent(2000)
  return busy
}
