# Performance regression guards in CI

- **Situation:** "it was fast last month", a pull request that quietly added an N+1 or dropped an index, wanting CI to catch slowness before production, flaky timing tests, benchmark baselines, "how do we stop performance from rotting", a release that doubled p95.
- **Skip when:** a one-off load test before launch (`quality/testability/load-tests.md` owns k6, peak runs and capacity); bundle budgets (`quality/performance/frontend-bundle-size.md` owns `size-limit`); a prototype nobody depends on.
- **Decision:** every pull request is guarded by deterministic proxies that do not depend on machine speed: query count per endpoint (constant for 1 and 50 rows), index usage of the hot queries checked with `EXPLAIN`, response size of list endpoints, and the bundle budget; wall-clock numbers are compared only on a fixed machine (nightly k6 at production-like volume and microbenchmarks of hot pure functions) against a stored baseline with a 20% tolerance; each release is compared with the previous one on production p95 per route. Tolerances and sizes are defaults when the project has none; guard data never copied from production and guards never run against production are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any production API: query-count test on every list endpoint, no wall-clock assertions in PR tests |
| Standard | Paying clients, a team: index-usage tests for hot queries, response-size budgets, nightly k6 against a baseline, release p95 comparison |
| Advanced | High traffic or SLAs: 100× seeded nightly run, microbenchmarks of hot functions, automatic canary rollback on p95 regression |

## Rules

### Minimum — always, never cut

- Every list endpoint has a test asserting its query count is the same for 1 row and 50 rows (`quality/performance/query-performance.md`, counter from `quality/performance/n-plus-one-orm.md`); detail endpoints assert an exact small number.
- No pull-request test asserts elapsed time (`expect(Ms).toBeLessThan(200)`): shared CI runners vary by 30% or more, so such tests flake and get deleted. Time is measured only on a fixed machine.
- Guard data is generated (factories and seeds, `quality/testability/test-data.md`), never a production dump; masked data only if a copy is unavoidable (`backend/data/data-masking-nonprod.md`).
- Performance runs target CI databases or staging, never production.

### Standard — adds

- Hot queries (top 10 by total time in `pg_stat_statements`, plus every list endpoint) have an index-usage test: on seeded data, with `SET LOCAL enable_seqscan = off`, `EXPLAIN (FORMAT JSON)` shows the expected index. This proves the index matches the query's shape; whether the planner picks it at real volume is the nightly run's job.
- List endpoints have a response-size budget at their maximum page (default 100 KB uncompressed for 50 rows); a new field that blows it fails the test (`quality/performance/payload-size-compression.md`).
- Baselines live in the repo (`perf/baseline.json`: p95 per scenario, rows per second per batch job, bytes per endpoint) and change only in a pull request that says why; the file has a code owner.
- Nightly: k6 scenarios of the main journeys on a dedicated staging machine seeded to production volume (`quality/testability/load-tests.md`); p95 more than 20% above baseline opens an issue with the commit range.
- Release check: p95 per route pattern for 30 minutes after a deploy compared with the same window on the previous release; more than 20% worse on a top route is investigated before the next release (`quality/performance/api-latency-budgets.md`).
- Migrations that add or drop indexes run the index-usage tests in the same pull request.

### Advanced — adds

- Weekly nightly run at 100× seeded volume: plans compared with the 1× run; a new sequential scan on a hot path fails the run.
- Microbenchmarks (`mitata`) for hot pure functions (price calculation, permission evaluation, Arabic folding) on the fixed machine, baseline per function.
- Canary deploy: one instance on the new release; automatic rollback when its p95 or error rate passes the previous release's by 20% for 10 minutes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PR adds `Customer` lookup inside a `.map` over orders | Query-count test fails: 51 queries for 50 rows vs 2 for 1 row; the PR loads customers with one `inArray` query |
| PR drops the `(TenantId, CreatedAt)` index in a migration | Index-usage test for the orders list fails (plan shows a sort over a scan); migration revised |
| Index-usage test on a 20-row CI table shows `Seq Scan` without `enable_seqscan = off` | Expected: tiny tables are scanned; the test disables seq scans to check the index is usable, and the nightly volume run checks the real choice |
| Timing assertion added to a PR test, fails 1 run in 10 | Removed; the measurement moves to the nightly fixed-machine run with a baseline |
| Developer raises `baseline.json` p95 by 40% in a feature PR | Code owner review required; the PR description must name the cause and the owner's acceptance |
| Attacker-shaped input in perf tests: list with `Limit=100000` | The schema caps it at 100 (`400 VALIDATION_FAILED`); the guard asserts the cap exists so a later change cannot remove it silently |
| A guard seeds two tenants and the list query forgets `TenantId` | Query-count test passes but the tenant-isolation assertion in the same test fails: rows of tenant B returned to tenant A |
| Data at 100×: nightly run with 20M orders shows a plan flip to a hash join | Run fails with the before/after plan attached; fixed by index or query shape before it reaches production volume |
| Twice / parallel: two PRs merged the same day both update `baseline.json` | The second has a merge conflict; it is rebased and the nightly run on main produces the new baseline values |
| Nightly staging run while another team deploys to staging | The run records the deployed commit at start and end; a mismatch marks the run invalid instead of reporting a regression |

## Example — Standard, Bun test + Drizzle

```ts
import { test, expect } from "bun:test"

export async function MeasureQueries<T>(Run: () => Promise<T>) {
  const Store = { Count: 0 }
  const Result = await QueryCounter.run(Store, Run)
  return { Result, Count: Store.Count }
}

export async function UsedIndexes(Query: SQL) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SET LOCAL enable_seqscan = off`)
    const [Row] = await Tx.execute<{ "QUERY PLAN": [{ Plan: TPlanNode }] }>(sql`EXPLAIN (FORMAT JSON) ${Query}`)
    const Names: string[] = []
    const Walk = (N: TPlanNode) => { if (N["Index Name"]) Names.push(N["Index Name"]); N.Plans?.forEach(Walk) }
    Walk(Row["QUERY PLAN"][0].Plan)
    return Names
  })
}

test("orders list: constant queries, tenant-scoped, size budget", async () => {
  const { TenantA, TenantB } = await SeedTwoTenants()
  await SeedOrders(TenantA, 1)
  await SeedOrders(TenantB, 5)
  const One = await MeasureQueries(() => ListOrdersWithCustomers(TenantA, null, 50))
  await SeedOrders(TenantA, 49)
  const Fifty = await MeasureQueries(() => ListOrdersWithCustomers(TenantA, null, 50))
  expect(Fifty.Count).toBe(One.Count)
  expect(Fifty.Result.every((O) => O.TenantId === TenantA)).toBe(true)
  expect(new TextEncoder().encode(JSON.stringify(Fifty.Result)).byteLength).toBeLessThan(100 * 1024)
})

test("orders list uses the tenant/time index", async () => {
  const Q = sql`SELECT "Id" FROM "Orders" WHERE "TenantId" = ${crypto.randomUUID()} AND "DeletedAt" IS NULL ORDER BY "CreatedAt" DESC, "Id" DESC LIMIT 50`
  expect(await UsedIndexes(Q)).toContain("OrdersTenantCreated")
})
```

`QueryCounter` and the Drizzle logger hook are from `quality/performance/n-plus-one-orm.md`; `MeasureQueries` is `CountQueries` of `quality/performance/query-performance.md` returning the result too; the list function returns `TenantId` here only for the assertion (the API DTO may omit it). The response-size check uses the same serialiser as the route; amounts are strings or the project's type. `TPlanNode` is a small type for the JSON plan.

Other stacks: Laravel `DB::getQueryLog()` counts and `Model::preventLazyLoading()`; Rails `assert_queries`; Django `assertNumQueries`; JMH or `benchstat` for microbenchmarks on the JVM or Go.

## Verify

- [ ] `[M]` Every list route has a query-count test (a script compares the route list with test names).
- [ ] `[M]` `grep -rnE "toBeLessThan\([0-9]+\)" tests/ | grep -i -E "ms|time|duration"` finds no timing assertions in PR tests.
- [ ] `[S]` Dropping a hot index in a branch makes CI fail.
- [ ] `[S]` `perf/baseline.json` has a code owner and the last nightly run's results attached.
- [ ] `[A]` The 100× run's plans are stored and compared week over week.

## Pitfalls

- **Wall-clock assertions in PR tests** → flaky, then deleted → deterministic proxies in PRs, timing on a fixed machine.
- **Plan tests on tiny tables without forcing index use** → pass or fail by accident → `enable_seqscan = off` for usability, volume run for choice.
- **Baselines updated in the same PR that regressed** → regression accepted silently → code owner and a stated reason.
- **Perf runs against production** → real customers pay for the test → staging seeded to volume.

## Related

`quality/performance/query-performance.md` · `quality/performance/n-plus-one-orm.md` · `quality/testability/load-tests.md` · `quality/performance/frontend-bundle-size.md` · `quality/performance/indexing-strategy.md` · `quality/performance/api-latency-budgets.md` · `devops/ci-cd.md`
