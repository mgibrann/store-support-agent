import { runTool, TOOL_DEFINITIONS, type ToolContext } from '../tools/index.ts'
import { SYSTEM_PROMPT } from './prompt.ts'
import type { Message, Model, ModelReply } from './types.ts'

const MAX_MODEL_CALLS = 10

export interface Recorder {
  modelCall(reply: Omit<ModelReply, 'message'>, durationMs: number): Promise<void>
  toolCall(name: string, input: string, result: string, isError: boolean, durationMs: number): Promise<void>
}

export type Outcome =
  | { ok: true; reply: string; added: Message[] }
  | { ok: false; cause: 'model_error' | 'cut_off' | 'filtered' | 'failed' | 'step_limit' }

export async function runAgent(model: Model, history: Message[], context: ToolContext, recorder: Recorder, signal: AbortSignal): Promise<Outcome> {
  const added: Message[] = []
  let problems = 0

  for (let calls = 0; calls < MAX_MODEL_CALLS; calls++) {
    const started = Date.now()
    let reply: ModelReply
    try {
      reply = await model.complete([{ role: 'system', content: SYSTEM_PROMPT }, ...history, ...added], TOOL_DEFINITIONS, signal)
    } catch (error) {
      console.error('model request failed:', (error as Error).message)
      await recorder.modelCall({ stop: 'failed', servedBy: model.name, usage: { input: 0, cached: 0, output: 0 } }, Date.now() - started)
      if (signal.aborted || ++problems > 1) return { ok: false, cause: 'model_error' }
      continue
    }
    const { message, ...rest } = reply
    await recorder.modelCall(rest, Date.now() - started)

    if (reply.stop === 'tool_calls' && message.tool_calls?.length) {
      added.push(message)
      for (const call of message.tool_calls) {
        const toolStarted = Date.now()
        const { result, isError } = await runTool(call.function.name, call.function.arguments, context)
        await recorder.toolCall(call.function.name, call.function.arguments, result, isError, Date.now() - toolStarted)
        added.push({ role: 'tool', tool_call_id: call.id, content: result })
      }
      continue
    }
    if (reply.stop === 'reply' && message.content?.trim()) {
      added.push(message)
      return { ok: true, reply: message.content.trim(), added }
    }
    // Retry the same request once. A broken response is never added to the history.
    if (++problems > 1) return { ok: false, cause: reply.stop === 'cut_off' || reply.stop === 'filtered' ? reply.stop : 'failed' }
  }
  return { ok: false, cause: 'step_limit' }
}
