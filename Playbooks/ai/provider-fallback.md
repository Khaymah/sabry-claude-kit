# Fallback when the model provider fails

- **Situation:** "Claude is down, the whole app stopped", `529 overloaded` during a launch, "add a second provider as backup", a circuit breaker for the AI, "the bot hangs for 60 seconds then errors", a model retired without notice.
- **Skip when:** the feature is a background job that can simply wait and retry later, or an internal tool where "try again in a few minutes" is acceptable. Retries and timeouts of one call: `ai/llm-calls.md`; choosing models per feature: `ai/model-selection-routing.md`; generic degraded modes: `quality/reliability/degraded-mode-fallbacks.md`.
- **Decision:** each route row may name one `FallbackTo` (another model, on the same or a second provider that the feature's vendor decision allows), used only after the primary's transient retries are exhausted or its circuit is open, never for `400`-class errors or refusals; the fallback passed the same eval set, answers through the same adapter contract and Zod schema, and every answer records which model served it; with no allowed fallback the feature takes its degraded mode. Thresholds, codes and names are defaults when the project has none; the owner's provider list and contracts win; vendor and residency limits, tenant scoping and "never splice two models into one streamed answer" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any user-facing AI: fallback or degraded mode declared per route, no fallback on `400`/refusal, served-by recorded |
| Standard | AI outage would stop work: circuit breaker per model, fallback evaluated, streaming rules, per-model concurrency caps |
| Advanced | Contractual uptime: second provider behind the same adapter, shared breaker state, regular failover drills |

## Rules

### Minimum — always, never cut

- Each route declares its outage behaviour: `FallbackTo` (a model id from config) or a degraded mode (`Deferred` for jobs, `Hidden` for suggestions, template or human handoff for chat). "Show an error" is not a mode.
- Fallback only for transient failures after the retry layer: `429`, `529`, `5xx`, network errors, timeouts. A `400`/`401`/`403`/`404` is a bug or a config problem: no fallback, alert, typed error.
- A `refusal` stop reason is `LLM_REFUSED` (422), not a fallback trigger, unless the owner enabled the provider's own refusal fallback for that route (available on some models in beta; check the SDK version for the parameter).
- The fallback model must be allowed for the tenant's data: in the tenant's approved sub-processor list and residency cell (`ai/vendor-data-privacy.md`, `architecture/data-residency-multi-region.md`). Not allowed → degraded mode, never a silent transfer.
- The fallback answer passes the same Zod schema and checks as the primary (`ai/structured-output.md`); its repair call runs on the fallback model.
- The usage row and the stored output record `Model` (what answered) and `ServedBy = Fallback`; the client may show a "reduced quality" note where the feature requires it.
- The client cannot choose or force the fallback: no header or field selects a model.

### Standard — adds

- Circuit breaker per `(Provider, Model)`: opens after 5 consecutive transient failures or 50% failures in the last 20 calls; while open, calls skip the primary and its timeout entirely; after 30 s one probe call is allowed; success closes it and clears the history, failure re-opens it for another 30 s. A non-transient answer (`400`, refusal) proves the provider is up and counts as success for the breaker.
- Streaming: fallback is allowed only before the first token reaches the client. After tokens were sent, a failure ends the stream with an `error` event (`ai/streaming-ui.md`); the partial text is not saved as final; the user's retry may go to the fallback.
- The fallback has its own eval baseline and prompt variant (`ai/evals.md`); prompts are not assumed portable between providers.
- Conversation history is stored in a provider-neutral form (role, text, tool calls), so a turn can run on the fallback; provider-specific blocks (thinking, cache markers) are dropped when crossing providers, and prompt caches start cold (`ai/prompt-caching.md`).
- Budget reservation uses the more expensive of primary and fallback (`ai/cost-limits.md`).
- Per-model concurrency caps protect the fallback's own rate limits; excess waits in the queue or gets `503 OVERLOADED` with `Retry-After`.

### Advanced — adds

- A second provider is another implementation of the `LlmClient` interface, chosen by the route row, never imported by features.
- Breaker state shared across instances (PostgreSQL or Redis row per model) so one instance's discovery protects all.
- A quarterly drill forces the primary's breaker open in staging and runs the eval set and smoke tests on the fallback (`quality/reliability/failure-drills.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Primary returns `529` on all 3 attempts | Fallback model answers; usage row records the fallback model and `ServedBy = Fallback`; log line carries the route and request id |
| Primary returns `400 invalid_request_error` | No fallback; alert; caller gets a typed error; the bug is fixed, not hidden |
| Primary stops with `refusal` | `LLM_REFUSED` 422; no fallback unless the route opted into the provider's refusal fallback |
| Primary fails after 200 tokens were streamed | `error` event; partial text discarded; the retry button may go to the fallback; never two models in one answer |
| Primary down for 30 minutes | Breaker opens after 5 failures; calls go straight to the fallback without timeouts; a probe every 30 s closes it on recovery |
| Tenant is in a residency cell where the fallback provider is not approved | No fallback; chat hands off to a human, jobs are deferred, the API returns `503 LLM_UNAVAILABLE` with `Retry-After` |
| Fallback output fails Zod | One repair call on the fallback; still invalid → `502 LLM_INVALID_OUTPUT` |
| Primary and fallback both down | Degraded mode of the route; jobs stay queued (`backend/reliability/background-jobs.md`); no error page for non-AI parts |
| Data at 100×: 2,000 calls a minute when the primary fails | Breaker stops 2,000 calls from each waiting 30 s; the fallback's concurrency cap queues or returns `503 OVERLOADED`; no thread pile-up |
| Twice / parallel: the client resends after a slow fallback answer | Idempotency key returns the stored answer; one usage row per model call |
| Request header `X-Model: fallback` from a client | Stripped by the schema; the server's route decides |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TBreaker = { Failures: number; Recent: boolean[]; OpenedAt: number | null; Probing: boolean }
const Breakers = new Map<string, TBreaker>()

function Allow(Model: string) {
  const B = Breakers.get(Model)
  if (!B || B.OpenedAt === null) return true
  if (Date.now() - B.OpenedAt < 30_000 || B.Probing) return false
  B.Probing = true
  return true
}

function Report(Model: string, Ok: boolean) {
  const B = Breakers.get(Model) ?? { Failures: 0, Recent: [], OpenedAt: null, Probing: false }
  const WasOpen = B.OpenedAt !== null
  B.Recent = [...B.Recent.slice(-19), Ok]
  B.Failures = Ok ? 0 : B.Failures + 1
  B.Probing = false
  const FailShare = B.Recent.filter((X) => !X).length / B.Recent.length
  if (Ok && WasOpen) { B.OpenedAt = null; B.Recent = [] }
  else if (!Ok && (WasOpen || B.Failures >= 5 || (B.Recent.length >= 20 && FailShare >= 0.5))) B.OpenedAt = Date.now()
  Breakers.set(Model, B)
}

export async function CompleteRoute(Req: TLlmRequest, Route: TRoute) {
  for (const [Model, ServedBy] of [[Route.Model, "Primary"], [Route.FallbackTo, "Fallback"]] as const) {
    if (!Model || !Allow(Model)) continue
    if (ServedBy === "Fallback" && !(await FallbackAllowed(Req.TenantId, Model))) break
    try {
      const Res = await Llm.Complete(Req, Model)
      Report(Model, true)
      return { Res, Model, ServedBy }
    } catch (E) {
      const Transient = E instanceof AppError && E.Code === "LLM_UNAVAILABLE"
      Report(Model, !Transient)
      if (!Transient) throw E
    }
  }
  throw new AppError("LLM_UNAVAILABLE", 503)
}
```

`Llm.Complete` is the adapter of `ai/llm-calls.md`: it retries transient errors itself and must throw `LLM_UNAVAILABLE` only after they are exhausted. Its example also maps a non-retryable status (`400`, `401`, `404`) to `LLM_UNAVAILABLE`; split that into its own code (for example `LLM_REQUEST_REJECTED`, 500) before adding a fallback, so `400`s and refusals pass straight through without touching the breaker. `FallbackAllowed` reads the tenant's approved vendors and residency cell. The breaker here is per instance (Standard); Advanced moves `Breakers` into a shared row. The route handler turns the final `503` into the route's degraded mode and sets `Retry-After`.

Other stacks: resilience libraries (Polly, resilience4j, opossum) provide the breaker; keep the transient-only rule and the vendor check.

## Verify

- [ ] `[M]` A mocked `400` from the primary never reaches the fallback.
- [ ] `[M]` A tenant whose vendor list excludes the fallback provider gets the degraded mode, not the fallback.
- [ ] `[M]` Usage rows show `ServedBy = Fallback` and the fallback model for fallback answers.
- [ ] `[S]` After 5 mocked failures the next call skips the primary with no wait.
- [ ] `[S]` A stream that fails after tokens ends with an `error` event and stores no final text.
- [ ] `[A]` The failover drill report shows the fallback's eval score and smoke tests passing.

## Pitfalls

- **Falling back on every error** → bugs and refusals hidden behind another model → transient codes only.
- **A backup provider nobody tested** → it fails on the prompts in an outage → its own eval baseline and drills.
- **No breaker** → every request waits the full timeout during an outage → open fast, probe slowly.
- **Fallback to a provider the tenant never approved** → an unlawful transfer during an incident → vendor check per call.

## Related

`ai/llm-calls.md` · `ai/model-selection-routing.md` · `ai/vendor-data-privacy.md` · `quality/reliability/degraded-mode-fallbacks.md` · `quality/reliability/dependency-outage.md` · `quality/reliability/timeouts-retries.md` · `ai/streaming-ui.md` · `ai/evals.md`
