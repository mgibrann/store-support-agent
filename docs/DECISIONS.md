# Decisions

Each entry says what was chosen, why, and what would change it. D1 to D8 are the original decisions. D9 to D14 were added after reading the Medusa and Chatwoot source, and are built. D15 adds the FAQ, D16 the later stages, D17 the model provider, D18 the licence, D19 the staff login, D20 the web framework, D21 four details of the refund policy, and D22 the ORM.

## D1. Add to an existing system instead of building a new app

**Why:** this is the situation most teams are in, and it is what the project is meant to show.
**Cost:** setup is heavier, and behaviour depends on two applications this project does not control.

## D2. Medusa for the store

**Why:** TypeScript, self-hosted, a refund API, and a database that can be reset for evaluation.
**Alternatives:** Shopify is better known but harder to reset. Vendure already ships an [MCP server with a refund tool](https://vendure.io/blog/vendure-core-v3-8-release), which leaves less to design. Saleor is Python.
**Revisit if:** stage 0 shows refunds cannot be tested locally.

## D3. Chatwoot for the helpdesk

**Why:** open source, with a webhook and agent bot interface, so staff handoff does not have to be built.
**Cost:** a second service to run. The evaluation avoids it by calling the agent core directly.
**Alternatives:** [Libredesk](https://support.libredesk.io/en/articles/webhooks) is the closest, with signed webhooks and identity verification, but its webhook and live chat pages describe no agent bot. Rocket.Chat is built mainly for team chat. Zammad, FreeScout, and osTicket centre on tickets and email.
**Revisit if:** stage 0 shows Chatwoot's agent bot cannot verify webhooks or identify the customer. The source code says it can do both (C1 and C7 in [Upstream facts](UPSTREAM.md)).

## D4. The agent proposes, code executes

**Why:** the model's output is not trusted with money. The policy, the one-refund rule, and approval hold even if the model is wrong or manipulated.
**Cost:** slower for the customer, and staff have work to do.
**Revisit:** after measuring, consider automatic approval for small refunds.

## D5. Write the agent loop by hand

**Why:** the approval step, logging, and evaluation need full control, and building the loop is part of what the project shows.
**Alternative:** an agent framework, or a provider's hosted agent service. Not chosen for the reasons above.
**Cost:** more code.

## D6. Own approval page instead of buttons inside Chatwoot

**Why:** a small page with a staff login is under this project's control. Chatwoot gets a private note linking to it.
**Revisit if:** Chatwoot offers a simple way to approve inside the conversation.

## D7. TypeScript for everything, including evaluation

**Why:** one toolchain, and the evaluation shares types and the database with the service.
**Exception:** the training script in [stage 10](LEARNING.md#stage-10-fine-tuning) is Python, where the fine-tuning tools are.

## D8. Refunds first

**Why:** it moves money, needs identity, policy, and approval, and covers the parts that later actions reuse.

## D9. Answer the webhook first, run the agent afterwards

**Why:** Chatwoot waits 5 seconds and does not retry after a timeout. A slow model call would lose the message.
**How:** the message and a job are stored in PostgreSQL, and a worker does the rest.
**Alternative:** a queue such as Redis with BullMQ. It adds a service without a benefit at this size.
**Cost:** a worker, locking per conversation, and recovery after a crash.

## D10. The verified flag and the Medusa customer ID identify the customer

**Why:** in Chatwoot an identifier can be set without proof unless validation is mandatory, and visitors can type any email address.
**Cost:** guests who ordered without an account cannot be helped by the agent. They are handed to staff.
**Revisit if:** guest orders matter. A code sent to the order's email address would be the next step.

## D11. Use the proposal ID as the refund's idempotency key

**Why:** a retry after a timeout cannot pay twice, even if this service has lost track.
**Cost:** needs Medusa 2.22 or later. A refused retry has to be checked against the order.

## D12. A small shop page of our own

**Why:** something has to sign in a customer and compute the identity hash on a server. A full storefront, such as the one in Medusa's [starter](https://github.com/medusajs/dtc-starter), adds nothing to the question.
**Cost:** the demo does not look like a real shop.

## D13. Code computes amounts and writes result messages

**Why:** these are the two places where a wrong word or number costs money or trust, and neither needs a model.
**Cost:** result messages sound less natural.

## D14. One proposal per order line

**Why:** the rule "refunded at most once" becomes a database constraint, and staff decide on one thing at a time.
**Cost:** two damaged products need two approvals.

## D15. An FAQ in version 1, as one file

**Why:** a support chat that cannot say what shipping costs feels incomplete, and answering is read-only, so it adds little risk.
**How:** `get_faq` returns [one short file](FAQ.md) in full.
**Alternatives:** search over a vector database, or Chatwoot's help center. Neither is needed for a file this size.
**Cost:** the file and the store's seed data have to be kept in step.
**Revisit if:** the content grows too large to send whole. Stage 6 tests where that point is.

## D16. Retrieval, memory, several agents, and fine-tuning come after the core

**Why:** this project is also for learning, and these are worth learning. After stage 3 there is a way to measure whether each one helps.
**How:** stages 6 to 10, each against a simpler baseline ([Learning tracks](LEARNING.md)).
**Cost:** a longer project, and some of these parts may turn out not to help this application. That is reported, not hidden.
**Alternative:** separate practice projects. They would lack the real system and the evaluation.

## D17. All models through SumoPod

**Why:** the project owner's choice. One key and one API format, and a model is changed by its name.
**How:** one Chat Completions adapter ([Architecture](ARCHITECTURE.md#model)). `claude-haiku-5-5` is the default, if it passes the tool call check in stage 0. `gpt-6-luna` and `deepseek-v4.1-flash-1017` are the comparisons.
**Why this default:** it costs the same per token as `gpt-6-luna`, which can call tools through this API only without reasoning. In that mode `gpt-6-luna` scores 9 on the [Artificial Analysis index](https://artificialanalysis.ai/models/releases/comparisons/claude-haiku-5-5-vs-gpt-6-luna), against 22 for `claude-haiku-5-5` at medium effort (read on 2026-12-22). That is a general benchmark, not a result from this project.
**Cost:** `claude-haiku-5-5` is probably slower and uses more output tokens, because it thinks. Behaviour depends on how the gateway translates requests.
**Revisit if:** a model cannot call tools reliably through the gateway, or `claude-haiku-5-5` is too slow. `gpt-6-luna` is then the default.

## D18. MIT licence

**Why:** short and widely used, and the same licence as the Medusa starter code in this repository.
**Note:** the code in `infra/medusa/app` keeps its own [licence file](../infra/medusa/app/LICENSE), with Medusa's copyright.

## D19. Staff sign in with an account of this service

**Why:** the audit log needs to know who approved, and approving should not need admin access to the store.
**How:** a `staff` table with hashed passwords, and a signed session cookie ([Architecture](ARCHITECTURE.md#approval-page)).
**Alternative:** Medusa's admin login. It would save a table, but tie approval to full store access.
**Cost:** one more password for staff. There is no page to change or reset it: `pnpm staff:add` sets a new one.

## D20. Hono for HTTP

**Why:** the approval page had its own code for routes, signed cookies, body limits, security headers, and escaping. Hono has all of these, maintained and tested by others. It is small, and works with TypeScript run directly by Node.
**Kept:** the token in every form. Hono's `csrf()` checks only headers that the browser sends, and approving moves money.
**Changed by it:** a form without any sign of where it came from is refused, a webhook over 1 MB gets HTTP 413 instead of a closed connection, and staff who were signed in have to sign in once more.
**Alternatives:** Node's own HTTP server, used until stage 2, and Fastify, which brings more than two small servers need.

## D21. Shipping is not refunded, requests expire, a rejection is final, and one refund per order line

**What:** a refund leaves out shipping (P5), a request that staff have not decided within 48 hours expires and goes to a person (P10), and after a rejection the agent does not propose the same order line again (P9). A refund may cover only some units of an order line, and the other units of that line then go through staff (P7).
**Why:** these were gaps in the [store policy](POLICY.md), filled in while building stage 2. The project owner confirmed the first three on 2026-12-24 and P7 on 2026-12-25.
**Revisit:** if the evaluation shows customers stuck because of one of them.

## D22. Prisma 8 for the database

**Why:** queries and their results are checked against the tables by TypeScript, and migrations are planned from a description of the tables. With plain SQL, a wrong column name showed only when the query ran.
**How:** fields have the names of their columns, so one name is used in code, SQL, and the database. A database from before Prisma that has the tables of stage 2 is taken over at the next start, with its data ([older ones](ARCHITECTURE.md#changing-the-database)).
**Kept:** SQL for what Prisma cannot express in one statement, such as claiming a job. A change of a proposal's state is still one `UPDATE` with the expected state in its condition, because that is what stops a double refund.
**Cost:** Prisma 8 was released on 2026-12-22, two days before this choice, and works differently from version 7. The lockfile grew from 43 packages to 398, most of them only for its command line.
**Alternatives:** `pg` with plain SQL, used until then, and Prisma 7, which is better known but already the previous version.

## Open

| Question | Proposed answer | Needed by |
|---|---|---|
| Default model and budget | `claude-haiku-5-5`, under $10 for one full evaluation ([estimate](EVALUATION.md#size-and-cost-of-a-full-run)) | Stage 1 |
| Hosting for the demo | None yet | Stage 5 |
| Whether to support Indonesian in the chat | English only in version 1. It would need its own scenarios. | After stage 3 |
