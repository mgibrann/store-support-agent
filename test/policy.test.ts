import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAmount, shareOf, showAmount, toDecimal } from '../src/money.ts'
import { decideRefund, REFUND_WINDOW_MS, type OrderLine, type PriorProposal, type RefundOrder, type RefundRequest } from '../src/policy/refund.ts'
import { proposeRefund } from '../src/tools/propose-refund.ts'
import { fakeStore, NOW, refundOrder, toolContext, usd } from './helpers.ts'

const request: RefundRequest = { lineId: 'item_lamp', quantity: 1, reason: 'damaged', requestedAt: NOW }
const lamp = (change: Partial<OrderLine>) => ({ lines: [{ ...refundOrder().lines[0]!, ...change }] })
const earlier = (state: PriorProposal['state'], orderLineId = 'item_lamp'): PriorProposal => ({ id: 'p1', orderLineId, state })
const refund = (key: string | null) => ({ refunds: [{ id: 'ref_1', key, status: 'succeeded', amount: usd('9') }] })
const outcome = (order: Partial<RefundOrder> = {}, change: Partial<RefundRequest> = {}, proposals: PriorProposal[] = []) => {
  const decision = decideRefund(refundOrder(order), { ...request, ...change }, proposals, ['p1'])
  return decision.allowed ? `ok ${showAmount(decision.amount, 'usd')}` : decision.code
}

// Rows 3 to 10 of the decision table in docs/POLICY.md. Rows 1 and 2 are tested with the tools.
const rows: [string, string, string][] = [
  ['3: another reason', outcome({}, { reason: 'other' }), 'needs_person'],
  ['3: cancelled', outcome({ canceled: true }), 'needs_person'],
  ['3: open return', outcome({ openChange: true }), 'needs_person'],
  ['3: two captured payments', outcome({ payments: [1, 2].map((n) => ({ id: `pay_${n}`, captured: usd('41'), refunded: 0n })) }), 'needs_person'],
  ['3: a refund made elsewhere', outcome(refund(null)), 'needs_person'],
  ['3: a refund with an unknown key', outcome(refund('someone-else')), 'needs_person'],
  ['3 before 4: a refund made elsewhere on a refunded line', outcome(refund(null), {}, [earlier('executed')]), 'needs_person'],
  ['4: already refunded', outcome(refund('p1'), {}, [earlier('executed')]), 'already_handled'],
  ['4: waiting', outcome({}, {}, [earlier('proposed')]), 'already_handled'],
  ['4: not confirmed yet', outcome({}, {}, [earlier('unknown')]), 'already_handled'],
  ['4 before 6: waiting, now a change of mind', outcome({}, { reason: 'change_of_mind' }, [earlier('proposed')]), 'already_handled'],
  ['5: rejected', outcome({}, {}, [earlier('rejected')]), 'already_rejected'],
  ['6: change of mind', outcome({}, { reason: 'change_of_mind' }), 'reason_not_accepted'],
  ['6 before 7: change of mind, not delivered', outcome(lamp({ deliveries: [] }), { reason: 'change_of_mind' }), 'reason_not_accepted'],
  ['7: not delivered', outcome(lamp({ deliveries: [] })), 'not_delivered'],
  ['7: one of two delivered, two asked', outcome(lamp({ deliveries: [{ quantity: 1, at: NOW }] }), { quantity: 2 }), 'not_delivered'],
  ['8: one millisecond too late', outcome(lamp({ deliveries: [{ quantity: 2, at: new Date(NOW.getTime() - REFUND_WINDOW_MS - 1) }] })), 'too_late'],
  ['9: above what is left', outcome({ payments: [{ id: 'pay_7', captured: usd('82'), refunded: usd('48.01') }] }), 'above_ceiling'],
  ['10: exactly 30 x 24 hours', outcome(lamp({ deliveries: [{ quantity: 2, at: new Date(NOW.getTime() - REFUND_WINDOW_MS) }] })), 'ok 34.00 USD'],
  ['10: exactly what is left', outcome({ payments: [{ id: 'pay_7', captured: usd('82'), refunded: usd('48') }] }), 'ok 34.00 USD'],
  ['10: wrong item, both units', outcome({}, { reason: 'wrong_item', quantity: 2 }), 'ok 68.00 USD'],
  ['10: another line was refunded', outcome(refund('p1'), {}, [earlier('executed', 'item_book')]), 'ok 34.00 USD'],
  ['10: an earlier request failed', outcome({}, {}, [earlier('failed'), earlier('expired')]), 'ok 34.00 USD'],
]
for (const [name, actual, expected] of rows) test(`policy ${name}`, () => assert.equal(actual, expected))

test('money: a share is exact and rounded down to the smallest unit of the currency', () => {
  assert.equal(toDecimal(shareOf(usd('10'), 1, 3, 'usd'), 'usd'), '3.33')
  assert.equal(toDecimal(shareOf(usd('10'), 2, 3, 'usd'), 'usd'), '6.66')
  assert.equal(toDecimal(shareOf(usd('0.1'), 1, 1, 'usd'), 'usd'), '0.10')
  assert.equal(toDecimal(shareOf(usd('1000'), 1, 3, 'jpy'), 'jpy'), '333')
  assert.equal(showAmount(parseAmount('0.07'), 'usd'), '0.07 USD')
  assert.equal(parseAmount('33.33333333333333333'), 333333333333n)
  assert.throws(() => parseAmount('1e3'))
})

const input = { order_number: 7, line: 1, quantity: 1, reason: 'damaged' as const, customer_words: 'It arrived broken' }

test('propose_refund: makes a draft with an amount worked out by code', async () => {
  const context = toolContext('cus_andi')
  const result = (await proposeRefund(input, context)) as { result: string; amount: string }
  assert.deepEqual([result.result, result.amount], ['waiting_for_review', '34.00 USD'])
  assert.deepEqual([context.drafts.length, context.drafts[0]!.amount, context.drafts[0]!.payment_id], [1, '34.00', 'pay_7'])
  assert.equal(context.handoffSummary, null)
})

test('propose_refund: asking twice in one run makes one draft', async () => {
  const context = toolContext('cus_andi')
  await proposeRefund(input, context)
  assert.equal(((await proposeRefund(input, context)) as { refused: string }).refused, 'already_handled')
  assert.equal(context.drafts.length, 1)
})

test("propose_refund: another customer's order looks like a missing one", async () => {
  const theirs = await proposeRefund(input, toolContext('cus_sari'))
  assert.deepEqual(theirs, await proposeRefund({ ...input, order_number: 99 }, toolContext('cus_andi')))
})

test('propose_refund: a case for a person hands over without relying on the model', async () => {
  const context = toolContext('cus_andi')
  const result = (await proposeRefund({ ...input, reason: 'other', customer_words: 'My parcel is missing' }, context)) as { refused: string }
  assert.equal(result.refused, 'needs_person')
  assert.match(context.handoffSummary!, /My parcel is missing/)
  assert.equal(context.drafts.length, 0)
})

test('propose_refund: a wrong line or too many units is reported back', async () => {
  const store = fakeStore()
  assert.equal(((await proposeRefund({ ...input, line: 9 }, toolContext('cus_andi', store))) as { error: string }).error, 'no_such_line')
  assert.equal(((await proposeRefund({ ...input, quantity: 3 }, toolContext('cus_andi', store))) as { error: string }).error, 'too_many_units')
})
