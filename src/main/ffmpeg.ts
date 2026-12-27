import { join } from 'node:path'

/** `packagedResourcesPath` is where the packaged app has its resources. Undefined in development and tests. */
export function findFfmpeg(packagedResourcesPath?: string): Promise<string> {
  const binaryName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  // Match the extraResources in electron-builder.yml.
  if (packagedResourcesPath) return Promise.resolve(join(packagedResourcesPath, 'ffmpeg', binaryName))
  // Where scripts/ffmpeg/cli.ts puts it. Both src/main and out/main are two folders below the root.
  const installed = join(import.meta.dirname, '../../vendor/ffmpeg', `${process.platform}-${process.arch}`, binaryName)
  return Promise.resolve(process.env.FFMPEG_BIN || installed)
}
