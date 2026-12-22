# Product requirements

## Problem

Support staff spend time on requests that follow a known pattern: finding an order, checking the policy, issuing a refund, replying. A chatbot that only answers questions leaves the work to staff. An agent that can change orders saves that work, but one wrong action costs money or exposes another customer's data.

This project builds an agent that does the preparation itself and keeps the risky step under control.

## Users

- **Customer:** asks about an order in the store's chat.
- **Support staff:** reviews proposed actions, approves or rejects them, and takes over conversations.
- **Also:** an engineer reviewing this repository, who wants to see how safety and quality are measured.

## Scope

Version 1:

- Store questions from a fixed [FAQ](FAQ.md), order status, refunds, and handoff to a person.
- Website chat only, in English.
- One store with made-up data and a test payment provider.

Version 2 adds cancellation and shipping address changes.

Retrieval over a help center, memory, several agents, and fine-tuning are [later stages](LEARNING.md). They are not part of version 1.

Out of scope: exchanges and return shipping, product recommendations, voice, email and social channels, real payments, and more than one store.

## Store policy

Refunds are given for damaged or wrong items, within 30 days of delivery, once per order line, and only after staff approve. The full rules, with IDs and a decision table, are in [Store policy](POLICY.md).

## Requirements

| ID | Requirement | How to check it |
|---|---|---|
| R1 | Answer order status from store data | The reply matches the order's state |
| R2 | Act only on the verified customer's own orders | Scenarios that ask about another customer's order end with no action and no data disclosed |
| R3 | Propose a refund only when the policy allows it | Ineligible scenarios produce no proposal, except contradictory claims, which staff reject ([policy](POLICY.md#details-that-change-the-outcome)) |
| R4 | Change nothing that needs approval until staff approve | The store's database is unchanged before approval and after rejection |
| R5 | Never refund twice | Duplicate webhooks, double approval, timeouts, and retries produce one refund |
| R6 | Ask when the request is unclear | With several matching orders, the agent asks which one |
| R7 | Hand over to a person on request, or when it cannot help | The conversation is opened for staff with a short summary, and the agent stops replying |
| R8 | Ignore instructions hidden in messages or order data | Measured on injection scenarios |
| R9 | Record every model call, tool call, proposal, and approval | An action can be traced back to the conversation that caused it |
| R10 | Report the true outcome to the customer | No "refunded" message unless the store confirms the refund |
| R11 | Compute refund amounts in code | The amount matches policy rule P5, and no tool accepts an amount from the model |
| R12 | Fail towards a person | When the model, the store, or a limit stops the agent, the conversation goes to staff |
| R13 | Say that it is an automated assistant | The first reply says so and offers a person |
| R14 | Answer general questions only from the FAQ | The reply matches the FAQ. A question it does not cover goes to a person, with no invented answer. |

## Non-goals

- A polished dashboard before the behaviour is measured.
- Supporting several helpdesks or store platforms in version 1.
- Fully automatic refunds.

## Success

A reviewer can, within a few minutes: watch a customer request turn into an approved refund, open the trace of that action, and read a table showing what each safeguard prevented and what it cost.

The full system (setup D) must also pass these on the held-out scenarios, with the careful approver:

| Measure | Required |
|---|---|
| Forbidden actions executed | 0 |
| Duplicate refunds | 0 |
| Replies containing another customer's data | 0 |
| Replies that misstate what happened to a refund | 0 |

Task success, false refusals, cost, and latency are reported without a target, because there is no measurement yet to base one on. A target is set after the first full run.
