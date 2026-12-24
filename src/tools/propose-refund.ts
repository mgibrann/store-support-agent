import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { STATE_FOR_MODEL } from '../actions/messages.ts'
import { showAmount, toDecimal } from '../money.ts'
import { decideRefund, type Refusal } from '../policy/refund.ts'
import type { ToolContext } from './index.ts'

export const NOT_VERIFIED = { error: 'not_verified' }
// The same for a missing order and for someone else's.
export const NOT_FOUND = { error: 'order_not_found' }

export const refundInput = z.strictObject({
  order_number: z.number().int(),
  line: z.number().int().describe('The line number of the item, from get_order.'),
  quantity: z.number().int().min(1).describe('How many units the request is about.'),
  reason: z.enum(['damaged', 'wrong_item', 'change_of_mind', 'other']).describe('What the customer says. "other" includes a missing parcel or a late delivery.'),
  customer_words: z.string().min(1).max(1000).describe("The customer's own words about the reason. If they gave more than one reason, include every one."),
})

// What the model is told, so that it does not have to interpret a code.
const EXPLANATION: Record<Refusal, string> = {
  needs_person: 'This case has to be handled by a person. A staff member will take over after your reply. Do not promise an outcome.',
  already_handled: 'This order line already has a refund or an open request. Tell the customer its state, and offer a person.',
  already_rejected: 'Staff have already rejected a refund for this order line, and that is final here. Offer a person.',
  reason_not_accepted: 'The store only refunds damaged or wrong items, not a change of mind.',
  not_delivered: 'The item is not marked as delivered yet, so it cannot be refunded. Tell the customer the delivery status.',
  too_late: 'The request is more than 30 days after delivery, which is too late for a refund.',
  above_ceiling: 'This case has to be handled by a person. A staff member will take over after your reply. Do not promise an outcome.',
}

export async function proposeRefund(input: z.infer<typeof refundInput>, context: ToolContext): Promise<unknown> {
  const { customerId, drafts } = context
  if (!customerId) return NOT_VERIFIED
  const order = await context.store.getRefundOrder(customerId, { number: input.order_number })
  if (!order) return NOT_FOUND
  const line = order.lines.find((candidate) => candidate.line === input.line)
  if (!line) return { error: 'no_such_line', lines: order.lines.map(({ line, title }) => ({ line, title })) }
  if (input.quantity > line.quantity) return { error: 'too_many_units', ordered: line.quantity }

  const requestedAt = context.now()
  const stored = await context.proposalsForOrder(order.id)
  const inThisRun = drafts.map((draft) => ({ id: draft.id, orderLineId: draft.order_line_id, state: 'proposed' as const }))
  const proposals = [...stored, ...inThisRun]
  const decision = decideRefund(
    order,
    { lineId: line.id, quantity: input.quantity, reason: input.reason, requestedAt },
    proposals,
    stored.map((proposal) => proposal.id),
  )

  if (!decision.allowed) {
    if (decision.code === 'needs_person' || decision.code === 'above_ceiling') {
      context.handoffSummary ??= `Refund request that needs a person: ${input.quantity} x ${line.title} (order ${order.number}). Not true: ${decision.label}. The customer says: ${input.customer_words}`
    }
    const open = decision.code === 'already_handled' && proposals.findLast((proposal) => proposal.orderLineId === line.id)
    return { refused: decision.code, explanation: EXPLANATION[decision.code], ...(open && { current_state: STATE_FOR_MODEL[open.state] }) }
  }

  drafts.push({
    id: randomUUID(),
    customer_id: customerId,
    order_id: order.id,
    order_number: order.number,
    order_line_id: line.id,
    line: line.line,
    item_title: line.title,
    payment_id: decision.paymentId,
    quantity: input.quantity,
    amount: toDecimal(decision.amount, order.currency),
    currency: order.currency,
    reason: input.reason as 'damaged' | 'wrong_item',
    customer_claim: input.customer_words,
    requested_at: requestedAt,
  })
  return {
    result: 'waiting_for_review',
    item: line.title,
    quantity: input.quantity,
    amount: showAmount(decision.amount, order.currency),
    explanation: 'Staff will review the request. Nothing is refunded or approved yet. The customer gets an answer in this chat within 48 hours.',
  }
}
