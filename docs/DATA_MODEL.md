# Data model

The service has its own PostgreSQL database, separate from Medusa's. Medusa stays the source of truth for orders and payments. This database stores what the agent did and why.

This is the intended design. Column lists show what matters, not every column.

## Tables

| Table | Purpose | Key columns |
|---|---|---|
| `webhook_events` | Accepted deliveries, used to drop duplicates | `message_id` (unique), `delivery_id`, `received_at` |
| `jobs` | Work to do after the webhook is answered: run the agent, execute a refund, send a reply | `kind`, `conversation_id`, `run_after`, `attempts`, `state` |
| `conversations` | Link between a Chatwoot conversation and a customer | `chatwoot_conversation_id` (unique), `medusa_customer_id`, `verified` |
| `messages` | The model history, append only. A reopened conversation starts a new one. | `conversation_id`, `session`, `seq`, `role`, `content` (JSON, stored exactly as received) |
| `runs` | One agent loop for one or more new customer messages | `conversation_id`, `model`, `settings`, `code_version`, `stop_cause` |
| `model_calls` | Each request to the model | `run_id`, `served_by`, `stop_reason`, token counts, cost, duration |
| `tool_calls` | Each tool use | `run_id`, `name`, `input`, `result`, `is_error`, duration |
| `proposals` | Refunds waiting, decided, or done | See below |
| `proposal_events` | Audit log, append only | `proposal_id`, `from_state`, `to_state`, `actor`, `detail`, `at` |
| `staff` | People who may approve | `email`, `password_hash` |

## Proposals

| Column | Notes |
|---|---|
| `id` | Also sent to Medusa as the refund's `idempotency_key` |
| `run_id` | Leads back to the conversation and the tool call that created it |
| `order_id`, `order_line_id`, `payment_id` | Medusa IDs |
| `quantity`, `amount`, `currency` | Amount is computed by code under rule P5 |
| `reason`, `customer_claim` | Reason is `damaged` or `wrong_item`; the claim is the customer's own words |
| `requested_at` | Used for the time limit, also when rechecking |
| `state` | See the diagram |
| `decided_by`, `decided_at`, `decision_note` | Set on approval or rejection |
| `medusa_refund_id` | Set once the refund is confirmed |

## States

```mermaid
stateDiagram-v2
    [*] --> proposed
    proposed --> approved: staff approve
    proposed --> rejected: staff reject
    proposed --> expired: 48 hours
    approved --> executing: executor starts
    executing --> executed: refund confirmed
    executing --> failed: Medusa refuses, or recheck fails
    executing --> unknown: timeout or crash
    unknown --> executed: refund found
    unknown --> failed: refused, and no refund found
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
| No refund with this key | It failed, or never arrived | Send the same request again with the same key |

A refusal of the retry is not proof of failure. Medusa checks the amount before it looks at the key, so repeating a full refund that already succeeded can be refused as "more than the captured amount". After a refusal the executor reads the order once more, and moves to `failed` only if the refund is still absent.

A `pending` refund blocks its key for up to 15 minutes. After 30 minutes in `unknown`, staff are alerted. A job found in `executing` after a restart is treated as `unknown`.

These rules come from the Medusa source (M1, M2, M6, and M7 in [Upstream facts](UPSTREAM.md)) and are tested in stage 0.

## Retention

All data is made up, so nothing is deleted automatically during development. The public demo deletes conversations after 7 days.
