import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Diagnostic, DiagnosticName } from '../shared/api'
import { findFfmpeg } from './ffmpeg'

export interface DiagnosticsOptions {
  userDataDir: string
  testImagePath: string
  packagedResourcesPath?: string
}

/** Checks that the native and bundled pieces load and work. Never rejects: each failure is in its result. */
export function runDiagnostics(options: DiagnosticsOptions): Promise<Diagnostic[]> {
  return Promise.all([
    diagnose('SQLite', () => checkSqlite(options.userDataDir)),
    diagnose('sharp', () => checkSharp(options.testImagePath)),
    diagnose('ffmpeg', () => checkFfmpeg(options.packagedResourcesPath)),
  ])
}

async function diagnose(name: DiagnosticName, check: () => Promise<string>): Promise<Diagnostic> {
  try {
    return { name, ok: true, detail: await check() }
  } catch (error) {
    return { name, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// The checks import their package themselves, so one that can't load is reported instead of crashing the app.

async function checkSqlite(userDataDir: string): Promise<string> {
  const { default: Database } = await import('better-sqlite3')
  const probeDir = await mkdtemp(join(userDataDir, 'diagnostics-'))
  try {
    const db = new Database(join(probeDir, 'probe.db'))
    try {
      db.exec('CREATE TABLE probe (version TEXT); INSERT INTO probe SELECT sqlite_version()')
      return `SQLite ${String(db.prepare('SELECT version FROM probe').pluck().get())}`
    } finally {
      db.close()
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true, maxRetries: 5 })
  }
}

async function checkSharp(testImagePath: string): Promise<string> {
  const { default: sharp } = await import('sharp')
  // Read through Node: libvips can't open a path inside app.asar.
  const image = await readFile(testImagePath)
  const { info } = await sharp(image).resize({ width: 32 }).jpeg().toBuffer({ resolveWithObject: true })
  if (info.width !== 32) throw new Error(`Expected a 32 px wide image, got ${info.width} px`)
  return `sharp ${sharp.versions.sharp}, libvips ${sharp.versions.vips}`
}

async function checkFfmpeg(packagedResourcesPath?: string): Promise<string> {
  const executable = await findFfmpeg(packagedResourcesPath)
  // Prints the license, and the version and the build's options in the banner.
  const { stdout, stderr } = await promisify(execFile)(executable, ['-L'], { timeout: 30_000 })
  // Winnow ships this binary, and a build with nonfree parts can't be redistributed.
  if (/nonfree/i.test(stdout + stderr)) throw new Error(`${executable} is a nonfree build of ffmpeg`)
  const version = /^ffmpeg version \S+/.exec(stderr)?.[0]
  if (!version) throw new Error(`Unexpected output from ffmpeg -L: ${stderr.slice(0, 200)}`)
  return version
}
