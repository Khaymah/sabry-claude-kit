# Cohorts, retention and late data

- **Situation:** retention by signup or first-purchase month, "how many January customers still buy", repeat purchase rate, churn, customer lifetime value, active customers, numbers that change after late orders or imports arrive.
- **Skip when:** only totals per period are needed (`backend/reporting/report-definitions.md`); product analytics already lives in a third-party tool that owns these numbers.
- **Decision:** a customer's cohort is assigned once from a stored, immutable fact (`FirstPaidAt` → `CohortMonth` in the tenant's zone), "active" is one named metric, and cohort tables are recomputed by an idempotent job for every cohort and period that late or changed data touched; numbers are never patched incrementally, and older periods outside the recompute set stay as published.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A retention table computed on demand for one tenant with modest data |
| Standard | Stored cohort table, dirty-period recompute, refunds, imports of past orders |
| Advanced | Published monthly snapshots with revisions, event-based cohorts in a warehouse |

## Rules

### Minimum — always, never cut

- `Customers.FirstPaidAt timestamptz` and `CohortMonth date` are set in the same transaction as a paid order, with a relative update (`LEAST(COALESCE("FirstPaidAt", $1), $1)`), never read-then-write in JS.
- The cohort month is the calendar month of `FirstPaidAt` in the tenant's zone (`backend/data/time-zones.md`); period N = whole calendar months between the cohort month and the activity month.
- "Active in a period" has one definition in the metric module (default: at least one counted, non-cancelled order paid in the period); logins, carts or app opens are a different metric with a different name.
- Retention % = active members in period N ÷ cohort size; the cohort size is counted from `Customers` by `CohortMonth`, not from period 0's activity.
- Tenant and scope filters on every cohort query; a branch-scoped user sees cohorts built from his branches' orders only, labelled as such.
- A customer whose first order is later refunded stays in the cohort (default when the owner has no rule); the cohort never shrinks retroactively.

### Standard — adds

- `CohortActivity (TenantId, CohortMonth, PeriodIndex, ActiveCount, RevenueMinor, ComputedAt)` primary key `(TenantId, CohortMonth, PeriodIndex)`.
- A paid, refunded, cancelled or back-dated order writes `DirtyCohorts (TenantId, CohortMonth)` in the same transaction; a job recomputes those cohorts; a nightly job recomputes the last 3 cohorts as a safety net.
- Two named metrics, never one: `CohortNetRevenue` subtracts a refund in the original order's month (customer value), while `NetSales` in `backend/reporting/report-definitions.md` subtracts it on the refund date. Each screen labels which one it shows, so a difference between them is explained, not a bug.
- The current period is flagged `Partial` and never compared with complete periods in the same chart.
- Cohorts smaller than a noise threshold (default 20 customers) show counts but hide percentages. This is a statistical rule, separate from the privacy suppression of people-level aggregates (`backend/reporting/report-permissions.md`, k = 5), which still applies when a cohort report shows people data such as staff.
- Customer identity for guests is the normalised phone (E.164) or email; merging two customers keeps the earliest `FirstPaidAt` and marks both cohorts dirty.
- Churn is evaluated at a stated date with a stated window ("no order in 90 days as of 2026-12-01"), never an implicit "now" inside the query.

### Advanced — adds

- Monthly snapshots of the cohort table with a version; later recomputes show "revised" with the difference.
- Event cohorts (signup, feature first used) computed in the warehouse (`backend/reporting/read-replicas-warehouse.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| First paid order 1 Feb 00:30 Cairo (31 Jan 22:30 UTC) | Cohort February |
| Two first orders of one customer paid in parallel | Relative `LEAST` update: `FirstPaidAt` ends as the earlier time, whichever commits first |
| First order fully refunded, customer never returns | Stays in the cohort; inactive in later periods |
| Import of last year's orders adds older purchases | `FirstPaidAt` moves earlier via `LEAST`; old and new cohorts are both recomputed |
| Order back-dated by an admin from March to January | The customer's cohort is marked dirty and recomputed (activity moves from March to January); if January is now earlier than `FirstPaidAt`, `LEAST` moves the customer to the January cohort and both cohorts are recomputed |
| Customer erased on request | Anonymised row kept, so cohort sizes don't change; no personal data remains (`backend/data/data-retention.md`) |
| Current month in the table | Marked `Partial`; percentages shown with the marker |
| Cohort of 4 customers | Counts shown, percentages hidden (noise threshold 20 by default) |
| Tenant changes time zone | Cohorts are not silently shifted; a full recompute runs only when an admin requests it |
| Old rows: customers created before `FirstPaidAt` existed | Backfilled from `min(PaidAt)` in chunks by a migration job, then all cohorts recomputed |
| Data at 100×: 1M customers × 36 months | Only dirty cohorts recomputed; a recompute reads one cohort (about 30k customers) through `Customers (TenantId, CohortMonth)` and their orders through `Orders (TenantId, CustomerId, PaidAt)`; the screen reads at most 36 × 36 rows of `CohortActivity` |
| Branch-scoped user requests cohorts with another tenant's or an out-of-scope `BranchId` | Branch ids are checked against the session's scope; an unknown or foreign id → `404`; the range is capped at 60 cohort months (`400` beyond) |
| Twice / parallel: two recompute jobs for one tenant | Advisory lock per cohort in the transaction (pg-boss `singletonKey` dedupes only on a queue created with policy `singleton` or `stately`); delete-and-insert per cohort gives the same rows |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MarkFirstPaid(Tx: TTx, TenantId: string, CustomerId: string, PaidAt: Date, Zone: string) {
  const At = sql`${PaidAt.toISOString()}::timestamptz`
  const First = sql`LEAST(COALESCE(${Customers.FirstPaidAt}, ${At}), ${At})`
  await Tx.update(Customers)
    .set({ FirstPaidAt: First, CohortMonth: sql`date_trunc('month', ${First} AT TIME ZONE ${Zone})::date` })
    .where(and(eq(Customers.TenantId, TenantId), eq(Customers.Id, CustomerId)))
}

export async function RecomputeCohort(TenantId: string, CohortMonth: string, Zone: string) {
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`Cohort:${TenantId}:${CohortMonth}`}))`)
    await Tx.delete(CohortActivity).where(and(eq(CohortActivity.TenantId, TenantId), eq(CohortActivity.CohortMonth, CohortMonth)))
    await Tx.execute(sql`
      INSERT INTO "CohortActivity" ("TenantId", "CohortMonth", "PeriodIndex", "ActiveCount", "RevenueMinor", "ComputedAt")
      SELECT C."TenantId", C."CohortMonth",
        ((extract(year FROM P."Month") - extract(year FROM C."CohortMonth")) * 12 + extract(month FROM P."Month") - extract(month FROM C."CohortMonth"))::int,
        count(DISTINCT C."Id"), sum(O."TotalMinor" - O."RefundedMinor"), now()
      FROM "Customers" C
      JOIN "Orders" O ON O."TenantId" = C."TenantId" AND O."CustomerId" = C."Id"
      CROSS JOIN LATERAL (SELECT date_trunc('month', O."PaidAt" AT TIME ZONE ${Zone})::date AS "Month") P
      WHERE C."TenantId" = ${TenantId} AND C."CohortMonth" = ${CohortMonth}::date
        AND O."Status" IN ('Paid', 'Shipped', 'Delivered') AND O."IsDeleted" = false
      GROUP BY C."TenantId", C."CohortMonth", P."Month"`)
  })
}
```

`MarkFirstPaid` runs in the transaction that marks the order paid; both `SET` expressions read the old row, so they agree. `RevenueMinor` here is `CohortNetRevenue`: refunds are subtracted from the order they belong to, whatever month they happened in. Cohort size comes from `count(*)` on `Customers` grouped by `CohortMonth`. `RefundedMinor` is the order's refunded total kept by the refunds flow (`domains/billing/refunds.md`).

Other stacks: dbt models in a warehouse with the same definitions; pandas only for one-off analysis, never as the source of a published number.

## Verify

- [ ] `[M]` An order at 00:30 Cairo on the 1st puts a new customer in that month's cohort with `TZ=UTC`.
- [ ] `[M]` Retention % uses cohort size from `Customers`; a refunded first order doesn't change it.
- [ ] `[S]` Importing an older order moves `FirstPaidAt` earlier and both cohorts are recomputed.
- [ ] `[S]` Running the recompute twice in parallel leaves identical rows.
- [ ] `[A]` A revised cohort shows the published and the new value.

## Pitfalls

- **Cohort derived on the fly from `min(CreatedAt)` of any order** → cancelled orders and late imports reshuffle cohorts → stored `FirstPaidAt` from paid orders.
- **Incremental counters per cohort cell** → drift after refunds and retries → recompute dirty cohorts.
- **Comparing the current partial month with full months** → false drop in retention → `Partial` flag.
- **Percentages on tiny cohorts** → 100% one month, 0% the next → threshold.

## Related

`backend/reporting/report-definitions.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md` · `backend/reliability/background-jobs.md` · `backend/reporting/dashboards-kpis.md` · `backend/data/data-retention.md`
