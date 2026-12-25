import { basename } from 'node:path'
import pg from 'pg'
import type { Message, Model, ModelReply } from '../src/agent/types.ts'
import type { Helpdesk } from '../src/chatwoot/client.ts'
import { openDb } from '../src/db.ts'
import type { Store } from '../src/medusa/client.ts'
import { parseAmount } from '../src/money.ts'
import type { RefundOrder } from '../src/policy/refund.ts'
import type { ToolContext } from '../src/tools/index.ts'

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

export const NOW = new Date('2026-01-10T12:00:00Z')

type RefundBehaviour = 'paid' | 'lost_before' | 'lost_after' | 'refused' | 'refused_but_paid' | 'pending' | 'crash_after'

export const usd = (amount: string) => parseAmount(amount)

// Order 7 of cus_andi: 2 x Desk Lamp for 68.00 and 1 x Notebook for 9.00, delivered on 2026-01-05.
export function refundOrder(change: Partial<RefundOrder> = {}): RefundOrder {
  const at = new Date('2026-01-05T12:00:00Z')
  return {
    id: 'order_7',
    number: 7,
    customerId: 'cus_andi',
    currency: 'usd',
    canceled: false,
    openChange: false,
    lines: [
      { id: 'item_lamp', line: 1, title: 'Desk Lamp', quantity: 2, total: usd('68'), deliveries: [{ quantity: 2, at }] },
      { id: 'item_book', line: 2, title: 'Notebook', quantity: 1, total: usd('9'), deliveries: [{ quantity: 1, at }] },
    ],
    payments: [{ id: 'pay_7', captured: usd('82'), refunded: 0n }],
    refunds: [],
    ...change,
  }
}

// Like Medusa: repeating a key that is already on the order does not pay again.
export function fakeStore() {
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
  const state = {
    refundable: refundOrder(),
    // What happens to the next refund requests. After the last one, they are paid.
    behaviour: [] as RefundBehaviour[],
    requests: [] as { key: string; amount: string }[],
    unreadable: false,
  }
  const pay = (key: string, amount: string, status = 'succeeded') => {
    const known = state.refundable.refunds.find((refund) => refund.key === key)
    if (known) return void (known.status = status)
    state.refundable.refunds.push({ id: `ref_${state.refundable.refunds.length + 1}`, key, status, amount: usd(amount) })
    state.refundable.payments[0]!.refunded += usd(amount)
  }
  const store: Store = {
    async listOrders(customerId) {
      asked.push(customerId)
      return { orders: [{ ...order, items: ['1 x Desk Lamp'] }], older_orders_not_listed: 0 }
    },
    async getOrder(customerId, orderNumber) {
      asked.push(customerId)
      return customerId === 'cus_andi' && orderNumber === 7 ? order : null
    },
    async getRefundOrder(customerId, wanted) {
      asked.push(customerId)
      if (state.unreadable) throw new Error('the store is down')
      const matches = 'id' in wanted ? wanted.id === state.refundable.id : wanted.number === state.refundable.number
      return matches && customerId === state.refundable.customerId ? structuredClone(state.refundable) : null
    },
    async refund({ key, amount }) {
      state.requests.push({ key, amount })
      const behaviour = state.behaviour.shift() ?? 'paid'
      if (behaviour === 'paid' || behaviour === 'lost_after' || behaviour === 'refused_but_paid' || behaviour === 'crash_after') pay(key, amount)
      if (behaviour === 'pending') pay(key, amount, 'pending')
      if (behaviour === 'crash_after') throw new Error('the service was stopped')
      if (behaviour === 'lost_before' || behaviour === 'lost_after') return { kind: 'no_answer', detail: 'timeout' }
      if (behaviour === 'refused' || behaviour === 'refused_but_paid') return { kind: 'refused', detail: 'HTTP 400' }
      return { kind: 'accepted' }
    },
  }
  return { ...store, asked, state, pay }
}

export const toolContext = (customerId: string | null, store: Store = fakeStore()): ToolContext => ({
  store,
  customerId,
  now: () => NOW,
  requestsFor: async () => [],
  proposalsForOrder: async () => [],
  drafts: [],
  handoffSummary: null,
})

// Needs the PostgreSQL from infra/medusa. Each test file has its own database, which it empties, so
// that the files can run at the same time.
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:medusa-local-only@localhost:5434/support_agent_test'
// sql is a connection of its own, so that what Prisma writes is not checked by Prisma.
export async function testDb() {
  const url = `${TEST_DATABASE_URL}_${basename(process.argv[1]!).split('.')[0]}`
  const db = await openDb(url)
  const sql = new pg.Pool({ connectionString: url })
  return { url, db, sql, end: () => Promise.all([db.close(), sql.end()]) }
}
export const emptyDb = (sql: pg.Pool) =>
  sql.query('truncate outbox, jobs, messages, model_calls, tool_calls, webhook_events, proposal_events, proposals, staff, runs, conversations restart identity')

export function fakeHelpdesk() {
  const sent: string[] = []
  const state = { status: 'pending', sent }
  const helpdesk: Helpdesk = {
    status: async () => state.status,
    reply: async (_id, content) => void sent.push(content),
    note: async (_id, content) => void sent.push(`note: ${content}`),
    handOver: async () => void (state.status = 'open'),
  }
  return { helpdesk, state }
}
