// Stage 0 checks of what Chatwoot does when the agent bot is slow or fails. Listens on port 4567.
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { ok, check, summary, makeClient } from './lib.mjs'

const BASE = process.env.CHATWOOT_URL ?? 'http://localhost:3000'
const { CHATWOOT_WIDGET_TOKEN: website, CHATWOOT_IDENTITY_KEY: identityKey } = process.env
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let mode = 'fine'
const received = []
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks))
    received.push({ at: Date.now(), body, delivery: req.headers['x-chatwoot-delivery'] })
    const failing = body.event === 'message_created' && body.message_type === 'incoming'
    if (failing && mode === 'slow') setTimeout(() => res.end('late'), 8000)
    else if (failing && mode !== 'fine') { res.statusCode = Number(mode); res.end() }
    else res.end('ok')
  })
})
await new Promise((resolve) => server.listen(4567, resolve))

async function customerMessage(label) {
  const customer = `cus_${label}_${Date.now()}`
  const page = await (await fetch(`${BASE}/widget?website_token=${website}`)).text()
  let client = makeClient(BASE, { 'x-auth-token': page.match(/window\.authToken\s*=\s*'([^']+)'/)[1] })
  const signed = ok(await client('PATCH', `/api/v1/widget/contact/set_user?website_token=${website}`,
    { identifier: customer, identifier_hash: createHmac('sha256', identityKey).update(customer).digest('hex') }), 'sign in')
  if (signed.widget_auth_token) client = makeClient(BASE, { 'x-auth-token': signed.widget_auth_token })
  const content = `${label} ${Date.now()}`
  ok(await client('POST', `/api/v1/widget/messages?website_token=${website}`, { message: { content, timestamp: String(Date.now()) } }), 'message')
  return content
}

for (const [name, answer] of [['slow', 'slow'], ['http500', '500'], ['http503', '503']]) {
  mode = answer
  const content = await customerMessage(name)
  await sleep(20_000)
  const tries = received.filter((r) => r.body.event === 'message_created' && r.body.content === content)
  const opened = received.some((r) => r.body.event !== 'message_created' && r.body.status === 'open' && r.body.id === tries[0]?.body.conversation.id)
  const sameId = new Set(tries.map((t) => t.delivery)).size === 1
  if (name === 'slow') check('a slow answer is not retried', tries.length === 1, `${tries.length} attempt(s)`)
  if (name === 'http500') check('HTTP 500 is retried up to 3 attempts with one delivery ID', tries.length === 3 && sameId, `${tries.length} attempt(s)`)
  if (name === 'http503') check('HTTP 503 is not retried', tries.length === 1, `${tries.length} attempt(s)`)
  check(`after ${name}, the conversation is opened for staff`, opened)
}
server.close()
summary()
