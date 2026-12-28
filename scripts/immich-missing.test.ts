// Runs the script as the user does, on an export of the fixtures, with a stand-in for Immich on this computer.
import { execFile } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { Expected, ExpectedItem } from './fixtures/expected.ts'
import { generateFixtures } from './fixtures/generate.ts'
import { curate } from './round-trip/curate'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const KEY = 'secret-key-of-the-user'
const ME = 'me'
let output: string
let list: string
let manifest: string
let expected: Expected
/** The items that are exported, going by `expected.json`. */
let staged: ExpectedItem[]

/** What the stand-in holds. */
let assets: { checksum: string; ownerId: string; isTrashed: boolean }[]
let requests: { method: string; url: string; body: string }[]
let server: Server
let url: string

beforeAll(async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'winnow-immich-missing-')))
  const fixtures = join(root, 'fixtures')
  ;({ expected } = await generateFixtures(fixtures))
  const discarded = 'takeout-1/Takeout/Google Photos/Photos from 2020/IMG_2010.jpg'
  output = join(root, 'output')
  list = join(output, 'not-in-immich.txt')
  await curate({
    sources: expected.sources.map(({ name }) => join(fixtures, name)),
    decisions: { discarded: [discarded], unreviewed: [] },
    project: join(root, 'project'),
    output,
    includeSourceExcluded: false,
  })
  manifest = readFileSync(join(output, 'winnow-manifest.csv'), 'utf8')
  const isExcluded = ({ flags }: ExpectedItem) => flags.some((flag) => ['trashed', 'partner-shared', 'hidden', 'deleted'].includes(flag))
  staged = expected.items.filter((item) => !isExcluded(item) && !pathsOf([item]).includes(discarded))
  return () => rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

beforeEach(async () => {
  assets = staged.map((item) => assetOf(item))
  requests = []
  url = await serve(immich)
})

afterEach(() => {
  server.close()
  rmSync(list, { force: true })
  writeFileSync(join(output, 'winnow-manifest.csv'), manifest)
})

const checksumOf = ({ sha1 }: ExpectedItem) => Buffer.from(sha1, 'hex').toString('base64')
const assetOf = (item: ExpectedItem, isTrashed = false, ownerId = ME) => ({ checksum: checksumOf(item), ownerId, isTrashed })
const pathsOf = (items: ExpectedItem[]) => items.flatMap(({ locations }) => locations.map(({ source, path }) => `${source}/${path}`))

async function serve(listener: RequestListener): Promise<string> {
  server?.close()
  server = createServer(listener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Answers like Immich v4.0.1, as far as the script asks. */
const immich: RequestListener = (request, response) => {
  let body = ''
  request.on('data', (chunk: Buffer) => (body += chunk.toString()))
  request.on('end', () => {
    const { method, url } = request as { method: string; url: string }
    requests.push({ method, url, body })
    const answer = (status: number, json: object) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))
    if (request.headers['x-api-key'] !== KEY) return answer(401, { message: 'Invalid API key' })
    if (method === 'GET' && url === '/api/users/me') return answer(200, { id: ME })
    if (method !== 'POST' || url !== '/api/search/metadata') return answer(404, {})
    const { checksum, withDeleted, page = 1 } = JSON.parse(body) as { checksum?: string; withDeleted?: boolean; page?: number }
    const items = assets.filter((asset) => (!checksum || asset.checksum === checksum) && (withDeleted || !asset.isTrashed))
    const pageSize = 250
    const end = page * pageSize
    answer(200, { assets: { items: items.slice(end - pageSize, end), nextPage: end < items.length ? String(page + 1) : null } })
  })
}

function run(env: Record<string, string> = {}, folder = output, terminal = false): Promise<{ code: number; stdout: string; stderr: string }> {
  // Exercise terminal progress with pipes on every platform, without requiring a pseudo-terminal.
  const args = terminal ? ['--import', "data:text/javascript,Object.defineProperty(process.stderr, 'isTTY', {value: true})"] : []
  const options = {
    // An older Node 24 warns that it runs TypeScript.
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning', IMMICH_URL: url, IMMICH_API_KEY: KEY, ...env },
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [...args, join(import.meta.dirname, 'immich-missing.ts'), folder], options, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code as number) : 0, stdout, stderr }),
    )
  })
}

const report = (present: number, missing: number, trashed: number) => `Staged photos and videos: ${staged.length}
  in Immich: ${present}
  missing: ${missing}
  in the trash of Immich: ${trashed}
The files that are missing or in the trash are listed in ${list}
`

/** The paths under each heading, sorted, as their order doesn't matter. */
function readList(): { missing: string[]; trashed: string[] } {
  const lines = readFileSync(list, 'utf8').trimEnd().split('\n')
  const trash = lines.indexOf('# In the trash of Immich')
  expect(lines[0]).toBe('# Missing from Immich')
  expect(trash).toBeGreaterThan(0)
  return { missing: lines.slice(1, trash).sort(), trashed: lines.slice(trash + 1).sort() }
}

test('counts and lists what is missing or in the trash, only reads, and never shows the key', async () => {
  // Among them one that is in several places.
  const several = staged.find(({ locations }) => locations.length > 1)!
  const [first, second, third] = staged.filter((item) => item !== several) as [ExpectedItem, ExpectedItem, ExpectedItem]
  const missing = [several, first]
  const trashed = [second, third]
  assets = staged.filter((item) => !missing.includes(item)).map((item) => assetOf(item, trashed.includes(item)))

  const { code, stdout, stderr } = await run()
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: report(staged.length - 4, 2, 2), stderr: '' })
  expect(readList()).toEqual({ missing: pathsOf(missing).sort(), trashed: pathsOf(trashed).sort() })
  for (const path of [...readList().missing, ...readList().trashed]) expect(existsSync(join(output, path)), path).toBe(true)
  expect(stdout + readFileSync(list, 'utf8')).not.toContain(KEY)

  // Nothing else: Immich would upload, change or delete with other requests.
  const searches = staged.map((item) => ({ method: 'POST', url: '/api/search/metadata', body: JSON.stringify({ checksum: checksumOf(item), withDeleted: true }) }))
  const sorted = (list: typeof requests) => list.map((request) => JSON.stringify(request)).sort()
  expect(sorted(requests)).toEqual(sorted([{ method: 'GET', url: '/api/users/me', body: '' }, ...searches]))
})

test('a staged item in the trash of Immich is not present', async () => {
  const [item, ...others] = staged as [ExpectedItem, ...ExpectedItem[]]
  assets = [assetOf(item, true), ...others.map((other) => assetOf(other))]
  expect(await run()).toMatchObject({ code: 0, stdout: report(staged.length - 1, 0, 1) })
  expect(readList()).toEqual({ missing: [], trashed: pathsOf([item]).sort() })
})

test('what only a partner has in Immich is missing', async () => {
  const [item] = staged as [ExpectedItem]
  assets = staged.map((other) => assetOf(other, false, other === item ? 'partner' : ME))
  expect(await run()).toMatchObject({ code: 0, stdout: report(staged.length - 1, 1, 0) })
  expect(readList()).toEqual({ missing: pathsOf([item]).sort(), trashed: [] })
})

test('checks later pages for owned assets and prefers an active match over a trashed one', async () => {
  const [present, trashed, missing, ...others] = staged as [ExpectedItem, ExpectedItem, ExpectedItem, ...ExpectedItem[]]
  const partnerCopies = (item: ExpectedItem, count: number) => Array.from({ length: count }, () => assetOf(item, false, 'partner'))
  assets = [
    assetOf(present, true), ...partnerCopies(present, 249), assetOf(present),
    ...partnerCopies(trashed, 500), assetOf(trashed, true),
    ...partnerCopies(missing, 251),
    ...others.map((item) => assetOf(item)),
  ]
  expect(await run()).toMatchObject({ code: 0, stdout: report(staged.length - 2, 1, 1) })
  expect(readList()).toEqual({ missing: pathsOf([missing]).sort(), trashed: pathsOf([trashed]).sort() })
})

test('fails if the server repeats a page number', async () => {
  url = await serve((request, response) => {
    if (request.method === 'GET') return immich(request, response)
    request.resume()
    response.end(JSON.stringify({ assets: { items: [], nextPage: '2' } }))
  })
  await expectFailure('Invalid page number in the Immich search results')
})

test('fails if the server always has another page', async () => {
  const pages = new Map<string, number>()
  url = await serve((request, response) => {
    if (request.method === 'GET') return immich(request, response)
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      const { checksum, page = 1 } = JSON.parse(body) as { checksum: string; page?: number }
      pages.set(checksum, (pages.get(checksum) ?? 0) + 1)
      response.end(JSON.stringify({ assets: { items: [], nextPage: String(page + 1) } }))
    })
  })
  await expectFailure('Immich answered a search with more than 20 pages')
  expect(Math.max(...pages.values())).toBe(20)
  // It gives up on the first one, so only those asked at the same time were searched.
  expect(pages.size).toBeLessThanOrEqual(8)
})

test('replaces the list of the last run, and takes the address of the API too', async () => {
  assets = []
  await run()
  expect(readList().missing).toEqual(pathsOf(staged).sort())
  assets = staged.map((item) => assetOf(item))
  expect(await run({ IMMICH_URL: `${url}/api/` })).toMatchObject({ code: 0, stdout: report(staged.length, 0, 0) })
  expect(readList()).toEqual({ missing: [], trashed: [] })
})

test.each([
  { name: 'hard link', link: linkSync },
  // Creating file symlinks on Windows can require Developer Mode or elevated privileges.
  ...(process.platform === 'win32' ? [] : [{ name: 'symbolic link', link: symlinkSync }]),
])('replaces a $name at the report path without writing to its target', async ({ link }) => {
  const target = join(output, 'other-file.txt')
  writeFileSync(target, 'keep these contents')
  try {
    link(target, list)
    expect(await run()).toMatchObject({ code: 0 })
    expect(readFileSync(target, 'utf8')).toBe('keep these contents')
    expect(readList()).toEqual({ missing: [], trashed: [] })
  } finally {
    rmSync(target)
  }
})

test.each(['\r', '\n'])('fails if a missing path contains the line break %j', async (lineBreak) => {
  const [item] = staged as [ExpectedItem]
  writeFileSync(join(output, 'winnow-manifest.csv'), `hash,folder,path,exported\n${item.sha1},staged,"one${lineBreak}two.jpg",yes\n`)
  assets = []
  await expectFailure('A path to report contains a line break')
})

/** Expects one line with this text, no list, and no key. */
async function expectFailure(message: string, env?: Record<string, string>, folder?: string, terminal = false) {
  const { code, stdout, stderr } = await run(env, folder, terminal)
  expect({ code, stdout }).toEqual({ code: 1, stdout: '' })
  expect(stderr).toMatch(/^[^\n]+\n$/)
  expect(stderr).toContain(message)
  expect(stderr).not.toContain(KEY)
  expect(existsSync(list)).toBe(false)
}

test('fails if Immich can’t be reached', async () => {
  await new Promise((resolve) => server.close(resolve))
  await expectFailure('Immich can’t be reached at IMMICH_URL (ECONNREFUSED)')
})

test('fails if the key is refused, or can’t be one', async () => {
  await expectFailure('Immich refused the API key', { IMMICH_API_KEY: 'another' })
  // `fetch` would show this one in its message.
  await expectFailure('IMMICH_API_KEY has a character', { IMMICH_API_KEY: `${KEY}\n${KEY}` })
})

test('fails if the address or the key is not set, or the address is not one', async () => {
  await expectFailure('Set IMMICH_URL', { IMMICH_URL: '' })
  await expectFailure('Set IMMICH_URL', { IMMICH_API_KEY: '' })
  await expectFailure('IMMICH_URL has to be an address', { IMMICH_URL: 'immich.example.com' })
  expect(requests).toEqual([])
})

test.each([
  ['The API key lacks a permission', 403, '{}'],
  ['Immich answered with an error (500)', 500, '{}'],
  ['is not Immich', 200, '<html>'],
  ['is not Immich', 200, '{}'],
])('fails if the answer is not the one of Immich: %s, %d', async (message, status, body) => {
  url = await serve((_, response) => response.writeHead(status).end(body))
  await expectFailure(message)
})

test('fails if Immich stops answering halfway', async () => {
  url = await serve((request, response) => (requests.length < 5 ? immich(request, response) : request.socket.destroy()))
  await expectFailure('Immich can’t be reached')
})

test('prints a single error in a terminal when a search fails with other searches in flight', async () => {
  let refuse: (() => void) | undefined
  let refused = false
  url = await serve((request, response) => {
    if (request.method === 'GET') return immich(request, response)
    if (!refuse && !refused) {
      request.resume()
      refuse = () => response.writeHead(401).end()
      return
    }
    refuse?.()
    refuse = undefined
    refused = true
    setTimeout(() => immich(request, response), 250)
  })
  await expectFailure('Immich refused the API key', {}, output, true)
})

test('does not give the key to an address that it is redirected to', async () => {
  const immichServer = server
  const target = url
  server = undefined!
  url = await serve((request, response) => response.writeHead(302, { location: `${target}${request.url}` }).end())
  await expectFailure('leads to another address')
  expect(requests).toEqual([])
  immichServer.close()
})

test('fails if Immich ignores the checksum, which would make everything look present', async () => {
  url = await serve((request, response) => {
    if (request.method === 'GET') return immich(request, response)
    response.end(JSON.stringify({ assets: { items: assets } }))
  })
  await expectFailure('can’t be searched by checksum')
})

test('fails if there is no manifest, or not the one of an export', async () => {
  await expectFailure('can’t be read (ENOENT)', {}, join(output, 'takeout-1'))
  for (const text of ['', manifest.replace(',folder,', ',other,'), manifest.replace(/\n[0-9a-f]/, '\n'), `${manifest}"`]) {
    writeFileSync(join(output, 'winnow-manifest.csv'), text)
    await expectFailure('was changed, or is from an older version')
  }
  expect(requests).toEqual([])
})
