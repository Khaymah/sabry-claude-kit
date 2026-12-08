# API latency budgets

- **Situation:** "how fast should this endpoint be", a client contract with response-time numbers, an endpoint that is sometimes 5 seconds, "it's slow" with no number, deciding timeouts for the database and providers inside a request, `Server-Timing`, p95 per route, a request still working after the client gave up.
- **Skip when:** testing whether the server holds peak traffic (`quality/testability/load-tests.md` runs the budgets under load); alert rules and SLO burn rates (`quality/observability/alerting.md`); retries and backoff for one provider (`quality/reliability/timeouts-retries.md`). Work that cannot fit any interactive budget goes to a job (`backend/api/long-running-operations.md`).
- **Decision:** every route belongs to a budget class with a written p95 and p99, measured per route pattern from a histogram; the budget is split across its hops (database, providers, the rest), each request carries a deadline set at entry, and every database statement and outbound call inside it gets at most the remaining time, so a request never works past the point where its answer is useless. Defaults when the project has none: reads p95 ≤ 300 ms and p99 ≤ 1 s, writes p95 ≤ 800 ms and p99 ≤ 2 s, checkout p99 ≤ 2 s (the same numbers as `quality/testability/load-tests.md`), deadline 2 s for reads and 5 s for writes and checkout; the owner's contract numbers win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any API: budget classes written down, a role-level `statement_timeout`, a timeout on every outbound call |
| Standard | Production: per-route p95/p99 histograms, request deadline propagated to queries and calls, `Server-Timing` for staff |
| Advanced | Contract SLAs, several services: per-hop budgets reviewed per release, deadline passed across service calls, budgets in CI and alerts |

## Rules

### Minimum — always, never cut

- Every route is in one budget class (`Read`, `Write`, `Checkout`, `Search`, `Report`); the class table lives in the repo with its p95, p99 and deadline.
- The application's database role has a ceiling: `ALTER ROLE app SET statement_timeout = '5s'` and `idle_in_transaction_session_timeout = '30s'`; migrations and jobs use their own role or `SET` explicitly.
- Every outbound call has a timeout (`AbortSignal.timeout`), never the library default (`quality/reliability/timeouts-retries.md`).
- Percentiles, never averages: a route is judged by its p95 and p99 over a window with enough requests (at least 1,000), not by one slow sample.
- Latency labels use the route pattern (`routePath(c, -1)` from `hono/route`) and status class only; never the raw URL, ids, query strings or tenant names (`quality/observability/metrics.md`).
- Timing details (`Server-Timing`, per-hop numbers) are never sent to anonymous or customer users; they reveal internals. Staff only, or staging only.

### Standard — adds

- A deadline is set at the start of each request (`Date.now() + Class.DeadlineMs`); helpers give every statement and call `min(own default, remaining - 50 ms)`. When nothing remains, the handler stops before starting more work.
- Statement timeouts per request use `set_config('statement_timeout', $1, true)` inside the transaction (parameterised; `SET LOCAL` cannot take a bind parameter). A cancelled statement (`57014`) maps to `503 OVERLOADED` with `Retry-After` (code and status are defaults; keep the project's), logged with the route and the hop.
- Budget split written per class, e.g. `Read`: auth and permission 20 ms, database 150 ms (at most 3 queries), serialisation 20 ms, the rest margin. A route whose database span alone passes its share is a query problem (`quality/performance/slow-query-triage.md`), not a server-size problem.
- A route class with an outbound provider in the request path gets the provider's own share (e.g. 2 s of a 5 s checkout deadline); a provider that cannot meet it is called from a job instead.
- Histogram buckets cover the budgets (`25, 50, 100, 200, 300, 500, 800, 1000, 2000, 5000` ms) so p95 and p99 are readable at the thresholds.
- The client's own timeout is longer than the server deadline (server 5 s, client 8 s), so the client receives the server's error instead of abandoning a request that keeps running.

### Advanced — adds

- Calls between our own services pass the remaining deadline in a header (`X-Request-Deadline` as epoch ms); the callee caps it with its own maximum and never trusts a deadline further in the future than its ceiling.
- Budgets per class are checked in CI against a fixed-size staging run (`quality/performance/perf-regression-guards.md`) and as burn-rate alerts in production.
- Per-tenant p95 for the top tenants, to catch one tenant's data shape making a route slow for them only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Orders list p95 280 ms, p99 4 s | Fails its `Read` p99 (1 s); traces of the slow tail show the cause (one tenant with 2M orders, a lock wait, a cold cache) and the fix targets that |
| A query in a request hits the 300 ms remaining budget | Postgres cancels it (`57014`); the response is `503 OVERLOADED` with `Retry-After: 5`; nothing half-written because the transaction rolls back |
| Provider call needs 3 s but only 1.2 s of the deadline remains | Call made with a 1.15 s timeout, or skipped with the documented fallback; the request still answers inside its deadline |
| Client sets its own 2 s timeout while the server deadline is 5 s | Client and server timeouts are aligned (client > server); otherwise the server keeps working on an abandoned request, so the class deadline is lowered or the client timeout raised |
| Attacker sends `X-Request-Deadline` one year in the future, or a negative value, to an internal service | Header accepted only from internal callers and clamped to `[now + 50 ms, now + service ceiling]`; a missing or bad value uses the ceiling |
| Attacker requests a page with `Limit=100000` to blow the budget | Schema caps `Limit` at 100 → `400 VALIDATION_FAILED`; the budget is never spent on unbounded work |
| `Server-Timing` header requested by a customer browser | Not sent: `timing` middleware enabled only for staff sessions; the header never names tables, hosts or tenants |
| Data at 100×: the orders table grows from 200k to 20M rows | The route's p95 is unchanged because the query is an index range with a page cap; the per-route histogram shows any drift and the load test at 100× seeding confirms it |
| Twice / parallel: the client retries after its timeout while the first request is still running | The server deadline ended the first request before the client's timeout; writes carry an idempotency key, so a retry of a write never applies twice (`backend/reliability/idempotency.md`) |
| Report endpoint needs 20 s | Not an interactive budget: `202` with a job (`backend/api/long-running-operations.md`); the `Report` class covers only the enqueue and the status reads |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { routePath } from "hono/route"
import { timing, startTime, endTime } from "hono/timing"

export const BudgetClasses = {
  Read: { P95Ms: 300, P99Ms: 1_000, DeadlineMs: 2_000 },
  Write: { P95Ms: 800, P99Ms: 2_000, DeadlineMs: 5_000 },
  Checkout: { P95Ms: 800, P99Ms: 2_000, DeadlineMs: 5_000 },
} as const

export const Budget = (Class: keyof typeof BudgetClasses): MiddlewareHandler => async (c, next) => {
  const Started = performance.now()
  c.set("Deadline", Date.now() + BudgetClasses[Class].DeadlineMs)
  try {
    await next()
  } finally {
    RequestDuration.observe({ Route: routePath(c, -1), Class, Status: `${Math.floor(c.res.status / 100)}xx` }, performance.now() - Started)
  }
}

const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export const Remaining = (c: Context, CapMs: number) => Math.max(0, Math.min(CapMs, c.get("Deadline") - Date.now() - 50))

export async function WithStatementBudget<T>(c: Context, CapMs: number, Run: (Tx: TTx) => Promise<T>) {
  const Ms = Remaining(c, CapMs)
  if (Ms < 20) throw new AppError("OVERLOADED", 503, { RetryAfter: 5 })
  startTime(c, "db")
  try {
    return await db.transaction(async (Tx) => {
      await Tx.execute(sql`SELECT set_config('statement_timeout', ${String(Math.floor(Ms))}, true)`)
      return Run(Tx)
    })
  } catch (E) {
    if (PgCode(E) === "57014") throw new AppError("OVERLOADED", 503, { RetryAfter: 5 })
    throw E
  } finally {
    endTime(c, "db")
  }
}

App.use("*", timing({ enabled: (c) => c.get("User")?.IsStaff === true }))
App.get("/api/v1/orders", Auth, Budget("Read"), async (c) => {
  const Page = await WithStatementBudget(c, 300, (Tx) => ListOrders(Tx, c.get("User").TenantId, ParsePageQuery(c)))
  return c.json(Page)
})
```

`PgCode` reads `cause.code` first because drizzle-orm wraps driver errors; the raw error is never logged (its message holds the SQL and parameters). `RequestDuration` is the project's histogram with the buckets above. `AppError` is `quality/reliability/error-handling.md`; `Details.RetryAfter` follows the convention of `quality/performance/deadlocks-lock-waits.md`, and the error middleware must turn it into the `Retry-After` header (add that line if the project's middleware does not). The `timing` middleware decides after the handler runs, so the staff check sees the authenticated user. Provider calls in the same request use `AbortSignal.timeout(Remaining(c, 2_000))`.

Other stacks: Node + Fastify use the same deadline in a request decorator; Go passes `context.WithDeadline` to `database/sql` and HTTP clients.

## Verify

- [ ] `[M]` `SHOW statement_timeout` as the app role returns `5s`.
- [ ] `[M]` Every route is listed in a budget class (a test compares the route table with the class map).
- [ ] `[S]` A forced slow query (`pg_sleep`) inside a `Read` route returns `503 OVERLOADED` with `Retry-After` before the deadline.
- [ ] `[S]` Anonymous responses have no `Server-Timing` header; staff responses do.
- [ ] `[S]` Dashboard shows p95 and p99 per route pattern against its class lines.
- [ ] `[A]` A deadline header from outside the private network is ignored.

## Pitfalls

- **Average latency as the target** → the slow tail that users feel is hidden → p95 and p99.
- **Fixed 30 s timeouts on every call** → requests pile up long after the client left → remaining-deadline timeouts.
- **`SET LOCAL statement_timeout = ${Ms}` in a template** → not a bind parameter, invites injection → `set_config` with a parameter.
- **Raw URLs as metric labels** → millions of series and ids in metrics → route pattern.

## Related

`quality/testability/load-tests.md` · `quality/reliability/timeouts-retries.md` · `quality/reliability/backpressure.md` · `quality/observability/metrics.md` · `quality/observability/alerting.md` · `quality/performance/request-waterfalls.md` · `backend/api/long-running-operations.md`
