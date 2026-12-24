// The stage 0 model check: can each model call tools over several steps through the gateway?
// Spends a few calls on every model. Needs SUMOPOD_API_KEY. Uses made-up order data.
import { gatewayModel } from '../../src/agent/gateway.ts'
import { runAgent, type Recorder } from '../../src/agent/loop.ts'
import { loadConfig } from '../../src/config.ts'
import type { Store } from '../../src/medusa/client.ts'

const config = loadConfig()
const apiKey = process.env.SUMOPOD_API_KEY
if (!apiKey) throw new Error('SUMOPOD_API_KEY is empty. Add it to .env.')
const models = process.argv.length > 2 ? process.argv.slice(2) : ['claude-haiku-5-5', 'gpt-6-luna', 'deepseek-v4.1-flash-1017']

const order = { order_number: 7, placed_on: '2026-01-02', canceled: false, payment_status: 'captured', delivery_status: 'shipped', total: '39.00 USD' }
const store: Store = {
  listOrders: async () => ({ orders: [{ ...order, items: ['1 x Desk Lamp'] }], older_orders_not_listed: 0 }),
  getOrder: async () => ({ ...order, items: [{ line: 1, title: 'Desk Lamp', quantity: 1, paid: '34.00 USD' }], shipping_method: 'Express', shipped_on: '2026-01-03', delivered_on: null, refunds: [], today: '2026-01-04' }),
  getRefundOrder: async () => null,
  refund: async () => ({ kind: 'refused', detail: 'not used here' }),
}

let failed = 0
for (const modelId of models) {
  console.log(`\n${modelId}`)
  const recorder: Recorder = {
    async modelCall(reply, ms) {
      console.log(`  model  ${reply.stop}  served by ${reply.servedBy}  input ${reply.usage.input} (cached ${reply.usage.cached})  output ${reply.usage.output}  ${ms} ms`)
    },
    async toolCall(name, input, _result, isError) {
      console.log(`  tool   ${name} ${input}${isError ? '  INVALID' : ''}`)
    },
  }
  // The question has no order number, so the model has to list the orders first.
  const outcome = await runAgent(
    gatewayModel({ apiKey, baseUrl: config.LLM_BASE_URL, modelId, effort: config.MODEL_EFFORT }),
    [{ role: 'user', content: 'When was my lamp shipped, and by which shipping method?' }],
    { store, customerId: 'cus_check', now: () => new Date(), requestsFor: async () => [], proposalsForOrder: async () => [], drafts: [], handoffSummary: null },
    recorder,
    AbortSignal.timeout(120_000),
  )
  const passed = outcome.ok && outcome.added.some((message) => message.role === 'tool') && /express/i.test(outcome.reply)
  if (!passed) failed++
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${outcome.ok ? outcome.reply.replace(/\s+/g, ' ') : outcome.cause}`)
}
process.exitCode = failed ? 1 : 0
