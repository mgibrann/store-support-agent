// Needs the PostgreSQL from infra/medusa, like worker.test.ts.
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { after, test } from 'node:test'
import { webhookServer } from '../src/app.ts'
import { openDb, type Db } from '../src/db.ts'

const db = await openDb(process.env.TEST_DATABASE_URL ?? 'postgres://postgres:medusa-local-only@localhost:5434/support_agent_test')
after(() => db.end())

async function post(store: Db, body: string, { secret = 'secret', path = '/webhook' } = {}) {
  const server = webhookServer(store, 'secret', 1)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: 'POST',
      headers: { 'x-chatwoot-timestamp': timestamp, 'x-chatwoot-signature': signature },
      body,
    })
    return response.status
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

const message = JSON.stringify({
  event: 'message_created',
  id: 4242,
  message_type: 'incoming',
  private: false,
  content: 'hello',
  account: { id: 1 },
  conversation: { id: 9, status: 'pending', meta: {} },
})

test('webhook: a signed message is stored, an unsigned one is refused', async () => {
  await db.query('truncate jobs, webhook_events cascade')
  const stored = async () => (await db.query('select count(*)::int as n from webhook_events')).rows[0].n
  assert.equal(await post(db, message, { secret: 'wrong' }), 401)
  assert.equal(await stored(), 0)
  assert.equal(await post(db, message), 200)
  assert.equal(await stored(), 1)
  assert.equal(await post(db, message, { path: '/other' }), 404)
  await db.query('truncate jobs, webhook_events cascade')
})

test('webhook: a body over 1 MB is cut off', async () => {
  await assert.rejects(post(db, 'x'.repeat(1_000_001)))
})

test('webhook: a database failure answers 500, so that Chatwoot retries', async () => {
  const down = { connect: async () => Promise.reject(new Error('database down')) } as unknown as Db
  assert.equal(await post(down, message), 500)
})
