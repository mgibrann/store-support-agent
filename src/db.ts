import { fileURLToPath } from 'node:url'
import { createPostgresControlClient } from '@prisma/orm-postgres/control'
import postgres, { type PostgresClient, type PostgresTransactionContext } from '@prisma/orm-postgres/runtime'
import { contractFromJson } from '@prisma/orm-postgres/static'
import pg from 'pg'
import type { Contract } from './prisma/contract.d.ts'
import contractJson from './prisma/contract.json' with { type: 'json' }

const contract = contractFromJson<Contract>(contractJson)

export type Db = PostgresClient<Contract>
type Tx = PostgresTransactionContext<Contract>
// The database, or a transaction on it.
export type Queryable = Pick<Db & Tx, 'orm' | 'raw' | 'query' | 'execute'>

// Codecs, for the columns of raw SQL.
export const TIMESTAMP = 'pg/timestamptz-date@1'
export const INT = 'pg/int4@1'
export const BIGINT = 'pg/int8number@1'
export const TEXT = 'pg/text@1'
export const BOOLEAN = 'pg/bool@1'

// When a new history starts, a reply or handover still waiting was meant for the old one. A refund's
// result still counts after the conversation is resolved, but must not reach another customer.
// Notes and reopening are for staff, so they are always kept.
export async function discardUnsent(db: Queryable, conversationId: number, because: 'resolved' | 'other_customer'): Promise<void> {
  const kinds = because === 'resolved' ? ['reply', 'open'] : ['reply', 'open', 'result']
  await db.orm.public.Outbox.where({ conversation_id: conversationId, done_at: null })
    .where((message) => message.kind.in(kinds))
    .updateAndCount((_, { fns }) => ({ done_at: fns.raw`now()`.returns(TIMESTAMP) }))
}

export async function openDb(url: string): Promise<Db> {
  await createDatabaseIfMissing(url)
  await migrate(url)
  return postgres({ contract, url })
}

// Applies the migrations in migrations/ that this database has not had yet. Prisma skips what is there
// already, so this also takes over a database from before Prisma. It refuses one whose tables differ,
// and lets only one service at a time do this.
export async function migrate(url: string): Promise<void> {
  const control = createPostgresControlClient({ connection: url })
  try {
    const result = await control.migrate({
      contract,
      migrationsDir: fileURLToPath(new URL('../migrations/', import.meta.url)),
      // Only for the advice in Prisma's error messages.
      invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: false },
    })
    if (!result.ok) throw result.failure
  } finally {
    await control.close()
  }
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
