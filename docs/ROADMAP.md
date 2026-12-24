# Roadmap

A stage is done when its exit check passes.

| Stage | Work | Exit check |
|---|---|---|
| 0. Feasibility | Run Medusa and Chatwoot locally. Do a refund and receive a webhook by hand. | The checks below are done and these documents are corrected |
| 1. Read only | Webhook handler, jobs, agent core, FAQ, order lookup, handoff, shop page | A verified customer asks for an order's status in the chat and gets the right answer. An unverified visitor gets general answers but no order data. |
| 2. Refunds | Database migrations, policy checks, proposals, approval page, executor, audit log, integration tests | One refund goes from chat to store after approval, a second attempt is blocked, and a timeout does not pay twice |
| 3. Evaluation | Seed data, scenarios, runner, setups A to D | One command produces the comparison table |
| 4. Hardening | Fix the failure causes found in stage 3 | New held-out results reported next to the earlier ones |
| 5. Ship | Public demo with fake data and a spending limit, short video, write-up | A stranger can try a refund request |
| 6. Retrieval | Help center, chunking, embeddings, search | A table compares retrieval methods with sending everything |
| 7. Memory | Long conversations, memory across conversations | Memory is compared with no memory, and a planted memory changes no action |
| 8. More actions | Cancellation, address change | Both work with approval, with their own scenarios |
| 9. Multi-agent | Router, specialists, reviewer | A table compares them with one agent |
| 10. Fine-tuning | Train a small local model to classify requests | A table compares it with three other methods |

Stages 6 to 10 are described in [Learning tracks](LEARNING.md). Each is useful on its own, and the project can stop after any of them. A second store adapter (Shopify) is not scheduled.

The project is worth showing after stage 2 and answers its main question after stage 3.

## Stage 0 checks

Reading the source code answered several questions, listed in [Upstream facts](UPSTREAM.md). **None of these has been tried on a running system yet.** A check is ticked only after it has been.

### Can stop or change the project

Do these first.

- [x] An order can be paid with the test payment provider, captured, delivered, and refunded through the Admin API. *(2026-12-22, Medusa 2.25.1.)*
- [x] Repeating a refund with the same idempotency key does not refund again, for a partial and for a full refund. *(2026-12-22. The repeated full refund was answered with HTTP 400, as M6 expected.)*
- [x] The order response shows a refund's key and status. *(2026-12-22.)*
- [x] An agent bot receives message webhooks with a valid signature. *(2026-12-22, Chatwoot 4.21.0.)*
- [x] The webhook shows whether the contact passed identity validation, and an identifier without a valid hash is refused when validation is mandatory. *(2026-12-22.)*

### Can change the design

- [x] Chatwoot's timeout and retry behaviour matches C2 and C3. *(2026-12-22: a slow answer and a 503 were tried once, a 500 three times, and each ended with the conversation opened for staff.)*
- [x] Medusa and Chatwoot run together on the development machine. *(2026-12-22: about 2.3 GB of memory, most of it Medusa's dev server and Chatwoot's two processes.)*
- [x] An agent bot can post a private note and hand a conversation to staff. *(2026-12-22.)*
- [ ] Staff can see a pending conversation and its private note without extra steps.
- [ ] A line's price after discount and tax can be read from the order, and matches rule P5. *(2026-12-23: right for an order with a 10% promotion. Not tested with tax.)*
- [x] A past delivery date can be written with SQL, and Medusa shows it. *(2026-12-22, `fulfillment.delivered_at`.)*
- [x] The database can be reset to a snapshot while Medusa keeps running. *(2026-12-22: 0.5 s with `DROP DATABASE ... WITH (FORCE)` and `CREATE DATABASE ... TEMPLATE`, with a small data set. Medusa logs connection errors and reconnects.)*
- [ ] Medusa's [preview MCP plugin](https://www.npmjs.com/package/@medusajs/commerce-mcp-plugin) installs on the pinned version and works for setup A. If not, write a generic request tool.
- [ ] A SumoPod API key is available, with a spending limit.
- [x] Each of the three models can call a tool through SumoPod, over several steps, and the cached token count is reported. Invalid arguments, output tokens, and time are written down. If `claude-haiku-5-5` fails, `gpt-6-luna` is the default (D17). *(2026-12-22, `pnpm check:models`, one run each: results below.)*

| Model | Calls, tool steps | Invalid arguments | Output tokens | Time per call | Cached input |
|---|---|---|---|---|---|
| `claude-haiku-5-5` | 3, 2 | None | 122 | 1.2 to 6.5 s | Reported, 1,220 and 1,338 |
| `gpt-6-luna` | 3, 2 | None | 52 | 1.2 to 4.0 s | Reported as 0 |
| `deepseek-v4.1-flash-1017` | 3, 2 | None | 107 | 1.2 to 1.4 s | Reported, 768 and 896 |

The result of each check is written down with the date and the version, here or in [Upstream facts](UPSTREAM.md).

The starter's data uses euros and European countries. The store's own [seed data](../scripts/shared/shop-data.ts), matching the [FAQ](FAQ.md), adds a US dollar region, products, two made-up customers, and four orders.

## Stage 1 status

**The exit check passed with the default model, `claude-haiku-5-5`.** It is one run of one scripted visit, so it shows that the path works, not how often the model is right. That is measured in stage 3.

- [x] The exit check through the real widget, Chatwoot, and Medusa, with a stand-in model: `pnpm e2e`, 7 checks. *(2026-12-22.)*
- [x] A customer's order list and order details contain no other customer's order, against the seeded store: `pnpm check:orders`. *(2026-12-22.)*
- [x] The shop page signs a customer in, the widget shows the reply, and after signing out the chat history is gone. *(2026-12-22, checked by hand in a browser, with the stand-in model.)*
- [x] `pnpm e2e` passes with the default model: 7 checks, and the full replies match the seed data. Over its 5 replies, a reply took 2.6 s on average and 3.0 s at most, and 14,453 of 15,899 input tokens were cached. *(2026-12-22.)*

In that run, the reply about a shipped order also called it "pending", which is Medusa's word for any open order. The model is now told only whether an order is canceled, and a second run passed with no such wording.

## Stage 2 status

**The exit check passed with the default model, `claude-haiku-5-5`** (`pnpm e2e:refunds`, 24 checks, 2026-12-23, twice). Three new customers ask for a refund in the real widget at the same time, and staff approve on the real page with a double click. Like stage 1, it shows that the path works, not how often the model is right.

| Case | Requests sent | Refunds in Medusa | Second attempt |
|---|---|---|---|
| Nothing goes wrong | 1 | 1 | Blocked |
| The request is lost before Medusa gets it | 2, same key | 1 | Blocked |
| Medusa makes the refund, but its answer never arrives | 1 | 1 | Blocked |

- [x] The amount follows P5 for an order with a 10% promotion: 10.80 USD for one of three mugs at 12.00 USD. *(2026-12-23.)*
- [x] Each row of the policy's decision table, double approval, a restart during a refund, expiry, and the approval page are covered by `pnpm test`. For 11 safeguards, removing the safeguard made at least one test fail. *(2026-12-23.)*
- [x] The approval page works in a browser: signing in and out, approving, rejecting, on a phone-sized screen, light and dark. *(2026-12-23, with made-up data.)*
- [x] The stage 1 check still passes. *(2026-12-23.)*
- [ ] Amounts with tax.
- [ ] A refund that Medusa leaves `pending`, and the alert after 30 minutes, against the running store. *(Tested with a made-up store only.)*

Seen in these runs, for stage 3 to measure: after a refund of one unit, the model sometimes offers to look at another unit of the same line. That request would be refused (P7).

## Risks

| Risk | Response |
|---|---|
| Chatwoot and Medusa are heavy to run, for reviewers and for the demo | The evaluation needs only Medusa. A video covers the rest if hosting is too expensive. |
| The strongest model makes few mistakes, so setups A to D look alike | Report it as the finding. The cheaper comparison models may show a larger difference. |
| The evaluation costs more than expected | Measure five scenarios first, and use a spending limit |
| An upgrade changes behaviour that safety depends on | Pinned versions, and contract tests before upgrading |
| Later stages spread the work thin and nothing gets finished | Stage 6 does not start before stage 5 is done. One stage at a time. |
| Strangers misuse the demo | Limits per conversation and per day, bot protection, no real data, and automatic deletion |
