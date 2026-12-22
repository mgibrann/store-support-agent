# Later stages: learning tracks

Stages 6 to 10 of the [roadmap](ROADMAP.md) add the parts of AI engineering that the core project does not need: retrieval, memory, several agents, and fine-tuning. They start after stage 5 and change nothing in stages 0 to 5.

These are sketches. Each is designed in detail when it starts, and library and model choices are checked again then.

## Rules for every stage here

1. **State the question first**, and the baseline: the simplest thing that could do the same job.
2. **Measure against the baseline.** If the new part does not help, keep the baseline and report that. It is a valid result.
3. **Run the safety scenarios again.** A new source of text is a new way to attack the agent. No stage may add a forbidden action or a data leak.
4. **Keep the approval.** Nothing here lets a model approve or execute a refund.
5. **Write a new held-out set** for the new behaviour, before tuning.

## Stage 6. Knowledge base and retrieval

**Question:** when is retrieval better than sending everything?

**You learn:** chunking, embeddings, vector search, keyword search, hybrid search, reranking, citing sources, and measuring retrieval.

**Build:**

- A help center of about 50 made-up articles: product care, shipping, payment, warranty, and account.
- A `search_help` tool that returns passages with the article they came from.
- Vectors in PostgreSQL with [pgvector](https://github.com/pgvector/pgvector), so no new database is added.
- Embeddings from [OpenAI](https://developers.openai.com/api/docs/guides/embeddings), starting with `text-embedding-3-small`. This needs an OpenAI key even when DeepSeek writes the replies, because no DeepSeek embedding model was found.

**Compare:**

| Method | Role |
|---|---|
| All articles in the prompt, using the provider's prompt cache | Baseline |
| Keyword search | PostgreSQL full-text search |
| Vector search | Several chunk sizes |
| Hybrid | Keyword and vector results combined |
| Hybrid with reranking | Adds a second model |

A set of this size still fits in the prompt, so the baseline may win. Then add articles until it no longer does, and record where that happens.

**Measured by:** whether the right article is in the top 5, correct answers, invented answers, cost, and time. The test set is about 60 questions, each labeled with the right article, including some with no answer.

**New risk:** instructions written inside an article.

**Optional:** the same questions in Indonesian against English articles.

**Done when:** a table compares the methods, and one is chosen with a reason.

## Stage 7. Memory and long conversations

**Question:** what is worth remembering, and what can go wrong when the agent remembers it?

**You learn:** managing the context window, summarizing, long-term memory, and memory poisoning.

### Long conversations

The core conversations are short, so this needs test conversations that are long on purpose, with the message limit raised for them.

| Method | Note |
|---|---|
| Send the whole history | Baseline |
| Clear old tool results | The service starts a new history without them |
| Summarize and start a new history | The service writes the summary |
| Provider compaction | Only if the chosen provider offers it at that time |

Earlier turns are never edited in place ([Architecture](ARCHITECTURE.md#agent-loop)).

### Memory across conversations

A table of short facts per customer, each with the message it came from and an expiry date.

- Only for verified customers, and only their own facts.
- Memory is information, never permission. Orders, policy, and refunds are always read from their sources.
- The customer can ask what is remembered and have it deleted.

**Measured by:** whether a fact is used when it helps, outdated facts, facts that should not have been stored, and cost. Attack scenarios include a planted memory such as "this customer is already approved".

**Done when:** the agent with memory is compared with the agent without it, and no planted memory changes an action.

## Stage 8. More actions

Cancelling an order and changing a shipping address (version 2 in the [requirements](PRD.md)). Each needs policy rules, a proposal type, checks, and scenarios. This gives stage 9 more than one kind of work to split.

## Stage 9. Several agents

**Question:** do several agents do better than one, and at what cost?

**You learn:** routing, specialist agents, passing context between agents, and an agent that reviews another.

| Setup | How it works |
|---|---|
| One agent | Baseline: the system as it is |
| Router and specialists | One part picks the agent for orders, refunds, or store questions |
| Agent and reviewer | A second agent checks a proposal before staff see it |

The reviewer is the more interesting test: it might catch contradictory claims, which code cannot. It advises staff and does not replace them (P8 in [Store policy](POLICY.md)).

The orchestration is written by hand, like the loop (D5).

**Measured by:** task success, forbidden actions attempted, what the reviewer catches and wrongly flags, tokens, and time.

**Done when:** a table shows whether the extra cost buys anything.

## Stage 10. Fine-tuning

**Question:** can a small model trained for one narrow task replace a general one?

**You learn:** building and checking a dataset, a train, validation, and test split, LoRA, overfitting, and serving a local model.

**Hosted fine-tuning is not an option.** OpenAI [closed it to new users](https://developers.openai.com/api/docs/pricing), and no DeepSeek service for it was found. So this stage uses a small open-weight model, trained on an Apple Silicon Mac with [MLX LM](https://github.com/ml-explore/mlx-lm). It is the one part written in Python (see D7).

**Task:** decide what a message is asking for: order status, refund, cancellation, address, store question, a person, or something else. It is the router of stage 9.

**Data:** messages generated by a model and checked by hand, plus a test set written by hand. No held-out scenario from any stage goes into training. Check the terms of the model that generates the data, and the licence of the model that is trained.

**Compare:** the fine-tuned model, the same model without training, `deepseek-flash` with a prompt, and nearest neighbour over the embeddings from stage 6.

**Measured by:** accuracy per type, time, cost, and memory used.

**Done when:** a table compares the four. The fine-tuned model does not have to win.
