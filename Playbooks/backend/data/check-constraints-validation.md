# CHECK constraints and database validation

- **Situation:** "bad data got in through a script or an old endpoint", negative quantities or prices in the table, status `Shipped` with no ship date, a column that must be one of a list, a rule that only Zod enforces, mapping a database violation to a clean error instead of a 500, adding a rule to a table that already has bad rows.
- **Skip when:** the rule spans several rows ("one active subscription", "no overlapping bookings"): that is a unique or exclusion constraint (`backend/data/unique-business-keys.md`, `domains/booking/double-booking.md`) or a locked transaction (`backend/data/concurrency.md`). Request schemas themselves: `backend/api/request-validation.md`.
- **Decision:** every invariant that one row can prove by itself (ranges, allowed values, columns that must agree, fields required by a status) is a named `CHECK` constraint in the database, mirrored by the Zod schema at the edge with the same or tighter limits; a `23514` on a client-supplied field maps by constraint name to `400 VALIDATION_FAILED` with `Details`, and one on a server-computed value is a bug that returns `500` and alerts. Codes and names are defaults when the project has its own; validation at the edge plus the database as the last guard is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Money, quantities, statuses and dates on any table that matters |
| Standard | Production: constraint-to-field mapping, conditional rules per status, edge/DB limit test |
| Advanced | Many writers (imports, scripts, integrations, other services): every business column covered, checks reviewed like code |

## Rules

### Minimum — always, never cut

- A `CHECK` passes when its expression is `NULL`: `CHECK ("Quantity" > 0)` accepts a `NULL` quantity. Pair it with `NOT NULL`, or write `"X" IS NOT NULL AND …` when the column is conditionally required.
- Allowed values are `text` plus `CHECK ("Status" IN ('Draft', 'Issued', 'Void'))`, not a Postgres `ENUM` (`Stacks/Database.md` §2); adding a value follows `backend/data/migrations.md`.
- Every constraint has an explicit, stable name (`OrdersQuantityPositive`), because the error mapping and the tests key on it. Drizzle: `check("OrdersQuantityPositive", sql\`…\`)`.
- A `CHECK` is row-local and deterministic: no `now()`, `current_date`, subqueries or functions that read other tables. "Expiry date in the future" is checked by the service at write time; a check on `now()` makes old rows invalid tomorrow and breaks `pg_restore`.
- The edge schema enforces the same rule first, with limits no looser than the database (Zod `.max(200)` with `CHECK (char_length("Name") <= 200)`), so a normal request never reaches the database check.
- Cross-tenant references are blocked by a composite foreign key `("TenantId", "CustomerId") REFERENCES "Customers" ("TenantId", "Id")` (needs `UNIQUE ("TenantId", "Id")` on the target), not by a check or by trusting the service alone.

### Standard — adds

- Status-dependent columns: `CHECK ("Status" <> 'Shipped' OR "ShippedAt" IS NOT NULL)`; exactly one of several references: `CHECK (num_nonnulls("CustomerId", "SupplierId") = 1)`.
- Totals that must add up are checked (`backend/data/money.md` `OrdersTotalCheck`); ranges carry both ends (`"DiscountBps" BETWEEN 0 AND 10000`).
- JSON columns get a shape guard where cheap: `CHECK (jsonb_typeof("Attributes") = 'object')` (`backend/data/jsonb-columns.md`).
- One error mapper reads the driver error (`code` and `constraint_name` for postgres.js, `constraint` for `pg`, under `cause` when Drizzle wraps it) and looks the name up in a table `{ OrdersQuantityPositive: { Field: "Quantity", Code: "too_small" } }`. Unknown names fall through to `500` with the constraint name logged (never the row's values).
- A test reads `pg_constraint` and asserts each mapped constraint exists, so a renamed check cannot silently turn a 400 into a 500.
- Adding a check to an existing table: count violating rows first, fix or decide per row, then `NOT VALID` + `VALIDATE` (`backend/data/large-table-migrations.md`).

### Advanced — adds

- Every business column of a table written by imports, scripts or integrations has its check; a migration linter flags new numeric or status columns without one.
- Triggers only for rules a check cannot express and a constraint cannot hold (append-only tables refusing `UPDATE`), each with a test.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Body `{ "Quantity": 0 }` | Zod rejects first: `400 VALIDATION_FAILED`, `Details: [{ Field: "Quantity", Code: "too_small" }]`; the database is never asked |
| An admin script inserts `Quantity = -5` directly | `23514` on `OrdersQuantityPositive`; the script fails; no negative row exists |
| A nullable `DiscountBps` with `CHECK ("DiscountBps" <= 10000)` receives `NULL` | Stored: the check is `NULL`, which passes. If "no discount" must be `0`, the column is `NOT NULL DEFAULT 0` |
| Service computes `TotalMinor` wrongly and violates `OrdersTotalCheck` | `500` with `RequestId`, alert names the constraint; never shown to the client as a validation error on a field it did not send |
| Name of 200 emoji (400 UTF-16 units, 200 code points) | Zod `.max(200)` counts UTF-16 units and rejects it with `400`; the database (`char_length`, code points) would have accepted; edge stricter than DB is fine, never the reverse |
| Arabic name of 200 letters | Both count 200; accepted |
| Order created with another tenant's `CustomerId` | The service loads the customer by `(TenantId, Id)` → `404 CUSTOMER_NOT_FOUND`; if a bug skips that, the composite FK fails with `23503` → `500`, never a stored cross-tenant link |
| New check `"Status" <> 'Shipped' OR "ShippedAt" IS NOT NULL` added `NOT VALID`; 40 old shipped rows lack dates | New writes obey; any update to one of the 40 fails with `23514` until they are fixed, so the fix runs before `VALIDATE` |
| Constraint renamed in a migration, mapper not updated | The `pg_constraint` test fails in CI; in production the violation would surface as `500` and alert |
| Data at 100×: 50M rows, adding `CHECK ("PriceMinor" >= 0)` | `NOT VALID` (instant), `VALIDATE` scans with `SHARE UPDATE EXCLUSIVE` while traffic continues; a simple check costs well under a microsecond per row, so insert throughput does not change measurably |
| Twice / parallel: two requests set conflicting fields on one row | Each `UPDATE` is checked on the row it produces; the second sees the first's committed row and fails or passes on the merged result; cross-field rules never depend on read-then-write in JS |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const OrderLines = pgTable("OrderLines", {
  Id: uuid("Id").primaryKey().$defaultFn(() => uuidv7()),
  TenantId: uuid("TenantId").notNull(),
  OrderId: uuid("OrderId").notNull(),
  Quantity: integer("Quantity").notNull(),
  UnitPriceMinor: bigint("UnitPriceMinor", { mode: "bigint" }).notNull(),
  DiscountBps: integer("DiscountBps").notNull().default(0),
  Note: text("Note"),
}, (T) => [
  check("OrderLinesQuantityRange", sql`${T.Quantity} BETWEEN 1 AND 100000`),
  check("OrderLinesPriceNonNegative", sql`${T.UnitPriceMinor} >= 0`),
  check("OrderLinesDiscountRange", sql`${T.DiscountBps} BETWEEN 0 AND 10000`),
  check("OrderLinesNoteLength", sql`char_length(${T.Note}) <= 500`),
])

const CheckFields: Record<string, { Field: string; Code: string }> = {
  OrderLinesQuantityRange: { Field: "Quantity", Code: "out_of_range" },
  OrderLinesDiscountRange: { Field: "DiscountBps", Code: "out_of_range" },
  OrderLinesNoteLength: { Field: "Note", Code: "too_big" },
}

export function MapCheckViolation(E: unknown): never {
  const Pg = ((E as { cause?: unknown })?.cause ?? E) as { constraint_name?: string; constraint?: string }
  const Name = Pg.constraint_name ?? Pg.constraint
  const Known = PgCode(E) === "23514" && Name ? CheckFields[Name] : undefined
  if (Known) throw new AppError("VALIDATION_FAILED", 400, [Known])
  if (Name) Logger.error({ Constraint: Name, Code: PgCode(E) }, "constraint violation")
  throw E
}
```

`PgCode` is the SQLSTATE reader of `backend/data/advisory-locks.md` (`cause.errno`, then `cause.code`, then `code`). `OrderLinesPriceNonNegative` is not in `CheckFields`: the price is server-computed, so its violation stays a `500`. The Zod line schema uses `Quantity: z.number().int().min(1).max(100000)`, `DiscountBps: z.number().int().min(0).max(10000)` and `Note: z.string().trim().max(500).nullable()`, matching the checks. The rethrown error goes to the global handler, which logs only its code and constraint (the Drizzle message carries the SQL and every parameter).

Other stacks: Prisma has no `check` in its schema, so add checks in raw migration SQL; Laravel `$table->check(...)` exists only in recent versions, otherwise `DB::statement`.

## Verify

- [ ] `[M]` Every money, quantity and status column has a check, and each nullable checked column is intentionally nullable.
- [ ] `[M]` `grep -rn "now()\|current_date" migrations/` finds none inside a `CHECK`.
- [ ] `[S]` Inserting each violating value directly in SQL fails with the expected constraint name (one test per check).
- [ ] `[S]` The `pg_constraint` test matches the mapper's names.
- [ ] `[A]` The linter flags a new numeric column without a check.

## Pitfalls

- **Checks only in Zod** → imports, scripts and the next endpoint write bad rows → database check as the last guard.
- **Every `23514` mapped to `400`** → bugs in computed values hidden as user errors → map only client fields.
- **`CHECK (x > 0)` on a nullable column** → `NULL` sails through → `NOT NULL` or an explicit `IS NOT NULL`.

## Related

`backend/api/request-validation.md` · `backend/api/error-format.md` · `backend/data/migrations.md` · `backend/data/null-defaults-semantics.md` · `Stacks/Database.md` §2
