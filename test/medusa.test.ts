import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { medusaStore } from '../src/medusa/client.ts'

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
    if (id) return Response.json({ order: orders.find((o) => o.id === id) })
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
