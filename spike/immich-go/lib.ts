// Spike #5, throwaway: shared helpers for the immich-go experiments. Never merged into main.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

export type Kind = 'google-takeout' | 'icloud' | 'folder'

export interface ExpectedItem {
  sha1: string
  type: 'photo' | 'video'
  capturedAt: string
  flags: string[]
  albums: { source: string; title: string }[]
  group: string | null
  locations: { source: string; path: string }[]
}

export interface Expected {
  sources: { name: string; kind: Kind; mediaFiles: number }[]
  items: ExpectedItem[]
}

export const SUBCOMMAND: Record<Kind, string> = {
  'google-takeout': 'from-google-photos',
  icloud: 'from-icloud',
  folder: 'from-folder',
}

/** The flags under test. Winnow has already decided what is in the folder, so immich-go must not filter again. */
export const FLAGS: Record<Kind, string[]> = {
  'google-takeout': ['--include-unmatched', '--include-trashed'],
  // One task at a time: with more, the iCloud reader loses a CSV date or an album at random (a lost update in v0.32.0).
  icloud: [process.env.ICLOUD_RACE ? '--concurrent-tasks=12' : '--concurrent-tasks=1'],
  folder: [],
}

export function readExpected(fixtures: string): Expected {
  return JSON.parse(readFileSync(join(fixtures, 'expected.json'), 'utf8')) as Expected
}

/** Files under `dir`, relative, with forward slashes, sorted. */
export function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll(sep, '/'))
    .sort()
}

export function sha1(file: string): string {
  return createHash('sha1').update(readFileSync(file)).digest('hex')
}

/** A copy of `source` made of hard links, so file times are the source's, without the files `skip` accepts. */
export function linkTree(source: string, target: string, skip: (path: string) => boolean = () => false): void {
  rmSync(target, { recursive: true, force: true })
  for (const path of listFiles(source)) {
    if (skip(path)) continue
    mkdirSync(dirname(join(target, path)), { recursive: true })
    linkSync(join(source, path), join(target, path))
  }
}

export interface ArchiveRun {
  /** What immich-go wrote for each archived media file. Two files with one content give two entries. */
  assets: ArchivedAsset[]
  warnings: string[]
  errors: string[]
}

export interface ArchivedAsset {
  sha1: string
  /** `YYYY/YYYY-MM` or `no-date`: the only place `archive` shows a date for a file without application metadata. */
  folder: string
  /** The `.JSON` immich-go wrote next to it, without `software`, dates as UTC instants, albums sorted. */
  json: Record<string, unknown> | null
  /** The sha1 of the `.XMP` immich-go copied next to it. */
  xmp: string | null
}

/** Runs `immich-go archive` (no server involved) and reads back what it wrote. */
export function archive(immichGo: string, kind: Kind, input: string, output: string, flags = FLAGS[kind]): ArchiveRun {
  rmSync(output, { recursive: true, force: true })
  const log = `${output}.log`
  rmSync(log, { force: true })
  const args = ['archive', SUBCOMMAND[kind], ...flags, `--write-to-folder=${output}`, `--log-file=${log}`, input]
  // TZ only changes how the same instants are printed; pinned so the logs read the same everywhere.
  execFileSync(immichGo, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TZ: 'UTC' } })
  const lines = readFileSync(log, 'utf8').split('\n')
  const level = (name: string) => lines.filter((line) => line.includes(` ${name} `)).map((line) => line.slice(20))
  return { assets: readArchive(output), warnings: level('WRN'), errors: level('ERR') }
}

function readArchive(dir: string): ArchivedAsset[] {
  const files = listFiles(dir)
  const sidecars = new Set(files.filter((path) => /\.(JSON|XMP)$/.test(path)))
  return files
    .filter((path) => !sidecars.has(path))
    .map((path) => ({
      sha1: sha1(join(dir, path)),
      folder: dirname(path),
      json: sidecars.has(`${path}.JSON`) ? normalize(JSON.parse(readFileSync(join(dir, `${path}.JSON`), 'utf8'))) : null,
      xmp: sidecars.has(`${path}.XMP`) ? sha1(join(dir, `${path}.XMP`)) : null,
    }))
    .sort((a, b) => a.sha1.localeCompare(b.sha1))
}

function normalize(json: Record<string, unknown>): Record<string, unknown> {
  const { software: _software, ...rest } = json
  for (const key of ['dateTaken', 'fileDate']) {
    if (typeof rest[key] === 'string') rest[key] = new Date(rest[key]).toISOString()
  }
  if (Array.isArray(rest.albums)) {
    rest.albums = (rest.albums as { title: string }[]).map(({ title }) => title).sort()
  }
  return Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)))
}

/** The units a decision applies to: an item alone, or every item of a group. */
export function decisionUnits(expected: Expected, source: string): ExpectedItem[][] {
  const units = new Map<string, ExpectedItem[]>()
  for (const item of expected.items) {
    if (!item.locations.some((location) => location.source === source)) continue
    const key = item.group ?? item.sha1
    units.set(key, [...(units.get(key) ?? []), item])
  }
  return [...units.values()]
}

/** Every path, relative to the source, that holds one of these items. */
export function pathsOf(items: ExpectedItem[], source: string): Set<string> {
  return new Set(
    items.flatMap((item) => item.locations.filter((location) => location.source === source).map(({ path }) => path)),
  )
}

/** The differences between what immich-go reports for a curated copy and for the full source without `removed`. */
export function compare(full: ArchivedAsset[], curated: ArchivedAsset[], removed: Set<string>): string[] {
  const want = full.filter((asset) => !removed.has(asset.sha1)).map((asset) => JSON.stringify(asset))
  const got = curated.map((asset) => JSON.stringify(asset))
  return [
    ...want.filter((asset) => !got.includes(asset)).map((asset) => `missing or changed: ${asset}`),
    ...got.filter((asset) => !want.includes(asset)).map((asset) => `unexpected: ${asset}`),
  ]
}

/** A small seeded generator, so a failing subset can be reproduced. */
export function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function mtime(file: string): number {
  return statSync(file).mtimeMs
}
