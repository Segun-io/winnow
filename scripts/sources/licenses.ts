import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { globSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'

const LICENSE_FILE = /(^|\/)((un)?licen[sc]e|copying|copyright|notice|patents|ftl\.txt|(l|a)?gpl)[^/]*$/i
/** Code that is about licenses, or pages of a manual. */
const NOT_TEXT = /\.(c|cc|cpp|h|hpp|py|rs|js|ts|sh|cmake|build|rst|svg|png|xml|html|json|toml|yml|yaml|tmpl|in|spdx)$/i

/** Folders of what isn't built into anything. */
const NOT_BUILT = /(^|\/)(tests?|testing|testdata|demos?|examples?|samples|benchmarks?|fuzz(ing)?|java|android|xcode[^/]*)\//i

/** A license text, and everything that has exactly this one. */
type Texts = Map<string, { text: string; from: string[] }>

/** The license files in all archives of a folder that collect.ts made, as one text. */
export async function licensesOfSources(dir: string): Promise<string> {
  const texts: Texts = new Map()
  const without: string[] = []
  for (const archive of globSync(`${dir}/**/*.{tar.*,crate}`).sort()) {
    const name = relative(dir, archive)
    const temporary = await mkdtemp(join(tmpdir(), 'winnow-licenses-'))
    try {
      const { stdout } = await promisify(execFile)('tar', ['-tf', archive], { maxBuffer: 1 << 28 })
      const all = stdout.split('\n')
      const members = all.filter((member) => isLicense(member))
      if (members.length === 0) {
        const manifest = all.find((member) => /^[^/]+\/Cargo\.toml$/.test(member))
        without.push(manifest ? `${name} (Cargo.toml: ${await crateLicense(archive, manifest)})` : name)
        continue
      }
      const list = join(temporary, 'list')
      await writeFile(list, members.join('\n'))
      const files = join(temporary, 'files')
      await mkdir(files)
      await promisify(execFile)('tar', ['-xf', archive, '-C', files, '-T', list])
      for (const member of members) {
        // A link to one of the others, or to nothing.
        const text = read(join(files, member))
        if (text) add(texts, text, `${name}: ${member.replace(/^(\.|[^/]+)\//, '')}`)
      }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
  const rest = without.length > 0 ? `These have no license file, only what their source code says:\n${lines(without)}\n\n` : ''
  return rest + format(texts)
}

const isLicense = (member: string) =>
  LICENSE_FILE.test(member) && !NOT_TEXT.test(member) && !NOT_BUILT.test(member)

async function crateLicense(archive: string, manifest: string): Promise<string> {
  const { stdout } = await promisify(execFile)('tar', ['-xOf', archive, manifest])
  return /^license = "(.*)"$/m.exec(stdout)?.[1] ?? 'none'
}

/** The npm packages in the app, with their licenses: what package.json depends on and what is bundled into the window. */
export const BUNDLED = ['react', 'react-dom', '@tanstack/react-virtual']

export interface NpmPackage {
  name: string
  version: string
  license: string
  dir: string
}

/** Without the packages with sharp's binaries, of which each platform has others. */
export function shippedPackages(root: string): NpmPackage[] {
  const packages = new Map<string, NpmPackage>()
  const visit = (name: string, from: string) => {
    if (name.startsWith('@img/sharp-')) return
    const dir = packageDir(name, from)
    const info = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      version: string
      license: string
      dependencies?: Record<string, string>
    }
    const id = `${name}@${info.version}`
    if (packages.has(id)) return
    packages.set(id, { name, version: info.version, license: info.license, dir })
    for (const dependency of Object.keys(info.dependencies ?? {})) visit(dependency, dir)
  }
  const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  for (const name of [...Object.keys(dependencies), ...BUNDLED]) visit(name, root)
  return [...packages.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** Not every package lets its package.json be resolved. */
function packageDir(name: string, from: string): string {
  const paths = createRequire(join(from, 'package.json')).resolve.paths(name) ?? []
  const [found] = globSync(paths.map((path) => join(path, name, 'package.json')))
  if (!found) throw new Error(`${name} isn't installed for ${from}`)
  return dirname(realpathSync(found))
}

export function licensesOfPackages(packages: NpmPackage[]): string {
  const texts: Texts = new Map()
  for (const { name, version, license, dir } of packages) {
    const files = globSync('{LICENSE,LICENCE,license}*', { cwd: dir })
    if (files.length === 0) throw new Error(`${name} has no license file`)
    for (const file of files) add(texts, read(join(dir, file))!, `${name}@${version} (${license}): ${basename(file)}`)
  }
  return format(texts)
}

function read(file: string): string | null {
  try {
    const bytes = readFileSync(file)
    // Some old ones aren't in UTF-8.
    const utf8 = bytes.toString('utf8')
    const text = utf8.includes('\uFFFD') ? bytes.toString('latin1') : utf8
    return text.replace(/\r\n?/g, '\n').replace(/[ \t\f]+$/gm, '').trim()
  } catch {
    return null
  }
}

function add(texts: Texts, text: string, from: string): void {
  const key = createHash('sha256').update(text.replace(/\s+/g, ' ')).digest('hex')
  const same = texts.get(key)
  if (same) same.from.push(from)
  else texts.set(key, { text, from: [from] })
}

const lines = (items: string[]) => items.map((item) => `  ${item}`).join('\n')

function format(texts: Texts): string {
  const line = '='.repeat(80)
  return [...texts.values()].map(({ text, from }) => `${line}\n${lines(from)}\n${line}\n\n${text}\n`).join('\n\n')
}
