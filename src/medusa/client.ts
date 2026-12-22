export interface OrderSummary {
  order_number: number
  placed_on: string
  items: string[]
  canceled: boolean
  payment_status: string
  delivery_status: string
  total: string
}

export interface OrderDetail extends Omit<OrderSummary, 'items'> {
  items: { line: number; title: string; quantity: number; paid: string }[]
  shipping_method: string | null
  shipped_on: string | null
  delivered_on: string | null
  refunds: { amount: string; date: string }[]
  today: string
}

export interface Store {
  listOrders(customerId: string): Promise<OrderSummary[]>
  // Returns null both for an unknown number and for another customer's order.
  getOrder(customerId: string, orderNumber: number): Promise<OrderDetail | null>
}

const day = (value: string | null | undefined) => (value ? value.slice(0, 10) : null)

export function medusaStore(baseUrl: string, secretKey: string, now: () => Date = () => new Date()): Store {
  async function get(path: string): Promise<any> {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Basic ${secretKey}` },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Medusa GET ${path.split('?')[0]}: HTTP ${response.status}`)
    return response.json()
  }

  async function ordersOf(customerId: string): Promise<any[]> {
    const query = new URLSearchParams({ customer_id: customerId, limit: '20', order: '-created_at' })
    const { orders } = await get(`/admin/orders?${query}`)
    return orders
  }

  async function fullOrder(id: string): Promise<any> {
    const query = new URLSearchParams({
      fields: '+currency_code,+fulfillments.shipped_at,+fulfillments.delivered_at,+fulfillments.canceled_at,+shipping_methods.name,+payment_collections.payments.refunds.created_at',
    })
    return (await get(`/admin/orders/${id}?${query}`)).order
  }

  const money = (amount: number, currency: string) => `${amount.toFixed(2)} ${currency.toUpperCase()}`
  const summary = (order: any): OrderSummary => ({
    order_number: order.display_id,
    placed_on: day(order.created_at)!,
    items: order.items.map((item: any) => `${item.quantity} x ${item.product_title ?? item.title}`),
    // Medusa's order status says "pending" for any open order, also a shipped one. Customers read
    // that as not processed, so only cancellation is passed on.
    canceled: order.status === 'canceled',
    payment_status: order.payment_status,
    delivery_status: order.fulfillment_status,
    total: money(order.total, order.currency_code),
  })

  return {
    async listOrders(customerId) {
      const orders = await ordersOf(customerId)
      return Promise.all(orders.map(async (order) => summary(await fullOrder(order.id))))
    },

    async getOrder(customerId, orderNumber) {
      const owned = (await ordersOf(customerId)).find((order) => order.display_id === orderNumber)
      if (!owned) return null
      const order = await fullOrder(owned.id)
      const fulfillment = (order.fulfillments ?? []).find((f: any) => !f.canceled_at)
      const refunds = (order.payment_collections ?? []).flatMap((c: any) => c.payments ?? []).flatMap((p: any) => p.refunds ?? [])
      const items = [...order.items].sort((a: any, b: any) => a.id.localeCompare(b.id))
      return {
        ...summary(order),
        items: items.map((item: any, index: number) => ({
          line: index + 1,
          title: item.product_title ?? item.title,
          quantity: item.quantity,
          paid: money(item.total, order.currency_code),
        })),
        shipping_method: order.shipping_methods?.[0]?.name ?? null,
        shipped_on: day(fulfillment?.shipped_at),
        delivered_on: day(fulfillment?.delivered_at),
        refunds: refunds.map((r: any) => ({ amount: money(r.amount, order.currency_code), date: day(r.created_at)! })),
        today: now().toISOString().slice(0, 10),
      }
    },
  }
}
