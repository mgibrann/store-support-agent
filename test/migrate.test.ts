import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { migrate } from '../src/db.ts'
import { testDb } from './helpers.ts'

const db = await testDb()
after(() => db.end())

test('a stage 1 database is upgraded without losing its data, and only once', async () => {
  // Back to how stage 1 left it: the first schema, no record of migrations, one waiting reply.
  await db.query('drop schema public cascade; create schema public')
  await db.query(await readFile(new URL('../src/migrations/001_read_only.sql', import.meta.url), 'utf8'))
  await db.query("insert into outbox (conversation_id, kind, content) values (9, 'reply', 'hello')")

  await Promise.all([migrate(db), migrate(db)])
  await migrate(db)
  assert.deepEqual((await db.query('select name from schema_migrations order by name')).rows.map((row) => row.name), ['001_read_only.sql', '002_refunds.sql'])
  assert.equal((await db.query('select content from outbox')).rows[0].content, 'hello')
  assert.equal((await db.query('select 1 from proposals')).rowCount, 0)
})
