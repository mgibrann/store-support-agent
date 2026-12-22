import { readFile } from 'node:fs/promises'
import pg from 'pg'

export type Db = pg.Pool

// When a new history starts, a reply or handover still waiting was meant for the old one.
// Notes are for staff only, so they are still sent.
export async function discardUnsent(db: Pick<Db, 'query'>, conversationId: number): Promise<void> {
  await db.query("update outbox set done_at = now() where conversation_id = $1 and done_at is null and kind <> 'note'", [conversationId])
}

export async function openDb(url: string): Promise<Db> {
  await createDatabaseIfMissing(url)
  const pool = new pg.Pool({ connectionString: url, max: 10 })
  pool.on('error', (error) => console.error('database connection lost:', error.message))
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
  return pool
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
