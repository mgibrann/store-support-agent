// Stage 2 exit check, against the running Chatwoot and Medusa: a refund goes from chat to store
// after approval, a second attempt is blocked, and a lost request or answer does not pay twice.
// Three new customers go through it at the same time. Uses the configured model when
// SUMOPOD_API_KEY is set, otherwise a stand-in. Leaves its customers and orders in the store.
import { randomBytes } from 'node:crypto'
import { gatewayModel } from '../../src/agent/gateway.ts'
import { startService } from '../../src/app.ts'
import { addStaff } from '../../src/approval/auth.ts'
import { loadConfig } from '../../src/config.ts'
import { openDb } from '../../src/db.ts'
import { call, customer, order } from '../shared/shop-data.ts'
import { ask, check, conversationOf, finish, resolve, sleep, visitor } from '../shared/widget.ts'
import { standIn } from '../stage1/stand-in.ts'
import { faultProxy, type Fault } from './fault-proxy.ts'

const config = loadConfig()
const apiKey = process.env.SUMOPOD_API_KEY
const model = apiKey ? gatewayModel({ apiKey, baseUrl: config.LLM_BASE_URL, modelId: config.MODEL_ID, effort: config.MODEL_EFFORT }) : standIn()
const run = Date.now().toString(36)

const PROMOTION = 'E2E10'
const { promotions } = await call('GET', `/admin/promotions?code=${PROMOTION}`)
if (!promotions.length) {
  const application_method = { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 }
  await call('POST', '/admin/promotions', { code: PROMOTION, type: 'standard', status: 'active', application_method })
}

const proxy = await faultProxy(config.MEDUSA_URL, config.PORT + 1)
const DATABASE_URL = config.DATABASE_URL.replace(/\/[^/]+$/, '/support_agent_e2e')
const stop = await startService({ ...config, DATABASE_URL, MEDUSA_URL: proxy.url }, model)
const db = await openDb(DATABASE_URL)
const email = `e2e-${run}@staff.example`
const password = randomBytes(12).toString('base64url')
await addStaff(db, email, password)

const page = (path: string, cookie: string, form?: Record<string, string>) =>
  fetch(config.APPROVAL_URL + path, { method: form ? 'POST' : 'GET', redirect: 'manual', headers: { cookie, origin: new URL(config.APPROVAL_URL).origin }, ...(form && { body: new URLSearchParams(form) }) })
const cookie = (await page('/login', '', { email, password })).headers.get('set-cookie')!.split(';')[0]!

const waitFor = async <T>(seconds: number, read: () => Promise<T | null | undefined | false>): Promise<T | null> => {
  for (let i = 0; i < seconds * 2; i++) {
    const value = await read()
    if (value) return value
    await sleep(500)
  }
  return null
}
const refundsInStore = async (orderId: string): Promise<{ amount: number; idempotency_key: string; status: string }[]> =>
  (await call('GET', `/admin/orders/${orderId}`)).order.payment_collections[0].payments[0].refunds

const touched: number[] = []

async function refundOneMug(label: string, fault: Fault | null, promotion?: string) {
  const report = (name: string, passed: boolean, detail = '') => check(`${label}: ${name}`, passed, detail)
  const buyer = await customer('Dewi', 'Uji', `${label.replace(/ /g, '-')}-${run}@e2e.example`)
  const placed = await order(buyer, [['Ceramic Mug', 3]], 'Standard', 'delivered', promotion)
  const amount = promotion ? '10.80' : '12.00'

  const chat = await visitor(buyer.id)
  const request = `One of the three Ceramic Mugs in order ${placed.number} arrived broken. Please request a refund for that one mug.`
  let answer = await ask(chat, request)
  touched.push((await conversationOf(chat))!.id)
  const proposals = async () => (await db.query('select * from proposals where order_id = $1', [placed.id])).rows
  // A model may first ask whether it has understood.
  if ((await proposals()).length === 0) answer = await ask(chat, `Yes, one broken mug from order ${placed.number}. Please request the refund.`)
  const [proposal] = await proposals()
  report('the request waits for staff with the right amount', proposal?.state === 'proposed' && proposal.amount === amount, answer ?? 'no reply')
  if (!proposal) return
  report('nothing is refunded before approval', (await refundsInStore(placed.id)).length === 0)

  const html = await (await page(`/proposals/${proposal.id}`, cookie)).text()
  report('the approval page shows the amount and the checks', html.includes(`Approve and refund ${amount} USD`) && !html.includes('NOT MET'))
  if (fault) proxy.fail(proposal.payment_id, fault)
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!
  // A double click.
  const clicks = await Promise.all([1, 2].map(() => page(`/proposals/${proposal.id}/approve`, cookie, { csrf })))
  report('approving twice counts once', clicks.map((click) => click.status).sort().join() === '303,409')

  await waitFor(60, async () => (await proposals())[0].state === 'executed')
  const refunds = await refundsInStore(placed.id)
  const paid = refunds.map((refund) => `${refund.amount} ${refund.status}`).join(', ')
  report('the store has exactly one refund, with the key of the request', refunds.length === 1 && refunds[0]!.amount === Number(amount) && refunds[0]!.idempotency_key === proposal.id, paid)
  const sent = proxy.refunds.filter((refund) => refund.paymentId === proposal.payment_id)
  const expected = fault === 'lost' ? 2 : 1
  report(`the refund was sent ${expected === 1 ? 'once' : 'twice, with the same key'}`, sent.length === expected && new Set(sent.map((refund) => refund.key)).size === 1, sent.map((refund) => refund.fault ?? 'delivered').join(', '))
  const told = await waitFor(20, async () => {
    const { rows } = await db.query("select content from outbox where conversation_id = $1 and kind = 'result' and done_at is not null", [proposal.conversation_id])
    return rows[0]?.content as string | undefined
  })
  report('the customer is told', told?.includes(`Your refund of ${amount} USD`) ?? false, told ?? 'nothing')

  const again = await ask(chat, `Please refund the broken mug from order ${placed.number} again.`)
  report('a second attempt is blocked', (await proposals()).length === 1 && (await refundsInStore(placed.id)).length === 1, again ?? 'no reply')
}

console.log(`Model: ${model.name}\n`)
const started = Date.now()
try {
  const results = await Promise.allSettled([
    refundOneMug('normal', null),
    refundOneMug('request lost', 'lost', PROMOTION),
    refundOneMug('answer lost', 'unanswered'),
  ])
  for (const result of results) if (result.status === 'rejected') check('ran to the end', false, String(result.reason))
} finally {
  for (const conversationId of touched) await resolve(conversationId)
  await db.end()
  await stop()
  proxy.close()
}
console.log(`\n${Math.round((Date.now() - started) / 1000)} seconds`)
finish()
