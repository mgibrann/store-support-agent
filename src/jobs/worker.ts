import { runAgent, type Recorder } from '../agent/loop.ts'
import type { Message, Model } from '../agent/types.ts'
import type { Helpdesk } from '../chatwoot/client.ts'
import { discardUnsent, transaction, type Db } from '../db.ts'
import type { Store } from '../medusa/client.ts'
import { MAINTENANCE_INTERVAL_MS, runMaintenance } from './maintenance.ts'
import { executeRefund } from '../actions/execute.ts'
import { describeAmount, reviewNote, STATE_FOR_MODEL } from '../actions/messages.ts'
import { insertProposal, proposalsForOrder, type ProposalDraft } from '../actions/proposals.ts'
import type { ToolContext } from '../tools/index.ts'

export const GREETING = "Hi, I'm the store's automated assistant. You can ask for a person at any time."
export const FALLBACK = "Sorry, I can't help with this right now. A member of our team will take over."

const MAX_MESSAGES_PER_SESSION = 30
const MAX_MESSAGES_PER_MINUTE = 10
const RUN_TIME_LIMIT_MS = 90_000
const MAX_RESTARTS = 2
const MAX_ATTEMPTS = 3
const CONVERSATION_LOCK = 4567
const ORDER_LOCK = 4568

export interface WorkerDeps {
  db: Db
  model: Model
  store: Store
  helpdesk: Helpdesk
  codeVersion: string
  // Where staff review refunds, for the links in notes.
  approvalUrl: string
  now: () => Date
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
  const changed = await db.query('select 1 from conversations where id = $1 and customer_id is distinct from $2', [conversationId, customerId])
  if (changed.rowCount) await discardUnsent(db, conversationId, 'other_customer')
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

const handoverNote = (summary: string) => `Handover from the assistant: ${summary}`

// Closes a run: the history, the refund requests, the answered messages, and what has to be sent are
// saved together. If the run is discarded instead, its requests never existed.
async function save(
  { db, approvalUrl }: WorkerDeps,
  run: { id: number; conversationId: number; session: number },
  outcome: { events: Event[]; history: Message[]; drafts: ProposalDraft[]; reply: string; handover: string | null; cause: string },
) {
  const send = [
    ['reply', outcome.reply],
    ...outcome.drafts.map((draft) => ['note', reviewNote(draft, approvalUrl)]),
    ...(outcome.handover ? [['note', handoverNote(outcome.handover)], ['open', '']] : []),
  ]
  await transaction(db, async (client) => {
    for (const message of outcome.history) {
      await client.query('insert into messages (conversation_id, session, content) values ($1, $2, $3)', [
        run.conversationId,
        run.session,
        JSON.stringify(message),
      ])
    }
    for (const draft of outcome.drafts) await insertProposal(client, draft, run.id, run.conversationId)
    for (const [kind, content] of send) {
      await client.query('insert into outbox (conversation_id, kind, content) values ($1, $2, $3)', [run.conversationId, kind, content])
    }
    await markProcessed(client, outcome.events, run.id)
    await client.query('update runs set stop_cause = $2 where id = $1', [run.id, outcome.cause])
  })
}

// Sends what is waiting, in order, and records each step as soon as it is done.
async function deliver({ db, helpdesk }: WorkerDeps, conversationId: number) {
  const { rows } = await db.query('select id, kind, content from outbox where conversation_id = $1 and done_at is null order by id', [conversationId])
  if (rows.length === 0) return
  // If staff hold the conversation by now, the agent says nothing more. Notes and results are still sent.
  const status = await helpdesk.status(conversationId)
  const pending = status === 'pending'
  for (const row of rows) {
    if (row.kind === 'note') await helpdesk.note(conversationId, row.content)
    else if (row.kind === 'result') await helpdesk.reply(conversationId, row.content)
    else if (row.kind === 'reopen' && status !== 'open') await helpdesk.handOver(conversationId)
    else if (pending && row.kind === 'reply') await helpdesk.reply(conversationId, row.content)
    else if (pending && row.kind === 'open') await helpdesk.handOver(conversationId)
    await transaction(db, async (client) => {
      await client.query('update outbox set done_at = now() where id = $1', [row.id])
      // The model has to know what the customer was told.
      if (row.kind === 'result') {
        await client.query('insert into messages (conversation_id, session, content) select id, session, $2 from conversations where id = $1', [
          conversationId,
          JSON.stringify({ role: 'assistant', content: row.content }),
        ])
      }
    })
  }
}

async function requestsFor(db: Db, customerId: string, orderNumber: number) {
  const { rows } = await db.query(
    'select line, quantity, amount, currency, state from proposals where customer_id = $1 and order_number = $2 order by requested_at',
    [customerId, orderNumber],
  )
  return rows.map((row) => ({ line: row.line, quantity: row.quantity, amount: describeAmount(row), state: STATE_FOR_MODEL[row.state as keyof typeof STATE_FOR_MODEL] }))
}

export async function answerConversation(deps: WorkerDeps, conversationId: number): Promise<void> {
  const { db, helpdesk, model } = deps

  for (let restarts = 0; ; restarts++) {
    const events = await waitingEvents(db, conversationId)
    const customerId = events.at(-1)?.customer_id
    // Settled before anything is sent: a new identity discards what was written for the old one.
    const session = customerId === undefined ? undefined : await sessionFor(db, conversationId, customerId)
    // Left over from an attempt that failed while sending.
    await deliver(deps, conversationId)
    if (customerId === undefined || session === undefined) return
    // Staff may have taken over since the webhook arrived.
    if ((await helpdesk.status(conversationId)) !== 'pending') return markProcessed(db, events, null)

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

    const closing = { id: runId, conversationId, session }
    if (await overLimit(db, conversationId, history, events)) {
      const handover = 'The message limit for this conversation was reached.'
      await save(deps, closing, { events, history: [], drafts: [], reply: FALLBACK, handover, cause: 'message_limit' })
      return deliver(deps, conversationId)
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
    const context: ToolContext = {
      store: deps.store,
      customerId,
      now: deps.now,
      requestsFor: (customer, orderNumber) => requestsFor(db, customer, orderNumber),
      proposalsForOrder: (orderId) => proposalsForOrder(db, orderId),
      drafts: [],
      handoffSummary: null,
    }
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

    // A refund's result can come before the first question, so it does not count as an introduction.
    const first = !history.some((message) => message.role === 'user')
    const text = outcome.ok ? outcome.reply : FALLBACK
    const handover = outcome.ok ? context.handoffSummary : `The assistant stopped (${outcome.cause}). Please read the conversation.`
    await save(deps, closing, {
      events,
      drafts: outcome.ok ? context.drafts : [],
      history: [...question, ...(outcome.ok ? outcome.added : [{ role: 'assistant' as const, content: FALLBACK }])],
      reply: first ? `${GREETING}\n\n${text}` : text,
      handover,
      cause: outcome.ok ? (handover ? 'handoff' : 'reply') : outcome.cause,
    })
    return deliver(deps, conversationId)
  }
}

interface Job {
  id: string
  kind: 'answer' | 'refund'
  conversation_id: number
  proposal_id: string | null
  attempts: number
}

// Returns false when there is nothing to do.
export async function runNextJob(deps: WorkerDeps): Promise<boolean> {
  const { db } = deps
  const claimed = await db.query(
    `update jobs set state = 'running', attempts = attempts + 1
     where id = (select id from jobs where state = 'queued' and run_after <= now() order by id for update skip locked limit 1)
     returning id, kind, conversation_id, proposal_id, attempts`,
  )
  const job: Job | undefined = claimed.rows[0]
  if (!job) return false

  // One run at a time per conversation, and one refund at a time per order: Medusa refuses a refund
  // while the order is being changed by another one.
  const lock = await db.connect()
  const key =
    job.kind === 'answer'
      ? { sql: 'select $1::int as space, $2::int as key', values: [CONVERSATION_LOCK, job.conversation_id] }
      : { sql: 'select $1::int as space, hashtext(order_id) as key from proposals where id = $2', values: [ORDER_LOCK, job.proposal_id] }
  try {
    const { rows } = await lock.query(`select space, key, pg_try_advisory_lock(space, key) as ok from (${key.sql}) as wanted`, key.values)
    if (!rows[0].ok) {
      await db.query("update jobs set state = 'queued', attempts = attempts - 1, run_after = now() + interval '1 second' where id = $1", [job.id])
      return true
    }
    try {
      await (job.kind === 'answer' ? answerJob(deps, job) : refundJob(deps, job))
    } finally {
      await lock.query('select pg_advisory_unlock($1, $2)', [rows[0].space, rows[0].key])
    }
  } finally {
    lock.release()
  }
  return true
}

const finish = (db: Db, job: Job, state: 'done' | 'failed') => db.query('update jobs set state = $2 where id = $1', [job.id, state])
const again = (db: Db, job: Job, seconds: number) =>
  db.query("update jobs set state = 'queued', run_after = now() + make_interval(secs => $2) where id = $1", [job.id, seconds])

async function answerJob(deps: WorkerDeps, job: Job) {
  try {
    await answerConversation(deps, job.conversation_id)
    await finish(deps.db, job, 'done')
  } catch (error) {
    console.error(`job ${job.id} failed:`, (error as Error).message)
    if (job.attempts < MAX_ATTEMPTS) return void (await again(deps.db, job, 5))
    await finish(deps.db, job, 'failed')
    await giveUp(deps, job.conversation_id)
  }
}

// Never given up: an approved refund ends as made or as failed. Staff are told when it takes long.
async function refundJob(deps: WorkerDeps, job: Job) {
  try {
    const seconds = await executeRefund(deps, job.proposal_id!)
    await (seconds === null ? finish(deps.db, job, 'done') : again(deps.db, job, seconds))
  } catch (error) {
    console.error(`refund job ${job.id} failed:`, (error as Error).message)
    await again(deps.db, job, Math.min(5 * 2 ** job.attempts, 300))
  }
}

// After a job has failed several times: the customer is told, unless the reply already reached them,
// and staff get the conversation.
async function giveUp({ db, helpdesk }: WorkerDeps, conversationId: number) {
  const report = (error: Error) => console.error(`could not hand over conversation ${conversationId}:`, error.message)
  try {
    const { rows: unsent } = await db.query('select kind, content from outbox where conversation_id = $1 and done_at is null order by id', [conversationId])
    const waiting = await waitingEvents(db, conversationId)
    const replied = waiting.length === 0 && !unsent.some((row) => row.kind === 'reply')
    const status = await helpdesk.status(conversationId)
    // Only a conversation the assistant still holds is answered and opened: a resolved one must stay
    // so, unless a refund needs a person.
    if (status === 'pending' && !replied) await helpdesk.reply(conversationId, FALLBACK).catch(report)
    // Opening comes before the notes: it is what puts the conversation in front of staff. If it
    // fails, everything stays waiting and is tried again later.
    if (status === 'pending' || (status !== 'open' && unsent.some((row) => row.kind === 'reopen'))) await helpdesk.handOver(conversationId)
    const notes = [
      ...unsent.filter((row) => row.kind === 'note').map((row) => row.content),
      ...unsent.filter((row) => row.kind === 'result').map((row) => `The customer has not been told this, because sending it failed: ${row.content}`),
    ]
    if (notes.length === 0) notes.push(handoverNote('The assistant could not process the last message.'))
    for (const note of notes) await helpdesk.note(conversationId, note).catch(report)
    await db.query('update outbox set done_at = now() where conversation_id = $1 and done_at is null', [conversationId])
    await markProcessed(db, waiting, null)
  } catch (error) {
    report(error as Error)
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
  const tend = () => void runMaintenance(deps).catch((error) => console.error('maintenance failed:', error.message))
  tend()
  const timer = setInterval(tend, MAINTENANCE_INTERVAL_MS)
  return async () => {
    running = false
    clearInterval(timer)
    await Promise.all(loops)
  }
}
