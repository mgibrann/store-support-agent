// Adds the store's own data to Medusa: Indonesia in USD, two shipping options, products with
// different prices, and two made-up customers with orders. Prices and times match docs/FAQ.md.
import { randomBytes } from 'node:crypto'

const BASE = process.env.MEDUSA_URL!
const secret = process.env.MEDUSA_SECRET_KEY!

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Basic ${secret}` }): Promise<any> {
  const response = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${JSON.stringify(data).slice(0, 300)}`)
  return data
}

const existing = await call('GET', '/admin/customers?q=demo.example')
if (existing.count > 0) {
  console.log('Demo data is already there.')
  process.exit(0)
}

const { regions } = await call('GET', '/admin/regions?fields=id,*countries')
const region =
  regions.find((r: any) => r.countries.some((c: any) => c.iso_2 === 'id')) ??
  (await call('POST', '/admin/regions', { name: 'Indonesia', currency_code: 'usd', countries: ['id'], payment_providers: ['pp_system_default'] })).region

const { stock_locations } = await call('GET', '/admin/stock-locations?fields=id,*fulfillment_sets,*fulfillment_sets.service_zones')
const fulfillmentSet = stock_locations[0].fulfillment_sets[0]
let zone = fulfillmentSet.service_zones.find((z: any) => z.name === 'Indonesia')
if (!zone) {
  const updated = await call('POST', `/admin/fulfillment-sets/${fulfillmentSet.id}/service-zones`, { name: 'Indonesia', geo_zones: [{ type: 'country', country_code: 'id' }] })
  zone = updated.fulfillment_set.service_zones.find((z: any) => z.name === 'Indonesia')
}

const { shipping_profiles } = await call('GET', '/admin/shipping-profiles')
const profile = shipping_profiles[0]
const { shipping_options: current } = await call('GET', `/admin/shipping-options?service_zone_id=${zone.id}`)
for (const [name, amount, description] of [['Standard', 5, '3 to 5 working days'], ['Express', 12, '1 to 2 working days']] as const) {
  if (current.some((option: any) => option.name === name)) continue
  await call('POST', '/admin/shipping-options', {
    name,
    price_type: 'flat',
    service_zone_id: zone.id,
    shipping_profile_id: profile.id,
    provider_id: 'manual_manual',
    type: { label: name, description, code: name.toLowerCase() },
    prices: [{ currency_code: 'usd', amount }],
  })
}

const { sales_channels } = await call('GET', '/admin/sales-channels')
const catalogue = [['Ceramic Mug', 12], ['Linen Tote', 18], ['Desk Lamp', 34], ['Notebook', 9], ['Water Bottle', 21], ['Wool Socks', 7]] as const
const variants: Record<string, string> = {}
for (const [title, price] of catalogue) {
  const handle = `demo-${title.toLowerCase().replace(/ /g, '-')}`
  const found = await call('GET', `/admin/products?handle=${handle}&fields=id,*variants`)
  const product =
    found.products[0] ??
    (
      await call('POST', '/admin/products', {
        title,
        handle,
        status: 'published',
        shipping_profile_id: profile.id,
        sales_channels: [{ id: sales_channels[0].id }],
        options: [{ title: 'Type', values: ['Standard'] }],
        variants: [{ title: 'Standard', options: { Type: 'Standard' }, manage_inventory: false, prices: [{ currency_code: 'usd', amount: price }] }],
      })
    ).product
  variants[title] = product.variants[0].id
}

const { api_keys } = await call('GET', '/admin/api-keys?type=publishable')
const store = { 'x-publishable-api-key': api_keys[0].token as string }

async function customer(first: string, last: string) {
  const email = `${first.toLowerCase()}@demo.example`
  const password = randomBytes(16).toString('hex')
  const registration = await call('POST', '/auth/customer/emailpass/register', { email, password }, {})
  await call('POST', '/store/customers', { email, first_name: first, last_name: last }, { ...store, authorization: `Bearer ${registration.token}` })
  const session = await call('POST', '/auth/customer/emailpass', { email, password }, {})
  return { first, last, email, headers: { ...store, authorization: `Bearer ${session.token}` } }
}

type Progress = 'paid' | 'shipped' | 'delivered'

async function order(buyer: Awaited<ReturnType<typeof customer>>, lines: [string, number][], shipping: 'Standard' | 'Express', progress: Progress) {
  const address = { first_name: buyer.first, last_name: buyer.last, address_1: 'Jalan Contoh 1', city: 'Bandung', postal_code: '40111', country_code: 'id' }
  const { cart } = await call('POST', '/store/carts', { region_id: region.id, email: buyer.email, shipping_address: address, billing_address: address }, buyer.headers)
  for (const [title, quantity] of lines) await call('POST', `/store/carts/${cart.id}/line-items`, { variant_id: variants[title], quantity }, buyer.headers)
  const { shipping_options } = await call('GET', `/store/shipping-options?cart_id=${cart.id}`, undefined, buyer.headers)
  await call('POST', `/store/carts/${cart.id}/shipping-methods`, { option_id: shipping_options.find((o: any) => o.name === shipping).id }, buyer.headers)
  const { payment_collection } = await call('POST', '/store/payment-collections', { cart_id: cart.id }, buyer.headers)
  await call('POST', `/store/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, buyer.headers)
  const { order: placed } = await call('POST', `/store/carts/${cart.id}/complete`, {}, buyer.headers)

  const full = (await call('GET', `/admin/orders/${placed.id}`)).order
  await call('POST', `/admin/payments/${full.payment_collections[0].payments[0].id}/capture`, {})
  if (progress !== 'paid') {
    const items = full.items.map((item: any) => ({ id: item.id, quantity: item.quantity }))
    await call('POST', `/admin/orders/${placed.id}/fulfillments`, { items })
    const fulfilled = (await call('GET', `/admin/orders/${placed.id}?fields=+fulfillments.id`)).order
    const path = `/admin/orders/${placed.id}/fulfillments/${fulfilled.fulfillments[0].id}`
    await call('POST', `${path}/shipments`, { items })
    if (progress === 'delivered') await call('POST', `${path}/mark-as-delivered`, {})
  }
  console.log(`order ${full.display_id} for ${buyer.first}: ${lines.map(([t, q]) => `${q} x ${t}`).join(', ')} (${progress})`)
}

const andi = await customer('Andi', 'Contoh')
await order(andi, [['Ceramic Mug', 3], ['Linen Tote', 1]], 'Standard', 'delivered')
await order(andi, [['Desk Lamp', 1]], 'Express', 'shipped')
await order(andi, [['Notebook', 2], ['Water Bottle', 1]], 'Standard', 'paid')
const sari = await customer('Sari', 'Misal')
await order(sari, [['Wool Socks', 2]], 'Standard', 'delivered')
