# Upstream facts

How Medusa and Chatwoot behave where this design depends on it.

These points come from the source code of the two versions below, read on 2026-12-22. Stage 0 of the [roadmap](ROADMAP.md) confirms them against running systems.

**Confirmed on Medusa 2.25.1, running locally, 2026-12-22** ([script](../scripts/stage0/medusa.mjs)): M1 for a partial and a full refund; in M2, the refusal of a different amount; M4; M6, where repeating a full refund was answered with HTTP 400 "more than the captured amount"; in M7, the key and status on the order; M9, with a [proxy](../scripts/stage2/fault-proxy.ts) for the timeouts (2026-12-23); M8, where a date written with SQL showed in the API; and in M12, the HTTP 409 for a refund still in progress, set to `pending` with SQL (2026-12-24). 

**Confirmed on Chatwoot v4.21.0-ce, running locally, 2026-12-22** ([scripts](../scripts/stage0/)): C1 to C9 and C11. In C9, replying, private notes, and changing status were tried, and assigning and labelling were not. In C10, webhooks arrived with the setting on; blocking without it was not tried.

The other points are **read, not run**.

| Application | Version to pin | Notes |
|---|---|---|
| Medusa | `2.25.1` | Needs Node.js 22.22 or later, and the starter template 22.23.4. Refund keys (M1) exist in `2.22.0` and not in `2.21.0`, so do not go below `2.22.0`. |
| Chatwoot | `v4.21.0-ce` | The `-ce` image. The `enterprise/` directory in the repository has a separate licence that restricts production use. |

## Medusa

| ID | Fact | Effect on the design |
|---|---|---|
| M1 | A refund request accepts an [`idempotency_key`](https://github.com/medusajs/medusa/blob/v2.25.1/packages/medusa/src/api/admin/payments/validators.ts#L59-L66). Repeating a request with the same key does not refund again. Without a key, every request is a new refund. | The proposal ID is the key. A retry cannot pay twice. |
| M2 | The same key with a different amount is an error. A key whose first attempt is unfinished is refused as ["still in progress"](https://github.com/medusajs/medusa/blob/v2.25.1/packages/modules/payment/src/services/payment-module.ts#L1011-L1064) for [15 minutes](https://github.com/medusajs/medusa/blob/v2.25.1/packages/modules/payment/src/services/payment-module.ts#L95). | The `unknown` state waits and retries. |
| M3 | A refund belongs to a payment and has an amount, a reason, and a note. It has no link to an order line. | This service records which item was refunded. Refunds made elsewhere go to a person. |
| M4 | Medusa refuses a refund above the captured amount. | The ceiling (P6) is protected twice. Setup A also has this protection. |
| M5 | Medusa refuses a refund when the order is [cancelled or has an open order change](https://github.com/medusajs/medusa/blob/v2.25.1/packages/core/core-flows/src/payment/workflows/refund-payment.ts#L143-L148). | These cases go to a person before a proposal is made. |
| M6 | The amount check [runs before](https://github.com/medusajs/medusa/blob/v2.25.1/packages/core/core-flows/src/payment/workflows/refund-payment.ts#L182-L187) the [check for a repeated key](https://github.com/medusajs/medusa/blob/v2.25.1/packages/core/core-flows/src/payment/workflows/refund-payment.ts#L228-L245). Repeating a full refund that already succeeded can therefore be refused. | A refused retry is not proof of failure. Read the order before deciding. |
| M7 | The [default payment fields](https://github.com/medusajs/medusa/blob/v2.25.1/packages/medusa/src/api/admin/payments/query-config.ts#L8-L23) leave out a refund's status and key. The [default order fields](https://github.com/medusajs/medusa/blob/v2.25.1/packages/medusa/src/api/admin/orders/query-config.ts#L61-L64) include the whole refund. | Confirm a refund from the order, by key and status. |
| M8 | Marking a fulfilment as delivered [takes no date](https://github.com/medusajs/medusa/blob/v2.25.1/packages/medusa/src/api/admin/orders/validators.ts#L138-L140). | Seed data sets past delivery dates with SQL. |
| M9 | The built-in `system` payment provider accepts every refund and does nothing. | Good for normal runs. Timeouts have to be simulated in front of Medusa. |
| M10 | Role-based access, SSO, and audit logs need a [commercial licence](https://github.com/medusajs/medusa/blob/v2.25.1/ENTERPRISE-LICENSE.md). | Not used. A secret key has full admin access, so the tool layer is the permission boundary. |
| M11 | A refund has the status `pending`, `succeeded`, or `failed`, and a failed one disappears from the order. While a refund is being made, the order has a pending change, and Medusa holds a lock on the order for up to 120 seconds. Read in the installed package on 2026-12-23. | An open change seen right after a timeout can be this service's own refund, so `failed` has to wait. |
| M12 | Medusa answers [HTTP 409](https://github.com/medusajs/medusa/blob/v2.25.1/packages/core/framework/src/http/middlewares/error-handler.ts) for a conflict and says that the request may be repeated. A refund whose key is still in progress is such a conflict (M2), and so is an order lock that is not free in time when Redis holds the locks. With the in-memory locks used here, that is HTTP 500. The lock cases were read in the installed package, not run. | These answers are not a refusal. The refund stays `unknown` and is tried again with the same key. |

## Chatwoot

| ID | Fact | Effect on the design |
|---|---|---|
| C1 | Agent bot webhooks are [signed](https://github.com/chatwoot/chatwoot/blob/v4.21.0/lib/webhooks/trigger.rb#L54-L63) in the same way as account webhooks: `X-Chatwoot-Signature` is an HMAC-SHA256 of `{timestamp}.{raw body}` using the bot's secret. | Check the signature on the raw body, before parsing. |
| C2 | Chatwoot waits [5 seconds](https://github.com/chatwoot/chatwoot/blob/v4.21.0/lib/webhooks/trigger.rb#L118-L123) by default. Only answers [429 and 500](https://github.com/chatwoot/chatwoot/blob/v4.21.0/lib/webhooks/trigger.rb#L3) are retried, up to [3 attempts](https://github.com/chatwoot/chatwoot/blob/v4.21.0/app/jobs/agent_bots/webhook_job.rb#L3). A timeout is not retried. | Store the message, answer at once, and run the agent afterwards. Answer 500 if storing fails. |
| C3 | When delivery fails, a pending conversation is [opened for staff](https://github.com/chatwoot/chatwoot/blob/v4.21.0/lib/webhooks/trigger.rb#L77-L84). | A safe default if this service is down. |
| C4 | `X-Chatwoot-Delivery` stays the same across retries. | Useful for tracing. The message ID is the stricter duplicate check. |
| C5 | The bot also receives [outgoing messages](https://github.com/chatwoot/chatwoot/blob/v4.21.0/app/models/concerns/message_filter_helpers.rb#L8-L10), including its own, and staff messages. | Handle only `message_created` with type `incoming`, or the bot answers itself. |
| C6 | The inbox bot [keeps receiving events](https://github.com/chatwoot/chatwoot/blob/v4.21.0/app/listeners/agent_bot_listener.rb#L65-L70) after a conversation is handed over. | Reply only while the status is `pending`. |
| C7 | The payload includes [`conversation.meta.hmac_verified`](https://github.com/chatwoot/chatwoot/blob/v4.21.0/app/presenters/conversations/event_data_presenter.rb#L59-L67). | This is the identity check. |
| C8 | Unless identity validation is mandatory for the inbox, a visitor can [set an identifier without proof](https://github.com/chatwoot/chatwoot/blob/v4.21.0/app/controllers/api/v1/widget/contacts_controller.rb#L67-L74). | An identifier alone proves nothing. Turn the mandatory setting on **and** check C7. Never identify a customer by email. |
| C9 | A bot token can [create messages, change status, assign, and label](https://github.com/chatwoot/chatwoot/blob/v4.21.0/app/controllers/concerns/access_token_auth_helper.rb#L2-L7). Setting `open` on a pending conversation is a handover. | Private notes and handover need no extra access. |
| C10 | Webhooks to private network addresses are blocked unless `SAFE_FETCH_ALLOW_PRIVATE_NETWORK=true`. | Needed for local development only. |
| C11 | A verified customer who comes back continues their unresolved conversation. After staff resolve it, the next message reopens it as `pending`. Seen on a running system. | While staff hold a conversation, the agent stays silent, also in a new visit. |

## Other tools

- **Medusa MCP plugin.** [`@medusajs/commerce-mcp-plugin`](https://www.npmjs.com/package/@medusajs/commerce-mcp-plugin) is at `0.0.2-preview.7`. It has three tools: `find_commerce_api`, `call_admin_api`, and `call_store_api`. That is the open access setup A needs, but it is a preview.
- **Storefront.** Medusa's [starter](https://github.com/medusajs/dtc-starter) includes one, and the older separate repository is archived. This project uses its own small shop page instead ([D12](DECISIONS.md)). The backend in `infra/medusa/app` comes from this starter.

## When upgrading

Read the sources again for M1, M2, M6, M11, M12, C1, C2, C7, and C8, and run `pnpm e2e` and `pnpm e2e:refunds`. The design is unsafe if one of them changes without notice.
