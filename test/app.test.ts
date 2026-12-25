import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { after, test } from 'node:test'
import { webhookApp } from '../src/app.ts'
import type { Db } from '../src/db.ts'
import { loadConfig } from '../src/config.ts'
import { close, listen } from '../src/listen.ts'
import { testDb } from './helpers.ts'

const { db, sql, end } = await testDb()
after(end)

async function post(store: Db, body: string, { secret = 'secret', path = '/webhook', stream = false } = {}) {
  const server = await listen(webhookApp(store, 'secret', 1), 0)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: 'POST',
      headers: { 'x-chatwoot-timestamp': timestamp, 'x-chatwoot-signature': signature },
      // A stream is sent without saying how long it is.
      ...(stream ? { body: new Blob([body]).stream(), duplex: 'half' } : { body }),
    } as RequestInit)
    return response.status
  } finally {
    close(server)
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
  await sql.query('truncate jobs, webhook_events cascade')
  const stored = async () => (await sql.query('select count(*)::int as n from webhook_events')).rows[0].n
  assert.equal(await post(db, message, { secret: 'wrong' }), 401)
  assert.equal(await stored(), 0)
  assert.equal(await post(db, message), 200)
  assert.equal(await stored(), 1)
  assert.equal(await post(db, message, { path: '/other' }), 404)
  await sql.query('truncate jobs, webhook_events cascade')
})

test('webhook: a body over 1 MB is refused, also when its length is not given', async () => {
  assert.equal(await post(db, 'x'.repeat(1_000_001)), 413)
  assert.equal(await post(db, 'x'.repeat(1_000_001), { stream: true }), 413)
  assert.equal(await post(db, message, { stream: true }), 200)
  await sql.query('truncate jobs, webhook_events cascade')
})

test('webhook: a database failure answers 500, so that Chatwoot retries', async () => {
  const down = { transaction: async () => Promise.reject(new Error('database down')) } as unknown as Db
  assert.equal(await post(down, message), 500)
})

test('settings: the address of the approval page needs http or https', () => {
  const settings = {
    DATABASE_URL: 'postgres://db.test/x', MEDUSA_URL: 'http://medusa.test', MEDUSA_SECRET_KEY: 'x', CHATWOOT_URL: 'http://chatwoot.test',
    CHATWOOT_ACCOUNT_ID: '1', CHATWOOT_BOT_TOKEN: 'x', CHATWOOT_BOT_SECRET: 'x', SESSION_SECRET: 's'.repeat(32),
  }
  assert.equal(loadConfig({ ...settings, APPROVAL_URL: 'https://approval.test' }).APPROVAL_URL, 'https://approval.test')
  assert.throws(() => loadConfig({ ...settings, APPROVAL_URL: 'localhost:4600' }), /invalid settings: APPROVAL_URL\./)
})
