import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { collect } from './collect.ts'
import { SOURCES } from './sources.ts'

const [name, out = 'dist/source'] = process.argv.slice(2)
const set = SOURCES[name ?? '']
if (!name || !set) {
  console.error(`Usage: pnpm sources <${Object.keys(SOURCES).join('|')}> [folder]`)
  process.exit(1)
}
const title = `winnow-source-${name}`
const dir = join(resolve(out), title)
await collect(set, dir)
await rm(`${dir}.tar`, { force: true })
// Its parts are compressed already.
await promisify(execFile)('tar', ['-cf', `${dir}.tar`, '-C', resolve(out), title])
console.log(`${dir}.tar`)
