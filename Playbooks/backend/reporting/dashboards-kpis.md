# Dashboards and KPI tiles

- **Situation:** a home dashboard with sales today, this month, top products, charts per day, "the dashboard is slow", "the dashboard number differs from the report", KPI tiles for the owner or branch managers, "vs last week" comparisons.
- **Skip when:** an ops metrics dashboard (latency, errors, CPU): `quality/observability/metrics.md`.
- **Decision:** past days come from a daily summary table (per tenant, branch, local day, currency) that a job recomputes per dirty day from the source rows, and only "today" is queried live over a small indexed range; every tile returns its `AsOf` time and uses the same metric definition as the reports. Raw-history aggregation on every page view is never the design past the Minimum level.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small data (under ~1M rows per tenant) and tile p95 under 300 ms: live queries on indexes, `AsOf` shown |
| Standard | Measured slow tiles, long ranges, many tenants: summary tables + live today + short cache |
| Advanced | Cross-tenant owner dashboards, near-real-time tiles, a replica or warehouse (`backend/reporting/read-replicas-warehouse.md`) |

## Rules

### Minimum — always, never cut

- Every tile uses a metric from `backend/reporting/report-definitions.md`; the same range on the dashboard and the report shows the same number.
- Every tile response carries `AsOf` (when its data was computed) and the UI shows it.
- Tenant and scope filters on every tile query, summary or live (`backend/auth/scoped-access.md`); cache keys include `TenantId`, the scope hash and the filters.
- Tiles load independently; one failing tile shows its own error state, the rest render (`frontend/four-states.md`).
- "Today" starts at 00:00 in the tenant's zone (`backend/data/time-zones.md`).

### Standard — adds

- `DailySales (TenantId, BranchId, Day date, Currency, OrdersCount, SalesMinor, RefundsMinor, ComputedAt)`, primary key `(TenantId, BranchId, Day, Currency)`.
- Summaries are recomputed per `(TenantId, Day)` from source rows, never patched by `+= amount` from app code: recomputation fixes back-dated edits, refunds and retries by construction.
- A write that changes a counted row inserts `DirtyDays (TenantId, Day)` (unique) in the same transaction; a job drains it every minute. A nightly job also recomputes the last 3 days as a safety net.
- Tiles read summaries for complete days and add a live query for today only; ranges over 366 days read monthly rollups.
- Freshness target per tile (default ≤ 5 minutes); alert when the oldest dirty day is older than the target.
- Short cache (Redis or in-process, 60 s default) per `(TenantId, ScopeHash, Tile, Range)`; tiles are not invalidated per write, `AsOf` tells the truth. Tiles a person acts on immediately (cash in drawer, stock left) are live and not cached.
- "vs last week" compares the same elapsed window: today 00:00–10:00 against last week's same weekday 00:00–10:00, never against a full day.
- Distinct counts (active customers) are never summed across daily rows; a range's distinct count is its own query or rollup.

### Advanced — adds

- Owner dashboards across tenants run on a reporting role or replica, never through tenant endpoints.
- Materialized views refreshed `CONCURRENTLY` (needs a unique index) for heavy cross-cutting tiles.
- Server-sent events push "summary changed" so open dashboards refetch, instead of polling every few seconds.

## Edge cases

| Case | Expected behaviour |
|---|---|
| An order's `PaidAt` corrected to last Tuesday | Last Tuesday and the original day are marked dirty and recomputed; tiles match the source after the job |
| Refund today of an order from last month | Counted by the metric's refund rule (today's refunds by default); last month's summary unchanged |
| 00:05 Cairo (22:05 UTC the day before) | "Today" tile shows only the 5 minutes since local midnight |
| "vs yesterday" at 10:00 | Compared with yesterday 00:00–10:00 local |
| Summary job failing for 20 minutes | Tiles show the last `AsOf` with a stale marker after twice the freshness target; never silently wrong |
| Branch manager with 2 of 12 branches | Summary rows filtered by his branches; totals are sums of those rows only |
| Monthly unique customers | Its own distinct query or rollup, not the sum of daily distinct counts |
| New tenant with no orders | Zeros and an empty state, not an error |
| Old rows: years of history before summaries existed | A backfill job fills summaries month by month in chunks before tiles switch to them |
| Data at 100×: 10M orders per tenant | A year tile reads at most 366 rows per branch and currency; today's live query is an index range on `(TenantId, PaidAt)` |
| Tile request with `FromDay` 20 years back, in the future, or not a date | `400 VALIDATION_FAILED`; `FromDay` must be a valid date within 366 days before today (longer ranges go to the monthly rollup endpoint) |
| Twice / parallel: two recompute jobs for the same `(TenantId, Day)` | Advisory lock in the transaction (pg-boss `singletonKey` dedupes only on a queue with policy `singleton` or `stately`); delete and insert produce the same rows either way |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecomputeDailySales(TenantId: string, Day: string, Zone: string) {
  const { Start, End } = DayBounds(Day, Zone)
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`DailySales:${TenantId}:${Day}`}))`)
    await Tx.delete(DailySales).where(and(eq(DailySales.TenantId, TenantId), eq(DailySales.Day, Day)))
    await Tx.execute(sql`
      INSERT INTO "DailySales" ("TenantId", "BranchId", "Day", "Currency", "OrdersCount", "SalesMinor", "RefundsMinor", "ComputedAt")
      SELECT "TenantId", "BranchId", ${Day}::date, "Currency", sum("N"), sum("Sales"), sum("Refunds"), now()
      FROM (
        SELECT "TenantId", "BranchId", "Currency", count(*) AS "N", sum("TotalMinor" - "TaxMinor") AS "Sales", 0::numeric AS "Refunds"
        FROM "Orders"
        WHERE "TenantId" = ${TenantId} AND "PaidAt" >= ${Start} AND "PaidAt" < ${End}
          AND "Status" IN ('Paid', 'Shipped', 'Delivered') AND "IsDeleted" = false
        GROUP BY 1, 2, 3
        UNION ALL
        SELECT "TenantId", "BranchId", "Currency", 0, 0, sum("AmountMinor")
        FROM "Refunds"
        WHERE "TenantId" = ${TenantId} AND "Status" = 'Succeeded' AND "BranchId" IS NOT NULL
          AND "CreatedAt" >= ${Start} AND "CreatedAt" < ${End}
        GROUP BY 1, 2, 3
      ) AS S
      GROUP BY "TenantId", "BranchId", "Currency"`)
  })
}

export async function SalesTile(F: TReportFilter, Today: string, Zone: string) {
  const Past = await db.select({ Currency: DailySales.Currency, SalesMinor: sql<string>`sum(${DailySales.SalesMinor})::text`, AsOf: sql<Date>`min(${DailySales.ComputedAt})` })
    .from(DailySales)
    .where(and(InScope(DailySales, F.Scope, F.BranchIds), gte(DailySales.Day, F.FromDay), lt(DailySales.Day, Today)))
    .groupBy(DailySales.Currency)
  const { Start, End } = DayBounds(Today, Zone)
  const Live = await SalesByCurrency({ ...F, Start, End })
  return MergeByCurrency(Past, Live)
}
```

The status list mirrors `PaidSales` from the metric module; keep one source for it. `RefundsMinor` (default `0`) is filled by the same statement from the `Succeeded` `Refunds` rows (`domains/billing/refunds.md`) created that day, as the refunded amount including tax; a refund that succeeds later re-queues its creation day. Refunds with no branch belong to non-branch sales and stay out, like those sales. Counting them that day (`NetSales` counts refunds on the refund date, `backend/reporting/report-definitions.md`), so a refund marks its own day dirty, not the order's. `TReportFilter` is parsed at the edge: `FromDay` a real date, not after `Today`, at most 366 days back; `Scope` and `BranchIds` come from the session (`backend/auth/scoped-access.md`), never the query string. `MergeByCurrency` adds the two `bigint` sums per currency and returns `AsOf` as the older of the two.

Other stacks: the same summary table works with Prisma `$executeRaw`; Laravel jobs with `DB::transaction` and `pg_advisory_xact_lock`.

## Verify

- [ ] `[M]` Each tile returns `AsOf`; the dashboard and report agree for the same range.
- [ ] `[M]` A sale in a branch outside a branch-scoped user's scope leaves that user's tiles unchanged.
- [ ] `[S]` Editing an old order updates that day's summary within the freshness target.
- [ ] `[S]` Running the recompute twice in parallel leaves the same rows.
- [ ] `[S]` A year-range tile's query plan reads the summary table, not `Orders`.
- [ ] `[A]` Open dashboards refresh after a summary change without polling.

## Pitfalls

- **Incrementing summary counters from app code** → drift after retries and back-dated edits → recompute the day.
- **Caching without `AsOf`** → users trust stale numbers → show the time.
- **Comparing a partial today with a full yesterday** → every morning looks like a crash → same elapsed window.
- **Live `GROUP BY` over years of rows on each page view** → slow dashboard, load on the primary → summaries.

## Related

`backend/reporting/report-definitions.md` · `backend/reliability/caching.md` · `backend/data/time-zones.md` · `quality/performance/query-performance.md` · `backend/reporting/read-replicas-warehouse.md` · `frontend/four-states.md`
