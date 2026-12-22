export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  // Assistant messages keep whatever else the provider sent, such as reasoning_content.
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; [extra: string]: unknown }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ModelReply {
  message: Extract<Message, { role: 'assistant' }>
  stop: 'reply' | 'tool_calls' | 'cut_off' | 'filtered' | 'failed'
  servedBy: string
  usage: { input: number; cached: number; output: number }
}

export interface Model {
  name: string
  complete(messages: Message[], tools: ToolDefinition[], signal: AbortSignal): Promise<ModelReply>
}
