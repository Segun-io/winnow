import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Project } from './project'

const counts = (process.argv[2] ?? '5000,10000,20000,40000,80000').split(',').map(Number)
const pollMs = Number(process.argv[3] ?? 0)
for (const count of counts) {
  const root = mkdtempSync(join(process.env.BENCH_ROOT ?? tmpdir(), 'winnow-b-'))
  const mk = (n: string) => { mkdirSync(join(root, n)); writeFileSync(join(root, n, `${n}.jpg`), n); return join(root, n) }
  mkdirSync(join(root, 'p'))
  const project = await Project.create(join(root, 'p'))
  const db = project.db
  const ids = [await project.addSource(mk('one')), await project.addSource(mk('two'))]
  const addItem = db.prepare('INSERT INTO items (id, hash, type, captured_at) VALUES (?, ?, ?, 0)')
  const addFile = db.prepare(`INSERT INTO files (source_id, path, role, size, modified_at, item_id, folder_version) VALUES (?, ?, 'media', 1, 0, ?, 1)`)
  db.transaction(() => {
    for (let item = 1; item <= count; item++) {
      const v = item % 4 === 0
      addItem.run(item, `hash ${item}`, v ? 'video' : 'photo')
      for (const id of ids) addFile.run(id, `${v ? item - 1 : item}.${v ? 'mov' : 'jpg'}`, item)
    }
    db.exec('UPDATE sources SET scanned_at = 1')
  })()
  const t0 = performance.now()
  await project.repointSource(ids[0]!, mk('else'))
  const t1 = performance.now()
  project.scan(ids[0]!)
  let infoMs = 0, polls = 0
  const probe = db.prepare('SELECT scanned_at FROM sources WHERE id = ?').pluck()
  while (probe.get(ids[0]!) === null) {
    if (pollMs) { const s = performance.now(); await project.info(); infoMs += performance.now() - s; polls++ }
    await delay(pollMs || 20)
  }
  const t2 = performance.now()
  await project.removeSource(ids[1]!)
  const t3 = performance.now()
  console.log(JSON.stringify({ count, repoint: Math.round(t1 - t0), scan: Math.round(t2 - t1), remove: Math.round(t3 - t2), polls, infoMs: Math.round(infoMs) }))
  await project.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
