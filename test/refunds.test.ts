// From a request in the chat to the money and the message about it, with a scripted model and a fake store.
import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { IN_FLIGHT_MS } from '../src/actions/execute.ts'
import { approve, EXPIRY_MS, getProposal, reject } from '../src/actions/proposals.ts'
import { accept } from '../src/app.ts'
import { addStaff } from '../src/approval/auth.ts'
import { runMaintenance } from '../src/jobs/maintenance.ts'
import { runNextJob, type WorkerDeps } from '../src/jobs/worker.ts'
import { medusaStore } from '../src/medusa/client.ts'
import { emptyDb, fakeHelpdesk, fakeStore, NOW, say, scripted, testDb, usd, use } from './helpers.ts'

const { db, sql, end } = await testDb()
after(end)
beforeEach(() => emptyDb(sql))

const lampRefund = (quantity = 1) => use('propose_refund', { order_number: 7, line: 1, quantity, reason: 'damaged', customer_words: 'It arrived broken' })

async function shop(...replies: Parameters<typeof scripted>) {
  await addStaff(db, 'rina@shop.example', 'a long enough password')
  const { rows } = await sql.query('select id::int, email from staff')
  const { helpdesk, state: chat } = fakeHelpdesk()
  const store = fakeStore()
  const model = scripted(...replies)
  const clock = { now: NOW }
  const deps: WorkerDeps = { db, model, helpdesk, store, codeVersion: 'test', approvalUrl: 'http://approval.test', now: () => clock.now }
  let message = 0
  // Makes everything due and works until nothing is left that can be done now.
  const work = async () => {
    await sql.query("update jobs set run_after = now() where state = 'queued'")
    while (await runNextJob(deps));
  }
  return {
    staff: rows[0] as { id: number; email: string },
    chat,
    store,
    model,
    deps,
    work,
    later: (ms: number) => void (clock.now = new Date(clock.now.getTime() + ms)),
    async write(content: string, customerId = 'cus_andi') {
      await accept(db, { kind: 'message', messageId: ++message, conversationId: 9, customerId, content }, 'delivery')
      await work()
    },
    proposals: async () => (await sql.query('select * from proposals order by requested_at, id')).rows,
    states: async () => (await sql.query('select state from proposals order by requested_at, id')).rows.map((row) => row.state),
    history: async () => (await sql.query('select to_state from proposal_events order by id')).rows.map((row) => row.to_state),
  }
}

// A shop with one request, approved and not executed yet.
async function approved(...replies: Parameters<typeof scripted>) {
  const s = await shop(lampRefund(), say('Staff will look at it.'), ...replies)
  await s.write('My lamp is broken')
  const [proposal] = await s.proposals()
  assert.equal(await approve(db, proposal.id, s.staff, NOW), 'done')
  return { ...s, id: proposal.id as string }
}

test('a refund goes from chat to store after approval, and the customer is told once', async () => {
  const s = await shop(lampRefund(), say('Staff will look at it.'), say('You are welcome.'))
  await s.write('My lamp is broken')
  const [proposal] = await s.proposals()
  assert.deepEqual([proposal.state, proposal.amount, s.store.state.requests.length], ['proposed', '34.00', 0])
  assert.match(s.chat.sent[1]!, new RegExp(`^note: .*http://approval.test/proposals/${proposal.id}$`))

  await approve(db, proposal.id, s.staff, NOW)
  await s.work()
  assert.deepEqual(s.store.state.requests, [{ key: proposal.id, amount: '34.00' }])
  assert.deepEqual(await s.history(), ['proposed', 'approved', 'executing', 'executed'])
  assert.equal(s.chat.sent[2], 'Your refund of 34.00 USD for 1 x Desk Lamp (order 7) has been made.')
  assert.equal((await getProposal(db, proposal.id))!.medusa_refund_id, 'ref_1')

  await s.write('thanks')
  assert.ok(s.model.seen.at(-1)!.some((message) => message.role === 'assistant' && message.content === s.chat.sent[2]))
  assert.equal(s.chat.sent.length, 4)
})

test('a second request for the same line is refused while it waits and after the refund', async () => {
  const s = await shop(lampRefund(), say('Waiting.'), lampRefund(), say('Still waiting.'), lampRefund(), say('Already refunded.'))
  await s.write('My lamp is broken')
  await s.write('Refund my lamp')
  await approve(db, (await s.proposals())[0].id, s.staff, NOW)
  await s.work()
  await s.write('Refund my lamp again')
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['executed'], 1])
  const { rows } = await sql.query("select result::json->>'refused' as refused from tool_calls order by id")
  assert.deepEqual(rows.map((row) => row.refused), [null, 'already_handled', 'already_handled'])
})

test('approving twice at the same moment pays once', async () => {
  const s = await shop(lampRefund(), say('Waiting.'))
  await s.write('My lamp is broken')
  const { id } = (await s.proposals())[0]
  const results = await Promise.all([1, 2, 3].map(() => approve(db, id, s.staff, NOW)))
  assert.deepEqual(results.sort(), ['done', 'not_waiting', 'not_waiting'])
  await s.work()
  assert.equal(s.store.state.requests.length, 1)
  assert.equal(await reject(db, id, s.staff, 'too late', NOW), 'not_waiting')
})

test('a request that never arrived is sent again with the same key', async () => {
  const s = await approved()
  s.store.state.behaviour = ['lost_before']
  await s.work()
  assert.deepEqual(await s.states(), ['unknown'])
  await s.work()
  assert.deepEqual(s.store.state.requests.map((request) => request.key), [s.id, s.id])
  assert.deepEqual([await s.states(), s.store.state.refundable.refunds.length], [['executed'], 1])
})

test('a timeout after the money moved is found on the order and not paid again', async () => {
  const s = await approved()
  s.store.state.behaviour = ['lost_after']
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['executed'], 1])
})

test('a restart in the middle of a refund does not pay again', async () => {
  const s = await approved()
  s.store.state.behaviour = ['crash_after']
  await s.work()
  assert.deepEqual(await s.states(), ['executing'])
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['executed'], 1])
  assert.deepEqual(await s.history(), ['proposed', 'approved', 'executing', 'unknown', 'executed'])
})

test('a refusal counts as failed only when the refund is not on the order', async () => {
  const paid = await approved()
  paid.store.state.behaviour = ['refused_but_paid']
  await paid.work()
  assert.deepEqual(await paid.states(), ['executed'])

  await emptyDb(sql)
  const refused = await approved()
  refused.store.state.behaviour = ['refused']
  await refused.work()
  assert.deepEqual([await refused.states(), refused.chat.status], [['failed'], 'open'])
  assert.match(refused.chat.sent[2]!, /could not complete the refund/)
})

test('when the store is busy with the order, the refund is tried again and the customer is not told it failed', async (t) => {
  const s = await approved()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'The request conflicted with another request.' }, { status: 409 }))
  t.mock.method(s.store, 'refund', medusaStore('http://medusa.test', 'key').refund, { times: 1 })
  await s.work()
  assert.deepEqual([await s.states(), s.chat.status, s.chat.sent.length], [['unknown'], 'pending', 2])
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.refundable.refunds.length], [['executed'], 1])
})

test('a refund the store has not finished is waited for, and not sent again', async () => {
  const s = await approved()
  s.store.state.behaviour = ['pending']
  await s.work()
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['unknown'], 1])
  s.store.pay(s.id, '34.00')
  await s.work()
  assert.deepEqual(await s.states(), ['executed'])
})

test('an order that changed after approval is not refunded', async () => {
  const s = await approved()
  s.store.state.refundable.canceled = true
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length, s.chat.status], [['failed'], 0, 'open'])
})

test('a slow approval does not make a request too late', async () => {
  const s = await shop(lampRefund(), say('Waiting.'))
  s.store.state.refundable.lines[0]!.deliveries[0]!.at = new Date(NOW.getTime() - 29.5 * 86_400_000)
  await s.write('My lamp is broken')
  s.later(EXPIRY_MS - 1000)
  assert.equal(await approve(db, (await s.proposals())[0].id, s.staff, s.deps.now()), 'done')
  await s.work()
  assert.deepEqual(await s.states(), ['executed'])
})

test('a request without an answer is not called failed while it may still go through', async () => {
  const s = await approved()
  s.store.state.behaviour = ['lost_before']
  await s.work()
  // Medusa has started on it: the order shows an open change, but no refund yet.
  s.store.state.refundable.openChange = true
  await s.work()
  assert.deepEqual(await s.states(), ['unknown'])
  s.later(IN_FLIGHT_MS)
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['failed'], 1])
})

test('when the store cannot be read, nothing is sent, and it is tried again', async () => {
  const s = await approved()
  s.store.state.unreadable = true
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['approved'], 0])
  s.store.state.unreadable = false
  await s.work()
  assert.deepEqual(await s.states(), ['executed'])
})

test('a rejection is told to the customer and is final for the line', async () => {
  const s = await shop(lampRefund(), say('Waiting.'), lampRefund(), say('It was rejected.'))
  await s.write('My lamp is broken')
  await reject(db, (await s.proposals())[0].id, s.staff, 'The photo shows no damage', NOW)
  await s.work()
  assert.match(s.chat.sent[2]!, /did not approve it/)
  assert.ok(!s.chat.sent[2]!.includes('photo'))
  await s.write('Try again')
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['rejected'], 0])
})

test('a request nobody decided expires after 48 hours and goes to staff', async () => {
  const s = await shop(lampRefund(), say('Waiting.'))
  await s.write('My lamp is broken')
  s.later(EXPIRY_MS - 1)
  await runMaintenance(s.deps)
  assert.deepEqual(await s.states(), ['proposed'])
  s.later(1)
  assert.equal(await approve(db, (await s.proposals())[0].id, s.staff, s.deps.now()), 'not_waiting')
  await runMaintenance(s.deps)
  await s.work()
  assert.deepEqual([await s.states(), s.chat.status], [['expired'], 'open'])
})

test('staff are told once when a refund stays unconfirmed for 30 minutes', async () => {
  const s = await approved()
  s.store.state.behaviour = ['pending']
  await s.work()
  s.later(30 * 60_000)
  await runMaintenance(s.deps)
  await runMaintenance(s.deps)
  await s.work()
  assert.equal(s.chat.sent.filter((content) => content.includes('30 minutes')).length, 1)
  assert.equal(s.chat.status, 'open')
})

test('while the helpdesk is down, a result is tried again without piling up jobs', async (t) => {
  const s = await approved()
  const down = t.mock.method(s.deps.helpdesk, 'status', async () => {
    throw new Error('down')
  })
  const answerJobs = async () => (await sql.query("select count(*)::int as n from jobs where kind = 'answer'")).rows[0].n
  const retry = async () => {
    await sql.query("update outbox set created_at = now() - interval '2 minutes'")
    await runMaintenance(s.deps)
    for (let attempt = 0; attempt < 3; attempt++) await s.work()
  }
  for (let attempt = 0; attempt < 3; attempt++) await s.work()
  const before = await answerJobs()
  await retry()
  await retry()
  assert.equal(await answerJobs(), before)
  down.mock.restore()
  await retry()
  assert.equal(s.chat.sent.filter((content) => content.includes('has been made')).length, 1)
})

test('when staff refund a stuck request by hand, it is not paid again and the customer is not told that no money moved', async () => {
  const s = await approved()
  s.store.state.behaviour = ['lost_before']
  await s.work()
  s.later(30 * 60_000)
  s.store.pay('made by staff', '34.00')
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['failed'], 1])
  assert.match(s.chat.sent[2]!, /could not complete the refund .* automatically/)
  assert.ok(!s.chat.sent[2]!.includes('No money'))
})

test('the result is sent after staff took over, but not to another customer', async () => {
  const s = await approved()
  s.chat.status = 'open'
  await s.work()
  assert.match(s.chat.sent.at(-1)!, /has been made/)

  await emptyDb(sql)
  const other = await approved(say('Hello.'))
  await accept(db, { kind: 'message', messageId: 50, conversationId: 9, customerId: 'cus_sari', content: 'hi' }, 'delivery')
  await sql.query("update jobs set state = 'done' where kind = 'refund'")
  await other.work()
  await sql.query("update jobs set state = 'queued' where kind = 'refund'")
  await other.work()
  assert.deepEqual(await other.states(), ['executed'])
  assert.ok(!other.chat.sent.some((content) => content.startsWith('Your refund')))
  assert.match(other.chat.sent.at(-1)!, /^note: .*another customer/)
})

test('a request from a run that is discarded is never stored', async () => {
  const s = await shop(lampRefund(), () => ((s.chat.status = 'open'), say('Too late.')))
  await s.write('My lamp is broken')
  assert.deepEqual([await s.proposals(), s.chat.sent], [[], []])
})

test('two lines of one order are refunded one after the other', async (t) => {
  const both = use('propose_refund', { order_number: 7, line: 2, quantity: 1, reason: 'wrong_item', customer_words: 'Wrong book' }, 'call_2')
  const s = await shop(lampRefund(2), both, say('Two requests.'))
  await s.write('Both are wrong')
  for (const proposal of await s.proposals()) await approve(db, proposal.id, s.staff, NOW)
  const { refund } = s.store
  let atOnce = 0
  t.mock.method(s.store, 'refund', async (request: Parameters<typeof refund>[0]) => {
    assert.equal(++atOnce, 1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    atOnce--
    return refund(request)
  })
  await Promise.all([s.work(), s.work()])
  await s.work()
  assert.deepEqual(await s.states(), ['executed', 'executed'])
  assert.equal(s.store.state.refundable.payments[0]!.refunded, usd('77'))
})

test('a request, its message to staff, and its job are saved together or not at all', async () => {
  const s = await shop(lampRefund(), say('Waiting.'), lampRefund(), say('Waiting.'))
  const refuse = (table: string, kind: string) => sql.query(`alter table ${table} add constraint refuse check (kind <> '${kind}') not valid`)
  const allow = (table: string) => sql.query(`alter table ${table} drop constraint refuse`)

  await refuse('outbox', 'note')
  await s.write('My lamp is broken').finally(() => allow('outbox'))
  assert.deepEqual([await s.proposals(), await s.history(), s.chat.sent], [[], [], []])
  await s.work()
  assert.deepEqual([await s.states(), s.chat.sent.length], [['proposed'], 2])

  const { id } = (await s.proposals())[0]
  await refuse('jobs', 'refund')
  await assert.rejects(approve(db, id, s.staff, NOW).finally(() => allow('jobs')))
  assert.deepEqual([await s.states(), await s.history()], [['proposed'], ['proposed']])
})

test('when saving an approval fails at the last moment, no refund job is left behind', async () => {
  const s = await shop(lampRefund(), say('Waiting.'))
  await s.write('My lamp is broken')
  const { id } = (await s.proposals())[0]
  // Deferred, so it fails at the commit, after every statement of the approval has succeeded.
  await sql.query(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused at commit'; end $$;
    create constraint trigger refuse after update on proposals deferrable initially deferred for each row execute function refuse()`)
  try {
    await assert.rejects(approve(db, id, s.staff, NOW))
  } finally {
    await sql.query('drop function refuse cascade')
  }
  const { rows } = await sql.query("select id from jobs where kind = 'refund'")
  assert.deepEqual([rows, await s.states(), await s.history()], [[], ['proposed'], ['proposed']])

  await approve(db, id, s.staff, NOW)
  await s.work()
  assert.deepEqual([await s.states(), s.store.state.requests.length], [['executed'], 1])
})

test('the audit log cannot be changed', async () => {
  await approved()
  await assert.rejects(sql.query("update proposal_events set actor = 'nobody'"), /append only/)
  await assert.rejects(sql.query('delete from proposal_events'), /append only/)
})
