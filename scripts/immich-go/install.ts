import { join } from 'node:path'
import type { Build } from '../install-build.ts'

export const IMMICH_GO_VERSION = '0.32.0'

const RELEASE = `https://github.com/simulot/immich-go/releases/download/v${IMMICH_GO_VERSION}`

/**
 * By `process.platform` and `process.arch`, with the checksums that the release lists. immich-go is under the AGPL. It is
 * only run, as a separate program, by the round trip: it is neither committed nor shipped with the app.
 */
export const IMMICH_GO_BUILDS: Partial<Record<string, Build>> = {
  'darwin-arm64': {
    url: `${RELEASE}/immich-go_Darwin_arm64.tar.gz`,
    sha256: '0c1ce06932a21a738d9adaf2ddafdbf654113fc2791d31b6d2ea0044928e2f43',
    folder: '',
    files: ['immich-go'],
  },
  'win32-x64': {
    url: `${RELEASE}/immich-go_Windows_x86_64.zip`,
    sha256: '37326f95d6654f7f67a5fde3263e96aa8f9cf288dcbb9a2164aafae0aaa144af',
    folder: '',
    files: ['immich-go.exe'],
  },
  'linux-x64': {
    url: `${RELEASE}/immich-go_Linux_x86_64.tar.gz`,
    sha256: '6e2ad86bafdadb9466d6515de7cb882726c0aea1a21d51164dff361d7d480a97',
    folder: '',
    files: ['immich-go'],
  },
}

const target = `${process.platform}-${process.arch}`

export const immichGoBuild = IMMICH_GO_BUILDS[target]
export const IMMICH_GO_FOLDER = join(import.meta.dirname, '../../vendor/immich-go', target)
export const IMMICH_GO = join(IMMICH_GO_FOLDER, process.platform === 'win32' ? 'immich-go.exe' : 'immich-go')
