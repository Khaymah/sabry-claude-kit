# Model selection and routing

- **Situation:** "which Claude model should this feature use", "Opus is too expensive for this", "use the cheap model first and the big one only when needed", "free plan gets the small model", "the model we used was retired", effort levels, a fallback model when the provider is down.
- **Skip when:** the project has one AI feature with low volume and one model answers it well; set the id in config and move on. Budgets and metering: `ai/cost-limits.md`; retries, timeouts and the fallback after retries: `ai/llm-calls.md`.
- **Decision:** each feature has one route row (`Feature → Model, Effort, MaxTokens, EscalateTo`) held in `SystemSettings` and read by the `LlmClient` adapter; the route is chosen by code from the feature and the tenant's plan, never by the client or by the model; escalation to a larger model happens at most once per request and only on a measured signal (failed validation, low confidence, an explicit feature need). Route names, defaults and codes are defaults when the project has none; the owner's model choices and the project's existing config win; model ids never come from the request.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any AI feature: model id and effort per feature from config, never from the request, startup check that the ids exist |
| Standard | Several features or paying plans: route table in `SystemSettings`, plan caps, one-step escalation, answering model recorded |
| Advanced | High volume or strict quality targets: eval-gated route changes, per-model concurrency caps, shadow traffic on a candidate route |

## Rules

### Minimum — always, never cut

- Feature code asks the adapter for a feature (`"TicketSummary"`), not a model. Model ids live in config, never as literals in feature code (`ai/llm-calls.md`).
- The client never chooses the model: a `model`, `effort` or `max_tokens` field in a request body is ignored by the schema (stripped), never passed through.
- At startup, check every configured model id with the Models API (`models.retrieve`) and read its input and output limits from there; an unknown id fails the boot with a clear error instead of failing the first user call.
- Start each feature on the smallest model that passes its eval set (`ai/evals.md`); "use the biggest model to be safe" is not a default. Current family: `claude-haiku-5-5` for classification, tagging, short extraction and routing; `claude-sonnet-5-5` for most user-facing writing and tool use; `claude-opus-5-5` for hard reasoning, long agent runs and work where a wrong answer is costly. Check prices before budgeting.
- Depth is set with `output_config.effort` per route (`low` for classification and chat, `medium` or higher for reasoning-heavy routes); defaults differ by model, so set it explicitly. `budget_tokens` and sampling parameters (`temperature`, `top_p`) are rejected or ignored by current models (check the docs for each model): do not route on them.
- Every usage row records the model that actually answered and the route version (`ai/cost-limits.md`).

### Standard — adds

- Route table in `SystemSettings` (`backend/data/system-settings-table.md`), validated by a Zod schema at load: `Feature`, `Model`, `Effort`, `MaxTokens`, `EscalateTo` (nullable), `FallbackTo` (nullable, outage only: `ai/provider-fallback.md`). The largest model a tenant may reach is the plan's `MaxModelTier`, not a route field. A request reads one snapshot of the table at its start and uses it to the end.
- Escalation is one step: small → `EscalateTo`, never a chain. Triggers are code signals: Zod failure after the one repair call, `Confidence` under the feature threshold, `stop_reason` `max_tokens` on a route that allows a larger output. The escalated call is a new request with the same input, not a mid-conversation model swap.
- A conversation stays on one model: prompt caches are per model, so switching mid-conversation pays the full prefix again (`ai/prompt-caching.md`). A side task that needs another model runs as a separate call (`ai/multi-agent-orchestration.md`).
- Plan caps: a tenant whose plan caps at the small model gets `EscalateTo` ignored and the result flagged `LowConfidence` instead; never a silent upgrade the tenant does not pay for.
- A `refusal` stop reason is not escalated blindly to another model; it is returned as `LLM_REFUSED` (`ai/structured-output.md`) unless the owner enabled the provider's refusal fallback for that route (beta on some models; check the SDK version).

### Advanced — adds

- A route change ships only after the eval set passes on the new route and the cost per completed task (not per call) is measured; the previous route row stays for one-click rollback.
- Per-model concurrency caps in the job queue, so a flood on the large model cannot starve the small one.
- Shadow traffic: a sample (default 2%) of real inputs also runs on the candidate route in a background job; outputs are compared offline, never shown to users.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request body carries `"model": "claude-opus-5-5"` on a free-plan tenant | Field stripped by the route schema; the feature's configured route runs; no error, no upgrade |
| Small model output fails Zod twice (first try and repair) | One escalated call on `EscalateTo`; still invalid after its own repair → `502 LLM_INVALID_OUTPUT`; at most four model calls in total, all metered |
| Plan caps at the small model and the answer has `Confidence` 40 | No escalation; result returned with `LowConfidence: true` or sent to human review (`ai/human-review-queue.md`) |
| A configured model id is retired by the provider | Startup check fails on deploy; in a running process the first `404` from the provider is a config error: no retry, no fallback, an alert, `500 LLM_REQUEST_REJECTED` (`ai/provider-fallback.md`), and the owner switches the route row; never a guessed replacement id |
| Admin edits the route table while 200 requests are in flight | Each request keeps the snapshot it started with; new requests read the new version; usage rows carry both versions so the change is visible in reports |
| Route row saved with `MaxTokens: 0` or an unknown `Effort` | Rejected by the schema on save with `400 VALIDATION_FAILED`; a bad row typed in SQL fails the reload and the previous snapshot stays |
| Mid-conversation, the user switches the chat to "smart mode" | The next turn starts a new conversation segment on the larger model with a summary of the old one (`ai/context-window-management.md`); the old model's cache is not reused |
| Provider overloaded (`529`) on the large model after retries | The route's `FallbackTo` model (`ai/provider-fallback.md`), marked in the log and the usage row; the user sees the answer, flagged if the feature requires the large model |
| Data at 100×: 10,000 calls per minute across 15 features | Route lookup is an in-memory map from the snapshot, no query per call; per-model concurrency caps in the queue; usage aggregated per `(TenantId, Feature, Model, Day)` nightly |
| Twice / parallel: the same request retried after a timeout picks a different route because the table changed | Idempotency key returns the first job's result (`backend/reliability/idempotency.md`); the retry never runs a second route |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Route = z.object({
  Feature: z.string().min(1).max(64),
  Model: z.string().regex(/^[a-z0-9.-]{1,64}$/),
  Effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
  MaxTokens: z.number().int().min(16).max(64_000),
  EscalateTo: z.string().regex(/^[a-z0-9.-]{1,64}$/).nullable(),
  FallbackTo: z.string().regex(/^[a-z0-9.-]{1,64}$/).nullable(),
}).strict()
const Routes = z.array(Route).max(100)

const Tier: Record<string, "Small" | "Medium" | "Large"> = { "claude-haiku-5-5": "Small", "claude-sonnet-5-5": "Medium", "claude-opus-5-5": "Large" }
const Rank = { Small: 0, Medium: 1, Large: 2 }

export function RouteFor(Snapshot: TSettingsSnapshot, Feature: string, Plan: TPlan) {
  const Found = Snapshot.AiRoutes.find((R) => R.Feature === Feature)
  if (!Found) throw new AppError("AI_ROUTE_MISSING", 500)
  const MayEscalate = Found.EscalateTo !== null && Rank[Tier[Found.EscalateTo] ?? "Large"] <= Rank[Plan.MaxModelTier]
  return { ...Found, EscalateTo: MayEscalate ? Found.EscalateTo : null, Version: Snapshot.Version }
}

export async function CompleteRouted<T extends z.ZodTypeAny>(Ctx: TAiCtx, Feature: string, Req: TLlmBody, Schema: T) {
  const R = RouteFor(Ctx.Settings, Feature, Ctx.Plan)
  try {
    return { Value: await Llm.CompleteJson({ ...Req, TenantId: Ctx.TenantId, Feature, MaxTokens: R.MaxTokens, Effort: R.Effort }, Schema, R.Model), Model: R.Model }
  } catch (Err) {
    if (!(Err instanceof AppError) || Err.Code !== "LLM_INVALID_OUTPUT" || !R.EscalateTo) throw Err
    return { Value: await Llm.CompleteJson({ ...Req, TenantId: Ctx.TenantId, Feature, MaxTokens: R.MaxTokens, Effort: R.Effort }, Schema, R.EscalateTo), Model: R.EscalateTo }
  }
}
```

`Llm.CompleteJson` is the adapter of `ai/llm-calls.md` with the model as its last argument; it passes `Effort` as `output_config: { effort }` and records the answering model and `R.Version` in the usage row. The escalated route gets its own first try and repair, so one request makes at most four model calls. Startup runs `await Sdk.models.retrieve(Id)` for every distinct `Model`, `EscalateTo` and `FallbackTo` in the snapshot.

Other stacks: the same route table in whatever settings store the project has; LiteLLM-style gateways are fine as transport, the route decision and plan cap stay in our code.

## Verify

- [ ] `[M]` A request body with a `model` field does not change the model in the usage row.
- [ ] `[M]` Booting with an unknown model id fails with a message naming the route.
- [ ] `[S]` Mocked invalid output twice → calls on `EscalateTo` start; never more than four calls in total.
- [ ] `[S]` A free-plan tenant never has a usage row on a model above its plan cap.
- [ ] `[A]` A route change without a passing eval run is refused by the settings screen.

## Pitfalls

- **Model id literals sprinkled through features** → a retirement breaks ten places → one route table.
- **An LLM deciding which LLM to call for every request** → extra latency and cost with no measured gain → route by feature; a classifier router only when evals prove it.
- **Escalation chains (Haiku → Sonnet → Opus → retry)** → unbounded cost per request → one step.
- **Switching model mid-conversation** → cache miss on the whole history → keep one model per conversation.
- **Judging a cheaper model by cost per call** → more retries and escalations cost more → cost per completed task.

## Related

`ai/llm-calls.md` · `ai/cost-limits.md` · `ai/evals.md` · `ai/prompt-caching.md` · `ai/structured-output.md` · `backend/data/system-settings-table.md` · `architecture/configuration-strategy.md` · `ai/provider-fallback.md` · `ai/ai-rollout-flags.md`
