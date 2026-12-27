import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export interface FfmpegBuild {
  url: string
  sha256: string
  /** Where the files are in the archive. Empty for its top level. */
  folder: string
  files: string[]
}

export const FFMPEG_VERSION = '9.1'

/**
 * By `process.platform` and `process.arch`. Every URL has to keep serving the same bytes, and the macOS and Windows
 * builds are shipped with the app, so `ffmpeg -L` must not call them nonfree.
 */
export const FFMPEG_BUILDS: Partial<Record<string, FfmpegBuild>> = {
  'darwin-arm64': {
    url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip',
    sha256: '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1',
    folder: '',
    files: ['ffmpeg'],
  },
  // The build with shared libraries, because it starts about ten times faster than the static one.
  'win32-x64': {
    url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-full_build-shared.zip',
    sha256: 'd010a19b78d5eae62dca8d4c7f195acd56dae8ed6fb85f72821edd9437da2898',
    folder: 'ffmpeg-9.1-full_build-shared/bin',
    files: [
      'ffmpeg.exe',
      'avcodec-63.dll',
      'avdevice-63.dll',
      'avfilter-12.dll',
      'avformat-63.dll',
      'avutil-61.dll',
      'swresample-7.dll',
      'swscale-10.dll',
    ],
  },
  // For development and CI only. BtbN keeps the last build of each month for two years, so until November 2028.
  'linux-x64': {
    url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-linux64-gpl-9.1.tar.xz',
    sha256: '1baa4ab43583a6c9882e7c7e61ed3bf16f8f09254c9a4265d616c30fe1fdf173',
    folder: 'ffmpeg-n9.1-7-gb19b76de55-linux64-gpl-9.1/bin',
    files: ['ffmpeg'],
  },
}

/** Puts the build's files in `dir`. Returns false if they were already there. */
export async function installFfmpeg(build: FfmpegBuild, dir: string): Promise<boolean> {
  // Written last, so an interrupted install is done again.
  const stamp = `${dir}.sha256`
  const isInstalled = existsSync(stamp) && (await readFile(stamp, 'utf8')) === build.sha256
  if (isInstalled && build.files.every((file) => existsSync(join(dir, file)))) return false

  const archive = await download(build.url)
  const sha256 = createHash('sha256').update(archive).digest('hex')
  if (sha256 !== build.sha256) {
    throw new Error(
      `The ffmpeg download doesn't match its recorded checksum, so it was not installed.\n` +
        `  URL:      ${build.url}\n  Expected: ${build.sha256}\n  Got:      ${sha256}`,
    )
  }

  const temporary = await mkdtemp(join(tmpdir(), 'winnow-ffmpeg-'))
  try {
    const file = join(temporary, 'archive')
    await writeFile(file, archive)
    await rm(stamp, { force: true })
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    await mkdir(dir, { recursive: true })
    await extract(file, build, dir)
    await writeFile(stamp, build.sha256)
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 })
  }
  return true
}

async function download(url: string): Promise<Buffer> {
  try {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  } catch (error) {
    throw new Error(`Could not download ffmpeg from ${url}`, { cause: error })
  }
}

async function extract(archive: string, { folder, files }: FfmpegBuild, dir: string): Promise<void> {
  // The tar of macOS and Windows opens zips too. Git for Windows can put one first in the PATH that doesn't.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar'
  const depth = folder ? folder.split('/').length : 0
  const members = files.map((file) => (folder ? `${folder}/${file}` : file))
  await promisify(execFile)(tar, ['-xf', archive, '-C', dir, `--strip-components=${depth}`, ...members])
  for (const file of files) await chmod(join(dir, file), 0o755)
}
