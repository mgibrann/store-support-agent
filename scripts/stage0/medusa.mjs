// Stage 0 checks against a running local Medusa. Creates real orders in the local database.
// Needs MEDUSA_ADMIN_EMAIL and MEDUSA_ADMIN_PASSWORD of a local admin user.
import { makeClient, ok, check, summary } from './lib.mjs'

const BASE = process.env.MEDUSA_URL ?? 'http://localhost:9000'
const anon = makeClient(BASE)

const { token } = ok(await anon('POST', '/auth/user/emailpass', {
  email: process.env.MEDUSA_ADMIN_EMAIL, password: process.env.MEDUSA_ADMIN_PASSWORD,
}), 'admin login')
const jwt = makeClient(BASE, { authorization: `Bearer ${token}` })

const secret = ok(await jwt('POST', '/admin/api-keys', { title: `stage0 ${Date.now()}`, type: 'secret' }), 'secret key').api_key.token
const admin = makeClient(BASE, { authorization: `Basic ${secret}` })
check('secret API key reaches the Admin API', (await admin('GET', '/admin/orders?limit=1')).status === 200)

const publishable = ok(await admin('GET', '/admin/api-keys?type=publishable'), 'publishable key').api_keys[0].token
const store = makeClient(BASE, { 'x-publishable-api-key': publishable })
const region = ok(await store('GET', '/store/regions'), 'regions').regions[0]
const products = ok(await store('GET', `/store/products?region_id=${region.id}&limit=10`), 'products').products

async function paidOrder(quantity) {
  const address = { first_name: 'Test', last_name: 'Customer', address_1: 'Jalan Contoh 1', city: 'Copenhagen', postal_code: '1000', country_code: region.countries[0].iso_2 }
  const { cart } = ok(await store('POST', '/store/carts', { region_id: region.id, email: 'customer@example.com', shipping_address: address, billing_address: address }), 'cart')
  ok(await store('POST', `/store/carts/${cart.id}/line-items`, { variant_id: products[0].variants[0].id, quantity }), 'line item')
  const { shipping_options } = ok(await store('GET', `/store/shipping-options?cart_id=${cart.id}`), 'shipping options')
  ok(await store('POST', `/store/carts/${cart.id}/shipping-methods`, { option_id: shipping_options[0].id }), 'shipping method')
  const { payment_collection } = ok(await store('POST', '/store/payment-collections', { cart_id: cart.id }), 'payment collection')
  ok(await store('POST', `/store/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }), 'payment session')
  const done = ok(await store('POST', `/store/carts/${cart.id}/complete`), 'complete cart')
  const id = done.order.id
  const payment = (await getOrder(id)).payment_collections[0].payments[0]
  ok(await admin('POST', `/admin/payments/${payment.id}/capture`, {}), 'capture')
  return { id, paymentId: payment.id }
}
async function getOrder(id) {
  return ok(await admin('GET', `/admin/orders/${id}`), 'order').order
}
async function refunds(orderId) {
  return (await getOrder(orderId)).payment_collections[0].payments[0].refunds ?? []
}
const refund = (paymentId, body) => admin('POST', `/admin/payments/${paymentId}/refund`, body)

// Partial refund, repeated with the same key
const a = await paidOrder(3)
check('order is placed, paid and captured', Boolean(a.id))
const orderA = await getOrder(a.id)
const item = orderA.items[0]
console.log('      line fields:', JSON.stringify({ unit_price: item.unit_price, quantity: item.quantity, total: item.total, tax_total: item.tax_total, discount_total: item.discount_total }))
check('line total after discount and tax is on the order', typeof item.total === 'number')

const fulfil = ok(await admin('POST', `/admin/orders/${a.id}/fulfillments`, { items: [{ id: item.id, quantity: item.quantity }] }), 'fulfilment')
const fulfillmentId = (await getOrder(a.id)).fulfillments[0].id
const delivered = await admin('POST', `/admin/orders/${a.id}/fulfillments/${fulfillmentId}/mark-as-delivered`, {})
check('fulfilment can be marked as delivered', delivered.status === 200 && Boolean(fulfil), `HTTP ${delivered.status}`)

const first = await refund(a.paymentId, { amount: item.unit_price, idempotency_key: 'stage0-partial', note: 'stage0-partial' })
check('partial refund through the Admin API', first.status === 200, `HTTP ${first.status}`)
const second = await refund(a.paymentId, { amount: item.unit_price, idempotency_key: 'stage0-partial' })
const listA = await refunds(a.id)
check('repeating a partial refund with the same key does not refund again', second.status === 200 && listA.length === 1, `HTTP ${second.status}, ${listA.length} refund(s)`)
check('order response shows refund key and status', listA[0]?.idempotency_key === 'stage0-partial' && listA[0]?.status === 'succeeded', JSON.stringify({ key: listA[0]?.idempotency_key, status: listA[0]?.status }))
const otherAmount = await refund(a.paymentId, { amount: item.unit_price * 2, idempotency_key: 'stage0-partial' })
check('same key with another amount is refused', otherAmount.status >= 400, `HTTP ${otherAmount.status}`)

// Full refund, repeated with the same key (M6)
const b = await paidOrder(1)
const total = (await getOrder(b.id)).payment_collections[0].payments[0].amount
ok(await refund(b.paymentId, { amount: total, idempotency_key: 'stage0-full' }), 'full refund')
const again = await refund(b.paymentId, { amount: total, idempotency_key: 'stage0-full' })
const listB = await refunds(b.id)
check('repeating a full refund does not pay twice', listB.length === 1, `${listB.length} refund(s)`)
console.log(`      M6, answer to a repeated full refund: HTTP ${again.status} ${again.status >= 400 ? JSON.stringify(again.data).slice(0, 200) : ''}`)

const over = await refund(b.paymentId, { amount: 1 })
check('refund above the captured amount is refused', over.status >= 400, `HTTP ${over.status}`)

console.log(`ORDER_FOR_DATE_CHECK=${a.id}`)
summary()
