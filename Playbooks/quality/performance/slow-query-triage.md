# Slow query triage

- **Situation:** "the database is slow", "this endpoint takes 4 seconds", CPU of Postgres at 100%, a report that is slow only at month end, reading an `EXPLAIN` plan, `auto_explain`, "fast on my machine, slow in production".
- **Skip when:** the slowness is outside the database (event loop, external calls: `quality/performance/event-loop-cpu.md`, `quality/observability/tracing.md`). Enabling `pg_stat_statements` and the slow-query log: `devops/postgres-ops.md`.
- **Decision:** triage follows one order and nothing is changed without evidence: rank statements by total time in `pg_stat_statements` → reproduce the top one with real parameters on production-sized data → `EXPLAIN (ANALYZE, BUFFERS)` → fix the most expensive node → measure again and record before/after; `auto_explain` captures plans of statements over 1 s in production with parameter values never logged. The project's monitoring tool and thresholds win; no parameter values in logs is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any reported slowness: rank, reproduce, explain, re-measure |
| Standard | Production: `auto_explain`, parameters kept out of logs, top-10 review after each release |
| Advanced | Plan regressions, skewed tenants, correlated columns, hypothetical indexes |

## Rules

### Minimum — always, never cut

- Rank by `total_exec_time` (calls × mean), not by the slowest single call; a 2 ms query called 3M times a day outranks an 8 s report run 10 times.
- Reproduce with the real parameters on a copy with production volume (restored backup or generated data); 100 dev rows prove nothing.
- `EXPLAIN (ANALYZE, BUFFERS)` executes the statement: an `UPDATE` or `DELETE` is wrapped in `BEGIN … ROLLBACK`; heavy statements run on a replica or a copy, never on the primary at peak.
- Read the plan for: estimated vs actual rows off by > 10× (stale or missing statistics → `ANALYZE`), `Rows Removed by Filter` large (missing or wrong index), `Sort Method: external merge Disk` (no index for the order, or `work_mem`), `loops` × time (a nested loop over many rows), `Buffers: shared read` high (reading from disk), `Heap Fetches` on an index-only scan (visibility map stale).
- One change at a time, measured; the PR carries the plan and timings before and after.
- Endpoints that run user-shaped queries keep `statement_timeout` (`devops/postgres-ops.md`) and validate inputs that change the plan (search length, date range, sort field) → 400.

### Standard — adds

- `auto_explain` in `shared_preload_libraries` with `log_min_duration = '1s'`, `log_analyze = on`, `log_buffers = on`, `log_timing = off`, `log_format = json`.
- No parameter values in logs: `log_parameter_max_length = 0` and `auto_explain.log_parameter_max_length = 0` (PG16+); bound values carry phones, emails, national ids.
- Each service sets `application_name`, so `pg_stat_activity` and the logs say which process ran the query.
- After each release, compare the top 10 by total time with the previous snapshot (`pg_stat_statements_reset()` after recording).
- A query that needs more memory raises `work_mem` with `SET LOCAL` in its own transaction, never globally.

### Advanced — adds

- Skewed tenants (one tenant has 80% of rows): compare plans for a small and the big tenant; partial index or `plan_cache_mode = force_custom_plan` for that statement.
- Correlated filter columns (`BranchId` implies `TenantId`): `CREATE STATISTICS … (dependencies)` so estimates stop multiplying.
- `hypopg` to test a candidate index without building it on a large table.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Query A: 2 ms × 3M calls/day; report B: 8 s × 10 calls/day | A = 6,000 s/day, B = 80 s/day; A is fixed first (usually an N+1 or missing cache) |
| Estimated 1 row, actual 250,000 for the big tenant | `ANALYZE` and extended statistics; plan checked for a small and a big tenant; nested loop replaced by a hash join |
| `Sort Method: external merge Disk: 180MB` on a report | Index that matches `ORDER BY … LIMIT`, or `SET LOCAL work_mem = '128MB'` in that report's transaction only |
| Fast in dev (100 rows), 4 s in production (5M rows) | Reproduced on a restored copy before any change; never "fixed" by guessing |
| Slow only at month end | `auto_explain` captured the plan at the time; the cause is a wider date range, capped at the edge (366 days default) |
| `EXPLAIN ANALYZE` needed for a `DELETE` | Run inside `BEGIN; … ROLLBACK;` on a copy; nothing is deleted |
| Logs show `parameters: $1 = 'ahmed@example.com'` | `log_parameter_max_length = 0` (and the `auto_explain` one); logs hold placeholders only |
| Attacker sends `?search=a` on 5M customers to force scans | Minimum 3 characters → `400 VALIDATION_FAILED`; trigram index; `statement_timeout` cancels anything that slips through |
| Data at 100×: plan flips from index scan to seq scan as a filter matches > ~5–10% of rows | Expected; the 100× generated copy shows it before production; partial index, covering index or a summary table |
| Twice / parallel: 50 identical dashboard queries running at once in `pg_stat_activity` | Fixed by coalescing or caching the result (`quality/performance/cache-stampede.md`), not by a bigger server |
| Two people "fix" the same query with overlapping indexes | `pg_indexes` checked before adding; one index per query shape (`quality/performance/indexing-strategy.md`) |

## Example — Standard, Bun + Hono + Drizzle

```sql
SELECT left(query, 120) AS Query, calls,
       round(total_exec_time) AS TotalMs, round(mean_exec_time::numeric, 2) AS MeanMs,
       rows / NULLIF(calls, 0) AS RowsPerCall, shared_blks_read AS DiskBlocks
FROM pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 10;
```

```
shared_preload_libraries = 'pg_stat_statements,auto_explain'
auto_explain.log_min_duration = '1s'
auto_explain.log_analyze = on
auto_explain.log_buffers = on
auto_explain.log_timing = off
auto_explain.log_format = json
auto_explain.log_parameter_max_length = 0
log_parameter_max_length = 0
```

```ts
type TPlanNode = { "Node Type": string; "Relation Name"?: string; Plans?: TPlanNode[] }

export async function PlanOf(Query: { toSQL(): { sql: string; params: unknown[] } }) {
  const { sql: Text, params } = Query.toSQL()
  const [Row] = await Client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${Text}`, params as never[])
  return (Row["QUERY PLAN"] as { Plan: TPlanNode; "Execution Time": number }[])[0]
}

const SeqScans = (Node: TPlanNode): string[] =>
  [...(Node["Node Type"] === "Seq Scan" ? [Node["Relation Name"] ?? "?"] : []), ...(Node.Plans ?? []).flatMap(SeqScans)]

test("orders list uses an index on 1M rows", async () => {
  await SeedOrders(1_000_000)
  const Plan = await PlanOf(ListOrdersQuery(TestTenantId, 50))
  expect(SeqScans(Plan.Plan)).not.toContain("Orders")
  expect(Plan["Execution Time"]).toBeLessThan(20)
})
```

`Client.unsafe` receives SQL text generated by Drizzle (never user input) and binds the parameters separately. The test runs on the integration database seeded once per suite (`quality/testability/integration-db.md`).

Other stacks: Prisma `$queryRawUnsafe` with the generated SQL for `EXPLAIN`; Laravel `DB::select('EXPLAIN (ANALYZE, BUFFERS) ' . $q->toSql(), $q->getBindings())`; Rails `.explain(:analyze, :buffers)` (7.1+).

## Verify

- [ ] `[M]` The top-10 query above has been run and the fixed statement's `MeanMs` and `TotalMs` are recorded before and after.
- [ ] `[M]` The PR for a performance fix contains `EXPLAIN (ANALYZE, BUFFERS)` before and after, on production-sized data.
- [ ] `[S]` `SELECT pg_sleep(1.2)` produces an `auto_explain` JSON plan in the log with no parameter values.
- [ ] `[S]` Plan test above passes for every list endpoint on a 1M-row seed.
- [ ] `[A]` Plans for the smallest and the largest tenant compared for the top 5 statements.

## Pitfalls

- **Optimising the slowest single query first** → hours spent on a report run twice a day → rank by total time.
- **`EXPLAIN` without `ANALYZE, BUFFERS`** → estimates only, the real problem hidden → always both.
- **Raising `work_mem` globally** → memory exhaustion with many connections → `SET LOCAL` per heavy query.

## Related

`devops/postgres-ops.md` · `quality/performance/indexing-strategy.md` · `quality/performance/query-performance.md` · `quality/observability/logging.md` · `security/personal-data.md`
