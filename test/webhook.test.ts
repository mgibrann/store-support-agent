import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { readPayload, signatureIsValid } from '../src/chatwoot/webhook.ts'

const body = Buffer.from('{"a":1}')
const sign = (timestamp: string, secret = 'secret') => `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`

test('signature: accepts a fresh, correct signature only', () => {
  assert.equal(signatureIsValid(body, '1000', sign('1000'), 'secret', 1100), true)
  assert.equal(signatureIsValid(body, '1000', sign('1000', 'other'), 'secret', 1100), false)
  assert.equal(signatureIsValid(Buffer.from('{"a":2}'), '1000', sign('1000'), 'secret', 1100), false)
  assert.equal(signatureIsValid(body, '1000', sign('1000'), 'secret', 1301), false, 'older than 5 minutes')
  assert.equal(signatureIsValid(body, undefined, undefined, 'secret', 1100), false)
})

const message = (change: object = {}, meta: object = { hmac_verified: true, sender: { identifier: 'cus_andi' } }, status = 'pending') => ({
  event: 'message_created',
  id: 5,
  message_type: 'incoming',
  private: false,
  content: 'hello',
  account: { id: 1 },
  conversation: { id: 9, status, meta },
  ...change,
})

test('payload: a pending incoming message is taken', () => {
  assert.deepEqual(readPayload(message(), 1), { kind: 'message', messageId: 5, conversationId: 9, customerId: 'cus_andi', content: 'hello' })
})

test('payload: the bot ignores itself, staff, notes, handed-over conversations, and other accounts', () => {
  for (const payload of [message({ message_type: 'outgoing' }), message({ private: true }), message({}, undefined, 'open'), message({ account: { id: 2 } })]) {
    assert.equal(readPayload(payload, 1).kind, 'ignored')
  }
})

test('payload: an identifier counts only when identity was verified', () => {
  const customerId = (meta: object) => (readPayload(message({}, meta), 1) as { customerId: string | null }).customerId
  assert.equal(customerId({ hmac_verified: false, sender: { identifier: 'cus_andi' } }), null)
  assert.equal(customerId({ sender: { identifier: 'cus_andi' } }), null)
  assert.equal(customerId({ hmac_verified: true, sender: { identifier: 'andi@example.com' } }), null)
})

test('payload: resolving a conversation is noticed', () => {
  assert.deepEqual(readPayload({ event: 'conversation_resolved', id: 9 }, 1), { kind: 'resolved', conversationId: 9 })
})
