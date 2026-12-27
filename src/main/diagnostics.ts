import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Diagnostic, DiagnosticName } from '../shared/api'

export interface DiagnosticsOptions {
  userDataDir: string
  testImagePath: string
}

/** Checks that the native and bundled pieces load and work. Never rejects: each failure is in its result. */
export function runDiagnostics(options: DiagnosticsOptions): Promise<Diagnostic[]> {
  return Promise.all([
    diagnose('SQLite', () => checkSqlite(options.userDataDir)),
    diagnose('sharp', () => checkSharp(options.testImagePath)),
    diagnose('ffmpeg', checkFfmpeg),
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
  const file = join(userDataDir, 'diagnostics.db')
  const db = new Database(file)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS probe (version TEXT); INSERT INTO probe SELECT sqlite_version()')
    return `SQLite ${String(db.prepare('SELECT version FROM probe').pluck().get())}`
  } finally {
    db.close()
    rmSync(file, { force: true })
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

async function checkFfmpeg(): Promise<string> {
  const { default: ffmpegPath } = await import('ffmpeg-static')
  if (!ffmpegPath) throw new Error(`No ffmpeg binary for ${process.platform} ${process.arch}`)
  // A binary can't run from inside app.asar; electron-builder unpacks it next to it.
  const executable = ffmpegPath.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked')
  const { stdout } = await promisify(execFile)(executable, ['-version'], { timeout: 30_000 })
  const version = /^ffmpeg version \S+/.exec(stdout)?.[0]
  if (!version) throw new Error(`Unexpected output from ffmpeg -version: ${stdout.slice(0, 200)}`)
  return version
}
