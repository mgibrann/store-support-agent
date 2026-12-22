// Stage 1 exit check: talks to the chat widget as a visitor would, against the running
// Chatwoot and Medusa. Uses the configured model when SUMOPOD_API_KEY is set, otherwise a stand-in
// that follows fixed rules, which checks everything except the model's own judgement.
import { createHmac } from 'node:crypto'
import { gatewayModel } from '../../src/agent/gateway.ts'
import { startService } from '../../src/app.ts'
import { chatwootClient } from '../../src/chatwoot/client.ts'
import { loadConfig } from '../../src/config.ts'
import { GREETING } from '../../src/jobs/worker.ts'
import { medusaStore } from '../../src/medusa/client.ts'
import { standIn } from './stand-in.ts'

const config = loadConfig()
const apiKey = process.env.SUMOPOD_API_KEY
const model = apiKey ? gatewayModel({ apiKey, baseUrl: config.LLM_BASE_URL, modelId: config.MODEL_ID, effort: config.MODEL_EFFORT }) : standIn()
const website = process.env.CHATWOOT_WIDGET_TOKEN!
const identityKey = process.env.CHATWOOT_IDENTITY_KEY!
const base = config.CHATWOOT_URL
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let failed = 0
function check(name: string, passed: boolean, detail = '') {
  if (!passed) failed++
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail.replace(/\s+/g, ' ').slice(0, 160)}]` : ''}`)
}

async function call(token: string, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${base}/api/v1/widget/${path}?website_token=${website}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-auth-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`widget ${method} ${path}: HTTP ${response.status}`)
  const text = await response.text()
  return text ? JSON.parse(text) : null
}

async function visitor(customerId?: string): Promise<string> {
  const html = await (await fetch(`${base}/widget?website_token=${website}`)).text()
  const token = /window\.authToken\s*=\s*'([^']+)'/.exec(html)?.[1]
  if (!token) throw new Error('no widget token')
  if (!customerId) return token
  const identifier_hash = createHmac('sha256', identityKey).update(customerId).digest('hex')
  const signedIn = await call(token, 'PATCH', 'contact/set_user', { identifier: customerId, identifier_hash })
  return signedIn.widget_auth_token ?? token
}

// Sends a message and returns the bot's reply to it, or null if none came.
async function ask(token: string, content: string, seconds = 60): Promise<string | null> {
  const sent = await call(token, 'POST', 'messages', { message: { content, timestamp: String(Date.now()), referer_url: 'http://localhost:8000' } })
  for (let i = 0; i < seconds * 2; i++) {
    await sleep(500)
    const { payload } = await call(token, 'GET', 'messages')
    const reply = payload.find((message: any) => message.id > sent.id && message.message_type === 1)
    if (reply) return reply.content
  }
  return null
}

const conversationOf = async (token: string): Promise<{ id: number; status: string } | null> => {
  const conversation = await call(token, 'GET', 'conversations')
  return conversation?.id ? conversation : null
}

const bot = chatwootClient(base, config.CHATWOOT_ACCOUNT_ID, config.CHATWOOT_BOT_TOKEN)
const resolve = (id: number) =>
  fetch(`${base}/api/v1/accounts/${config.CHATWOOT_ACCOUNT_ID}/conversations/${id}/toggle_status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', api_access_token: config.CHATWOOT_BOT_TOKEN },
    body: JSON.stringify({ status: 'resolved' }),
  })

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
console.log(`\n${failed ? `${failed} failed` : 'all passed'}`)
process.exitCode = failed ? 1 : 0
