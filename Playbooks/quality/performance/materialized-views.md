# Materialized views

- **Situation:** "make the report a materialized view", a heavy aggregate (sales per product per month, stock valuation, leaderboard) read often and allowed to be minutes old, `REFRESH MATERIALIZED VIEW` blocking readers, refresh overlapping itself, materialized views with RLS.
- **Skip when:** the numbers must include the last second's writes (query live, indexed), or recompute takes more than ~1 minute or must be incremental per dirty day: use a summary table (`backend/reporting/dashboards-kpis.md`). Replica-based reporting: `backend/reporting/read-replicas-warehouse.md`.
- **Decision:** a materialized view is used only for a read model that can be fully recomputed in under ~1 minute and may be stale by its refresh interval; it is refreshed `CONCURRENTLY` (with a unique index) by one scheduled job under an advisory lock, read only through a helper that always filters by tenant (RLS does not apply to materialized views), and every response returns its `AsOf`. Intervals and thresholds are defaults when the project has its own; the tenant filter on every read is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One heavy report read many times a day, small enough to refresh in seconds |
| Standard | Production: concurrent refresh, refresh log, staleness alert, tenant-scoped reads tested |
| Advanced | Refresh near its limit: split per period, or move to summary tables |

## Rules

### Minimum — always, never cut

- Every read of the view filters `"TenantId" = <session tenant>` through one helper; the view has an index leading with `TenantId`. Postgres has no row-level security on materialized views, so the helper is the guard.
- Filters from the request (branch, product, period) are validated at the edge and resolved through the tenant filter first: another tenant's `BranchId` → `404`.
- Refresh never runs on a request path; only the scheduled job refreshes.
- The view has a unique index on its natural key, so `REFRESH MATERIALIZED VIEW CONCURRENTLY` works; a plain refresh takes an `ACCESS EXCLUSIVE` lock and blocks every reader for its duration.
- One refresh at a time: `pg_try_advisory_xact_lock` in the refresh transaction; a run that doesn't get the lock exits.
- Responses carry `AsOf` (the last successful refresh time).

### Standard — adds

- Refresh interval ≥ 5 × measured refresh duration; the duration is logged per run in `ViewRefreshes(Name, StartedAt, FinishedAt, DurationMs)`.
- Alert when `AsOf` is older than 3 intervals.
- The refresh runs as the view's owner (only the owner may refresh), a dedicated role with `BYPASSRLS` and a higher `statement_timeout`; the app role only has `SELECT` on the view.
- Today's rows, when the screen needs them, come from a live indexed query unioned with the view (view holds up to yesterday, in the tenant's zone).
- Schema changes of a base column used by the view: create `<Name>V2`, switch reads, drop the old view; `ALTER TABLE` on a column the view depends on fails otherwise.

### Advanced — adds

- When refresh passes ~1 minute or the base table passes ~100M rows: summary tables with dirty-period recompute (`backend/reporting/dashboards-kpis.md`).
- Refresh on the replica is impossible (read-only); refresh on the primary off-peak, read on the replica.

## Edge cases

| Case | Expected behaviour |
|---|---|
| View over 20M order lines, refresh 40 s every 5 minutes | Reads by `(TenantId, Month)` under 10 ms; refresh is 13% of the interval |
| Refresh starts taking 6 minutes on a 5-minute schedule | The next run fails to get the advisory lock and exits; staleness alert fires; move to summary tables |
| Plain `REFRESH` (no `CONCURRENTLY`) during business hours | Every reader blocks for the 40 s; replaced by `CONCURRENTLY` with the unique index |
| `CONCURRENTLY` on a view without a unique index | Postgres refuses; the migration creates the unique index with the view |
| Order created 2 minutes ago missing from the report | Expected; the screen shows `AsOf`; if the owner needs it, the live "today" part is added |
| Base tables use `FORCE ROW LEVEL SECURITY`, refresh runs as the app role without `app.tenant_id` | The view fills with no rows or errors; refresh runs as the `BYPASSRLS` refresh role |
| Cross-tenant: tenant A asks for tenant B's `BranchId` | Branch looked up with tenant A's id → `404`; the view is never queried without `TenantId` |
| Date range `From > To` or longer than 24 months | `400 VALIDATION_FAILED` (default code when the project has none) |
| Data at 100×: base table of 2B rows | A full refresh (~70 min at 100× of the 40 s case) no longer fits the interval; recompute only dirty `(TenantId, Month)` pairs into a summary table; reads stay on the `(TenantId, Month)` index, under 10 ms |
| Twice / parallel: two app instances fire the refresh job at the same minute | The second `pg_try_advisory_xact_lock` returns false; one refresh runs |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE MATERIALIZED VIEW "ProductMonthlySales" AS
SELECT o."TenantId", l."ProductId",
       date_trunc('month', o."PaidAt" AT TIME ZONE t."TimeZone")::date AS "Month",
       sum(l."Quantity")::bigint AS "Quantity", sum(l."TotalMinor")::bigint AS "TotalMinor"
FROM "Orders" o
JOIN "OrderLines" l ON l."OrderId" = o."Id" AND l."TenantId" = o."TenantId"
JOIN "Tenants" t ON t."Id" = o."TenantId"
WHERE o."Status" = 'Paid'
GROUP BY 1, 2, 3;

CREATE UNIQUE INDEX "ProductMonthlySalesKey" ON "ProductMonthlySales" ("TenantId", "Month", "ProductId");
GRANT SELECT ON "ProductMonthlySales" TO app;
```

```ts
const REFRESH_LOCK = 81_001

export async function RefreshProductMonthlySales() {
  const StartedAt = new Date()
  const Ran = await RefreshDb.transaction(async (Tx) => {
    const [Lock] = await Tx.execute<{ Ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${REFRESH_LOCK}) AS "Ok"`)
    if (!Lock.Ok) return false
    await Tx.execute(sql`REFRESH MATERIALIZED VIEW CONCURRENTLY "ProductMonthlySales"`)
    await Tx.insert(ViewRefreshes).values({ Name: "ProductMonthlySales", StartedAt, FinishedAt: new Date(), DurationMs: Date.now() - StartedAt.getTime() })
    return true
  })
  if (!Ran) Logger.warn({ View: "ProductMonthlySales" }, "refresh skipped: previous run still active")
}

export async function ProductSales(TenantId: string, FromMonth: string, ToMonth: string, Limit: number) {
  const Rows = await db.select({ ProductId: ProductMonthlySales.ProductId, Month: ProductMonthlySales.Month, TotalMinor: ProductMonthlySales.TotalMinor })
    .from(ProductMonthlySales)
    .where(and(eq(ProductMonthlySales.TenantId, TenantId), gte(ProductMonthlySales.Month, FromMonth), lte(ProductMonthlySales.Month, ToMonth)))
    .orderBy(asc(ProductMonthlySales.Month), asc(ProductMonthlySales.ProductId))
    .limit(Math.min(Math.max(Limit, 1), 1_000))
  const [Last] = await db.select({ At: max(ViewRefreshes.FinishedAt) }).from(ViewRefreshes).where(eq(ViewRefreshes.Name, "ProductMonthlySales"))
  return { AsOf: Last?.At ?? null, Rows: Rows.map((R) => ({ ...R, TotalMinor: R.TotalMinor.toString() })) }
}
```

`ProductMonthlySales` is declared in Drizzle with `pgMaterializedView(...).existing()` so the migration SQL above stays the source. `RefreshDb` connects as the refresh role. The read is an index range on `ProductMonthlySalesKey` in its own order, capped at 1,000 rows per page (keyset on `(Month, ProductId)` for the next page). The month comes from each tenant's own time zone, so a sale at 00:30 Cairo time on the 1st lands in the new month.

Other stacks: Laravel/Rails run the same SQL from a scheduled command; Prisma reads the view as a model with `@@id`/`@@unique` matching the unique index.

## Verify

- [ ] `[M]` `grep -rn "ProductMonthlySales" src/` shows every read going through the helper with `TenantId`.
- [ ] `[M]` Test: tenant A's session never receives a row of tenant B from the view endpoint; tenant B's `BranchId` returns 404.
- [ ] `[S]` While a refresh runs, `SELECT` on the view returns within 50 ms (no lock wait in `pg_stat_activity`).
- [ ] `[S]` Refresh duration from `ViewRefreshes` is under 20% of the interval at current size; `EXPLAIN (ANALYZE, BUFFERS)` of the view's query attached.
- [ ] `[S]` Starting two refreshes at once: one logs "skipped".
- [ ] `[A]` Refresh time measured on a 10× seeded copy; the switch point to summary tables is written down.

## Pitfalls

- **Expecting RLS to protect the view** → every tenant's rows readable through a missed filter → tenant helper and a test.
- **Plain `REFRESH` on a schedule** → periodic stalls of every report → `CONCURRENTLY` with a unique index.
- **Refreshing after every write** → the whole aggregate recomputed per order → schedule, or summary tables.

## Related

`backend/reporting/dashboards-kpis.md` · `backend/reporting/report-definitions.md` · `backend/data/multi-tenancy.md` · `backend/data/time-zones.md` · `backend/reliability/background-jobs.md`
