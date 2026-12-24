# Store Support Agent

A customer support agent added to an existing online store. It answers questions about the store and about orders, prepares changes to orders, and carries out the risky ones only after a staff member approves.

> **Status: stage 2, refunds, done.** The agent answers store questions, looks up a verified customer's orders, and asks staff for refunds. After approval, code makes the refund and tells the customer. This passes an end-to-end check with the default model, including a refund request and an answer that get lost on the way ([details](docs/ROADMAP.md#stage-2-status)). How often the agent is right has not been measured.

## The idea

Most businesses already have a store and a helpdesk. This project does not replace either one. It adds an agent between two open-source applications:

- **[Medusa](https://github.com/medusajs/medusa)**: the store, which holds products, orders, and payments.
- **[Chatwoot](https://github.com/chatwoot/chatwoot)**: the helpdesk, where customers write and staff reply.

```mermaid
flowchart LR
    Customer --> Chatwoot
    Chatwoot <--> Agent["Support agent"]
    Agent <--> Medusa
    Agent --> Staff["Staff approval"]
    Staff --> Agent
```

## What it will handle

| Request | Changes data | Needs approval | Version |
|---|---|---|---|
| Store questions, from an [FAQ](docs/FAQ.md) | No | No | 1 |
| Where is my order? | No | No | 1 |
| Hand me to a person | Conversation only | No | 1 |
| Refund a damaged or wrong item | Money | Yes | 1 |
| Cancel an order | Order | Yes | 2 |
| Change the shipping address before dispatch | Order | Yes | 2 |

## The question behind it

How much does each safeguard reduce wrong or forbidden actions, and what does it cost in completed tasks, time, and money? Four setups are compared on the same scenarios: open API access, narrow tools, narrow tools with rules enforced in code, and the same with human approval. Results are judged from the store's database, not from what the agent says it did.

## What this project is meant to show

| Skill | Where it appears |
|---|---|
| Working inside an existing system | Integration through webhooks and APIs, without forking either application |
| Software engineering | Signed webhooks, duplicate delivery, safe retries of refunds, state machine for actions, audit log, tests |
| Agent design | Hand-written loop, narrow tools, handoff to a person |
| Safety | Identity checks, rules enforced in code, approval, injection tests |
| Evaluation | Scenario suite with database assertions and an ablation of safeguards |
| Later stages | Retrieval, memory, several agents, and fine-tuning, each compared with a simpler baseline |

## Documents

| Document | Answers |
|---|---|
| [Product requirements](docs/PRD.md) | What is built, for whom, and when it is good enough |
| [Store policy](docs/POLICY.md) | Which refunds are allowed |
| [Store FAQ](docs/FAQ.md) | What the agent can say about the store |
| [Architecture](docs/ARCHITECTURE.md) | How the parts work together |
| [Data model](docs/DATA_MODEL.md) | What is stored, and how double refunds are prevented |
| [Upstream facts](docs/UPSTREAM.md) | How Medusa and Chatwoot behave, with sources |
| [Evaluation plan](docs/EVALUATION.md) | How the safeguards are compared |
| [Roadmap](docs/ROADMAP.md) | Order of work, and what to check first |
| [Learning tracks](docs/LEARNING.md) | Retrieval, memory, several agents, and fine-tuning |
| [Decisions](docs/DECISIONS.md) | Why it is done this way, and what is still open |
| [Running locally](infra/README.md) | How to start Medusa, Chatwoot, and the agent, and run the checks |

## Results

Not measured yet. This section will hold the comparison table once stage 3 of the [roadmap](docs/ROADMAP.md) is done.

## Disclaimer

This is a learning and portfolio project. It uses made-up customers, orders, and payments only.

## License

[MIT](LICENSE). The Medusa backend in `infra/medusa/app` keeps [its own notice](infra/medusa/app/LICENSE).
