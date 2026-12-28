// Exports the fixtures and gives each source and its export to immich-go. It must see exactly what was staged, with the
// dates and albums that it sees in the whole source.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, test, vi } from 'vitest'
import type { Expected, ExpectedItem } from '../fixtures/expected.ts'
import { generateFixtures } from '../fixtures/generate.ts'
import { IMMICH_GO_FOLDER, immichGoBuild } from '../immich-go/install.ts'
import { isInstalled } from '../install-build.ts'
import { type Archive, archive, filesIn } from './archive'
import { compareArchives, compareFiles } from './compare'
import { curate, type Decisions, readDecisions } from './curate'

// Scans wait for disk writes, which can take long on Windows CI.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const canRun = immichGoBuild !== undefined && isInstalled(immichGoBuild, IMMICH_GO_FOLDER)
if (!canRun) {
  const message = 'The immich-go round trip can’t run, because immich-go is not installed.'
  if (process.env.CI) throw new Error(`${message} The workflow has to install it first.`)
  // Not `console.warn`, which Vitest only shows of tests that fail.
  writeSync(2, `\nSKIPPED: ${message} “pnpm round-trip” downloads and runs it.\n`)
}

const EXCLUDING = ['trashed', 'partner-shared', 'hidden', 'deleted']
let root: string
let fixtures: string
let expected: Expected
let decisions: Decisions
/** What immich-go makes of each whole source. */
const full = new Map<string, Archive>()

const groupOf = ({ group, sha1 }: ExpectedItem) => group ?? sha1
const isExcluded = ({ flags }: ExpectedItem) => flags.some((flag) => EXCLUDING.includes(flag))
const kindOf = (source: string) => expected.sources.find(({ name }) => name === source)!.kind

/** The items that must not be exported, going by `expected.json` and not by what Winnow says. */
function removedItems(includeSourceExcluded: boolean): ExpectedItem[] {
  const paths = new Set([...decisions.discarded, ...decisions.unreviewed])
  const isListed = ({ locations }: ExpectedItem) => locations.some(({ source, path }) => paths.has(`${source}/${path}`))
  const groups = new Set(expected.items.filter(isListed).map(groupOf))
  return expected.items.filter((item) => groups.has(groupOf(item)) || (!includeSourceExcluded && isExcluded(item)))
}

const newFolder = () => mkdtempSync(join(root, 'run-'))

/** What is wrong with the export of a source. */
async function check(source: string, exported: string, removed: ExpectedItem[]) {
  const names = new Map(
    expected.items.flatMap(({ sha1, locations }) => {
      const location = locations.find((location) => location.source === source)
      return location ? [[sha1, location.path]] : []
    }),
  )
  const paths = removed.flatMap(({ locations }) => locations).filter((location) => location.source === source)
  const curated = await archive(kindOf(source), exported, join(newFolder(), 'curated'))
  const nameOf = (hash: string) => names.get(hash) ?? `a file that is not in ${source}, with SHA-1 ${hash}`
  return {
    immichGo: compareArchives(full.get(source)!, curated, new Set(removed.map(({ sha1 }) => sha1)), nameOf),
    files: await compareFiles(join(fixtures, source), exported, new Set(paths.map(({ path }) => path))),
  }
}

describe.skipIf(!canRun)('immich-go round trip', () => {
  beforeAll(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'winnow-round-trip-')))
    fixtures = join(root, 'fixtures')
    ;({ expected } = await generateFixtures(fixtures))
    decisions = await readDecisions(join(import.meta.dirname, 'decisions.json'))
    for (const { name, kind } of expected.sources) {
      full.set(name, await archive(kind, join(fixtures, name), join(root, `full ${name}`)))
    }
    return () => rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  test('immich-go finds every photo and video of the whole sources', () => {
    for (const { name } of expected.sources) {
      const items = expected.items.filter(({ locations }) => locations.some(({ source }) => source === name))
      expect([...full.get(name)!.keys()].sort(), name).toEqual(items.map(({ sha1 }) => sha1).sort())
    }
  })

  /** Exports to a new folder, and returns that. */
  async function runExport(copyExports: boolean, includeSourceExcluded: boolean): Promise<string> {
    const [project, output] = [join(newFolder(), 'project'), join(newFolder(), 'output')]
    const sources = expected.sources.map(({ name }) => join(fixtures, name))
    await curate({ sources, decisions, project, output, includeSourceExcluded }, { copyExports })
    return output
  }

  test.each([
    { copyExports: false, includeSourceExcluded: false },
    { copyExports: true, includeSourceExcluded: false },
    { copyExports: true, includeSourceExcluded: true },
  ])('immich-go sees what is staged as in the whole source, and nothing else: %j', async ({ copyExports, includeSourceExcluded }) => {
    const output = await runExport(copyExports, includeSourceExcluded)
    const removed = removedItems(includeSourceExcluded)
    for (const { name } of expected.sources) {
      expect(await check(name, join(output, name), removed), name).toEqual({ immichGo: [], files: [] })
      // Otherwise it would prove little.
      const inSource = (items: ExpectedItem[]) => items.filter(({ locations }) => locations.some(({ source }) => source === name)).length
      expect(inSource(removed), name).toBeGreaterThan(0)
      expect(inSource(expected.items), name).toBeGreaterThan(inSource(removed))
    }
  })

  describe('fails for an export that is wrong', () => {
    let good: string
    beforeAll(async () => void (good = await runExport(true, false)))

    /** Breaks a copy of a source's export, and says what is wrong with it then. */
    async function checkBroken(source: string, breakIt: (exported: string) => Promise<void> | void) {
      const exported = join(newFolder(), source)
      cpSync(join(good, source), exported, { recursive: true, preserveTimestamps: true })
      expect(await check(source, exported, removedItems(false))).toEqual({ immichGo: [], files: [] })
      await breakIt(exported)
      return check(source, exported, removedItems(false))
    }
    /** Changes a text file, but not its time. */
    function edit(path: string, from: string, to: string): void {
      const [text, { atime, mtime }] = [readFileSync(path, 'utf8'), statSync(path)]
      expect(text).toContain(from)
      writeFileSync(path, text.replaceAll(from, to))
      utimesSync(path, atime, mtime)
    }
    async function remove(folder: string, pattern: RegExp): Promise<string[]> {
      const paths = (await filesIn(folder)).filter((path) => pattern.test(path))
      expect(paths).not.toEqual([])
      for (const path of paths) rmSync(join(folder, path))
      return paths.map((path) => `missing: ${path}`)
    }
    const containing = (...texts: string[]) => texts.map((text) => expect.stringContaining(text) as string)
    const PHOTOS = 'Takeout/Google Photos'

    test('a staged photo is missing', async () => {
      const { immichGo } = await checkBroken('takeout-1', async (exported) => void (await remove(exported, /IMG_2011\.jpg$/)))
      expect(immichGo).toEqual([`missing: ${PHOTOS}/Photos from 2020/IMG_2011.jpg`])
    })

    test.each([
      ['discarded', 'takeout-1', `${PHOTOS}/Photos from 2020/IMG_2010.jpg`],
      ['unreviewed', 'folder', '2023/Phone/trimmed.mov'],
      ['excluded by its source', 'icloud', 'Photos/IMG_0003.JPG'],
    ])('a photo or video that is %s is there', async (_, source, path) => {
      const { immichGo, files } = await checkBroken(source, (exported) => {
        cpSync(join(fixtures, source, path), join(exported, path), { preserveTimestamps: true })
      })
      expect(immichGo).toEqual([`extra: ${path}`])
      expect(files).toEqual([`extra: ${path}`])
    })

    test('a file has other content', async () => {
      const path = '2023/Phone/IMG_0103.HEIC'
      const { immichGo } = await checkBroken('folder', (exported) => {
        writeFileSync(join(exported, path), Buffer.concat([readFileSync(join(exported, path)), Buffer.of(0)]))
      })
      expect(immichGo).toEqual(containing('extra: a file that is not in folder', `missing: ${path}`))
    })

    test('a Takeout date is wrong', async () => {
      const { immichGo } = await checkBroken('takeout-2', (exported) => {
        edit(join(exported, PHOTOS, 'Photos from 2023/IMG_3001.jpg.supplemental-metadata.json'), '1676120400', '1676120401')
      })
      expect(immichGo).toEqual(containing(`changed: ${PHOTOS}/Photos from 2023/IMG_3001.jpg`))
      expect(immichGo[0]).toMatch(/was .*2023-02-11T13:00:00.* and is .*2023-02-11T13:00:01/)
    })

    test('a Takeout album has another title', async () => {
      const { immichGo } = await checkBroken('takeout-1', (exported) => edit(join(exported, PHOTOS, 'Best of/metadata.json'), 'Best of', 'Worst of'))
      expect(immichGo).toEqual(containing('IMG_2003.jpg'))
      expect(immichGo[0]).toMatch(/was .*"Best of".* and is .*"Worst of"/)
    })

    test('a photo is no longer in a Takeout album', async () => {
      const { immichGo } = await checkBroken('takeout-1', (exported) => rmSync(join(exported, PHOTOS, 'Best of/IMG_2003.jpg')))
      expect(immichGo).toEqual(containing('IMG_2003.jpg'))
    })

    test('the JSON files of a Takeout are missing', async () => {
      const { immichGo } = await checkBroken('takeout-1', async (exported) => void (await remove(exported, /\.json$/)))
      // All that is left, as the one photo without a JSON is not staged.
      const removed = removedItems(false)
      const staged = expected.items.filter((item) => !removed.includes(item) && item.locations.some(({ source }) => source === 'takeout-1'))
      expect(immichGo).toHaveLength(staged.length)
    })

    test('an iCloud date is wrong', async () => {
      const { immichGo } = await checkBroken('icloud', (exported) => edit(join(exported, 'Photos/Photo Details.csv'), '8:02 AM', '8:03 AM'))
      expect(immichGo).toEqual(containing('changed: Photos/IMG_0002.JPG'))
    })

    test('an iCloud album is missing, which immich-go does not show', async () => {
      let missing: string[] = []
      const problems = await checkBroken('icloud', async (exported) => void (missing = await remove(exported, /Coast\.csv$/)))
      expect(problems).toEqual({ immichGo: [], files: missing })
    })

    test('an XMP file is missing', async () => {
      const { immichGo } = await checkBroken('folder', async (exported) => void (await remove(exported, /\.xmp$/)))
      expect(immichGo).toEqual(containing('changed: 2022/Coast/lighthouse.jpg'))
    })

    test('a file has lost its time, which immich-go does not show', async () => {
      const problems = await checkBroken('folder', (exported) => utimesSync(join(exported, '2023/screenshot.png'), new Date(), new Date()))
      expect(problems).toEqual({ immichGo: [], files: ['other time: 2023/screenshot.png'] })
    })
  })
})
