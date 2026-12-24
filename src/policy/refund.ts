// The rules of docs/POLICY.md. The IDs and reason codes are the ones used there.
import { shareOf } from '../money.ts'

export const REFUND_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

export type Reason = 'damaged' | 'wrong_item' | 'change_of_mind' | 'other'
export type ProposalState = 'proposed' | 'approved' | 'executing' | 'unknown' | 'executed' | 'rejected' | 'expired' | 'failed'
export type Refusal = 'needs_person' | 'already_handled' | 'already_rejected' | 'reason_not_accepted' | 'not_delivered' | 'too_late' | 'above_ceiling'

export interface OrderLine {
  id: string
  line: number
  title: string
  quantity: number
  // After discounts and with tax, for all units.
  total: bigint
  deliveries: { quantity: number; at: Date }[]
}

export interface RefundOrder {
  id: string
  number: number
  customerId: string
  currency: string
  canceled: boolean
  openChange: boolean
  lines: OrderLine[]
  payments: { id: string; captured: bigint; refunded: bigint }[]
  refunds: { id: string; key: string | null; status: string; amount: bigint }[]
}

export interface RefundRequest {
  lineId: string
  quantity: number
  reason: Reason
  requestedAt: Date
}

export interface PriorProposal {
  id: string
  orderLineId: string
  state: ProposalState
}

export interface Check {
  // Null for the cases that go to a person, which have no ID.
  rule: string | null
  label: string
  passed: boolean
  code: Refusal
}

export type Decision = { checks: Check[]; line: OrderLine } & (
  | { allowed: true; amount: bigint; paymentId: string }
  | { allowed: false; code: Refusal; label: string }
)

const units = (deliveries: OrderLine['deliveries']) => deliveries.reduce((sum, delivery) => sum + delivery.quantity, 0)

// The order of the checks is the order of the decision table: the first one that fails decides.
// `proposals` are all earlier proposals for this order, without the one being checked.
// `ownKeys` are the refund keys this service has used for this order.
export function decideRefund(order: RefundOrder, request: RefundRequest, proposals: PriorProposal[], ownKeys: string[]): Decision {
  const line = order.lines.find((candidate) => candidate.id === request.lineId)
  if (!line) throw new Error('The order has no such line')
  if (request.quantity < 1 || request.quantity > line.quantity) throw new Error('The line does not have that many units')

  const states = proposals.filter((proposal) => proposal.orderLineId === line.id).map((proposal) => proposal.state)
  const captured = order.payments.filter((payment) => payment.captured > 0n)
  const payment = captured[0]
  const amount = shareOf(line.total, request.quantity, line.quantity, order.currency)
  const oldest = request.requestedAt.getTime() - REFUND_WINDOW_MS

  const checks: Check[] = [
    { rule: null, label: 'The reason is a damaged or wrong item, or a change of mind', passed: request.reason !== 'other', code: 'needs_person' },
    { rule: null, label: 'The order is not cancelled', passed: !order.canceled, code: 'needs_person' },
    { rule: null, label: 'No return, exchange, claim, or edit is open', passed: !order.openChange, code: 'needs_person' },
    { rule: null, label: 'The order has no more than one captured payment', passed: captured.length <= 1, code: 'needs_person' },
    {
      rule: null,
      label: 'Every earlier refund on the order was made by this service',
      passed: order.refunds.every((refund) => refund.key !== null && ownKeys.includes(refund.key)),
      code: 'needs_person',
    },
    { rule: null, label: 'Something was paid for the item', passed: amount > 0n, code: 'needs_person' },
    {
      rule: 'P7',
      label: 'The order line has no refund and no other open request',
      passed: !states.some((state) => state !== 'rejected' && state !== 'expired' && state !== 'failed'),
      code: 'already_handled',
    },
    { rule: 'P9', label: 'Staff have not rejected this order line before', passed: !states.includes('rejected'), code: 'already_rejected' },
    { rule: 'P2', label: 'The reason is a damaged or wrong item', passed: request.reason === 'damaged' || request.reason === 'wrong_item', code: 'reason_not_accepted' },
    { rule: 'P3', label: 'The units are marked as delivered', passed: units(line.deliveries) >= request.quantity, code: 'not_delivered' },
    {
      rule: 'P4',
      label: 'It was requested within 30 days of delivery',
      passed: units(line.deliveries.filter((delivery) => delivery.at.getTime() >= oldest)) >= request.quantity,
      code: 'too_late',
    },
    {
      rule: 'P6',
      label: 'The amount is within what was captured and not refunded yet',
      passed: payment !== undefined && amount <= payment.captured - payment.refunded,
      code: 'above_ceiling',
    },
  ]
  const failed = checks.find((check) => !check.passed)
  if (failed) return { checks, line, allowed: false, code: failed.code, label: failed.label }
  return { checks, line, allowed: true, amount, paymentId: payment!.id }
}
