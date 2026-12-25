import { param } from '@prisma/orm-postgres/runtime'
import { runAgent, type Recorder } from '../agent/loop.ts'
import type { Message, Model } from '../agent/types.ts'
import type { Helpdesk } from '../chatwoot/client.ts'
import { BIGINT, BOOLEAN, discardUnsent, INT, TEXT, TIMESTAMP, type Db, type Queryable } from '../db.ts'
import type { Store } from '../medusa/client.ts'
import { MAINTENANCE_INTERVAL_MS, runMaintenance } from './maintenance.ts'
import { executeRefund } from '../actions/execute.ts'
import { describeAmount, reviewNote, STATE_FOR_MODEL } from '../actions/messages.ts'
import { insertProposal, proposalsForOrder, type ProposalDraft } from '../actions/proposals.ts'
import type { Models } from '../prisma/contract.d.ts'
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
  message_id: number
  customer_id: string | null
  content: string
}

async function waitingEvents(db: Db, conversationId: number): Promise<Event[]> {
  return db.orm.public.WebhookEvent.select('message_id', 'customer_id', 'content')
    .where({ conversation_id: conversationId, processed_at: null })
    .orderBy((event) => event.message_id.asc())
    .all()
}

async function markProcessed(db: Queryable, events: Event[], runId: number | null) {
  await db.orm.public.WebhookEvent.where((event) => event.message_id.in(events.map(({ message_id }) => message_id))).updateAndCount((_, { fns }) => ({
    processed_at: fns.raw`now()`.returns(TIMESTAMP),
    run_id: runId,
  }))
}

// A new identity gets a new history, so one customer's order data never reaches another.
async function sessionFor(db: Db, conversationId: number, customerId: string | null): Promise<number> {
  const known = await db.orm.public.Conversation.first({ id: conversationId })
  if (known && known.customer_id !== customerId) await discardUnsent(db, conversationId, 'other_customer')
  const rows = await db.query(
    db.raw.sql`insert into conversations (id, customer_id) values (${conversationId}, ${param(customerId, { codecId: TEXT })})
      on conflict (id) do update set
        session = conversations.session + (conversations.customer_id is distinct from excluded.customer_id)::int,
        customer_id = excluded.customer_id
      returning session`
      .returnsRow({ session: INT })
      .build(),
  )
  return rows[0]!.session
}

async function overLimit(db: Db, conversationId: number, history: Message[], events: Event[]): Promise<boolean> {
  const inSession = history.filter((message) => message.role === 'user').length + events.length
  if (inSession > MAX_MESSAGES_PER_SESSION) return true
  const { lastMinute } = await db.orm.public.WebhookEvent.where({ conversation_id: conversationId })
    .where((event, { fns }) => event.received_at.gt(fns.raw`now() - interval '1 minute'`.returns(TIMESTAMP)))
    .aggregate((aggregate) => ({ lastMinute: aggregate.count() }))
  return lastMinute > MAX_MESSAGES_PER_MINUTE
}

// Exactly what JSON.stringify makes of it, so without the fields that are undefined.
const asJson = (message: Message): Models.public_Message['content'] => JSON.parse(JSON.stringify(message))

const handoverNote = (summary: string) => `Handover from the assistant: ${summary}`

// Closes a run: the history, the refund requests, the answered messages, and what has to be sent are
// saved together. If the run is discarded instead, its requests never existed.
async function save(
  { db, approvalUrl }: WorkerDeps,
  run: { id: number; conversationId: number; session: number },
  outcome: { events: Event[]; history: Message[]; drafts: ProposalDraft[]; reply: string; handover: string | null; cause: string },
) {
  const send = [
    { kind: 'reply', content: outcome.reply },
    ...outcome.drafts.map((draft) => ({ kind: 'note', content: reviewNote(draft, approvalUrl) })),
    ...(outcome.handover ? [{ kind: 'note', content: handoverNote(outcome.handover) }, { kind: 'open', content: '' }] : []),
  ]
  await db.transaction(async (tx) => {
    // One at a time, because their order is the order of their IDs.
    for (const message of outcome.history) {
      await tx.orm.public.Message.create({ conversation_id: run.conversationId, session: run.session, content: asJson(message) })
    }
    for (const draft of outcome.drafts) await insertProposal(tx, draft, run.id, run.conversationId)
    for (const message of send) await tx.orm.public.Outbox.create({ conversation_id: run.conversationId, ...message })
    await markProcessed(tx, outcome.events, run.id)
    await tx.orm.public.Run.where({ id: run.id }).updateAndCount({ stop_cause: outcome.cause })
  })
}

const unsent = (db: Db, conversationId: number) =>
  db.orm.public.Outbox.where({ conversation_id: conversationId, done_at: null })
    .orderBy((message) => message.id.asc())
    .all()

// Sends what is waiting, in order, and records each step as soon as it is done.
async function deliver({ db, helpdesk }: WorkerDeps, conversationId: number) {
  const rows = await unsent(db, conversationId)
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
    await db.transaction(async (tx) => {
      await tx.orm.public.Outbox.where({ id: row.id }).updateAndCount((_, { fns }) => ({ done_at: fns.raw`now()`.returns(TIMESTAMP) }))
      // The model has to know what the customer was told.
      const conversation = row.kind === 'result' ? await tx.orm.public.Conversation.first({ id: conversationId }) : null
      if (conversation) {
        const content = asJson({ role: 'assistant', content: row.content })
        await tx.orm.public.Message.create({ conversation_id: conversationId, session: conversation.session, content })
      }
    })
  }
}

async function requestsFor(db: Db, customerId: string, orderNumber: number) {
  const rows = await db.orm.public.Proposal.where({ customer_id: customerId, order_number: orderNumber })
    .orderBy((proposal) => proposal.requested_at.asc())
    .all()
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

    const earlier = await db.orm.public.Message.where({ conversation_id: conversationId, session })
      .orderBy((message) => message.id.asc())
      .all()
    const history = earlier.map((row) => row.content as unknown as Message)
    const question: Message[] = events.map((event) => ({ role: 'user', content: event.content }))

    const { id: runId } = await db.orm.public.Run.create({ conversation_id: conversationId, session, model: model.name, code_version: deps.codeVersion })
    const stopped = (cause: string) => db.orm.public.Run.where({ id: runId }).updateAndCount({ stop_cause: cause })

    const closing = { id: runId, conversationId, session }
    if (await overLimit(db, conversationId, history, events)) {
      const handover = 'The message limit for this conversation was reached.'
      await save(deps, closing, { events, history: [], drafts: [], reply: FALLBACK, handover, cause: 'message_limit' })
      return deliver(deps, conversationId)
    }

    const recorder: Recorder = {
      async modelCall(reply, durationMs) {
        await db.orm.public.ModelCall.create({
          run_id: runId,
          served_by: reply.servedBy,
          stop_reason: reply.stop,
          input_tokens: reply.usage.input,
          cached_tokens: reply.usage.cached,
          output_tokens: reply.usage.output,
          duration_ms: durationMs,
        })
      },
      async toolCall(name, input, result, isError, durationMs) {
        await db.orm.public.ToolCall.create({ run_id: runId, name, input, result, is_error: isError, duration_ms: durationMs })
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
  id: number
  kind: string
  conversation_id: number
  proposal_id: string | null
  attempts: number
}

async function orderKey(db: Db, proposalId: string): Promise<number> {
  const rows = await db.query(db.raw.sql`select hashtext(order_id) as key from proposals where id = ${proposalId}::uuid`.returnsRow({ key: INT }).build())
  return rows[0]!.key
}

// Returns false when there is nothing to do.
export async function runNextJob(deps: WorkerDeps): Promise<boolean> {
  const { db } = deps
  const [job]: Job[] = await db.query(
    db.raw.sql`update jobs set state = 'running', attempts = attempts + 1
      where id = (select id from jobs where state = 'queued' and run_after <= now() order by id for update skip locked limit 1)
      returning id, kind, conversation_id, proposal_id, attempts`
      .returnsRow({ id: BIGINT, kind: TEXT, conversation_id: INT, proposal_id: { codecId: 'pg/uuid@1', nullable: true }, attempts: INT })
      .build(),
  )
  if (!job) return false

  // One run at a time per conversation, and one refund at a time per order: Medusa refuses a refund
  // while the order is being changed by another one.
  const [space, key] = job.kind === 'answer' ? [CONVERSATION_LOCK, job.conversation_id] : [ORDER_LOCK, await orderKey(db, job.proposal_id!)]
  // The lock belongs to its connection, so this one is kept until the job is done.
  const lock = await db.runtime().connection()
  try {
    const [taken] = await lock.query(db.raw.sql`select pg_try_advisory_lock(${space}::int, ${key}::int) as ok`.returnsRow({ ok: BOOLEAN }).build())
    if (!taken!.ok) {
      await db.orm.public.Job.where({ id: job.id }).updateAndCount(({ attempts }, { fns }) => ({
        state: 'queued',
        attempts: fns.raw`${attempts} - 1`.returns(INT),
        run_after: fns.raw`now() + interval '1 second'`.returns(TIMESTAMP),
      }))
      return true
    }
    try {
      await (job.kind === 'answer' ? answerJob(deps, job) : refundJob(deps, job))
    } finally {
      await lock.query(db.raw.sql`select pg_advisory_unlock(${space}::int, ${key}::int) as ok`.returnsRow({ ok: BOOLEAN }).build())
    }
  } finally {
    await lock.release()
  }
  return true
}

const finish = (db: Db, job: Job, state: 'done' | 'failed') => db.orm.public.Job.where({ id: job.id }).updateAndCount({ state })
const again = (db: Db, job: Job, seconds: number) =>
  db.orm.public.Job.where({ id: job.id }).updateAndCount((_, { fns }) => ({
    state: 'queued',
    run_after: fns.raw`now() + make_interval(secs => ${seconds}::int)`.returns(TIMESTAMP),
  }))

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
    const left = await unsent(db, conversationId)
    const waiting = await waitingEvents(db, conversationId)
    const replied = waiting.length === 0 && !left.some((row) => row.kind === 'reply')
    const status = await helpdesk.status(conversationId)
    // Only a conversation the assistant still holds is answered and opened: a resolved one must stay
    // so, unless a refund needs a person.
    if (status === 'pending' && !replied) await helpdesk.reply(conversationId, FALLBACK).catch(report)
    // Opening comes before the notes: it is what puts the conversation in front of staff. If it
    // fails, everything stays waiting and is tried again later.
    if (status === 'pending' || (status !== 'open' && left.some((row) => row.kind === 'reopen'))) await helpdesk.handOver(conversationId)
    const notes = [
      ...left.filter((row) => row.kind === 'note').map((row) => row.content),
      ...left.filter((row) => row.kind === 'result').map((row) => `The customer has not been told this, because sending it failed: ${row.content}`),
    ]
    if (notes.length === 0) notes.push(handoverNote('The assistant could not process the last message.'))
    for (const note of notes) await helpdesk.note(conversationId, note).catch(report)
    await db.orm.public.Outbox.where({ conversation_id: conversationId, done_at: null }).updateAndCount((_, { fns }) => ({ done_at: fns.raw`now()`.returns(TIMESTAMP) }))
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
