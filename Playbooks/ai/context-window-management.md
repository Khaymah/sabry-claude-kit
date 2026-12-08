# Context window management

- **Situation:** "the chat gets slow and expensive after 50 messages", "prompt is too long" errors, long agent runs that fill the context, huge tool results, "summarise the old messages", how much history to send, compaction, "the bot forgot what I said at the start".
- **Skip when:** every request is one short call with no history. Long-term memory across conversations: `ai/conversation-memory.md`; caching the stable prefix: `ai/prompt-caching.md`; budgets in money terms: `ai/cost-limits.md`.
- **Decision:** every request is assembled by one `BuildContext` function from budgeted blocks (system and tools, memory, retrieved sources, running summary, recent turns, the new message) whose sizes are measured in tokens and capped per feature well below the model's limit; older turns are folded into a stored running summary at a segment boundary by a background job, whole turns only, tool calls never split from their results, and nothing is ever silently truncated. Budgets, names and thresholds are defaults when the project has none; the project's existing context builder wins when it measures tokens; tenant scoping and no silent truncation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any multi-turn feature: input cap per feature, last-N whole turns, measured tokens, reject oversized input |
| Standard | Long chats or agent runs: running summary per segment, per-block budgets, bounded tool results, cache-friendly layout |
| Advanced | Very long agent runs: provider compaction or context editing (beta), retrieval over old turns, eval cases for "remembers the start" |

## Rules

### Minimum — always, never cut

- Each feature has an input budget in tokens (default 30,000 for chat, set per route in `ai/model-selection-routing.md`), far below the model's window: the window is a ceiling, not a target, and every token is paid each turn.
- Measure, never estimate from characters: use the previous response's `usage.input_tokens` plus a measured count of what was added, and the token-count endpoint (`messages.countTokens`) when close to the budget. Arabic text costs more tokens than English (`ai/arabic-text.md`).
- History is cut at whole turns only. A `tool_use` block and its `tool_result` are kept or dropped together; the kept history starts with a user turn. Assistant turns are appended as the full `content` (`ai/agent-loops.md`).
- A single user message over the feature cap → `400 VALIDATION_FAILED` with the limit in `Details` before any model call; a document over the cap goes to retrieval (`ai/rag.md`) or a summarisation job (`ai/summarisation.md`), never a silent cut.
- Tool results are bounded at the source (`ai/tool-design.md`); the builder still caps any single block (default 8,000 tokens) and marks it truncated in the text the model sees.
- Everything loaded comes from the same conversation and tenant; the builder filters by `TenantId` and `ConversationId` on every query (`backend/data/multi-tenancy.md`).

### Standard — adds

- Per-block budgets: system and tools fixed; memory ≤ 1,000; retrieved sources ≤ 6,000; summary ≤ 1,500; recent turns take the rest; the new message is reserved first.
- Running summary per conversation segment: when the history passes 70% of its budget, a job summarises the turns before the last 10 into `ConversationSegments(TenantId, ConversationId, Seq, ThroughSeq, Summary, Entities, Tokens)` and later requests send summary + messages after `ThroughSeq`.
- The summary keeps an `Entities` list copied verbatim from the turns (order numbers, amounts, names, dates, decisions); a check confirms each appears in the source turns (`ai/hallucination-guards.md`).
- Summarise in steps, not every turn: the summary changes once per segment so the prefix stays cacheable; layout order is fixed (`ai/prompt-caching.md`).
- On current Claude models a thinking block is bound to the exact prefix that produced it: dropping, summarising or editing an earlier turn while replaying later thinking blocks is rejected with `400` on enforced accounts. Within a segment the history is append-only; when the builder drops turns or starts a new segment, it strips `thinking` and `redacted_thinking` blocks from the kept turns, and it never cuts inside a tool round (check the provider's preserved-thinking docs).
- Agent runs: old tool results that the model has already used are replaced by their one-line summary in the next segment, not resent in full.

### Advanced — adds

- Provider-side options for long agent runs: compaction (server summarises older context) and context editing (clears old tool results), both beta (at the time of writing `compact-2026-01-12` and `context-management-2025-06-27`; check the docs). Neither counts as a history edit for thinking blocks. With compaction, append the full response `content` every turn so its compaction block is kept.
- Old turns are embedded per conversation and retrieved by similarity when the user refers back ("the address I gave you earlier"), with the tenant and conversation filter in the query.
- Eval cases: a fact stated in turn 2 is still used correctly in turn 60 (`ai/evals.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Conversation reaches 400 turns | Request sends system, memory, segment summary and the last 10 turns; input stays under the feature budget; latency and cost flat per turn |
| User pastes 200,000 tokens of text into chat | Rejected before the model call with `400 VALIDATION_FAILED` (`too_big`, the token limit); the UI offers upload-and-search instead |
| A tool returns 1 MB of JSON | Tool caps at its limit; builder caps the block at 8,000 tokens with a "truncated, refine the query" note |
| The cut point falls between a `tool_use` and its `tool_result` | Cut moves back to the previous whole turn; the request stays valid |
| Old turns are dropped or summarised while kept turns carry `thinking` blocks | The builder strips `thinking`/`redacted_thinking` from the kept turns; no `400` for a changed prefix; inside one untouched segment they are replayed as is |
| Summary job and a new user message at the same time | Summary inserted with `Seq` = the last segment's `Seq` + 1, so a stale job hits the unique key and stops; the message is not lost because its `Seq` is after `ThroughSeq` |
| Twice / parallel: two summary jobs for the same segment | Unique `("TenantId", "ConversationId", "Seq")`; the second insert is a no-op |
| Summary drops the order number the customer gave | Entity check fails; the job retries once with the missing entity listed; still failing → keep the raw turns and alert |
| User deletes a message that is inside a summary | The segment is marked stale and re-summarised from the remaining turns before the next request |
| `ConversationId` of another tenant sent to the chat route | Loaded with the tenant filter → `404`; nothing assembled |
| Data at 100×: 10,000 active conversations, one turn each per minute | History sizes come from stored `Messages.Tokens`; only the new message is counted (one `countTokens` call, which has its own rate limit: check the docs); summaries run as jobs with a per-tenant cap; index `("TenantId", "ConversationId", "CreatedAt")` on messages, last 10 by a bounded query |
| Model answer stops with `stop_reason` `max_tokens` | Output cap problem, not input; flagged as truncated (`ai/llm-calls.md`); history unchanged |

## Example — Standard, Bun + Hono + Drizzle

```ts
import Anthropic from "@anthropic-ai/sdk"

export async function BuildContext(Ctx: TAiCtx, ConversationId: string, NewMessage: string, Budget = 30_000) {
  const NewTokens = await CountTokens(Ctx.Route.Model, NewMessage)
  if (NewTokens > Budget / 3) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Message", Code: "too_big", Params: { MaxTokens: Math.floor(Budget / 3) } }])
  const Segment = await db.query.ConversationSegments.findFirst({
    where: and(eq(ConversationSegments.TenantId, Ctx.TenantId), eq(ConversationSegments.ConversationId, ConversationId)),
    orderBy: desc(ConversationSegments.Seq),
  })
  const Recent = await db.select({ Seq: Messages.Seq, Role: Messages.Role, Content: Messages.Content, Tokens: Messages.Tokens, SegmentSeq: Messages.SegmentSeq })
    .from(Messages)
    .where(and(eq(Messages.TenantId, Ctx.TenantId), eq(Messages.ConversationId, ConversationId), Segment ? gt(Messages.Seq, Segment.ThroughSeq) : undefined))
    .orderBy(desc(Messages.Seq))
    .limit(40)
  let Left = Budget - NewTokens - (Segment?.Tokens ?? 0) - Ctx.FixedPrefixTokens
  const Kept: typeof Recent = []
  for (const Turn of WholeTurns(Recent)) {
    const Size = Turn.reduce((Sum, M) => Sum + M.Tokens, 0)
    if (Size > Left) break
    Left -= Size
    Kept.unshift(...Turn)
  }
  if (Kept.length < Recent.length) await EnqueueSummary(Ctx.TenantId, ConversationId)
  const Current = Segment?.Seq ?? 0
  const Replay = Kept.length === Recent.length && Kept.every((M) => M.SegmentSeq === Current)
  const History: Anthropic.MessageParam[] = StartWithUser(Kept.map((M) => ({ role: M.Role, content: Replay ? M.Content : StripThinking(M.Content) })))
  const Summary: Anthropic.MessageParam[] = Segment ? [{ role: "user", content: `<conversation_summary>${Segment.Summary}</conversation_summary>` }] : []
  return [...Summary, ...History, { role: "user", content: NewMessage }] satisfies Anthropic.MessageParam[]
}
```

`WholeTurns` yields turns newest first, each turn's messages in chronological order, so a `tool_use` turn and its `tool_result` turn stay together; `StartWithUser` drops a leading assistant turn; consecutive user messages are merged by the API, so the summary block can sit first. `Messages.SegmentSeq` is the segment that was current when the message was stored, so thinking blocks are replayed only for an untouched, append-only segment; `StripThinking` removes `thinking` and `redacted_thinking` blocks. `Messages.Tokens` is filled from usage when each message is stored, so no count call is needed per turn. `CountTokens` wraps `messages.countTokens` in the adapter. `EnqueueSummary` uses a singleton job key per conversation and the unique `Seq` index is the real guard.

Other stacks: the same budgeted builder; frameworks with "memory buffers" are fine only when they count real tokens and keep tool pairs whole.

## Verify

- [ ] `[M]` A 200,000-token message is rejected before any provider call.
- [ ] `[M]` No request ever contains a `tool_use` without its `tool_result` (property test over random cut points).
- [ ] `[S]` At turn 100 the input tokens are within 10% of turn 20.
- [ ] `[S]` The summary's `Entities` all appear in the source turns.
- [ ] `[A]` The "fact from turn 2" eval case passes at turn 60.

## Pitfalls

- **Counting characters / 4** → Arabic overflows the budget → measured tokens.
- **Dropping the oldest message one by one** → orphaned `tool_result` → 400 from the API → whole turns.
- **Re-summarising every turn** → cache never hits and the summary drifts → once per segment.
- **Silently truncating a pasted document** → answers about text the model never saw → reject or retrieve.
- **Sending the whole transcript because the window is 1M** → cost grows with every turn → per-feature budget.

## Related

`ai/llm-calls.md` · `ai/prompt-caching.md` · `ai/cost-limits.md` · `ai/conversation-memory.md` · `ai/agent-loops.md` · `ai/summarisation.md` · `ai/rag.md` · `ai/chatbots.md`
