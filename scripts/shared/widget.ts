// Talks to the chat widget as a visitor would, and reports the checks of an end to end run.
import { createHmac } from 'node:crypto'
import { chatwootClient } from '../../src/chatwoot/client.ts'
import { loadConfig } from '../../src/config.ts'

const config = loadConfig()
const website = process.env.CHATWOOT_WIDGET_TOKEN!
const identityKey = process.env.CHATWOOT_IDENTITY_KEY!
const base = config.CHATWOOT_URL
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let failed = 0
export function check(name: string, passed: boolean, detail = '') {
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

export async function visitor(customerId?: string): Promise<string> {
  const html = await (await fetch(`${base}/widget?website_token=${website}`)).text()
  const token = /window\.authToken\s*=\s*'([^']+)'/.exec(html)?.[1]
  if (!token) throw new Error('no widget token')
  if (!customerId) return token
  const identifier_hash = createHmac('sha256', identityKey).update(customerId).digest('hex')
  const signedIn = await call(token, 'PATCH', 'contact/set_user', { identifier: customerId, identifier_hash })
  return signedIn.widget_auth_token ?? token
}

// Sends a message and returns the bot's reply to it, or null if none came.
export async function ask(token: string, content: string, seconds = 60): Promise<string | null> {
  const sent = await call(token, 'POST', 'messages', { message: { content, timestamp: String(Date.now()), referer_url: 'http://localhost:8000' } })
  for (let i = 0; i < seconds * 2; i++) {
    await sleep(500)
    const { payload } = await call(token, 'GET', 'messages')
    const reply = payload.find((message: any) => message.id > sent.id && message.message_type === 1)
    if (reply) return reply.content
  }
  return null
}

export const conversationOf = async (token: string): Promise<{ id: number; status: string } | null> => {
  const conversation = await call(token, 'GET', 'conversations')
  return conversation?.id ? conversation : null
}

export const bot = chatwootClient(base, config.CHATWOOT_ACCOUNT_ID, config.CHATWOOT_BOT_TOKEN)
export const resolve = (id: number) =>
  fetch(`${base}/api/v1/accounts/${config.CHATWOOT_ACCOUNT_ID}/conversations/${id}/toggle_status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', api_access_token: config.CHATWOOT_BOT_TOKEN },
    body: JSON.stringify({ status: 'resolved' }),
  })

export function finish() {
  console.log(`\n${failed ? `${failed} failed` : 'all passed'}`)
  process.exitCode = failed ? 1 : 0
}
