# Generated columns

- **Situation:** a value always computed from other columns of the same row: a search or name key, a line total, a JSON field we filter on, a full name, a business date; "generation expression is not immutable", "cannot insert a non-DEFAULT value into column", adding a generated column froze a big table, should it be a generated column, an expression index or a column the app writes?
- **Skip when:** the value depends on other rows, the current time, settings or anything outside the row (totals over lines, "is overdue", age): compute it in the query, a summary table or the service. Arabic name keys specifically: `domains/egypt/arabic-text-search.md`.
- **Decision:** a `STORED` generated column is used for a value that is a pure function of the same row and is filtered, sorted, indexed or returned often, on a new table or a small one; an expression index when only one index needs the value; a plain column written by the service (and backfilled in batches) when the table is large or the function may change. The expression uses only immutable functions, and the keyword `STORED` is always written. Naming is the project's; the immutability rule and never rewriting a large live table are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two derived values on new tables |
| Standard | Derived keys used by unique indexes and search; overflow and immutability checked |
| Advanced | Changing a generation function on large tables; PostgreSQL 18 virtual columns considered |

## Rules

### Minimum — always, never cut

- Write `GENERATED ALWAYS AS (…) STORED` explicitly. PostgreSQL 18 adds `VIRTUAL` columns (computed on read, cannot be indexed) and makes them the default when neither keyword is written; check the SQL Drizzle generates (`.generatedAlwaysAs(sql\`…\`)`).
- The expression may reference only columns of the same row (not other generated columns) and only `IMMUTABLE` functions. Not immutable, so rejected: `now()`, `concat()` and `concat_ws()` (use `||` with `coalesce`), `to_char()`, `unaccent()`, `timestamptz::date` and `timestamptz::text` (they depend on the session `TimeZone`).
- A business date from an instant uses an explicit zone: `("CreatedAt" AT TIME ZONE 'Africa/Cairo')::date` is immutable; never `"CreatedAt"::date`.
- Generated columns are never written: Drizzle leaves them out of insert and update types; raw SQL that lists them fails with `428C9`. Seeds and imports skip them.
- Adding a `STORED` generated column to an existing table rewrites the whole table under `ACCESS EXCLUSIVE`; on a large table use a plain column, a batched backfill and the service writing it (`backend/data/large-table-migrations.md`).
- Arithmetic must fit the type: bound the inputs at the edge so the product fits `bigint` (quantity ≤ 100,000 × unit price ≤ 10^12 minor units stays under 9.2 × 10^18); overflow is `22003` and fails the insert.

### Standard — adds

- A generated key used for uniqueness gets its unique index with `TenantId` first (`UNIQUE ("TenantId", "SkuKey")`).
- A wrapper SQL function used in a generated column is declared `IMMUTABLE` only when it truly is (every function it calls is immutable); lying to Postgres gives wrong index results after the function's behaviour changes.
- Never `CREATE OR REPLACE` a function used by a generated column or index with different output: stored values go stale silently. Ship a new versioned function and a new column (`domains/egypt/arabic-text-search.md`).
- Zone-based business dates are computed with today's tzdata; after a tzdata update that changes past rules (rare), recompute affected rows with a job.
- JSON fields used in filters: `"Brand" text GENERATED ALWAYS AS ("Attributes" ->> 'Brand') STORED` on new tables, plus an index (`quality/performance/json-columns-performance.md`).

### Advanced — adds

- PostgreSQL 17 `ALTER COLUMN … SET EXPRESSION AS (…)` still rewrites the table: plan it like a type change.
- Virtual columns (PG18) only for cheap values never indexed; they may use built-in functions only (no user-defined ones such as `NameKeyV2`); stored for anything a query filters on.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `"FullName" text GENERATED ALWAYS AS (concat("FirstName", ' ', "LastName")) STORED` | Migration fails: `generation expression is not immutable`; written as `coalesce("FirstName", '') \|\| ' ' \|\| coalesce("LastName", '')` |
| `"OrderDay" date GENERATED ALWAYS AS ("CreatedAt"::date) STORED` | Rejected (depends on session zone); `("CreatedAt" AT TIME ZONE 'Africa/Cairo')::date` accepted, and the day matches Cairo even at 00:30 local |
| Tenants in several zones need a business date | Zone is per tenant, not a constant, so a generated column cannot hold it: the service writes `BusinessDate` from the tenant zone at insert |
| Import sends a value for `LineTotalMinor` | Drizzle types reject it at compile time; a raw `INSERT` listing it fails `428C9`; the importer maps only source columns |
| `Quantity = 2,000,000`, `UnitPriceMinor = 10^13` | Rejected at the edge (`400 VALIDATION_FAILED`); never reaches the `bigint` overflow `22003` that would be a `500` |
| Adding `"SkuKey" … STORED` to a 40M-row `Products` table | Refused in review: table rewrite under exclusive lock; plain column + backfill in 5,000-row batches + `CREATE UNIQUE INDEX CONCURRENTLY` |
| `NULL` input (`LastName` missing) | Expression handles it with `coalesce`; without it the whole key is `NULL` and escapes the unique index |
| Search on another tenant's key value | The unique index and every lookup lead with `TenantId`; a key collision across tenants is allowed and never visible |
| Data at 100×: 10M order lines filtered by `LineTotalMinor > X` | Stored column with an index `(TenantId, LineTotalMinor)`; no expression evaluated per row at query time |
| Twice / parallel: two inserts with the same derived key | The unique index on the generated column rejects the second (`23505`) → `409 SKU_TAKEN`; both computed identically, so no race window |

## Example — Standard, Drizzle

```ts
export const OrderLines = pgTable("OrderLines", {
  Id: uuid("Id").primaryKey().$defaultFn(() => uuidv7()),
  TenantId: uuid("TenantId").notNull(),
  OrderId: uuid("OrderId").notNull(),
  Quantity: integer("Quantity").notNull(),
  UnitPriceMinor: bigint("UnitPriceMinor", { mode: "bigint" }).notNull(),
  LineTotalMinor: bigint("LineTotalMinor", { mode: "bigint" })
    .generatedAlwaysAs(sql`"Quantity"::bigint * "UnitPriceMinor"`),
}, (T) => [
  check("OrderLinesQuantityRange", sql`${T.Quantity} BETWEEN 1 AND 100000`),
  check("OrderLinesPriceRange", sql`${T.UnitPriceMinor} BETWEEN 0 AND 1000000000000`),
  index("OrderLinesOrder").on(T.TenantId, T.OrderId),
])

export const Products = pgTable("Products", {
  Id: uuid("Id").primaryKey().$defaultFn(() => uuidv7()),
  TenantId: uuid("TenantId").notNull(),
  Sku: text("Sku").notNull(),
  SkuKey: text("SkuKey").generatedAlwaysAs(sql`upper(regexp_replace("Sku", '[\\s-]+', '', 'g'))`),
}, (T) => [uniqueIndex("ProductsTenantSkuKey").on(T.TenantId, T.SkuKey)])
```

Read the generated migration: each column must end with `STORED` (drizzle-orm 0.45's `generatedAlwaysAs` records mode `stored`; check your drizzle-kit output). Ran on PostgreSQL 16: both tables, `428C9` on a written generated column, and the `concat` and `::date` rejections. `upper` and `regexp_replace` are immutable; Drizzle infers both columns as read-only in insert types. The checks keep the product of quantity and price inside `bigint` (`backend/data/check-constraints-validation.md`).

Other stacks: Prisma does not model generated columns; declare them in raw migration SQL and mark the field read-only (`@ignore` or unsupported); Laravel `->storedAs('…')`; MySQL has `STORED`/`VIRTUAL` with its own determinism rules.

## Verify

- [ ] `[M]` Every generated column in migrations ends with `STORED`.
- [ ] `[M]` No generated column was added to an existing table over ~1M rows.
- [ ] `[S]` Edge bounds make overflow impossible: a test inserts the maximum quantity and price.
- [ ] `[S]` `SELECT proname, provolatile FROM pg_proc WHERE proname = '<wrapper>'` shows `i` only for functions that truly are immutable.
- [ ] `[A]` A function change shipped as a new versioned column, with the old one dropped after the switch.

## Pitfalls

- **`concat()` or `::date` on `timestamptz`** → migration fails or, wrapped in a falsely immutable function, wrong values → `||` and an explicit zone.
- **Generated column on a large existing table** → table rewrite and outage → plain column plus backfill.
- **Changing the function in place** → stored values and indexes silently stale → versioned function and column.

## Related

`domains/egypt/arabic-text-search.md` · `backend/data/large-table-migrations.md` · `quality/performance/json-columns-performance.md` · `backend/data/time-zones.md` · `Stacks/Database.md` §2
