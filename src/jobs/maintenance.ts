// Things that happen because time passes, and not because someone does something.
import { stuckNote } from '../actions/messages.ts'
import { expireOld, type Proposal } from '../actions/proposals.ts'
import { transaction, type Db } from '../db.ts'

export const MAINTENANCE_INTERVAL_MS = 15_000
const ALERT_AFTER_MS = 30 * 60 * 1000

export async function runMaintenance({ db, now }: { db: Db; now: () => Date }): Promise<void> {
  await expireOld(db, now())
  await alertAboutStuckRefunds(db, now())
  await retryUnsent(db)
}

async function alertAboutStuckRefunds(db: Db, now: Date) {
  await transaction(db, async (client) => {
    const { rows } = await client.query<Proposal>(
      `update proposals set staff_alerted_at = $1
       where state in ('approved', 'executing', 'unknown') and staff_alerted_at is null and decided_at <= $2 returning *`,
      [now, new Date(now.getTime() - ALERT_AFTER_MS)],
    )
    for (const proposal of rows) {
      await client.query("insert into outbox (conversation_id, kind, content) values ($1, 'note', $2), ($1, 'reopen', '')", [proposal.conversation_id, stuckNote(proposal)])
      await client.query('insert into jobs (conversation_id) values ($1)', [proposal.conversation_id])
    }
  })
}

// Messages stay unsent when the helpdesk is down for longer than a job's attempts. The job that
// failed is used again, so that a long outage does not fill the table.
async function retryUnsent(db: Db) {
  await db.query(
    `with waiting as (
       select distinct conversation_id from outbox o
       where done_at is null and created_at < now() - interval '1 minute'
         and not exists (select 1 from jobs j where j.conversation_id = o.conversation_id and j.kind = 'answer' and j.state in ('queued', 'running'))
     ), again as (
       update jobs set state = 'queued', attempts = 0, run_after = now()
       where id in (select max(id) from jobs where kind = 'answer' and state = 'failed' and conversation_id in (select conversation_id from waiting) group by conversation_id)
       returning conversation_id
     )
     insert into jobs (conversation_id) select conversation_id from waiting where conversation_id not in (select conversation_id from again)`,
  )
}
