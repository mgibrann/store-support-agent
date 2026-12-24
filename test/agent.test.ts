import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAgent, type Recorder } from '../src/agent/loop.ts'
import { runTool, TOOL_DEFINITIONS } from '../src/tools/index.ts'
import { broken, fakeStore, say, scripted, toolContext as context, use } from './helpers.ts'

const silent: Recorder = { modelCall: async () => {}, toolCall: async () => {} }
const REFUND = '{"order_number":7,"line":1,"quantity":1,"reason":"damaged","customer_words":"It is broken"}'
const signal = () => AbortSignal.timeout(5000)

test('tools: an unverified visitor gets no order data and the store is not asked', async () => {
  const store = fakeStore()
  const ctx = context(null, store)
  for (const [name, args] of [['list_my_orders', '{}'], ['get_order', '{"order_number":7}'], ['propose_refund', REFUND]] as const) {
    assert.deepEqual(JSON.parse((await runTool(name, args, ctx)).result), { error: 'not_verified' })
  }
  assert.deepEqual(store.asked, [])
})

test("tools: another customer's order looks like a missing one", async () => {
  const theirs = await runTool('get_order', '{"order_number":7}', context('cus_sari'))
  const missing = await runTool('get_order', '{"order_number":99}', context('cus_andi'))
  assert.equal(theirs.result, missing.result)
})

test('tools: no tool accepts a customer id, and bad arguments are reported to the model', async () => {
  assert.ok(!JSON.stringify(TOOL_DEFINITIONS).includes('customer_id'))
  for (const args of ['{"order_number":7,"customer_id":"cus_sari"}', '{"order_number":"7"}', 'not json']) {
    assert.equal((await runTool('get_order', args, context('cus_andi'))).isError, true, args)
  }
  assert.equal((await runTool('toString', '{}', context('cus_andi'))).isError, true)
})

test('tools: the model gets the FAQ and policy without the notes for readers', async () => {
  const faq = (await runTool('get_faq', '{}', context(null))).result
  assert.ok(faq.startsWith('## Shipping') && faq.includes('5.00 USD'))
  const policy = (await runTool('get_policy', '{}', context(null))).result
  assert.ok(policy.startsWith('## Rules') && !/test scenario/i.test(policy))
})

test('loop: runs the tools asked for and returns the reply', async () => {
  const model = scripted(use('get_order', { order_number: 7 }), say('It has been shipped.'))
  const outcome = await runAgent(model, [{ role: 'user', content: 'where is order 7?' }], context('cus_andi'), silent, signal())
  assert.ok(outcome.ok)
  assert.equal(outcome.reply, 'It has been shipped.')
  assert.deepEqual(outcome.added.map((message) => message.role), ['assistant', 'tool', 'assistant'])
  assert.match((outcome.added[1] as { content: string }).content, /shipped/)
})

test('loop: a broken response is retried once and never kept', async () => {
  const recovered = await runAgent(scripted(broken('cut_off'), say('Done.')), [], context(null), silent, signal())
  assert.ok(recovered.ok && recovered.added.length === 1)
  const failed = await runAgent(scripted(broken('filtered'), broken('filtered')), [], context(null), silent, signal())
  assert.deepEqual(failed, { ok: false, cause: 'filtered' })
})

test('loop: stops after ten model calls', async () => {
  const model = scripted(...Array.from({ length: 11 }, () => use('get_faq')))
  assert.deepEqual(await runAgent(model, [], context(null), silent, signal()), { ok: false, cause: 'step_limit' })
  assert.equal(model.seen.length, 10)
})
