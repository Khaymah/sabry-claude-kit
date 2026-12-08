# Report query performance

- **Situation:** "the sales by product report takes 40 seconds", top-N reports, reports that join orders, lines, products and customers, month-end reports that slow the whole app, `EXPLAIN` showing `external merge Disk` or `Batches: 8`, a report that runs one query per row or per status, "the total row is a second slow query".
- **Skip when:** the slowness is a filter that cannot use an index (date functions, `OR`, unbounded ranges): `quality/performance/full-table-scans.md` first, which also owns the 366-day cap and the `REPORT_TIMEOUT` rule. Numbers allowed to be stale: `backend/reporting/dashboards-kpis.md` or `quality/performance/materialized-views.md`. Moving reports off the primary: `backend/reporting/read-replicas-warehouse.md`.
- **Decision:** a report is one aggregate statement whose rows and total come from the same pass: the big table is filtered and aggregated first and only the aggregated rows are joined to names (aggregate, then join), conditional sums use `FILTER`, totals use a window or `GROUPING SETS`, and a covering index lets the aggregate read the index alone; each report runs with its own `SET LOCAL` limits (`statement_timeout`, and `work_mem` only when its plan spills) and at most two heavy reports run per tenant at once. Limits, slot counts and codes are defaults when the project has its own; the tenant filter on every joined table and the range cap are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any report: one statement, aggregate before join, `FILTER` not one query per status, bounded rows |
| Standard | Reports over hundreds of thousands of rows: covering indexes, per-report `work_mem`, per-tenant slots, plan recorded in the PR |
| Advanced | Month-end load or millions of rows per tenant: replica routing, summary tables for closed periods, JIT and parallel settings per report role |

## Rules

### Minimum — always, never cut

- One statement per report screen; no query per row, per day or per status in a loop (`quality/performance/query-performance.md`).
- Aggregate the fact table (orders, lines, movements) in a CTE or subquery, then join the dimension tables (products, customers, branches) to the aggregated rows: 500 product rows joined instead of 2M lines carrying product names through the sort.
- Several measures in one pass: `count(*) FILTER (WHERE "Status" = 'Paid')`, `sum("TotalMinor") FILTER (WHERE …)`.
- Totals in the same statement: `sum(…) OVER ()` before the `LIMIT`, or `GROUPING SETS` (`backend/reporting/report-definitions.md`); never a second query with its own filters.
- Every joined table is joined on `TenantId` as well as its id, so a bad id in a fact row can never pull another tenant's name.
- Top-N reports return at most 100 rows plus totals; the full list is an export (`backend/reporting/large-exports.md`).
- `sum()` of a `bigint` returns `numeric`: cast to `text` and parse with `BigInt`, never `Number`.

### Standard — adds

- A covering index per heavy report: equality columns, then the range column, then `INCLUDE` the measured columns (`("TenantId", "Status", "PaidAt") INCLUDE ("TotalMinor")`), so the plan shows `Index Only Scan` with few `Heap Fetches` (`quality/performance/indexing-strategy.md`).
- Read the plan: `Sort Method: external merge Disk` or `HashAggregate … Batches` above 1 means `work_mem` is too small for this report; raise it with `SET LOCAL work_mem = '64MB'` in that report's transaction only, never globally (it applies per sort or hash node, per connection).
- At most 2 heavy reports per tenant at once: try-lock one of two advisory slots (`backend/data/advisory-locks.md`); none free → `429 OPERATIONS_LIMIT` with `Retry-After: 10`.
- Same parameters clicked again: served by `Cached` for 60 s (`quality/performance/cache-stampede.md`), key with tenant and every parameter.
- The PR records `EXPLAIN (ANALYZE, BUFFERS)` of each report on a production-sized seed.

### Advanced — adds

- Heavy reports read `ReportDb` (replica) with its own role limits; closed months come from summary tables and only the open period is live. Advisory-lock slots work on a hot standby (checked on PostgreSQL 16) but count per server, so take them on the server that runs the report.
- If `EXPLAIN ANALYZE` shows `JIT` taking a large share of a fast report, `SET LOCAL jit = off` for that report; check that parallel workers appear on the big scans of the report role.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Range of 400 days | `400 VALIDATION_FAILED` before any SQL (366-day cap, `quality/performance/full-table-scans.md`) |
| Query cancelled by `statement_timeout` (`57014`) | `503 REPORT_TIMEOUT`; the screen suggests a narrower range; nothing cached |
| A third heavy report from the same tenant while two run | `429 OPERATIONS_LIMIT` with `Retry-After: 10`; other tenants have their own two slots |
| Same report and parameters requested by 30 managers at month end | One query, 29 served from the 60 s cache (single-flight in `Cached`) |
| Attacker: `BranchId` filter from another tenant | Looked up through the tenant filter first: `404 BRANCH_NOT_FOUND`; the report never aggregates rows it was not given |
| An order line with a product id that belongs to another tenant (bad import) | The join also matches `TenantId`, so the line shows as an unknown product (`Name: null`), never the other tenant's name |
| Products with no sales in the range | Absent from a top-N report; a report that must list them starts from products and `LEFT JOIN`s the aggregate |
| Plan shows `Sort Method: external merge Disk: 600MB` | `SET LOCAL work_mem` for this report sized from the plan, or the sort removed by aggregating before the join |
| Data at 100×: 30M order lines, one tenant with 4M lines in the range | `Orders` read by an index-only scan on its covering index; with a large share of the tenant's lines in range the planner hash-joins a parallel scan of `OrderLines` instead, which is the right plan (measured on PostgreSQL 16: 2.1M lines aggregated to 500 products in about 1 s); past 15 s the closed period moves to a summary table |
| Twice / parallel: orders written while the report runs | Rows and total come from one statement, so they always agree with each other |

## Example — Standard, Bun + Drizzle

```ts
const ReportSlotNs = 1010
const ReportSlots = 2

export async function TopProducts(TenantId: string, Zone: string, From: string, To: string) {
  const { Start } = DayBounds(From, Zone)
  const { End } = DayBounds(To, Zone)
  try {
    return await db.transaction(async (Tx) => {
      let Slot = false
      for (let I = 0; I < ReportSlots && !Slot; I++) {
        // eslint-disable-next-line no-await-in-loop -- at most two try-locks
        Slot = await TryLock(Tx, ReportSlotNs, TenantId, `TopProducts:${I}`)
      }
      if (!Slot) throw new AppError("OPERATIONS_LIMIT", 429, { RetryAfter: 10 })
      await Tx.execute(sql`SET LOCAL statement_timeout = '15s'`)
      await Tx.execute(sql`SET LOCAL work_mem = '64MB'`)
      return Tx.execute<{ ProductId: string; Name: string | null; Units: string; SalesMinor: string; TotalMinor: string }>(sql`
        WITH "Sold" AS (
          SELECT L."ProductId", sum(L."Quantity") AS "Units", sum(L."LineTotalMinor") AS "SalesMinor"
          FROM "Orders" O
          JOIN "OrderLines" L ON L."TenantId" = O."TenantId" AND L."OrderId" = O."Id"
          WHERE O."TenantId" = ${TenantId} AND O."Status" = 'Paid' AND O."PaidAt" >= ${Start} AND O."PaidAt" < ${End}
          GROUP BY L."ProductId"
        )
        SELECT S."ProductId", P."Name", S."Units"::text AS "Units", S."SalesMinor"::text AS "SalesMinor",
               (sum(S."SalesMinor") OVER ())::text AS "TotalMinor"
        FROM "Sold" S
        LEFT JOIN "Products" P ON P."TenantId" = ${TenantId} AND P."Id" = S."ProductId"
        ORDER BY S."SalesMinor" DESC, S."ProductId"
        LIMIT 100`)
    })
  } catch (Err) {
    if (PgCode(Err) === "57014") throw new AppError("REPORT_TIMEOUT", 503)
    throw Err
  }
}
```

`TryLock` and `PgCode` are `backend/data/advisory-locks.md` (register `1010` in its `LockNs`); the slot is released when the transaction ends. The SQL ran on PostgreSQL 16 with `DayBounds` fragments and `Africa/Cairo`. `DayBounds` is `backend/data/time-zones.md`; `From`/`To` were validated and capped at the edge, and `Zone` comes from the tenant row. The window total runs before `LIMIT`, so it covers every product, not only the top 100. Indexes: `Orders ("TenantId", "Status", "PaidAt") INCLUDE ("Id")` and `OrderLines ("TenantId", "OrderId") INCLUDE ("ProductId", "Quantity", "LineTotalMinor")`. The route wraps the call in `Cached` with key `v1:t:<TenantId>:top-products:<From>:<To>`, and the error middleware turns `RetryAfter` into the `Retry-After` header.

Other stacks: the same SQL through Prisma `$queryRaw` or Laravel `DB::select` with bindings; ORMs that eager-load names per row are replaced by this one statement.

## Verify

- [ ] `[M]` No report handler awaits a query inside a loop over rows, days or statuses.
- [ ] `[M]` Test: the total equals the sum of all products' sales even when more than 100 products sold.
- [ ] `[S]` `EXPLAIN (ANALYZE, BUFFERS)` on the production-sized seed shows the filter served by an index, `Batches: 1` and no `Disk` sort; attached to the PR.
- [ ] `[S]` Test: three parallel calls for one tenant → two succeed, one gets `429 OPERATIONS_LIMIT`.
- [ ] `[A]` Closed months are read from the summary table and match the live query for the same month.

## Pitfalls

- **Joining names before `GROUP BY`** → millions of wide rows sorted and hashed → aggregate, then join.
- **A query per status or per day over one table** → N scans of the same rows → `FILTER` in one pass.
- **Raising `work_mem` in `postgresql.conf` for one slow report** → every connection's sorts may use it and the server runs out of memory → `SET LOCAL` per report.
- **`Number(Row.SalesMinor)`** → silent precision loss past 2^53 → `BigInt`.

## Related

`quality/performance/full-table-scans.md` · `backend/reporting/report-definitions.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/read-replicas-warehouse.md` · `quality/performance/indexing-strategy.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `backend/data/money.md`
