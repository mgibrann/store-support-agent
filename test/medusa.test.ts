import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { medusaStore } from '../src/medusa/client.ts'
import { parseAmount } from '../src/money.ts'

const order = (displayId: number, change: object = {}) => ({
  id: `order_${displayId}`,
  display_id: displayId,
  customer_id: 'cus_andi',
  created_at: '2026-01-02T10:00:00Z',
  status: 'pending',
  payment_status: 'captured',
  fulfillment_status: 'shipped',
  total: 39,
  currency_code: 'usd',
  items: [],
  ...change,
})

// Answers like Medusa's order routes, newest order first, and counts the requests.
function fakeMedusa(t: TestContext, orders: ReturnType<typeof order>[]) {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    requests.push(input)
    const url = new URL(input)
    const id = url.pathname.split('/')[3]
    if (id) return Response.json({ order: orders.find((o) => o.id === id), order_changes: [] })
    const sorted = [...orders].sort((a, b) => b.display_id - a.display_id)
    const offset = Number(url.searchParams.get('offset') ?? 0)
    return Response.json({ orders: sorted.slice(offset, offset + Number(url.searchParams.get('limit'))), count: sorted.length })
  })
  return { requests, store: medusaStore('http://medusa.test', 'key') }
}

const many = (count: number) => Array.from({ length: count }, (_, i) => order(i + 1))

test('medusa: an open order is not described as pending', async (t) => {
  const { store } = fakeMedusa(t, [order(7)])
  const { orders } = await store.listOrders('cus_andi')
  assert.equal(orders[0]!.canceled, false)
  assert.ok(!JSON.stringify(orders).includes('pending'))
})

test('medusa: a canceled order is marked', async (t) => {
  const { store } = fakeMedusa(t, [order(7, { status: 'canceled' })])
  assert.equal((await store.listOrders('cus_andi')).orders[0]!.canceled, true)
})

test('medusa: the list takes one request, holds the 20 newest, and says how many are left out', async (t) => {
  const { store, requests } = fakeMedusa(t, many(25))
  const list = await store.listOrders('cus_andi')
  assert.equal(requests.length, 1)
  assert.deepEqual([list.orders.length, list.orders[0]!.order_number, list.older_orders_not_listed], [20, 25, 5])
})

test('medusa: an old order is still found by its number', async (t) => {
  const { store } = fakeMedusa(t, many(250))
  assert.equal((await store.getOrder('cus_andi', 3))?.order_number, 3)
  assert.equal(await store.getOrder('cus_andi', 999), null)
})

test("medusa: another customer's order is dropped even if Medusa returns it", async (t) => {
  const { store } = fakeMedusa(t, [order(1), order(2, { customer_id: 'cus_sari' })])
  assert.deepEqual((await store.listOrders('cus_andi')).orders.map((o) => o.order_number), [1])
  assert.equal(await store.getOrder('cus_andi', 2), null)
})

test('medusa: only a final no counts as a refusal of a refund', async (t) => {
  let status = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'why' }, { status }))
  const kinds: Record<number, string> = {}
  for (status of [200, 400, 404, 408, 409, 422, 423, 429, 500, 503]) {
    kinds[status] = (await medusaStore('http://medusa.test', 'key').refund({ paymentId: 'pay_7', amount: '9', key: 'key', note: '' })).kind
  }
  assert.deepEqual(kinds, {
    200: 'accepted',
    400: 'refused',
    404: 'refused',
    408: 'no_answer',
    409: 'no_answer',
    422: 'refused',
    423: 'no_answer',
    429: 'no_answer',
    500: 'no_answer',
    503: 'no_answer',
  })
})

test('medusa: a refund that failed does not count as money paid back', async (t) => {
  const refund = (status: string, value: string) => ({ id: `ref_${status}`, idempotency_key: null, status, raw_amount: { value } })
  const payment = { id: 'pay_7', captures: [{ raw_amount: { value: '39' } }], refunds: [refund('failed', '20'), refund('pending', '4'), refund('succeeded', '5')] }
  const { store } = fakeMedusa(t, [order(7, { payment_collections: [{ payments: [payment] }] })])
  const found = (await store.getRefundOrder('cus_andi', { number: 7 }))!
  assert.equal(found.payments[0]!.refunded, parseAmount('9'))
  assert.deepEqual(found.refunds.map((r) => r.status), ['pending', 'succeeded'])
})
