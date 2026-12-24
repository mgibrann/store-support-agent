import { transaction, type Db } from '../db.ts'
import type { Store } from '../medusa/client.ts'
import { toDecimal } from '../money.ts'
import { decideRefund, type ProposalState, type RefundOrder } from '../policy/refund.ts'
import { announce, getProposal, move, proposalsForOrder, type Proposal } from './proposals.ts'

const SOON = 10
const LATER = 60
// Medusa can hold a request on an order for up to 120 seconds. Until then, a request without an
// answer may still go through, so its refund is not called failed.
export const IN_FLIGHT_MS = 150_000

export interface ExecutorDeps {
  db: Db
  store: Store
  now: () => Date
}

// Takes an approved proposal one step further. Returns null when it has reached a final state,
// otherwise the number of seconds after which to try again.
export async function executeRefund(deps: ExecutorDeps, id: string): Promise<number | null> {
  const { db, store, now } = deps
  const proposal = (await getProposal(db, id))!

  // Found in the middle of a refund: the service stopped before it saw the answer.
  if (proposal.state === 'executing') await unanswered(deps, proposal, 'The service stopped during the refund')
  if (proposal.state !== 'approved' && proposal.state !== 'unknown') return null

  const giveUp = async (detail: string) => {
    if (proposal.unanswered_at && now().getTime() - proposal.unanswered_at.getTime() < IN_FLIGHT_MS) return LATER
    await transaction(db, async (client) => {
      if (await move(client, id, proposal.state, 'failed', 'service', detail)) await announce(client, proposal, 'failed', detail)
    })
    return null
  }

  // Nothing is sent before this point, so an error while reading only means trying again.
  const before = await store.getRefundOrder(proposal.customer_id, { id: proposal.order_id })
  const found = before && (await settle(deps, proposal, before))
  if (found) return found.retry
  const problem = before ? await recheck(db, proposal, before) : 'The order was not found.'
  if (problem) return giveUp(problem)

  // From here on the money may move, so the state says so first.
  if (proposal.state === 'approved' && !(await advance(db, proposal, 'executing'))) return null
  const answer = await store.refund({
    paymentId: proposal.payment_id,
    amount: proposal.amount,
    key: proposal.id,
    note: `Support agent proposal ${proposal.id}`,
  })
  if (answer.kind === 'no_answer') await unanswered(deps, proposal, answer.detail)

  // The order decides, not the answer: a refused repeat can belong to a refund that went through.
  const after = await store.getRefundOrder(proposal.customer_id, { id: proposal.order_id }).catch(() => null)
  const outcome = after && (await settle(deps, proposal, after))
  if (outcome) return outcome.retry
  if (after && answer.kind === 'refused') return giveUp(`The store refused it. ${answer.detail}`)
  if ((proposal.state as ProposalState) === 'executing') await advance(db, proposal, 'unknown', 'The refund could not be confirmed on the order')
  return SOON
}

async function advance(db: Db, proposal: Proposal, to: ProposalState, detail: string | null = null): Promise<boolean> {
  const moved = await transaction(db, (client) => move(client, proposal.id, proposal.state, to, 'service', detail))
  if (moved) proposal.state = to
  return moved
}

async function unanswered({ db, now }: ExecutorDeps, proposal: Proposal, detail: string) {
  proposal.unanswered_at = now()
  await db.query('update proposals set unanswered_at = $2 where id = $1', [proposal.id, proposal.unanswered_at])
  if (proposal.state !== 'unknown') await advance(db, proposal, 'unknown', detail)
}

// Looks for this proposal's refund on the order. Null means that it is not there.
async function settle({ db }: ExecutorDeps, proposal: Proposal, order: RefundOrder): Promise<{ retry: number | null } | null> {
  const refund = order.refunds.find((candidate) => candidate.key === proposal.id)
  if (!refund) return null
  if (refund.status !== 'succeeded') {
    if (proposal.state !== 'unknown') await advance(db, proposal, 'unknown', 'The store has not finished the refund')
    return { retry: LATER }
  }
  await transaction(db, async (client) => {
    if (!(await move(client, proposal.id, proposal.state, 'executed', 'service', `Refund ${refund.id}`))) return
    await client.query('update proposals set medusa_refund_id = $2 where id = $1', [proposal.id, refund.id])
    await announce(client, proposal, 'executed')
  })
  return { retry: null }
}

async function recheck(db: Db, proposal: Proposal, order: RefundOrder): Promise<string | null> {
  const all = await proposalsForOrder(db, proposal.order_id)
  const line = order.lines.find((candidate) => candidate.id === proposal.order_line_id)
  if (!line || proposal.quantity > line.quantity) return 'The order line has changed since the request.'
  const decision = decideRefund(
    order,
    { lineId: line.id, quantity: proposal.quantity, reason: proposal.reason, requestedAt: proposal.requested_at },
    all.filter((other) => other.id !== proposal.id),
    all.map((other) => other.id),
  )
  if (!decision.allowed) return `The request no longer meets the policy. This is not true any more: ${decision.label}.`
  if (toDecimal(decision.amount, order.currency) !== proposal.amount || decision.paymentId !== proposal.payment_id) return 'The amount or the payment has changed since the request.'
  return null
}
