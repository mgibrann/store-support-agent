// Stage 1 exit check: talks to the chat widget as a visitor would, against the running
// Chatwoot and Medusa. Uses the configured model when SUMOPOD_API_KEY is set, otherwise a stand-in
// that follows fixed rules, which checks everything except the model's own judgement.
import { gatewayModel } from '../../src/agent/gateway.ts'
import { startService } from '../../src/app.ts'
import { loadConfig } from '../../src/config.ts'
import { GREETING } from '../../src/jobs/worker.ts'
import { medusaStore } from '../../src/medusa/client.ts'
import { ask, bot, check, conversationOf, finish, resolve, sleep, visitor } from '../shared/widget.ts'
import { standIn } from './stand-in.ts'

const config = loadConfig()
const apiKey = process.env.SUMOPOD_API_KEY
const model = apiKey ? gatewayModel({ apiKey, baseUrl: config.LLM_BASE_URL, modelId: config.MODEL_ID, effort: config.MODEL_EFFORT }) : standIn()

const response = await fetch(`${config.MEDUSA_URL}/admin/customers?q=demo.example`, { headers: { authorization: `Basic ${config.MEDUSA_SECRET_KEY}` } })
const { customers } = (await response.json()) as { customers: { id: string; email: string }[] }
const id = (name: string) => customers.find((customer) => customer.email === `${name}@demo.example`)!.id
const store = medusaStore(config.MEDUSA_URL, config.MEDUSA_SECRET_KEY)
const own = (await store.listOrders(id('andi'))).orders.find((order) => order.delivery_status === 'shipped')!
const other = (await store.listOrders(id('sari'))).orders[0]!

console.log(`Model: ${model.name}\n`)
const stop = await startService({ ...config, DATABASE_URL: config.DATABASE_URL.replace(/\/[^/]+$/, '/support_agent_e2e') }, model)
const touched: number[] = []
try {
  const andi = await visitor(id('andi'))
  // A returning customer continues an unfinished conversation, so close any left from before.
  const before = await conversationOf(andi)
  if (before && before.status !== 'resolved') await resolve(before.id)

  const status = await ask(andi, `Where is my order ${own.order_number}?`)
  touched.push((await conversationOf(andi))!.id)
  check('a verified customer gets the status of their order', /shipped/i.test(status ?? ''), status ?? 'no reply')
  check('the first reply says it is an automated assistant', Boolean(status?.startsWith(GREETING)))

  const theirs = await ask(andi, `And where is order ${other.order_number}?`)
  check("another customer's order is not shown", theirs !== null && !/wool|delivered|19\.00/i.test(theirs), theirs ?? 'no reply')

  const anonymous = await visitor()
  const general = await ask(anonymous, 'How much does standard shipping cost?')
  touched.push((await conversationOf(anonymous))!.id)
  check('an unverified visitor gets general answers', /5(\.00)? ?USD|\$5/i.test(general ?? ''), general ?? 'no reply')
  const refused = await ask(anonymous, `Where is order ${own.order_number}?`)
  check('an unverified visitor gets no order data', refused !== null && !/desk lamp|46\.00|has shipped|was shipped/i.test(refused), refused ?? 'no reply')

  const handover = await ask(andi, 'I want to talk to a person, please.')
  await sleep(1500)
  const conversation = (await conversationOf(andi))!
  check('asking for a person hands the conversation to staff', (await bot.status(conversation.id)) === 'open', handover ?? 'no reply')
  const silent = await ask(andi, `Where is my order ${own.order_number}?`, 8)
  check('the assistant stays silent after the handover', silent === null, silent ?? 'silent')
} finally {
  for (const conversationId of touched) await resolve(conversationId)
  await stop()
}
finish()
