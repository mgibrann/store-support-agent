import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { Store } from '../medusa/client.ts'
import type { ToolDefinition } from '../agent/types.ts'
import type { ProposalDraft } from '../actions/proposals.ts'
import type { PriorProposal } from '../policy/refund.ts'
import { NOT_FOUND, NOT_VERIFIED, proposeRefund, refundInput } from './propose-refund.ts'

export interface ToolContext {
  store: Store
  // Set by the service from the verified session. The model cannot choose it.
  customerId: string | null
  now: () => Date
  // Refund requests stored earlier, by order.
  requestsFor(customerId: string, orderNumber: number): Promise<{ line: number; quantity: number; amount: string; state: string }[]>
  proposalsForOrder(orderId: string): Promise<PriorProposal[]>
  // Requests made in this run. They are stored when the reply is.
  drafts: ProposalDraft[]
  handoffSummary: string | null
}

interface Tool {
  description: string
  input: z.ZodType
  run(input: any, context: ToolContext): Promise<unknown>
}

const nothing = z.strictObject({})

// The file starts with notes for people who read the repository. The model gets the sections only.
async function sections(file: string): Promise<string> {
  const text = await readFile(new URL(`../../docs/${file}`, import.meta.url), 'utf8')
  return text.slice(text.indexOf('\n## ') + 1)
}

export const TOOLS: Record<string, Tool> = {
  list_my_orders: {
    description: "The signed-in customer's newest orders. Use it when the customer asks about an order. Older ones are only counted, and can be read with get_order by their number.",
    input: nothing,
    run: async (_input, { store, customerId }) => (customerId ? store.listOrders(customerId) : NOT_VERIFIED),
  },
  get_order: {
    description: "Items, delivery, payment, refunds, and refund requests with their current state, for one of the customer's orders, by its order number.",
    input: z.strictObject({ order_number: z.number().int() }),
    run: async ({ order_number }, { store, customerId, requestsFor }) => {
      if (!customerId) return NOT_VERIFIED
      const order = await store.getOrder(customerId, order_number)
      return order ? { ...order, refund_requests: await requestsFor(customerId, order_number) } : NOT_FOUND
    },
  },
  propose_refund: {
    description:
      "Asks staff to refund units of one order line. Code checks the store's rules and works out the amount, and staff decide. Nothing is refunded by this tool. Use it for every refund request once the order, the line, the number of units, and the reason are known, also when you expect it to be refused.",
    input: refundInput,
    run: proposeRefund,
  },
  get_faq: {
    description: "The store's answers to general questions about shipping, payment, accounts, and contact.",
    input: nothing,
    run: async () => sections('FAQ.md'),
  },
  get_policy: {
    description: "The store's refund rules.",
    input: nothing,
    run: async () => sections('POLICY.md'),
  },
  handoff: {
    description: 'Passes the conversation to a staff member after your reply. The summary is read by staff, not by the customer.',
    input: z.strictObject({ summary: z.string().min(1).max(1000) }),
    run: async ({ summary }, context) => {
      context.handoffSummary = summary
      return { result: 'A staff member will take over after your reply.' }
    },
  },
}

export const TOOL_DEFINITIONS: ToolDefinition[] = Object.entries(TOOLS).map(([name, tool]) => {
  const { $schema, ...schema } = z.toJSONSchema(tool.input) as Record<string, unknown>
  return {
    name,
    description: tool.description,
    parameters: { ...schema, required: Object.keys((schema.properties ?? {}) as object), additionalProperties: false },
  }
})

export async function runTool(name: string, rawArguments: string, context: ToolContext): Promise<{ result: string; isError: boolean }> {
  const fail = (message: string) => ({ result: JSON.stringify({ error: message }), isError: true })
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined
  if (!tool) return fail(`There is no tool called ${name}.`)

  let input: unknown
  try {
    input = JSON.parse(rawArguments || '{}')
  } catch {
    return fail('The arguments are not valid JSON.')
  }
  const checked = tool.input.safeParse(input)
  if (!checked.success) return fail(`Invalid arguments: ${z.prettifyError(checked.error)}`)

  try {
    const output = await tool.run(checked.data, context)
    return { result: typeof output === 'string' ? output : JSON.stringify(output), isError: false }
  } catch (error) {
    console.error(`tool ${name} failed:`, (error as Error).message)
    return fail('The store could not be reached. Do not guess the answer.')
  }
}
