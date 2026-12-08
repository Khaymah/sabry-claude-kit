# Read-your-writes

- **Situation:** "I saved it and the screen still shows the old value", a new record missing from the list right after creating it, an edit that reappears after refresh, a job that runs and finds no row, stale data after a cache was cleared, a search box that does not find what was just added.
- **Skip when:** the stale read comes only from a reporting replica: routing and lag for reports are in `backend/reporting/read-replicas-warehouse.md`. Pushing changes to other users' screens: `backend/api/realtime-sse.md`.
- **Decision:** a write's response returns the written state from `RETURNING` (with its `Version`) and the client puts that into its cache instead of re-reading; any read that must reflect the user's own write is served by the primary, or by a replica proven caught up to the write's LSN; every derived copy (cache, search index, summary) is updated or invalidated after commit, and the screen that reads it says when it may lag. Windows and codes are defaults when the project has its own; decisions about money, stock or permissions always read the primary inside the transaction.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One database, no replica: return what you wrote, read inside the same transaction, enqueue after commit |
| Standard | A cache, a search index, or a client-side query cache: invalidate after commit, update the client from the response |
| Advanced | Read replicas serving user screens: LSN tokens per session, lag-aware routing |

## Rules

### Minimum — always, never cut

- `POST`/`PATCH` return the saved resource from `INSERT/UPDATE … RETURNING` (server-computed fields, `Version`, `UpdatedAt`), never `204` followed by a client `GET` that may hit a stale path.
- Inside a transaction, every read uses `Tx`, never the global `db`: `db` runs on another connection, does not see the uncommitted write, and holds a second pool connection while the first waits.
- A job or event that reads the row is created by an `Outbox` row in the same transaction (`architecture/events-side-effects.md`), so the worker only runs after commit; never `Boss.send` before the commit, where the worker can load the row before it exists.
- Decisions (stock, balance, permission after a role change, idempotency lookups) read the primary in the deciding transaction, whatever the screen reads.

### Standard — adds

- Cache invalidation runs after commit, never before or inside the transaction (a reader would refill the old value). Keys carry a version or the TTL is short, because a reader that loaded before commit can still write the old value after the delete (`backend/reliability/caching.md`).
- Client caches (TanStack Query, SWR): the mutation writes the response into the detail entry and invalidates the lists that contain it (`frontend/data-fetching.md`); a response with a lower `Version` than the cached one is ignored (out-of-order responses).
- Search indexes and summary tables fed asynchronously: the create response shows the new item at the top of the list from the client cache, and the list shows "updating…" until the index catches up; the item's own page reads the primary table, never the index.
- Redirect after `POST` points to the item's own URL (primary read), not to a cached list.

### Advanced — adds

- After a write, store `pg_current_wal_lsn()` (read after commit) in the session as `LastWriteLsn`; reads for that session go to a replica only when `pg_last_wal_replay_lsn() >= LastWriteLsn` there, else to the primary. Clear the token once a replica has passed it.
- Other users see the change within the replica lag; realtime events carry `{ Type, EntityId, Version }` so clients fetch only when their version is older.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User creates an order and lands on the orders list | The client puts the returned order into the list cache; the list refetch is from the primary (or a caught-up replica); the order is visible on the first paint |
| Service calls `GetCustomer(Id)` (uses `db`) inside `db.transaction` right after updating the customer | Returns the old row and takes a second connection; fixed by passing `Tx` to every helper; a test asserts the helper sees the update |
| Job enqueued with `Boss.send` before commit; worker picks it in 5 ms | Worker loads nothing and completes as a no-op, the email is never sent; fixed by enqueuing through the Outbox |
| Cache deleted, then a slow reader that loaded before the commit writes the old value | Stale until the TTL expires (`backend/reliability/caching.md`) unless keys are versioned; the item page reads by `Version`-keyed entry, so it misses and reloads |
| Two tabs: tab A saves `Version 5`, tab B's older request returns `Version 4` later | Client keeps `Version 5`; tab B's next save gets `409 EDIT_CONFLICT` (`backend/data/concurrency.md`) |
| Replica 3 s behind; user edits a product and reloads | Session `LastWriteLsn` not yet replayed on the replica → primary read; the edit is visible |
| `pg_current_wal_lsn()` read inside the write transaction | Wrong: it is before the commit record; read it after commit, which is later and therefore safe |
| Another tenant's id in the read-after-write redirect URL | `404` like any read; the primary path keeps the tenant filter and RLS (`backend/data/multi-tenancy.md`) |
| Data at 100×: 2,000 writes/s, every writer's reads sent to the primary for 30 s | Primary read load grows with writers; LSN tokens send a session back to the replica as soon as it catches up (usually under 1 s), so only a few reads per write hit the primary |
| Twice / parallel: double-submitted create | The idempotency key returns the first `201` body with the same `Id` and `Version` (`backend/reliability/idempotency.md`); the client cache has one entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RenameProduct(TenantId: string, Id: string, Version: number, Name: string) {
  const Row = await InTenant(TenantId, async (Tx) => {
    const [Updated] = await Tx.update(Products)
      .set({ Name, Version: sql`${Products.Version} + 1`, UpdatedAt: sql`now()` })
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, Id), eq(Products.Version, Version), NotDeleted(Products)))
      .returning({ Id: Products.Id, Name: Products.Name, Version: Products.Version, UpdatedAt: Products.UpdatedAt })
    if (!Updated) {
      const [Exists] = await Tx.select({ Id: Products.Id }).from(Products)
        .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, Id), NotDeleted(Products))).limit(1)
      throw Exists ? new AppError("EDIT_CONFLICT", 409) : new AppError("PRODUCT_NOT_FOUND", 404)
    }
    await Enqueue(Tx, TenantId, "Search.IndexProduct", { ProductId: Id, Version: Updated.Version })
    return Updated
  })
  await Redis.del(ProductKey(TenantId, Id))
  return Row
}

export async function ReadDbForSession(Session: TSession) {
  if (!Session.LastWriteLsn) return ReportDb
  const [R] = await ReportDb.execute<{ Ok: boolean }>(sql`SELECT pg_last_wal_replay_lsn() >= ${Session.LastWriteLsn}::pg_lsn AS "Ok"`)
  return R?.Ok ? ReportDb : db
}
```

The existence check reads through `Tx`, so it sees the same snapshot rules as the update. The cache delete (`Redis`, `ProductKey` from `backend/reliability/caching.md`) runs after `InTenant` resolves, which is after commit; the indexing job carries `Version` so an older job never overwrites a newer index entry.

Other stacks: Laravel `sticky => true` on read/write connections; Rails `connects_to` with automatic role switching (`database_selector` delay); Prisma `$primary()` with the read-replicas extension.

## Verify

- [ ] `[M]` Every create and update route returns the saved resource with `Version`.
- [ ] `[M]` `grep` inside `transaction(async (Tx)` callbacks finds no `db.` calls.
- [ ] `[M]` No `Boss.send` in request code; jobs go through `Enqueue(Tx, …)`.
- [ ] `[S]` E2E: create, then the list shows the item without a manual refresh.
- [ ] `[A]` With 5 s artificial replica delay, a user still sees their own edit immediately.

## Pitfalls

- **`204` then client re-fetch** → the re-fetch hits a cache or replica and shows the old value → return the row.
- **Global `db` inside a transaction** → reads miss the write, pool exhaustion under load → pass `Tx`.
- **Invalidate before commit** → a reader refills the old value → after commit, versioned keys.

## Related

`backend/reporting/read-replicas-warehouse.md` · `backend/reliability/caching.md` · `frontend/data-fetching.md` · `backend/api/realtime-sse.md` · `architecture/events-side-effects.md`
