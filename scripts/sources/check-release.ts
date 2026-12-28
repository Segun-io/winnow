// Fails unless a folder has exactly the files that a release has to have: node check-release.ts <folder> <version>
import { checkFiles } from './collect.ts'
import { releaseFiles } from './sources.ts'

const [folder, version] = process.argv.slice(2)
if (!folder || !version) throw new Error('Usage: node scripts/sources/check-release.ts <folder> <version>')
await checkFiles(folder, releaseFiles(version))
console.log(`${folder} has all files of the release`)
