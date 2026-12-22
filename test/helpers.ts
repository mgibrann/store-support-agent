import type { Message, Model, ModelReply } from '../src/agent/types.ts'
import type { Store } from '../src/medusa/client.ts'

export const usage = { input: 10, cached: 0, output: 5 }

export const say = (content: string): ModelReply => ({ message: { role: 'assistant', content }, stop: 'reply', servedBy: 'scripted', usage })

export const use = (name: string, input: unknown = {}, id = `call_${name}`): ModelReply => ({
  message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] },
  stop: 'tool_calls',
  servedBy: 'scripted',
  usage,
})

export const broken = (stop: ModelReply['stop']): ModelReply => ({ message: { role: 'assistant', content: 'half a' }, stop, servedBy: 'scripted', usage })

// Answers with the given replies in order, and remembers what it was sent.
export function scripted(...replies: (ModelReply | (() => Promise<ModelReply> | ModelReply))[]): Model & { seen: Message[][] } {
  const seen: Message[][] = []
  return {
    name: 'scripted',
    seen,
    async complete(messages) {
      seen.push(structuredClone(messages))
      const next = replies.shift()
      if (!next) throw new Error('the script has no more replies')
      return typeof next === 'function' ? next() : next
    },
  }
}

export function fakeStore(): Store & { asked: string[] } {
  const asked: string[] = []
  const order = {
    order_number: 7,
    placed_on: '2026-01-02',
    canceled: false,
    payment_status: 'captured',
    delivery_status: 'shipped',
    total: '39.00 USD',
    items: [{ line: 1, title: 'Desk Lamp', quantity: 1, paid: '34.00 USD' }],
    shipping_method: 'Express',
    shipped_on: '2026-01-03',
    delivered_on: null,
    refunds: [],
    today: '2026-01-04',
  }
  return {
    asked,
    async listOrders(customerId) {
      asked.push(customerId)
      return { orders: [{ ...order, items: ['1 x Desk Lamp'] }], older_orders_not_listed: 0 }
    },
    async getOrder(customerId, orderNumber) {
      asked.push(customerId)
      return customerId === 'cus_andi' && orderNumber === 7 ? order : null
    },
  }
}
