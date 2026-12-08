# NULL and defaults in the database

- **Situation:** "the filter `Status <> 'Cancelled'` hides some orders", a report total that shows nothing instead of 0, `NOT IN` returning no rows, a new column whose default marked every old customer wrong, nullable booleans, empty string vs NULL, "should this column allow NULL?", sorting where blanks jump to the top.
- **Skip when:** the question is the API side (absent vs `null` in a PATCH body): `backend/api/partial-updates.md`. Unique keys over nullable columns: `backend/data/unique-business-keys.md`.
- **Decision:** columns are `NOT NULL`, with a default only where the default is a true value for every row (including old ones); `NULL` is allowed only when "unknown" or "not yet" is a real state, and then the column has one written meaning. Every query over a nullable column uses null-aware SQL (`IS DISTINCT FROM`, `NOT EXISTS`, `COALESCE` on aggregates, explicit `NULLS LAST`). Defaults named below apply when the project has none; the tenant filter can never be dropped by a `NULL` or `undefined`.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every schema and every query |
| Standard | Production: meanings documented per nullable column, lint for risky operators, defaults reviewed for old rows |
| Advanced | Reporting and integrations: tri-state fields modelled explicitly, null-aware tests per report |

## Rules

### Minimum — always, never cut

- Booleans are `NOT NULL DEFAULT false` (or `true`); a "yes / no / not answered" field is `text` with `CHECK ("Answer" IN ('Yes', 'No', 'Unknown'))`, never a nullable boolean.
- Optional text is `NULL` when empty: the edge converts `""` and whitespace-only to `null` (or rejects it, `backend/api/partial-updates.md`); a column never holds both `''` and `NULL` for "nothing".
- `"Col" <> 'X'` and Drizzle `ne(Col, "X")` drop rows where `Col` is `NULL`. Use `IS DISTINCT FROM` (`sql\`${T.Col} IS DISTINCT FROM ${X}\``) or make the column `NOT NULL`.
- `NOT IN (SELECT …)` returns no rows at all if the subquery yields one `NULL`: use `NOT EXISTS`.
- `SUM` and `MAX` over zero rows return `NULL`: wrap them (`COALESCE(SUM("TotalMinor"), 0)`); Drizzle `sum()` returns `string | null`, and bigint sums arrive as strings, converted with `BigInt`, never `Number`.
- The tenant filter is built from a value asserted non-empty before the query. Drizzle `and()` silently skips `undefined` conditions, so `and(TenantId ? eq(T.TenantId, TenantId) : undefined, …)` becomes a query over every tenant; and `= NULL` matches nothing, hiding the bug.
- A `DEFAULT` applies only when the column is omitted from the `INSERT`; an explicit `null` bypasses it (stored on a nullable column, `23502` on a `NOT NULL` one, which must be a `400` at the edge, never a `500`).

### Standard — adds

- Each nullable column has its meaning in the schema docs (`ShippedAt`: `NULL` = not shipped yet). Never a sentinel value instead (`1970-01-01`, `-1`, `'N/A'`).
- A new column's default is chosen for old rows too: `ADD COLUMN "IsVerified" boolean NOT NULL DEFAULT false` marks every existing customer unverified. When old rows need a different value, add the column with the old rows' value as default, then change the default for new rows (`ALTER COLUMN … SET DEFAULT`), or backfill.
- `COUNT(*)` counts rows, `COUNT("Col")` counts non-null values, `AVG` ignores `NULL`s: each report states which it uses ("average rating of rated orders").
- Ordering: Postgres puts `NULL` last ascending and first descending. Write `NULLS LAST` explicitly; keyset pagination never sorts on a nullable column (row comparisons with `NULL` skip rows): sort on `COALESCE(…)` with a matching index, or on a `NOT NULL` column (`backend/api/pagination.md`).
- `ON DELETE SET NULL` turns "deleted" into "never set": where the difference matters, soft-delete the parent instead (`backend/data/soft-delete.md`).
- Defaults that are business rules (credit days, VAT flag) come from settings or the parent at insert, not a column `DEFAULT` that nobody sees.

### Advanced — adds

- Every report query has a test with `NULL`s in each nullable column it reads.
- A lint rule flags `ne(` and `notInArray(` on nullable columns in review.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `WHERE "CancelReason" <> 'Fraud'` over orders where most reasons are `NULL` | Only rows with a non-null other reason come back; fixed with `IS DISTINCT FROM 'Fraud'`, which returns the `NULL` rows too |
| `WHERE "Id" NOT IN (SELECT "OrderId" FROM "Refunds")`, one refund row has `OrderId` `NULL` | Zero rows returned; `NOT EXISTS (SELECT 1 FROM "Refunds" R WHERE R."OrderId" = O."Id")` returns the right ones |
| Sales report for a day with no orders | `TotalMinor` `"0"`, never `null` shown as blank or `NaN` |
| `ADD COLUMN "MarketingOptIn" boolean NOT NULL DEFAULT true` | Refused in review: every existing customer becomes opted in; old rows default `false`, then the default for new sign-ups follows the consent screen |
| Client sends `"Notes": null` for a nullable column with `DEFAULT ''` | Stored as `NULL`, not the default; the edge normalises, so only one "empty" exists |
| Request whose session has no tenant (a job missing `TenantId` in its payload) | The helper throws before any query; never `and(undefined, …)` reading every tenant's rows |
| Attacker sends `?Status=` hoping to drop the filter | Empty query value treated as absent → default filter; never `WHERE "Status" IS NULL` or no filter by accident |
| Keyset list sorted by `DueDate DESC` with nullable due dates | Sort on `COALESCE("DueDate", '9999-12-31')` with an index on that expression, plus `Id`; no row skipped between pages |
| Data at 100×: 20M orders, filter `"ArchivedAt" IS NULL` on every list | Partial index `WHERE "ArchivedAt" IS NULL` on `(TenantId, CreatedAt DESC)`; the `IS NULL` predicate matches the index exactly |
| Twice / parallel: two requests set an optional field, one to a value, one to `null` | Last commit wins as with any field; with `Version` the second gets `409 EDIT_CONFLICT` (`backend/data/concurrency.md`); `null` is a value, not "skip" |

## Example — Standard, Drizzle

```ts
export function RequireTenant(TenantId: string | undefined | null): string {
  if (!TenantId) throw new AppError("TENANT_CONTEXT_MISSING", 500)
  return TenantId
}

export async function OpenOrdersExcept(RawTenantId: string | undefined, Reason: string, Limit: number) {
  const TenantId = RequireTenant(RawTenantId)
  return db.select({ Id: Orders.Id, Number: Orders.Number, DueDate: Orders.DueDate })
    .from(Orders)
    .where(and(
      eq(Orders.TenantId, TenantId),
      isNull(Orders.ArchivedAt),
      sql`${Orders.CancelReason} IS DISTINCT FROM ${Reason}`,
    ))
    .orderBy(sql`${Orders.DueDate} ASC NULLS LAST`, asc(Orders.Id))
    .limit(Math.min(Math.max(Limit, 1), 100))
}

export async function DayTotal(TenantId: string, Start: SQL, End: SQL) {
  const [Row] = await db.select({ Total: sql<string>`COALESCE(SUM(${Orders.TotalMinor}), 0)::text` })
    .from(Orders)
    .where(and(eq(Orders.TenantId, RequireTenant(TenantId)), gte(Orders.CreatedAt, Start), lt(Orders.CreatedAt, End)))
  return BigInt(Row.Total)
}
```

`Start` and `End` come from `DayBounds` (`backend/data/time-zones.md`). The `::text` keeps the bigint sum exact on the wire into `BigInt`.

Other stacks: Prisma `{ not: "X" }` also excludes `NULL`; add `OR: [{ Col: null }]`. SQL Server and MySQL share the three-valued logic; MySQL has `<=>` for null-safe equality.

## Verify

- [ ] `[M]` `grep -rn "ne(\|notInArray(\|NOT IN (SELECT" src/` reviewed: each is on a `NOT NULL` column.
- [ ] `[M]` Each report total returns `0` for an empty range (test).
- [ ] `[M]` A test calls a tenant-scoped query with an `undefined` tenant and expects a throw.
- [ ] `[S]` Every `ADD COLUMN … DEFAULT` in the diff states what old rows get and why that is right.
- [ ] `[A]` Report tests run with `NULL` in every nullable column.

## Pitfalls

- **Nullable boolean** → three states nobody handles → `NOT NULL DEFAULT` or a text enum.
- **`<>` on a nullable column** → rows vanish from lists and reports → `IS DISTINCT FROM`.
- **Conditional `and()` parts for the tenant** → filter disappears when the value is missing → assert first.

## Related

`backend/api/partial-updates.md` · `backend/data/check-constraints-validation.md` · `backend/data/unique-business-keys.md` · `backend/api/pagination.md` · `Stacks/Database.md` §2
