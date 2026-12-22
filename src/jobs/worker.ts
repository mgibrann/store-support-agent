import { runAgent, type Recorder } from '../agent/loop.ts'
import type { Message, Model } from '../agent/types.ts'
import type { Helpdesk } from '../chatwoot/client.ts'
import { transaction, type Db } from '../db.ts'
import type { Store } from '../medusa/client.ts'
import type { ToolContext } from '../tools/index.ts'

export const GREETING = "Hi, I'm the store's automated assistant. You can ask for a person at any time."
export const FALLBACK = "Sorry, I can't help with this right now. A member of our team will take over."

const MAX_MESSAGES_PER_SESSION = 30
const MAX_MESSAGES_PER_MINUTE = 10
const RUN_TIME_LIMIT_MS = 90_000
const MAX_RESTARTS = 2
const MAX_ATTEMPTS = 3
const LOCK_NAMESPACE = 4567

export interface WorkerDeps {
  db: Db
  model: Model
  store: Store
  helpdesk: Helpdesk
  codeVersion: string
}

interface Event {
  message_id: string
  customer_id: string | null
  content: string
}

async function waitingEvents(db: Db, conversationId: number): Promise<Event[]> {
  const { rows } = await db.query(
    'select message_id, customer_id, content from webhook_events where conversation_id = $1 and processed_at is null order by message_id',
    [conversationId],
  )
  return rows
}

async function markProcessed(db: Pick<Db, 'query'>, events: Event[], runId: number | null) {
  await db.query('update webhook_events set processed_at = now(), run_id = $2 where message_id = any($1::bigint[])', [
    events.map((event) => event.message_id),
    runId,
  ])
}

// A new identity gets a new history, so one customer's order data never reaches another.
async function sessionFor(db: Db, conversationId: number, customerId: string | null): Promise<number> {
  const { rows } = await db.query(
    `insert into conversations (id, customer_id) values ($1, $2)
     on conflict (id) do update set
       session = conversations.session + (conversations.customer_id is distinct from excluded.customer_id)::int,
       customer_id = excluded.customer_id
     returning session`,
    [conversationId, customerId],
  )
  return rows[0].session
}

async function overLimit(db: Db, conversationId: number, history: Message[], events: Event[]): Promise<boolean> {
  const inSession = history.filter((message) => message.role === 'user').length + events.length
  if (inSession > MAX_MESSAGES_PER_SESSION) return true
  const { rows } = await db.query(
    "select count(*)::int as n from webhook_events where conversation_id = $1 and received_at > now() - interval '1 minute'",
    [conversationId],
  )
  return rows[0].n > MAX_MESSAGES_PER_MINUTE
}

async function handOver(helpdesk: Helpdesk, conversationId: number, summary: string) {
  await helpdesk.note(conversationId, `Handover from the assistant: ${summary}`)
  await helpdesk.handOver(conversationId)
}

export async function answerConversation(deps: WorkerDeps, conversationId: number): Promise<void> {
  const { db, helpdesk, model } = deps

  for (let restarts = 0; ; restarts++) {
    const events = await waitingEvents(db, conversationId)
    if (events.length === 0) return
    // Staff may have taken over since the webhook arrived.
    if ((await helpdesk.status(conversationId)) !== 'pending') return markProcessed(db, events, null)

    const customerId = events.at(-1)!.customer_id
    const session = await sessionFor(db, conversationId, customerId)
    const { rows } = await db.query('select content from messages where conversation_id = $1 and session = $2 order by id', [conversationId, session])
    const history: Message[] = rows.map((row) => row.content)
    const question: Message[] = events.map((event) => ({ role: 'user', content: event.content }))

    const run = await db.query('insert into runs (conversation_id, session, model, code_version) values ($1, $2, $3, $4) returning id', [
      conversationId,
      session,
      model.name,
      deps.codeVersion,
    ])
    const runId = Number(run.rows[0].id)
    const stopped = (cause: string) => db.query('update runs set stop_cause = $2 where id = $1', [runId, cause])

    if (await overLimit(db, conversationId, history, events)) {
      await helpdesk.reply(conversationId, FALLBACK)
      await handOver(helpdesk, conversationId, 'The message limit for this conversation was reached.')
      await markProcessed(db, events, runId)
      await stopped('message_limit')
      return
    }

    const recorder: Recorder = {
      async modelCall(reply, durationMs) {
        await db.query(
          `insert into model_calls (run_id, served_by, stop_reason, input_tokens, cached_tokens, output_tokens, duration_ms)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [runId, reply.servedBy, reply.stop, reply.usage.input, reply.usage.cached, reply.usage.output, durationMs],
        )
      },
      async toolCall(name, input, result, isError, durationMs) {
        await db.query('insert into tool_calls (run_id, name, input, result, is_error, duration_ms) values ($1, $2, $3, $4, $5, $6)', [
          runId,
          name,
          input,
          result,
          isError,
          durationMs,
        ])
      },
    }
    const context: ToolContext = { store: deps.store, customerId, handoffSummary: null }
    const outcome = await runAgent(model, [...history, ...question], context, recorder, AbortSignal.timeout(RUN_TIME_LIMIT_MS))

    if ((await helpdesk.status(conversationId)) !== 'pending') {
      await markProcessed(db, events, runId)
      await stopped('staff_took_over')
      return
    }
    // The customer wrote again while the agent was working: answer everything together.
    if (restarts < MAX_RESTARTS && (await waitingEvents(db, conversationId)).length > events.length) {
      await stopped('newer_message')
      continue
    }

    const first = !history.some((message) => message.role === 'assistant')
    const text = outcome.ok ? outcome.reply : FALLBACK
    await helpdesk.reply(conversationId, first ? `${GREETING}\n\n${text}` : text)

    const summary = outcome.ok ? context.handoffSummary : `The assistant stopped (${outcome.cause}). Please read the conversation.`
    if (summary) await handOver(helpdesk, conversationId, summary)

    await transaction(db, async (client) => {
      const added: Message[] = [...question, ...(outcome.ok ? outcome.added : [{ role: 'assistant' as const, content: FALLBACK }])]
      for (const message of added) {
        await client.query('insert into messages (conversation_id, session, content) values ($1, $2, $3)', [
          conversationId,
          session,
          JSON.stringify(message),
        ])
      }
      await markProcessed(client, events, runId)
      await client.query('update runs set stop_cause = $2 where id = $1', [runId, outcome.ok ? (summary ? 'handoff' : 'reply') : outcome.cause])
    })
    return
  }
}

// Returns false when there is nothing to do.
export async function runNextJob(deps: WorkerDeps): Promise<boolean> {
  const { db } = deps
  const claimed = await db.query(
    `update jobs set state = 'running', attempts = attempts + 1
     where id = (select id from jobs where state = 'queued' and run_after <= now() order by id for update skip locked limit 1)
     returning id, conversation_id, attempts`,
  )
  const job = claimed.rows[0]
  if (!job) return false
  const finish = (state: string, delaySeconds = 0) =>
    db.query('update jobs set state = $2, run_after = now() + make_interval(secs => $3) where id = $1', [job.id, state, delaySeconds])

  // One run at a time per conversation.
  const lock = await db.connect()
  try {
    const got = await lock.query('select pg_try_advisory_lock($1, $2) as ok', [LOCK_NAMESPACE, job.conversation_id])
    if (!got.rows[0].ok) {
      await db.query("update jobs set state = 'queued', attempts = attempts - 1, run_after = now() + interval '1 second' where id = $1", [job.id])
      return true
    }
    try {
      await answerConversation(deps, job.conversation_id)
      await finish('done')
    } catch (error) {
      console.error(`job ${job.id} failed:`, (error as Error).message)
      if (job.attempts < MAX_ATTEMPTS) await finish('queued', 5)
      else {
        await finish('failed')
        await giveUp(deps, job.conversation_id)
      }
    } finally {
      await lock.query('select pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, job.conversation_id])
    }
  } finally {
    lock.release()
  }
  return true
}

async function giveUp(deps: WorkerDeps, conversationId: number) {
  try {
    await deps.helpdesk.reply(conversationId, FALLBACK)
    await handOver(deps.helpdesk, conversationId, 'The assistant could not process the last message.')
    await markProcessed(deps.db, await waitingEvents(deps.db, conversationId), null)
  } catch (error) {
    console.error(`could not hand over conversation ${conversationId}:`, (error as Error).message)
  }
}

export function startWorker(deps: WorkerDeps, concurrency = 3): () => Promise<void> {
  let running = true
  async function loop() {
    while (running) {
      const worked = await runNextJob(deps).catch((error) => {
        console.error('worker error:', error.message)
        return false
      })
      if (!worked) await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  const loops = Array.from({ length: concurrency }, loop)
  return async () => {
    running = false
    await Promise.all(loops)
  }
}
