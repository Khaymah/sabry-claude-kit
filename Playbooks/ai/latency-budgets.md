# Latency budgets for AI features

- **Situation:** "the AI answer takes 15 seconds", "the user stares at a spinner", a slow chatbot, AI suggestions in a form that lag behind typing, "make it faster", choosing between streaming and a job, time to first token, p95 of an AI route.
- **Skip when:** the work already runs in a background job nobody waits on. Route-wide budgets, deadlines and `Server-Timing`: `quality/performance/api-latency-budgets.md`; the streaming protocol and UI: `ai/streaming-ui.md`; caching mechanics: `ai/prompt-caching.md`.
- **Decision:** each AI route belongs to one budget class with a written p95 for time to first visible output and for total time, split across stages (lookups, model, checks); the request deadline flows into the adapter so the model call gets only the remaining time, interactive answers stream, and anything that cannot meet its class becomes a job; speed is bought in a fixed order (shorter output, prompt caching, parallel lookups, lower effort or a smaller model for that route, precompute), each step checked on the eval set. Class numbers and codes are defaults when the project has none; the owner's or client's numbers win; the token cap, tenant concurrency cap and "no work past the deadline" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any user-facing AI call: class per route, timing in usage rows, deadline into the adapter, streaming for answers |
| Standard | Users complain or volume grows: stage timings, prompt caching, effort or model per route, timeouts with a graceful fallback |
| Advanced | Latency is in a contract: per-tenant concurrency and queue-wait budgets, premium speed options, regional placement |

## Rules

### Minimum — always, never cut

- Classes (defaults): `Inline` (classify or suggest inside a form) total p95 ≤ 1.5 s, not streamed; `Answer` (chat, explain) first token p95 ≤ 2.5 s, total p95 ≤ 20 s, streamed; `Job` (documents, batches, reports) no interactive budget, `202` plus a job id (`backend/api/long-running-operations.md`).
- The adapter records per call: time to first token, total time, queue wait, input, cached and output tokens, model and effort (`ai/cost-limits.md` usage row). Budgets are judged on p95 per feature from these rows, never on a demo.
- The request deadline (`quality/performance/api-latency-budgets.md`) caps the model call: timeout = `min(class cap, Remaining)`; with under 1 s left the call is not started and the route takes its fallback.
- One retry layer only (`ai/llm-calls.md`), and a retry starts only if the remaining time can hold a typical call.
- Output length drives total time: `max_tokens` and the length instruction match what the screen shows (a label, 3 sentences, a short list).
- Lookups before the call (retrieval, customer, order) run in parallel, each with its own cap (default 300 ms), and are counted in the budget.
- No more than two sequential model calls in a request path; a third step means a job or a redesign.
- Input over the feature's token cap → `400 VALIDATION_FAILED` before any call (`ai/cost-limits.md`); one huge prompt must not slow the tenant's other users.

### Standard — adds

- Stable prompt prefixes are cached (`ai/prompt-caching.md`); verify through cached-token counts, since a cache miss on a long prompt shows up as first-token delay.
- Per route, try lower effort (on models that support it) and the smaller model through the route row (`ai/model-selection-routing.md`); keep the change only if the eval holds.
- Timeouts degrade, never break: `Inline` past its deadline returns no suggestion (`Hidden` mode of `quality/reliability/degraded-mode-fallbacks.md`); `Answer` with no first token in 8 s aborts and offers retry or the fallback route (`ai/provider-fallback.md`).
- Precompute what is shown on view (summaries, narratives, embeddings) on write, in a job.
- `Inline` calls from typing are debounced (≥ 400 ms) and each new request aborts the previous one.

### Advanced — adds

- Per-tenant and global caps on in-flight calls with a bounded wait queue; queue wait is part of the budget, and over the cap → `503 OVERLOADED` with `Retry-After` (`backend/reliability/tenant-fairness-noisy-neighbour.md`).
- Premium speed options some providers offer for some models are a per-route decision after measurement; check the provider docs and the SDK version for the current parameter and price.
- Inference region is chosen for residency first (`ai/vendor-data-privacy.md`), latency second.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Conversation history reaches 60k tokens and first token takes 6 s | Context trimmed to the budget (`ai/context-window-management.md`), stable prefix cached; the route's p95 alert names the feature |
| Database is slow and 400 ms of a 1.5 s `Inline` budget remain | Model call not started; empty suggestion returned with `Degraded: true`; counted |
| Provider returns `529` at 18 s into a 20 s budget | No retry; `503 OVERLOADED` with `Retry-After`; the partial answer is not saved as final |
| User closes the tab mid-answer | Client abort propagates through the signal; upstream call stops; tokens used are metered |
| User types fast in a field with AI suggestions | Debounce plus abort of the previous call; only the last request's result is shown |
| Attacker sends 100k tokens to an `Answer` route | `400 VALIDATION_FAILED` on the token cap before the call; rate limit per user applies |
| `max_tokens` 16,000 on a route that shows 3 lines | Lowered to the route's need; `max_tokens` stop on structured output is `LLM_TRUNCATED`, not parsed |
| Arabic answers are slower than English ones | Budgets measured on Arabic samples (more tokens per word); length limits in tokens |
| Data at 100×: 300 concurrent streamed answers on one instance | Streams are I/O-bound and stay; tenant cap (default 10 in flight) and global cap queue the rest within the budget; beyond it `503 OVERLOADED` |
| Twice / parallel: user presses Send twice | Idempotency key returns the existing message id and its stream; one model call |
| Model upgrade raises p95 first token from 1.8 s to 3 s | Rollout gate on latency fails (`ai/ai-rollout-flags.md`); the old route stays |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StreamWithinBudget(c: Context, Req: TLlmRequest, Route: { Model: string; MaxTokens: number }, OnText: (T: string) => void) {
  const Budget = Remaining(c, 20_000)
  if (Budget < 1_000) throw new AppError("OVERLOADED", 503, { RetryAfter: 5 })
  const FirstTokenTimer = new AbortController()
  const Timer = setTimeout(() => FirstTokenTimer.abort(), Math.min(8_000, Budget))
  const Started = performance.now()
  let FirstTokenMs: number | null = null

  const Stream = Sdk.messages.stream(
    { model: Route.Model, max_tokens: Route.MaxTokens, system: Req.System, messages: [{ role: "user", content: Req.User }] },
    { timeout: Budget, maxRetries: 0, signal: AbortSignal.any([c.req.raw.signal, FirstTokenTimer.signal]) },
  )
  Stream.on("text", (Delta) => {
    if (FirstTokenMs === null) { FirstTokenMs = performance.now() - Started; clearTimeout(Timer) }
    OnText(Delta)
  })
  try {
    const Final = await Stream.finalMessage()
    await RecordAiUsage(Req.TenantId, Req.Feature, Route.Model, Final.usage, Math.round(performance.now() - Started), FirstTokenMs)
    return Final
  } catch (E) {
    if (FirstTokenTimer.signal.aborted && FirstTokenMs === null) throw new AppError("LLM_SLOW_START", 503, { RetryAfter: 5 })
    throw E
  } finally {
    clearTimeout(Timer)
  }
}
```

`Remaining` is the deadline helper of `quality/performance/api-latency-budgets.md`; the error middleware turns `Details.RetryAfter` into the `Retry-After` header, as there. Abort through `signal` covers both the client leaving and the first-token timer; `maxRetries: 0` keeps the adapter's single retry layer. `RecordAiUsage` (`ai/cost-limits.md`) stores `FirstTokenMs` next to total latency so p95 per class comes from one table.

Other stacks: the Python SDK takes per-request `timeout` through `with_options`; the deadline logic is the same.

## Verify

- [ ] `[M]` Usage rows carry first-token and total latency for every call; p95 per feature is on a dashboard.
- [ ] `[M]` With the deadline nearly spent, the model is not called and the fallback is returned.
- [ ] `[M]` Closing the client connection stops the upstream call (provider usage stops growing).
- [ ] `[S]` A mocked provider with no first token in 8 s returns `503 LLM_SLOW_START` and offers retry.
- [ ] `[S]` Cached-token counts are non-zero on the second call of a long-prompt route.
- [ ] `[A]` 20 parallel calls from one tenant over the cap queue or get `503 OVERLOADED`, while another tenant's calls keep their p95.

## Pitfalls

- **One spinner for a 20-second answer** → users leave → stream, or job plus progress.
- **SDK default timeout of minutes** → requests outlive the gateway → `min(class cap, Remaining)`.
- **Switching to a smaller model without an eval** → faster wrong answers → eval gate per route.
- **Sequential retrieval, customer and order lookups** → seconds before the model even starts → parallel with caps.

## Related

`quality/performance/api-latency-budgets.md` · `ai/streaming-ui.md` · `ai/prompt-caching.md` · `ai/model-selection-routing.md` · `ai/llm-calls.md` · `ai/context-window-management.md` · `quality/reliability/degraded-mode-fallbacks.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md`
