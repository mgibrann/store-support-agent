import assert from 'node:assert/strict'
import { test } from 'node:test'
import { medusaStore } from '../src/medusa/client.ts'

async function summaryOf(t: import('node:test').TestContext, status: string) {
  const order = { id: 'order_1', display_id: 7, created_at: '2026-01-02T10:00:00Z', status, payment_status: 'captured', fulfillment_status: 'shipped', total: 39, currency_code: 'usd', items: [] }
  t.mock.method(globalThis, 'fetch', async (url: string) => Response.json(url.includes('/admin/orders?') ? { orders: [order] } : { order }))
  return (await medusaStore('http://medusa.test', 'key').listOrders('cus_andi'))[0]!
}

test('medusa: an open order is not described as pending', async (t) => {
  const summary = await summaryOf(t, 'pending')
  assert.equal(summary.canceled, false)
  assert.ok(!JSON.stringify(summary).includes('pending'))
})

test('medusa: a canceled order is marked', async (t) => {
  assert.equal((await summaryOf(t, 'canceled')).canceled, true)
})
