# Plan cache and prepared statements

- **Situation:** "the query is fast the first few times then slow on the same connection", fast in `psql` but slow from the app, one big tenant slow while small ones are fine, `cached plan must not change result type` right after a deploy, `prepared statement "…" does not exist`, backend memory growing with thousands of distinct statements, "should I call `.prepare()` in Drizzle".
- **Skip when:** the query is slow for every parameter value (fix the query or index: `quality/performance/slow-query-triage.md`). PgBouncer transaction mode and `prepare: false`: `quality/performance/connection-pooling.md`.
- **Decision:** keep the driver's default statement handling (postgres.js prepares and caches per connection), keep SQL text stable (parameters only, explicit column lists, a small set of batch sizes), and when a statement's best plan depends on its parameters (tenant size, rare statuses, range length) force custom plans for that statement only (`SET LOCAL plan_cache_mode = force_custom_plan`), proven by comparing `EXPLAIN (GENERIC_PLAN)` with the custom plan for a small and the biggest tenant. Settings are defaults when the project has its own; parameters instead of inlined values are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app: bound parameters, stable SQL text, explicit columns |
| Standard | Tenants or statuses of very different sizes: skewed statements found and forced to custom plans, plan comparison in the PR |
| Advanced | High query rates: generic plans kept for hot point lookups, plan counters watched, a separate role for report statements |

## Rules

### Minimum — always, never cut

- Values are bound parameters, never interpolated (`sql.raw`, template strings into SQL): interpolation is injection, and every distinct value becomes a distinct statement that is parsed, planned and cached again.
- SQL that is prepared selects explicit columns; a prepared `SELECT *` fails with `cached plan must not change result type` when a migration adds or drops a column under a running process. Drizzle builders already list columns; raw SQL must too.
- How Postgres caches: a prepared statement is planned with the actual values for its first 5 executions (custom plans), then it may switch to one generic plan for all values when that plan's estimated cost is close to the custom average. Unnamed statements (node-postgres without `name`) are planned per execution.
- Behind PgBouncer in transaction mode, named prepared statements follow `quality/performance/connection-pooling.md` (`prepare: false` unless verified).

### Standard — adds

- Find skew: for each hot list or report statement, run it for the smallest and the biggest tenant and for a rare and a common status; when the best plans differ, the statement is skewed.
- A skewed statement runs in a transaction with `SET LOCAL plan_cache_mode = force_custom_plan`, or on a role (reports) that sets it; never as the app role's default without measuring the planning cost.
- Check the generic plan directly with `EXPLAIN (GENERIC_PLAN) <statement with $1, $2>` (PostgreSQL 16+); `pg_prepared_statements.generic_plans` and `custom_plans` (14+) show which one a session is using.
- Variable-length `inArray` lists produce one statement text per length: chunk them to a few fixed sizes (100, 500, 1,000) so each connection caches a handful, not hundreds.
- Drizzle `.prepare("Name")` only for a few very hot statements with no skew, created once at module level; it adds nothing for postgres.js, which already prepares.

### Advanced — adds

- Hot point lookups by primary key keep generic plans (planning skipped); `plan_cache_mode` stays `auto` for them.
- Partial indexes for rare values (`WHERE "Status" = 'Pending'`) need the value in the plan: the statement either repeats the literal predicate or runs with custom plans (`quality/performance/indexing-strategy.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Orders list fast for 5 requests on a connection, then 3 s for the 2M-order tenant | Detected as skew (generic plan picked for the average tenant); the statement runs with `force_custom_plan` and stays fast for both tenants |
| `WHERE "Status" = $1` with 0.1% `Pending` and 90% `Delivered` | Custom plans use the partial index for `Pending` and a scan for `Delivered`; the generic plan would use one for both, so this statement is forced custom |
| Migration adds a column while the old release runs a raw prepared `SELECT *` | Avoided: explicit columns; otherwise requests fail with `cached plan must not change result type` until the connections are recycled |
| Search code builds `WHERE "Name" = '` + input + `'` | Rejected in review: injection and an unbounded plan cache; parameters only |
| Bulk lookups with `inArray` of 1 to 1,000 ids | Chunked to 100/500/1,000 sizes; each connection holds at most three statement texts for it |
| RLS policy reads `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)` | Evaluated at each execution, so a cached generic plan never pins one tenant's id; every request still sets the tenant per transaction |
| Attacker: requests with many unique filter combinations to grow memory | Filters come from an allow-list and values are parameters, so statement texts are bounded by the combinations of known filters, not by input values |
| `ANALYZE` changes the table's statistics | Cached plans for the table are invalidated and replanned on next use; no restart needed |
| Data at 100×: 3,000 queries/s, mostly primary-key lookups | Generic plans keep planning off the hot path; only the few skewed list statements pay custom planning (well under a millisecond each) |
| Twice / parallel: the same statement on 20 pool connections | Each connection prepares and caches its own copy; each makes its own custom-to-generic decision after 5 runs, so a test must run more than 5 times per connection to see it |

## Example — Standard, Bun + postgres.js + Drizzle

```ts
export const Client = postgres(Env.DATABASE_URL, { max: 15, idle_timeout: 20, connection: { application_name: "api" } })
export const db = drizzle(Client)

const InChunks = [100, 500, 1_000] as const

export async function OrdersByStatus(TenantId: string, Status: TOrderStatus, Limit: number) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SET LOCAL plan_cache_mode = force_custom_plan`)
    return Tx.select(OrderListColumns).from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Status, Status)))
      .orderBy(desc(Orders.CreatedAt), desc(Orders.Id))
      .limit(Math.min(Math.max(Limit, 1), 100))
  })
}

export async function ProductsByIds(TenantId: string, Ids: string[]) {
  const Size = InChunks.find((S) => S >= Ids.length) ?? InChunks[InChunks.length - 1]
  const Batches: string[][] = []
  for (let I = 0; I < Ids.length; I += Size) Batches.push(Ids.slice(I, I + Size))
  const Results = await Promise.all(Batches.map((Batch) => {
    const Padded = [...Batch, ...Array(Size - Batch.length).fill(Batch[0])]
    return db.select(ProductListColumns).from(Products).where(and(eq(Products.TenantId, TenantId), inArray(Products.Id, Padded)))
  }))
  return Results.flat()
}
```

```sql
PREPARE "OrdersByStatus" (uuid, text) AS
  SELECT "Id" FROM "Orders" WHERE "TenantId" = $1 AND "Status" = $2 ORDER BY "CreatedAt" DESC, "Id" DESC LIMIT 20;
EXPLAIN (GENERIC_PLAN) SELECT "Id" FROM "Orders" WHERE "TenantId" = $1 AND "Status" = $2 ORDER BY "CreatedAt" DESC, "Id" DESC LIMIT 20;
SELECT name, generic_plans, custom_plans FROM pg_prepared_statements;
```

`Ids` is validated at the edge (at most 1,000, all uuids, de-duplicated), so `ProductsByIds` runs at most one statement and padding with a repeated id changes no result. The transaction adds three round trips (`BEGIN`, `SET LOCAL`, `COMMIT`), so it is used only on statements proven skewed. Ran on PostgreSQL 16: the prepared statement showed `custom_plans` 5 then `generic_plans` from the sixth run, and `plan_cache_mode = force_custom_plan` set later moved the same statement back to custom plans. The SQL block is for a `psql` session on a staging copy: compare its plan with `EXPLAIN ANALYZE EXECUTE "OrdersByStatus"('<big tenant>', 'Pending')` after six executions.

Other stacks: node-postgres prepares only queries given a `name`; Prisma prepares through its engine, so use `$executeRaw` for `SET LOCAL` inside `$transaction`; JDBC switches to server-side prepare after `prepareThreshold` (5) executions.

## Verify

- [ ] `[M]` `grep -rn "sql.raw(" src/` shows only identifiers from allow-lists, never request values.
- [ ] `[M]` No raw prepared `SELECT *`; migrations adding a column pass the deploy test without `cached plan` errors.
- [ ] `[S]` Each hot list statement has a recorded plan for the smallest and biggest tenant after 6 executions on one connection.
- [ ] `[A]` `pg_prepared_statements` on a busy connection holds a bounded number of statements after a load test.

## Pitfalls

- **Benchmarking a statement once** → the generic plan appears only from the sixth run on a connection → run it more than 5 times per connection.
- **`force_custom_plan` for the whole app role** → planning cost on every hot lookup → only skewed statements.
- **Values interpolated to "help the planner"** → injection and an unbounded plan cache → custom plans with parameters.

## Related

`quality/performance/slow-query-triage.md` · `quality/performance/connection-pooling.md` · `quality/performance/indexing-strategy.md` · `quality/performance/round-trips.md` · `security/injection.md` · `devops/postgres-ops.md`
