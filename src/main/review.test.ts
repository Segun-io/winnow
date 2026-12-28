import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Decision, Folder, Place, SeenItem } from '../shared/api'
import { hashFile } from './hash-file'
import { Project, type ProjectOptions } from './project'
import { decide, undo } from './review'

// Scans wait for disk writes, which can take long on Windows CI.
vi.setConfig({ testTimeout: 60_000 })

const ALL: Place = { kind: 'all' }
let root: string
let project: Project

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'winnow-review-'))
  mkdirSync(join(root, 'project'))
  project = await Project.create(join(root, 'project'))
})

afterEach(async () => {
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

async function reopen(options?: ProjectOptions): Promise<void> {
  await project.close()
  project = await Project.open(project.path, options)
}

function folder(name: string, files: Record<string, string>): string {
  const dir = join(root, name)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

async function scan(id: number): Promise<void> {
  project.scan(id)
  await vi.waitFor(async () => {
    const { sources } = await project.info()
    expect(sources.find((source) => source.id === id)!.scan.state).toBe('finished')
  }, 30_000)
}

async function addAndScan(path: string): Promise<number> {
  const id = await project.addSource(path)
  await scan(id)
  return id
}

/** The decisions by name. */
function decisions(place: Place = ALL): Record<string, Decision> {
  return Object.fromEntries(project.review(place).items.map(({ name, decision }) => [name, decision]))
}

const hashOf = (name: string) => project.review(ALL).items.find((item) => item.name === name)!.hash
const seen = (name: string): SeenItem => project.review(ALL).items.find((item) => item.name === name)!
const decideOn = (names: string[], decision: Decision) => decide(project.db, names.map(seen), decision)

test('undo takes back one action at a time, also after a restart, and only what it changed', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b', 'c.jpg': 'c' }))
  const hash = hashOf('b.jpg')
  decideOn(['b.jpg'], 'discarded')
  decideOn(['a.jpg', 'b.jpg', 'c.jpg'], 'staged')
  // Changes nothing, so there is nothing to undo either.
  expect(decideOn(['a.jpg'], 'staged')).toBe(false)
  expect(decideOn(['a.jpg', 'c.jpg'], 'unreviewed')).toBe(true)
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed', 'b.jpg': 'staged', 'c.jpg': 'unreviewed' })
  expect(project.review(ALL).counts).toEqual({ unreviewed: 2, staged: 1, discarded: 0 })

  await reopen()
  expect(undo(project.db)).toMatchObject({ decision: 'unreviewed', hashes: { length: 2 } })
  expect(decisions()).toEqual({ 'a.jpg': 'staged', 'b.jpg': 'staged', 'c.jpg': 'staged' })
  expect(undo(project.db)).toMatchObject({ decision: 'staged', hashes: { length: 3 } })
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed', 'b.jpg': 'discarded', 'c.jpg': 'unreviewed' })
  expect(undo(project.db)).toEqual({ decision: 'discarded', hashes: [hash], hidden: 0 })
  expect(undo(project.db)).toBeNull()
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed', 'b.jpg': 'unreviewed', 'c.jpg': 'unreviewed' })
  expect(project.db.prepare('SELECT count(*) FROM items WHERE decided_at IS NOT NULL').pluck().get()).toBe(0)
})

test('decides about all of the items or none', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a' }))
  const item = seen('a.jpg')
  expect(() => decide(project.db, [item, { ...item, hash: 'f'.repeat(40) }], 'staged')).toThrow('1 of the 2 selected items')
  expect(() => decide(project.db, [item], 'other' as Decision)).toThrow('CHECK')
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed' })
  expect(undo(project.db)).toBeNull()
})

test('decisions survive a rescan, another kind, a moved folder, and their source being removed and added again', async () => {
  const dir = folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b', 'live.jpg': 'still', 'live.mov': 'moving' })
  const id = await addAndScan(dir)
  const other = await addAndScan(folder('other', { 'copy.jpg': 'a', 'd.jpg': 'd' }))
  decideOn(['a.jpg', 'live.jpg'], 'staged')
  decideOn(['b.jpg'], 'discarded')
  const before = decisions()
  expect(before).toEqual({ 'a.jpg': 'staged', 'b.jpg': 'discarded', 'd.jpg': 'unreviewed', 'live.jpg': 'staged' })

  renameSync(join(dir, 'b.jpg'), join(dir, 'c.jpg'))
  await scan(id)
  const renamed = { 'a.jpg': 'staged', 'c.jpg': 'discarded', 'd.jpg': 'unreviewed', 'live.jpg': 'staged' }
  expect(decisions()).toEqual(renamed)
  project.updateSource(id, { kind: 'icloud' })
  await scan(id)
  expect(decisions()).toEqual(renamed)

  const moved = join(root, 'moved')
  renameSync(dir, moved)
  await project.repointSource(id, moved)
  await scan(id)
  expect(decisions()).toEqual(renamed)

  await project.removeSource(other)
  await project.removeSource(id)
  expect(decisions()).toEqual({})
  expect(project.review(ALL).counts).toEqual({ unreviewed: 0, staged: 0, discarded: 0 })
  await reopen()
  await addAndScan(moved)
  expect(decisions()).toEqual({ 'a.jpg': 'staged', 'c.jpg': 'discarded', 'live.jpg': 'staged' })
})

test('a group is decided as one, with what joins it later', async () => {
  const dir = folder('photos', { 'a.jpg': 'still' })
  const id = await addAndScan(dir)
  decideOn(['a.jpg'], 'staged')
  writeFileSync(join(dir, 'a.mov'), 'moving')
  await scan(id)
  const { items, counts } = project.review(ALL)
  expect(items).toMatchObject([{ name: 'a.jpg', type: 'photo', groupSize: 2, decision: 'staged' }])
  expect(counts).toEqual({ unreviewed: 0, staged: 1, discarded: 0 })
  /** Those that the export has to go by. */
  const all = () => project.db.prepare('SELECT decision FROM item_decisions').pluck().all()
  expect(all()).toEqual(['staged', 'staged'])

  decideOn(['a.jpg'], 'discarded')
  expect(all()).toEqual(['discarded', 'discarded'])
  expect(undo(project.db)).toEqual({ decision: 'discarded', hashes: [items[0]!.hash], hidden: 0 })
  expect(all()).toEqual(['staged', 'staged'])
  decideOn(['a.jpg'], 'unreviewed')
  expect(all()).toEqual(['unreviewed', 'unreviewed'])
})

test('nothing is decided about items that a scan has grouped otherwise since the user saw them', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'still', 'b.mp4': 'moving', 'c.jpg': 'other' }))
  decideOn(['b.mp4'], 'staged')
  const each = () => project.db.prepare('SELECT decision FROM items ORDER BY id').pluck().all()
  const before = each()
  const shown = [seen('a.jpg'), seen('c.jpg')]

  // The one that was staged is now in the group of one that was selected.
  const pair = await addAndScan(folder('pair', { 'live.jpg': 'still', 'live.mp4': 'moving' }))
  expect(() => decide(project.db, shown, 'discarded')).toThrow('1 of the 2 selected items')
  expect(each()).toEqual(before)
  // Also if the group is as large as before, and decided the same.
  const group = seen('a.jpg')
  expect(group).toMatchObject({ groupSize: 2, decision: 'staged' })
  await project.removeSource(pair)
  await addAndScan(folder('another pair', { 'live.jpg': 'still', 'live.mp4': 'other video' }))
  decideOn(['a.jpg'], 'staged')
  expect(seen('a.jpg')).toMatchObject({ hash: group.hash, groupSize: 2, decision: 'staged' })
  expect(() => decide(project.db, [group], 'discarded')).toThrow('the selected item changed')
  expect(decisions()).toEqual({ 'a.jpg': 'staged', 'b.mp4': 'staged', 'c.jpg': 'unreviewed' })
  // Only the action before them can be undone.
  undo(project.db)
  undo(project.db)
  expect(undo(project.db)).toBeNull()

  decideOn(['a.jpg', 'c.jpg'], 'discarded')
  expect(decisions()).toEqual({ 'a.jpg': 'discarded', 'b.mp4': 'unreviewed', 'c.jpg': 'discarded' })
})

test('nothing is decided about items that were decided otherwise since the user saw them', async () => {
  await addAndScan(folder('photos', { 'a.jpg': 'a', 'b.jpg': 'b' }))
  const shown = [seen('a.jpg'), seen('b.jpg')]
  decideOn(['b.jpg'], 'staged')
  expect(() => decide(project.db, shown, 'discarded')).toThrow('1 of the 2 selected items')
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed', 'b.jpg': 'staged' })
})

test('a group of items that were decided differently is unreviewed, until it is decided or they part', async () => {
  const id = await addAndScan(folder('photos', { 'a.jpg': 'still', 'b.mov': 'moving' }))
  decideOn(['a.jpg'], 'staged')
  decideOn(['b.mov'], 'discarded')
  const pair = await addAndScan(folder('pair', { 'live.jpg': 'still', 'live.mov': 'moving' }))
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed' })
  expect(decisions({ kind: 'folder', sourceId: pair, path: '' })).toEqual({ 'live.jpg': 'unreviewed' })
  await project.removeSource(pair)
  expect(decisions()).toEqual({ 'a.jpg': 'staged', 'b.mov': 'discarded' })

  await addAndScan(join(root, 'pair'))
  decideOn(['a.jpg'], 'staged')
  expect(decisions()).toEqual({ 'a.jpg': 'staged' })
  // Each has again what was decided about it alone.
  undo(project.db)
  await project.removeSource(3)
  expect(decisions({ kind: 'folder', sourceId: id, path: '' })).toEqual({ 'a.jpg': 'staged', 'b.mov': 'discarded' })
})

test('decisions stay with their items while other sources tell a group apart, and join it again', async () => {
  const json = (date: number) => JSON.stringify({ title: 'any', photoTakenTime: { timestamp: String(date) } })
  const takeout = folder('takeout', {
    'a.jpg': 'photo', 'a-edited.jpg': 'edited', 'a.jpg.json': json(1_600_000_000),
    'b.jpg': 'still', 'b.mov': 'moving', 'b.jpg.json': json(1_600_000_000),
  })
  // It says that the copy and the video are of something else.
  const other = folder('other', {
    'Photos/x.jpg': 'edited', 'Photos/y.mov': 'moving',
    'Photos/Photo Details.csv':
      'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate\n' +
      ['x.jpg', 'y.mov'].map((name) => `${name},x,no,no,no,"Tuesday May 6,2025 1:05 AM GMT",0,"Tuesday May 6,2025 1:05 AM GMT"\n`).join(''),
  })
  const own = () => project.db.prepare('SELECT decision, decided_at FROM items ORDER BY hash').all()
  const inTakeout = (id: number) =>
    Object.fromEntries(
      project.db
        .prepare('SELECT path, decision FROM current_files JOIN item_decisions USING (item_id) WHERE source_id = ? ORDER BY path')
        .raw()
        .all(id) as [string, Decision][],
    )
  const id = await addAndScan(takeout)
  decideOn(['a.jpg'], 'staged')
  decideOn(['b.jpg'], 'discarded')
  const together = { 'a.jpg': 'staged', 'a-edited.jpg': 'staged', 'b.jpg': 'discarded', 'b.mov': 'discarded' }
  expect(inTakeout(id)).toEqual(together)
  const decided = own()

  const second = await addAndScan(other)
  expect(project.review(ALL).items.map(({ members }) => members)).toHaveLength(4)
  expect(inTakeout(id)).toEqual(together)
  expect(own()).toEqual(decided)

  // Decided apart. Then the source that told them apart goes, and neither speaks for both.
  decideOn([project.review({ kind: 'folder', sourceId: second, path: '' }).items.find(({ type }) => type === 'photo')!.name], 'discarded')
  const apart = own()
  expect(inTakeout(id)).toEqual({ ...together, 'a-edited.jpg': 'discarded' })
  await project.removeSource(second)
  expect(inTakeout(id)).toEqual({ ...together, 'a.jpg': 'unreviewed', 'a-edited.jpg': 'unreviewed' })
  expect(own()).toEqual(apart)
  // Each has its own again when they part.
  await addAndScan(other)
  await scan(id)
  expect(inTakeout(id)).toEqual({ ...together, 'a-edited.jpg': 'discarded' })
  expect(own()).toEqual(apart)
})

test('folders and albums have the items with a file in them, each once', async () => {
  const icloud = folder('icloud', {
    'Photos/Photo Details.csv': 'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate\n',
    'Photos/IMG_1.JPG': 'one',
    'Photos/IMG_2.JPG': 'two',
    'Albums/Trip.csv': 'imgName\nIMG_1.JPG\n',
  })
  const other = folder('other', {
    'Photos/IMG_3.JPG': 'three',
    'Photos/Photo Details.csv': 'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate\n',
    'Albums/Trip.csv': 'imgName\nIMG_3.JPG\n',
  })
  const plain = folder('plain', {
    '2019/a.jpg': 'one',
    '2019/again.jpg': 'one',
    '2019/10/deep.jpg': 'deep',
    '2019/9/live.jpg': 'still',
    '2019/9/live.mov': 'moving',
    '2019 more/b.jpg': 'two',
    '2019.jpg': 'top',
    'notes/readme.txt': 'text',
  })
  const ids: number[] = []
  for (const dir of [icloud, other, plain]) ids.push(await addAndScan(dir))
  const [first, , last] = ids as [number, number, number]

  const namesIn = (place: Place) => project.review(place).items.map(({ name }) => name).sort()
  const inPlain = (path: string) => namesIn({ kind: 'folder', sourceId: last, path })
  expect(inPlain('2019')).toEqual(['a.jpg', 'deep.jpg', 'live.jpg'])
  expect(inPlain('2019/9')).toEqual(['live.jpg'])
  expect(inPlain('2019 more')).toEqual(['b.jpg'])
  expect(inPlain('')).toEqual(['2019.jpg', 'a.jpg', 'b.jpg', 'deep.jpg', 'live.jpg'])
  expect(namesIn({ kind: 'album', title: 'Trip' })).toEqual(['IMG_1.JPG', 'IMG_3.JPG'])
  expect(namesIn(ALL)).toHaveLength(6)

  const library = project.library()
  expect(library).toMatchObject({ items: 6, albums: [{ title: 'Trip', items: 2 }] })
  const outline = ({ path, items, folders }: Folder): unknown[] => [path, items, ...folders.map(outline)]
  expect(library.sources.map(({ root }) => outline(root))).toEqual([
    ['', 2, ['Photos', 2]],
    ['', 1, ['Photos', 1]],
    ['', 5, ['2019', 3, ['2019/9', 1], ['2019/10', 1]], ['2019 more', 1]],
  ])

  // The source is out of the project from the start.
  const removing = project.removeSource(first)
  expect(namesIn(ALL)).toHaveLength(6)
  expect(project.library()).toMatchObject({ items: 6, albums: [{ title: 'Trip', items: 1 }], sources: { length: 2 } })
  await removing
})

const google = (more: object = {}) => JSON.stringify({ title: 'any', photoTakenTime: { timestamp: '1600000000' }, ...more })
const TRASHED = google({ trashed: true })
/** `rows` are names with whether each is a favorite, hidden and deleted. */
const appleDetails = (rows: [string, string][]) =>
  'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate\n' +
  rows.map(([name, flags]) => `${name},x,${flags},"Tuesday May 6,2025 1:05 AM GMT",0,"Tuesday May 6,2025 1:05 AM GMT"\n`).join('')
const names = () => Object.keys(decisions()).sort()
const hiddenItems = () => {
  const { unreviewed, staged, discarded } = project.review(ALL).hidden
  return unreviewed + staged + discarded
}

test('what its source excludes is in no folder, album or count, unless the project includes it', async () => {
  const takeout = folder('google', {
    'Trash/a.jpg': 'a', 'Trash/a.jpg.json': TRASHED,
    'Trip/metadata.json': JSON.stringify({ title: 'Trip' }),
    'Trip/b.jpg': 'b', 'Trip/b.jpg.json': google({ googlePhotosOrigin: { fromPartnerSharing: {} } }),
    'Trip/c.jpg': 'c', 'Trip/c.jpg.json': google({ archived: true, favorited: true }),
    // Decided together, and all of it is in the trash.
    'Trash/d.jpg': 'd', 'Trash/d.jpg.json': TRASHED, 'Trash/d-edited.jpg': 'd edited', 'Trash/d.mp4': 'd moving',
  })
  const apple = folder('apple', {
    'Photos/Photo Details.csv': appleDetails([['e.HEIC', 'no,yes,no'], ['f.JPG', 'no,no,yes'], ['g.JPG', 'yes,no,no']]),
    // The video of a Live Photo has no entry of its own.
    'Photos/e.HEIC': 'e', 'Photos/e.MOV': 'e moving', 'Photos/f.JPG': 'f', 'Photos/g.JPG': 'g',
  })
  project.updateSource(await project.addSource(takeout), { kind: 'google-takeout' })
  await scan(1)
  project.updateSource(await project.addSource(apple), { kind: 'icloud' })
  await scan(2)

  expect(names()).toEqual(['c.jpg', 'g.JPG'])
  expect(project.review(ALL)).toMatchObject({
    counts: { unreviewed: 2, staged: 0, discarded: 0 },
    hidden: { unreviewed: 5, staged: 0, discarded: 0 },
  })
  expect(project.library()).toMatchObject({
    items: 2,
    albums: [{ title: 'Trip', items: 1 }],
    sources: [{ root: { items: 1, folders: [{ path: 'Trip', items: 1 }] } }, { root: { items: 1 } }],
  })
  // For the export.
  const leftOut = () =>
    project.db.prepare('SELECT path FROM current_files JOIN item_decisions USING (item_id) WHERE left_out ORDER BY path').pluck().all()
  expect(leftOut()).toEqual([
    'Photos/e.HEIC', 'Photos/e.MOV', 'Photos/f.JPG',
    'Trash/a.jpg', 'Trash/d-edited.jpg', 'Trash/d.jpg', 'Trash/d.mp4', 'Trip/b.jpg',
  ])

  project.setIncludeSourceExcluded(true)
  await reopen()
  expect(names()).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.HEIC', 'f.JPG', 'g.JPG'])
  expect(new Set(Object.values(decisions()))).toEqual(new Set(['unreviewed']))
  expect(hiddenItems()).toBe(0)
  expect(leftOut()).toEqual([])
  expect(project.library()).toMatchObject({ items: 7, albums: [{ title: 'Trip', items: 2 }] })
})

test('what one source excludes is shown if any file of its group is wanted', async () => {
  const takeout = folder('google', {
    // The user had uploaded it twice, and deleted one.
    'Trash/a.jpg': 'a', 'Trash/a.jpg.json': TRASHED, '2020/a again.jpg': 'a', '2020/a again.jpg.json': google(),
    'Trash/b.jpg': 'b', 'Trash/b.jpg.json': TRASHED,
    // The video has a JSON of its own, which doesn't say that it is in the trash.
    'Trash/c.jpg': 'c', 'Trash/c.jpg.json': TRASHED, 'Trash/c.mp4': 'c moving', 'Trash/c.mp4.json': google(),
    // Nothing says that this copy is in the trash.
    'Trash/d.jpg': 'd', 'Trash/d.jpg.json': TRASHED, '2020/d copy.jpg': 'd',
  })
  const apple = folder('apple', {
    'Photos/Photo Details.csv': appleDetails([['e.HEIC', 'no,yes,no'], ['f.HEIC', 'no,yes,no']]),
    'Photos/e.HEIC': 'e', 'Photos/e.MOV': 'e moving', 'Photos/f.HEIC': 'f', 'Photos/f.MOV': 'f moving',
  })
  project.updateSource(await project.addSource(takeout), { kind: 'google-takeout' })
  await scan(1)
  project.updateSource(await project.addSource(apple), { kind: 'icloud' })
  await scan(2)
  const alone = ['a again.jpg', 'c.jpg', 'd copy.jpg']
  expect(names()).toEqual(alone)
  expect(hiddenItems()).toBe(3)

  // The photo of one, and only the video of the other.
  const plain = await addAndScan(folder('plain', { 'b.jpg': 'b', 'e.mov': 'e moving' }))
  const { items, hidden } = project.review(ALL)
  expect(items).toHaveLength(5)
  expect(items.filter(({ groupSize }) => groupSize === 2)).toHaveLength(2)
  expect(hidden).toEqual({ unreviewed: 1, staged: 0, discarded: 0 })
  // Who decides about it has to see all of it, so also the still that one source excludes.
  const pair = items.find(({ name }) => name === 'e.HEIC')!
  expect(await project.itemDetails(pair.hash)).toMatchObject({
    members: pair.members, parts: [{ name: 'e.HEIC' }, { type: 'video' }], sources: ['apple', 'plain'],
  })
  await project.removeSource(plain)
  expect(names()).toEqual(alone)
  expect(hiddenItems()).toBe(3)
})

test('hidden items keep their decisions, and none is made about them', async () => {
  const dir = folder('google', { 'a.jpg': 'a', 'a.jpg.json': TRASHED, 'b.jpg': 'b', 'b.jpg.json': google() })
  project.updateSource(await project.addSource(dir), { kind: 'google-takeout' })
  await scan(1)
  project.setIncludeSourceExcluded(true)
  decideOn(['a.jpg', 'b.jpg'], 'staged')
  decideOn(['a.jpg'], 'discarded')
  const shown = [seen('a.jpg'), seen('b.jpg')]

  project.setIncludeSourceExcluded(false)
  expect(decisions()).toEqual({ 'b.jpg': 'staged' })
  expect(project.review(ALL).hidden).toEqual({ unreviewed: 0, staged: 0, discarded: 1 })
  expect(() => decide(project.db, shown, 'unreviewed')).toThrow('1 of the 2 selected items changed')
  decideOn(['b.jpg'], 'discarded')

  project.setIncludeSourceExcluded(true)
  expect(decisions()).toEqual({ 'a.jpg': 'discarded', 'b.jpg': 'discarded' })
  project.setIncludeSourceExcluded(false)
  // An undo is of the whole action, and says that some of it can't be seen.
  expect(undo(project.db)).toMatchObject({ hashes: { length: 1 }, hidden: 0 })
  expect(undo(project.db)).toMatchObject({ hashes: { length: 1 }, hidden: 1 })
  expect(undo(project.db)).toMatchObject({ hashes: { length: 2 }, hidden: 1 })
  project.setIncludeSourceExcluded(true)
  expect(decisions()).toEqual({ 'a.jpg': 'unreviewed', 'b.jpg': 'unreviewed' })
})

/** The paths of the files that the export has to copy. */
const exported = () =>
  project.db
    .prepare(`
      SELECT path FROM current_files JOIN item_decisions USING (item_id)
      WHERE decision = 'staged' AND NOT left_out ORDER BY path`)
    .pluck()
    .all()

test('the video of a hidden Live Photo stays hidden while its still cannot be read', async () => {
  const dir = folder('apple', {
    'Photos/Photo Details.csv': appleDetails([
      ['a.HEIC', 'no,yes,no'], ['b.HEIC', 'no,yes,no'], ['b.MOV', 'no,no,no'], ['c.HEIC', 'no,yes,no'], ['d.HEIC', 'no,yes,no'],
      ['e.HEIC', 'no,no,no'],
    ]),
    'Photos/a.HEIC': 'a', 'Photos/a.MOV': 'a moving',
    // It has an entry of its own, which doesn't say that it is hidden.
    'Photos/b.HEIC': 'b', 'Photos/b.MOV': 'b moving',
    // Of something else, by the date in the Takeout.
    'Photos/c.HEIC': 'c', 'Photos/c.MOV': 'c moving',
    // Also in a folder that hides nothing.
    'Photos/d.HEIC': 'd', 'Photos/d.MOV': 'd moving',
    'Photos/e.HEIC': 'e', 'Photos/e.MOV': 'e moving',
  })
  project.updateSource(await project.addSource(dir), { kind: 'icloud' })
  await scan(1)
  project.updateSource(await project.addSource(folder('google', { 'x.mov': 'c moving', 'x.mov.json': google() })), { kind: 'google-takeout' })
  await scan(2)
  await addAndScan(folder('plain', { 'y.mov': 'd moving' }))
  project.setIncludeSourceExcluded(true)
  decide(project.db, project.review(ALL).items, 'staged')
  project.setIncludeSourceExcluded(false)
  const before = { review: project.review(ALL), exported: exported(), library: project.library() }
  expect(before.exported).toEqual([
    'Photos/b.HEIC', 'Photos/b.MOV', 'Photos/c.MOV', 'Photos/d.HEIC', 'Photos/d.MOV', 'Photos/e.HEIC', 'Photos/e.MOV', 'x.mov', 'y.mov',
  ])

  // The same folder again, so that all of it is read again.
  await reopen({ hashFile: (path, signal) => hashFile(path.endsWith('.HEIC') ? `${path}.gone` : path, signal) })
  await project.repointSource(1, dir)
  await scan(1)
  expect((await project.info()).sources[0]!.unreadable).toHaveLength(5)
  const videos = ['Photos/b.MOV', 'Photos/c.MOV', 'Photos/d.MOV', 'Photos/e.MOV', 'x.mov', 'y.mov']
  expect(exported()).toEqual(videos)
  expect(names()).toEqual(['b.MOV', 'c.MOV', 'd.MOV', 'e.MOV'])
  expect(project.review(ALL)).toMatchObject({
    counts: { unreviewed: 0, staged: 4, discarded: 0 },
    hidden: { unreviewed: 0, staged: 1, discarded: 0 },
  })
  // And again, now that nothing about them is new.
  await scan(1)
  expect(exported()).toEqual(videos)

  await reopen()
  await scan(1)
  expect({ review: project.review(ALL), exported: exported(), library: project.library() }).toEqual(before)
})

test('the video of a hidden Live Photo is never shown while its still is waiting to be read', async () => {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await reopen({
    hashFile: async (path, signal) => {
      if (path.endsWith('.HEIC')) await released
      return hashFile(path, signal)
    },
  })
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, number) => [`Photos/${number}.MOV`, `${number} moving`]))
  const dir = folder('apple', {
    ...files, 'Photos/3.HEIC': '3', 'Photos/Photo Details.csv': appleDetails([['3.HEIC', 'no,yes,no']]),
  })
  project.updateSource(await project.addSource(dir), { kind: 'icloud' })
  project.scan(1)
  // What was read is saved when the scan is paused.
  await vi.waitFor(async () => {
    const { scan } = (await project.info()).sources[0]!
    expect(scan.state === 'reading' && scan.doneFiles).toBeGreaterThanOrEqual(5)
  }, 30_000).finally(async () => {
    await project.close()
    release()
  })
  await reopen()
  expect(names()).toEqual(['0.MOV', '1.MOV', '2.MOV', '4.MOV'])
  expect(hiddenItems()).toBe(1)
})

test('what was hidden stays hidden while the metadata that says so cannot be read', async () => {
  const apple = folder('apple', {
    'Photos/Photo Details.csv': appleDetails([['a.HEIC', 'no,yes,no'], ['b.JPG', 'no,no,no']]),
    'Photos/a.HEIC': 'a', 'Photos/a.MOV': 'a moving', 'Photos/b.JPG': 'b',
  })
  const takeout = folder('google', {
    'Trash/c.jpg': 'c', 'Trash/c.jpg.json': TRASHED, 'Trash/c-edited.jpg': 'c edited', 'd.jpg': 'd', 'd.jpg.json': google(),
  })
  project.updateSource(await project.addSource(apple), { kind: 'icloud' })
  await scan(1)
  project.updateSource(await project.addSource(takeout), { kind: 'google-takeout' })
  await scan(2)
  project.setIncludeSourceExcluded(true)
  decide(project.db, project.review(ALL).items, 'staged')
  project.setIncludeSourceExcluded(false)
  const wanted = ['Photos/b.JPG', 'd.jpg']
  expect(exported()).toEqual(wanted)

  // Reading looks at a file again afterwards, which is the second time.
  const looks = new Map<string, number>()
  await reopen({
    statFile: async (path) => {
      looks.set(path, (looks.get(path) ?? 0) + 1)
      if (/\.(csv|json)$/.test(path) && looks.get(path) === 2) throw new Error('It cannot be read.')
      return stat(path)
    },
  })
  await scan(1)
  await project.repointSource(2, takeout)
  await scan(2)
  expect((await project.info()).sources.map(({ unreadable }) => unreadable.length)).toEqual([1, 2])
  expect(exported()).toEqual(wanted)
  expect(names()).toEqual(['b.JPG', 'd.jpg'])

  // Once it can be read, what it says now holds.
  writeFileSync(join(takeout, 'Trash/c.jpg.json'), google())
  rmSync(join(apple, 'Photos/Photo Details.csv'))
  await reopen()
  await scan(1)
  await scan(2)
  expect(hiddenItems()).toBe(0)
})

test('a copy in a source that is being removed does not show what the others exclude', async () => {
  const apple = folder('apple', {
    'Photos/Photo Details.csv': appleDetails([['a.JPG', 'no,yes,no'], ['b.JPG', 'no,no,no']]), 'Photos/a.JPG': 'a', 'Photos/b.JPG': 'b',
  })
  project.updateSource(await project.addSource(apple), { kind: 'icloud' })
  await scan(1)
  const plain = await project.addSource(folder('plain', { 'z.jpg': 'a' }))
  await scan(plain)
  addFilesBefore(plain)
  const shown = seen('a.JPG')
  expect(names()).toEqual(['a.JPG', 'b.JPG'])
  expect(hiddenItems()).toBe(0)

  const removing = project.removeSource(plain)
  const files = project.db.prepare('SELECT count(*) FROM files WHERE source_id = ? AND item_id IS NOT NULL').pluck()
  expect(files.get(plain)).toBe(1)
  expect(names()).toEqual(['b.JPG'])
  expect(hiddenItems()).toBe(1)
  expect(project.library()).toMatchObject({ items: 1, sources: [{ root: { items: 1 } }] })
  expect(() => decide(project.db, [shown], 'staged')).toThrow('the selected item changed')
  await removing
  expect(names()).toEqual(['b.JPG'])
  expect(project.review(ALL).hidden).toEqual({ unreviewed: 1, staged: 0, discarded: 0 })
})

/** Puts so many files before the others of a source that none of those is in the first batch that is removed. */
function addFilesBefore(sourceId: number): void {
  // One transaction: on Windows, a thousand can take minutes.
  const addFile = project.db.prepare(`
    INSERT INTO files (source_id, path, role, size, modified_at, folder_version) VALUES (?, ?, 'other', 1, 0, 1)`)
  project.db.transaction(() => {
    for (let number = 0; number < 1000; number++) addFile.run(sourceId, `${number}.txt`)
  })()
}

test.each(['removed', 're-pointed'])('what only a source that is being %s led to never shows what the others exclude', async (change) => {
  const takeout = folder('google', {
    'Trash/c.jpg': 'c', 'Trash/c.jpg.json': TRASHED, 'Trash/c-edited.jpg': 'c edited',
    'd.jpg': 'd', 'd.jpg.json': google(), 'd-edited.jpg': 'd edited',
  })
  const apple = folder('apple', {
    'Photos/Photo Details.csv': appleDetails([['a.HEIC', 'no,yes,no'], ['b.JPG', 'no,no,no'], ['e.JPG', 'no,yes,no']]),
    'Photos/a.HEIC': 'a', 'Photos/a.MOV': 'a moving', 'Photos/b.JPG': 'b', 'Photos/e.JPG': 'e',
  })
  // It dates the video and the edited copy otherwise than what they are named after. And it pairs a hidden photo with a
  // video of a wanted one.
  const other = folder('other', {
    'z1.mov': 'a moving', 'z1.mov.json': google({ photoTakenTime: { timestamp: '1500000000' } }),
    'z2.jpg': 'c edited', 'z2.jpg.json': google({ photoTakenTime: { timestamp: '1500000000' } }),
    'z3.jpg': 'e', 'z3.mov': 'f',
  })
  project.updateSource(await project.addSource(takeout), { kind: 'google-takeout' })
  await scan(1)
  project.updateSource(await project.addSource(apple), { kind: 'icloud' })
  await scan(2)
  await addAndScan(folder('plain', { 'f.mov': 'f' }))
  const alone = ['b.JPG', 'd.jpg', 'f.mov']
  expect(names()).toEqual(alone)
  project.updateSource(await project.addSource(other), { kind: 'google-takeout' })
  await scan(4)
  addFilesBefore(4)
  const shown = project.review(ALL).items
  expect(shown).toHaveLength(5)
  const wanted = shown.filter(({ name }) => ['b.JPG', 'd.jpg'].includes(name))

  const check = () => {
    const now = project.review(ALL).items
    // Some that are wanted may be hidden until everything is worked out again, but never the other way around.
    expect(alone).toEqual(expect.arrayContaining(now.map(({ name }) => name)))
    expect(now.map(({ name }) => name)).toEqual(expect.arrayContaining(['b.JPG', 'd.jpg']))
    for (const item of shown.filter((item) => !wanted.includes(item))) {
      expect(() => decide(project.db, [item], 'staged')).toThrow('the selected item changed')
    }
  }
  if (change === 'removed') {
    const removing = project.removeSource(4)
    expect(project.db.prepare('SELECT count(*) FROM files WHERE source_id = 4 AND item_id IS NOT NULL').pluck().get()).toBe(4)
    check()
    // As if the app was closed now.
    await project.close()
    await removing
    await reopen()
    check()
    await project.removeSource(4)
  } else {
    await project.repointSource(4, folder('elsewhere', { 'g.jpg': 'g' }))
    check()
    await reopen()
    check()
    await scan(4)
    alone.push('g.jpg')
  }
  expect(names()).toEqual(alone)
  expect(project.db.prepare('SELECT is_unsettled FROM project_state').pluck().get()).toBe(0)
})

test.each(['the same folder', 'another folder'])('flags are kept without their metadata file, but only for the same content, in %s', async (where) => {
  const dir = folder('google', {
    // Replaced by another photo, without a JSON. That of the others can't be read.
    'a.jpg': 'a', 'a.jpg.json': TRASHED,
    'b.jpg': 'b', 'b.jpg.json': TRASHED,
    // Replaced too.
    'c.jpg': 'c', 'c.jpg.json': TRASHED,
    // Only the still is.
    'd.jpg': 'd', 'd.mp4': 'd moving', 'd.jpg.json': TRASHED,
    // The same, but it has lost its JSON.
    'e.jpg': 'e', 'e.jpg.json': TRASHED,
  })
  project.updateSource(await project.addSource(dir), { kind: 'google-takeout' })
  await scan(1)
  expect(names()).toEqual([])

  const cannotRead = (failing: RegExp, unreadableMedia = /^$/): ProjectOptions => {
    const looks = new Map<string, number>()
    return {
      // Reading looks at a file again afterwards, which is the second time.
      statFile: async (path) => {
        looks.set(path, (looks.get(path) ?? 0) + 1)
        if (failing.test(path) && looks.get(path) === 2) throw new Error('It cannot be read.')
        return stat(path)
      },
      hashFile: (path, signal) => hashFile(unreadableMedia.test(path) ? `${path}.gone` : path, signal),
    }
  }
  const next = where === 'the same folder' ? dir : folder('next', { 'b.jpg': 'b', 'd.mp4': 'd moving', 'e.jpg': 'e' })
  folder(where === 'the same folder' ? 'google' : 'next', {
    'a.jpg': 'another a', 'c.jpg': 'another c', 'd.jpg': 'another d',
    'b.jpg.json': TRASHED, 'c.jpg.json': google(), 'd.jpg.json': google(),
  })
  for (const name of ['a.jpg.json', 'e.jpg.json']) rmSync(join(next, name), { force: true })
  await reopen(cannotRead(/[bcd]\.jpg\.json$/, /d\.jpg$/))
  if (next !== dir) await project.repointSource(1, next)
  await scan(1)
  // Nothing is known of the still but that it was hidden.
  expect(names()).toEqual(['a.jpg', 'c.jpg', 'e.jpg'])
  expect(hiddenItems()).toBe(2)
  expect(project.db.prepare("SELECT has_metadata, taken_at, trashed FROM files WHERE path = 'c.jpg'").raw().get()).toEqual([0, null, 0])

  await reopen(cannotRead(/[bcd]\.jpg\.json$/))
  await scan(1)
  expect(names()).toEqual(['a.jpg', 'c.jpg', 'd.jpg', 'e.jpg'])
  expect(hiddenItems()).toBe(1)
  // It was only touched, so it is read again and is the same.
  const later = new Date(Date.now() + 5000)
  utimesSync(join(next, 'b.jpg'), later, later)
  await reopen(cannotRead(/[bcd]\.jpg\.json$/))
  await scan(1)
  expect(hiddenItems()).toBe(1)
  expect(project.db.prepare('SELECT count(*) FROM files WHERE metadata_of IS NOT NULL').pluck().get()).toBe(0)

  writeFileSync(join(next, 'b.jpg.json'), google())
  await reopen()
  await scan(1)
  expect(names()).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'])
})

test('a hidden iCloud photo that is replaced is shown while only the CSV file of another folder can be read', async () => {
  const hiddenIn = (name: string) => ({ 'Photo Details.csv': appleDetails([[name, 'no,yes,no']]), [name]: name })
  const inFolder = (part: string, files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).map(([name, content]) => [`${part}/Photos/${name}`, content]))
  const dir = folder('apple', { ...inFolder('1', hiddenIn('a.JPG')), ...inFolder('2', hiddenIn('b.JPG')) })
  project.updateSource(await project.addSource(dir), { kind: 'icloud' })
  await scan(1)
  expect(names()).toEqual([])

  writeFileSync(join(dir, '1/Photos/a.JPG'), 'another a')
  writeFileSync(join(dir, '1/Photos/Photo Details.csv'), appleDetails([]))
  let looks = 0
  await reopen({
    statFile: async (path) => {
      if (path.endsWith(join('2', 'Photos', 'Photo Details.csv')) && ++looks === 2) throw new Error('It cannot be read.')
      return stat(path)
    },
  })
  await scan(1)
  expect(names()).toEqual(['a.JPG'])
  expect(hiddenItems()).toBe(1)
})

test('the details of an item are about all of its group, wherever it is', async () => {
  const details = 'imgName,fileChecksum,favorite,hidden,deleted,originalCreationDate,viewCount,importDate\n'
  const icloud = await addAndScan(
    folder('icloud', {
      'Photos/Photo Details.csv': details,
      'Photos/IMG_1.HEIC': 'still',
      'Photos/IMG_1.MOV': 'moving',
      'Photos/IMG_2.JPG': 'other',
      'Albums/Trip 10.csv': 'imgName\nIMG_1.HEIC\n',
      'Albums/Trip 9.csv': 'imgName\nIMG_1.HEIC\nIMG_2.JPG\n',
      'Albums/Other.csv': 'imgName\nIMG_2.JPG\n',
    }),
  )
  await addAndScan(folder('copies', { 'a/copy.mov': 'moving' }))
  const { hash, members } = seen('IMG_1.HEIC')
  const about = await project.itemDetails(hash)
  expect(about).toMatchObject({
    members,
    parts: [
      { hash, name: 'IMG_1.HEIC', type: 'photo', isHevc: false },
      { name: 'IMG_1.MOV', type: 'video', isHevc: false },
    ],
    sources: ['icloud', 'copies'],
    albums: ['Trip 9', 'Trip 10'],
  })
  expect(await project.itemDetails(hashOf('IMG_2.JPG'))).toMatchObject({
    parts: [{ name: 'IMG_2.JPG' }],
    sources: ['icloud'],
    albums: ['Other', 'Trip 9'],
  })

  // The source is out of the project from the start.
  const removing = project.removeSource(icloud)
  expect(await project.itemDetails(hashOf('copy.mov'))).toMatchObject({ sources: ['copies'], albums: [] })
  await removing
  expect(await project.itemDetails('f'.repeat(40))).toBeNull()
})
