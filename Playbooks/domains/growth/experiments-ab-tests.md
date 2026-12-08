# A/B tests and experiments

- **Situation:** "test two versions of the signup page", "is the new checkout better?", split traffic 50/50 or 90/10, variant B looked great on day 2 and then faded, "variant A got 10,000 visitors and B got 9,400", a user who saw both versions, results that never match the orders report, "can we stop the test early?".
- **Skip when:** a managed experimentation service (GrowthBook, Statsig, Optimizely) owns assignment and analysis; keep the rules on stable ids, server-side assignment and business-table metrics. Plain rollouts with no measurement are feature flags (`domains/saas/feature-flags.md`); price tests add the rules in `domains/growth/pricing-page-experiments.md`.
- **Decision:** a variant is computed, not stored: `sha256(ExperimentKey:Salt:SubjectId)` picks the bucket, so the same subject always gets the same variant on every server; the first time the variant is actually shown, one `ExperimentExposures` row is written (unique per experiment and subject), and analysis joins those exposures to business tables (orders, subscriptions) for events after the exposure, refuses to show a winner before the sample size fixed at the start, and marks the whole result invalid on a sample-ratio mismatch. Weights, salt and unit are frozen while the test runs. Thresholds and names are defaults when the project has none; the owner's analytics tool and existing flag system win. Server-side assignment, metrics from business tables and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One test at a time on a page or flow, 2 variants, a conversion metric |
| Standard | Several concurrent tests, sample-size planning, SRM checks, guardrail metrics |
| Advanced | Mutually exclusive layers, sequential testing for early stops, tenant-run experiments |

## Rules

### Minimum — always, never cut

- Assignment happens on the server from a stable id: the user id for signed-in features, the tenant id when all users of a company must see the same thing (B2B), an anonymous id from a first-party cookie set by the server for logged-out pages. Never `Math.random()` per request, never a variant from a query parameter, header or client storage.
- Bucket = first 4 bytes of `sha256("<Key>:<Salt>:<SubjectId>")` mod 10,000; traffic allocation uses a separate hash (`"<Key>:<Salt>:traffic:<SubjectId>"`), so raising traffic adds subjects without moving anyone between variants.
- Exposure is logged once, where the variant changes what the subject sees or gets, not at assignment: `INSERT … ON CONFLICT ("TenantId", "ExperimentKey", "SubjectId") DO NOTHING` on a unique key declared `NULLS NOT DISTINCT` (`TenantId` is null for platform experiments, set for tenant-run ones, so two tenants may reuse an experiment key). A subject who never reached the changed screen is not in the test.
- While `Running`, variants, weights, salt and unit cannot change (`409 EXPERIMENT_RUNNING`); a fix is a new experiment key.
- Metrics come from business tables (`Orders.PaidAt`, subscriptions, refunds) joined to exposures, counting only events after `FirstExposedAt` and inside the window (default 14 days); client events are diagnostics, never revenue (`backend/reporting/event-tracking.md`).
- Staff, test tenants and known bots are excluded at exposure; staff can force a variant only through an override list, and forced subjects are excluded from the analysis.

### Standard — adds

- Before start, the experiment stores its primary metric, baseline rate, minimum detectable effect and the sample size per variant (two-sided α = 0.05, power 0.8); the result page shows "not enough data" until every variant reaches it and at least 7 full days have passed (a whole week, Friday and Saturday included).
- Sample-ratio mismatch: a daily job computes chi-square of exposure counts against the weights; above the p = 0.001 critical value (10.83 for 2 variants, 13.82 for 3, 16.27 for 4) the result is marked invalid and alerts. Causes are bugs (redirects losing a variant, bot filtering, caching), not luck.
- No peeking decisions: the planned end decides. An owner who needs early stopping picks a sequential method before the start (group-sequential with a fixed number of looks, or always-valid p-values), never "stop when p < 0.05".
- Guardrails per test (refund rate, error rate, page load time); a guardrail worse beyond its threshold stops the test even if the primary metric wins.
- Crossovers (a subject exposed to two variants, usually after signing in on another device): kept in the table, excluded from analysis, alert above 1%.
- Anonymous to signed-in: the anonymous id at signup is stored on the user (`FirstAnonymousId`); experiments with unit `Anonymous` keep evaluating with it after login, so the variant does not flip.
- Cached pages: the variant is part of the cache key or the URL (`frontend/landing-pages.md` rewrite to a variant path); a CDN never serves variant B to everyone.

### Advanced — adds

- Layers for mutually exclusive tests: `hash(Layer:SubjectId)` mod 10,000 gives a slot; each experiment in the layer owns a slot range.
- Tenant-run experiments (a store testing its own banners) carry `TenantId`; results and exposures are read with the tenant filter.
- Variance reduction (CUPED with pre-period revenue) only once the basic pipeline is trusted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Owner changes weights from 50/50 to 70/30 on day 4 | `409 EXPERIMENT_RUNNING`; to change the split, stop and start a new key |
| 50/50 test shows 10,000 vs 9,400 exposures | Chi-square 18.6 > 10.83: result marked invalid, alert; usually a redirect or cache bug on one variant |
| Day 3: B is +25% with p = 0.03 at 15% of the planned sample | Shown as "not enough data"; no winner can be declared before the planned sample and 7 days |
| Visitor sees variant B logged out, then signs up | The user row keeps the anonymous id; the anonymous-unit test still shows B; no crossover |
| Same person on phone and laptop before logging in | Two anonymous subjects; accepted noise for logged-out tests; a user-unit test avoids it |
| Request carries `?variant=B` or `X-Variant: B` | Ignored; assignment comes from the hash; QA uses the staff override list |
| Customer paid before the first exposure | Not a conversion for this test (only events after `FirstExposedAt`) |
| Experiment results requested by tenant B's admin for a tenant-run test of tenant A | `404`; exposures and results are read with `TenantId` |
| Data at 100×: 10M exposures, 2M orders in the window | Nightly job per experiment: exposures by `(ExperimentKey, Variant)`, one join to orders on `(TenantId, CustomerId, PaidAt)`, stored daily results; the dashboard never runs the join live |
| Twice / parallel: two requests of the same subject hit the changed page together | Unique `(TenantId, ExperimentKey, SubjectId) NULLS NOT DISTINCT`: one exposure row; both see the same variant because the hash decides |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TVariant = { Key: string; WeightBps: number }
type TExperiment = { Key: string; Salt: string; TrafficBps: number; Variants: TVariant[]; Status: "Draft" | "Running" | "Stopped" }

const Slot = (Input: string) => createHash("sha256").update(Input).digest().readUInt32BE(0) % 10_000

export function Assign(E: TExperiment, SubjectId: string): string | null {
  if (E.Status !== "Running") return null
  if (Slot(`${E.Key}:${E.Salt}:traffic:${SubjectId}`) >= E.TrafficBps) return null
  const Bucket = Slot(`${E.Key}:${E.Salt}:${SubjectId}`)
  let Edge = 0
  for (const V of E.Variants) {
    Edge += V.WeightBps
    if (Bucket < Edge) return V.Key
  }
  return null
}

export async function LogExposure(TenantId: string | null, E: TExperiment, SubjectId: string, Variant: string, Now: Date) {
  await Db.insert(ExperimentExposures).values({ TenantId, ExperimentKey: E.Key, SubjectId, Variant, FirstExposedAt: Now })
    .onConflictDoNothing({ target: [ExperimentExposures.TenantId, ExperimentExposures.ExperimentKey, ExperimentExposures.SubjectId] })
}

const ChiSquareCritical001: Record<number, number> = { 1: 10.828, 2: 13.816, 3: 16.266, 4: 18.467, 5: 20.515 }

export function SampleRatioMismatch(Counts: number[], WeightsBps: number[]) {
  const Total = Counts.reduce((A, B) => A + B, 0)
  const WeightSum = WeightsBps.reduce((A, B) => A + B, 0)
  if (Total === 0) return false
  const Chi = Counts.reduce((S, C, I) => { const Expected = (Total * WeightsBps[I]) / WeightSum; return S + (C - Expected) ** 2 / Expected }, 0)
  return Chi > ChiSquareCritical001[Counts.length - 1]
}

export function SamplePerVariant(Baseline: number, RelativeLift: number) {
  const Target = Baseline * (1 + RelativeLift)
  const Z = 1.959964 + 0.841621
  return Math.ceil((Z * Z * (Baseline * (1 - Baseline) + Target * (1 - Target))) / (Target - Baseline) ** 2)
}
```

`SamplePerVariant(0.05, 0.10)` is 31,231 subjects per variant: a 5% signup rate needs about 62,000 exposed visitors to detect a 10% relative lift, which tells the owner up front whether the page has the traffic. `Assign` expects weights in basis points that sum to 10,000. The exposure write is skipped once the session remembers it, so a busy page does not write per view. Run in Bun 1.4: `SampleRatioMismatch([10000, 9400], [5000, 5000])` is true (chi-square 18.56), `[10050, 9950]` is false (0.5); over 100,000 ids at 20% traffic B got 50.1%, and raising traffic to 50% moved nobody. The exposure upsert on the `NULLS NOT DISTINCT` key (Drizzle `unique().on(…).nullsNotDistinct()`, PostgreSQL 15+) was run on PostgreSQL 16: a repeat with a null `TenantId` inserts nothing.

## Verify

- [ ] `[M]` For 100,000 random ids, `Assign` is stable across two runs and splits 50/50 within 1%.
- [ ] `[M]` Raising `TrafficBps` from 2,000 to 5,000 moves no assigned subject to another variant.
- [ ] `[M]` A `?variant=B` parameter does not change the variant.
- [ ] `[S]` A seeded 10,000 vs 9,400 exposure split marks the result invalid and alerts.
- [ ] `[S]` The result page refuses a winner before the stored sample size and 7 days.
- [ ] `[S]` Conversions are counted from `Orders.PaidAt` after the exposure only.
- [ ] `[A]` Two experiments in one layer never expose the same subject.

## Pitfalls

- **Logging exposure at assignment for everyone who loads the app** → most subjects never saw the change and the effect is diluted to nothing → log where the variant takes effect.
- **Stopping when the p-value first dips under 0.05** → false winners several times more often than 5% → fixed sample or a planned sequential method.
- **Re-weighting a running test** → earlier and later subjects differ, SRM, invalid result → new experiment key.
- **Revenue from client "purchase" events** → numbers that never match finance → business tables.

## Related

`domains/saas/feature-flags.md` · `frontend/feature-flags-client.md` · `frontend/landing-pages.md` · `backend/reporting/event-tracking.md` · `backend/reporting/funnels.md` · `domains/growth/pricing-page-experiments.md`
