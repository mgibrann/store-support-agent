// Checks the Medusa client against the seeded store, above all that a customer only sees their own orders.
import assert from 'node:assert/strict'
import { medusaStore } from '../../src/medusa/client.ts'

const url = process.env.MEDUSA_URL!
const key = process.env.MEDUSA_SECRET_KEY!
const response = await fetch(`${url}/admin/customers?q=demo.example`, { headers: { authorization: `Basic ${key}` } })
const { customers } = (await response.json()) as { customers: { id: string; email: string }[] }
const id = (name: string) => customers.find((customer) => customer.email === `${name}@demo.example`)!.id
const store = medusaStore(url, key)

const { orders: andi } = await store.listOrders(id('andi'))
const { orders: sari } = await store.listOrders(id('sari'))
console.log(JSON.stringify({ andi, sari }, null, 1))
const andiNumbers = andi.map((order) => order.order_number)
for (const order of sari) {
  assert.ok(!andiNumbers.includes(order.order_number))
  assert.equal(await store.getOrder(id('andi'), order.order_number), null)
}
assert.equal(await store.getOrder(id('andi'), 999999), null)
for (const number of andiNumbers) console.log(JSON.stringify(await store.getOrder(id('andi'), number)))
console.log('isolation: ok')
