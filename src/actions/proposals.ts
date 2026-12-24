import { transaction, type Db, type Queryable } from '../db.ts'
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
  run_id: string
  conversation_id: number
  state: ProposalState
  decided_by: string | null
  decided_at: Date | null
  decision_note: string | null
  unanswered_at: Date | null
  medusa_refund_id: string | null
  staff_alerted_at: Date | null
}

export async function getProposal(db: Queryable, id: string): Promise<Proposal | null> {
  return (await db.query('select * from proposals where id = $1', [id])).rows[0] ?? null
}

export async function proposalsForOrder(db: Queryable, orderId: string): Promise<PriorProposal[]> {
  const { rows } = await db.query('select id, order_line_id, state from proposals where order_id = $1', [orderId])
  return rows.map((row) => ({ id: row.id, orderLineId: row.order_line_id, state: row.state }))
}

export async function insertProposal(client: Queryable, draft: ProposalDraft, runId: number, conversationId: number): Promise<void> {
  const row = { ...draft, run_id: runId, conversation_id: conversationId }
  const columns = Object.keys(row)
  await client.query(`insert into proposals (${columns.join(', ')}) values (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))
  await client.query("insert into proposal_events (proposal_id, to_state, actor) values ($1, 'proposed', 'agent')", [draft.id])
}

// Every change of state goes through here. False means that the proposal was no longer in the
// expected state: someone else was first, and nothing has changed.
export async function move(client: Queryable, id: string, from: ProposalState, to: ProposalState, actor: string, detail: string | null = null): Promise<boolean> {
  const { rowCount } = await client.query('update proposals set state = $3 where id = $1 and state = $2', [id, from, to])
  if (!rowCount) return false
  await client.query('insert into proposal_events (proposal_id, from_state, to_state, actor, detail) values ($1, $2, $3, $4, $5)', [id, from, to, actor, detail])
  return true
}

// Tells the customer, and for some outcomes staff, about a final state. Called in the transaction
// that makes the change, so that the message cannot disagree with the state.
export async function announce(client: Queryable, proposal: Proposal, state: 'executed' | 'rejected' | 'expired' | 'failed', detail: string | null = null): Promise<void> {
  const send = (kind: string, content: string) =>
    client.query('insert into outbox (conversation_id, kind, content) values ($1, $2, $3)', [proposal.conversation_id, kind, content])
  const { rows } = await client.query('select customer_id from conversations where id = $1', [proposal.conversation_id])
  const sameCustomer = rows[0]?.customer_id === proposal.customer_id
  if (sameCustomer) await send('result', resultMessage(proposal, state))
  else await send('note', `The result of a refund request was not sent, because another customer uses this conversation now: ${describeItem(proposal)}, ${state}.`)
  if (state === 'expired' || state === 'failed') {
    await send('note', staffNote(proposal, state, detail))
    await send('reopen', '')
  }
  await client.query('insert into jobs (conversation_id) values ($1)', [proposal.conversation_id])
}

export type StaffDecision = 'done' | 'not_waiting'

// The double click on "approve" ends here: only the first one finds the proposal waiting.
export async function approve(db: Db, id: string, staff: { id: string; email: string }, now: Date): Promise<StaffDecision> {
  return transaction(db, async (client) => {
    const proposal = await getProposal(client, id)
    if (!proposal || proposal.requested_at.getTime() <= now.getTime() - EXPIRY_MS) return 'not_waiting'
    if (!(await move(client, id, 'proposed', 'approved', staff.email))) return 'not_waiting'
    await client.query('update proposals set decided_by = $2, decided_at = $3 where id = $1', [id, staff.id, now])
    await client.query("insert into jobs (kind, conversation_id, proposal_id) values ('refund', $1, $2)", [proposal.conversation_id, id])
    return 'done'
  })
}

export async function reject(db: Db, id: string, staff: { id: string; email: string }, reason: string, now: Date): Promise<StaffDecision> {
  return transaction(db, async (client) => {
    if (!(await move(client, id, 'proposed', 'rejected', staff.email, reason))) return 'not_waiting'
    await client.query('update proposals set decided_by = $2, decided_at = $3, decision_note = $4 where id = $1', [id, staff.id, now, reason])
    await announce(client, (await getProposal(client, id))!, 'rejected')
    return 'done'
  })
}

export async function expireOld(db: Db, now: Date): Promise<number> {
  const { rows } = await db.query("select id from proposals where state = 'proposed' and requested_at <= $1", [new Date(now.getTime() - EXPIRY_MS)])
  for (const { id } of rows) {
    await transaction(db, async (client) => {
      if (await move(client, id, 'proposed', 'expired', 'service', 'Not decided within 48 hours')) {
        await announce(client, (await getProposal(client, id))!, 'expired')
      }
    })
  }
  return rows.length
}
