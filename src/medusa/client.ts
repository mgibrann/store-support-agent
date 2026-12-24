import { parseAmount } from '../money.ts'
import type { OrderLine, RefundOrder } from '../policy/refund.ts'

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

export interface OrderList {
  orders: OrderSummary[]
  older_orders_not_listed: number
}

export interface Store {
  listOrders(customerId: string): Promise<OrderList>
  // Returns null both for an unknown number and for another customer's order.
  getOrder(customerId: string, orderNumber: number): Promise<OrderDetail | null>
  // What the refund policy needs to know. Null in the same cases as getOrder.
  getRefundOrder(customerId: string, order: { number: number } | { id: string }): Promise<RefundOrder | null>
  // Does not throw: having no answer is a result too, because the money may have moved.
  refund(request: { paymentId: string; amount: string; key: string; note: string }): Promise<RefundAnswer>
}

// no_answer: it is not known if the money moved or will move, so the refund has to be looked up and tried again.
export type RefundAnswer = { kind: 'accepted' } | { kind: 'refused'; detail: string } | { kind: 'no_answer'; detail: string }

// Not a final no. Medusa answers 409 when a refund with this key is still in progress, or when the
// order is locked by another change. The others are what a proxy or rate limit in front of it can say.
const TRY_AGAIN = [408, 409, 423, 429]

const LIST_SIZE = 20
const SEARCH_PAGE_SIZE = 100

const day = (value: string | null | undefined) => (value ? value.slice(0, 10) : null)

// Order lines are numbered the same way everywhere, because the model and the customer use the number.
const inLineOrder = (items: any[]) => [...items].sort((a, b) => a.id.localeCompare(b.id))

const REFUND_FIELDS = [
  '+currency_code',
  '+customer_id',
  '+items.raw_total',
  '+items.detail.return_requested_quantity',
  '+fulfillments.delivered_at',
  '+fulfillments.canceled_at',
  '+fulfillments.items.line_item_id',
  '+fulfillments.items.quantity',
].join(',')

function toRefundOrder(order: any, changes: any[]): RefundOrder {
  const sum = (rows: any[]) => rows.reduce((total: bigint, row) => total + parseAmount(row.raw_amount.value), 0n)
  // Medusa removes a failed refund from the order right after marking it, so it can be seen for a moment.
  const payments = (order.payment_collections ?? [])
    .flatMap((collection: any) => collection.payments ?? [])
    .map((payment: any) => ({ ...payment, refunds: (payment.refunds ?? []).filter((refund: any) => refund.status !== 'failed') }))
  const delivered = (order.fulfillments ?? []).filter((f: any) => f.delivered_at && !f.canceled_at)
  const lines: OrderLine[] = inLineOrder(order.items).map((item: any, index) => ({
    id: item.id,
    line: index + 1,
    title: item.product_title ?? item.title,
    quantity: item.quantity,
    total: parseAmount(item.raw_total.value),
    deliveries: delivered.flatMap((f: any) =>
      f.items.filter((part: any) => part.line_item_id === item.id).map((part: any) => ({ quantity: Number(part.quantity), at: new Date(f.delivered_at) })),
    ),
  }))
  return {
    id: order.id,
    number: order.display_id,
    customerId: order.customer_id,
    currency: order.currency_code,
    canceled: order.status === 'canceled',
    // A return stays open after its change is confirmed, until the units arrive.
    openChange:
      changes.some((change) => change.status === 'pending' || change.status === 'requested') ||
      order.items.some((item: any) => Number(item.detail?.return_requested_quantity ?? 0) > 0),
    lines,
    payments: payments.map((payment: any) => ({ id: payment.id, captured: sum(payment.captures ?? []), refunded: sum(payment.refunds) })),
    refunds: payments.flatMap((payment: any) =>
      payment.refunds.map((refund: any) => ({ id: refund.id, key: refund.idempotency_key ?? null, status: refund.status, amount: parseAmount(refund.raw_amount.value) })),
    ),
  }
}

export function medusaStore(baseUrl: string, secretKey: string, now: () => Date = () => new Date(), refundTimeoutMs = 15_000): Store {
  async function get(path: string): Promise<any> {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Basic ${secretKey}` },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Medusa GET ${path.split('?')[0]}: HTTP ${response.status}`)
    return response.json()
  }

  // The owner is checked again here, so that a change in Medusa's filter cannot show another customer's data.
  async function ordersOf(customerId: string, offset: number, limit: number, fields: string) {
    const query = new URLSearchParams({ customer_id: customerId, offset: String(offset), limit: String(limit), order: '-display_id', fields })
    const { orders, count } = await get(`/admin/orders?${query}`)
    return { orders: (orders as any[]).filter((order) => order.customer_id === customerId), returned: orders.length, count: count as number, last: orders.at(-1)?.display_id }
  }

  // Medusa has no filter on the order number, so the customer's orders are read newest first until it is passed.
  async function findOrderId(customerId: string, orderNumber: number): Promise<string | null> {
    for (let offset = 0; ; offset += SEARCH_PAGE_SIZE) {
      const page = await ordersOf(customerId, offset, SEARCH_PAGE_SIZE, '+customer_id')
      const found = page.orders.find((order) => order.display_id === orderNumber)
      if (found) return found.id
      if (page.returned < SEARCH_PAGE_SIZE || page.last < orderNumber) return null
    }
  }

  async function fullOrder(id: string): Promise<any> {
    const query = new URLSearchParams({
      fields: '+currency_code,+customer_id,+fulfillments.shipped_at,+fulfillments.delivered_at,+fulfillments.canceled_at,+shipping_methods.name,+payment_collections.payments.refunds.created_at',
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
      const page = await ordersOf(customerId, 0, LIST_SIZE, '+currency_code,+customer_id,+items.title,+items.product_title,+items.quantity')
      return { orders: page.orders.map(summary), older_orders_not_listed: page.count - page.returned }
    },

    async getOrder(customerId, orderNumber) {
      const id = await findOrderId(customerId, orderNumber)
      if (!id) return null
      const order = await fullOrder(id)
      if (order.customer_id !== customerId) return null
      const fulfillment = (order.fulfillments ?? []).find((f: any) => !f.canceled_at)
      const refunds = (order.payment_collections ?? []).flatMap((c: any) => c.payments ?? []).flatMap((p: any) => p.refunds ?? [])
      return {
        ...summary(order),
        items: inLineOrder(order.items).map((item: any, index: number) => ({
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

    async getRefundOrder(customerId, wanted) {
      const id = 'id' in wanted ? wanted.id : await findOrderId(customerId, wanted.number)
      if (!id) return null
      const [{ order }, { order_changes }] = await Promise.all([
        get(`/admin/orders/${id}?${new URLSearchParams({ fields: REFUND_FIELDS })}`),
        get(`/admin/orders/${id}/changes`),
      ])
      return order.customer_id === customerId ? toRefundOrder(order, order_changes) : null
    },

    async refund({ paymentId, amount, key, note }) {
      let response: Response
      try {
        response = await fetch(`${baseUrl}/admin/payments/${paymentId}/refund`, {
          method: 'POST',
          headers: { authorization: `Basic ${secretKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ amount: Number(amount), idempotency_key: key, note }),
          signal: AbortSignal.timeout(refundTimeoutMs),
        })
      } catch (error) {
        return { kind: 'no_answer', detail: (error as Error).message }
      }
      if (response.ok) return { kind: 'accepted' }
      const body = (await response.json().catch(() => ({}))) as { message?: string }
      const detail = `HTTP ${response.status}${body.message ? `: ${body.message}` : ''}`
      // A server error can happen after the money has moved.
      return response.status >= 500 || TRY_AGAIN.includes(response.status) ? { kind: 'no_answer', detail } : { kind: 'refused', detail }
    },
  }
}
