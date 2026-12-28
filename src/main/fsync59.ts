import Database from 'better-sqlite3'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const db = new Database(join(mkdtempSync(join(tmpdir(), 'f-')), 'x.db'))
db.exec('CREATE TABLE t (a)')
const add = db.prepare('INSERT INTO t VALUES (1)')
const start = performance.now()
for (let i = 0; i < 100; i++) add.run()
console.log('ms per transaction', ((performance.now() - start) / 100).toFixed(1))
