# Indexing strategy

- **Situation:** "add an index", designing indexes for a new table or list, a composite index that is not used, partial or covering indexes, `lower(email)` lookups, unique rules with soft delete, too many indexes slowing writes, "which indexes can we drop".
- **Skip when:** the table stays under ~10k rows by nature (settings, plans, countries); the query plan is not the problem. Finding the slow query first: `quality/performance/slow-query-triage.md`. Trigram and full-text search: `backend/data/search.md`. `jsonb` indexes: `quality/performance/json-columns-performance.md`.
- **Decision:** every index serves a named query: B-tree columns go equality first (`TenantId` leads on tenant tables), then the range or sort column, then `Id` as the keyset tiebreaker; partial indexes repeat the query's literal predicate; indexes on live tables are built `CONCURRENTLY`; an index unused for 30 days on every node is dropped. Index names, error codes and the 30-day window are defaults when the project has its own; the tenant-leading order and concurrent builds on live tables are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every table that is filtered, joined or sorted |
| Standard | Production; tables past ~100k rows or write-heavy tables |
| Advanced | Tables past ~10M rows, append-only logs, index size near RAM |

## Rules

### Minimum — always, never cut

- Each index names the query it serves in the migration (name or PR text). No index "just in case".
- Composite order: equality columns, then one range or sort column, then `Id`. A column after a range condition cannot be used to seek.
- Every foreign key that is joined, filtered or cascaded is indexed on the referencing side; Postgres does not create it.
- Unique business rules are unique indexes; over nullable columns use `NULLS NOT DISTINCT` (PG15+) or a sentinel; with soft delete the unique index is partial on the same rule the app uses (`WHERE "DeletedAt" IS NULL`).
- On a table with data, `CREATE INDEX CONCURRENTLY` outside a transaction. Drizzle's migrator wraps migrations in a transaction, so concurrent builds run from a separate SQL script step.
- Sort and filter fields from the request come from an allow-list mapped to indexed columns; anything else → `400 VALIDATION_FAILED` (default code when the project has none). Column names are never interpolated from input.

### Standard — adds

- Partial index for a hot subset (`WHERE "Status" = 'Pending'`); the query writes the same predicate as a literal (`sql`), so a generic plan with a bound parameter can still use it.
- Functions in `WHERE` need an identical expression index (`lower("Email")`), or better a normalised column written at save time.
- Covering index (`INCLUDE`) for the top one or two read paths; check `Heap Fetches` in `EXPLAIN`: index-only scans need a fresh visibility map (`quality/performance/vacuum-bloat.md`).
- A B-tree `(A)` is redundant next to `(A, B)`: drop it unless it is unique or much smaller and measured faster.
- Monthly audit: `idx_scan = 0` since the last stats reset, checked on the primary and every replica (stats are per node); never drop indexes backing a primary key, unique or exclusion constraint.
- Write-heavy tables (orders, movements) keep ≤ 6–8 indexes; measure insert p95 before adding a ninth.

### Advanced — adds

- BRIN on the timestamp of append-only tables past ~10M rows (logs, events, stock movements): a few MB instead of GBs, for range scans.
- Indexes larger than RAM: prefer partial indexes on the live subset, or partition (`devops/postgres-ops.md`).
- Low-cardinality columns (`IsActive`, `Status` with 3 values) are never indexed alone; they lead a partial index or follow `TenantId`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `WHERE "TenantId" = $1 AND "Status" = $2 ORDER BY "CreatedAt" DESC LIMIT 50` on 20M orders | Index `(TenantId, Status, CreatedAt DESC, Id DESC)`; plan is `Index Scan` with no `Sort` node, under 5 ms |
| Index `(TenantId, CreatedAt, Status)` with a date range and `Status =` | `Status` is only a filter after the range; reorder to `(TenantId, Status, CreatedAt)`; buffers read drop by the selectivity of `Status` |
| `WHERE lower("Email") = $1` with an index on `"Email"` | `Seq Scan`; expression unique index on `("TenantId", lower("Email"))` or a normalised `EmailNormalized` column |
| Partial index on `"Status" = 'Pending'`, query sends `"Status" = $1` | After 5 executions a generic plan may ignore the index; the query writes the literal and the plan uses it every time |
| Plain `CREATE INDEX` on a 5M-row live table | Blocks writes for the whole build (minutes); rejected in review; rebuilt with `CONCURRENTLY` |
| A concurrent build fails half-way (duplicate key, deadlock, timeout) | The index stays `INVALID` and still slows writes; `pg_index.indisvalid = false` is found, dropped `CONCURRENTLY` and rebuilt |
| Attacker sends `?sort=Notes` or `?sort=1;DROP` | Not in the allow-list → `400 VALIDATION_FAILED`; no unindexed sort reaches the database |
| Cross-tenant: `GET /orders/:id` with tenant B's order id from tenant A's session | Lookup by `(TenantId, Id)` finds nothing → `404`; the index serves the tenant-scoped lookup |
| Index unused on the primary but used by reports on the replica | Kept: `idx_scan` is summed across nodes before any drop |
| Data at 100×: 200M rows, index bigger than RAM | Partial index on the live subset or BRIN for time ranges; `Buffers: shared read` measured before and after |
| Twice / parallel: two deploys run the same index script | `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, then `indisvalid` checked, because `IF NOT EXISTS` also skips an invalid index |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Orders = pgTable("Orders", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  CustomerId: uuid("CustomerId").notNull(),
  Status: text("Status").notNull(),
  TotalMinor: bigint("TotalMinor", { mode: "bigint" }).notNull(),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
  DeletedAt: timestamp("DeletedAt", { withTimezone: true }),
}, (T) => [
  index("OrdersTenantStatusCreatedIdx").on(T.TenantId, T.Status, T.CreatedAt.desc(), T.Id.desc()),
  index("OrdersTenantCustomerIdx").on(T.TenantId, T.CustomerId),
  index("OrdersTenantTotalIdx").on(T.TenantId, T.TotalMinor.desc(), T.Id.desc()),
  index("OrdersPendingIdx").on(T.TenantId, T.CreatedAt, T.Id).where(sql`"Status" = 'Pending' AND "DeletedAt" IS NULL`),
])

const SORTS = { CreatedAt: Orders.CreatedAt, Total: Orders.TotalMinor } as const
export const ListQuery = z.object({ Sort: z.enum(["CreatedAt", "Total"]).default("CreatedAt"), Limit: z.coerce.number().int().min(1).max(100).default(50) })

export const ListPending = (TenantId: string, Limit: number) =>
  db.select({ Id: Orders.Id, CreatedAt: Orders.CreatedAt })
    .from(Orders)
    .where(and(eq(Orders.TenantId, TenantId), sql`"Status" = 'Pending' AND "DeletedAt" IS NULL`))
    .orderBy(asc(Orders.CreatedAt), asc(Orders.Id))
    .limit(Limit)
```

`SORTS` holds only columns that lead an index after `TenantId`; a new sort option ships with its index in the same PR. Concurrent build and audit, run outside a transaction:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OrdersTenantCustomerIdx" ON "Orders" ("TenantId", "CustomerId");
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
SELECT s.relname, s.indexrelname, s.idx_scan, pg_size_pretty(pg_relation_size(s.indexrelid)) AS Size
FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary AND NOT i.indisexclusion
ORDER BY pg_relation_size(s.indexrelid) DESC;
```

Other stacks: Prisma `@@index([TenantId, Status, CreatedAt(sort: Desc)])` with a raw SQL migration for partial and concurrent indexes; Laravel migrations run `DB::statement` for `CONCURRENTLY` with `$withinTransaction = false`.

## Verify

- [ ] `[M]` `EXPLAIN (ANALYZE, BUFFERS)` of each list query on seeded data (≥ 1M rows) shows an index scan and no `Sort` above it when `LIMIT` is used.
- [ ] `[M]` Every FK column used in a join has an index (`pg_constraint` vs `pg_index` check script returns none missing).
- [ ] `[M]` `?sort=Unknown` returns 400.
- [ ] `[S]` The invalid-index query returns zero rows after every deploy.
- [ ] `[S]` Unused-index query reviewed monthly on primary and replicas; drops recorded in the PR.
- [ ] `[S]` Insert benchmark (10,000 rows) before and after adding an index on a write-heavy table; p95 change recorded.
- [ ] `[A]` BRIN vs B-tree size compared (`pg_relation_size`) on the largest append-only table.

## Pitfalls

- **Index per column** → the planner can't combine them for sort + filter, writes slow down → one composite index per query shape.
- **`CREATE INDEX` inside the Drizzle migration on a live table** → writes blocked → concurrent build as a separate step.
- **Partial index predicate that differs from the query** (`"DeletedAt" IS NULL` missing in the query) → index never used → copy the predicate.

## Related

`quality/performance/query-performance.md` · `quality/performance/slow-query-triage.md` · `backend/data/search.md` · `backend/data/migrations.md` · `backend/data/soft-delete.md` · `Stacks/Database.md` §3
