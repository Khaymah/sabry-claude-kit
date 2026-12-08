# Drill-down from a number to its rows

- **Situation:** click a number in a report, chart bar or KPI tile and see the orders behind it, month → day → orders, "the drill-down list doesn't add up to the number I clicked", drill on the "Other" slice or the "(no branch)" row, drill links shared by URL.
- **Skip when:** only the frontend navigation is in question (`frontend/charts-dashboards-ui.md`); ledger drill from a trial balance (`domains/accounting/trial-balance-reports.md`); people-level aggregates are suppressed and have no drill (`backend/reporting/report-permissions.md`).
- **Decision:** a drill request is the parent report's validated filter object plus the clicked cell's dimension values as typed, allow-listed parameters, run through the same metric `Where` builder and scope helper as the parent; it returns keyset-paginated rows and, on the first page, the total of all matching rows, which equals the clicked number when both are read at the same `AsOf`, and the response says which data each side came from when they differ. Parameter names and codes are defaults when the project has none; the shared filter builder and the scope check are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Drill from a live report to its rows |
| Standard | Drill from summary-backed tiles, "Other" and null groups, distinct-count cells, shareable URLs |
| Advanced | Drill from published snapshots of closed periods into stored detail rows |

## Rules

### Minimum — always, never cut

- The drill endpoint rebuilds the parent filter from the same schema (`TReportFilter`) and adds one condition per clicked dimension; it never accepts a SQL fragment, a column name or a server-signed blob it trusts without re-validating.
- Every dimension value is checked against the caller's scope: a `BranchId` outside it, or of another tenant, → `404 BRANCH_NOT_FOUND` (`backend/auth/scoped-access.md`).
- A null group is drilled with an explicit marker (`Branch=none` → `BranchId IS NULL`); an omitted dimension means "all", never "null".
- The rows use the metric's own date column, statuses and value expression (`backend/reporting/report-definitions.md`), so the drilled total is the same sum as the cell.
- Keyset pagination on `(DateColumn, Id)`, `Limit` at most 100 (`backend/api/pagination.md`); no `OFFSET` on large cells.
- The total is computed on the first page only (`Cursor` absent) in the same `REPEATABLE READ` transaction as that page, and returned with `AsOf`.
- Row columns follow the caller's column permissions; drill never shows cost or phone the report itself hides.

### Standard — adds

- "Other" is drilled as `NOT IN` the top-N ids the parent returned, sent explicitly (at most 20 uuids, each validated), so the slice does not change if the ranking moved.
- A distinct-count cell ("17 customers") drills to the 17 distinct units, not their 19 orders.
- A cell read from a summary table carries the summary's `AsOf`; the drill reads source rows live and, when the source changed after that `AsOf`, returns `SourceNewerThanSummary: true` so the screen offers a refresh.
- Drill parameters live in the URL (bookmarkable) and are re-validated on every request, including scope; an old link to a branch the user lost returns `404`.
- Drilling into personal data writes an audit row (`backend/data/audit-log.md`).

### Advanced — adds

- Closed-period snapshots store their detail rows (`backend/reporting/report-snapshots.md`); drilling a snapshot cell reads those, never live rows that changed since.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Clicked "(no branch)" row | `Branch=none` → only rows with `BranchId IS NULL`; total equals that row |
| Clicked "Other" slice after top 5 | `NOT IN` the 5 ids sent by the client, inside the caller's scope; rows with no branch are not in it (they are the "(no branch)" slice); total equals the slice |
| Tile from the summary shows 1,250.00; a refund posted after its `AsOf` | Drill total 1,240.00 with both `AsOf` values and `SourceNewerThanSummary: true`; never silently different |
| "Unique customers = 17" cell | 17 customer rows, not the orders behind them |
| Manager edits the URL to another branch or another tenant's branch id | `404 BRANCH_NOT_FOUND`, the same response for both |
| Drill into "March" during the month the clocks change in Cairo | Bounds from `DayBounds` of 1 March and 1 April in the tenant zone; rows match the cell exactly |
| `Limit=10000`; a malformed or tampered cursor | `400 VALIDATION_FAILED`; `400 INVALID_CURSOR` (`backend/api/pagination.md`) |
| Old orders with `PaidAt` NULL | Excluded by the metric's `Where` and so by the drill; a metric that needs them backfills `PaidAt` in a migration, so the keyset column is never NULL and drill and cell still agree |
| Data at 100×: a cell with 2M orders | Pages of 100 by keyset on index `(TenantId, PaidAt, Id)`; the total is one aggregate on the same filter, run once on page 1 |
| Twice / parallel: orders inserted between page 1 and page 2 | Keyset never repeats or skips rows already shown; the total stays the page-1 value with its `AsOf` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const DrillQuery = ReportFilterSchema.extend({
  Branch: z.union([z.string().uuid(), z.literal("none")]).optional(),
  Day: z.string().date().optional(),
  ExcludeBranchIds: z.array(z.string().uuid()).max(20).optional(),
  Cursor: z.string().max(200).optional(),
  Limit: z.coerce.number().int().min(1).max(100).default(50),
})

export async function DrillPaidSales(Actor: TActor, Q: z.infer<typeof DrillQuery>, Zone: string) {
  if (Q.Branch && Q.Branch !== "none" && !(await BranchInScope(Actor, Q.Branch))) throw new AppError("BRANCH_NOT_FOUND", 404)
  const F = BuildReportFilter(Actor, Q, Zone)
  const Where = and(
    PaidSales.Where(F),
    Q.Branch === "none" ? isNull(Orders.BranchId) : Q.Branch ? eq(Orders.BranchId, Q.Branch) : undefined,
    Q.Day ? and(gte(Orders.PaidAt, DayBounds(Q.Day, Zone).Start), lt(Orders.PaidAt, DayBounds(Q.Day, Zone).End)) : undefined,
    Q.ExcludeBranchIds?.length ? notInArray(Orders.BranchId, Q.ExcludeBranchIds) : undefined,
  )
  const After = Q.Cursor ? DecodeCursor(Q.Cursor) : null
  return ReportDb.transaction(async (Tx) => {
    const Rows = await Tx.select({ Id: Orders.Id, Number: Orders.Number, PaidAt: Orders.PaidAt, Currency: Orders.Currency, NetMinor: sql<string>`(${Orders.TotalMinor} - ${Orders.TaxMinor})::text` })
      .from(Orders)
      .where(and(Where, After ? or(gt(Orders.PaidAt, After.PaidAt), and(eq(Orders.PaidAt, After.PaidAt), gt(Orders.Id, After.Id))) : undefined))
      .orderBy(asc(Orders.PaidAt), asc(Orders.Id))
      .limit(Q.Limit + 1)
    const Totals = After ? null : await Tx.select({ Currency: Orders.Currency, Count: sql<number>`count(*)::int`, ValueMinor: PaidSales.ValueMinor }).from(Orders).where(Where).groupBy(Orders.Currency)
    const Page = Rows.slice(0, Q.Limit)
    return { Rows: Page, NextCursor: Rows.length > Q.Limit ? EncodeCursor(Page.at(-1)!) : null, Totals, AsOf: new Date() }
  }, { isolationLevel: "repeatable read", accessMode: "read only" })
}
```

`BranchInScope` reads the branch through the tenant filter and the caller's scope, so a foreign id and an out-of-scope id give the same `404`. `BuildReportFilter` is the parent report's own builder: tenant, scope, statuses and range come from it, never from the drill request. A day drill must sit inside the parent range; `ReportFilterSchema` refuses one outside it. `notInArray` with an empty list is skipped by the `length` check; `NULL NOT IN (…)` is never true, which keeps no-branch rows out of "Other". `DecodeCursor` follows `backend/api/pagination.md` (`400 INVALID_CURSOR`), and `PaidAt` is `timestamptz(3)` so the cursor's JS `Date` round-trips exactly; with microsecond columns, carry the value as text and compare with `::timestamptz`, or rows inside the last millisecond repeat.

Other stacks: the same pattern in Prisma (`where` object reused from the report) or Laravel query scopes shared by the report and its drill.

## Verify

- [ ] `[M]` For every cell of a fixture report, the drill total equals the cell value.
- [ ] `[M]` A drill URL with another branch's id returns `404`.
- [ ] `[S]` The "(no branch)" and "Other" drills sum to their slices.
- [ ] `[S]` A tile drilled after a later refund shows `SourceNewerThanSummary`.
- [ ] `[A]` Drilling a closed-period snapshot cell shows the stored rows even after an order in that period changes.

## Pitfalls

- **Drill with its own hand-written filter** → list doesn't add up to the number → the parent's filter builder.
- **Omitted dimension treated as null** → "(no branch)" drill returns everything → explicit `none` marker.
- **Recomputing the top N on drill** → "Other" changes under the user → send the excluded ids.
- **Count query on every page** → slow paging on large cells → total on page 1 only.

## Related

`backend/reporting/report-definitions.md` · `backend/reporting/report-permissions.md` · `backend/reporting/pivot-tables.md` · `backend/api/pagination.md` · `frontend/charts-dashboards-ui.md` · `backend/reporting/report-snapshots.md`
