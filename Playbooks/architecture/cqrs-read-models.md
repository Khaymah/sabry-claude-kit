# CQRS read models

- **Situation:** "use CQRS", a list or search screen that joins five tables and is slow, a screen that needs data from several modules, "a denormalized table for this page", projections, "the list shows old data after I save".
- **Skip when:** one indexed query answers in budget (`quality/performance/query-performance.md` first); a full recompute under ~1 minute that may be minutes old (`quality/performance/materialized-views.md`); heavy reports (`backend/reporting/read-replicas-warehouse.md`).
- **Decision:** commands write only the owning tables; a read model is a separate, disposable table per screen, filled by idempotent projection handlers that re-read the current source rows by id and upsert them guarded by the source `Version` (overwrite only when the incoming version is equal or newer), so duplicate and out-of-order events never move a row back; it carries `TenantId`, can be rebuilt from the source at any time, and never decides a write. Table and column names are defaults when the project has none; the tenant filter and "never decide a write from a copy" are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | No read model: indexed queries and the owner's batch services |
| Standard | A measured slow screen or a cross-module list: one read-model table fed from the `Outbox` in the same Postgres |
| Advanced | Search engine or separate read store, shadow rebuilds, daily reconciliation |

## Rules

### Minimum — always, never cut

- Add a read model only for a named screen with a measured p95 over budget, or a list that needs another module's data (`architecture/modular-monolith.md` forbids the join).
- The source tables are the truth. Dropping the read model and running the rebuild job loses nothing.
- Never decide a write from a read model: stock, balance, permission, uniqueness and status checks read the owner's tables, locked as `backend/data/concurrency.md` says.
- Every read-model row has `TenantId`, first in every index, and every read goes through the tenant filter (RLS like any tenant table).
- A projection upsert overwrites only when the incoming `SourceVersion` is greater than or equal to the stored one: a late event never moves a row back, and a rebuild with the same version still rewrites rows a buggy handler got wrong.

### Standard — adds

- Fed by `Outbox` events (`architecture/events-side-effects.md`); the projection handler is a consumer recorded in `ProcessedEvents` and writes inside the delivery transaction (same database, no network).
- The handler re-reads the current source rows by id through the owner's batch service (`GetListViews(Tx, TenantId, Ids)`) instead of trusting the event's field values; ordering between events stops mattering.
- A source row that is gone or soft-deleted removes its read-model row in the same handler.
- Same module and one cheap row: update the read model in the command's own transaction instead (no lag). Cross-module: always through events.
- Read-your-writes: the command response returns the new item and the client merges it; the list does not have to be fresh within milliseconds.
- Staleness is a metric: age of the oldest pending `Outbox` row for the projection's topics; alert at 60 s (default).
- A rebuild job per tenant walks the source by keyset `(TenantId, Id)` in batches of 1,000 and upserts with the same version guard, under an advisory lock per tenant, while live events keep flowing.

### Advanced — adds

- Shape changes rebuild into `<Name>Next` and swap with `ALTER TABLE … RENAME` in one transaction.
- A daily job compares counts and money sums per tenant between source and read model and alerts on any difference.
- A search engine (`backend/data/search.md`) is just another read model under the same rules.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same `Orders.Paid` event delivered twice | `ProcessedEvents` skips the second; even without it, the re-read gives the same row and the equal-version upsert writes the same values |
| `Orders.Shipped` (version 3) projected before `Orders.Paid` (version 2) | Both handlers re-read the current order (version 3); the row ends at version 3 either way |
| User saves an order, the list still shows the old status for 2 s | Expected lag; the client merges the command's response; staleness alert only past 60 s |
| Customer renamed with 40,000 orders in `OrderListView` | A job updates `CustomerName` by `(TenantId, CustomerId)` in batches of 1,000 ids; the daily reconciliation catches a rename racing an in-flight order projection |
| Projection bug wrote wrong totals for a week | Fix the handler, run the rebuild for affected tenants: the equal-version guard lets it overwrite the wrong rows; source rows never touched |
| Order soft-deleted | Handler finds no live source row and deletes the read-model row |
| New column added to the read model | Added nullable; the rebuild fills it; the screen tolerates null until then |
| Coupon checkout reads "used count" from a read model | Forbidden: the redemption is a conditional update on the coupon table itself |
| Attacker: tenant A filters the list by tenant B's `CustomerId` | Query filtered by A's session tenant first: empty page; a single-order lookup by B's id → `404` |
| Data at 100×: 5M orders, list filtered by status and sorted by date | Read model indexed `(TenantId, Status, CreatedAt, OrderId)`, keyset pagination, `LIMIT ≤ 100`, columns listed: one index range scan; projection batches 100 events per poll |
| Twice / parallel: rebuild runs while live events arrive | Both upsert with the version guard; the higher version wins in any order; a second rebuild for the same tenant cannot start (advisory lock) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const OrderListView = pgTable("OrderListView", {
  TenantId: uuid("TenantId").notNull(),
  OrderId: uuid("OrderId").notNull(),
  Number: text("Number").notNull(),
  CustomerId: uuid("CustomerId").notNull(),
  CustomerName: text("CustomerName").notNull(),
  Status: text("Status").notNull(),
  TotalMinor: bigint("TotalMinor", { mode: "bigint" }).notNull(),
  Currency: text("Currency").notNull(),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull(),
  SourceVersion: integer("SourceVersion").notNull(),
}, (T) => [
  primaryKey({ columns: [T.TenantId, T.OrderId] }),
  index("OrderListViewByStatus").on(T.TenantId, T.Status, T.CreatedAt, T.OrderId),
  index("OrderListViewByCustomer").on(T.TenantId, T.CustomerId),
])

export async function ProjectOrders(Tx: TTx, TenantId: string, OrderIds: string[]) {
  if (OrderIds.length === 0) return
  const Rows = await OrdersService.GetListViews(Tx, TenantId, OrderIds)
  if (Rows.length) {
    await Tx.insert(OrderListView).values(Rows).onConflictDoUpdate({
      target: [OrderListView.TenantId, OrderListView.OrderId],
      set: {
        CustomerName: sql`excluded."CustomerName"`,
        Status: sql`excluded."Status"`,
        TotalMinor: sql`excluded."TotalMinor"`,
        SourceVersion: sql`excluded."SourceVersion"`,
      },
      setWhere: sql`${OrderListView.SourceVersion} <= excluded."SourceVersion"`,
    })
  }
  const Live = new Set(Rows.map((R) => R.OrderId))
  const Gone = OrderIds.filter((Id) => !Live.has(Id))
  if (Gone.length) {
    await Tx.delete(OrderListView).where(and(eq(OrderListView.TenantId, TenantId), inArray(OrderListView.OrderId, Gone)))
  }
}

for (const Topic of Object.keys(EVENTS).filter((T) => T.startsWith("Orders."))) {
  (Handlers[Topic] ??= []).push({ Name: "OrderListView", Run: (Tx: TTx, Row: TOutboxRow) => ProjectOrders(Tx, Row.TenantId, [Row.AggregateId]) })
}
```

`EVENTS` is the registry of `architecture/domain-events-catalog.md`, so a new Orders status event is projected without editing this list. `GetListViews` is the Orders module's public batch read: one query with `inArray` and the tenant filter, live rows only, returning the order's `Version` as `SourceVersion`. The read side never imports the Orders tables.

Other stacks: the same table plus a consumer in any queue; Laravel `upsert()` cannot express the version guard, so use a raw `INSERT … ON CONFLICT … DO UPDATE … WHERE`.

## Verify

- [ ] `[M]` `grep -rn "OrderListView" Src/` shows reads only in list routes; no service that writes stock, money or status reads it.
- [ ] `[S]` Delivering the same event twice, and two events in reverse order, leaves the same row as delivering them once in order.
- [ ] `[S]` Truncating the read model and running the rebuild reproduces it row for row.
- [ ] `[S]` Tenant A's session listing with tenant B's `CustomerId` filter returns an empty page.
- [ ] `[A]` The daily reconciliation reports zero differences after a load test.

## Pitfalls

- **Applying the event's field values in arrival order** → an older event overwrites a newer state → re-read the source and guard by version.
- **Read model as the place where the write path checks things** → oversold stock, double-spent coupons → owner tables only.
- **No rebuild path** → a projection bug becomes permanent corrupted data → keep the rebuild job working and tested.
- **A separate database "because CQRS"** → network calls, two backups, no shared transaction → same Postgres until measured otherwise.

## Related

`architecture/events-side-effects.md` · `architecture/modular-monolith.md` · `quality/performance/materialized-views.md` · `backend/reporting/read-replicas-warehouse.md` · `backend/api/pagination.md` · `backend/data/multi-tenancy.md`
