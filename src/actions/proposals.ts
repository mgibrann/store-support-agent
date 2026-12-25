import type { Db, Queryable } from '../db.ts'
import type { PriorProposal, ProposalState } from '../policy/refund.ts'
import { describeItem, resultMessage, staffNote } from './messages.ts'

export const EXPIRY_MS = 48 * 60 * 60 * 1000

// A refund request the agent has made in the current run. It is stored together with the reply.
export interface ProposalDraft {
  id: string
  customer_id: string
  order_id: string
  order_number: number
  order_line_id: string
  line: number
  item_title: string
  payment_id: string
  quantity: number
  amount: string
  currency: string
  reason: 'damaged' | 'wrong_item'
  customer_claim: string
  requested_at: Date
}

export interface Proposal extends ProposalDraft {
  run_id: number
  conversation_id: number
  state: ProposalState
  decided_by: number | null
  decided_at: Date | null
  decision_note: string | null
  unanswered_at: Date | null
  medusa_refund_id: string | null
  staff_alerted_at: Date | null
}

export async function getProposal(db: Queryable, id: string): Promise<Proposal | null> {
  // The database checks that a state and a reason are among the known ones.
  return (await db.orm.public.Proposal.first({ id })) as Proposal | null
}

export async function proposalsForOrder(db: Queryable, orderId: string): Promise<PriorProposal[]> {
  const rows = await db.orm.public.Proposal.select('id', 'order_line_id', 'state').where({ order_id: orderId }).all()
  return rows.map((row) => ({ id: row.id, orderLineId: row.order_line_id, state: row.state as ProposalState }))
}

export async function insertProposal(db: Queryable, draft: ProposalDraft, runId: number, conversationId: number): Promise<void> {
  await db.orm.public.Proposal.create({ ...draft, run_id: runId, conversation_id: conversationId })
  await db.orm.public.ProposalEvent.create({ proposal_id: draft.id, to_state: 'proposed', actor: 'agent' })
}

// Every change of state goes through here. False means that the proposal was no longer in the
// expected state: someone else was first, and nothing has changed.
export async function move(db: Queryable, id: string, from: ProposalState, to: ProposalState, actor: string, detail: string | null = null): Promise<boolean> {
  // One statement, so two callers cannot both find it in the expected state.
  if (!(await db.orm.public.Proposal.where({ id, state: from }).updateAndCount({ state: to }))) return false
  await db.orm.public.ProposalEvent.create({ proposal_id: id, from_state: from, to_state: to, actor, detail })
  return true
}

// Tells the customer, and for some outcomes staff, about a final state. Called in the transaction
// that makes the change, so that the message cannot disagree with the state.
export async function announce(db: Queryable, proposal: Proposal, state: 'executed' | 'rejected' | 'expired' | 'failed', detail: string | null = null): Promise<void> {
  const { conversation_id } = proposal
  const send = (kind: string, content: string) => db.orm.public.Outbox.create({ conversation_id, kind, content })
  const conversation = await db.orm.public.Conversation.first({ id: conversation_id })
  if (conversation?.customer_id === proposal.customer_id) await send('result', resultMessage(proposal, state))
  else await send('note', `The result of a refund request was not sent, because another customer uses this conversation now: ${describeItem(proposal)}, ${state}.`)
  if (state === 'expired' || state === 'failed') {
    await send('note', staffNote(proposal, state, detail))
    await send('reopen', '')
  }
  await db.orm.public.Job.create({ conversation_id })
}

export type StaffDecision = 'done' | 'not_waiting'

// The double click on "approve" ends here: only the first one finds the proposal waiting.
export async function approve(db: Db, id: string, staff: { id: number; email: string }, now: Date): Promise<StaffDecision> {
  return db.transaction(async (tx) => {
    const proposal = await getProposal(tx, id)
    if (!proposal || proposal.requested_at.getTime() <= now.getTime() - EXPIRY_MS) return 'not_waiting'
    if (!(await move(tx, id, 'proposed', 'approved', staff.email))) return 'not_waiting'
    await tx.orm.public.Proposal.where({ id }).updateAndCount({ decided_by: staff.id, decided_at: now })
    await tx.orm.public.Job.create({ kind: 'refund', conversation_id: proposal.conversation_id, proposal_id: id })
    return 'done'
  })
}

export async function reject(db: Db, id: string, staff: { id: number; email: string }, reason: string, now: Date): Promise<StaffDecision> {
  return db.transaction(async (tx) => {
    if (!(await move(tx, id, 'proposed', 'rejected', staff.email, reason))) return 'not_waiting'
    await tx.orm.public.Proposal.where({ id }).updateAndCount({ decided_by: staff.id, decided_at: now, decision_note: reason })
    await announce(tx, (await getProposal(tx, id))!, 'rejected')
    return 'done'
  })
}

export async function expireOld(db: Db, now: Date): Promise<number> {
  const rows = await db.orm.public.Proposal.select('id')
    .where({ state: 'proposed' })
    .where((proposal) => proposal.requested_at.lte(new Date(now.getTime() - EXPIRY_MS)))
    .all()
  for (const { id } of rows) {
    await db.transaction(async (tx) => {
      if (await move(tx, id, 'proposed', 'expired', 'service', 'Not decided within 48 hours')) {
        await announce(tx, (await getProposal(tx, id))!, 'expired')
      }
    })
  }
  return rows.length
}
