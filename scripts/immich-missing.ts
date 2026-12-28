// `pnpm immich-missing <export folder>`: which of the staged files are not in Immich, after the commands in `IMPORT.md`
// have run. This is the only part of Winnow that talks to a server. It is not in the app, runs only when the user starts
// it, and only reads: both requests need no more than a key that can read.
//
// An error of `fetch` can have the API key or the address in its message, so only its code is ever shown.
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseCsv } from '../src/main/csv.ts'
import { MANIFEST } from '../src/main/import-guide.ts'

const LIST = 'not-in-immich.txt'
const REQUESTS_AT_ONCE = 8
const TIMEOUT_MS = 60_000
/** One checksum matches a few assets at most, so a server with more pages than this would likely never end. */
const MAX_PAGES = 20

type State = 'present' | 'missing' | 'trashed'
interface StagedFile {
  /** SHA-1 as Immich writes it, in base64. */
  checksum: string
  /** Relative to the export folder, with forward slashes. */
  path: string
}

/** What went wrong, in a line for the user. */
class Failure extends Error {}

try {
  await run(process.argv[2])
} catch (error) {
  if (!(error instanceof Failure)) throw error
  console.error(`${error.message} No list was written.`)
  process.exitCode = 1
}

async function run(folder: string | undefined): Promise<void> {
  if (!folder) throw new Failure('Usage: pnpm immich-missing <export folder>.')
  const ask = connect(process.env.IMMICH_URL, process.env.IMMICH_API_KEY)
  const files = await stagedFiles(join(folder, MANIFEST))
  const states = await statesOf([...new Set(files.map(({ checksum }) => checksum))], ask)

  const count = (state: State) => [...states.values()].filter((other) => other === state).length
  const paths = (state: State) => files.filter(({ checksum }) => states.get(checksum) === state).map(({ path }) => path)
  const list = resolve(folder, LIST)
  const missing = paths('missing')
  const trashed = paths('trashed')
  if ([...missing, ...trashed].some((path) => /[\r\n]/.test(path))) {
    throw new Failure('A path to report contains a line break. Rename the file or folder and export again.')
  }
  const lines = ['# Missing from Immich', ...missing, '# In the trash of Immich', ...trashed]
  await writeList(list, `${lines.join('\n')}\n`)
  console.log(`Staged photos and videos: ${states.size}`)
  console.log(`  in Immich: ${count('present')}`)
  console.log(`  missing: ${count('missing')}`)
  console.log(`  in the trash of Immich: ${count('trashed')}`)
  console.log(`The files that are missing or in the trash are listed in ${list}`)
}

async function writeList(list: string, contents: string): Promise<void> {
  let temporary: string | undefined
  try {
    temporary = await mkdtemp(join(dirname(list), `.${LIST}-`))
    const file = join(temporary, LIST)
    await writeFile(file, contents, { flag: 'wx', mode: 0o600 })
    // Replace the directory entry without following a symlink or modifying a hard link's target.
    await rename(file, list)
  } catch (error) {
    throw new Failure(`${list} can’t be written (${(error as NodeJS.ErrnoException).code}).`)
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
}

/** Every location of what was exported. */
async function stagedFiles(manifest: string): Promise<StagedFile[]> {
  const text = await readFile(manifest, 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw new Failure(`${manifest} can’t be read (${error.code}). Is this the folder that Winnow exported to?`)
  })
  const { rows, isDamaged } = parseCsv(text)
  const [header = [], ...files] = rows
  const [hash, folder, path, exported] = ['hash', 'folder', 'path', 'exported'].map((name) => header.indexOf(name)) as [number, number, number, number]
  const isWhole = (row: string[]) =>
    row.length === header.length && /^[0-9a-f]{40}$/.test(row[hash]!) && ['yes', 'no'].includes(row[exported]!)
  if (isDamaged || [hash, folder, path, exported].includes(-1) || !files.every(isWhole)) {
    throw new Failure(`${manifest} was changed, or is from an older version of Winnow. Export again to an empty folder.`)
  }
  return files
    .filter((row) => row[exported] === 'yes')
    .map((row) => ({ checksum: Buffer.from(row[hash]!, 'hex').toString('base64'), path: `${row[folder]}/${row[path]}` }))
}

type Ask = (path: string, search?: object) => Promise<unknown>

/** Sends requests to the server, with a body for those that search. */
function connect(address: string | undefined, key: string | undefined): Ask {
  if (!address || !key) throw new Failure('Set IMMICH_URL to the address of your Immich, and IMMICH_API_KEY to an API key.')
  const url = URL.parse(address)
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Failure('IMMICH_URL has to be an address like https://immich.example.com, without a user name or password.')
  }
  const api = `${url.origin}${url.pathname.replace(/(\/api)?\/*$/, '')}/api`
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Failure('IMMICH_API_KEY has a character in it that no API key has.')

  return async (path, search) => {
    let status: number
    let answer: string
    try {
      const response = await fetch(`${api}${path}`, {
        method: search ? 'POST' : 'GET',
        headers: { 'x-api-key': key, accept: 'application/json', ...(search && { 'content-type': 'application/json' }) },
        body: search && JSON.stringify(search),
        // Following one could give the key to another server.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = response.status
      answer = await response.text()
    } catch (error) {
      const { name, cause } = error as Error & { cause?: NodeJS.ErrnoException }
      throw new Failure(`Immich can’t be reached at IMMICH_URL (${cause?.code ?? name}).`)
    }
    if (status === 401) throw new Failure('Immich refused the API key.')
    if (status === 403) throw new Failure('The API key lacks a permission. It needs asset.read and user.read.')
    if (status >= 300 && status < 400) throw new Failure('IMMICH_URL leads to another address. Set it to that one.')
    if (status !== 200) throw new Failure(`Immich answered with an error (${status}).`)
    try {
      return JSON.parse(answer) as unknown
    } catch {
      throw new Failure('What answers at IMMICH_URL is not Immich.')
    }
  }
}

interface Asset {
  checksum: string
  ownerId: string
  isTrashed: boolean
}

async function statesOf(checksums: string[], ask: Ask): Promise<Map<string, State>> {
  const user = (await ask('/users/me')) as { id?: unknown } | null
  if (typeof user?.id !== 'string') throw new Failure('What answers at IMMICH_URL is not Immich.')

  const states = new Map<string, State>()
  const waiting = [...checksums]
  const showProgress = process.stderr.isTTY
  let finished = false

  const stateOf = async (checksum: string): Promise<State> => {
    let state: State = 'missing'
    let page = 1
    while (!finished) {
      const search = { checksum, withDeleted: true, ...(page > 1 && { page }) }
      const answer = (await ask('/search/metadata', search)) as { assets?: { items?: Asset[]; nextPage?: unknown } } | null
      const assets = answer?.assets?.items
      // A version that doesn't know this filter would answer with any assets.
      if (!Array.isArray(assets) || !assets.every((asset) => asset?.checksum === checksum && typeof asset.isTrashed === 'boolean')) {
        throw new Failure('This version of Immich can’t be searched by checksum the way this script does it.')
      }
      // Immich also finds those of a partner, which don't count.
      const own = assets.filter(({ ownerId }) => ownerId === user.id)
      if (own.some(({ isTrashed }) => !isTrashed)) return 'present'
      if (own.length > 0) state = 'trashed'

      const nextPage = answer?.assets?.nextPage
      if (nextPage === null) break
      if (nextPage !== String(page + 1)) throw new Failure('Invalid page number in the Immich search results.')
      if (page === MAX_PAGES) throw new Failure(`Immich answered a search with more than ${MAX_PAGES} pages.`)
      page += 1
    }
    return state
  }

  const work = async () => {
    for (let checksum = waiting.pop(); checksum !== undefined; checksum = waiting.pop()) {
      const state = await stateOf(checksum)
      if (finished) return
      states.set(checksum, state)
      if (showProgress) process.stderr.write(`\rChecked ${states.size} of ${checksums.length}`)
    }
  }
  try {
    await Promise.all(Array.from({ length: REQUESTS_AT_ONCE }, work))
  } finally {
    finished = true
    if (showProgress && states.size > 0) process.stderr.write('\n')
  }
  return states
}
