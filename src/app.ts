import http from 'node:http'
import type { Model } from './agent/types.ts'
import { approvalServer } from './approval/server.ts'
import { chatwootClient } from './chatwoot/client.ts'
import { readPayload, signatureIsValid, type Incoming } from './chatwoot/webhook.ts'
import { codeVersion, type Config } from './config.ts'
import { discardUnsent, openDb, transaction, type Db } from './db.ts'
import { startWorker } from './jobs/worker.ts'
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

export function webhookServer(db: Db, secret: string, accountId: number): http.Server {
  return http.createServer((request, response) => {
    const answer = (status: number) => {
      response.statusCode = status
      response.end()
    }
    if (request.method !== 'POST' || request.url !== '/webhook') return answer(404)
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) request.destroy()
      else chunks.push(chunk)
    })
    request.on('end', async () => {
      const raw = Buffer.concat(chunks)
      const header = (name: string) => request.headers[name] as string | undefined
      if (!signatureIsValid(raw, header('x-chatwoot-timestamp'), header('x-chatwoot-signature'), secret)) return answer(401)
      try {
        await accept(db, readPayload(JSON.parse(raw.toString('utf8')), accountId), header('x-chatwoot-delivery') ?? null)
        answer(200)
      } catch (error) {
        console.error('could not store a webhook:', (error as Error).message)
        // Chatwoot retries after a 500.
        answer(500)
      }
    })
  })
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
  const approval = approvalServer({
    db,
    store,
    sessionSecret: config.SESSION_SECRET,
    url: approvalUrl,
    conversationUrl: (id) => `${config.CHATWOOT_URL}/app/accounts/${config.CHATWOOT_ACCOUNT_ID}/conversations/${id}`,
    now,
  })
  const servers = [
    [webhookServer(db, config.CHATWOOT_BOT_SECRET, config.CHATWOOT_ACCOUNT_ID), config.PORT],
    [approval, config.APPROVAL_PORT],
  ] as const
  for (const [server, port] of servers) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
  }
  return async () => {
    for (const [server] of servers) {
      server.closeAllConnections()
      server.close()
    }
    await stopWorker()
    await db.end()
  }
}
