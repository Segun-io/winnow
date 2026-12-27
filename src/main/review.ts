import { posix } from 'node:path'
import type Database from 'better-sqlite3'
import type { Counts, Decision, Folder, Library, Place, Review, ReviewItem, SeenItem, Undone } from '../shared/api'

/** The files in the project, given a JSON array of the sources that don't count: those being removed. */
const ALL_FILES = `
  current_files JOIN item_decisions USING (item_id) WHERE source_id NOT IN (SELECT value FROM json_each(@ignored))`
/** Those of the items to review. */
const FILES = `${ALL_FILES} AND NOT left_out`

/** `ReviewItem.members` of the row `main` of `items`. Items are never deleted, so an id always means the same one. */
const MEMBERS = `
  CASE WHEN main.group_id IS NULL THEN CAST(main.id AS TEXT)
  ELSE (SELECT group_concat(id, ',' ORDER BY id) FROM items WHERE group_id = main.group_id) END`

export function readReview(db: Database.Database, place: Place, ignoredSources: Iterable<number>): Review {
  const ignored = JSON.stringify([...ignoredSources])
  const { condition, values } = filesIn(place)
  // A group is named after its main item, if that is in this place.
  const items = db
    .prepare(`
      WITH shown AS MATERIALIZED (
        SELECT main_id, decision, coalesce(min(path) FILTER (WHERE item_id = main_id), min(path)) AS path
        FROM ${FILES} AND ${condition} GROUP BY main_id)
      SELECT hash, path AS name, type, captured_at AS capturedAt, shown.decision,
        CASE WHEN group_id IS NULL THEN 1 ELSE (SELECT count(*) FROM items WHERE group_id = main.group_id) END AS groupSize,
        ${MEMBERS} AS members
      FROM shown JOIN items AS main ON main.id = main_id ORDER BY captured_at, path, main_id`)
    .all({ ignored, ...values }) as ReviewItem[]
  for (const item of items) item.name = posix.basename(item.name)

  const counts: Counts = { unreviewed: 0, staged: 0, discarded: 0 }
  const hidden: Counts = { ...counts }
  const counted = db
    .prepare(`
      SELECT left_out AS leftOut, decision, count(DISTINCT main_id) AS items FROM ${ALL_FILES} GROUP BY left_out, decision`)
    .all({ ignored }) as { leftOut: 0 | 1; decision: Decision; items: number }[]
  for (const { leftOut, decision, items } of counted) (leftOut ? hidden : counts)[decision] = items
  return { items, counts, hidden }
}

function filesIn(place: Place): { condition: string; values: Record<string, string | number> } {
  switch (place.kind) {
    case 'all':
      return { condition: 'TRUE', values: {} }
    case 'folder': {
      const { sourceId, path } = place
      if (path === '') return { condition: 'source_id = @sourceId', values: { sourceId } }
      // In the order of the index, `/` comes right before `0`.
      const condition = "source_id = @sourceId AND path > @path || '/' AND path < @path || '0'"
      return { condition, values: { sourceId, path } }
    }
    case 'album': {
      const files = 'SELECT file_id FROM album_files JOIN albums ON albums.id = album_id WHERE title = @title'
      return { condition: `current_files.id IN (${files})`, values: { title: place.title } }
    }
  }
}

export function readLibrary(db: Database.Database, sources: { id: number; label: string }[]): Library {
  const files = db
    .prepare('SELECT path, main_id FROM current_files JOIN item_decisions USING (item_id) WHERE source_id = ? AND NOT left_out')
    .raw()
  const all = new Set<number>()
  const roots = sources.map(({ id, label }) => {
    const root = newFolder('')
    for (const [path, item] of files.iterate(id) as Iterable<[string, number]>) {
      all.add(item)
      root.items.add(item)
      let folder = root
      for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) {
        const name = path.slice(0, end)
        let next = folder.folders.get(name)
        if (!next) folder.folders.set(name, (next = newFolder(name)))
        next.items.add(item)
        folder = next
      }
    }
    return { id, label, root: finished(root) }
  })
  const albums = db
    .prepare(`
      SELECT title, count(DISTINCT main_id) AS items FROM albums
      JOIN album_files ON album_id = albums.id JOIN current_files ON current_files.id = file_id
      JOIN item_decisions USING (item_id)
      WHERE albums.source_id IN (SELECT value FROM json_each(?)) AND NOT left_out GROUP BY title`)
    .all(JSON.stringify(sources.map(({ id }) => id))) as Library['albums']
  return { items: all.size, sources: roots, albums: albums.sort((a, b) => inOrder(a.title, b.title)) }
}

interface FolderInProgress {
  path: string
  items: Set<number>
  folders: Map<string, FolderInProgress>
}

function newFolder(path: string): FolderInProgress {
  return { path, items: new Set(), folders: new Map() }
}

function finished({ path, items, folders }: FolderInProgress): Folder {
  const sorted = [...folders.values()].sort((a, b) => inOrder(a.path, b.path))
  return { path, items: items.size, folders: sorted.map(finished) }
}

/** `2` comes before `10`. */
const { compare: inOrder } = new Intl.Collator(undefined, { numeric: true })

/** See `WinnowApi.decide`. What already was decided like this isn't part of the action. */
export function decide(db: Database.Database, items: SeenItem[], decision: Decision): void {
  const seen = JSON.stringify(items.map(({ hash, members, decision }) => [hash, members, decision]))
  const given = JSON.stringify(items.map(({ hash }) => hash))
  const now = Date.now()
  db.transaction(() => {
    // A scan can have put more in a group since the window last asked, which the user may have decided otherwise about.
    // Or it found that the sources exclude it.
    const changed = db
      .prepare(`
        WITH seen AS MATERIALIZED (
          SELECT value ->> 0 AS hash, value ->> 1 AS members, value ->> 2 AS decision FROM json_each(?))
        SELECT count(*) FROM seen
        LEFT JOIN items AS main USING (hash) LEFT JOIN item_decisions AS now ON now.item_id = main.id
        WHERE (now.main_id = main.id AND now.decision = seen.decision AND ${MEMBERS} = seen.members AND NOT now.left_out) IS NOT TRUE`)
      .pluck()
      .get(seen) as number
    if (changed > 0) {
      const which = items.length === 1 ? 'the selected item' : `${changed} of the ${items.length} selected items`
      throw new Error(`Nothing was decided, because ${which} changed. Check what is selected now, and try again.`)
    }
    const action = db.prepare('INSERT INTO actions (decision, made_at) VALUES (?, ?)').run(decision, now).lastInsertRowid
    const { changes } = db
      .prepare(`
        WITH given AS MATERIALIZED (
          SELECT id, group_id FROM items WHERE hash IN (SELECT value FROM json_each(@given)))
        INSERT INTO action_items SELECT @action, id, decision, decided_at FROM items
        WHERE decision <> @decision
          AND id IN (SELECT id FROM given UNION SELECT items.id FROM items JOIN given ON items.group_id = given.group_id)`)
      .run({ given, action, decision })
    if (changes === 0) {
      db.prepare('DELETE FROM actions WHERE id = ?').run(action)
      return
    }
    db.prepare(`
      UPDATE items SET decision = ?, decided_at = ? WHERE id IN (SELECT item_id FROM action_items WHERE action_id = ?)`,
    ).run(decision, decision === 'unreviewed' ? null : now, action)
  })()
}

/** See `WinnowApi.undo`. */
export function undo(db: Database.Database): Undone | null {
  return db.transaction(() => {
    const last = db.prepare('SELECT id, decision FROM actions ORDER BY id DESC LIMIT 1').get()
    if (!last) return null
    const { id, decision } = last as { id: number; decision: Decision }
    const items = db
      .prepare(`
        SELECT hash, left_out AS leftOut FROM items JOIN item_decisions ON item_id = id WHERE id IN (
          SELECT main_id FROM action_items JOIN item_decisions USING (item_id) WHERE action_id = ?)`)
      .all(id) as { hash: string; leftOut: 0 | 1 }[]
    db.prepare(`
      UPDATE items SET decision = decision_before, decided_at = decided_at_before
      FROM action_items WHERE action_id = ? AND item_id = items.id`,
    ).run(id)
    db.prepare('DELETE FROM actions WHERE id = ?').run(id)
    return { decision, hashes: items.map(({ hash }) => hash), hidden: items.filter(({ leftOut }) => leftOut).length }
  })()
}
