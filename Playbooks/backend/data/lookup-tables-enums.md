# Lookup tables and enums

- **Situation:** order statuses, payment methods, cancellation reasons, lead sources, units of measure, expense categories, ticket priorities; "should this be an enum or a table", "the client wants to add a new reason without a deploy", Arabic and English labels for a list, removing a value that old records use, the mobile app crashing on a new status.
- **Skip when:** the list is a tree (`backend/data/hierarchies-trees.md`), free-form labels (`backend/data/tags-labels.md`), or fields each tenant designs (`backend/data/custom-fields.md`). Governorates and cities: `domains/egypt/addresses-governorates.md`.
- **Decision:** values the code branches on (statuses, types) are `text` columns with a `CHECK (… IN (…))` generated from one `as const` array in TS; values that admins or tenants add or rename at runtime are rows in a lookup table with an immutable `Code`, Arabic and English labels, `IsActive` and `SortOrder`, referenced by foreign key and deactivated, never deleted, once used; Postgres `ENUM` types are not used. Names and codes are defaults when the project has none (an existing enum convention wins); validation at the edge and the tenant filter on tenant lookups are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few fixed statuses and types: `text` + `CHECK` from one TS array |
| Standard | Lists the client edits (reasons, sources, units), Arabic and English labels, values in use being retired |
| Advanced | Global lists with tenant overrides, lists consumed by mobile apps and third-party integrations |

## Rules

### Minimum — always, never cut

- One source per fixed list: `export const OrderStatuses = ["Pending", "Paid", "Shipped", "Delivered", "Cancelled"] as const`; the Drizzle column (`text("Status", { enum: OrderStatuses })`), the Zod schema (`z.enum(OrderStatuses)`) and the database `CHECK` come from it, and a test compares the `CHECK` (`pg_get_constraintdef`) with the array.
- Codes are stable English `PascalCase` strings stored in rows and sent in the API; labels are never stored in business rows and never compared in code.
- Unknown values in input → `400 VALIDATION_FAILED` with `Details` naming the field; the database `CHECK` is the last line.
- No `CREATE TYPE … AS ENUM`: values cannot be removed or reordered, and adding one cannot run inside a transaction on older versions (`Stacks/Database.md`).
- Status fields change only through their transition rules (`backend/workflows/state-machines.md`); a generic update endpoint never accepts them (`security/mass-assignment.md`).

### Standard — adds

- Runtime lists are tables: `CancellationReasons(Id, TenantId, Code, LabelAr, LabelEn, IsActive, SortOrder)`, unique `(TenantId, Code)`; `Code` is generated or chosen once and never changes; labels change freely.
- Business rows reference lookup rows with a composite foreign key `(TenantId, ReasonId) → CancellationReasons(TenantId, Id)` and `ON DELETE RESTRICT`; retiring a value sets `IsActive = false`, which hides it from pickers while old records still show its label.
- A referenced id is loaded with `TenantId` and `IsActive = true` on create and edit; missing or another tenant's → `404 REASON_NOT_FOUND`; inactive → `400 VALIDATION_FAILED` (`Code: "inactive"`), unless the record already had that value.
- Labels are resolved from a per-tenant cached map (`backend/reliability/caching.md`), invalidated when the list changes; list endpoints never join or query per row for a label.
- Fixed lists get labels from translation files keyed by code (`frontend/rtl-i18n.md`), not from the database.
- Adding a value to a fixed list follows the `CHECK` swap of `backend/data/migrations.md` (`NOT VALID`, then `VALIDATE`), and the code that writes the new value deploys after it; removing one first migrates the rows that hold it.
- Default runtime lists for new tenants are seeded with idempotent upserts (`backend/data/seeding.md`).

### Advanced — adds

- Global plus tenant values in one table: `TenantId` nullable (null = global), unique `(TenantId, Code)` with `NULLS NOT DISTINCT` (PostgreSQL 15+) so two global rows with one code are impossible; a tenant hides a global value with an override row, never by editing it. A composite `(TenantId, ReasonId)` key cannot point at a global row, so business rows use a plain `ReasonId` foreign key and the service loads the value with `("TenantId" = $1 OR "TenantId" IS NULL)`.
- Clients that cannot be updated at once (mobile apps, integrators) must treat an unknown code as "Other" with the label sent alongside; new codes are announced in the API changelog (`backend/api/versioning.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Status: "Refunded"` sent before the value exists | `400 VALIDATION_FAILED`, `Details: [{ Field: "Status", Code: "invalid_value" }]` (Zod 4 `z.enum`) |
| `Status: "Paid"` in a generic order update body | Ignored by the update schema (not an editable field); status changes only through the transition endpoint |
| Admin retires the reason `غالي` used by 4,000 cancellations | `IsActive = false`; it disappears from the picker; the 4,000 records still show `غالي` |
| Admin tries to delete a used reason | `ON DELETE RESTRICT` → `409 LOOKUP_IN_USE` with the count; the UI offers deactivate |
| Admin renames `Facebook` to `Meta ads` | Label changes; `Code` stays `Facebook`; reports grouped by code stay continuous |
| Attacker: tenant B sends tenant A's `ReasonId` | Lookup with `TenantId` → `404 REASON_NOT_FOUND`; the composite foreign key would reject it anyway |
| Old mobile app receives status `OnHold` it does not know | Shows "Other" with the `StatusLabel` sent in the response, instead of crashing |
| Deploy adds `OnHold` while old servers still run | Migration with the wider `CHECK` runs first; old code never writes `OnHold`; new code that does deploys after |
| Data at 100×: list of 50,000 orders filtered by status and showing reason labels | `("TenantId", "Status", "CreatedAt")` index; labels from the cached map in memory; zero extra queries per row |
| Twice / parallel: two admins add the reason code `Late` at once | Unique `(TenantId, Code)`: one insert wins; the other gets `409 LOOKUP_CODE_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const OrderStatuses = ["Pending", "Paid", "Shipped", "Delivered", "Cancelled"] as const

export const Orders = pgTable("Orders", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Status: text("Status", { enum: OrderStatuses }).notNull().default("Pending"),
  CancellationReasonId: uuid("CancellationReasonId"),
}, (T) => [
  check("OrdersStatusCheck", sql`${T.Status} IN ('Pending', 'Paid', 'Shipped', 'Delivered', 'Cancelled')`),
  foreignKey({ columns: [T.TenantId, T.CancellationReasonId], foreignColumns: [CancellationReasons.TenantId, CancellationReasons.Id] }).onDelete("restrict"),
])

export const CancellationReasons = pgTable("CancellationReasons", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Code: text("Code").notNull(),
  LabelAr: text("LabelAr").notNull(),
  LabelEn: text("LabelEn").notNull(),
  IsActive: boolean("IsActive").notNull().default(true),
  SortOrder: integer("SortOrder").notNull().default(0),
}, (T) => [unique("ReasonsCode").on(T.TenantId, T.Code), unique("ReasonsTenantId").on(T.TenantId, T.Id)])

export async function AssertReasonUsable(TenantId: string, ReasonId: string, CurrentId: string | null) {
  const [Row] = await db.select({ IsActive: CancellationReasons.IsActive }).from(CancellationReasons)
    .where(and(eq(CancellationReasons.TenantId, TenantId), eq(CancellationReasons.Id, ReasonId)))
  if (!Row) throw new AppError("REASON_NOT_FOUND", 404)
  if (!Row.IsActive && ReasonId !== CurrentId) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "CancellationReasonId", Code: "inactive" }])
}
```

```ts
test("Orders status CHECK matches OrderStatuses", async () => {
  const [Row] = await db.execute<{ Def: string }>(sql`SELECT pg_get_constraintdef(oid) AS "Def" FROM pg_constraint WHERE conname = 'OrdersStatusCheck'`)
  const InDb = [...Row.Def.matchAll(/'([^']+)'/g)].map((M) => M[1]).sort()
  expect(InDb).toEqual([...OrderStatuses].sort())
})
```

The `CHECK` lists the values literally because a DDL statement cannot take bind parameters; the test above keeps it and the array identical. `ON DELETE RESTRICT` raises `23503`, which the delete service maps to `409 LOOKUP_IN_USE`, and the unique key's `23505` maps to `409 LOOKUP_CODE_TAKEN`; Drizzle 0.44+ wraps driver errors, so both codes are read with `PgCode` (`backend/data/advisory-locks.md`), and the raw error (its message holds the SQL and parameters) is never logged or returned. The order's response carries `Status` and a `StatusLabel` from the translation files.

Other stacks: Prisma `enum` maps to a Postgres `ENUM`; prefer a `String` field with a `CHECK` in a SQL migration. Laravel: a backed PHP enum plus the same `CHECK`.

## Verify

- [ ] `[M]` The `CHECK`-versus-array test passes; no `CREATE TYPE … AS ENUM` in migrations.
- [ ] `[M]` An unknown status returns `400` before any query.
- [ ] `[S]` Deactivating a used reason hides it from the picker and keeps it on old records.
- [ ] `[S]` A list of 50 orders with reason labels runs one query (labels from the cache).
- [ ] `[A]` Two global rows with the same code cannot be inserted (`NULLS NOT DISTINCT`).

## Pitfalls

- **Postgres `ENUM` for a status** → removing or renaming a value needs a type rebuild → `text` + `CHECK`.
- **Labels stored in business rows** → renaming a reason splits reports in two → store the code or id.
- **Deleting a used lookup row** → broken history or cascade-deleted orders → `RESTRICT` and deactivate.
- **Hard-coded label comparisons (`if (Reason === "غالي")`)** → break on rename or translation → compare codes.

## Related

`Stacks/Database.md` · `backend/data/migrations.md` · `backend/workflows/state-machines.md` · `backend/data/seeding.md` · `backend/api/versioning.md` · `security/mass-assignment.md` · `frontend/rtl-i18n.md`
