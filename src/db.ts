import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'

export type Db = pg.Pool

export type Queryable = Pick<Db, 'query'>

// When a new history starts, a reply or handover still waiting was meant for the old one. A refund's
// result still counts after the conversation is resolved, but must not reach another customer.
// Notes and reopening are for staff, so they are always kept.
export async function discardUnsent(db: Queryable, conversationId: number, because: 'resolved' | 'other_customer'): Promise<void> {
  const kinds = because === 'resolved' ? ['reply', 'open'] : ['reply', 'open', 'result']
  await db.query('update outbox set done_at = now() where conversation_id = $1 and done_at is null and kind = any($2)', [conversationId, kinds])
}

export async function openDb(url: string): Promise<Db> {
  await createDatabaseIfMissing(url)
  const pool = new pg.Pool({ connectionString: url, max: 10 })
  pool.on('error', (error) => console.error('database connection lost:', error.message))
  await migrate(pool)
  return pool
}

const MIGRATION_LOCK = 45670001

// Applies the files in migrations/ that this database has not had yet, in order. All of them or none.
export async function migrate(db: Db): Promise<void> {
  const folder = new URL('./migrations/', import.meta.url)
  const files = (await readdir(folder)).filter((file) => file.endsWith('.sql')).sort()
  await transaction(db, async (client) => {
    await client.query('select pg_advisory_xact_lock($1)', [MIGRATION_LOCK])
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())')
    const { rows } = await client.query('select name from schema_migrations')
    const applied = new Set(rows.map((row) => row.name))
    for (const file of files) {
      if (applied.has(file)) continue
      await client.query(await readFile(new URL(file, folder), 'utf8'))
      await client.query('insert into schema_migrations (name) values ($1)', [file])
    }
  })
}

async function createDatabaseIfMissing(url: string) {
  const target = new URL(url)
  const name = target.pathname.slice(1)
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unexpected database name: ${name}`)
  target.pathname = '/postgres'
  const client = new pg.Client({ connectionString: target.toString() })
  await client.connect()
  try {
    const found = await client.query('select 1 from pg_database where datname = $1', [name])
    if (found.rowCount === 0) await client.query(`create database ${name}`)
  } finally {
    await client.end()
  }
}

export async function transaction<T>(db: Db, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  try {
    await client.query('begin')
    const result = await work(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
