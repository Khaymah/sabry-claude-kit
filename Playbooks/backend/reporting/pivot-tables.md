# Pivot tables

- **Situation:** "Excel-like pivot inside the app", the user picks rows (branch, product category), columns (month, channel) and values (sales, orders, margin), subtotals and grand totals, saved pivot views, "the subtotal doesn't match", "the pivot froze the browser".
- **Skip when:** a fixed report with known columns (`backend/reporting/report-definitions.md`); tenants build free reports in an embedded BI tool (`backend/reporting/embedded-analytics.md`).
- **Decision:** a pivot request names dimensions and measures only from the report's allow-list (each mapped in code to one SQL expression, measures to the metric module), and the server returns every cell, subtotal and grand total from one `GROUP BY … ROLLUP / CUBE` statement with the tenant and scope filter, as long-format cells flagged by `grouping()`; the result is capped before it leaves the database, and the client only lays cells out, never re-aggregates. Limits and codes are defaults when the project has none; the allow-list, scope filter and server-side totals are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One pivot screen on one fact table, a few dimensions |
| Standard | Several fact tables, saved views, top-N with "Other", export, caching |
| Advanced | Long ranges from summary tables, many concurrent users, a warehouse |

## Rules

### Minimum — always, never cut

- Dimensions and measures are enum values validated at the edge; a request never names a column, function or SQL fragment (`backend/api/filters-sorting.md`).
- At most 2 row dimensions, 1 column dimension and 4 measures (default); column dimensions only from a low-cardinality list (month, channel, status, branch), never customer or product.
- Each measure declares how it totals: additive (`sum`, `count`) or non-additive (distinct count, ratio, average). Every subtotal comes from the database's grouping set; the client never sums child cells.
- Ratios are `sum(numerator) / sum(denominator)` at every level, never the average of child percentages; a zero denominator → `null`.
- `Currency` is always a grouping key when more than one currency exists; there is no cross-currency total.
- `grouping()` flags tell a subtotal row from a row whose value is genuinely `NULL` ("no branch"); the two are labelled differently.
- The query fetches at most `MaxCells + 1` rows (default 10,000 cells); more → `400 PIVOT_TOO_LARGE` with "remove a dimension or narrow the range".
- Tenant and scope filter in the `WHERE` before grouping (`backend/auth/scoped-access.md`); cost and margin measures require the column permission (`backend/reporting/report-permissions.md`).
- Date dimensions bucket by the tenant's local day, week or month; the range is at most 366 days.

### Standard — adds

- Row dimensions with many values show the top N (default 20) by the first measure plus an "Other" row computed in SQL inside the caller's scope.
- Labels (branch and product names) are fetched for the returned ids with one `inArray` query per dimension, never per cell.
- Saved views store the request; loading one re-validates it against today's allow-list and permissions, and a removed dimension makes the view say so instead of failing silently.
- Cache per `(TenantId, ScopeHash, PermissionSet, RequestHash)` for 60 seconds with `AsOf` (`backend/reliability/caching.md`).
- Export of a pivot writes the same cells the screen shows, totals included.
- `statement_timeout` of 15 s on the reporting role; a timeout → `503 OVERLOADED` with `Retry-After`.

### Advanced — adds

- Ranges over 92 days read daily or monthly summary tables that carry the same dimensions; dimensions absent from the summary are not offered for long ranges.
- Heavy pivots run on the replica (`backend/reporting/read-replicas-warehouse.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Rows=Cost`, `Rows=Customers.Phone` or `Rows=1;DROP TABLE` | `400 VALIDATION_FAILED`: not an allowed dimension |
| Old orders with no `BranchId` | A "(no branch)" row with `BranchTotal=false`, separate from the all-branches row (`BranchTotal=true`) |
| Distinct customers by branch with a customer in two branches | Grand total from its own grouping set: 17, not 10 + 8 |
| Margin % per category with a subtotal | Subtotal is `sum(Profit) / sum(Revenue)` of that group |
| Product × day over a year (12,000 products × 366 days) | Fetching stops at 10,001 rows: `400 PIVOT_TOO_LARGE` |
| Orders in EGP and USD | Every cell and total is per currency; no mixed total row |
| Branch-scoped manager pivots by branch | Only his branches appear; the grand total is the sum of his branches only |
| Staff without the cost permission requests `Measures=Margin` | `400 VALIDATION_FAILED`: the measure is not in that user's allow-list |
| Saved view id of another tenant | `404 PIVOT_VIEW_NOT_FOUND` |
| Data at 100×: 20M order lines, branch × month for a year | Index `(TenantId, PaidAt)` limits the scan to the range; the result is a few hundred rows; ranges past 92 days read the monthly summary |
| Twice / parallel: 30 managers open the same saved pivot at 9:00 | Same scope, permissions and request → one in-flight computation shared, then the cached cells for 60 s; different scopes never share an entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PivotBase = (Actor: TActor, Q: TPivotQuery, Zone: string) => ReportDb.select({
  Currency: OrderLines.Currency,
  Branch: OrderLines.BranchId,
  Category: OrderLines.CategoryId,
  Channel: OrderLines.Channel,
  Month: sql<string>`date_trunc('month', ${OrderLines.PaidAt} AT TIME ZONE ${Zone})::date`.as("Month"),
  OrderId: OrderLines.OrderId,
  CustomerId: OrderLines.CustomerId,
  NetMinor: OrderLines.NetMinor,
  ProfitMinor: OrderLines.ProfitMinor,
}).from(OrderLines)
  .where(and(InScope(OrderLines, Actor.Scope), gte(OrderLines.PaidAt, DayBounds(Q.From, Zone).Start), lt(OrderLines.PaidAt, DayBounds(Q.To, Zone).End)))
  .as("B")

const Measures = (B: ReturnType<typeof PivotBase>) => ({
  SalesMinor: { Expr: sql`coalesce(sum(${B.NetMinor}), 0)::text`, Permission: null },
  Orders: { Expr: sql`count(DISTINCT ${B.OrderId})::int`, Permission: null },
  Customers: { Expr: sql`count(DISTINCT ${B.CustomerId})::int`, Permission: null },
  MarginBps: { Expr: sql`(sum(${B.ProfitMinor}) * 10000 / nullif(sum(${B.NetMinor}), 0))::int`, Permission: "Reports.ViewCost" },
})

export const PivotQuery = z.object({
  Rows: z.array(z.enum(["Branch", "Category", "Channel", "Month"])).min(1).max(2),
  Column: z.enum(["Month", "Channel", "Branch"]).optional(),
  Measures: z.array(z.enum(["SalesMinor", "Orders", "Customers", "MarginBps"])).min(1).max(4),
  From: z.string().date(),
  To: z.string().date(),
}).refine((Q) => !Q.Column || !Q.Rows.includes(Q.Column), { path: ["Column"] })
  .refine((Q) => Q.From <= Q.To && Date.parse(Q.To) - Date.parse(Q.From) < 366 * 86_400_000, { path: ["To"] })
type TPivotQuery = z.infer<typeof PivotQuery>

export async function RunPivot(Actor: TActor, Q: TPivotQuery, Zone: string) {
  const B = PivotBase(Actor, Q, Zone)
  const M = Measures(B)
  if (Q.Measures.some((K) => M[K].Permission && !Actor.Permissions.includes(M[K].Permission!))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Measures", Code: "not_allowed" }])
  const Dims = [...Q.Rows, ...(Q.Column ? [Q.Column] : [])]
  const Fields: Record<string, unknown> = { Currency: B.Currency }
  for (const D of Dims) { Fields[D] = B[D]; Fields[`${D}Total`] = sql<boolean>`grouping(${B[D]}) = 1` }
  for (const K of Q.Measures) Fields[K] = M[K].Expr
  const GroupBy = sql`${B.Currency}, ROLLUP(${sql.join(Q.Rows.map((R) => B[R]), sql`, `)})${Q.Column ? sql`, CUBE(${B[Q.Column]})` : sql``}`
  const Cap = Math.floor(MAX_CELLS / Q.Measures.length)
  const Cells = await ReportDb.select(Fields as never).from(B).groupBy(GroupBy).limit(Cap + 1)
  if (Cells.length > Cap) throw new AppError("PIVOT_TOO_LARGE", 400)
  return { Cells, AsOf: new Date() }
}

const PivotCache = new LRUCache<string, ReturnType<typeof RunPivot>>({ max: 500, ttl: 60_000 })

export function CachedPivot(Actor: TActor, Q: TPivotQuery, Zone: string) {
  const Key = JSON.stringify([Actor.TenantId, Actor.Scope, [...Actor.Permissions].sort(), Q, Zone])
  let Hit = PivotCache.get(Key)
  if (!Hit) { Hit = RunPivot(Actor, Q, Zone); PivotCache.set(Key, Hit); Hit.catch(() => PivotCache.delete(Key)) }
  return Hit
}
```

The month is computed once in the subquery `B`, so the grouped expressions are plain columns (a parameterised expression repeated in `SELECT` and `GROUP BY` would carry two different parameters and Postgres would reject it). `ROLLUP` over the row dimensions crossed with `CUBE` of the column dimension gives every cell, row subtotal, column total and grand total in one statement, so every total is computed by the database with the same filter. `PivotQuery` checks `From <= To` and a range of at most 366 days (as in `backend/api/filters-sorting.md`). `CachedPivot` caches the promise, so 30 identical requests share one query per instance and a failed run is never cached. `OrderLines` here is the report's fact table, with `NetMinor` and `ProfitMinor` stored per line (`backend/data/money.md`).

Other stacks: the same `GROUPING SETS` SQL from Prisma `$queryRaw` or Laravel `DB::select`; client pivot widgets (AG Grid, PivotTable.js) only render server cells and have their client aggregation turned off.

## Verify

- [ ] `[M]` For a two-dimension pivot, each subtotal equals the matching row of a one-dimension pivot with the same filters.
- [ ] `[M]` Distinct-customer totals come from the grouping set, not the sum of rows.
- [ ] `[M]` An over-the-cap request fails with `PIVOT_TOO_LARGE` without loading all rows.
- [ ] `[S]` A saved view with a removed dimension shows a clear message.
- [ ] `[A]` A 2-year pivot's plan reads the monthly summary, not `OrderLines`.

## Pitfalls

- **Totals summed in the browser** → wrong distinct counts and margins → database grouping sets.
- **Treating `NULL` as the subtotal row** → "no branch" sales vanish or double → `grouping()` flags.
- **Customer as a column dimension** → 50,000 columns, frozen tab → low-cardinality column list and the cell cap.
- **Labels fetched per cell** → thousands of queries → one `inArray` per dimension.

## Related

`backend/reporting/report-definitions.md` · `backend/reporting/report-permissions.md` · `backend/reporting/drill-down.md` · `backend/api/filters-sorting.md` · `backend/reporting/dashboards-kpis.md` · `frontend/tables-large-data.md`
