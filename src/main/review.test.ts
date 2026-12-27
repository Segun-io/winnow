import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Decision, Folder, Place, SeenItem } from '../shared/api'
import { Project } from './project'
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

afterEach(() => {
  project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

async function reopen(): Promise<void> {
  project.close()
  project = await Project.open(project.path)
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
  expect(undo(project.db)).toEqual({ decision: 'discarded', hashes: [hash] })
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
  expect(undo(project.db)).toEqual({ decision: 'discarded', hashes: [items[0]!.hash] })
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
