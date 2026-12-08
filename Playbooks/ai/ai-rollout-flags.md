# Rolling out AI changes safely

- **Situation:** "launch the AI feature for a few clients first", "we changed the prompt, roll it out slowly", "switch to the new model next week", "turn the AI off now, it is answering nonsense", shadow testing a new prompt on real traffic, "which prompt version wrote this?".
- **Skip when:** an internal tool used by a few staff where a bad answer costs nothing and a redeploy is an acceptable off switch. Generic flags: `domains/saas/feature-flags.md`; pausing providers: `backend/reliability/kill-switches.md`; route rows per feature: `ai/model-selection-routing.md`.
- **Decision:** every AI feature, prompt version and model change is a server-side variant chosen by `IsEnabled` and `InRollout` from `domains/saas/feature-flags.md`, stepping off → shadow → internal tenants → a percentage of tenants by stable hash → all, each step gated by the eval set and live guard metrics against the current variant; a `Kill.Ai.<Feature>` switch turns it off within seconds onto a non-AI path, and every output records the variant that produced it. Flag names, steps and thresholds are defaults when the project has none; the owner's rollout plan wins; server-side choice, tenant consent and "off never means broken" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any AI feature in production: per-feature flag, kill switch with a non-AI fallback, variant recorded per output |
| Standard | Customer-facing AI or prompt changes weekly: shadow runs, tenant-hash rollout, guard metrics with an automatic halt, pinned conversations |
| Advanced | AI drives revenue or decisions: holdout A/B on business metrics, per-segment gates, model canaries per provider region |

## Rules

### Minimum — always, never cut

- One flag per AI feature (`Ai.<Feature>`), evaluated on the server; hiding the button is not enough: the AI route returns `404` when the flag is off for the tenant (same as `RequireFeature`).
- One kill switch per feature (`Kill.Ai.<Feature>`) plus `Kill.Ai` for all AI, in `SystemSettings`, applied within seconds. When killed, the feature takes its non-AI path (manual form, template text, human queue); an AI-only endpoint returns `503 FEATURE_PAUSED` with `Retry-After`.
- The prompt text lives in versioned files (`prompts/<feature>/v4.md`); a version is never edited in place once it served traffic, so an output can always be traced to its text.
- Every stored output records `Model`, `PromptVersion` and `Variant` (`ai/audit-logging.md`); usage rows carry the variant too (`ai/cost-limits.md`).
- The variant is chosen by the server from the tenant and feature; a client header, query parameter or body field naming a model or prompt version is ignored.
- A flag cannot be enabled for a tenant whose AI consent or vendor decision is missing (`ai/vendor-data-privacy.md`); the evaluation checks it, not the admin screen.

### Standard — adds

- Shadow step: the candidate runs in a job on a sample of real requests (default 5%, capped per day), outputs stored in `AiShadowResults`, never shown or acted on; it gets zero write tools; its cost goes to an internal budget, not the tenant's.
- Rollout by `InRollout(Flag, TenantId, Bps)`, never per request: one tenant sees one behaviour. A conversation or job keeps the `PromptVersion` it started with until it ends.
- Guard metrics per variant, hourly from usage rows: invalid-output rate, refusal rate, fallback rate, p95 latency, cost per completed task, thumbs-down and handoff rate. A variant worse than the current one by the agreed margin over at least 200 calls sets its rollout to 0 and alerts the owner.
- Each step needs the eval run for that variant to pass (`ai/evals.md`); the result id is stored on the flag change.
- Old prompt versions and flags get a removal date after full rollout (`quality/maintainability/flag-cleanup.md`).

### Advanced — adds

- A holdout (5% of tenants without the feature) measures the business effect (resolution time, conversion), not only model quality.
- Gates per segment (Arabic dialect, document type, plan): a gain overall that hurts one segment halts the step.
- A new model version runs as a canary variant before the route row in `ai/model-selection-routing.md` changes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Kill switch flipped while 40 answers are streaming | In-flight answers finish; new requests take the non-AI path within 5 seconds on every instance |
| Tenant moves from prompt v3 to v4 mid-conversation | The conversation keeps v3 (stored on the conversation row) until it closes; cache prefixes stay valid |
| Client sends `{"Model": "claude-opus-5-5"}` or `X-Prompt-Version: v9` | Ignored by the schema; the server's variant is used and recorded |
| Rollout at 100% but tenant has no AI consent row | `IsEnabled` returns false for that tenant; the feature stays off |
| Candidate's invalid-output rate 4% against 1% for the current variant over 500 calls | Automatic halt to 0%, alert with the metric, the change record names the eval run that passed |
| Shadow prompt tries to call a write tool | Shadow variants have no write tools; the call is rejected and counted |
| Provider retires a model id used by a variant | Nightly eval fails loudly; the route moves to the replacement only after its eval passes; no silent swap |
| Staff opens another tenant's override with a guessed id | Override lookup is staff-only and audited; a wrong id → `404` |
| Data at 100×: 10M AI calls a day | Flag result cached per tenant for seconds; guard metrics from the hourly usage rollup by `(Feature, Variant)`, never by scanning raw usage rows |
| Twice / parallel: two staff change the same rollout at once | `Version` on the flag row; the second save gets `409 EDIT_CONFLICT`; both attempts audited |
| Kill store unreadable (database blip) | Each instance keeps the last known value, as in `backend/reliability/kill-switches.md`; AI never turns on by default during the blip |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TAiVariant = { Enabled: boolean; Variant: string; PromptVersion: string; Model: string; Shadow?: { PromptVersion: string; Model: string } }

export async function ResolveAiVariant(Feature: string, Ctx: { TenantId: string; PlanId: string }): Promise<TAiVariant> {
  const Off = { Enabled: false, Variant: "Off", PromptVersion: "", Model: "" }
  if (IsKilled("Kill.Ai") || IsKilled(`Kill.Ai.${Feature}` as TKillKey)) return Off
  if (!(await HasAiConsent(Ctx.TenantId, Feature))) return Off
  if (!(await IsEnabled(`Ai.${Feature}` as TFlagKey, Ctx))) return Off
  const Route = await LoadAiRoute(Feature)
  const Candidate = Route.Candidate && InRollout(`Ai.${Feature}.Candidate`, Ctx.TenantId, Route.Candidate.RolloutBps)
  const Live = Candidate ? Route.Candidate! : Route.Current
  const Shadow = !Candidate && Route.Shadow && Math.random() < Route.Shadow.SampleRate ? Route.Shadow : undefined
  return { Enabled: true, Variant: Live.Name, PromptVersion: Live.PromptVersion, Model: Live.Model, Shadow }
}

export async function HaltIfWorse(Feature: string, Candidate: string, Current: string) {
  const Rows = await db.select({ Variant: AiUsageHourly.Variant, Calls: sum(AiUsageHourly.Calls), Invalid: sum(AiUsageHourly.InvalidOutputs) })
    .from(AiUsageHourly)
    .where(and(eq(AiUsageHourly.Feature, Feature), inArray(AiUsageHourly.Variant, [Candidate, Current]), gte(AiUsageHourly.Hour, sql`now() - interval '24 hours'`)))
    .groupBy(AiUsageHourly.Variant)
  const Rate = (V: string) => { const R = Rows.find((X) => X.Variant === V); return R && Number(R.Calls) >= 200 ? Number(R.Invalid) / Number(R.Calls) : null }
  const C = Rate(Candidate), L = Rate(Current)
  if (C !== null && L !== null && C > L + 0.02) {
    await SetCandidateRollout(Feature, 0, `Auto-halt: invalid ${C.toFixed(3)} vs ${L.toFixed(3)}`)
    await AlertOwner("AI_ROLLOUT_HALTED", { Feature, Candidate })
  }
}
```

`LoadAiRoute` reads the feature's route row (`ai/model-selection-routing.md`) extended with `Current`, `Candidate` and `Shadow` entries; the shadow call is enqueued as a job after the live answer, with the same input reference, never inline. `SetCandidateRollout` writes the flag row with its version check and an audit entry. `AiUsageHourly` is the hourly rollup of usage rows; it holds no tenant content.

Other stacks: a managed flag service (Unleash, GrowthBook) can hold the percentages; keep variant choice on the server and the variant on every output row.

## Verify

- [ ] `[M]` With `Kill.Ai.<Feature>` on, the feature's screen shows the manual path and the API returns `503 FEATURE_PAUSED`.
- [ ] `[M]` A request naming a model or prompt version uses the server's variant (check the stored row).
- [ ] `[M]` A tenant without consent never gets the feature at 100% rollout.
- [ ] `[S]` Shadow outputs are stored and never returned to the user or used by a write path.
- [ ] `[S]` A seeded bad candidate triggers the automatic halt.
- [ ] `[A]` The holdout report compares the business metric with and without the feature.

## Pitfalls

- **Rollout per request** → a tenant flips between answers on refresh → hash of the tenant id.
- **Editing the prompt string in place** → nobody knows which text wrote which output → versioned files, recorded per output.
- **Kill switch that shows an error page** → the business stops with the AI → a non-AI path.
- **Shadow runs with real tools** → duplicate emails and orders from a "test" → no write tools in shadow.

## Related

`domains/saas/feature-flags.md` · `backend/reliability/kill-switches.md` · `ai/model-selection-routing.md` · `ai/evals.md` · `ai/audit-logging.md` · `ai/cost-limits.md` · `quality/maintainability/flag-cleanup.md` · `practices/release-rollback.md`
