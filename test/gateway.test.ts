import assert from 'node:assert/strict'
import http from 'node:http'
import { after, test } from 'node:test'
import { gatewayModel } from '../src/agent/gateway.ts'
import type { ToolDefinition } from '../src/agent/types.ts'

const requests: { url: string; authorization: string; body: any }[] = []
let choice: object = {}
const server = http.createServer((request, response) => {
  const chunks: Buffer[] = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    requests.push({ url: request.url!, authorization: request.headers.authorization!, body: JSON.parse(Buffer.concat(chunks).toString()) })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ model: 'served', choices: [choice], usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } } }))
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
after(() => server.close())
const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`

const tools: ToolDefinition[] = [{ name: 'get_faq', description: 'FAQ', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } }]
const ask = (modelId: string, effort?: 'low') =>
  gatewayModel({ apiKey: 'sk-test', baseUrl, modelId, effort }).complete([{ role: 'user', content: 'hi' }], tools, AbortSignal.timeout(5000))

test('gateway: sends strict tools to the configured address and reads the reply', async () => {
  choice = { finish_reason: 'stop', message: { role: 'assistant', content: 'Hello.', reasoning_content: 'kept' } }
  const reply = await ask('claude-haiku-5-5')
  const sent = requests.at(-1)!
  assert.equal(sent.url, '/v1/chat/completions')
  assert.equal(sent.authorization, 'Bearer sk-test')
  assert.equal(sent.body.tools[0].function.strict, true)
  assert.equal('reasoning_effort' in sent.body, false)
  assert.equal(reply.message.reasoning_content, 'kept')
  assert.deepEqual([reply.stop, reply.servedBy, reply.usage], ['reply', 'served', { input: 20, cached: 8, output: 3 }])
})

test('gateway: passes the effort on, except to gpt-6-luna, which gets none', async () => {
  await ask('claude-haiku-5-5', 'low')
  assert.equal(requests.at(-1)!.body.reasoning_effort, 'low')
  await ask('gpt-6-luna', 'low')
  assert.equal(requests.at(-1)!.body.reasoning_effort, 'none')
})

test('gateway: an unknown stop reason counts as failed', async () => {
  choice = { finish_reason: 'something_new', message: { role: 'assistant', content: 'x' } }
  assert.equal((await ask('claude-haiku-5-5')).stop, 'failed')
})
