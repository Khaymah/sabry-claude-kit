# Full table scans in filters and reports

- **Situation:** a report or filter by day or month that is slow, `WHERE date("CreatedAt") = …`, "sales of today" in Cairo time, `ILIKE`, `OR` across columns, `NOT IN`, a report run over years of data, a report that takes the database down at month end.
- **Skip when:** the table is small by nature (< ~10k rows). Choosing indexes: `quality/performance/indexing-strategy.md`. Pre-aggregated numbers: `backend/reporting/dashboards-kpis.md`. Text search: `backend/data/search.md`.
- **Decision:** every filter is written so an index can serve it: no function or cast on the indexed column, date filters are the half-open UTC range from the tenant's local days built by `DayBounds` (`backend/data/time-zones.md`, the same rule as `backend/api/filters-sorting.md`), `OR` across columns becomes `UNION ALL` of indexed paths, and report endpoints cap the date range (366 days by default) and run under a per-transaction `statement_timeout`, so no single request can scan a 10M-row table. Caps, timeouts and codes are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every filter and report on tables that grow |
| Standard | Production; reports over orders, movements, logs |
| Advanced | Tables past ~50M rows, append-only history |

## Rules

### Minimum — always, never cut

- Never wrap an indexed column in a function or cast in `WHERE`: no `date("CreatedAt")`, `"CreatedAt"::date`, `to_char(…)`, `extract(month …)`, `lower("Email")` without a matching expression index.
- Day and month filters are `"CreatedAt" >= $Start AND "CreatedAt" < $End`, with `Start` the local midnight of `From` and `End` the local midnight after `To` in the tenant's zone (`DayBounds`, `backend/data/time-zones.md`; `To` is inclusive as a day); never a fixed `+02:00`.
- Report inputs are validated at the edge: `From` and `To` are `YYYY-MM-DD`, `From ≤ To`, span ≤ 366 days (default when the project has none) → `400 VALIDATION_FAILED` otherwise.
- Every report query carries the tenant filter, and filters by `BranchId` only after loading the branch through the tenant filter (another tenant's branch → `404`).
- Interactive report queries run with `SET LOCAL statement_timeout = '15s'`, below the report role's 60 s ceiling for exports (`backend/reporting/read-replicas-warehouse.md`); a cancelled query (`57014`) returns `503 REPORT_TIMEOUT` (default code when the project has none), never a bare `500`.
- `NOT IN (subquery)` becomes `NOT EXISTS`: faster anti-join and correct with `NULL`s.

### Standard — adds

- `OR` across different columns: each side indexed (the planner can `BitmapOr`), or rewritten as `UNION ALL` of two indexed queries.
- Parameters match column types: a `text` phone column is compared with a string, a `uuid` with a uuid; a mismatched cast in raw SQL disables the index.
- Leading-wildcard search (`ILIKE '%x%'`) only with a trigram index and a minimum of 3 characters.
- `count(DISTINCT …)` over months of data comes from summary tables, not live scans.
- Reports read from the replica (`backend/reporting/read-replicas-warehouse.md`) once measured load justifies it.
- Same report requested again with the same parameters within 60 s is served from cache, keyed by tenant + parameters.

### Advanced — adds

- BRIN index on the timestamp of append-only tables past ~50M rows; partition by month (`devops/postgres-ops.md`).
- CI runs `EXPLAIN` of every report query on a seeded 1M-row dataset and fails on `Seq Scan` of a large table.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `WHERE date("CreatedAt" AT TIME ZONE 'Africa/Cairo') = '2026-12-01'` on 8M orders | `Seq Scan`, ~3 s; rewritten as a UTC range from Cairo midnight to the next Cairo midnight → `Index Scan` on `(TenantId, CreatedAt)`, ~15 ms |
| A Cairo day at a DST switch (23 or 25 hours long) | Start and end computed from local midnights by the timezone database; the range is 23 or 25 hours, never a fixed 24 |
| Sale at 23:30 Cairo time on 30 November | Counted on 30 November, although its UTC date may differ |
| Report from 2020-01-01 to 2026-12-31 | `400 VALIDATION_FAILED` (span > 366 days); multi-year views come from monthly summaries |
| `To` before `From`, or `From=2026-02-30` | `400 VALIDATION_FAILED` |
| `WHERE "CustomerId" = $1 OR "Phone" = $2` | Both columns indexed → `BitmapOr`; otherwise `UNION ALL` of two indexed queries |
| `NOT IN (SELECT "OrderId" FROM "Refunds")` where one `OrderId` is `NULL` | Returns no rows and scans; `NOT EXISTS` returns the right rows with an anti-join |
| Cross-tenant: tenant A passes tenant B's `BranchId` | Branch lookup with tenant A's id finds nothing → `404`; the report never runs |
| Query passes the 15 s timeout | Cancelled by Postgres (`57014`) → `503 REPORT_TIMEOUT`; the screen suggests a narrower range |
| Data at 100×: 300M stock movements, report by month | B-tree `(TenantId, CreatedAt)` reads only that tenant's month; monthly partitions prune the other months; BRIN on `CreatedAt` (a few MB) only for cross-tenant scans; plan checked on a 100× seed |
| Twice / parallel: the owner clicks "Run" five times | The same key is cached for 60 s and coalesced in flight; one query runs |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((S) => !Number.isNaN(Date.parse(`${S}T00:00:00Z`)) && new Date(`${S}T00:00:00Z`).toISOString().startsWith(S))
export const SalesReportQuery = z.object({ From: Day, To: Day, BranchId: z.string().uuid().optional() })
  .refine((Q) => Q.From <= Q.To, "FROM_AFTER_TO")
  .refine((Q) => (Date.parse(Q.To) - Date.parse(Q.From)) / 86_400_000 < 366, "RANGE_TOO_LARGE")

export async function SalesByDay(TenantId: string, Zone: string, Q: z.infer<typeof SalesReportQuery>) {
  if (Q.BranchId) {
    const Branch = await db.query.Branches.findFirst({ columns: { Id: true }, where: and(eq(Branches.TenantId, TenantId), eq(Branches.Id, Q.BranchId)) })
    if (!Branch) throw new AppError("BRANCH_NOT_FOUND", 404)
  }
  const { Start } = DayBounds(Q.From, Zone)
  const { End } = DayBounds(Q.To, Zone)
  try {
    return await db.transaction(async (Tx) => {
      await Tx.execute(sql`SET LOCAL statement_timeout = '15s'`)
      return Tx.select({
        Day: sql<string>`to_char(${Orders.PaidAt} AT TIME ZONE ${Zone}, 'YYYY-MM-DD')`,
        TotalMinor: sql<string>`sum(${Orders.TotalMinor})::text`,
      })
        .from(Orders)
        .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Status, "Paid"), gte(Orders.PaidAt, Start), lt(Orders.PaidAt, End), Q.BranchId ? eq(Orders.BranchId, Q.BranchId) : undefined))
        .groupBy(sql`1`)
        .orderBy(sql`1`)
    })
  } catch (Err) {
    if (PgCode(Err) === "57014") throw new AppError("REPORT_TIMEOUT", 503)
    throw Err
  }
}
```

Functions in `SELECT` and `GROUP BY` are fine; only the `WHERE` must leave `PaidAt` bare. An index `(TenantId, Status, PaidAt)` serves it. `PgCode` is the shared helper of `backend/data/advisory-locks.md` (`cause.errno ?? cause.code ?? code`: Drizzle 0.44+ wraps driver errors, Bun SQL puts the SQLSTATE on `errno`). `Zone` comes from the tenant row, not the request. The route wraps the call in `Cached` from `quality/performance/cache-stampede.md` with the key `v1:t:<TenantId>:sales:<From>:<To>:<BranchId>` and a 60 s fresh time, so repeated clicks share one query. `DayBounds` is the helper from `backend/data/time-zones.md`: Postgres turns each local midnight into an instant with the time zone database, so DST days are 23 or 25 hours.

Other stacks: Prisma `gte`/`lt` on the column with the range computed by a time zone library (`date-fns-tz` `fromZonedTime`); Laravel `whereBetween` with Carbon local midnights converted to UTC (never `whereDate`, which wraps the column).

## Verify

- [ ] `[M]` `grep -rnE "date\(|::date|to_char\(|extract\(" src/**/*.ts` finds none inside `where(`.
- [ ] `[M]` `EXPLAIN (ANALYZE, BUFFERS)` of `SalesByDay` for one month on an 8M-row seed: `Index Scan`, under 50 ms; recorded in the PR.
- [ ] `[M]` Test: an order paid at 2026-11-30 21:30 UTC (23:30 Cairo) appears on 30 November; a range of 367 days returns 400; tenant B's `BranchId` returns 404.
- [ ] `[S]` A query forced past the timeout (`pg_sleep` in a test) returns 503 `REPORT_TIMEOUT`.
- [ ] `[A]` CI plan check on the 1M seed passes for every report query.

## Pitfalls

- **`whereDate` / `date(col)` for "today"** → full scan and the UTC day instead of the Cairo day → local-midnight range.
- **Unbounded report ranges** → one click scans years of rows on the primary → cap and timeout.
- **`NOT IN` with a nullable subquery** → empty results and slow plans → `NOT EXISTS`.

## Related

`backend/data/time-zones.md` · `backend/api/filters-sorting.md` · `quality/performance/indexing-strategy.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/report-definitions.md` · `backend/reporting/read-replicas-warehouse.md` · `backend/data/search.md`
