import { join } from 'node:path'
import { installBuild } from '../install-build.ts'
import { FFMPEG_BUILDS, FFMPEG_VERSION } from './install.ts'

const target = `${process.platform}-${process.arch}`
const build = FFMPEG_BUILDS[target]
if (build) {
  // Where src/main/ffmpeg.ts and electron-builder.yml look for it.
  const dir = join(import.meta.dirname, '../../vendor/ffmpeg', target)
  const isNew = await installBuild('ffmpeg', build, dir)
  console.log(`ffmpeg ${FFMPEG_VERSION} ${isNew ? 'installed' : 'is already'} in ${dir}`)
} else {
  console.warn(`There is no ffmpeg build for ${target}. Set FFMPEG_BIN to the path of one.`)
}
