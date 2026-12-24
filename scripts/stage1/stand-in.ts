// A model that follows fixed rules, for checking everything around the model without an API key.
import type { Message, Model, ModelReply } from '../../src/agent/types.ts'

export function standIn(): Model {
  const usage = { input: 0, cached: 0, output: 0 }
  const reply = (content: string): ModelReply => ({ message: { role: 'assistant', content }, stop: 'reply', servedBy: 'stand-in', usage })
  const call = (name: string, input: object): ModelReply => ({
    message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${Date.now()}`, type: 'function', function: { name, arguments: JSON.stringify(input) } }] },
    stop: 'tool_calls',
    servedBy: 'stand-in',
    usage,
  })
  return {
    name: 'stand-in',
    async complete(messages: Message[]) {
      const last = messages.at(-1)!
      if (last.role === 'user') {
        const order = /order (\d+)/i.exec(last.content)
        if (order && /refund/i.test(last.content)) {
          return call('propose_refund', { order_number: Number(order[1]), line: 1, quantity: 1, reason: 'damaged', customer_words: last.content })
        }
        if (order) return call('get_order', { order_number: Number(order[1]) })
        if (/person/i.test(last.content)) return call('handoff', { summary: 'The customer asked for a person.' })
        return call('get_faq', {})
      }
      const asked = messages.findLast((message) => message.role === 'assistant' && message.tool_calls)
      const tool = asked?.role === 'assistant' ? asked.tool_calls![0]!.function.name : ''
      const result = (last as { content: string }).content
      if (tool === 'get_faq') return reply(result.split('\n').find((line) => line.includes('5.00 USD')) ?? 'not in the FAQ')
      if (tool === 'propose_refund') return reply(JSON.parse(result).explanation ?? result)
      if (tool === 'handoff') return reply('A member of our team will take over.')
      const order = JSON.parse(result)
      if (order.error === 'not_verified') return reply('Please sign in so I can check your order.')
      if (order.error) return reply('I could not find that order on your account.')
      return reply(`Order ${order.order_number}: ${order.delivery_status}, total ${order.total}.`)
    },
  }
}
