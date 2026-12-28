import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { globSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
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
    const all = await membersOf(archive)
    const found = await readMembers(archive, all.filter(isLicense))
    for (const [member, bytes] of found) {
      const text = tidy(bytes)
      if (text) add(texts, text, `${name}: ${member.replace(/^(\.|[^/]+)\//, '')}`)
    }
    if (found.size > 0) continue
    const manifest = all.find((member) => /^[^/]+\/Cargo\.toml$/.test(member))
    without.push(manifest ? `${name} (Cargo.toml: ${await crateLicense(archive, manifest)})` : name)
  }
  const rest = without.length > 0 ? `These have no license file, only what their source code says:\n${lines(without)}\n\n` : ''
  return rest + format(texts)
}

const LONG_OUTPUT = { maxBuffer: 1 << 28 }

async function membersOf(archive: string): Promise<string[]> {
  return (await promisify(execFile)('tar', ['-tf', archive], LONG_OUTPUT)).stdout.split('\n').filter(Boolean)
}

/**
 * Only the regular files among `members`. A link isn't followed, because it can lead to any file of this computer: it is
 * left out, as is what is in a folder that is a link. `unpack` is what to look for them in, because tar is slow with a long
 * list of names.
 */
export async function readMembers(archive: string, members: string[], unpack = members): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>()
  if (members.length === 0) return found
  for (const member of [...members, ...unpack]) {
    if (isAbsolute(member) || member.split('/').includes('..')) throw new Error(`${archive} has a file outside of it: ${member}`)
  }
  const temporary = await mkdtemp(join(tmpdir(), 'winnow-licenses-'))
  try {
    const list = join(temporary, 'list')
    const files = join(temporary, 'files')
    await writeFile(list, unpack.map((member) => `${member}\0`).join(''))
    await mkdir(files)
    // With --null, tar takes each line as a name, also if it looks like an option.
    await promisify(execFile)('tar', ['-xf', archive, '-C', files, '--no-same-permissions', '--null', '-T', list], LONG_OUTPUT)
    const root = realpathSync(files)
    const folders = new Map<string, boolean>()
    const isReal = (folder: string) => {
      if (!folders.has(folder)) folders.set(folder, realpathSync(folder) === folder)
      return folders.get(folder)!
    }
    for (const member of members) {
      const file = join(root, member)
      if (!isReal(dirname(file)) || !lstatSync(file).isFile()) continue
      found.set(member, readFileSync(file))
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
  return found
}

/**
 * The copyright notices at the top of source files, for libraries whose license files don't have them. `folder` can also
 * be the start of the names of several.
 */
export async function copyrightsOf(archive: string, folder: string, mentions?: RegExp): Promise<string[]> {
  const all = await membersOf(archive)
  const inFolder = `${all[0]!.split('/')[0]}/${folder}`
  const members = all.filter(
    (member) => /\.(c|cc|cpp|cxx|h|hh|hpp|m|mm|rs|S|asm)$/.test(member) && !NOT_BUILT.test(member) && member.startsWith(inFolder),
  )
  const depth = inFolder.replace(/\/$/, '').split('/').length
  const folders = new Set(members.map((member) => member.split('/').slice(0, depth).join('/')))
  const notices = new Set<string>()
  for (const bytes of (await readMembers(archive, members, [...folders])).values()) {
    const text = decode(bytes).slice(0, 10_000)
    if (!mentions || mentions.test(text)) for (const notice of copyrightsIn(text)) notices.add(notice)
  }
  if (notices.size === 0) throw new Error(`Found no copyright notices in ${folder} of ${archive}`)
  return [...notices].sort()
}

export function copyrightsIn(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const notice = line.replace(/^[\s/*#;!-]+|[\s*/]+$/g, '').replace(/\s+/g, ' ')
    return /^(copyright|\(c\)|©).{0,16}?\b(19|20)\d\d\b/i.test(notice) ? [notice] : []
  })
}

const isLicense = (member: string) =>
  LICENSE_FILE.test(member) && !NOT_TEXT.test(member) && !NOT_BUILT.test(member)

async function crateLicense(archive: string, manifest: string): Promise<string> {
  const text = (await readMembers(archive, [manifest])).get(manifest)?.toString() ?? ''
  return /^license = "(.*)"$/m.exec(text)?.[1] ?? 'none'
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
    for (const file of files) add(texts, tidy(readFileSync(join(dir, file))), `${name}@${version} (${license}): ${basename(file)}`)
  }
  return format(texts)
}

function decode(bytes: Buffer): string {
  const utf8 = bytes.toString('utf8')
  // Some old ones aren't in UTF-8.
  return utf8.includes('\uFFFD') ? bytes.toString('latin1') : utf8
}

const tidy = (bytes: Buffer) => decode(bytes).replace(/\r\n?/g, '\n').replace(/[ \t\f]+$/gm, '').trim()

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
