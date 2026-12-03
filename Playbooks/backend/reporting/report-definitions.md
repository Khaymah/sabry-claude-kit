# Report definitions and totals

- **Situation:** a new report or KPI, "the sales number on the dashboard differs from the report", "the total row doesn't match the rows", "accounting says a different number", revenue, net sales, average order value, unique customers.
- **Skip when:** a plain list screen with no sums, counts or ratios.
- **Decision:** every metric has one named definition in code (rows, statuses, date column, amount column, refund rule, time zone) that every report, dashboard, export and scheduled report imports; the total is computed by the same query and filters as the rows (`GROUPING SETS` or the sum of the returned rows), never by a second query with its own filters.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few reports on one database, one currency |
| Standard | Reports used for money decisions, several screens showing the same number, refunds, branches |
| Advanced | Closed accounting periods, metric changes over time, reconciliation with an external ledger |

## Rules

### Minimum — always, never cut

- One module (`Reports/Metrics.ts`) holds each metric: the `WHERE` builder, the date column it is dated by (`PaidAt`, not `CreatedAt`, for sales), the counted statuses and the value expression. Report handlers never write their own status lists.
- Rows and total share one filter object built once from the validated request; a paginated table sends the total of all filtered rows, identical on every page.
- Every report query carries the tenant filter and the scope helper (`backend/data/multi-tenancy.md`, `backend/auth/scoped-access.md`); filter first, then aggregate.
- Date filters use the metric's own date column, half-open, in the tenant's zone (`backend/data/time-zones.md`).
- Money sums stay `bigint` minor units and go out in the project's wire type (`backend/data/money.md`); never `Number()` a sum.
- Report filters are an allow-list validated at the edge; the date range has a maximum (default 366 days when the project has none) → `400` beyond it.
- Amounts come from the stored order values (`TotalMinor`, `TaxMinor`), never recomputed from today's prices or rates.

### Standard — adds

- Each metric has a one-line human definition shown as a tooltip and in exports ("Net sales = paid orders minus refunds, dated by payment, excluding VAT").
- Refunds and returns count on their own date, as negatives in that period: this is the `NetSales` metric; a closed past period is not rewritten (the owner's rule wins). Cohort and customer-value reports use a different named metric, `CohortNetRevenue`, which attributes the refund to the original order (`backend/reporting/cohorts-metrics.md`); never mix the two in one table.
- Ratios are computed from summed numerator and denominator (`sum(Profit) / sum(Revenue)`), never as the average of row percentages; a zero denominator returns `null`, shown as "—".
- Distinct counts never add up: the total of "unique customers" is its own `count(DISTINCT …)`, not the sum of per-branch counts.
- Different currencies are never summed; the report groups by `Currency` and shows one total per currency.
- Group by ids, display names: a renamed product stays one row; a soft-deleted product still appears in past sales.
- A fixture test per metric with known rows and expected totals, including a refund in a later month, a cancelled order, a soft-deleted row, another tenant's row and an order at 00:30 Cairo.

### Advanced — adds

- Metric versions (`NetSales.v2`): a changed definition is a new key; exports record the version used.
- Closed periods: month close freezes the figures; later corrections appear as adjustments in the open period.
- A daily job compares report totals with the ledger or the accounting export and alerts on any difference (`domains/fintech/reconciliation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order created 31 Jan 23:30 Cairo, paid 1 Feb 00:10 Cairo | Sales (dated by `PaidAt`) count it in February; "orders created" counts it in January; both labels say which date they use |
| January order refunded in March | January unchanged; March net sales reduced by the refund (default when the owner has no rule) |
| Table page 3 of 40 with a total row | The total covers all filtered rows and is the same on every page |
| Unique customers: branch A 10, branch B 8, one customer bought in both | Total row shows 17, from its own distinct count |
| Average order value with zero orders | `null` / "—", never `NaN`, `Infinity` or a 500 |
| Margin per product averaged by the client | Not offered; the API returns the total margin as `sum(Profit) / sum(Revenue)` |
| Orders in EGP and USD in the same range | Two total rows, one per currency; no converted grand total unless a rate source is defined |
| Branch filter outside the user's scope | Empty rows and zero totals (or `404`), matching the scoped rows; no other branch leaks into the total |
| Date range of 5 years on the live tables | `400 REPORT_RANGE_TOO_LARGE` (default code), or served from a summary table (`backend/reporting/dashboards-kpis.md`) |
| Old rows: orders from before `PaidAt` existed (null) | Backfilled in a reviewed migration, or the metric's documented fallback (`CreatedAt` for status `Paid`) applies in one place |
| Data at 100×: 10M orders per tenant | Index `(TenantId, PaidAt)` and range filters on the raw column; long ranges read daily summaries built with the same metric |
| Twice / parallel: orders written while the report runs | Rows and total come from one statement (`GROUPING SETS`) or one `REPEATABLE READ` transaction, so they always agree |

## Example — Standard, Bun + Hono + Drizzle

The sample uses the owner's default statuses and wire types; keep the project's own.

```ts
const COUNTED_STATUSES = ["Paid", "Shipped", "Delivered"] as const

export const PaidSales = {
  Key: "PaidSales.v1",
  Where: (F: TReportFilter) => and(
    InScope(Orders, F.Scope, F.BranchIds),
    inArray(Orders.Status, [...COUNTED_STATUSES]),
    NotDeleted(Orders),
    gte(Orders.PaidAt, F.Start),
    lt(Orders.PaidAt, F.End),
  ),
  ValueMinor: sql<string>`coalesce(sum(${Orders.TotalMinor} - ${Orders.TaxMinor}), 0)::text`,
}

export async function SalesByBranch(F: TReportFilter) {
  const Result = await db.select({
    BranchId: Orders.BranchId,
    Currency: Orders.Currency,
    IsTotal: sql<boolean>`grouping(${Orders.BranchId}) = 1`,
    OrdersCount: sql<number>`count(*)::int`,
    Customers: sql<number>`count(DISTINCT ${Orders.CustomerId})::int`,
    SalesMinor: PaidSales.ValueMinor,
  })
    .from(Orders)
    .where(PaidSales.Where(F))
    .groupBy(sql`GROUPING SETS ((${Orders.Currency}, ${Orders.BranchId}), (${Orders.Currency}))`)
  return { Rows: Result.filter((R) => !R.IsTotal), Totals: Result.filter((R) => R.IsTotal) }
}
```

One statement returns the rows and one total per currency, so they cannot disagree, and the total's `Customers` is a real distinct count. `InScope` (from `backend/auth/scoped-access.md`) includes the tenant condition; `F.Start`/`F.End` come from `DayBounds` in the tenant's zone.

Other stacks: `ROLLUP` / `GROUPING SETS` work the same from Prisma `$queryRaw` or Laravel `DB::select`; in a BI tool, define the metric once in its semantic layer.

## Verify

- [ ] `[M]` `grep -rn "\"Paid\"" Src/Reports` shows status lists only in `Metrics.ts`.
- [ ] `[M]` For any filter, the sum of all pages' rows equals the total row.
- [ ] `[M]` A request with another tenant's or branch's id changes neither rows nor totals.
- [ ] `[S]` The fixture test covers the refund-in-later-month, cancelled, soft-deleted, other-tenant and 00:30-Cairo rows.
- [ ] `[S]` Dashboard tile and report screen show the same number for the same range.
- [ ] `[A]` The reconciliation job alerts when a report total differs from the ledger.

## Pitfalls

- **Total from a separate query with slightly different filters** → "the total doesn't match" tickets → one filter object, one statement.
- **Each screen with its own status list** → three numbers for "sales" → one metric module.
- **Summing per-group distinct counts** → inflated customer totals → distinct count on the total row.
- **Averaging percentages** → wrong margin → ratio of sums.

## Related

`backend/data/time-zones.md` · `backend/data/money.md` · `backend/auth/scoped-access.md` · `backend/reporting/report-permissions.md` · `backend/reporting/dashboards-kpis.md` · `quality/performance/query-performance.md`
