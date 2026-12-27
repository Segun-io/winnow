import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { test } from 'vitest'
import { Project } from './project'

const N = Number(process.env['N'] ?? 20000)
async function t<T>(name: string, f: () => T | Promise<T>): Promise<T> {
  const c = process.cpuUsage()
  const s = performance.now()
  const r = await f()
  const u = process.cpuUsage(c)
  console.log(name.padEnd(30), 'wall', (performance.now() - s).toFixed(0), 'user', (u.user / 1000).toFixed(0), 'sys', (u.system / 1000).toFixed(0))
  return r
}
test('profile', { timeout: 600_000 }, async () => {
  for (const pragma of (process.env['PRAGMAS'] ?? ';synchronous=OFF;journal_mode=TRUNCATE;journal_mode=WAL,synchronous=NORMAL').split(';')) {
    console.log('--', pragma || 'default')
    const root = mkdtempSync(join(tmpdir(), 'winnow-prof-'))
    mkdirSync(join(root, 'project'))
    const p = await Project.create(join(root, 'project'))
    if (pragma) for (const x of pragma.split(',')) p.db.pragma(x)
    const ids: number[] = []
    for (const [d, f] of [['one', 'a.jpg'], ['two', 'b.jpg'], ['elsewhere', 'c.jpg']] as const) {
      mkdirSync(join(root, d)); writeFileSync(join(root, d, f), f)
      if (d !== 'elsewhere') ids.push(await p.addSource(join(root, d)))
    }
    await t('100 commits', () => { for (let i = 0; i < 100; i++) p.db.prepare('UPDATE sources SET scanned_at = ?').run(i) })
    await t('insert', () => {
      const addItem = p.db.prepare('INSERT INTO items (id, hash, type, captured_at) VALUES (?, ?, ?, 0)')
      const addFile = p.db.prepare(`INSERT INTO files (source_id, path, role, size, modified_at, item_id, folder_version) VALUES (?, ?, 'media', 1, 0, ?, 1)`)
      p.db.transaction(() => {
        for (let item = 1; item <= N; item++) {
          const v = item % 4 === 0
          addItem.run(item, `hash ${item}`, v ? 'video' : 'photo')
          for (const id of ids) addFile.run(id, `${v ? item - 1 : item}.${v ? 'mov' : 'jpg'}`, item)
        }
        p.db.exec('UPDATE sources SET scanned_at = 1')
      })()
    })
    await t('info x5', async () => { for (let i = 0; i < 5; i++) await p.info() })
    await t('repoint', () => p.repointSource(ids[0]!, join(root, 'elsewhere')))
    await t('rescan', async () => {
      p.scan(ids[0]!)
      const at = p.db.prepare('SELECT scanned_at FROM sources WHERE id = ?').pluck()
      while (at.get(ids[0]!) === null) await nextTurn()
    })
    await t('remove', () => p.removeSource(ids[1]!))
    p.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
