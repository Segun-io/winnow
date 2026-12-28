import type { Build } from '../install-build.ts'

export const FFMPEG_VERSION = '9.1'

// Keeps the last build of each month for two years, so until November 2028.
const BTBN = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45'

/**
 * By `process.platform` and `process.arch`. Every URL has to keep serving the same bytes, and the macOS and Windows
 * builds are shipped with the app, so `ffmpeg -L` must not call them nonfree, and each release has to come with their
 * source code and that of every library in them: see scripts/sources/sources.ts. So a build has to say what it is made of.
 */
export const FFMPEG_BUILDS: Partial<Record<string, Build>> = {
  'darwin-arm64': {
    url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip',
    sha256: '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1',
    folder: '',
    files: ['ffmpeg'],
  },
  // The LGPL build, because the GPL one has libdvdcss, which breaks the copy protection of DVDs. With shared libraries,
  // because it starts about ten times faster than the static one.
  'win32-x64': {
    url: `${BTBN}/ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1.zip`,
    sha256: '6a8af335105d39a89a4314b03d913e5e2d37a54301ba3c88e9d4a02b04fdced7',
    folder: 'ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1/bin',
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
  // For development and CI only. The LGPL build, so that the tests use the encoders that the Windows one has.
  'linux-x64': {
    url: `${BTBN}/ffmpeg-n9.1-7-gb19b76de55-linux64-lgpl-9.1.tar.xz`,
    sha256: 'bf268ec74d429d326b1aabcce78012d463f383ada0a2d1c438f9343a753cb1d6',
    folder: 'ffmpeg-n9.1-7-gb19b76de55-linux64-lgpl-9.1/bin',
    files: ['ffmpeg'],
  },
}
