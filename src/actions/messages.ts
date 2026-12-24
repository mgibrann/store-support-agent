// Fixed texts about refunds, filled in from the stored state. The model does not write them (R10).
import type { ProposalState } from '../policy/refund.ts'
import type { Proposal, ProposalDraft } from './proposals.ts'

type Item = Pick<ProposalDraft, 'quantity' | 'item_title' | 'order_number'>

export const describeItem = (p: Item) => `${p.quantity} x ${p.item_title} (order ${p.order_number})`
export const describeAmount = (p: Pick<ProposalDraft, 'amount' | 'currency'>) => `${p.amount} ${p.currency.toUpperCase()}`

export function resultMessage(p: Proposal, state: 'executed' | 'rejected' | 'expired' | 'failed'): string {
  switch (state) {
    case 'executed':
      return `Your refund of ${describeAmount(p)} for ${describeItem(p)} has been made.`
    case 'rejected':
      return `Our team reviewed your refund request for ${describeItem(p)} and did not approve it. If you would like to talk to a person about it, just say so here.`
    case 'expired':
      return `Your refund request for ${describeItem(p)} has not been reviewed yet. A member of our team will take over.`
    // Says nothing about the money: staff may have refunded it by hand in the meantime.
    case 'failed':
      return `We could not complete the refund for ${describeItem(p)} automatically. A member of our team will take over.`
  }
}

export const reviewNote = (p: ProposalDraft, approvalUrl: string) =>
  `Refund request waiting for review: ${describeAmount(p)} for ${describeItem(p)}. Review it at ${approvalUrl}/proposals/${p.id}`

export const staffNote = (p: Proposal, state: 'expired' | 'failed', detail: string | null) =>
  state === 'expired'
    ? `A refund request was not decided within 48 hours: ${describeAmount(p)} for ${describeItem(p)}.`
    : `An approved refund was not made: ${describeAmount(p)} for ${describeItem(p)}. ${detail ?? ''}`.trim()

export const stuckNote = (p: Proposal) =>
  `An approved refund has not been confirmed for 30 minutes: ${describeAmount(p)} for ${describeItem(p)}. Check the order in the store before refunding by hand. The service keeps checking.`

// How get_order describes a request to the model.
export const STATE_FOR_MODEL: Record<ProposalState, string> = {
  proposed: 'waiting for staff to review',
  approved: 'approved by staff, refund not confirmed yet',
  executing: 'approved by staff, refund not confirmed yet',
  unknown: 'approved by staff, refund not confirmed yet',
  executed: 'refunded',
  rejected: 'rejected by staff',
  expired: 'not reviewed in time, a staff member takes over',
  failed: 'could not be completed, a staff member takes over',
}
