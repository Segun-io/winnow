import { installBuild } from '../install-build.ts'
import { IMMICH_GO_FOLDER, IMMICH_GO_VERSION, immichGoBuild } from './install.ts'

if (!immichGoBuild) throw new Error(`There is no immich-go build recorded for ${process.platform}-${process.arch}.`)
const isNew = await installBuild('immich-go', immichGoBuild, IMMICH_GO_FOLDER)
console.log(`immich-go ${IMMICH_GO_VERSION} ${isNew ? 'installed' : 'is already'} in ${IMMICH_GO_FOLDER}`)
