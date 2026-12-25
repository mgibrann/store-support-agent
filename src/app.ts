import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Model } from './agent/types.ts'
import { approvalApp } from './approval/server.ts'
import { chatwootClient } from './chatwoot/client.ts'
import { readPayload, signatureIsValid, type Incoming } from './chatwoot/webhook.ts'
import { codeVersion, type Config } from './config.ts'
import { discardUnsent, INT, openDb, type Db } from './db.ts'
import { startWorker } from './jobs/worker.ts'
import { close, listen } from './listen.ts'
import { medusaStore } from './medusa/client.ts'

const MAX_BODY_BYTES = 1_000_000

export async function accept(db: Db, incoming: Incoming, deliveryId: string | null): Promise<void> {
  if (incoming.kind === 'ignored') return
  await db.transaction(async (tx) => {
    if (incoming.kind === 'resolved') {
      // The next time this conversation is opened, the agent starts a new history.
      await tx.orm.public.Conversation.where({ id: incoming.conversationId }).updateAndCount((conversation, { fns }) => ({
        session: fns.raw`${conversation.session} + 1`.returns(INT),
      }))
      await discardUnsent(tx, incoming.conversationId, 'resolved')
      return
    }
    const { messageId, conversationId, customerId, content } = incoming
    const stored = await tx.orm.public.WebhookEvent.createAndCount(
      [{ message_id: messageId, delivery_id: deliveryId, conversation_id: conversationId, customer_id: customerId, content }],
      { onConflict: 'skip', conflictOn: ['message_id'] },
    )
    if (stored) await tx.orm.public.Job.create({ conversation_id: conversationId })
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
  await db.orm.public.Job.where({ state: 'running' }).updateAndCount({ state: 'queued' })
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
    await db.close()
  }
}
