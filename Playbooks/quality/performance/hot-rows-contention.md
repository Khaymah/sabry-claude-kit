# Hot rows and counters

- **Situation:** view counts, likes, download counters, "number of orders today" updated on every request, per-tenant invoice or order numbering, a merchant account credited on every sale, `log_lock_waits` showing the same row, requests queueing behind one `UPDATE`.
- **Skip when:** the row is written a few times a minute. Stock for a flash sale and reservations: `backend/data/concurrency.md` (Advanced). Money balances: `backend/data/money.md`. The numbering design (`DocumentCounters` row per tenant, kind and year; formats; legal gapless series): `backend/data/ids-and-numbers.md`; this file covers only its lock cost.
- **Decision:** a row written by many concurrent requests is never on the hot path's critical lock: counters that may lag are buffered (Redis, flushed every 10 s in one statement) or spread over 16 slot rows summed on read; human numbers come from the `DocumentCounters` row of `backend/data/ids-and-numbers.md`, taken as the last statement of a short transaction, and only a kind measured too hot for that row moves to a Postgres sequence per tenant (gaps allowed). The project's existing numbering wins.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any counter or sequence updated per request |
| Standard | Measured lock waits, > ~50 writes/s on one row |
| Advanced | Thousands of writes/s on one key, flash sales, very hot merchant accounts |

## Rules

### Minimum — always, never cut

- No `UPDATE "Posts" SET "Views" = "Views" + 1` on the content row per request: counters live in their own narrow table, written in batches.
- The hot-row update is the last statement before commit, after every other write; nothing waits on the network while it is locked.
- When several hot rows are updated in one transaction, they are updated in a fixed order (by key) to avoid deadlocks.
- Human numbers use the per-tenant `DocumentCounters` upsert from `backend/data/ids-and-numbers.md`, last in the transaction. A kind measured above that row's ceiling moves to a per-tenant `SEQUENCE` (`nextval` never blocks; a rollback leaves a gap). Legal gapless series follow `domains/billing/vat-egypt.md`; their rule comes from the owner's accountant.
- Likes and other one-per-user counters: unique `(PostId, UserId)` row; the counter moves only when the insert or delete actually changed a row (`RETURNING`).
- Ids in counter endpoints are validated (uuid) → 400; an id of another tenant → 404.

### Standard — adds

- Buffered counter: `HINCRBY` in Redis per event, a job renames the hash and flushes it in one `INSERT … ON CONFLICT DO UPDATE` every 10 s. The loss window on a crash (≤ 10 s of views) is stated; money and stock are never buffered.
- Sharded counter when it must be in Postgres and exact: `CounterSlots(TenantId, Key, Slot)` with 16 slots; increment a random slot, read `SUM` over 16 rows.
- The `DocumentCounters` upsert holds its row lock from the statement to commit; measured ceiling ≈ 1 / (time from the upsert to commit), so nothing slow runs after it.
- Lock waits observed: `log_lock_waits = on`, `pg_stat_activity.wait_event_type = 'Lock'` in the dashboard.

### Advanced — adds

- Credit-only hot accounts (a marketplace merchant credited per sale): append ledger entries without touching the balance row, roll the balance up in a job; debits still use the conditional update from `backend/data/money.md`.
- Per-key queues for one SKU in a flash sale (`backend/data/concurrency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 500 views/s on one product page | `HINCRBY` in Redis; the flush job writes once every 10 s: 0.1 row updates/s instead of 500 |
| 50 checkouts/s in one tenant, each taking an order number from `DocumentCounters` | Counter upsert runs last; lock held ~2–5 ms until commit → ceiling ~200/s; above it the owner chooses between a per-tenant sequence with gaps and per-branch series |
| Order kind moved to a sequence because the counter row hit its ceiling | `nextval` on that tenant's sequence never waits; a rolled-back checkout leaves a gap, documented on the table; `UNIQUE ("TenantId", "Number")` still guards |
| Same user likes twice in parallel | Unique `(PostId, UserId)`: one insert returns a row, the other returns none; the counter moves once |
| Script sends 1,000 view events/s for one post, or random post ids | Deduped per `(PostId, VisitorId)` with `SET NX EX 3600`; rate limit per IP; malformed id → 400; unknown or another tenant's post → 404 at the route, and the flush `JOIN "Posts"` drops any id that slipped into the buffer |
| Redis restarts between flushes | Up to 10 s of views lost, as stated; nothing else depends on the buffer |
| Flush job dies after `RENAME`, before the `UPDATE` | The `views:flushing:*` key stays; the next run flushes it first. A crash between `UPDATE` and `DEL` double-counts one 10 s batch: accepted for views, never used for money or stock |
| Two transactions update counters A, B and B, A | Keys sorted before updating; no deadlock |
| Data at 100×: sharded counter read on a dashboard | `SUM` over 16 rows by primary key, under 1 ms; 1,000 counters on a page read with one grouped query |
| Twice / parallel: two flush workers fire at the same time | The flush queue is created with pg-boss policy `stately`: one job active and at most one queued, so the second waits or is dropped; leftover `flushing` keys are only touched by that single run |
| Order at 00:30 Africa/Cairo on 1 January (22:30 UTC on 31 December) | `Year` for the `DocumentCounters` row is computed in the tenant's zone from the timezone database (DST-aware): the new year's series |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordView(TenantId: string, PostId: string, VisitorId: string) {
  const First = await Redis.set(`v1:t:${TenantId}:seen:${PostId}:${VisitorId}`, "1", "EX", 3600, "NX")
  if (First) await Redis.hincrby("v1:views:pending", `${TenantId}:${PostId}`, 1)
}

export async function FlushViews() {
  const Leftovers = await Redis.keys("v1:views:flushing:*")
  const Batch = `v1:views:flushing:${crypto.randomUUID()}`
  const Moved = await Redis.rename("v1:views:pending", Batch).then(() => true, () => false)
  for (const Key of [...Leftovers, ...(Moved ? [Batch] : [])]) {
    // eslint-disable-next-line no-await-in-loop -- one bulk statement per buffered batch
    const Entries = Object.entries(await Redis.hgetall(Key))
    if (Entries.length) {
      const Values = sql.join(Entries.map(([Field, N]) => {
        const [TenantId, PostId] = Field.split(":")
        return sql`(${TenantId}::uuid, ${PostId}::uuid, ${Number(N)}::int)`
      }), sql`, `)
      await db.execute(sql`
        INSERT INTO "PostStats" ("TenantId", "PostId", "Views")
        SELECT v."TenantId", v."PostId", v."Views" FROM (VALUES ${Values}) AS v("TenantId", "PostId", "Views")
        JOIN "Posts" p ON p."TenantId" = v."TenantId" AND p."Id" = v."PostId"
        ON CONFLICT ("TenantId", "PostId") DO UPDATE SET "Views" = "PostStats"."Views" + EXCLUDED."Views"`)
    }
    await Redis.del(Key)
  }
}

export async function CreateOrderFast(TenantId: string, Zone: string, Input: TNewOrder) {
  return db.transaction(async (Tx) => {
    const { Lines, ...Head } = Input
    const [Order] = await Tx.insert(Orders).values({ ...Head, TenantId }).returning({ Id: Orders.Id })
    await Tx.insert(OrderLines).values(Lines.map((L) => ({ ...L, TenantId, OrderId: Order.Id })))
    const Year = TenantYear(new Date(), Zone)
    const Seq = await NextNumber(Tx, TenantId, "Order", Year)
    const [Row] = await Tx.update(Orders).set({ Number: `ORD-${Year}-${String(Seq).padStart(6, "0")}` })
      .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, Order.Id))).returning({ Id: Orders.Id, Number: Orders.Number })
    return Row
  })
}
```

`FlushViews` is sent every 10 s to a pg-boss queue created with `policy: "stately"` (one active and one queued job at most; `singletonKey` alone does nothing on a `standard` queue); the loop runs a fixed number of statements per leftover key, and the number of distinct posts per flush is bounded by traffic in 10 s (chunk the `VALUES` at 1,000 rows if it grows). The `JOIN "Posts"` drops counts for ids that are not a post of that tenant, so forged or cross-tenant ids never create `PostStats` rows; the route calls `RecordView` only after the page loaded the post through the tenant filter (unknown or other tenant's post → `404`). `Input` is validated at the edge (`Lines` 1..200). `KEYS` is acceptable here because only a handful of `flushing` keys ever exist; use `SCAN` if the keyspace is large. `NextNumber` and `TenantYear` are the ones from `backend/data/ids-and-numbers.md`; here the counter upsert comes after the heavy inserts, so its lock lives only for the final `UPDATE` and the commit. `Orders."Number"` is nullable until that update, and `UNIQUE ("TenantId", "Number")` is the guard.

Other stacks: Laravel `Redis::hincrby` + scheduled flush; Prisma `$executeRaw` for the `VALUES` update; Rails `update_counters` is still a hot row, buffer it the same way.

## Verify

- [ ] `[M]` `grep -rn '"Views" + 1\|Count + 1' src/` finds no per-request increment on content rows.
- [ ] `[M]` 20 parallel likes by the same user leave exactly one row and a counter of 1.
- [ ] `[S]` k6: 500 views/s for 60 s on one post; `pg_stat_activity` shows no lock waits and the flushed total equals the deduped events sent.
- [ ] `[S]` 100 parallel orders in one tenant produce numbers 1..100 with no duplicate; p95 lock wait on the `DocumentCounters` row recorded.
- [ ] `[A]` A credit-only account rolled up by the job equals the sum of its ledger entries.

## Pitfalls

- **Counter on the wide content row** → every view rewrites the whole row and its indexes, lock queue on popular posts → separate narrow table, batched.
- **One global sequence for every tenant's order numbers** → numbers jump by other tenants' volume and reveal it → `DocumentCounters` per tenant, or a per-tenant sequence for a hot kind.
- **Hot-row update first in the transaction** → lock held during every later statement → update it last.

## Related

`backend/data/ids-and-numbers.md` · `backend/data/concurrency.md` · `backend/data/money.md` · `quality/performance/vacuum-bloat.md` · `backend/reliability/background-jobs.md` · `backend/data/time-zones.md`
