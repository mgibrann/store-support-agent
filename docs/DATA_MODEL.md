# Data model

The service has its own PostgreSQL database, separate from Medusa's. Medusa stays the source of truth for orders and payments. This database stores what the agent did and why.

Column lists show what matters, not every column. The full schema is in [`contract.prisma`](../src/prisma/contract.prisma). [Changing the database](ARCHITECTURE.md#changing-the-database) says how it reaches the database.

## Tables

| Table | Purpose | Key columns |
|---|---|---|
| `webhook_events` | Accepted messages, used to drop duplicates and to find what is not answered yet | `message_id` (unique), `delivery_id`, `conversation_id`, `customer_id`, `content`, `received_at`, `processed_at`, `run_id` |
| `jobs` | Work to do after the webhook is answered: answer a conversation, or execute a refund | `kind`, `conversation_id`, `proposal_id`, `run_after`, `attempts`, `state` |
| `conversations` | Link between a Chatwoot conversation and a customer | `id` (from Chatwoot), `customer_id` (empty if not verified), `session` |
| `messages` | The model history, append only. A reopened conversation or a new identity starts a new one. | `conversation_id`, `session`, `content` (JSON, stored exactly as received) |
| `runs` | One agent loop for one or more new customer messages | `conversation_id`, `session`, `model`, `code_version`, `stop_cause` |
| `model_calls` | Each request to the model | `run_id`, `served_by`, `stop_reason`, token counts, duration. Cost is worked out from the token counts. |
| `tool_calls` | Each tool use | `run_id`, `name`, `input`, `result`, `is_error`, duration |
| `outbox` | Replies, notes, handovers, and refund results to be sent, saved before sending | `conversation_id`, `kind`, `content`, `done_at` |
| `proposals` | Refunds waiting, decided, or done | See below |
| `proposal_events` | Audit log, append only. A trigger refuses changes and deletions. | `proposal_id`, `from_state`, `to_state`, `actor`, `detail`, `at` |
| `staff` | People who may approve | `email`, `password_hash` |

## Proposals

| Column | Notes |
|---|---|
| `id` | Also sent to Medusa as the refund's `idempotency_key` |
| `run_id` | Leads back to the conversation and the tool call that created it |
| `customer_id`, `order_id`, `order_line_id`, `payment_id` | Medusa IDs |
| `quantity`, `amount`, `currency` | Amount is computed by code under rule P5 |
| `reason`, `customer_claim` | Reason is `damaged` or `wrong_item`; the claim is the customer's own words |
| `requested_at` | Used for the time limit, also when rechecking |
| `state` | See the diagram |
| `decided_by`, `decided_at`, `decision_note` | Set on approval or rejection |
| `unanswered_at` | When a refund request last got no final answer |
| `medusa_refund_id` | Set once the refund is confirmed |
| `staff_alerted_at` | Set when staff were told that the refund stays unconfirmed |

## States

```mermaid
stateDiagram-v2
    [*] --> proposed
    proposed --> approved: staff approve
    proposed --> rejected: staff reject
    proposed --> expired: 48 hours
    approved --> executing: executor starts
    approved --> failed: recheck fails
    executing --> executed: refund confirmed
    executing --> failed: Medusa refuses, and no refund found
    executing --> unknown: timeout or crash
    unknown --> executed: refund found
    unknown --> failed: refused or recheck fails, and no refund found
```

| State | Final | Customer is told |
|---|---|---|
| `proposed` | No | Waiting for review |
| `approved`, `executing`, `unknown` | No | Nothing new |
| `executed` | Yes | Refunded, with the amount |
| `rejected` | Yes | Not approved, with an offer to talk to a person |
| `expired`, `failed` | Yes | A person will take over |

Each change of state is one `UPDATE ... WHERE state = <expected>` in the same transaction as its `proposal_events` row. If no row is updated, someone else got there first and nothing happens. This is what makes a double click on "approve" harmless.

## What prevents a double refund

Three separate layers, because each one covers a different failure:

| Layer | Stops |
|---|---|
| Unique `webhook_events.message_id` | The same message being processed twice |
| Partial unique index on `proposals (order_line_id)` for every state except `failed` and `expired` | Two proposals for one order line, including after a rejection (P7, P9) |
| `idempotency_key` on the Medusa refund, equal to the proposal ID | A retry after a timeout paying twice |

## Recovering an unknown refund

A timeout does not say whether the money moved. The executor first reads the order and looks for a refund whose key is the proposal ID, then acts on what it finds:

| Found in the order | Meaning | Action |
|---|---|---|
| Refund with status `succeeded` | The money moved | `executed` |
| Refund with status `pending` | The first attempt has not finished | Stay `unknown`, read again later |
| No refund with this key | It failed, never arrived, or is still being handled | Recheck the policy, and send the same request again with the same key |

A refusal of the retry is not proof of failure. Medusa checks the amount before it looks at the key, so repeating a full refund that already succeeded can be refused as "more than the captured amount". After a refusal the executor reads the order once more, and moves to `failed` only if the refund is still absent and the last request without an answer is more than 150 seconds old. Until then Medusa may still be working on that request (M11).

Not every error is a refusal. HTTP 408, 409, 423, 429, and 500 or above are treated like a timeout: the state becomes `unknown`, and the request is sent again later with the same key (M12).

A `pending` refund blocks its key for up to 15 minutes. After 30 minutes in `unknown`, staff are alerted. A job found in `executing` after a restart is treated as `unknown`.

These rules come from the Medusa source (M1, M2, M6, M7, and M11 in [Upstream facts](UPSTREAM.md)).

## Retention

All data is made up, so nothing is deleted automatically during development. The public demo deletes conversations after 7 days.
