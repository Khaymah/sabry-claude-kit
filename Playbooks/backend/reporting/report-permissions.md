# Report permissions and aggregate leaks

- **Situation:** who may see which report, "the branch manager should see only his branch's numbers", cost and profit columns hidden from staff, salary or HR reports, "company average" next to a branch's figure, a total that reveals someone's salary, drill-down from a chart into records.
- **Skip when:** one admin sees everything and no report contains people-level or cost data. Row scoping itself is in `backend/auth/scoped-access.md`; this file adds what aggregation changes.
- **Decision:** a report is allowed by its own permission, its rows are filtered by tenant and scope before any aggregation, sensitive columns are removed by column permissions on the server (screen, API, export and schedule alike), and aggregates over people (salary, performance, health) below a minimum group size are suppressed together with a complementary cell, so nothing hidden can be derived from a total.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Report permission + scope filter before aggregation + server-side column removal |
| Standard | People-level or cost data, benchmarks, drill-downs, scheduled reports, cached reports |
| Advanced | Cross-tenant benchmarks, a reporting database with per-role views or RLS |

## Rules

### Minimum — always, never cut

- Each report has its own permission (`Reports.Sales.View`), checked on the screen route, the data API, the export and the schedule (`backend/auth/rbac.md`). Access to orders does not imply access to the sales report, and the reverse.
- Filter, then aggregate: tenant and scope conditions sit in the `WHERE` of the aggregate query; a total is never "company total minus others" (`backend/auth/scoped-access.md`).
- Sensitive columns (cost, margin, profit, salary, customer phone) are dropped from the `SELECT` when the caller lacks the column permission; the API omits the field, never sends it for the UI to hide.
- Drill-down from a chart or total opens a request validated by the same scope: an id outside it is `404`.
- Filter options (branch list, staff list, customer autocomplete) come from the caller's scope; a dropdown never lists branches the user can't open.
- Report cache keys include `TenantId`, the scope hash and the caller's column-permission set (`backend/reliability/caching.md`).
- Cross-tenant reports exist only on platform-admin endpoints with their own role, never as a flag on tenant endpoints (`backend/data/multi-tenancy.md`).

### Standard — adds

- People-level aggregates (salary, commission, absence, performance score): groups below k people (default k = 5 when the owner or the client's HR policy has none) show `<k` ("<5") and no value; if exactly one cell in a breakdown is suppressed, the next smallest is suppressed too, so the total can't reveal it.
- The k rule applies to the filtered result, so narrowing filters (branch + role + month) can't isolate one person.
- People-level reports offer fixed dimensions only (department, branch, role, month); no employee-id filter or "exclude person" option, because two results that each pass k can still be subtracted to reveal one person.
- A benchmark next to a scoped figure ("company average") is a separate precomputed aggregate behind its own permission (`Reports.Benchmark.View`), with no breakdown by other branches.
- Rankings across the company show only the caller's position ("3rd of 12 branches") unless the caller may see all branches.
- "Others" in a pie or top-N chart is computed inside the caller's scope.
- Scheduled reports re-check each recipient's report, column and scope permissions at send time (`backend/reporting/scheduled-reports.md`).
- Running a sensitive report (salaries, customer personal data) writes an audit row with the filters (`backend/data/audit-log.md`).

### Advanced — adds

- A reporting role with RLS on `TenantId` and scope, so a forgotten condition returns nothing.
- Cross-tenant benchmarks ("stores like yours") only for buckets of at least 10 tenants, never named, figures rounded.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Branch manager sends `BranchId` of another branch | Empty rows and zero totals (or `404`), the same response as a branch with no sales; no "forbidden branch" message that confirms it exists |
| Average salary by department, one department has 2 people | That cell shows "<5"; the next smallest department is suppressed too; the grand total stays |
| Filter narrowed to one role in one branch with 1 employee | Suppressed by the same k rule |
| Staff without `Reports.ViewCost` exports the product report | The file has no cost or margin columns at all |
| Admin's cached report and a manager requesting the same filters | Different cache keys; the manager never gets the admin's rows |
| Drill-down link to an order of another branch | `404` |
| Pie chart "Others" slice for a manager | Sum of his own remaining branches' rows, not company minus his top branches |
| Report permission revoked while a schedule exists | Next run skips that recipient with reason `Forbidden` |
| User's scope changed while a long report is running | That run uses the scope at its start; the next request uses the new scope (scope version bump) |
| Old rows: reports cached before column permissions existed | Cache key version bumped on deploy so old entries are never served |
| Data at 100×: 50M sale lines, 100k products | Keyset pages of at most 500 products on `ProductId`; index `Sales (TenantId, SoldAt, BranchId)` keeps the scan to the date range; ranges past 366 days → `400` or the daily summary |
| Data at 100×: user with 300 of 500 branches | Scope applied by a join on `UserScopes`, not a 300-item `IN` list; suppression runs on the grouped result, not per row |
| Twice / parallel: two requests whose groups differ by one person (differencing) | Not possible through the API: people reports have no person-level filter; each fixed group is checked against k on its own |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SENSITIVE_COLUMNS: Record<string, string> = { CostMinor: "Reports.ViewCost", MarginMinor: "Reports.ViewCost" }

export function ProductReportColumns(Can: (Permission: string) => boolean) {
  const All = {
    ProductId: Sales.ProductId,
    Quantity: sql<number>`sum(${Sales.Quantity})::int`,
    RevenueMinor: sql<string>`sum(${Sales.TotalMinor})::text`,
    CostMinor: sql<string>`sum(${Sales.CostMinor})::text`,
    MarginMinor: sql<string>`sum(${Sales.TotalMinor} - ${Sales.CostMinor})::text`,
  }
  return Object.fromEntries(Object.entries(All).filter(([Key]) => !SENSITIVE_COLUMNS[Key] || Can(SENSITIVE_COLUMNS[Key])))
}

export function SuppressSmallGroups<T extends { Headcount: number }>(Rows: T[], K: number) {
  const Hidden = new Set(Rows.filter((R) => R.Headcount < K))
  if (Hidden.size === 1 && Rows.length > 1) {
    const Next = Rows.filter((R) => !Hidden.has(R)).sort((A, B) => A.Headcount - B.Headcount)[0]
    if (Next) Hidden.add(Next)
  }
  return Rows.map((R) => (Hidden.has(R) ? { Group: R, Suppressed: true as const } : { Group: R, Suppressed: false as const }))
}

app.get("/reports/products", Require("Reports.Products.View"), async (c) => {
  const Filter = ProductReportFilterSchema.parse(c.req.query())
  const Rows = await db.select(ProductReportColumns(c.get("Can")))
    .from(Sales)
    .where(and(InScope(Sales, c.get("Scope"), Filter.BranchIds), gte(Sales.SoldAt, Filter.Start), lt(Sales.SoldAt, Filter.End), Filter.After ? gt(Sales.ProductId, Filter.After) : undefined))
    .groupBy(Sales.ProductId)
    .orderBy(Sales.ProductId)
    .limit(Filter.PageSize)
  return c.json({ Data: Rows, NextCursor: Rows.length === Filter.PageSize ? Rows[Rows.length - 1].ProductId : null })
})
```

`ProductReportFilterSchema` caps the range (366 days), `PageSize` (1 to 500, default 100) and the number of `BranchIds` (200); a bad value is `400`, never a full scan. The response shaper for suppressed groups returns only the group key and `"<k"` (`"<5"` by default), never the value. Other stacks: a Laravel API Resource with `$this->when($user->can('Reports.ViewCost'), …)`; a BI tool's row-level security plus column-level permissions.

## Verify

- [ ] `[M]` A user without the report permission gets `403` on the screen, API, export and schedule creation.
- [ ] `[M]` Without `Reports.ViewCost`, the JSON and the export contain no `CostMinor` or `MarginMinor` key.
- [ ] `[M]` A foreign `BranchId` in the filter returns zero totals and no foreign rows.
- [ ] `[S]` A department of 2 is suppressed along with one more cell, and the total cannot reveal either.
- [ ] `[S]` Admin and manager requests with the same filters hit different cache keys.
- [ ] `[A]` Removing the scope condition from one report query in a test still returns nothing foreign (RLS).

## Pitfalls

- **Hiding columns in the UI only** → cost price visible in the network tab and exports → drop from the `SELECT`.
- **Suppressing one small cell next to a total** → the hidden value is total minus the rest → complementary suppression.
- **Benchmarks computed from other branches' rows in the caller's request** → one filter tweak exposes a branch → precomputed aggregate behind its own permission.
- **Report cache keyed by filters only** → one role's numbers served to another → scope and permissions in the key.

## Related

`backend/auth/scoped-access.md` · `backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `backend/reliability/caching.md` · `backend/reporting/scheduled-reports.md` · `security/personal-data.md`
