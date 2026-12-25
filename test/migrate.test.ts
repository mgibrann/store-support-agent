import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { migrate } from '../src/db.ts'
import { testDb } from './helpers.ts'

const { url, sql, end } = await testDb()
after(end)

// As the service made its tables until it used Prisma, up to the given file.
async function before(...files: string[]) {
  await sql.query('drop schema public cascade; drop schema if exists prisma cascade; create schema public')
  for (const file of files) await sql.query(await readFile(new URL(`before-prisma/${file}`, import.meta.url), 'utf8'))
  await sql.query("insert into outbox (conversation_id, kind, content) values (9, 'reply', 'hello')")
}
const count = async (table: string) => (await sql.query(`select count(*)::int as n from ${table}`)).rows[0].n

test('a database from before Prisma is taken over without losing data, also by two services at once', async () => {
  await before('001_read_only.sql', '002_refunds.sql')
  await Promise.all([migrate(url), migrate(url)])
  await migrate(url)
  assert.deepEqual([await count('outbox'), await count("prisma.signatures where space = 'app'")], [1, 1])
})

test('a database that does not have the expected tables is refused and left as it was', async () => {
  await before('001_read_only.sql')
  await assert.rejects(migrate(url))
  assert.equal(await count('outbox'), 1)
  assert.equal((await sql.query("select to_regclass('staff') as staff")).rows[0].staff, null)

  await before('001_read_only.sql', '002_refunds.sql')
  await sql.query('alter table proposals drop column amount')
  await assert.rejects(migrate(url))
})

test('a new database has the same tables as one from before Prisma', async () => {
  const columns = async () =>
    (await sql.query("select table_name, column_name, udt_name, is_nullable, column_default from information_schema.columns where table_schema = 'public' order by 1, 2")).rows
  const rules = async () =>
    (await sql.query("select conname, pg_get_constraintdef(oid) as rule from pg_constraint where connamespace = 'public'::regnamespace and contype <> 'n' union all select indexname, indexdef from pg_indexes where schemaname = 'public' union all select tgname, pg_get_triggerdef(oid) from pg_trigger where not tgisinternal order by 1, 2")).rows
  await before('001_read_only.sql', '002_refunds.sql')
  const old = [await columns(), await rules()]
  await sql.query('drop schema public cascade; create schema public')
  await migrate(url)
  assert.deepEqual([await columns(), await rules()], old)
})
