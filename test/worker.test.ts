// Needs the PostgreSQL from infra/medusa. Uses its own database, which it empties.
import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { accept } from '../src/app.ts'
import type { Helpdesk } from '../src/chatwoot/client.ts'
import { openDb } from '../src/db.ts'
import { FALLBACK, GREETING, runNextJob, type WorkerDeps } from '../src/jobs/worker.ts'
import { fakeStore, say, scripted, use } from './helpers.ts'

const db = await openDb(process.env.TEST_DATABASE_URL ?? 'postgres://postgres:medusa-local-only@localhost:5434/support_agent_test')
after(() => db.end())
beforeEach(() => db.query('truncate outbox, jobs, messages, model_calls, tool_calls, webhook_events, runs, conversations restart identity'))

function fakeHelpdesk() {
  const sent: string[] = []
  const state = { status: 'pending', sent }
  const helpdesk: Helpdesk = {
    status: async () => state.status,
    reply: async (_id, content) => void sent.push(content),
    note: async (_id, content) => void sent.push(`note: ${content}`),
    handOver: async () => void (state.status = 'open'),
  }
  return { helpdesk, state }
}

const incoming = (messageId: number, content: string, customerId: string | null = 'cus_andi') =>
  accept(db, { kind: 'message', messageId, conversationId: 9, customerId, content }, 'delivery')

async function drain(deps: WorkerDeps) {
  while (await runNextJob(deps));
}

const deps = (model: ReturnType<typeof scripted>, helpdesk: Helpdesk): WorkerDeps => ({ db, model, helpdesk, store: fakeStore(), codeVersion: 'test' })

test('the same delivery twice gives one reply, and only the first reply introduces the assistant', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  const model = scripted(say('One.'), say('Two.'))
  await incoming(1, 'hello')
  await incoming(1, 'hello')
  await drain(deps(model, helpdesk))
  await incoming(2, 'again')
  await drain(deps(model, helpdesk))
  assert.deepEqual(state.sent, [`${GREETING}\n\nOne.`, 'Two.'])
  assert.deepEqual(model.seen[1]!.map((message) => message.role), ['system', 'user', 'assistant', 'user'])
})

test('a handoff replies first, then leaves a note and opens the conversation', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  await incoming(1, 'my lamp is broken')
  await drain(deps(scripted(use('handoff', { summary: 'Broken lamp' }), say('A staff member will take over.')), helpdesk))
  assert.equal(state.status, 'open')
  assert.equal(state.sent[1], 'note: Handover from the assistant: Broken lamp')
})

test('when staff take over during a run, the reply is dropped', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  await incoming(1, 'hello')
  await drain(deps(scripted(() => ((state.status = 'open'), say('Too late.'))), helpdesk))
  assert.deepEqual(state.sent, [])
})

test('a message sent during a run is answered together with the first', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  const model = scripted(async () => (await incoming(2, 'order 7'), say('Stale.')), say('Fresh.'))
  await incoming(1, 'where is my order')
  await drain(deps(model, helpdesk))
  assert.deepEqual(state.sent, [`${GREETING}\n\nFresh.`])
  assert.deepEqual(model.seen[1]!.slice(1).map((message) => message.content), ['where is my order', 'order 7'])
})

test('a change of identity or a resolved conversation starts a new history', async () => {
  const { helpdesk } = fakeHelpdesk()
  const model = scripted(say('A'), say('B'), say('C'))
  await incoming(1, 'secret of andi', 'cus_andi')
  await drain(deps(model, helpdesk))
  await incoming(2, 'who am i', null)
  await drain(deps(model, helpdesk))
  await accept(db, { kind: 'resolved', conversationId: 9 }, null)
  await incoming(3, 'new question', null)
  await drain(deps(model, helpdesk))
  assert.deepEqual(model.seen[1]!.slice(1).map((message) => message.content), ['who am i'])
  assert.deepEqual(model.seen[2]!.slice(1).map((message) => message.content), ['new question'])
})

test('when the model is unavailable, the customer is told and staff take over', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  await incoming(1, 'hello')
  await drain(deps(scripted(), helpdesk))
  assert.equal(state.status, 'open')
  assert.equal(state.sent[0], `${GREETING}\n\n${FALLBACK}`)
})

test('runs and tool calls are recorded', async () => {
  const { helpdesk } = fakeHelpdesk()
  await incoming(1, 'order 7')
  await drain(deps(scripted(use('get_order', { order_number: 7 }), say('Shipped.')), helpdesk))
  const { rows } = await db.query('select r.stop_cause, t.name, (select count(*)::int from model_calls) as calls from runs r join tool_calls t on t.run_id = r.id')
  assert.deepEqual(rows, [{ stop_cause: 'reply', name: 'get_order', calls: 2 }])
})

// A retried job waits a few seconds; this makes it due at once.
async function retry(workerDeps: WorkerDeps) {
  await db.query('update jobs set run_after = now()')
  await drain(workerDeps)
}

function failingOnce(helpdesk: Helpdesk, method: 'reply' | 'note' | 'handOver'): Helpdesk {
  let failed = false
  const real = helpdesk[method] as (...args: unknown[]) => Promise<void>
  return {
    ...helpdesk,
    [method]: async (...args: unknown[]) => {
      if (!failed) {
        failed = true
        throw new Error(`${method} failed`)
      }
      await real(...args)
    },
  }
}

for (const method of ['reply', 'note', 'handOver'] as const) {
  test(`when ${method} fails once, the retry neither runs the model again nor repeats a message`, async () => {
    const { helpdesk, state } = fakeHelpdesk()
    const model = scripted(use('handoff', { summary: 'Broken lamp' }), say('Staff will take over.'))
    const workerDeps = deps(model, failingOnce(helpdesk, method))
    await incoming(1, 'my lamp is broken')
    await drain(workerDeps)
    await retry(workerDeps)
    assert.deepEqual(state.sent, [`${GREETING}\n\nStaff will take over.`, 'note: Handover from the assistant: Broken lamp'])
    assert.equal(state.status, 'open')
    assert.equal(model.seen.length, 2)
  })
}

test('more than 10 messages in a minute go to staff without a model call', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  const model = scripted()
  for (let id = 1; id <= 11; id++) await incoming(id, `message ${id}`)
  await drain(deps(model, helpdesk))
  assert.deepEqual([state.sent[0], state.status, model.seen.length], [FALLBACK, 'open', 0])
  assert.match(state.sent[1]!, /message limit/)
})

async function withEarlierMessages(count: number) {
  await db.query("insert into conversations (id, customer_id) values (9, 'cus_andi')")
  await db.query(
    "insert into messages (conversation_id, session, content) select 9, 1, json_build_object('role', 'user', 'content', n::text) from generate_series(1, $1::int) n",
    [count],
  )
}

test('the 30th message of a conversation is answered and the 31st goes to staff', async () => {
  const thirtieth = fakeHelpdesk()
  await withEarlierMessages(29)
  await incoming(1, 'thirtieth')
  await drain(deps(scripted(say('Still here.')), thirtieth.helpdesk))
  assert.equal(thirtieth.state.status, 'pending')

  const next = fakeHelpdesk()
  await incoming(2, 'thirty-first')
  await drain(deps(scripted(), next.helpdesk))
  assert.deepEqual([next.state.sent[0], next.state.status], [FALLBACK, 'open'])
})

const jobStates = async () => (await db.query('select state from jobs order by id')).rows.map((row) => row.state)

async function failThreeTimes(workerDeps: WorkerDeps) {
  await incoming(1, 'my lamp is broken')
  await drain(workerDeps)
  await retry(workerDeps)
  await retry(workerDeps)
}

test('a reply that can never be sent still ends with staff holding the conversation', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  const model = scripted(say('Hello.'))
  const reply = async () => {
    throw new Error('reply failed')
  }
  await failThreeTimes(deps(model, { ...helpdesk, reply }))
  assert.deepEqual([state.status, await jobStates(), model.seen.length], ['open', ['failed'], 1])
  assert.deepEqual(state.sent, ['note: Handover from the assistant: The assistant could not process the last message.'])
})

test('when only the note keeps failing, the reply is not followed by an apology', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  const note = async () => {
    throw new Error('note failed')
  }
  await failThreeTimes(deps(scripted(use('handoff', { summary: 'Broken lamp' }), say('Staff will take over.')), { ...helpdesk, note }))
  assert.deepEqual([state.sent, state.status], [[`${GREETING}\n\nStaff will take over.`], 'open'])
})

test('a second worker does not start on a conversation that is being answered', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const model = scripted(async () => (started.resolve(), await gate.promise, say('Once.')))
  await incoming(1, 'a')
  await incoming(2, 'b')
  const first = runNextJob(deps(model, helpdesk))
  await started.promise
  await runNextJob(deps(model, helpdesk))
  assert.deepEqual([model.seen.length, await jobStates()], [1, ['running', 'queued']])
  gate.resolve()
  await first
  await retry(deps(model, helpdesk))
  assert.deepEqual([state.sent.length, model.seen.length], [1, 1])
})

for (const change of ['another customer', 'a resolved conversation'] as const) {
  test(`a reply that was never sent is dropped after ${change}`, async () => {
    const { helpdesk, state } = fakeHelpdesk()
    let down = true
    const flaky: Helpdesk = {
      ...helpdesk,
      reply: async (id, content) => (down ? Promise.reject(new Error('down')) : helpdesk.reply(id, content)),
      handOver: async (id) => (down ? Promise.reject(new Error('down')) : helpdesk.handOver(id)),
    }
    const workerDeps = deps(scripted(say('Order of andi.'), say('Hello.')), flaky)
    await failThreeTimes(workerDeps)
    down = false
    if (change === 'a resolved conversation') await accept(db, { kind: 'resolved', conversationId: 9 }, null)
    await incoming(2, 'hi', change === 'another customer' ? 'cus_sari' : 'cus_andi')
    await drain(workerDeps)
    assert.deepEqual([state.sent, state.status], [[`${GREETING}\n\nHello.`], 'pending'])
  })
}

test('giving up does not reopen a conversation that was resolved meanwhile', async () => {
  const { helpdesk, state } = fakeHelpdesk()
  let attempts = 0
  const reply = async () => {
    if (++attempts === 3) state.status = 'resolved'
    throw new Error('reply failed')
  }
  await failThreeTimes(deps(scripted(say('Hello.')), { ...helpdesk, reply }))
  assert.deepEqual([state.status, await jobStates()], ['resolved', ['failed']])
})
