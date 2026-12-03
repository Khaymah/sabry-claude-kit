# Denormalised counters and totals

- **Situation:** `OrdersCount`, `OpenTicketsCount`, `CommentsCount`, `TotalSpentMinor`, `LastOrderAt` stored on the parent so lists do not count every time; "the count says 12 but the list shows 11", counts drifting after imports or deletes, counting on every page load being slow, moving a child to another parent.
- **Skip when:** the parent's list is small or the count is shown on one detail screen: `count(*)` with an index is fine. Counters hit hundreds of times a second (views, likes): `quality/performance/hot-rows-contention.md`. Balances and money owed: a ledger (`backend/data/money.md`), never a counter. Dashboard aggregates: `backend/reporting/dashboards-kpis.md`.
- **Decision:** a stored counter is a cache of a query that can be recomputed: it changes only by relative updates (`SET "X" = "X" + $1`) in the same transaction as the child change that causes it, driven by the actual rows changed (`RETURNING`), never by the request; bulk writes recompute the affected parents in one grouped statement; a reconcile job recomputes under a row lock and reports drift. Column names and the reconcile schedule are defaults when the project has none; tenant filter, same-transaction updates and `CHECK (… >= 0)` are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Not stored: `count(*)` per page via one grouped query |
| Standard | A list shows counts or totals per row at scale, or sorts by them: stored counters with reconcile |
| Advanced | Many counters per parent, status-dependent counts, counters feeding limits or billing |

## Rules

### Minimum — always, never cut

- Counts for a list page come from one grouped query over the page's ids (`GROUP BY "CustomerId"` with `inArray`), never one count per row.
- A stored counter has `NOT NULL DEFAULT 0` and `CHECK ("OrdersCount" >= 0)`.
- Increment and decrement are relative and conditional on a real change: soft-delete runs `UPDATE … SET "IsDeleted" = true WHERE … AND "IsDeleted" = false RETURNING`, and the counter moves only if a row came back. A repeated delete moves nothing.
- The counter update carries `TenantId` in its `WHERE` like every write, and runs in the same transaction as the child insert, delete, restore or status change.
- Nothing authoritative is decided from a counter alone where money or limits are at stake; limits use a conditional update on the counter itself (`backend/data/concurrency.md`) or the real rows.

### Standard — adds

- Every path that changes children goes through one service function per child type that also moves the counter; imports, bulk edits and data fixes call a recompute for the affected parent ids afterwards (one grouped `UPDATE … FROM (SELECT … GROUP BY …)`), never per-row increments for 10,000 rows.
- Moving a child to another parent decrements the old and increments the new parent in the same transaction, updating parents in `Id` order.
- Status-dependent counts (`OpenTicketsCount`) move on each transition in or out of the counted status, inside the state-machine transition (`backend/workflows/state-machines.md`).
- `LastOrderAt`-style values use `GREATEST("LastOrderAt", $1)`; deletion of the latest child triggers a recompute for that parent, not a guess.
- Reconcile job (nightly, per tenant, batches of 200 parents in `Id` order): lock the parents `FOR UPDATE`, then count in a second statement, then set the counter where it differs, and log each drift with parent id and both values. Locking first means a concurrent increment either committed before the count or waits and applies after it.
- Drift above zero on more than a handful of rows alerts: it means a write path bypasses the service.
- Database triggers are acceptable when the project already uses them for this; then no application code also moves the counter.

### Advanced — adds

- Several counters on one parent are updated in one statement; very hot parents follow `quality/performance/hot-rows-contention.md`.
- Counters that gate quotas or billing are recomputed before an invoice is issued, and the invoice stores the counted value.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same comment deleted twice (double click, retry) | The second soft-delete returns no row; the counter is decremented once |
| Comment restored from trash | Conditional restore returns the row; counter +1 |
| Order moved from customer A to customer B | A −1 and B +1 in one transaction, A and B updated in `Id` order |
| Import adds 12,000 orders for 3,000 customers | One grouped recompute for the 3,000 ids after the import, inside each import batch's transaction |
| Ticket goes `Open` → `Closed` → `Reopened` | `OpenTicketsCount` −1 then +1; no change for transitions between two open statuses |
| A SQL fix deleted rows directly and the count is now 3 too high | The nightly reconcile sets it right and logs the drift; the alert names the parent |
| Attacker: tenant B adds a comment to tenant A's ticket id | Parent lookup with `TenantId` → `404 TICKET_NOT_FOUND`; no counter moves |
| Data at 100×: 5M customers, list of 50 sorted by `OrdersCount` | Index `("TenantId", "OrdersCount" DESC, "Id")`; one indexed read, no aggregation over 50M orders |
| Data at 100×: reconcile over 5M customers | Batches of 200 parents, each a locked count via `("TenantId", "CustomerId")` index; runs off-peak per tenant with a time budget, resumes from the last `Id` |
| Twice / parallel: two orders for one customer committed at once | Both relative increments apply (row lock serialises them): +2, never +1 |
| Twice / parallel: reconcile runs while a new order is being inserted | The new order's increment waits on the parent lock held by reconcile and applies after it: the final count includes it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SoftDeleteComment(TenantId: string, CommentId: string, ActorId: string) {
  return db.transaction(async (Tx) => {
    const [Gone] = await Tx.update(Comments)
      .set({ IsDeleted: true, DeletedAt: new Date(), DeletedBy: ActorId })
      .where(and(eq(Comments.TenantId, TenantId), eq(Comments.Id, CommentId), eq(Comments.IsDeleted, false)))
      .returning({ TicketId: Comments.TicketId })
    if (!Gone) return
    await Tx.update(Tickets).set({ CommentsCount: sql`${Tickets.CommentsCount} - 1` })
      .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, Gone.TicketId)))
  })
}

export async function RecomputeOrdersCount(Tx: TTx, TenantId: string, CustomerIds: string[]) {
  if (CustomerIds.length === 0) return
  await Tx.select({ Id: Customers.Id }).from(Customers)
    .where(and(eq(Customers.TenantId, TenantId), inArray(Customers.Id, CustomerIds))).orderBy(Customers.Id).for("update")
  await Tx.execute(sql`
    UPDATE "Customers" AS C SET "OrdersCount" = coalesce(S."N", 0)
    FROM "Customers" AS K
    LEFT JOIN (SELECT "CustomerId", count(*)::int AS "N" FROM "Orders"
      WHERE "TenantId" = ${TenantId} AND "IsDeleted" = false AND ${inArray(Orders.CustomerId, CustomerIds)}
      GROUP BY "CustomerId") AS S ON S."CustomerId" = K."Id"
    WHERE C."Id" = K."Id" AND C."TenantId" = ${TenantId} AND ${inArray(sql`K."Id"`, CustomerIds)}`)
}

export async function ReconcileOrdersCount(TenantId: string, AfterId: string | null) {
  return db.transaction(async (Tx) => {
    const Batch = await Tx.select({ Id: Customers.Id, Stored: Customers.OrdersCount }).from(Customers)
      .where(and(eq(Customers.TenantId, TenantId), AfterId ? gt(Customers.Id, AfterId) : undefined))
      .orderBy(Customers.Id).limit(200).for("update")
    if (Batch.length === 0) return null
    const Real = await Tx.select({ Id: Orders.CustomerId, N: count() }).from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), NotDeleted(Orders), inArray(Orders.CustomerId, Batch.map((B) => B.Id))))
      .groupBy(Orders.CustomerId)
    const ById = new Map(Real.map((R) => [R.Id, R.N]))
    const Drift = Batch.filter((B) => (ById.get(B.Id) ?? 0) !== B.Stored)
    if (Drift.length) {
      Logger.warn({ TenantId, Drift: Drift.map((D) => ({ Id: D.Id, Stored: D.Stored, Real: ById.get(D.Id) ?? 0 })) }, "orders count drift")
      await RecomputeOrdersCount(Tx, TenantId, Drift.map((D) => D.Id))
    }
    return Batch[Batch.length - 1].Id
  })
}
```

`RecomputeOrdersCount` runs inside the caller's transaction after a bulk change. It locks the parents in `Id` order first and counts in a second statement: at `READ COMMITTED` that statement's snapshot sees every order committed before the lock, and any order still in flight waits for the lock and increments after. A single `UPDATE … FROM (SELECT count …)` would count from a snapshot taken before it waited for the lock and overwrite those increments. `inArray` handles the id lists; the job loops on the returned `Id` until `null`. Placing an order calls `SET "OrdersCount" = "OrdersCount" + 1` in its own transaction.

Other stacks: Rails `counter_cache` and Laravel `increment()` cover the simple case; still add the reconcile job and the conditional delete.

## Verify

- [ ] `[M]` Deleting the same comment twice changes the count by one.
- [ ] `[S]` After an import of 10,000 rows, the counter equals `count(*)` for every affected parent.
- [ ] `[S]` Concurrency test: 50 parallel orders for one customer → `OrdersCount` +50.
- [ ] `[S]` Reconcile running during 100 parallel inserts reports no drift on a second run.
- [ ] `[A]` A quota check reads the conditional counter update, not a separately read count.

## Pitfalls

- **`SET "Count" = $1` with a count computed in JS** → lost updates under concurrency → relative increments.
- **Decrementing on every delete request** → double clicks drive counts negative → move only when `RETURNING` gives a row.
- **Recompute `UPDATE … FROM (SELECT count …)` without locking first** → overwrites increments committed during the statement → lock, then count.
- **Bulk import incrementing per row** → 10,000 updates of the same parents → one grouped recompute.

## Related

`quality/performance/hot-rows-contention.md` · `backend/data/concurrency.md` · `backend/data/soft-delete.md` · `backend/workflows/state-machines.md` · `backend/data/batch-edits.md` · `quality/performance/materialized-views.md`
