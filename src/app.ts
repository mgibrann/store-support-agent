import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Model } from './agent/types.ts'
import { approvalApp } from './approval/server.ts'
import { chatwootClient } from './chatwoot/client.ts'
import { readPayload, signatureIsValid, type Incoming } from './chatwoot/webhook.ts'
import { codeVersion, type Config } from './config.ts'
import { discardUnsent, openDb, transaction, type Db } from './db.ts'
import { startWorker } from './jobs/worker.ts'
import { close, listen } from './listen.ts'
import { medusaStore } from './medusa/client.ts'

const MAX_BODY_BYTES = 1_000_000

export async function accept(db: Db, incoming: Incoming, deliveryId: string | null): Promise<void> {
  if (incoming.kind === 'ignored') return
  await transaction(db, async (client) => {
    if (incoming.kind === 'resolved') {
      // The next time this conversation is opened, the agent starts a new history.
      await client.query('update conversations set session = session + 1 where id = $1', [incoming.conversationId])
      await discardUnsent(client, incoming.conversationId, 'resolved')
      return
    }
    const stored = await client.query(
      `insert into webhook_events (message_id, delivery_id, conversation_id, customer_id, content)
       values ($1, $2, $3, $4, $5) on conflict (message_id) do nothing`,
      [incoming.messageId, deliveryId, incoming.conversationId, incoming.customerId, incoming.content],
    )
    if (stored.rowCount) await client.query('insert into jobs (conversation_id) values ($1)', [incoming.conversationId])
  })
}

export function webhookApp(db: Db, secret: string, accountId: number): Hono {
  const app = new Hono()
  app.post('/webhook', bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
    // The signature covers the exact bytes, so they are checked before anything is parsed.
    const raw = Buffer.from(await c.req.arrayBuffer())
    if (!signatureIsValid(raw, c.req.header('x-chatwoot-timestamp'), c.req.header('x-chatwoot-signature'), secret)) return c.body(null, 401)
    try {
      await accept(db, readPayload(JSON.parse(raw.toString('utf8')), accountId), c.req.header('x-chatwoot-delivery') ?? null)
      return c.body(null, 200)
    } catch (error) {
      console.error('could not store a webhook:', (error as Error).message)
      // Chatwoot retries after a 500.
      return c.body(null, 500)
    }
  })
  return app
}

export async function startService(config: Config, model: Model): Promise<() => Promise<void>> {
  const db = await openDb(config.DATABASE_URL)
  // A job left running means the service stopped in the middle of it.
  await db.query("update jobs set state = 'queued' where state = 'running'")
  const now = () => new Date()
  const store = medusaStore(config.MEDUSA_URL, config.MEDUSA_SECRET_KEY, now)
  const approvalUrl = config.APPROVAL_URL.replace(/\/$/, '')
  const stopWorker = startWorker({
    db,
    model,
    codeVersion: codeVersion(),
    store,
    approvalUrl,
    now,
    helpdesk: chatwootClient(config.CHATWOOT_URL, config.CHATWOOT_ACCOUNT_ID, config.CHATWOOT_BOT_TOKEN),
  })
  const approval = approvalApp({
    db,
    store,
    sessionSecret: config.SESSION_SECRET,
    url: approvalUrl,
    conversationUrl: (id) => `${config.CHATWOOT_URL}/app/accounts/${config.CHATWOOT_ACCOUNT_ID}/conversations/${id}`,
    now,
  })
  const servers = [
    await listen(webhookApp(db, config.CHATWOOT_BOT_SECRET, config.CHATWOOT_ACCOUNT_ID), config.PORT),
    await listen(approval, config.APPROVAL_PORT),
  ]
  return async () => {
    servers.forEach(close)
    await stopWorker()
    await db.end()
  }
}
