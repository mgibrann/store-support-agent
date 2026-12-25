# Architecture

The read-only part (stage 1) and refunds (stage 2) are built. The evaluation and later stages are not. The design depends on how Medusa and Chatwoot behave. Those points are listed with their sources in [Upstream facts](UPSTREAM.md) (cited here as M1, C1, and so on) and were tested in stage 0 of the [roadmap](ROADMAP.md).

## Overview

```mermaid
flowchart LR
    Customer --> Shop["Shop page with chat widget"]
    Shop --> CW["Chatwoot"]
    CW -- signed webhook --> Hook["Webhook handler"]
    Hook --> Jobs[("Jobs")]
    Jobs --> Loop["Agent loop"]
    Loop <--> Model["Model API"]
    Loop --> Tools["Tools"]
    Tools --> Policy["Policy checks"]
    Policy -- reads --> Medusa["Medusa Admin API"]
    Tools --> Actions[("Proposals and audit log")]
    Staff --> Approve["Approval page"]
    Approve --> Actions
    Actions --> Exec["Executor"]
    Exec -- recheck, then refund --> Medusa
    Loop -- reply and private note --> CW
    Exec -- confirmed result --> CW
```

The agent is a separate service. Medusa and Chatwoot are used as they are, through their APIs.

The core takes a conversation message and returns a reply and any proposals. Chatwoot is an adapter around it, so the evaluation can call the core directly.

The shop page is a small page in this project. It signs in a made-up customer and shows the Chatwoot widget. Its server computes the identity hash, because that key must not reach the browser.

## Flow of a refund

1. A signed-in customer writes in the chat. Chatwoot sends a webhook.
2. The handler verifies the signature, stores the message and a job in one transaction, and answers. It does not call the model.
3. A worker takes the job, loads the conversation, and starts the agent loop.
4. The agent looks up the customer's orders and asks a question if more than one fits.
5. The agent calls `propose_refund`. Code checks the [policy](POLICY.md), computes the amount, and either makes a proposal or returns the reason it is not allowed. The proposal is stored together with the reply. If the reply is discarded, so is the proposal.
6. The customer is told the request is waiting for review. Staff get a private note with a link to the proposal.
7. Staff approve or reject on the approval page.
8. The executor reads the order again, rechecks the policy, calls Medusa with the proposal ID as the idempotency key, and confirms the refund from the order.
9. The customer gets a message with the confirmed result.

## Receiving messages

Chatwoot waits only 5 seconds for an answer and does not retry after a timeout (C2). A model call can take longer, so receiving and answering are separate.

The handler accepts a delivery only if all of these hold:

| Check | Otherwise |
|---|---|
| Signature matches the raw body (C1) | 401 |
| Timestamp is less than 5 minutes old | 401 |
| Event is `message_created`, type is `incoming`, and it is not private (C5) | 200, ignored |
| Conversation status is `pending` (C6) | 200, ignored |
| Message ID has not been seen | 200, ignored |

If the message cannot be stored, the handler answers 500, which Chatwoot retries.

**Returning customers.** A verified customer who comes back continues an unresolved conversation (C11). If staff hold it, the agent stays silent until they resolve it. When a resolved conversation is reopened, the agent starts a new model history, so old turns are not carried along. Earlier proposals are still read from the database and the store.

**One run at a time per conversation.** Customers often send several short messages. The worker locks the conversation, and a run covers every message received so far. Just before sending, the worker checks that the conversation is still `pending` and that no newer message has arrived. If staff took over, the reply is dropped. If there is a newer message, the reply is discarded and the run starts again with all of them, at most twice. A verified identity that differs from the previous message also starts a new history.

**The first reply** of a history starts with a fixed line, added by code, that says it comes from an automated assistant and offers a person (R13).

**Jobs live in PostgreSQL**, claimed with `SELECT ... FOR UPDATE SKIP LOCKED`. No separate queue is needed at this size.

**Sending.** The reply and the handover are saved together with the history, and then sent one step at a time. If a step fails, the retry sends only what is left and does not call the model again. A reply or handover that is still unsent when a new history starts is discarded. A refund's result is kept when the conversation is resolved, but is never sent to a different customer: staff get a note instead. What stays unsent because Chatwoot was down is tried again every minute. If the worker crashes after a step but before recording it, that one step is repeated, so the customer can get a reply twice. This is accepted for replies. Refunds have stronger protection, described in the [data model](DATA_MODEL.md).

## Who the customer is

The service treats a customer as verified only when `conversation.meta.hmac_verified` is `true` **and** the contact has an identifier. The identifier is the Medusa customer ID.

- Identity validation is set to mandatory on the inbox. Without that setting, a visitor can claim an identifier with no proof (C8).
- Email address, name, and anything the customer writes are never used to find orders.
- The check is made on every message, not once per conversation.
- An unverified visitor can ask general questions, ask about the policy, or ask for a person. Order tools return `not_verified`.

## Tools

| Tool | Input | Does | Changes data |
|---|---|---|---|
| `list_my_orders` | None | The 20 newest orders of the verified customer, and how many older ones there are | No |
| `get_order` | Order number | Items, delivery, payments, earlier refunds, and refund requests with their state | No |
| `get_policy` | None | The store policy text | No |
| `get_faq` | None | The [store FAQ](FAQ.md) text | No |
| `propose_refund` | Order number, line, quantity, reason, customer's words | Makes a refund proposal for staff. A case for a person is handed over by code, whatever the model replies. | A proposal only |
| `handoff` | Summary | Opens the conversation for staff | Conversation status |

- No tool takes a customer ID. The service sets it from the verified session, so the model cannot ask for someone else's data.
- No tool takes an amount. Code computes it (P5).
- No tool executes a refund.
- `get_faq` returns the whole file. It is short, so there is no search or vector database (D15 in [Decisions](DECISIONS.md)).
- An order that belongs to someone else gives the same answer as one that does not exist.
- Results contain only the fields the agent needs. Addresses, email addresses, and internal IDs are left out.

## Proposals and execution

A proposal moves through `proposed`, `approved`, `executing`, and `executed`, or ends as `rejected`, `expired`, or `failed`. The full state diagram, the constraints, and the recovery from timeouts are in the [data model](DATA_MODEL.md).

- Approving adds a job, and a worker executes it. Refunds of one order run one at a time.
- Only the executor calls Medusa's [refund endpoint](https://docs.medusajs.com/api/admin/payments/refund-payment).
- The recheck uses the time of the request, so a slow approval does not make a valid request too late (P4).
- The state becomes `executing` before the request is sent. If a call times out, or Medusa answers that it is busy, it becomes `unknown`. The executor reads the order before any retry.
- After a request without an answer, a refund is not called `failed` for 150 seconds, because Medusa may still be working on it (M11).
- Every 15 seconds, a timer expires old proposals and alerts staff, once, about refunds that are unconfirmed for 30 minutes.
- Medusa records every refund as made by the service's API key. The person who approved is recorded in this project's audit log, and the refund's note holds the proposal ID.

**Messages about the result are fixed templates**, filled in from the confirmed state. The model does not write them, so it cannot announce a refund that did not happen (R10). They are added to the model's history when they are sent, so that later replies know about them. The prompt says that they come from the system: without that, the model took them for its own mistake and apologised, in 6 of 10 tries, and in 0 of 10 with it (`claude-haiku-5-5`, 2026-12-23). They are sent even if staff have taken over the conversation.

## Agent loop

The loop is written by hand:

1. Build the context: system rules, conversation, and tool definitions.
2. Call the model.
3. While it asks for tools: validate the input, run the tool, add the result.
4. Stop on a reply or at the step or time limit. At a limit, hand off. After the `handoff` tool, the model writes a last reply, and the service then opens the conversation.

Tool errors go back to the model as messages. If the model asks for several tools at once, all results go back in one message.

History is only appended, never edited. Responses are stored and sent back exactly as received. This is also an API requirement: with tools, DeepSeek rejects a request that leaves out the `reasoning_content` of earlier turns.

Starting limits, to be adjusted after the first measurements:

| Limit | Value |
|---|---|
| Model calls per run | 10 |
| Customer messages per conversation, since it was last resolved | 30 |
| Customer messages per minute | 10 |
| Time per run | 90 seconds |
| Model spending per day, all conversations | Set before the demo is public; not built yet |

When the model API is down or a limit is reached, the customer gets a fixed message and the conversation goes to staff (R12).

## Model

All models are reached through [SumoPod](https://docs.sumopod.com/guides/ai/use-ai-in-app), an OpenAI-compatible gateway (D17 in [Decisions](DECISIONS.md)). There is one [adapter](../src/agent/gateway.ts): Chat Completions through the official TypeScript SDK (`openai`), with base URL `https://ai.sumopod.com/v1`. Changing the model means changing `MODEL_ID`.

| Role | Model ID | Input / cached input / output per million tokens |
|---|---|---|
| Default | `claude-haiku-5-5` | $0.10 / $0.01 / $0.50 |
| Comparison | `gpt-6-luna` | $0.10 / $0.01 / $0.50 |
| Comparison | `deepseek-v4.1-flash-1017` | $0.15 / $0.003 / $0.60, listed as 50% off |

Prices and model names were read from the SumoPod model list on 2026-12-22. Check them again before a run.

`gpt-6-luna` supports tool calling in Chat Completions only with [`reasoning_effort: "none"`](https://developers.openai.com/api/docs/models/gpt-6-luna), so the adapter sends that value for it, whatever `MODEL_EFFORT` says. `MODEL_EFFORT` is otherwise sent as `reasoning_effort`, and left out when empty. Using its reasoning would need a second adapter for the Responses API.

`claude-haiku-5-5` [thinks by default](https://platform.claude.com/docs/en/models/haiku-5-5/overview), at medium effort, and thinking is billed as output. Anthropic charges five times as much for a request with a prompt [over 100,000 tokens](https://platform.claude.com/docs/en/about-claude/pricing). Anthropic's own [OpenAI-compatible endpoint](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk) ignores `strict` and `reasoning_effort` and has no prompt caching. Whether SumoPod uses that endpoint is not known, so `MODEL_EFFORT` may have no effect on this model.

Checked against SumoPod on 2026-12-22 for each of the three models: tool calls over two steps, and a reported cached token count ([results](ROADMAP.md#stage-0-checks)). Not checked: whether `reasoning_effort` has an effect, and whether strict schemas are enforced.

API points that shape the code:

- The adapter turns the provider's stop signal into one of: reply, tool calls, cut off, filtered, or failed. Only "tool calls" runs tools. The other problems retry the last request once, and otherwise hand over.
- Tool arguments are not always valid JSON. Validate them against the schema before running a tool, also with strict mode on.
- Strict tools need `additionalProperties: false` and every property listed in `required`. A gateway or model may ignore strict mode, so the schema check in code is the one that counts.
- A conversation keeps one model, because stored responses can hold fields that only that model accepts.
- A model name can start pointing to a newer version. Record the model that the response reports.
- Keep the tool list and system rules the same between calls, so that the provider's prompt cache is used. Check the cached token count in the trace.
- Only made-up data is sent to the gateway.

## Security

| Threat | Control |
|---|---|
| Forged or replayed webhook | Chatwoot's [HMAC signature](https://www.chatwoot.com/docs/user-guide/applications), the timestamp, and the message ID are checked |
| Pretending to be another customer | Chatwoot [identity validation](https://www.chatwoot.com/docs/product/channels/live-chat/sdk/identity-validation) is mandatory, and the verified flag is checked on every message |
| Guessing order numbers | Someone else's order and a missing order give the same answer |
| Instructions in a message or an order field | Treated as data; the rules that matter are enforced in code |
| Leaking credentials | The Medusa secret key stays in the service and never enters model context |
| Over-broad store access | The secret key has admin access, so the tool layer is the permission boundary |
| Instructions aimed at staff in the customer's words | The approval page shows them as quoted plain text, next to facts read from the store |
| Unauthorised approval | The approval page requires a staff login. Approving is a POST that must come from the page itself and carry the session's token, so neither opening a link nor another site can approve. |
| Runaway cost | Limits on steps, tokens, and message rate per conversation |

Medusa's role-based access, SSO, and audit logs are [Enterprise features](https://github.com/medusajs/medusa/blob/develop/ENTERPRISE-LICENSE.md). This project does not use them and keeps its own audit log.

## Approval page

One list of waiting proposals and one page per proposal, served by the same process on its own port. The page shows the order line, the computed amount, the delivery date, the result of each policy check against the store at that moment, the customer's own messages, a link to the conversation, the audit log, and the model and tool calls behind the request. Staff approve, or reject with a reason. The approve button is missing when a check fails or the store cannot be read.

Staff accounts are in this service's own table, with passwords hashed by scrypt, and are added with `pnpm staff:add <email>`. A session is a signed cookie that lasts 8 hours. Signing out removes it from the browser, but a copy made before that keeps working until it expires. That is accepted while the page listens on this computer only. Five wrong passwords block an address for a minute.

It is server-rendered with Hono's `html` templates, which escape every value put into them, and has no design work in version 1. The list is the staff's work queue; the private note in Chatwoot is only a pointer.

## Tracing

Every run, model call, tool call, and change of a proposal is stored in PostgreSQL ([tables](DATA_MODEL.md#tables)). The page of a proposal shows its trace, from the customer's message to the refund. Secrets are never stored in a trace.

## Stack

- TypeScript on Node.js 22.23.4 or later (LTS), for the service, shop page, approval page, and evaluation.
- PostgreSQL for proposals, conversations, jobs, and traces, in a database separate from Medusa's.
- Chatwoot `v4.21.0-ce`, run locally with Docker Compose.
- Medusa `2.25.1`, run with Node, with its database in Docker.

Chosen at the start of stage 1:

- TypeScript is run directly by Node, with no build step. `tsc` only checks types.
- Node's own test runner, so no test framework.
- `zod` for tool input, webhook payloads, and settings.

Added after stage 2:

- [Hono](https://hono.dev) `5` with `@hono/node-server` for the webhook and the approval page (D20). The demo shop still uses Node's own HTTP server.
- [Prisma ORM](https://www.prisma.io/docs/orm) `8` for the service's own database (D22). Claiming a job, the locks, and two statements that do several things at once are still SQL, sent through Prisma.

## Configuration

| Variable | Used for |
|---|---|
| `DATABASE_URL` | The service's own database |
| `MEDUSA_URL`, `MEDUSA_SECRET_KEY` | Admin API |
| `CHATWOOT_URL`, `CHATWOOT_ACCOUNT_ID`, `CHATWOOT_BOT_TOKEN` | Sending replies, notes, and handovers |
| `CHATWOOT_BOT_SECRET` | Checking webhook signatures |
| `CHATWOOT_WIDGET_TOKEN`, `CHATWOOT_IDENTITY_KEY` | Shop page: showing the widget and signing the customer's identity |
| `LLM_BASE_URL`, `MODEL_ID`, `MODEL_EFFORT` | Which gateway and model |
| `SUMOPOD_API_KEY` | Model access |
| `PORT`, `SHOP_PORT`, `APPROVAL_PORT` | Where the webhook (4567), the shop page (8000), and the approval page (4600) listen |
| `APPROVAL_URL` | The approval page's address as staff open it, with `http://` or `https://`. Used in notes to staff, and forms must come from it |
| `SESSION_SECRET` | Signs the staff session, at least 32 characters |

The service and the shop page check the ones they need at startup and stop if one is missing. `pnpm setup-env` writes them to a local `.env` file that is not committed.

## Changing the database

The tables are described in [`contract.prisma`](../src/prisma/contract.prisma). The service applies the migrations in [`migrations/`](../migrations/) when it starts.

A database from before Prisma is taken over at the next start if it has the tables of stage 2. One with only the tables of stage 1 is refused and keeps its data: start the service once at commit `dc52e32`, the last one before Prisma, and then this version.

To change the tables:

1. Change `src/prisma/contract.prisma`, and run `pnpm contract`.
2. Run `pnpm db:plan --name <what-changes>`, and read the SQL that it prints.
3. Run `pnpm prisma migration ref set db <name of the new folder in migrations/app>`, so that the next plan starts from there.
4. Commit all generated files.

Prisma does not know triggers. The one that makes `proposal_events` append only was added by hand to the first migration. The Prisma command line sends usage data to Prisma unless `DO_NOT_TRACK=1` is set.

## Testing

| Level | Covers | Calls a model |
|---|---|---|
| Unit | Each row of the policy decision table, amounts, signature check | No |
| Integration | Duplicate webhook, staff takeover, newer message, change of identity, double approval, timeout before and after the refund, restart during a refund, expiry, the approval page | No, uses a scripted model and a made-up store |
| End to end | A visitor using the real widget, Chatwoot, and Medusa; for refunds also staff approving, and lost requests | Uses the model when a key is set, otherwise a stand-in |
| Contract | Each fact in [Upstream facts](UPSTREAM.md) that safety depends on, against the running applications | No |
| Evaluation | Behaviour of the whole agent, see the [evaluation plan](EVALUATION.md) | Yes |

The integration tests use the PostgreSQL of the local Medusa. `TEST_DATABASE_URL` points them at another server. They read the database without Prisma, so that Prisma does not check its own work.

Timeouts are produced by a small [proxy](../scripts/stage2/fault-proxy.ts) in front of Medusa that can lose a request before it is delivered, or the answer afterwards.

## Layout

```
src/
  chatwoot/  medusa/     the two applications
  agent/  tools/         model loop, and what the model can do
  policy/  actions/      refund rules, proposals, executor, fixed messages
  approval/              pages for staff
  jobs/                  worker and timer
  prisma/                database schema, and what Prisma generates from it
migrations/  changes to the database, applied at startup
shop/        demo shop page with the chat widget
scripts/     setup, seed data, and checks against the running applications
test/        unit and integration tests
eval/        stage 3: scenarios, runner, reports
infra/       local Chatwoot and Medusa, with pinned versions
docs/
```
