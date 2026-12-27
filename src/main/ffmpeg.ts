import { join } from 'node:path'

/** `packagedResourcesPath` is where the packaged app has its resources. Undefined in development and tests. */
export async function findFfmpeg(packagedResourcesPath?: string): Promise<string> {
  const binaryName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  // Match electron-builder.yml's asarUnpack layout. ffmpeg-static honors FFMPEG_BIN in development.
  const executable = packagedResourcesPath
    ? join(packagedResourcesPath, 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', binaryName)
    : (await import('ffmpeg-static')).default
  if (!executable) throw new Error(`No ffmpeg binary for ${process.platform} ${process.arch}`)
  return executable
}
