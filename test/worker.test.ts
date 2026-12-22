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
beforeEach(() => db.query('truncate jobs, messages, model_calls, tool_calls, webhook_events, runs, conversations restart identity'))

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
