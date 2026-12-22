// One Chat Completions adapter for every model, through an OpenAI-compatible gateway.
import OpenAI from 'openai'
import type { Model, ModelReply } from './types.ts'

export const EFFORTS = ['none', 'low', 'medium', 'high', 'max'] as const
export type Effort = (typeof EFFORTS)[number]

const STOPS: Record<string, ModelReply['stop']> = {
  stop: 'reply',
  tool_calls: 'tool_calls',
  length: 'cut_off',
  content_filter: 'filtered',
}

export interface GatewaySettings {
  apiKey: string
  baseUrl: string
  modelId: string
  effort?: Effort
}

export function gatewayModel({ apiKey, baseUrl, modelId, effort }: GatewaySettings): Model {
  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: 60_000, maxRetries: 2 })
  // gpt-6-luna calls tools in Chat Completions only without reasoning.
  const reasoningEffort = modelId.startsWith('gpt-6-luna') ? 'none' : effort
  return {
    name: modelId,
    async complete(messages, tools, signal) {
      const request = {
        model: modelId,
        messages,
        tools: tools.map((tool) => ({ type: 'function', function: { ...tool, strict: true } })),
        max_completion_tokens: 4000,
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
      }
      const response = await client.chat.completions.create(request as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming, { signal })
      const choice = response.choices[0]
      if (!choice) throw new Error('The model returned no choice')
      const usage = response.usage
      return {
        // Kept as received, so that any extra fields go back with the next request.
        message: choice.message as unknown as ModelReply['message'],
        stop: STOPS[choice.finish_reason ?? ''] ?? 'failed',
        servedBy: response.model,
        usage: {
          input: usage?.prompt_tokens ?? 0,
          cached: usage?.prompt_tokens_details?.cached_tokens ?? 0,
          output: usage?.completion_tokens ?? 0,
        },
      }
    },
  }
}
