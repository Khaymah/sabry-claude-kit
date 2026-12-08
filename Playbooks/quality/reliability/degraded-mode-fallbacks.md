# Degraded mode and fallbacks

- **Situation:** "the whole page fails because the recommendations service is down", the exchange-rate API is down so prices cannot show, the shipping-rate API times out at checkout, the search engine crashed, Redis is down and the rate limiter with it, "show something instead of an error", deciding what still works when a part breaks.
- **Skip when:** the outage response plan per provider (register, contacts, backlog replay): `quality/reliability/dependency-outage.md`. Timeouts, retries and breakers that detect the failure: `quality/reliability/timeouts-retries.md`. Pausing an integration by hand: `backend/reliability/kill-switches.md`.
- **Decision:** every feature that depends on something that can fail declares one fallback mode in code: **Cached** (last-known-good value with its `AsOf` and a maximum age), **Deferred** (accept now, do it later through the queue and say so), **Hidden** (the part disappears, the page still renders) or **FailFast** (`503` with `Retry-After` and a clear message); money, stock, authentication, authorization and fraud checks always fail closed and never fall back to a guess, a default price or "allow". A degraded answer is always marked as degraded to the caller and counted. Mode names and maximum ages are defaults when the project has none; fail-closed for money and security, tenant-keyed caches and no silent fake success are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any external call on a page: a failing optional part is hidden, the rest renders; money and auth fail closed |
| Standard | Production with several providers: fallback mode per feature, last-known-good store with `AsOf`, degraded marker, counter |
| Advanced | High traffic or SLA: fallbacks tested in drills, load cap on fallback paths, read-only mode for whole areas |

## Rules

### Minimum — always, never cut

- Optional parts (recommendations, "customers also bought", weather, map tiles, chat widget) load independently; their failure hides them and never fails the main response.
- Fail closed: if the payment provider, stock check, permission lookup, fraud or KYC check cannot answer, the action does not proceed. It answers `503 PROVIDER_UNAVAILABLE` or moves the record to a review state, never "approve" or "assume in stock".
- No fallback invents data: no `0` for an unknown balance, no default price, no empty list presented as "you have no orders". Unknown is shown as unavailable.
- A rate limiter whose store is down falls back to an in-process limit per instance for login, OTP and password reset, never to unlimited (`backend/reliability/rate-limit.md`).

### Standard — adds

- A fallback registry in code: feature → dependency → mode → maximum age; reviewed when a dependency is added (`quality/reliability/dependency-outage.md` lists the same dependencies).
- **Cached**: reference data (exchange rates, shipping zones, provider bank lists) is refreshed by a job into a `LastKnownGood` row and requests read only that row; requests never call the provider for it. Past the maximum age the feature switches to FailFast.
- Cache keys for tenant-specific values include `TenantId`; a fallback never serves one tenant's cached value to another.
- **Deferred**: emails, SMS notifications, ERP sync and outgoing webhooks are already jobs; the UI says "will be sent shortly", never "sent" before it is.
- Degraded responses carry `AsOf` and `Degraded: true` in the body (or the project's existing field), and the UI shows a banner with the time.
- Every fallback use increments `fallback_used_total{feature,mode}` (closed label sets); a fallback active for more than 15 minutes alerts like the outage it is.

### Advanced — adds

- Fallback paths have a capacity cap: a database search used when the search engine is down runs with a lower `Limit`, a concurrency limit per instance (`quality/reliability/bulkheads.md`) and a shorter timeout, so the fallback cannot take the database down.
- Read-only mode per area (catalogue browsable, checkout closed) through the maintenance setting (`backend/reliability/maintenance-mode.md`).
- Each fallback is exercised in a staging drill each quarter (`quality/reliability/failure-drills.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Exchange-rate API down for 3 hours | Prices in USD show from the stored rate with "rates as of 09:00 Cairo"; past the 24-hour maximum age, conversion answers `503 PROVIDER_UNAVAILABLE` and prices show in EGP only |
| Shipping-rate API times out at checkout | That carrier is hidden; a flat rate is offered only if the owner set one in `SystemSettings`; with no carrier left, checkout answers `503` with "shipping quotes unavailable, try again shortly" |
| Fraud-check provider down while orders keep coming | Fail closed: orders go to `PendingReview` for a person, payment is not captured; never auto-approved |
| Attacker floods the fraud provider's endpoint through our API hoping we fail open | Nothing fails open; the breaker opens, orders queue for review; per-user rate limits apply first |
| Search engine down at 400 searches/s | Postgres fallback on the indexed `NameKey` prefix with `Limit 20`, at most 5 concurrent per instance; requests beyond that get `503` with `Retry-After`; the database stays healthy |
| Freshly deployed system, provider down, no last-known-good row yet | No value to serve: FailFast `503`, never an empty or zero value |
| Tenant A's ERP stock levels cached while the ERP is down | Key `(TenantId, "ErpStock")`; tenant B reading the same screen gets its own row or `503`, never tenant A's numbers; a test asserts it |
| Redis (rate-limit store) restarts | Login and OTP limits continue per instance in memory (stricter overall); the counter `fallback_used_total{feature="RateLimit"}` rises and alerts after 15 minutes |
| Data at 100×: 2,000 product pages/s show converted prices | Rates read from an in-memory copy of the `LastKnownGood` rows refreshed every minute; no database or provider call per request |
| Twice / parallel: 500 requests arrive the second the breaker opens | All read the same in-memory last-known-good value; the refresh job is single-runner (`backend/reliability/single-runner-leader.md`), so the provider gets one probe, not 500 |

## Example — Standard, Bun + Drizzle

```ts
export const LastKnownGood = pgTable("LastKnownGood", {
  Key: text("Key").primaryKey(),
  Value: jsonb("Value").notNull(),
  FetchedAt: timestamp("FetchedAt", { withTimezone: true }).notNull(),
})

const RateSchema = z.object({ Base: z.literal("EGP"), Rates: z.record(z.string().length(3), z.string().regex(/^\d{1,9}(\.\d{1,8})?$/)) })
const MAX_AGE_MS = 24 * 3_600_000
let Memory: { Value: z.infer<typeof RateSchema>; FetchedAt: Date } | undefined

export async function RefreshRates() {
  const Value = RateSchema.parse(await RatesAdapter.Fetch())
  const FetchedAt = new Date()
  await db.insert(LastKnownGood).values({ Key: "ExchangeRates", Value, FetchedAt })
    .onConflictDoUpdate({ target: LastKnownGood.Key, set: { Value, FetchedAt } })
}

export async function LoadRates() {
  const [Row] = await db.select().from(LastKnownGood).where(eq(LastKnownGood.Key, "ExchangeRates")).limit(1)
  if (Row) Memory = { Value: RateSchema.parse(Row.Value), FetchedAt: Row.FetchedAt }
}

export function GetRates() {
  if (!Memory) throw new AppError("PROVIDER_UNAVAILABLE", 503)
  const Age = Date.now() - Memory.FetchedAt.getTime()
  if (Age > MAX_AGE_MS) throw new AppError("PROVIDER_UNAVAILABLE", 503)
  const Degraded = Age > 2 * 3_600_000
  if (Degraded) FallbackUsed.inc({ feature: "ExchangeRates", mode: "Cached" })
  return { Rates: Memory.Value.Rates, AsOf: Memory.FetchedAt.toISOString(), Degraded }
}
```

`RefreshRates` runs as an hourly job (the provider call happens there, with its timeout, never in a request); `LoadRates` runs at boot and every minute. Rates are decimal strings and converted with integer arithmetic (`backend/data/money.md`); an order that converts money stores the rate, its `AsOf` and source. The `503` goes through the error middleware with `Retry-After` (`backend/api/error-format.md`). These are global rates; a tenant-specific value uses a key that includes `TenantId`.

Other stacks: Nginx `proxy_cache_use_stale error timeout updating` serves stale public pages when the app is down; HTTP clients with `stale-if-error` caching do the same for reference data.

## Verify

- [ ] `[M]` Blocking the recommendations host on staging leaves the product page rendering with the section hidden.
- [ ] `[M]` With the fraud or stock check failing, no order is approved or paid (test).
- [ ] `[S]` Exchange rates 3 hours old come back with `Degraded: true` and `AsOf`; 25 hours old return `503`.
- [ ] `[S]` A tenant-specific fallback read with another tenant's session never returns the first tenant's value.
- [ ] `[S]` `fallback_used_total` rises during a forced outage and the 15-minute alert fires.
- [ ] `[A]` A load test of the search fallback at 10× normal keeps database CPU under its budget; excess gets `503`.

## Pitfalls

- **Fail open on checks** → an outage becomes free orders or a fraud window → fail closed, queue for review.
- **Fallback hidden from the user** → old prices shown as current → `AsOf` and a banner.
- **Fallback heavier than the primary** → the database dies right after the search engine → capped fallback paths.
- **Shared cache keys** → one tenant's data served to another during an outage → `TenantId` in every tenant key.

## Related

`quality/reliability/timeouts-retries.md` · `quality/reliability/dependency-outage.md` · `quality/reliability/bulkheads.md` · `backend/reliability/kill-switches.md` · `backend/reliability/maintenance-mode.md` · `backend/data/money.md`
