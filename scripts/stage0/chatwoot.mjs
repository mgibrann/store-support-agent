// Stage 0 checks against a running local Chatwoot. Listens on port 4567 for the agent bot webhooks.
import http from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { makeClient, ok, check, summary } from './lib.mjs'

const BASE = process.env.CHATWOOT_URL ?? 'http://localhost:3000'
const { CHATWOOT_ACCOUNT_ID: account, CHATWOOT_WIDGET_TOKEN: website, CHATWOOT_IDENTITY_KEY: identityKey,
  CHATWOOT_BOT_TOKEN: botToken, CHATWOOT_BOT_SECRET: botSecret } = process.env

const received = []
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks)
    received.push({ headers: req.headers, raw, body: JSON.parse(raw) })
    res.end('ok')
  })
})
await new Promise((resolve) => server.listen(4567, resolve))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForMessage(content) {
  for (let i = 0; i < 60; i++) {
    const hit = received.find((r) => r.body.event === 'message_created' && r.body.content === content)
    if (hit) return hit
    await sleep(500)
  }
  throw new Error(`no webhook for "${content}" after 30 seconds`)
}

async function visitor() {
  const res = await fetch(`${BASE}/widget?website_token=${website}`)
  const html = await res.text()
  const authToken = html.match(/window\.authToken\s*=\s*'([^']+)'/)?.[1]
  if (!authToken) throw new Error(`no widget token (HTTP ${res.status})`)
  return makeClient(BASE, { 'x-auth-token': authToken })
}
const q = `?website_token=${website}`
const say = (client, content) => client('POST', `/api/v1/widget/messages${q}`, { message: { content, timestamp: String(Date.now()), referer_url: 'http://localhost:8000' } })

// Verified customer, new on every run so that no earlier conversation is reused
const customer = `cus_stage0_${Date.now()}`
const hash = createHmac('sha256', identityKey).update(customer).digest('hex')
const verified = await visitor()
const noHash = await verified('PATCH', `/api/v1/widget/contact/set_user${q}`, { identifier: customer, name: 'Test Customer' })
check('identifier without a hash is refused', noHash.status === 401, `HTTP ${noHash.status}`)
const signed = await verified('PATCH', `/api/v1/widget/contact/set_user${q}`, { identifier: customer, identifier_hash: hash, name: 'Test Customer' })
ok(signed, 'set_user')
// set_user can hand out a new token for a new contact session
const session = signed.data.widget_auth_token ? makeClient(BASE, { 'x-auth-token': signed.data.widget_auth_token }) : verified
const text = `verified ${Date.now()}`
ok(await say(session, text), 'message')
const hook = await waitForMessage(text)
check('agent bot receives message webhooks', true)

const ts = hook.headers['x-chatwoot-timestamp']
const expected = Buffer.from(`sha256=${createHmac('sha256', botSecret).update(`${ts}.`).update(hook.raw).digest('hex')}`)
const actual = Buffer.from(hook.headers['x-chatwoot-signature'] ?? '')
check('webhook signature matches the raw body', actual.length === expected.length && timingSafeEqual(actual, expected))
check('webhook has a delivery ID', Boolean(hook.headers['x-chatwoot-delivery']))
const conv = hook.body.conversation
check('verified customer shows hmac_verified', conv.meta.hmac_verified === true, `value ${conv.meta.hmac_verified}`)
check('webhook carries the customer identifier', conv.meta.sender.identifier === customer, String(conv.meta.sender.identifier))
check('new conversation starts as pending', conv.status === 'pending', conv.status)
check('customer message has type incoming', hook.body.message_type === 'incoming', hook.body.message_type)

// Anonymous visitor
const anonymous = await visitor()
const anonText = `anonymous ${Date.now()}`
const anonSent = await say(anonymous, anonText)
if (anonSent.status < 300) {
  const anonHook = await waitForMessage(anonText)
  check('anonymous visitor does not show as verified', anonHook.body.conversation.meta.hmac_verified !== true, `value ${anonHook.body.conversation.meta.hmac_verified}`)
} else {
  check('anonymous visitor does not show as verified', true, `message refused with HTTP ${anonSent.status}`)
}

// What the bot token may do
const bot = makeClient(BASE, { api_access_token: botToken })
const messages = `/api/v1/accounts/${account}/conversations/${conv.id}/messages`
const reply = `bot reply ${Date.now()}`
check('bot can reply', (await bot('POST', messages, { content: reply, message_type: 'outgoing' })).status === 200)
const echo = await waitForMessage(reply).catch(() => null)
check('bot also receives its own reply', Boolean(echo), echo?.body.message_type)
check('bot can post a private note', (await bot('POST', messages, { content: 'private note', private: true })).status === 200)
const handoff = await bot('POST', `/api/v1/accounts/${account}/conversations/${conv.id}/toggle_status`, { status: 'open' })
check('bot can hand the conversation to staff', handoff.status === 200, `HTTP ${handoff.status}`)
const after = `after handoff ${Date.now()}`
ok(await say(session, after), 'message after handoff')
const afterHook = await waitForMessage(after).catch(() => null)
check('bot still receives messages after handoff', Boolean(afterHook), afterHook?.body.conversation.status)

// A returning customer, in a new browser session
async function signIn() {
  const fresh = await visitor()
  const res = await fresh('PATCH', `/api/v1/widget/contact/set_user${q}`, { identifier: customer, identifier_hash: hash })
  ok(res, 'sign in again')
  return res.data.widget_auth_token ? makeClient(BASE, { 'x-auth-token': res.data.widget_auth_token }) : fresh
}
async function sendAndReceive(client, content) {
  ok(await say(client, content), content)
  return (await waitForMessage(content)).body.conversation
}
const back = await sendAndReceive(await signIn(), `return ${Date.now()}`)
check('returning customer continues the handed-over conversation', back.id === conv.id && back.status === 'open', `conversation ${back.id}, ${back.status}`)
ok(await bot('POST', `/api/v1/accounts/${account}/conversations/${conv.id}/toggle_status`, { status: 'resolved' }), 'resolve')
const later = await sendAndReceive(await signIn(), `after resolve ${Date.now()}`)
check('after resolving, the next message reaches the bot as pending', later.status === 'pending', `conversation ${later.id === conv.id ? 'reopened' : 'new'}, ${later.status}`)

server.close()
summary()
