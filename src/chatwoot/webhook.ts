import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

const MAX_AGE_SECONDS = 300
const MAX_CONTENT = 4000

export function signatureIsValid(rawBody: Buffer, timestamp: string | undefined, signature: string | undefined, secret: string, nowSeconds = Date.now() / 1000): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_AGE_SECONDS) return false
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`)
  const actual = Buffer.from(signature)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const message = z.object({
  event: z.literal('message_created'),
  id: z.number().int(),
  message_type: z.literal('incoming'),
  private: z.literal(false),
  content: z.string().nullish(),
  account: z.object({ id: z.number() }),
  conversation: z.object({
    id: z.number().int(),
    status: z.literal('pending'),
    meta: z.object({
      hmac_verified: z.boolean().nullish(),
      sender: z.object({ identifier: z.string().nullish() }).nullish(),
    }),
  }),
})

const resolved = z.object({ event: z.literal('conversation_resolved'), id: z.number().int() })

export type Incoming =
  | { kind: 'message'; messageId: number; conversationId: number; customerId: string | null; content: string }
  | { kind: 'resolved'; conversationId: number }
  | { kind: 'ignored' }

export function readPayload(payload: unknown, accountId: number): Incoming {
  const closed = resolved.safeParse(payload)
  if (closed.success) return { kind: 'resolved', conversationId: closed.data.id }

  const parsed = message.safeParse(payload)
  if (!parsed.success || parsed.data.account.id !== accountId) return { kind: 'ignored' }
  const { id, content, conversation } = parsed.data
  const identifier = conversation.meta.sender?.identifier
  // An identifier alone proves nothing: without the verified flag it is ignored.
  const customerId = conversation.meta.hmac_verified === true && identifier && /^cus_[A-Za-z0-9_]+$/.test(identifier) ? identifier : null
  return {
    kind: 'message',
    messageId: id,
    conversationId: conversation.id,
    customerId,
    content: content?.slice(0, MAX_CONTENT) || '(The customer sent something without text, which you cannot see.)',
  }
}
